import type { ThreadDetail, ThreadGetOptions, ThreadSummary } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';

/** The persisted read contract is async, regardless of the selected database or agent runtime. */
export interface ThreadHistoryReadPort {
  listThreads(workspaceId: string): Promise<ThreadSummary[]>;
  getThread(threadId: string, options?: ThreadGetOptions): Promise<ThreadDetail>;
}
export function sqliteThreadHistoryReadPort(store: Pick<LocalCoreAcpStore, 'listThreadSummaries' | 'getThread'>): ThreadHistoryReadPort {
  return {
    async listThreads(workspaceId) { return store.listThreadSummaries(workspaceId); },
    async getThread(threadId, options) { return store.getThread(threadId, [], options); },
  };
}
