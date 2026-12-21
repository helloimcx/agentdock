import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SecretKeyProvider } from '../../security/secret-key-provider.js';

export function prepareLocalCoreAcpRuntime(userDataPath: string): {
  dbPath: string;
  keyProvider: SecretKeyProvider;
} {
  const dbPath = join(userDataPath, 'runtime', 'local-core.db');
  const runtimeDir = dirname(dbPath);
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(runtimeDir, 0o700);
    } catch {
      // Key-file validation below fails closed if owner-only access cannot be ensured.
    }
  }
  const keyProvider = new SecretKeyProvider({
    keyFilePath: join(runtimeDir, 'secrets.key'),
  });
  keyProvider.load();
  return { dbPath, keyProvider };
}
