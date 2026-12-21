import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import { asOperationId, asRunId } from '../execution/run-contracts.js';
import { projectObservedAcpOperation } from '../execution/route-execution.js';

export type ObservedAcpToolEvent = {
  readonly runId: string;
  readonly toolName: string;
  readonly callId?: string;
  readonly status: 'running' | 'completed' | 'failed' | 'unknown';
};

/**
 * Persists ACP tool events strictly as observed Operations. They are useful
 * history but never carry replay authority or managed dispatch semantics.
 */
export function createObservedAcpOperationRecorder(
  store: LocalCoreAcpStore,
  log?: (message: string) => void,
  isManagedCall?: (runId: string, callId: string) => boolean,
): (event: ObservedAcpToolEvent) => void {
  return (event) => {
    if (!event.callId?.trim()) return;
    if (isManagedCall?.(event.runId, event.callId)) return;
    const fence = store.managedRuns.getFence(event.runId);
    if (!fence && store.managedRuns.isKnownManagedRun(event.runId)) {
      log?.(`Observed ACP operation projection rejected for ${event.callId}: managed Run ${event.runId} has no active fence.`);
      return;
    }
    const projection = projectObservedAcpOperation({
      callId: event.callId,
      toolName: event.toolName,
      runId: event.runId,
      ...(fence ? { attemptEpoch: fence.epoch } : {}),
    });
    const state = event.status === 'running'
      ? 'running'
      : event.status === 'completed'
        ? 'completed'
        : event.status === 'failed'
          ? 'failed'
          : 'unknown';
    void store.operations.recordObservedOperation({
      runId: asRunId(event.runId),
      operationId: asOperationId(projection.operationId),
      operationKey: projection.operationKey,
      canonicalInputDigest: projection.canonicalInputDigest,
      state,
      providerIdentity: 'local-acp',
      ...(fence ? { fence, attemptEpoch: fence.epoch } : {}),
    }).catch((error) => {
      log?.(`Observed ACP operation projection failed for ${event.callId}: ${String(error)}`);
    });
  };
}
