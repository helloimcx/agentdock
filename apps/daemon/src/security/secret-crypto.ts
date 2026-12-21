import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const SECRET_CRYPTO_SCHEMA_VERSION = 1;
export const SECRET_KEY_BYTES = 32;
const SECRET_NONCE_BYTES = 12;
const SECRET_TAG_BYTES = 16;

const AAD_DOMAIN = 'agentdock.secret';

export interface SecretAadContext {
  schemaVersion?: number;
  id: string;
  purpose: string;
  keyVersion: number;
  ref?: string;
}

export interface EncryptedSecretPayload {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretCryptoError';
  }
}

export class SecretDecryptionError extends SecretCryptoError {
  constructor() {
    super('Secret decryption failed.');
    this.name = 'SecretDecryptionError';
  }
}

export function buildSecretAad(context: SecretAadContext): Buffer {
  const schemaVersion = context.schemaVersion ?? SECRET_CRYPTO_SCHEMA_VERSION;
  assertPositiveInteger(schemaVersion, 'schema version');
  assertNonEmptyText(context.id, 'secret id');
  assertNonEmptyText(context.purpose, 'secret purpose');
  assertPositiveInteger(context.keyVersion, 'key version');
  if (context.ref !== undefined) {
    assertNonEmptyText(context.ref, 'secret ref');
  }

  return Buffer.from(JSON.stringify([
    AAD_DOMAIN,
    schemaVersion,
    context.id,
    context.purpose,
    context.keyVersion,
    context.ref ?? null,
  ]), 'utf8');
}

export function encryptSecret(
  plaintext: string | Uint8Array,
  key: Uint8Array,
  context: SecretAadContext,
): EncryptedSecretPayload {
  try {
    const keyBytes = assertKeyBytes(key);
    const plaintextBytes = typeof plaintext === 'string'
      ? Buffer.from(plaintext, 'utf8')
      : Buffer.from(plaintext);
    const aad = buildSecretAad(context);
    const nonce = randomBytes(SECRET_NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', keyBytes, nonce, {
      authTagLength: SECRET_TAG_BYTES,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      nonce: Buffer.from(nonce),
      ciphertext: Buffer.from(ciphertext),
      tag: Buffer.from(tag),
    };
  } catch (error) {
    if (error instanceof SecretCryptoError) throw error;
    throw new SecretCryptoError('Secret encryption failed.');
  }
}

export function decryptSecret(
  payload: EncryptedSecretPayload,
  key: Uint8Array,
  context: SecretAadContext,
): Buffer {
  try {
    const keyBytes = assertKeyBytes(key);
    assertPayload(payload);
    const aad = buildSecretAad(context);
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, payload.nonce, {
      authTagLength: SECRET_TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(payload.tag);
    return Buffer.concat([decipher.update(payload.ciphertext), decipher.final()]);
  } catch {
    throw new SecretDecryptionError();
  }
}

function assertKeyBytes(key: Uint8Array): Buffer {
  if (!(key instanceof Uint8Array) || key.byteLength !== SECRET_KEY_BYTES) {
    throw new SecretCryptoError('Secret encryption key must be exactly 32 bytes.');
  }
  return Buffer.from(key);
}

function assertPayload(payload: EncryptedSecretPayload): void {
  if (
    !payload
    || !(payload.nonce instanceof Uint8Array)
    || payload.nonce.byteLength !== SECRET_NONCE_BYTES
    || !(payload.ciphertext instanceof Uint8Array)
    || !(payload.tag instanceof Uint8Array)
    || payload.tag.byteLength !== SECRET_TAG_BYTES
  ) {
    throw new SecretDecryptionError();
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SecretCryptoError(`Invalid ${label}.`);
  }
}

function assertNonEmptyText(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SecretCryptoError(`Invalid ${label}.`);
  }
}
