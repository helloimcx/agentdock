import type {
  ExecutionId,
  ManagedOperationState,
  OperationId,
  ToolOperation,
} from '@cc/superai-contracts';
import type { RunFence } from '../execution/run-contracts.js';
import { isTerminalOperationState } from '../execution/operation-exports.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import {
  bindingOperationState,
  recordOperationUnknownAudit,
  type ManagedCallBinding,
  type ResolveManagedApprovalInput,
  type ResolveManagedApprovalResult,
} from './local-core-acp-managed-operation-support.js';

export type ManagedBatchFinalizerHost = {
  readonly store: LocalCoreAcpStore;
  readonly sendRaw: (
    session: ResolveManagedApprovalInput['session'],
    payload: Record<string, unknown>,
  ) => boolean;
  readonly log?: (message: string) => void;
  readonly blockedRuns: Set<string>;
  batchMembers(binding: ManagedCallBinding): ManagedCallBinding[];
  batchMembersForBatch(batchId: string): ManagedCallBinding[] | undefined;
  requireFence(binding: ManagedCallBinding): RunFence;
  resumeStrict(binding: ManagedCallBinding): Promise<boolean>;
  cancelBindingUndispatched(binding: ManagedCallBinding, reason: string): Promise<boolean>;
  cleanupBinding(binding: ManagedCallBinding): void;
  deleteBatch(batchId: string): void;
};

type DispatchBatchOutcome = Awaited<ReturnType<
  LocalCoreAcpStore['operations']['coordinator']['dispatchBatch']
>>['outcomes'][number];

type ApprovedBatchDispatch =
  | {
      readonly ok: true;
      readonly outcomes: readonly DispatchBatchOutcome[];
      readonly blocked: boolean;
    }
  | { readonly ok: false };

function isUnknownOperationState(state: string): boolean {
  return state === 'unknown' || state === 'needs_reconciliation';
}

export async function finalizeManagedApprovedBatch(
  host: ManagedBatchFinalizerHost,
  currentBinding: ManagedCallBinding,
  fence: RunFence,
  input: ResolveManagedApprovalInput,
  currentAlreadyReleased: boolean,
  currentDecision: 'approved' | 'rejected',
): Promise<ResolveManagedApprovalResult> {
  const members = host.batchMembers(currentBinding);
  const acceptedMembers = members.filter((member) => member.state === 'accepted');
  if (!(await host.resumeStrict(currentBinding))) {
    return abortBatchResume(host, currentBinding, members, currentAlreadyReleased, currentDecision);
  }
  const releasedExecutionIds = new Map<OperationId, ExecutionId>();
  const dispatched = await dispatchApprovedMembers(
    host,
    currentBinding,
    fence,
    input,
    acceptedMembers,
    releasedExecutionIds,
  );
  if (!dispatched.ok) {
    return recoverFailedBatchMembers(
      host,
      members,
      acceptedMembers,
      currentBinding,
      input,
      releasedExecutionIds,
      currentAlreadyReleased,
      currentDecision,
    );
  }
  let blocked = dispatched.blocked;
  const outcomesByOperation = new Map(
    dispatched.outcomes.map((outcome) => [outcome.operationId, outcome]),
  );
  for (const member of members) {
    if (await applyDispatchedMemberOutcome(host, member, outcomesByOperation.get(member.operationId))) {
      blocked = true;
    }
  }
  maybeCleanupManagedBatch(host, currentBinding.batchId);
  return buildFinalResult(
    currentBinding,
    outcomesByOperation.get(currentBinding.operationId),
    currentAlreadyReleased || releasedExecutionIds.has(currentBinding.operationId),
    currentDecision,
    blocked,
  );
}

async function dispatchApprovedMembers(
  host: ManagedBatchFinalizerHost,
  currentBinding: ManagedCallBinding,
  fence: RunFence,
  input: ResolveManagedApprovalInput,
  acceptedMembers: readonly ManagedCallBinding[],
  releasedExecutionIds: Map<OperationId, ExecutionId>,
): Promise<ApprovedBatchDispatch> {
  try {
    const dispatched = await host.store.operations.coordinator.dispatchBatch({
      fence,
      batchId: currentBinding.batchId,
      inputs: Object.fromEntries(
        acceptedMembers.map((member) => [member.operationId, member.operationInput]),
      ),
      provider: {
        dispatch: async (request) => releaseAcceptedMember(
          host,
          input,
          acceptedMembers,
          releasedExecutionIds,
          request.operationId,
          request.executionId,
        ),
      },
    });
    return { ok: true, outcomes: dispatched.outcomes, blocked: dispatched.blocked };
  } catch (error) {
    host.log?.(`Managed ACP approval batch dispatch failed: ${String(error)}`);
    return { ok: false };
  }
}

async function releaseAcceptedMember(
  host: ManagedBatchFinalizerHost,
  input: ResolveManagedApprovalInput,
  acceptedMembers: readonly ManagedCallBinding[],
  releasedExecutionIds: Map<OperationId, ExecutionId>,
  operationId: OperationId,
  executionId: ExecutionId,
) {
  const target = acceptedMembers.find((member) => member.operationId === operationId);
  if (!target?.releasePayload) {
    return {
      status: 'failed' as const,
      reason: 'managed_release_payload_missing',
      providerIdentity: 'local-acp',
      definitelyNotExecuted: true,
    };
  }
  if (!host.sendRaw(input.session, target.releasePayload)) {
    return {
      status: 'failed' as const,
      reason: 'acp_transport_not_writable',
      providerIdentity: 'local-acp',
      definitelyNotExecuted: true,
    };
  }
  releasedExecutionIds.set(target.operationId, executionId);
  return { status: 'running' as const, providerIdentity: 'local-acp' };
}

async function applyDispatchedMemberOutcome(
  host: ManagedBatchFinalizerHost,
  member: ManagedCallBinding,
  outcome: DispatchBatchOutcome | undefined,
): Promise<boolean> {
  if (member.state === 'terminal' || member.state === 'unknown') return false;
  if (!outcome) return applyMissingMemberOutcome(host, member);
  if (outcome.executionId) member.executionId = outcome.executionId;
  if (isUnknownOperationState(outcome.state)) {
    await parkUnknownMember(host, member, outcome.executionId);
    return true;
  }
  if (outcome.state === 'running') {
    member.state = 'running';
    return false;
  }
  if (isTerminalOperationState(outcome.state)) {
    member.state = 'terminal';
    host.cleanupBinding(member);
    return false;
  }
  member.state = 'accepted';
  return true;
}

async function applyMissingMemberOutcome(
  host: ManagedBatchFinalizerHost,
  member: ManagedCallBinding,
): Promise<boolean> {
  if (member.state !== 'accepted') return false;
  const operation = await host.store.operations.store
    .getOperation(member.operationId)
    .catch(() => undefined);
  if (!operation) return true;
  if (isUnknownOperationState(operation.state)) {
    await parkUnknownMember(host, member, operation.executionId);
    return true;
  }
  if (isTerminalOperationState(operation.state)) {
    member.state = 'terminal';
    host.cleanupBinding(member);
    return false;
  }
  if (operation.state === 'running') {
    member.state = 'running';
    member.executionId = operation.executionId;
    return false;
  }
  return true;
}

async function parkUnknownMember(
  host: ManagedBatchFinalizerHost,
  member: ManagedCallBinding,
  executionIdHint?: ExecutionId,
): Promise<void> {
  member.state = 'unknown';
  host.blockedRuns.add(member.runId);
  await recordUnknownOutcome(host, member, executionIdHint);
  host.cleanupBinding(member);
}

async function abortBatchResume(
  host: ManagedBatchFinalizerHost,
  currentBinding: ManagedCallBinding,
  members: readonly ManagedCallBinding[],
  currentAlreadyReleased: boolean,
  currentDecision: 'approved' | 'rejected',
): Promise<ResolveManagedApprovalResult> {
  let currentCanceled = false;
  for (const member of members) {
    if (member === currentBinding && currentDecision === 'rejected') continue;
    if (member.state !== 'accepted') continue;
    const canceled = await host.cancelBindingUndispatched(member, 'approval_resume_failed');
    if (member === currentBinding) currentCanceled = canceled;
    if (!canceled) host.blockedRuns.add(member.runId);
    host.cleanupBinding(member);
  }
  host.deleteBatch(currentBinding.batchId);
  const operationState: ManagedOperationState = currentDecision === 'rejected'
    ? 'rejected'
    : currentCanceled ? 'canceled' : 'accepted';
  return {
    runId: currentBinding.runId,
    transportReleased: currentAlreadyReleased,
    operationState,
    blocked: true,
  };
}

async function recoverFailedBatchMembers(
  host: ManagedBatchFinalizerHost,
  members: readonly ManagedCallBinding[],
  acceptedMembers: readonly ManagedCallBinding[],
  currentBinding: ManagedCallBinding,
  input: ResolveManagedApprovalInput,
  releasedExecutionIds: ReadonlyMap<OperationId, ExecutionId>,
  currentAlreadyReleased: boolean,
  currentDecision: 'approved' | 'rejected',
): Promise<ResolveManagedApprovalResult> {
  for (const member of acceptedMembers) {
    await recoverFailedMember(host, member, releasedExecutionIds.get(member.operationId));
  }
  maybeCleanupManagedBatch(host, currentBinding.batchId);
  const currentReleased = currentAlreadyReleased
    || releasedExecutionIds.has(currentBinding.operationId);
  const operation = await host.store.operations.store
    .getOperation(currentBinding.operationId)
    .catch(() => undefined);
  const operationState = operation?.state
    ?? (currentDecision === 'rejected'
      ? 'rejected'
      : bindingOperationState(currentBinding.state));
  return {
    runId: input.runId,
    transportReleased: currentReleased,
    ...(operationState ? { operationState } : {}),
    blocked: true,
  };
}

async function recoverFailedMember(
  host: ManagedBatchFinalizerHost,
  member: ManagedCallBinding,
  releasedExecutionId: ExecutionId | undefined,
): Promise<void> {
  if (releasedExecutionId) {
    member.executionId = releasedExecutionId;
    await parkUnknownMember(host, member, releasedExecutionId);
    return;
  }
  const operation = await host.store.operations.store
    .getOperation(member.operationId)
    .catch(() => undefined);
  if (operation && ['waiting_approval', 'accepted'].includes(operation.state)) {
    const canceled = await host.cancelBindingUndispatched(member, 'approval_dispatch_failed');
    if (!canceled) host.blockedRuns.add(member.runId);
    host.cleanupBinding(member);
    return;
  }
  if (operation && !isTerminalOperationState(operation.state)) {
    await parkUnknownMember(host, member, operation.executionId);
    return;
  }
  member.state = 'terminal';
  host.cleanupBinding(member);
}

function maybeCleanupManagedBatch(host: ManagedBatchFinalizerHost, batchId: string): void {
  const members = host.batchMembersForBatch(batchId);
  if (!members) return;
  const stillOpen = members.some((member) => (
    ['prepared', 'waiting_approval', 'releasing', 'accepted'].includes(member.state)
  ));
  if (!stillOpen) host.deleteBatch(batchId);
}

async function recordUnknownOutcome(
  host: ManagedBatchFinalizerHost,
  binding: ManagedCallBinding,
  executionIdHint?: ExecutionId,
): Promise<ToolOperation | undefined> {
  try {
    const operation = await host.store.operations.store.getOperation(binding.operationId);
    if (!operation || isTerminalOperationState(operation.state)) return operation;
    const executionId = operation.executionId ?? binding.executionId ?? executionIdHint;
    if (!executionId) return operation;
    const result = await host.store.operations.store.recordOperationUnknown({
      operationId: binding.operationId,
      executionId,
      reason: 'approval_dispatch_observation_failed',
      providerIdentity: 'local-acp',
      allowRetry: false,
      fence: binding.fence,
    });
    recordOperationUnknownAudit(
      host.store,
      binding,
      result.operation,
      'approval_dispatch_observation_failed',
      host.log,
    );
    return result.operation;
  } catch (error) {
    host.blockedRuns.add(binding.runId);
    host.log?.(`Managed operation unknown parking failed: ${String(error)}`);
    return undefined;
  }
}

function buildFinalResult(
  currentBinding: ManagedCallBinding,
  currentOutcome: DispatchBatchOutcome | undefined,
  currentReleased: boolean,
  currentDecision: 'approved' | 'rejected',
  blocked: boolean,
): ResolveManagedApprovalResult {
  const operationState = currentOutcome?.state
    ?? (currentDecision === 'rejected'
      ? 'rejected'
      : bindingOperationState(currentBinding.state));
  return {
    runId: currentBinding.runId,
    transportReleased: currentReleased,
    ...(operationState ? { operationState } : {}),
    blocked: blocked || (currentDecision === 'approved' && !currentReleased),
  };
}
