import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { SecretKeyProvider } from '../../daemon/src/security/secret-key-provider.js';

export interface DaemonCredentials {
  readonly token: string;
  readonly tokenPath: string;
  readonly secretsKeyPath: string;
}

export interface DaemonCredentialProbeOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Verifies that the daemon on the Core endpoint both enforces authentication
 * and accepts this installation's credential. An auth-off or foreign daemon is
 * rejected even if it answers the public health check.
 */
export async function verifyDaemonCredential(options: DaemonCredentialProbeOptions): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 1000;

  const requestRuntime = async (headers?: Record<string, string>) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(`${baseUrl}/runtime`, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers,
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const unauthenticated = await requestRuntime();
  if (!unauthenticated || unauthenticated.status !== 401) {
    return false;
  }
  const authenticated = await requestRuntime({
    Authorization: `Bearer ${options.token}`,
  });
  if (!authenticated || authenticated.status !== 200) {
    return false;
  }
  try {
    const payload = await authenticated.json() as { ok?: boolean };
    return payload?.ok === true;
  } catch {
    return false;
  }
}

function daemonRuntimeDir(userDataPath: string): string {
  return join(userDataPath, 'runtime');
}

function ensureDaemonRuntimeDir(userDataPath: string): string {
  const runtimeDir = daemonRuntimeDir(userDataPath);
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(runtimeDir, 0o700);
    } catch {
      // Best-effort tightening; the directory may be managed by an OS sandbox.
    }
  }
  return runtimeDir;
}

function readExistingToken(tokenPath: string): string | null {
  let stat;
  try {
    stat = lstatSync(tokenPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read daemon API token from symbolic link: ${tokenPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Daemon API token path is not a regular file: ${tokenPath}`);
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error(`Daemon API token file must be owner-only (0600): ${tokenPath}`);
  }
  const token = readFileSync(tokenPath, 'utf8').trim();
  if (token.length < 16) {
    throw new Error(`Daemon API token file is invalid or too short: ${tokenPath}`);
  }
  return token;
}

export function ensureDaemonCredentials(userDataPath: string): DaemonCredentials {
  const runtimeDir = ensureDaemonRuntimeDir(userDataPath);
  const tokenPath = join(runtimeDir, 'api-token');
  const secretsKeyPath = join(runtimeDir, 'secrets.key');
  new SecretKeyProvider({ env: {}, keyFilePath: secretsKeyPath }).load();
  const existing = readExistingToken(tokenPath);
  if (existing) {
    return { token: existing, tokenPath, secretsKeyPath };
  }
  const token = randomBytes(32).toString('hex');
  try {
    const handle = openSync(
      tokenPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      writeSync(handle, `${token}\n`);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    return { token, tokenPath, secretsKeyPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = readExistingToken(tokenPath);
      if (raced) {
        return { token: raced, tokenPath, secretsKeyPath };
      }
    }
    throw error;
  }
}
