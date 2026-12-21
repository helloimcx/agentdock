import { createHash } from 'node:crypto';
import type {
  ExecutionId,
  ManagedOperationState,
  OperationId,
  SecurityRiskLevel,
  ToolOperation,
} from '@cc/superai-contracts';
import type { AcpSessionState, RunningPermissionRequest } from '../router/workspace-router-types.js';
import {
  extractToolCallInput,
  extractToolCallKey,
  type RunningToolCall,
} from './local-core-acp-progress.js';
import {
  asOperationId,
  canonicalJson,
  type RunFence,
} from '../execution/run-contracts.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import { redactSecrets } from './store/utils.js';

export const MANAGED_ACP_TOOL_CAPABILITY_ID = 'acp.permissioned_tool';
export const APPROVAL_TTL_MS = 30 * 60 * 1000;
export const MAX_MANAGED_CALL_ID_LENGTH = 240;

export type ManagedPermissionPreparation =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'managed'; readonly approvalId: string; readonly callId: string }
  | { readonly kind: 'fail_closed'; readonly reason: string };

export type PrepareManagedPermissionInput = {
  readonly session: AcpSessionState;
  readonly runId: string;
  readonly payload: any;
  readonly parsedOptions: RunningPermissionRequest['options'];
  readonly toolTitle: string;
};

export type ResolveManagedApprovalInput = {
  readonly approvalId: string;
  readonly decision: 'allow' | 'allow_all' | 'deny';
  readonly optionId: string;
  readonly optionName: string;
  readonly resolvedBy?: string;
  readonly runId: string;
  readonly session: AcpSessionState;
  readonly requestId: number | string;
};

export type ResolveManagedApprovalResult = {
  readonly runId: string;
  readonly transportReleased: boolean;
  readonly operationState?: ManagedOperationState;
  readonly blocked: boolean;
  readonly deferred?: boolean;
};

export type ManagedAcpToolLifecycleEvent = {
  readonly runId: string;
  readonly toolCallId?: string;
  readonly status: 'running' | 'completed' | 'failed' | 'canceled';
};

export type ManagedRunSweepResult = {
  readonly canceled: number;
  readonly parked: number;
  readonly blocked: boolean;
};

export type ManagedCallBinding = {
  readonly runId: string;
  readonly threadId: string;
  readonly toolCallId: string;
  readonly operationId: OperationId;
  readonly batchId: string;
  readonly approvalId: string;
  readonly fence: RunFence;
  readonly toolTitle: string;
  readonly operationInput: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly parameters: unknown;
  };
  state: 'prepared' | 'waiting_approval' | 'releasing' | 'accepted' | 'running' | 'unknown' | 'terminal';
  executionId?: ExecutionId;
  observingTerminal?: boolean;
  releaseTask?: Promise<void>;
  releasePayload?: Record<string, unknown>;
};

export type PendingPermissionEntry = {
  readonly key: string;
  readonly input: PrepareManagedPermissionInput;
  readonly fence: RunFence;
  readonly extracted: ExtractedToolBinding;
  readonly operationId: OperationId;
  readonly approvalId: string;
  readonly operationInput: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly parameters: unknown;
  };
  readonly resolve: (result: ManagedPermissionPreparation) => void;
  settled: boolean;
};

export type PendingPermissionBatch = {
  readonly key: string;
  readonly runId: string;
  readonly session: AcpSessionState;
  readonly entries: PendingPermissionEntry[];
  timer?: NodeJS.Timeout;
};

export type ExtractedToolBinding = {
  readonly callId: string;
  readonly toolName: string;
  readonly parameters: unknown;
};

export type ApprovalPresentation = {
  readonly approvalId: string;
  readonly title: string;
  readonly description: string;
  readonly requestedAction: string;
  readonly command?: string;
  readonly options: Array<{ optionId: string; label: string; action: string }>;
  readonly taskId?: string;
};

export function buildApprovalPresentation(
  input: PrepareManagedPermissionInput,
  binding: ManagedCallBinding,
  command: string,
  taskId: string | undefined,
): ApprovalPresentation {
  const toolTitle = input.toolTitle.trim();
  const title = toolTitle ? `Approve ${toolTitle}` : `Approve ${binding.operationInput.toolName}`;
  const description = redactSecrets(
    toolTitle || 'Agent requested permission before executing a tool.',
  );
  const requestedAction = redactSecrets(
    command || input.toolTitle || binding.operationInput.toolName,
  );
  return {
    approvalId: binding.approvalId,
    title,
    description,
    requestedAction,
    ...(command ? { command: redactSecrets(command) } : {}),
    options: input.parsedOptions.map((option) => ({
      optionId: option.optionId,
      label: option.name || option.optionId,
      action: option.normalizedAction === 'deny' ? 'reject' : 'approve',
    })),
    ...(taskId ? { taskId } : {}),
  };
}

export function recordApprovalResolved(
  store: LocalCoreAcpStore,
  binding: ManagedCallBinding,
  decision: 'approved' | 'rejected',
  resolution: string,
  log?: (message: string) => void,
): void {
  const task = store.getAgentTaskByRunId(binding.runId);
  if (!task) return;
  try {
    store.updateAgentTask(task.taskId, {
      timelineItem: {
        type: 'approval_resolved',
        title: `Approval ${decision}`,
        description: resolution || binding.toolTitle,
        metadata: {
          approvalId: binding.approvalId,
          status: decision,
          operationId: String(binding.operationId),
        },
      },
    });
  } catch (error) {
    log?.(`Managed approval task projection failed: ${String(error)}`);
  }
}

export function recordManagedApprovalRequested(
  store: LocalCoreAcpStore,
  binding: ManagedCallBinding,
  classification: { readonly riskLevel: SecurityRiskLevel; readonly scopes: readonly string[] },
  thread: ReturnType<LocalCoreAcpStore['getThreadRow']>,
  taskId: string | undefined,
  presentation: ApprovalPresentation,
  inputDigest: string,
): void {
  store.createAuditEvent({
    type: 'approval.requested',
    ...(thread?.workspace_id ? { workspaceId: thread.workspace_id } : {}),
    ...(taskId ? { taskId } : {}),
    approvalId: binding.approvalId,
    actor: 'agent',
    summary: presentation.title,
    riskLevel: classification.riskLevel,
    metadata: {
      kind: 'tool_operation',
      runId: binding.runId,
      operationId: String(binding.operationId),
      toolCallId: binding.toolCallId,
      toolName: binding.operationInput.toolName,
      inputDigest,
      scopes: classification.scopes,
    },
  });
  if (!taskId) return;
  store.updateAgentTask(taskId, {
    approvalId: binding.approvalId,
    timelineItem: {
      type: 'approval_requested',
      title: presentation.title,
      description: presentation.description,
      metadata: { approvalId: binding.approvalId, riskLevel: classification.riskLevel },
    },
  });
}

export function recordTaskCanceled(
  store: LocalCoreAcpStore,
  binding: ManagedCallBinding,
  operation: ToolOperation,
  log?: (message: string) => void,
): void {
  const task = store.getAgentTaskByRunId(binding.runId);
  if (!task) return;
  try {
    store.updateAgentTask(task.taskId, {
      timelineItem: {
        type: 'approval_resolved',
        title: 'Approval cancelled',
        description: binding.toolTitle,
        metadata: {
          approvalId: binding.approvalId,
          status: 'cancelled',
          operationId: String(operation.id),
        },
      },
    });
  } catch (error) {
    log?.(`Managed cancellation task projection failed: ${String(error)}`);
  }
}

export function recordOperationUnknownAudit(
  store: LocalCoreAcpStore,
  binding: ManagedCallBinding,
  operation: ToolOperation,
  reason: string,
  log?: (message: string) => void,
): void {
  const thread = store.getThreadRow(binding.threadId);
  try {
    store.createAuditEvent({
      type: 'permission.changed',
      ...(thread?.workspace_id ? { workspaceId: thread.workspace_id } : {}),
      approvalId: binding.approvalId,
      actor: 'system',
      summary: `Managed ACP tool outcome unknown: ${binding.toolTitle}`,
      riskLevel: 'high',
      metadata: {
        operationId: String(operation.id),
        runId: binding.runId,
        toolCallId: binding.toolCallId,
        state: operation.state,
        reason,
        requiresReconciliation: true,
      },
    });
  } catch (error) {
    log?.(`Managed unknown audit projection failed: ${String(error)}`);
  }
}

export function callKey(runId: string, callId: string): string {
  return `${runId}\u0000${callId}`;
}

function runDigest(runId: string): string {
  return createHash('sha256').update(runId).digest('hex').slice(0, 16);
}

export function managedOperationId(runId: string, callId: string): OperationId {
  return asOperationId(`operation:acp-tool:${runDigest(runId)}:${callId}`);
}

export function managedBatchKey(runId: string, callIds: readonly string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([runId, [...callIds].sort()]))
    .digest('hex')
    .slice(0, 24);
  return `acp:managed:batch:${digest}`;
}

export function bindingOperationState(
  state: ManagedCallBinding['state'],
): ManagedOperationState | undefined {
  return state === 'accepted' || state === 'running' || state === 'unknown'
    ? state
    : undefined;
}

function normalizeStableCallId(value: string): string | undefined {
  const callId = value.trim();
  if (!callId || callId.startsWith('sequence:') || callId.length > MAX_MANAGED_CALL_ID_LENGTH) {
    return undefined;
  }
  return callId;
}

export function selectedOptionPayload(
  requestId: number | string,
  optionId: string,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: requestId,
    result: {
      outcome: {
        outcome: 'selected',
        optionId,
      },
    },
  };
}

export function canonicalParameters(value: unknown): unknown {
  return JSON.parse(canonicalJson(value)) as unknown;
}

export function sameFence(left: RunFence, right: RunFence): boolean {
  return left.runId === right.runId
    && left.attemptId === right.attemptId
    && left.epoch === right.epoch
    && left.owner === right.owner
    && left.bootId === right.bootId;
}

export function commandFromParameters(parameters: unknown): string {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return '';
  const command = (parameters as { command?: unknown }).command;
  return typeof command === 'string' ? command.trim() : '';
}

export function extractToolBinding(
  input: PrepareManagedPermissionInput,
): ExtractedToolBinding | { readonly reason: string } {
  const params = input.payload?.params;
  const toolCall = asToolCallRecord(params?.toolCall);
  const idResult = resolveToolCallId(toolCall, params?.toolCallId);
  if ('reason' in idResult) return idResult;
  const pending = input.session.currentTurn?.pendingToolCalls?.[idResult.callId];
  const inputResult = resolveToolParameters(toolCall, pending);
  if ('reason' in inputResult) return inputResult;
  return {
    callId: idResult.callId,
    toolName: resolveToolName(toolCall, pending),
    parameters: inputResult.parameters,
  };
}

function asToolCallRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function resolveToolCallId(
  toolCall: Record<string, unknown> | undefined,
  rawTopValue: unknown,
): { callId: string } | { readonly reason: string } {
  const nestedRaw = toolCall ? extractToolCallKey(toolCall) : '';
  const topRaw = typeof rawTopValue === 'string' ? rawTopValue.trim() : '';
  const nested = nestedRaw ? normalizeStableCallId(nestedRaw) : undefined;
  const top = topRaw ? normalizeStableCallId(topRaw) : undefined;
  if ((nestedRaw && !nested) || (topRaw && !top)) {
    return { reason: 'stable_tool_call_id_invalid' };
  }
  if (nested && top && nested !== top) return { reason: 'tool_call_id_mismatch' };
  const callId = nested || top;
  if (!callId) return { reason: 'stable_tool_call_id_missing' };
  return { callId };
}

function resolveToolParameters(
  toolCall: Record<string, unknown> | undefined,
  pending: RunningToolCall | undefined,
): { parameters: unknown } | { readonly reason: string } {
  const permissionInput = toolCall ? extractToolCallInput(toolCall) : undefined;
  const pendingInput = pending?.input;
  if (
    permissionInput !== undefined
    && pendingInput !== undefined
    && canonicalJson(permissionInput) !== canonicalJson(pendingInput)
  ) {
    return { reason: 'tool_input_mismatch' };
  }
  const rawInput = permissionInput !== undefined ? permissionInput : pendingInput;
  if (rawInput === undefined || rawInput === null) return { reason: 'tool_input_missing' };
  try {
    return { parameters: canonicalParameters(rawInput) };
  } catch {
    return { reason: 'tool_input_invalid' };
  }
}

function resolveToolName(
  toolCall: Record<string, unknown> | undefined,
  pending: RunningToolCall | undefined,
): string {
  const explicitName = typeof toolCall?.name === 'string' ? toolCall.name.trim() : '';
  const pendingName = typeof pending?.title === 'string' ? pending.title.trim() : '';
  const titleName = typeof toolCall?.title === 'string' ? toolCall.title.trim() : '';
  return explicitName || pendingName || titleName || 'acp_tool';
}
