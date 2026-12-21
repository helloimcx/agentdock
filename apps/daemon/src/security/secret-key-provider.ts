import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname } from 'node:path';
import { SECRET_KEY_BYTES } from './secret-crypto.js';

const SECRET_KEY_VERSION = 1;
export const SECRET_KEY_FILE_ENV = 'AGENTDOCK_SECRETS_KEY_FILE';
export const SECRET_KEY_ENV = 'AGENTDOCK_SECRETS_KEY';

const INVALID_KEY_MESSAGE = 'Invalid secret key: expected 32 bytes encoded as 64-character hex or base64.';

export type SecretKeyMaterial = string | Uint8Array;
export type SecretKeySource = 'explicit' | 'env-file' | 'environment' | 'key-file' | 'generated-file';

export interface SecretKeyProviderOptions {
  key?: SecretKeyMaterial;
  keyFilePath?: string;
  env?: Record<string, string | undefined>;
}

export interface LoadedSecretKey {
  key: Buffer;
  keyVersion: number;
  source: SecretKeySource;
}

export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretKeyError';
  }
}

export class SecretKeyProvider {
  private cached?: LoadedSecretKey;

  constructor(private readonly options: SecretKeyProviderOptions = {}) {}

  load(): LoadedSecretKey {
    this.cached ??= this.resolveKey();
    return {
      ...this.cached,
      key: Buffer.from(this.cached.key),
    };
  }

  getKey(): Buffer {
    return this.load().key;
  }

  getKeyVersion(): number {
    return this.load().keyVersion;
  }

  getSource(): SecretKeySource {
    return this.load().source;
  }

  private resolveKey(): LoadedSecretKey {
    if (this.options.key !== undefined) {
      return {
        key: decodeSecretKey(this.options.key),
        keyVersion: SECRET_KEY_VERSION,
        source: 'explicit',
      };
    }

    const env = this.options.env ?? process.env;
    const envFilePath = normalizeOptionalString(env[SECRET_KEY_FILE_ENV]);
    if (envFilePath) {
      return {
        key: readSecretKeyFile(envFilePath, { requireOwnerOnlyDirectory: false }),
        keyVersion: SECRET_KEY_VERSION,
        source: 'env-file',
      };
    }

    const envKey = normalizeOptionalString(env[SECRET_KEY_ENV]);
    if (envKey) {
      return {
        key: decodeSecretKey(envKey),
        keyVersion: SECRET_KEY_VERSION,
        source: 'environment',
      };
    }

    const keyFilePath = normalizeOptionalString(this.options.keyFilePath, false);
    if (keyFilePath) {
      if (lstatIfExists(keyFilePath) === null) {
        return {
          key: generateSecretKeyFile(keyFilePath),
          keyVersion: SECRET_KEY_VERSION,
          source: 'generated-file',
        };
      }
      return {
        key: readSecretKeyFile(keyFilePath, { requireOwnerOnlyDirectory: true }),
        keyVersion: SECRET_KEY_VERSION,
        source: 'key-file',
      };
    }

    throw new SecretKeyError('No secret key source is configured.');
  }
}

export function decodeSecretKey(material: SecretKeyMaterial): Buffer {
  if (material instanceof Uint8Array) {
    if (material.byteLength !== SECRET_KEY_BYTES) {
      throw new SecretKeyError(INVALID_KEY_MESSAGE);
    }
    return Buffer.from(material);
  }

  if (typeof material !== 'string') {
    throw new SecretKeyError(INVALID_KEY_MESSAGE);
  }

  const normalized = material.trim();
  if (/^[0-9a-fA-F]{64}$/.test(normalized)) {
    return Buffer.from(normalized, 'hex');
  }

  const decoded = decodeBase64Key(normalized);
  if (decoded) return decoded;
  throw new SecretKeyError(INVALID_KEY_MESSAGE);
}

function decodeBase64Key(value: string): Buffer | null {
  let normalized: string;
  if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) {
    normalized = value.endsWith('=') ? value : `${value}=`;
  } else if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
    normalized = `${value.replace(/-/g, '+').replace(/_/g, '/')}=`;
  } else {
    return null;
  }

  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.byteLength !== SECRET_KEY_BYTES || decoded.toString('base64') !== normalized) {
    return null;
  }
  return decoded;
}

function readSecretKeyFile(filePath: string, options: {
  requireOwnerOnlyDirectory: boolean;
}): Buffer {
  if (options.requireOwnerOnlyDirectory) {
    assertOwnerOnlyDirectory(dirname(filePath));
  }

  let expected: Stats;
  try {
    expected = lstatSync(filePath);
  } catch {
    throw new SecretKeyError('Unable to access secret key file.');
  }
  assertRegularFile(expected, 'Secret key file');
  assertOwnerOnlyFilePermissions(expected.mode);

  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags);
    const opened = fstatSync(fd);
    assertRegularFile(opened, 'Secret key file');
    if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new SecretKeyError('Secret key file changed while it was being opened.');
    }
    assertOwnerOnlyFilePermissions(opened.mode);
    return decodeSecretKey(readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error instanceof SecretKeyError) throw error;
    throw new SecretKeyError('Unable to read secret key file.');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The read result or safe failure above is already decided.
      }
    }
  }
}

function generateSecretKeyFile(filePath: string): Buffer {
  assertOwnerOnlyDirectory(dirname(filePath));
  const generated = randomBytes(SECRET_KEY_BYTES);
  const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let fd: number | undefined;

  try {
    const flags = constants.O_WRONLY
      | constants.O_CREAT
      | constants.O_EXCL
      | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tempPath, flags, 0o600);
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600);
    }
    writeFileSync(fd, `${generated.toString('hex')}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    try {
      linkSync(tempPath, filePath);
      return generated;
    } catch (error) {
      if (errnoCode(error) === 'EEXIST') {
        return readSecretKeyFile(filePath, { requireOwnerOnlyDirectory: true });
      }
      throw new SecretKeyError('Unable to create secret key file.');
    }
  } catch (error) {
    if (error instanceof SecretKeyError) throw error;
    throw new SecretKeyError('Unable to create secret key file.');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort cleanup; the primary error is reported below.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // The exclusive hard link is authoritative; a leftover temp file is owner-only.
    }
  }
}

function assertOwnerOnlyDirectory(directory: string) {
  let stat = lstatIfExists(directory);
  if (stat === null) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new SecretKeyError('Unable to create secret key directory.');
    }
    stat = lstatIfExists(directory);
  }
  if (stat === null) {
    throw new SecretKeyError('Unable to access secret key directory.');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SecretKeyError('Secret key directory must be a real directory.');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new SecretKeyError('Secret key directory permissions must be owner-only (0700).');
  }
}

function assertRegularFile(stat: Stats, label: string) {
  if (stat.isSymbolicLink()) {
    throw new SecretKeyError(`${label} must not be a symbolic link.`);
  }
  if (!stat.isFile()) {
    throw new SecretKeyError(`${label} must be a regular file.`);
  }
}

function assertOwnerOnlyFilePermissions(mode: number) {
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
    throw new SecretKeyError('Secret key file permissions must be owner-only (0600).');
  }
}

function lstatIfExists(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw new SecretKeyError('Unable to access secret key path.');
  }
}

function normalizeOptionalString(value: string | undefined, trim = true): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = trim ? value.trim() : value;
  return normalized.trim().length > 0 ? normalized : undefined;
}

function errnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}
