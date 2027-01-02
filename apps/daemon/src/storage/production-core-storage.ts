import { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';

/** Composition seam for the current production backend; selection happens before any persistent state creation. */
export function openProductionCoreStore(userDataPath: string, storage: 'sqlite'): LocalCoreAcpStore {
  if (storage !== 'sqlite') throw Error('Production Core storage: unsupported backend.');
  return new LocalCoreAcpStore(userDataPath);
}
