import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { ThreadSubmissionDispatcher } from './thread-submission-dispatcher.js';
import type { ThreadSubmission } from './store/submission-store.js';
import { asRunId, isTerminalRunLifecycle } from '../execution/run-contracts.js';
import {
  beginManagedRunCancellation,
  cancelQueuedManagedSubmission,
  finalizeManagedRunCancellation,
} from './canonical-submission-admission.js';

type InterruptAcpInput = {
  runId: string;
  store: LocalCoreAcpStore;
  submissionDispatcher: ThreadSubmissionDispatcher;
  runThreadMap: Map<string, string>;
  cancelDurableThread: (threadId: string) => Promise<void>;
  sessionInterruptRun: (runId: string) => Promise<{ interrupted: boolean }>;
  stopScreenSessions: (runId: string) => Promise<unknown> | unknown;
  log?: (message: string) => void;
};

export async function interruptAcpRun(
  input: InterruptAcpInput,
): Promise<{ interrupted: boolean }> {
  const { runId, store } = input;
  const initialSubmission = store.submissions.byRun(runId);
  const reason = 'cancelled_by_user';
  const cancellation = await beginManagedRunCancellation(store, runId, reason);
  const managed = cancellation.managed;
  const submission = store.submissions.byRun(runId) ?? initialSubmission;
  const snapshot = managed ? await store.runCoordinator.getSnapshot(asRunId(runId)) : undefined;
  const queued = submission?.status === 'pending'
    || isQueuedManaged(managed, snapshot, initialSubmission, submission);
  const result = queued
    ? cancelQueuedSubmission(input, runId, submission, initialSubmission)
    : await interruptNonQueuedSubmission(input, runId, submission, cancellation.threadId, managed);
  if (!managed) return result;

  let pendingReconciliation = await cancelManagedDescendants(input, runId, reason);
  const finalized = await finalizeManagedRunCancellation(store, runId, reason, input.log);
  pendingReconciliation ||= !finalized.finalized || finalized.pendingReconciliation;
  if (pendingReconciliation) {
    input.log?.(`Managed cancellation for ${runId} awaits reconciliation.`);
  }
  return { interrupted: result.interrupted && !pendingReconciliation };
}

function isQueuedManaged(
  managed: boolean,
  snapshot: Awaited<ReturnType<LocalCoreAcpStore['runCoordinator']['getSnapshot']>> | undefined,
  initialSubmission: ThreadSubmission | undefined,
  submission: ThreadSubmission | undefined,
): boolean {
  return Boolean(managed && !snapshot?.activeAttempt
    && (initialSubmission?.status === 'pending' || submission?.status === 'pending'));
}

async function cancelManagedDescendants(
  input: InterruptAcpInput,
  runId: string,
  reason: string,
): Promise<boolean> {
  let pendingReconciliation = false;
  for (const descendantRunId of input.store.runOrchestrator.listDescendantRunIds(asRunId(runId))) {
    const descendant = await input.store.runCoordinator.getRun(descendantRunId);
    if (descendant && !isTerminalRunLifecycle(descendant.lifecycleState)) {
      await cancelDescendant(input, descendantRunId, descendant.threadId);
    }
    const finalized = await finalizeManagedRunCancellation(
      input.store,
      descendantRunId,
      reason,
      input.log,
    );
    pendingReconciliation ||= !finalized.finalized || finalized.pendingReconciliation;
  }
  return pendingReconciliation;
}

async function cancelDescendant(
  input: InterruptAcpInput,
  descendantRunId: string,
  threadId: string,
) {
  const submission = input.store.submissions.byRun(descendantRunId);
  const snapshot = await input.store.runCoordinator.getSnapshot(asRunId(descendantRunId));
  if (!snapshot?.activeAttempt || submission?.status === 'pending') {
    if (submission) {
      cancelQueuedManagedSubmission({
        store: input.store,
        submissionDispatcher: input.submissionDispatcher,
        runId: descendantRunId,
        submission,
      });
    }
    return;
  }
  await interruptNonQueuedSubmission(input, descendantRunId, submission, threadId, true);
}

function cancelQueuedSubmission(
  input: { store: LocalCoreAcpStore; submissionDispatcher: ThreadSubmissionDispatcher },
  runId: string,
  submission: ThreadSubmission | undefined,
  initialSubmission: ThreadSubmission | undefined,
): { interrupted: boolean } {
  const target = submission ?? initialSubmission;
  if (target) {
    cancelQueuedManagedSubmission({
      store: input.store,
      submissionDispatcher: input.submissionDispatcher,
      runId,
      submission: target,
    });
  }
  return { interrupted: true };
}

async function interruptNonQueuedSubmission(
  input: InterruptAcpInput,
  runId: string,
  submission: ThreadSubmission | undefined,
  fallbackThreadId: string | undefined,
  managed: boolean,
): Promise<{ interrupted: boolean }> {
  if (submission?.runtimeType === 'pi-durable' && ['dispatching', 'running'].includes(submission.status)) {
    input.store.submissions.finish(submission.id, 'interrupted', { runId }, 'Cancelled by the user.');
    input.store.updateRun(runId, submission.threadId, 'interrupted');
    if (submission.taskId) {
      input.store.updateAgentTask(submission.taskId, { status: 'cancelled', summary: 'Request cancelled.' });
    }
    await input.cancelDurableThread(submission.threadId);
    return { interrupted: true };
  }
  const threadId = submission?.threadId ?? fallbackThreadId;
  if (managed && threadId && !input.runThreadMap.has(runId)) input.runThreadMap.set(runId, threadId);
  const result = await input.sessionInterruptRun(runId);
  await input.stopScreenSessions(runId);
  return result;
}
