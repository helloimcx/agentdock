import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  SecretAlreadyExistsError,
  SecretVersionConflict,
} from '../../security/secret-store.js';
import { isMaskedSecret, registerSecretForRedaction } from '../../security/secret-redaction.js';
import type {
  WeixinCredentialContext,
  WeixinCredentials,
  WeixinSecretStore,
} from './types.js';

export const WEIXIN_CREDENTIAL_SECRET_PURPOSE = 'channel-weixin';

const LEGACY_CREDENTIALS_SUFFIX = '.credentials.json';
const MAX_LEGACY_CREDENTIAL_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 16 * 1024;
const MAX_FIELD_LENGTH = 8 * 1024;
const INVALID_FIELD = Symbol('invalid-weixin-credential-field');

export type WeixinLegacyMigrationFailureReason =
  | 'unsafe_permissions'
  | 'unsafe_path'
  | 'unreadable'
  | 'malformed_json'
  | 'invalid_credentials'
  | 'secret_store_error'
  | 'verification_failed'
  | 'legacy_conflict'
  | 'scrub_failed';

export type WeixinLegacyMigrationResult =
  | { status: 'missing'; ref: string }
  | { status: 'imported'; ref: string }
  | { status: 'already-migrated'; ref: string }
  | { status: 'failed'; ref: string; reason: WeixinLegacyMigrationFailureReason };

function safeFilePart(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function normalizeWeixinInstanceId(instanceId = 'default'): string {
  const normalized = String(instanceId || 'default').trim();
  return normalized || 'default';
}

export function getWeixinCredentialsPath(workspaceId: string, stateDir: string, instanceId = 'default'): string {
  const normalizedInstanceId = normalizeWeixinInstanceId(instanceId);
  const suffix = normalizedInstanceId === 'default' ? '' : `.${safeFilePart(normalizedInstanceId)}`;
  return join(stateDir, `${safeFilePart(workspaceId)}${suffix}${LEGACY_CREDENTIALS_SUFFIX}`);
}

export function getWeixinCredentialRef(workspaceId: string, instanceId = 'default'): string {
  const normalizedInstanceId = normalizeWeixinInstanceId(instanceId);
  return `channel:weixin:${safeFilePart(workspaceId)}:${safeFilePart(normalizedInstanceId)}:credentials`;
}

type LegacyReadResult =
  | { status: 'missing' }
  | { status: 'invalid'; reason: WeixinLegacyMigrationFailureReason }
  | { status: 'ok'; credentials: WeixinCredentials; path: string; stat: Stats };

export type WeixinLegacyScrubResult =
  | { status: 'scrubbed' | 'missing' }
  | { status: 'failed'; reason: WeixinLegacyMigrationFailureReason };

export function loadWeixinCredentials(
  workspaceId: string,
  stateDir: string,
  instanceId = 'default',
): WeixinCredentials | null {
  const result = readLegacyCredentialsFile(
    { workspaceId, instanceId: normalizeWeixinInstanceId(instanceId), stateDir },
    new Date().toISOString(),
  );
  return result.status === 'ok' ? result.credentials : null;
}

export function saveWeixinCredentials(
  binding: Pick<WeixinCredentialContext, 'workspaceId' | 'instanceId' | 'stateDir'>,
  credentials: WeixinCredentials,
): void {
  const normalized = normalizeWeixinCredentials(credentials, new Date().toISOString());
  if (!normalized) {
    throw new Error('Invalid WeChat credentials.');
  }
  const filePath = getWeixinCredentialsPath(binding.workspaceId, binding.stateDir, binding.instanceId);
  mkdirSync(binding.stateDir, { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600);
    }
    writeFileSync(fd, JSON.stringify(normalized), 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporaryPath, filePath);
    syncDirectoryBestEffort(dirname(filePath));
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(temporaryPath); } catch {}
    throw new Error(`Unable to persist WeChat credentials: ${error instanceof Error ? error.name : 'UnknownError'}.`);
  }
}

export function scrubWeixinLegacyCredentials(
  context: WeixinCredentialContext,
): WeixinLegacyScrubResult {
  const normalizedContext = normalizeCredentialContext(context);
  return scrubLegacyCredentialsFile(
    getWeixinCredentialsPath(normalizedContext.workspaceId, normalizedContext.stateDir, normalizedContext.instanceId),
  );
}

export class WeixinCredentialManager {
  private readonly loggedFailures = new Set<string>();

  constructor(private readonly options: {
    secretStore: WeixinSecretStore;
    log?: (message: string) => void;
    now?: () => Date;
  }) {}

  importLegacy(context: WeixinCredentialContext): WeixinLegacyMigrationResult {
    const normalizedContext = normalizeCredentialContext(context);
    const ref = getWeixinCredentialRef(normalizedContext.workspaceId, normalizedContext.instanceId);
    try {
      return this.migrateLegacy(normalizedContext, ref);
    } catch {
      return this.fail(ref, 'secret_store_error');
    }
  }

  resolve(context: WeixinCredentialContext): WeixinCredentials | null {
    const normalizedContext = normalizeCredentialContext(context);
    const ref = getWeixinCredentialRef(normalizedContext.workspaceId, normalizedContext.instanceId);
    try {
      this.migrateLegacy(normalizedContext, ref);
    } catch {
      this.reportFailure(ref, 'secret_store_error');
    }
    const stored = this.readStoredCredentials(ref);
    if (stored) {
      return stored;
    }
    try {
      return loadWeixinCredentials(
        normalizedContext.workspaceId,
        normalizedContext.stateDir,
        normalizedContext.instanceId,
      );
    } catch {
      return null;
    }
  }

  persist(context: WeixinCredentialContext, credentials: WeixinCredentials): WeixinCredentials {
    const normalizedContext = normalizeCredentialContext(context);
    const ref = getWeixinCredentialRef(normalizedContext.workspaceId, normalizedContext.instanceId);
    const normalizedCredentials = normalizeWeixinCredentials(
      credentials,
      (this.options.now?.() ?? new Date()).toISOString(),
    );
    if (!normalizedCredentials) {
      throw new Error('Invalid WeChat credentials.');
    }
    try {
      this.upsertSecret(normalizedContext, ref, normalizedCredentials);
    } catch {
      this.reportFailure(ref, 'secret_store_error');
      throw new Error('WeChat credentials could not be stored.');
    }
    const stored = this.readStoredCredentials(ref);
    if (!stored || !sameStoredCredentials(stored, normalizedCredentials)) {
      this.reportFailure(ref, 'verification_failed');
      throw new Error('WeChat credentials could not be verified after storage.');
    }
    const scrub = scrubLegacyCredentialsFile(
      getWeixinCredentialsPath(normalizedContext.workspaceId, normalizedContext.stateDir, normalizedContext.instanceId),
    );
    if (scrub.status === 'failed') {
      this.reportFailure(ref, scrub.reason);
    }
    return stored;
  }

  scrubLegacy(context: WeixinCredentialContext): WeixinLegacyScrubResult {
    const normalizedContext = normalizeCredentialContext(context);
    const ref = getWeixinCredentialRef(normalizedContext.workspaceId, normalizedContext.instanceId);
    const scrub = scrubWeixinLegacyCredentials(normalizedContext);
    if (scrub.status === 'failed') {
      this.reportFailure(ref, scrub.reason);
    }
    return scrub;
  }

  private migrateLegacy(context: WeixinCredentialContext, ref: string): WeixinLegacyMigrationResult {
    let existing;
    try {
      existing = this.options.secretStore.describe(ref);
    } catch {
      return this.fail(ref, 'secret_store_error');
    }
    const read = readLegacyCredentialsFile(
      context,
      (this.options.now?.() ?? new Date()).toISOString(),
    );
    if (existing?.state === 'active') {
      return this.reconcileExistingSecret(ref, existing.purpose, read);
    }
    if (read.status === 'missing') {
      return { status: 'missing', ref };
    }
    if (read.status === 'invalid') {
      return this.fail(ref, read.reason);
    }
    try {
      this.upsertSecret(context, ref, read.credentials);
    } catch {
      return this.fail(ref, 'secret_store_error');
    }
    const stored = this.readStoredCredentials(ref);
    if (!stored || !sameStoredCredentials(stored, read.credentials)) {
      return this.fail(ref, 'verification_failed');
    }
    const scrub = scrubLegacyCredentialsFile(read.path, read.stat);
    if (scrub.status === 'failed') {
      return this.fail(ref, scrub.reason);
    }
    return { status: 'imported', ref };
  }

  private reconcileExistingSecret(
    ref: string,
    purpose: string,
    read: LegacyReadResult,
  ): WeixinLegacyMigrationResult {
    if (read.status === 'missing') {
      return { status: 'already-migrated', ref };
    }
    if (read.status === 'invalid') {
      return this.fail(ref, read.reason);
    }
    if (purpose !== WEIXIN_CREDENTIAL_SECRET_PURPOSE) {
      return this.fail(ref, 'legacy_conflict');
    }
    const stored = this.readStoredCredentials(ref);
    if (!stored) {
      return this.fail(ref, 'secret_store_error');
    }
    if (!sameCredentialIdentity(stored, read.credentials)) {
      return this.fail(ref, 'legacy_conflict');
    }
    const scrub = scrubLegacyCredentialsFile(read.path, read.stat);
    if (scrub.status === 'failed') {
      return this.fail(ref, scrub.reason);
    }
    return { status: 'already-migrated', ref };
  }

  private readStoredCredentials(ref: string): WeixinCredentials | null {
    try {
      const descriptor = this.options.secretStore.describe(ref);
      if (!descriptor || descriptor.state !== 'active' || !descriptor.hasSecret) {
        return null;
      }
      if (descriptor.purpose !== WEIXIN_CREDENTIAL_SECRET_PURPOSE) {
        return null;
      }
      const resolved = this.options.secretStore.resolve(ref);
      if (resolved.ref !== ref || resolved.purpose !== WEIXIN_CREDENTIAL_SECRET_PURPOSE) {
        return null;
      }
      return parseStoredWeixinCredentials(resolved.value);
    } catch {
      return null;
    }
  }

  private upsertSecret(context: WeixinCredentialContext, ref: string, credentials: WeixinCredentials) {
    const value = JSON.stringify(credentials);
    const metadata = {
      channel: 'weixin',
      workspaceId: context.workspaceId,
      instanceId: normalizeWeixinInstanceId(context.instanceId),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = this.options.secretStore.describe(ref);
      if (existing?.state === 'active' && existing.purpose !== WEIXIN_CREDENTIAL_SECRET_PURPOSE) {
        throw new Error('WeChat credential secret reference belongs to another purpose.');
      }
      try {
        if (existing?.state === 'active') {
          this.options.secretStore.update(ref, { value, expectedVersion: existing.version });
        } else {
          this.options.secretStore.create({
            ref,
            purpose: WEIXIN_CREDENTIAL_SECRET_PURPOSE,
            ownerId: context.workspaceId,
            value,
            metadata,
          });
        }
        return;
      } catch (error) {
        if (attempt === 0 && (error instanceof SecretAlreadyExistsError || error instanceof SecretVersionConflict)) {
          continue;
        }
        throw error;
      }
    }
  }

  private fail(
    ref: string,
    reason: WeixinLegacyMigrationFailureReason,
  ): WeixinLegacyMigrationResult {
    this.reportFailure(ref, reason);
    return { status: 'failed', ref, reason };
  }

  private reportFailure(ref: string, reason: WeixinLegacyMigrationFailureReason) {
    const key = `${ref}:${reason}`;
    if (this.loggedFailures.has(key)) {
      return;
    }
    this.loggedFailures.add(key);
    this.options.log?.(`localcore-weixin credential migration skipped ref=${ref} reason=${reason}`);
  }
}

function normalizeCredentialContext(context: WeixinCredentialContext): WeixinCredentialContext {
  return {
    workspaceId: String(context.workspaceId || '').trim(),
    instanceId: normalizeWeixinInstanceId(context.instanceId),
    stateDir: String(context.stateDir || '').trim(),
  };
}

function readLegacyCredentialsFile(
  context: WeixinCredentialContext,
  fallbackSavedAt: string,
): LegacyReadResult {
  const filePath = getWeixinCredentialsPath(context.workspaceId, context.stateDir, context.instanceId);
  let expected: Stats;
  try {
    expected = lstatSync(filePath);
  } catch (error) {
    return errnoCode(error) === 'ENOENT' ? { status: 'missing' } : { status: 'invalid', reason: 'unreadable' };
  }
  const pathReason = validateLegacyPath(expected);
  if (pathReason) {
    return { status: 'invalid', reason: pathReason };
  }
  if (expected.size > MAX_LEGACY_CREDENTIAL_BYTES) {
    return { status: 'invalid', reason: 'unreadable' };
  }
  let fd: number | undefined;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (!sameSafeFile(opened, expected)) {
      return { status: 'invalid', reason: 'unsafe_path' };
    }
    const raw = readFileSync(fd);
    if (raw.byteLength > MAX_LEGACY_CREDENTIAL_BYTES) {
      return { status: 'invalid', reason: 'unreadable' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      raw.fill(0);
      return { status: 'invalid', reason: 'malformed_json' };
    }
    raw.fill(0);
    const credentials = normalizeWeixinCredentials(parsed, fallbackSavedAt);
    if (!credentials) {
      return { status: 'invalid', reason: 'invalid_credentials' };
    }
    return { status: 'ok', credentials, path: filePath, stat: expected };
  } catch {
    return { status: 'invalid', reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function validateLegacyPath(stat: Stats): WeixinLegacyMigrationFailureReason | null {
  if (!isSafeLegacyFile(stat)) {
    return 'unsafe_path';
  }
  if (!hasOwnerOnlyPermissions(stat)) {
    return 'unsafe_permissions';
  }
  return null;
}

function sameSafeFile(left: Stats, right: Stats) {
  return isSafeLegacyFile(left)
    && left.dev === right.dev
    && left.ino === right.ino
    && hasOwnerOnlyPermissions(left);
}

function isSafeLegacyFile(stat: Stats) {
  return !stat.isSymbolicLink()
    && stat.isFile()
    && stat.nlink === 1
    && ownedByCurrentUser(stat);
}

function ownedByCurrentUser(stat: Stats) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function hasOwnerOnlyPermissions(stat: Stats) {
  return process.platform === 'win32' || (stat.mode & 0o077) === 0;
}

function scrubLegacyCredentialsFile(filePath: string, expected?: Stats): WeixinLegacyScrubResult {
  let current: Stats;
  try {
    current = lstatSync(filePath);
  } catch (error) {
    return errnoCode(error) === 'ENOENT' ? { status: 'missing' } : { status: 'failed', reason: 'unreadable' };
  }
  if (!isSafeScrubCandidate(current, expected)) {
    return { status: 'failed', reason: 'unsafe_path' };
  }
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!isOpenedScrubTarget(opened, current)) {
      return { status: 'failed', reason: 'unsafe_path' };
    }
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600);
    }
    overwriteWithZeros(fd, opened.size);
    fsyncSync(fd);
    ftruncateSync(fd, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    const after = lstatSync(filePath);
    if (!isSameScrubTarget(after, current)) {
      return { status: 'failed', reason: 'unsafe_path' };
    }
    unlinkSync(filePath);
    syncDirectoryBestEffort(dirname(filePath));
    return { status: 'scrubbed' };
  } catch {
    return { status: 'failed', reason: 'scrub_failed' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function isSafeScrubCandidate(current: Stats, expected?: Stats) {
  if (!isSafeLegacyFile(current) || current.size > MAX_LEGACY_CREDENTIAL_BYTES) {
    return false;
  }
  return !expected || (current.dev === expected.dev && current.ino === expected.ino);
}

function isOpenedScrubTarget(opened: Stats, current: Stats) {
  return opened.isFile()
    && opened.dev === current.dev
    && opened.ino === current.ino
    && opened.nlink === 1;
}

function isSameScrubTarget(after: Stats, current: Stats) {
  return !after.isSymbolicLink()
    && after.dev === current.dev
    && after.ino === current.ino;
}

function overwriteWithZeros(fd: number, size: number) {
  const zeros = Buffer.alloc(Math.min(Math.max(size, 1), MAX_LEGACY_CREDENTIAL_BYTES));
  let offset = 0;
  while (offset < size) {
    const length = Math.min(zeros.length, size - offset);
    const written = writeSync(fd, zeros, 0, length, offset);
    if (written <= 0) {
      throw new Error('Unable to scrub legacy credential file.');
    }
    offset += written;
  }
}

function syncDirectoryBestEffort(directory: string) {
  let fd: number | undefined;
  try {
    fd = openSync(directory, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory fsync is unavailable on some platforms.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function normalizeWeixinCredentials(input: unknown, fallbackSavedAt: string): WeixinCredentials | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const token = normalizeWeixinToken(record.token);
  if (!token) return null;
  const baseUrl = readOptionalCredentialField(record.baseUrl);
  const botId = readOptionalCredentialField(record.botId);
  const userId = readOptionalCredentialField(record.userId);
  if (baseUrl === INVALID_FIELD || botId === INVALID_FIELD || userId === INVALID_FIELD) {
    return null;
  }
  const savedAt = normalizeSavedAt(record.savedAt, fallbackSavedAt);
  if (!savedAt) return null;
  registerSecretForRedaction(token);
  return {
    token,
    ...(baseUrl ? { baseUrl } : {}),
    ...(botId ? { botId } : {}),
    ...(userId ? { userId } : {}),
    savedAt,
  };
}

function normalizeWeixinToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  if (
    !token
    || token.length > MAX_TOKEN_LENGTH
    || isMaskedSecret(token)
    || containsControlCharacter(token)
  ) {
    return null;
  }
  return token;
}

function normalizeSavedAt(value: unknown, fallbackSavedAt: string): string | null {
  if (value === undefined || value === null || value === '') {
    return fallbackSavedAt;
  }
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > MAX_FIELD_LENGTH
    || containsControlCharacter(value)
  ) {
    return null;
  }
  return value.trim();
}

function parseStoredWeixinCredentials(value: string): WeixinCredentials | null {
  try {
    return normalizeWeixinCredentials(JSON.parse(value), new Date().toISOString());
  } catch {
    return null;
  }
}

function readOptionalCredentialField(value: unknown): string | undefined | typeof INVALID_FIELD {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    return INVALID_FIELD;
  }
  const normalized = value.trim();
  if (normalized.length > MAX_FIELD_LENGTH || containsControlCharacter(normalized)) {
    return INVALID_FIELD;
  }
  return normalized || undefined;
}

function containsControlCharacter(value: string) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function sameStoredCredentials(left: WeixinCredentials, right: WeixinCredentials) {
  return left.savedAt === right.savedAt && sameCredentialIdentity(left, right);
}

function sameCredentialIdentity(left: WeixinCredentials, right: WeixinCredentials) {
  return left.token === right.token
    && (left.baseUrl || '') === (right.baseUrl || '')
    && (left.botId || '') === (right.botId || '')
    && (left.userId || '') === (right.userId || '');
}

function errnoCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
