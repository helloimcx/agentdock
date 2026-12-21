import type { DatabaseSync } from 'node:sqlite';
import type { AgentTask, ThreadDetail } from '@cc/superai-contracts';
import type { SqliteRunStore } from '../../execution/sqlite-run-store.js';
import { asRunId, type RunSnapshot } from '../../execution/run-contracts.js';
import type { LocalAgentTaskStore } from './agent-task-store.js';
import { runInReadTransaction } from './sqlite-transaction.js';
import type { LocalSubmissionStore } from './submission-store.js';
import type { LocalThreadRuntimeStore } from './thread-runtime-store.js';
import type { LocalThreadStore } from './thread-store.js';

export interface LocalCoreRunSnapshotState<T> {
  readonly threadId: string;
  readonly task?: AgentTask;
  readonly thread?: ThreadDetail;
  readonly canonicalSnapshot?: RunSnapshot;
  readonly additional: T;
}

export function readLocalCoreRunSnapshotState<T>(
  dependencies: {
    readonly db: DatabaseSync;
    readonly runStore: SqliteRunStore;
    readonly threads: LocalThreadStore;
    readonly agentTasks: LocalAgentTaskStore;
  },
  runId: string,
  readAdditional: (threadId: string) => T,
): LocalCoreRunSnapshotState<T> {
  return runInReadTransaction(dependencies.db, () => {
    const task = dependencies.agentTasks.getByRunId(runId);
    const legacyRun = dependencies.threads.getRun(runId);
    const threadId = task?.threadId || legacyRun?.thread_id || '';
    const canonicalSnapshot = dependencies.runStore.getSnapshotSync(asRunId(runId));
    const thread = threadId
      ? readRunThreadForSnapshot(dependencies.threads, threadId, task)
      : undefined;
    return {
      threadId,
      ...(task ? { task } : {}),
      ...(thread ? { thread } : {}),
      ...(canonicalSnapshot ? { canonicalSnapshot } : {}),
      additional: readAdditional(threadId),
    };
  });
}

function readRunThreadForSnapshot(
  threads: LocalThreadStore,
  threadId: string,
  task: AgentTask | undefined,
): ThreadDetail | undefined {
  if (!threads.getRow(threadId)) return undefined;
  const startedAtMs = Date.parse(task?.startedAt || task?.createdAt || '');
  if (!Number.isFinite(startedAtMs)) {
    return threads.get(threadId, []);
  }
  const thread = threads.get(threadId, [], { limit: 1 });
  const runMessages = threads.listAssistantRunMessagesSince(
    threadId,
    new Date(startedAtMs).toISOString(),
    { includeToolCall: true },
  );
  const { firstSeq: _windowFirstSeq, lastSeq: _windowLastSeq, ...threadMeta } = thread;
  return {
    ...threadMeta,
    messages: runMessages.map((message) => ({ ...message, role: 'assistant' as const })),
    hasMore: runMessages.length < threadMeta.historyCount,
  };
}

export function appendLocalCoreRunFinalMessage(
  dependencies: {
    readonly db: DatabaseSync;
    readonly submissions: LocalSubmissionStore;
    readonly threads: LocalThreadStore;
    readonly threadRuntime: LocalThreadRuntimeStore;
  },
  runId: string,
  threadId: string,
  content: string,
) {
  dependencies.db.exec('BEGIN IMMEDIATE');
  try {
    const existing = dependencies.submissions.getFinal(runId);
    if (existing) {
      if (existing.threadId !== threadId || existing.content !== content) {
        throw new Error('Run already has a different final result.');
      }
      dependencies.threadRuntime.clearPartial(threadId, runId);
      dependencies.db.exec('COMMIT');
      return undefined;
    }
    const message = dependencies.threads.appendMessageInTransaction(threadId, 'assistant', content, 'final');
    dependencies.submissions.saveFinal(runId, threadId, content, message.id);
    dependencies.threadRuntime.clearPartial(threadId, runId);
    dependencies.db.exec('COMMIT');
    return message;
  } catch (error) {
    dependencies.db.exec('ROLLBACK');
    throw error;
  }
}
