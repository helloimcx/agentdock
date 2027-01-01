import type { ButlerBlockedReason, ButlerDelegation, ButlerTask } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import { childHasOutstandingExecution, workspaceBusy } from './butler-observation.js';

type ButlerQueueEntry = Pick<ButlerDelegation, 'id' | 'priority' | 'queuedSince' | 'updatedAt'>;
type QueueContext = { taskId: string };
type ReadyDelegation = { task: ButlerTask; delegation: ButlerDelegation };
type TaskReader = (taskId: string) => ButlerTask | undefined;
type ReadyResolver = (taskId: string, delegationId: string) => ReadyDelegation | undefined;
type DelegationDispatcher = (task: ButlerTask, delegation: ButlerDelegation) => Promise<void>;
type ErrorHandler = (error: unknown) => void;
type QueueState = { ready: boolean; failed?: boolean; queueReason?: string; blockedReason?: ButlerBlockedReason };

export function compareButlerQueueOrder(left: ButlerQueueEntry, right: ButlerQueueEntry): number {
  return (right.priority || 0) - (left.priority || 0)
    || queueTime(left).localeCompare(queueTime(right));
}

function queueTime(entry: ButlerQueueEntry): string {
  return entry.queuedSince || entry.updatedAt;
}

export function readyButlerDelegation(store: LocalCoreAcpStore, taskId: string, delegationId: string): ReadyDelegation | undefined {
  const task = store.butler.get(taskId);
  const delegation = task?.delegations.find((item) => item.id === delegationId);
  if (!task || !delegation || task.cancellationRequested) return undefined;
  const queueState = evaluateDelegationQueueState(task, delegation, store);
  if (queueState.failed) {
    store.butler.updateDelegation(delegation.id, { status: 'failed', queueReason: undefined, blockingDelegationId: undefined,
      queuePosition: undefined, queuedSince: undefined, error: 'A required bot task did not complete.' });
    return undefined;
  }
  if (!queueState.ready) {
    updateQueueState(store, delegation, queueState);
    return undefined;
  }
  return { task, delegation };
}

function updateQueueState(store: LocalCoreAcpStore, delegation: ButlerDelegation, queueState: QueueState): void {
  if (delegation.status !== 'queued' || (delegation.queueReason === queueState.queueReason
    && (!queueState.blockedReason || delegation.blockedReason === queueState.blockedReason))) return;
  store.butler.updateDelegation(delegation.id, {
    queueReason: queueState.queueReason,
    queuedSince: delegation.queuedSince || new Date().toISOString(),
    ...(queueState.blockedReason ? { blockedReason: queueState.blockedReason } : {}),
  });
}

export async function dispatchExistingDelegations(contexts: QueueContext[], getTask: TaskReader,
  resolveReady: ReadyResolver, dispatch: DelegationDispatcher, onError: ErrorHandler): Promise<void> {
  for (const context of contexts) {
    try {
      const task = getTask(context.taskId);
      if (!task || task.cancellationRequested) continue;
      const existing = task.delegations.filter((delegation) => delegation.status !== 'queued' || delegation.deliveryState !== 'pending')
        .sort((left, right) => (right.priority || 0) - (left.priority || 0));
      for (const delegation of existing) {
        const ready = resolveReady(task.id, delegation.id);
        if (ready) await dispatch(ready.task, ready.delegation);
      }
    } catch (error) {
      onError(error);
    }
  }
}

export async function dispatchQueuedDelegations(contexts: QueueContext[], getTask: TaskReader,
  resolveReady: ReadyResolver, dispatch: DelegationDispatcher, onError: ErrorHandler): Promise<void> {
  const candidates: Array<{ taskId: string; delegation: ButlerDelegation }> = [];
  for (const context of contexts) {
    try {
      const task = getTask(context.taskId);
      if (!task || task.cancellationRequested) continue;
      for (const delegation of task.delegations) {
        if (delegation.status !== 'queued' || delegation.deliveryState !== 'pending') continue;
        const ready = resolveReady(task.id, delegation.id);
        if (ready) candidates.push({ taskId: task.id, delegation: ready.delegation });
      }
    } catch (error) {
      onError(error);
    }
  }
  candidates.sort((left, right) => compareButlerQueueOrder(left.delegation, right.delegation));
  for (const candidate of candidates) {
    try {
      const ready = resolveReady(candidate.taskId, candidate.delegation.id);
      if (ready) await dispatch(ready.task, ready.delegation);
    } catch (error) {
      onError(error);
    }
  }
}

function evaluateDelegationQueueState(task: ButlerTask, delegation: ButlerDelegation, store: LocalCoreAcpStore): QueueState {
  const dependencies = (delegation.dependsOn || []).map((key) => task.delegations.find((item) => item.key === key)!);
  if (dependencies.some((item) => ['failed', 'cancelled'].includes(item.status))) return { ready: false, failed: true };
  const incompleteKeys = (delegation.dependsOn || []).filter((key) => task.delegations.find((item) => item.key === key)?.status !== 'completed');
  if (incompleteKeys.length > 0) return { ready: false, queueReason: `waiting_dependency:${incompleteKeys.join(',')}` };
  if (delegation.threadId && childHasOutstandingExecution(store, delegation.threadId)) {
    return { ready: false, queueReason: 'waiting_thread' };
  }
  const maxConcurrency = delegation.transport === 'channel' ? 1 : (task.trackingPolicy?.maxWorkspaceConcurrency || 4);
  if (delegation.status === 'queued' && workspaceBusy(store, delegation.workspaceId, delegation.threadId, maxConcurrency)) {
    return { ready: false, queueReason: 'workspace_busy', blockedReason: 'workspace_busy' };
  }
  return { ready: true };
}
