import type { EventBus } from '@cc/plugin-sdk';
import type { DesktopBridgeEvent } from '@cc/superai-contracts';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { LocalCoreAcpManagedOperations } from './local-core-acp-managed-operations.js';
import { asRunId } from '../execution/run-contracts.js';
import { formatUserError, toLocalCoreErrorInfo } from '../kernel/local-core-errors.js';
import { redactSecrets } from './store/utils.js';

/** Routing facts shared by every phase of one runPrompt execution. */
export type AcpRunFlow = {
  runId: string;
  threadId: string;
  workspaceId: string;
  bridgeSessionKey: string;
  config: LocalCoreProjectConfig;
};

export async function settleManagedRunEnd(input: {
  readonly store: LocalCoreAcpStore;
  readonly managedOperations: LocalCoreAcpManagedOperations;
  readonly runId: string;
  readonly reason: string;
  readonly log?: (message: string) => void;
}): Promise<boolean> {
  try {
    if (!(await input.store.managedRuns.isManagedRun(input.runId))) return false;
    const settled = await input.managedOperations.settleRunEnd(input.runId, input.reason);
    if (settled.blocked) return true;
    const barrier = await input.store.operations.coordinator.getTurnBarrier(asRunId(input.runId));
    return !barrier.allowed;
  } catch (error) {
    input.log?.(`Managed Run end settlement failed for ${input.runId}: ${String(error)}`);
    return true;
  }
}

export function projectRunFailure(input: {
  readonly flow: AcpRunFlow;
  readonly error: unknown;
  readonly store: LocalCoreAcpStore;
  readonly eventBus: EventBus;
  readonly emitBridgeEvent: (event: DesktopBridgeEvent) => void;
  readonly endRun: (runId: string, status: 'completed' | 'failed') => void;
  readonly registerTaskOutcome: (
    flow: AcpRunFlow,
    update: Parameters<LocalCoreAcpStore['updateAgentTask']>[1],
  ) => void;
}): void {
  const { flow, store } = input;
  const errorInfo = toLocalCoreErrorInfo(input.error, 'internal_error', {
    threadId: flow.threadId,
    workspaceId: flow.workspaceId,
    runtimeId: flow.config.agentType,
  });
  const errorContent = formatUserError(errorInfo);
  store.submissions.appendRunError(flow.runId, redactSecrets(errorInfo.message).slice(0, 2000));
  store.updateRun(flow.runId, flow.threadId, 'failed');
  const submissionError = store.submissions.byRun(flow.runId)?.error || errorInfo.message;
  input.endRun(flow.runId, 'failed');
  input.registerTaskOutcome(flow, { status: 'failed', error: submissionError });
  store.appendMessage(flow.threadId, 'assistant', errorContent, 'final');
  input.eventBus.emit({
    type: 'thread.message.accepted',
    payload: {
      threadId: flow.threadId,
      workspaceId: flow.workspaceId,
      role: 'assistant',
      content: errorContent,
      kind: 'final',
      source: 'agent',
    },
  });
  input.eventBus.emit({
    type: 'run.failed',
    payload: {
      runId: flow.runId,
      threadId: flow.threadId,
      workspaceId: flow.workspaceId,
      error: errorInfo.message,
      errorInfo,
    },
  });
  input.eventBus.emit({
    type: 'localcore.error',
    payload: {
      scope: 'acp.run',
      errorInfo,
      context: {
        threadId: flow.threadId,
        workspaceId: flow.workspaceId,
        runtimeId: flow.config.agentType,
        runId: flow.runId,
      },
    },
  });
  input.emitBridgeEvent({
    type: 'reply',
    sessionKey: flow.bridgeSessionKey,
    replyCtx: flow.runId,
    content: errorContent,
  });
  input.emitBridgeEvent({
    type: 'typing_stop',
    sessionKey: flow.bridgeSessionKey,
    replyCtx: flow.runId,
  });
}

export function projectInterruptedRun(input: {
  readonly runId: string;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly bridgeSessionKey: string;
  readonly store: LocalCoreAcpStore;
  readonly eventBus: EventBus;
  readonly emitBridgeEvent: (event: DesktopBridgeEvent) => void;
  readonly endRun: (runId: string, status: 'completed' | 'failed') => void;
}): void {
  const { runId, threadId, workspaceId, bridgeSessionKey, store } = input;
  input.endRun(runId, 'failed');
  const task = store.getAgentTaskByRunId(runId);
  if (task) {
    store.updateAgentTask(task.taskId, {
      status: 'cancelled',
      summary: 'Request cancelled.',
    });
  }
  input.eventBus.emit({
    type: 'run.completed',
    payload: {
      runId,
      threadId,
      workspaceId,
      stopReason: 'cancelled',
    },
  });
  input.emitBridgeEvent({
    type: 'reply',
    sessionKey: bridgeSessionKey,
    replyCtx: runId,
    content: 'Request cancelled.',
  });
  input.emitBridgeEvent({
    type: 'typing_stop',
    sessionKey: bridgeSessionKey,
    replyCtx: runId,
  });
}
