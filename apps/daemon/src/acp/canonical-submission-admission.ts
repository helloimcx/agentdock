import type { EventBus } from '@cc/plugin-sdk';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { LocalThreadRow } from './store/acp-store-types.js';
import type { SubmissionStatus, ThreadSubmission } from './store/submission-store.js';
import {
  LeaseLostError,
  RunConflictError,
  asPrincipalId,
  asRunId,
  isTerminalRunLifecycle,
} from '../execution/run-contracts.js';
import { OperationBarrierError } from '../execution/operation-contracts.js';
import { settleManagedChildRelationship } from './managed-run-dispatch-support.js';

type CanonicalAdmission = {
  readonly runId: string;
  readonly submissionId: string;
  readonly requestId: string;
  readonly operationKind: string;
};

type CanonicalSendOptions = {
  requestId?: string;
  operationKind?: 'message' | 'action';
  onRunAdmitted?: (runId: string) => void;
};

type CanonicalSubmissionDispatcher = {
  remember(id: string, config: LocalCoreProjectConfig, options: CanonicalSendOptions): void;
  drain(threadId: string): Promise<void>;
  forget(id: string): void;
};

export function createSubmissionAgentTask(input: {
  store: LocalCoreAcpStore;
  row: LocalThreadRow;
  threadId: string;
  runId: string;
  content: string;
  config: LocalCoreProjectConfig;
}) {
  const { store, row, threadId, runId, content, config } = input;
  return store.createAgentTask({
    workspaceId: row.workspace_id,
    deviceId: 'local',
    runtimeId: row.agent_type,
    threadId,
    runId,
    title: content.trim().slice(0, 80) || row.title || 'Agent task',
    prompt: content,
    status: 'queued',
    metadata: {
      execution: config.execution || {
        mode: config.sandbox?.enabled ? 'sandbox' : 'local',
        transport: config.sandbox?.enabled ? `sandbox-${config.sandbox.transport}-stdio-proxy` : 'stdio',
      },
      ...(config.sandbox?.enabled
        ? {
            sandbox: {
              provider: config.sandbox.provider,
              image: config.sandbox.image,
              transport: config.sandbox.transport,
              acpPort: config.sandbox.acpPort,
              stateScope: config.sandbox.stateScope,
              stateMount: config.sandbox.stateMount || null,
            },
          }
        : {}),
    },
  });
}

export function attachCanonicalSubmission(input: {
  store: LocalCoreAcpStore;
  threadId: string;
  row: LocalThreadRow;
  content: string;
  config: LocalCoreProjectConfig;
  canonical: CanonicalAdmission;
}) {
  const { store, threadId, row, content, config, canonical } = input;
  return store.submissions.attachPreAdmitted({
    threadId,
    requestId: canonical.requestId,
    operationKind: canonical.operationKind,
    runtimeType: row.agent_type,
    runId: canonical.runId,
    submissionId: canonical.submissionId,
  }, (submission) => {
    const appended = store.appendMessageInTransaction(threadId, 'user', content, 'final');
    const task = createSubmissionAgentTask({
      store,
      row,
      threadId,
      runId: submission.runId,
      content,
      config,
    });
    return { messageId: appended.id, taskId: task.taskId };
  });
}

export async function admitCanonicalSubmission(input: {
  store: LocalCoreAcpStore;
  eventBus: EventBus;
  submissionDispatcher: CanonicalSubmissionDispatcher;
  threadId: string;
  row: LocalThreadRow;
  content: string;
  config: LocalCoreProjectConfig;
  options: CanonicalSendOptions;
  canonical: CanonicalAdmission;
  log?: (message: string) => void;
}): Promise<{
  runId: string;
  submissionId: string;
  status: SubmissionStatus;
  deduplicated: boolean;
}> {
  const { store, eventBus, submissionDispatcher, threadId, row, content, config, options, canonical, log } = input;
  if (options.requestId !== canonical.requestId || (options.operationKind ?? 'message') !== canonical.operationKind) {
    throw new Error('Canonical admission does not match the submitted request.');
  }
  const attached = attachCanonicalSubmission({
    store,
    threadId,
    row,
    content,
    config,
    canonical,
  });
  options.onRunAdmitted?.(canonical.runId);
  if (attached.submission.status === 'pending') {
    submissionDispatcher.remember(attached.submission.id, config, options);
  }
  if (!attached.deduplicated) {
    eventBus.emit({ type: 'thread.message.accepted', payload: {
      threadId, workspaceId: row.workspace_id, role: 'user', content, kind: 'final', source: 'user',
    } });
  }
  setImmediate(() => { void submissionDispatcher.drain(threadId).catch((error) => log?.(`submission dispatch failed: ${String(error)}`)); });
  return {
    runId: canonical.runId,
    submissionId: attached.submission.id,
    status: attached.submission.status,
    deduplicated: attached.deduplicated,
  };
}

export async function beginManagedRunCancellation(
  store: LocalCoreAcpStore,
  runId: string,
  reason: string,
): Promise<{ managed: boolean; threadId?: string }> {
  const runCoordinator = store.runCoordinator;
  const managedRuns = store.managedRuns;
  if (!runCoordinator || !managedRuns) return { managed: false };
  const run = await runCoordinator.getRun(asRunId(runId));
  if (!run || !(await managedRuns.isManagedRun(runId))) return { managed: false };
  if (!isTerminalRunLifecycle(run.lifecycleState) && run.lifecycleState !== 'needs_reconciliation') {
    await store.runOrchestrator.cancelSubtree({
      runId: asRunId(runId),
      reason,
      requestedBy: run.principalId
        ?? asPrincipalId(run.kind === 'external' ? 'principal:external' : 'principal:local'),
    });
  }
  return { managed: true, threadId: run.threadId };
}

export function cancelQueuedManagedSubmission(input: {
  store: LocalCoreAcpStore;
  submissionDispatcher: CanonicalSubmissionDispatcher;
  runId: string;
  submission: ThreadSubmission;
}): void {
  const { store, submissionDispatcher, runId, submission } = input;
  store.submissions.finish(submission.id, 'interrupted', undefined, 'Queued submission cancelled.');
  store.updateRun(runId, submission.threadId, 'interrupted');
  if (submission.taskId) store.updateAgentTask(submission.taskId, { status: 'cancelled' });
  submissionDispatcher.forget(submission.id);
}

export async function finalizeManagedRunCancellation(
  store: LocalCoreAcpStore,
  runId: string,
  reason: string,
  log?: (message: string) => void,
): Promise<{ readonly finalized: boolean; readonly pendingReconciliation: boolean }> {
  try {
    await store.managedRuns.finalizeCancellation(runId, reason);
  } catch (error) {
    if (
      error instanceof OperationBarrierError
      || error instanceof LeaseLostError
      || error instanceof RunConflictError
    ) {
      log?.(`Managed Run ${runId} cancellation awaits reconciliation: ${error.message}`);
      return { finalized: false, pendingReconciliation: true };
    }
    throw error;
  }
  const relationship = await settleManagedChildRelationship({
    store,
    runId,
    reason: 'managed_run_canceled',
    ...(log ? { log } : {}),
  });
  return {
    finalized: true,
    pendingReconciliation: Boolean(relationship.error),
  };
}
