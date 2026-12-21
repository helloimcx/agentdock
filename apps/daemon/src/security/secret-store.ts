import { randomUUID } from 'node:crypto';
import type {
  SecretMetadataRecord,
  SecretRecord,
  SecretState,
  SecretStoreRepository,
} from '../acp/store/secret-store-repository.js';
import {
  decryptSecret,
  encryptSecret,
  SECRET_CRYPTO_SCHEMA_VERSION,
} from './secret-crypto.js';
import { isMaskedSecret, registerSecretForRedaction } from './secret-redaction.js';

export interface SecretDescriptor {
  ref: string;
  purpose: string;
  ownerId?: string;
  version: number;
  keyVersion: number;
  hasSecret: boolean;
  state: SecretState;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SecretCreateInput {
  ref?: string;
  purpose: string;
  ownerId?: string;
  value: string;
  metadata?: Record<string, unknown>;
}

export interface SecretUpdateInput {
  value: string;
  expectedVersion: number;
}

export interface SecretVersionInput {
  expectedVersion: number;
}

export interface SecretListInput {
  purpose: string;
  ownerId?: string;
  state?: SecretState;
}

export interface ResolvedSecret {
  ref: string;
  purpose: string;
  value: string;
  version: number;
  keyVersion: number;
}

export interface SecretKeySource {
  getKey(): Uint8Array;
  getKeyVersion(): number;
}

export interface SecretStoreOptions {
  clock?: () => Date;
  idGenerator?: () => string;
}

class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreError';
  }
}

export class SecretValidationError extends SecretStoreError {
  constructor(message: string) {
    super(message);
    this.name = 'SecretValidationError';
  }
}

export class SecretNotFoundError extends SecretStoreError {
  constructor(readonly ref: string) {
    super(`Secret not found: ${ref}.`);
    this.name = 'SecretNotFoundError';
  }
}

export class SecretAlreadyExistsError extends SecretStoreError {
  constructor(readonly ref: string) {
    super(`Secret already exists: ${ref}.`);
    this.name = 'SecretAlreadyExistsError';
  }
}

export class SecretVersionConflict extends SecretStoreError {
  constructor(
    readonly ref: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(`Secret version conflict for ${ref}: expected ${expectedVersion}, found ${actualVersion}.`);
    this.name = 'SecretVersionConflict';
  }
}

export class SecretStore {
  constructor(
    private readonly repository: SecretStoreRepository,
    private readonly keyProvider: SecretKeySource,
    private readonly options: SecretStoreOptions = {},
  ) {}

  create(input: SecretCreateInput): SecretDescriptor {
    const purpose = normalizeRequiredText(input.purpose, 'Secret purpose');
    const ref = input.ref === undefined
      ? `secret:${randomUUID()}`
      : normalizeRequiredText(input.ref, 'Secret ref');
    const ownerId = normalizeOwnerId(input.ownerId);
    const value = normalizeSecretValue(input.value);
    registerSecretForRedaction(value);
    const metadataJson = normalizeMetadata(input.metadata);
    const existing = this.repository.findMetadataByRef(ref);

    if (existing?.state === 'active') {
      throw new SecretAlreadyExistsError(ref);
    }

    const id = this.nextId();
    const key = this.keyProvider.getKey();
    const keyVersion = currentKeyVersion(this.keyProvider);
    const encrypted = encryptSecret(
      Buffer.from(value, 'utf8'),
      key,
      {
        schemaVersion: SECRET_CRYPTO_SCHEMA_VERSION,
        id,
        ref,
        purpose,
        keyVersion,
      },
    );
    const now = this.now();
    const record = {
      id,
      ref,
      purpose,
      ownerId,
      keyVersion,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
      tag: encrypted.tag,
      metadataJson,
      createdAt: now,
      updatedAt: now,
    };

    if (existing) {
      if (!this.repository.replaceTombstone(ref, record)) {
        const current = this.repository.findMetadataByRef(ref);
        if (current?.state === 'active') throw new SecretAlreadyExistsError(ref);
        throw new SecretStoreError('Secret reference changed while it was being recreated.');
      }
    } else {
      try {
        this.repository.insert(record);
      } catch (error) {
        if (isUniqueRefViolation(error)) {
          throw new SecretAlreadyExistsError(ref);
        }
        throw new SecretStoreError('Unable to store secret record.');
      }
    }

    return this.requireDescriptor(ref);
  }

  update(ref: string, input: SecretUpdateInput): SecretDescriptor {
    const normalizedRef = normalizeRequiredText(ref, 'Secret ref');
    const value = normalizeSecretValue(input.value);
    registerSecretForRedaction(value);
    const expectedVersion = normalizeExpectedVersion(input.expectedVersion);
    const record = this.requireActiveRecord(normalizedRef);
    assertExpectedVersion(normalizedRef, expectedVersion, record.version);

    const key = this.keyProvider.getKey();
    this.decryptRecord(record, key);
    return this.persistEncryptedValue(record, normalizedRef, expectedVersion, Buffer.from(value, 'utf8'), key);
  }

  rotate(ref: string, input: SecretVersionInput): SecretDescriptor {
    const normalizedRef = normalizeRequiredText(ref, 'Secret ref');
    const expectedVersion = normalizeExpectedVersion(input.expectedVersion);
    const record = this.requireActiveRecord(normalizedRef);
    assertExpectedVersion(normalizedRef, expectedVersion, record.version);

    const key = this.keyProvider.getKey();
    const plaintext = this.decryptRecord(record, key);
    return this.persistEncryptedValue(record, normalizedRef, expectedVersion, plaintext, key);
  }

  resolve(ref: string): ResolvedSecret {
    const normalizedRef = normalizeRequiredText(ref, 'Secret ref');
    const record = this.repository.findByRef(normalizedRef);
    if (!record || record.state !== 'active') {
      throw new SecretNotFoundError(normalizedRef);
    }

    const plaintext = this.decryptRecord(record, this.keyProvider.getKey());
    return {
      ref: record.ref,
      purpose: record.purpose,
      value: plaintext.toString('utf8'),
      version: record.version,
      keyVersion: record.keyVersion,
    };
  }

  delete(ref: string, input: SecretVersionInput): SecretDescriptor {
    const normalizedRef = normalizeRequiredText(ref, 'Secret ref');
    const expectedVersion = normalizeExpectedVersion(input.expectedVersion);
    const existing = this.repository.findMetadataByRef(normalizedRef);
    if (!existing || existing.state !== 'active') {
      throw new SecretNotFoundError(normalizedRef);
    }
    assertExpectedVersion(normalizedRef, expectedVersion, existing.version);

    if (!this.repository.tombstone(normalizedRef, expectedVersion, this.now())) {
      this.throwMutationRace(normalizedRef, expectedVersion);
    }
    return this.requireDescriptor(normalizedRef);
  }

  describe(ref: string): SecretDescriptor | undefined {
    const normalizedRef = normalizeRequiredText(ref, 'Secret ref');
    const record = this.repository.findMetadataByRef(normalizedRef);
    return record ? toDescriptor(record) : undefined;
  }

  list(input: SecretListInput): SecretDescriptor[] {
    const purpose = normalizeRequiredText(input.purpose, 'Secret purpose');
    if (input.state !== undefined && input.state !== 'active' && input.state !== 'deleted') {
      throw new SecretValidationError('Secret state filter must be active or deleted.');
    }
    const ownerId = input.ownerId === undefined ? undefined : normalizeOwnerId(input.ownerId);
    const rows = this.repository.listMetadata({
      purpose,
      ...(ownerId ? { ownerId } : {}),
      ...(input.state ? { state: input.state } : {}),
    });
    return rows.map(toDescriptor);
  }

  private requireActiveRecord(ref: string): SecretRecord {
    const record = this.repository.findByRef(ref);
    if (!record || record.state !== 'active') {
      throw new SecretNotFoundError(ref);
    }
    return record;
  }

  private persistEncryptedValue(
    record: SecretRecord,
    normalizedRef: string,
    expectedVersion: number,
    plaintext: Buffer,
    key: Uint8Array,
  ): SecretDescriptor {
    const keyVersion = currentKeyVersion(this.keyProvider);
    const encrypted = encryptSecret(plaintext, key, recordContext(record, keyVersion));
    const updated = this.repository.updatePayload(record.id, expectedVersion, {
      keyVersion,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
      tag: encrypted.tag,
      updatedAt: this.now(),
    });
    if (!updated) this.throwMutationRace(normalizedRef, expectedVersion);
    return this.requireDescriptor(normalizedRef);
  }

  private requireDescriptor(ref: string): SecretDescriptor {
    const record = this.repository.findMetadataByRef(ref);
    if (!record) throw new SecretNotFoundError(ref);
    return toDescriptor(record);
  }

  private decryptRecord(record: SecretRecord, key: Uint8Array): Buffer {
    if (!record.nonce || !record.ciphertext || !record.tag) {
      throw new SecretStoreError('Stored secret payload is incomplete.');
    }
    const plaintext = decryptSecret(
      {
        nonce: record.nonce,
        ciphertext: record.ciphertext,
        tag: record.tag,
      },
      key,
      recordContext(record, record.keyVersion),
    );
    registerSecretForRedaction(plaintext.toString('utf8'));
    return plaintext;
  }

  private throwMutationRace(ref: string, expectedVersion: number): never {
    const current = this.repository.findMetadataByRef(ref);
    if (current) {
      throw new SecretVersionConflict(ref, expectedVersion, current.version);
    }
    throw new SecretNotFoundError(ref);
  }

  private now(): string {
    const clock = this.options.clock ?? (() => new Date());
    return clock().toISOString();
  }

  private nextId(): string {
    const idGenerator = this.options.idGenerator ?? (() => `secret:${randomUUID()}`);
    return normalizeRequiredText(idGenerator(), 'Secret id');
  }
}

function toDescriptor(record: SecretMetadataRecord): SecretDescriptor {
  const metadata = parseMetadata(record.metadataJson);
  return {
    ref: record.ref,
    purpose: record.purpose,
    ...(record.ownerId ? { ownerId: record.ownerId } : {}),
    version: record.version,
    keyVersion: record.keyVersion,
    hasSecret: record.state === 'active',
    state: record.state,
    ...(metadata ? { metadata } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function recordContext(record: Pick<SecretRecord, 'id' | 'ref' | 'purpose'>, keyVersion: number) {
  return {
    schemaVersion: SECRET_CRYPTO_SCHEMA_VERSION,
    id: record.id,
    ref: record.ref,
    purpose: record.purpose,
    keyVersion,
  };
}

function normalizeRequiredText(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new SecretValidationError(`${label} must be a non-empty string.`);
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 512 || containsControlCharacter(normalized)) {
    throw new SecretValidationError(`${label} must be a non-empty string without control characters.`);
  }
  return normalized;
}

function normalizeOwnerId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new SecretValidationError('Secret ownerId must be a string.');
  }
  const normalized = value.trim();
  if (normalized.length > 512 || containsControlCharacter(normalized)) {
    throw new SecretValidationError('Secret ownerId is invalid.');
  }
  return normalized || null;
}

function normalizeSecretValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || isMaskedSecret(value)) {
    throw new SecretValidationError('Secret value must be a non-empty unmasked string.');
  }
  return value;
}

function normalizeExpectedVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new SecretValidationError('Expected version must be a positive integer.');
  }
  return value;
}

function normalizeMetadata(metadata: Record<string, unknown> | undefined): string {
  if (metadata === undefined) return '{}';
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new SecretValidationError('Secret metadata must be a JSON object.');
  }
  try {
    const serialized = JSON.stringify(metadata);
    if (typeof serialized !== 'string') {
      throw new Error('Not serializable');
    }
    const parsed = JSON.parse(serialized);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not an object');
    }
    return serialized;
  } catch {
    throw new SecretValidationError('Secret metadata must be a JSON-serializable object.');
  }
}

function parseMetadata(metadataJson: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(metadataJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function assertExpectedVersion(ref: string, expectedVersion: number, actualVersion: number) {
  if (expectedVersion !== actualVersion) {
    throw new SecretVersionConflict(ref, expectedVersion, actualVersion);
  }
}

function currentKeyVersion(keyProvider: SecretKeySource): number {
  const keyVersion = keyProvider.getKeyVersion();
  if (!Number.isSafeInteger(keyVersion) || keyVersion <= 0) {
    throw new SecretStoreError('Secret key version is invalid.');
  }
  return keyVersion;
}

function containsControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isUniqueRefViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: secrets\.ref/.test(error.message);
}
