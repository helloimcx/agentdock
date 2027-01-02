import { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';

/** The regular daemon owns the complete Core store. A narrow PG pilot is not a valid fallback. */
export function selectProductionCoreStorage(env: Record<string, string | undefined> = process.env): 'sqlite' {
  const mode = env.AGENTDOCK_CORE_STORAGE;
  if ((mode !== undefined && mode !== 'sqlite') || env.AGENTDOCK_CORE_POSTGRES_CONFIG_FILE !== undefined) {
    throw Error('Production Core storage: PostgreSQL is not yet available for the complete production Core. No fallback or database was opened.');
  }
  return 'sqlite';
}

/** Composition seam for the current production backend; selection happens before any persistent state creation. */
export function openProductionCoreStore(userDataPath: string, storage: 'sqlite'): LocalCoreAcpStore {
  if (storage !== 'sqlite') throw Error('Production Core storage: unsupported backend.');
  return new LocalCoreAcpStore(userDataPath);
}
