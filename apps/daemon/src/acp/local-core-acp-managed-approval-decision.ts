import type { RunFence } from '../execution/run-contracts.js';
import { LeaseLostError } from '../execution/run-contracts.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import {
  recordApprovalResolved,
  selectedOptionPayload,
  type ManagedCallBinding,
  type ResolveManagedApprovalInput,
  type ResolveManagedApprovalResult,
} from './local-core-acp-managed-operation-support.js';

export type ManagedApprovalDecisionHost = {
  readonly store: LocalCoreAcpStore;
  readonly sendRaw: (
    session: ResolveManagedApprovalInput['session'],
    payload: Record<string, unknown>,
  ) => boolean;
  readonly log?: (message: string) => void;
  readonly blockedRuns: Set<string>;
  requireActionableBinding(input: ResolveManagedApprovalInput): ManagedCallBinding;
  requireFence(binding: ManagedCallBinding): RunFence;
  validateDecisionBinding(binding: ManagedCallBinding): Promise<void>;
  batchMembers(binding: ManagedCallBinding): ManagedCallBinding[];
  finalizeApprovedBatch(
    binding: ManagedCallBinding,
    fence: RunFence,
    input: ResolveManagedApprovalInput,
    currentAlreadyReleased: boolean,
    currentDecision: 'approved' | 'rejected',
  ): Promise<ResolveManagedApprovalResult>;
  cancelBindingUndispatched(binding: ManagedCallBinding, reason: string): Promise<boolean>;
  cleanupBinding(binding: ManagedCallBinding): void;
};

export async function resolveManagedApprovalDecision(
  host: ManagedApprovalDecisionHost,
  input: ResolveManagedApprovalInput,
): Promise<ResolveManagedApprovalResult> {
  const binding = host.requireActionableBinding(input);
  const releaseResolve = beginApprovalRelease(binding);
  let approvalResolved = false;
  try {
    const fence = await acquireDecisionFence(host, binding);
    await host.validateDecisionBinding(binding);
    const decision = input.decision === 'deny' ? 'rejected' : 'approved';
    await persistApprovalDecision(host, input, binding, fence, decision);
    approvalResolved = true;
    recordApprovalResolved(
      host.store,
      binding,
      decision,
      input.optionName || input.optionId,
      host.log,
    );
    const hasRemaining = hasRemainingWaitingMembers(host, binding);
    if (decision === 'rejected') {
      return await completeRejectedDecision(host, binding, fence, input, hasRemaining);
    }
    return await completeApprovedDecision(host, binding, fence, input, hasRemaining);
  } finally {
    finishApprovalRelease(binding, releaseResolve, approvalResolved);
  }
}

function beginApprovalRelease(binding: ManagedCallBinding): () => void {
  binding.state = 'releasing';
  let releaseResolve!: () => void;
  binding.releaseTask = new Promise<void>((resolve) => { releaseResolve = resolve; });
  return releaseResolve;
}

function finishApprovalRelease(
  binding: ManagedCallBinding,
  releaseResolve: () => void,
  approvalResolved: boolean,
): void {
  if (!approvalResolved && binding.state === 'releasing') {
    binding.state = 'waiting_approval';
  }
  binding.releaseTask = undefined;
  releaseResolve();
}

async function recoverDecisionFenceLoss(
  host: ManagedApprovalDecisionHost,
  binding: ManagedCallBinding,
): Promise<void> {
  const canceled = await host.cancelBindingUndispatched(
    binding,
    'managed_fence_lost_before_dispatch',
  );
  binding.state = canceled ? 'terminal' : 'waiting_approval';
  if (canceled) host.cleanupBinding(binding);
  else host.blockedRuns.add(binding.runId);
}

async function acquireDecisionFence(
  host: ManagedApprovalDecisionHost,
  binding: ManagedCallBinding,
): Promise<RunFence> {
  try {
    return host.requireFence(binding);
  } catch (error) {
    await recoverDecisionFenceLoss(host, binding);
    throw error;
  }
}

async function persistApprovalDecision(
  host: ManagedApprovalDecisionHost,
  input: ResolveManagedApprovalInput,
  binding: ManagedCallBinding,
  fence: RunFence,
  decision: 'approved' | 'rejected',
): Promise<void> {
  try {
    await host.store.operations.resolveApprovalRequestAuthoritative(
      input.approvalId,
      {
        status: decision,
        resolvedBy: (input.resolvedBy || 'local').trim() || 'local',
        resolution: input.optionName || input.optionId,
        fence,
        assertFence: () => host.requireFence(binding),
      },
    );
  } catch (error) {
    if (error instanceof LeaseLostError) {
      await recoverDecisionFenceLoss(host, binding);
    } else {
      binding.state = 'waiting_approval';
    }
    throw error;
  }
}

function hasRemainingWaitingMembers(
  host: ManagedApprovalDecisionHost,
  binding: ManagedCallBinding,
): boolean {
  return host.batchMembers(binding).some((member) => (
    member !== binding && member.state === 'waiting_approval'
  ));
}

async function completeRejectedDecision(
  host: ManagedApprovalDecisionHost,
  binding: ManagedCallBinding,
  fence: RunFence,
  input: ResolveManagedApprovalInput,
  hasRemaining: boolean,
): Promise<ResolveManagedApprovalResult> {
  const payload = selectedOptionPayload(input.requestId, input.optionId);
  const accepted = host.sendRaw(input.session, payload);
  binding.releasePayload = payload;
  binding.state = 'terminal';
  host.cleanupBinding(binding);
  if (!accepted) {
    host.blockedRuns.add(binding.runId);
    return {
      runId: input.runId,
      transportReleased: false,
      operationState: 'rejected',
      blocked: true,
    };
  }
  if (hasRemaining) {
    return {
      runId: input.runId,
      transportReleased: true,
      operationState: 'rejected',
      blocked: false,
      deferred: true,
    };
  }
  return await host.finalizeApprovedBatch(binding, fence, input, true, 'rejected');
}

async function completeApprovedDecision(
  host: ManagedApprovalDecisionHost,
  binding: ManagedCallBinding,
  fence: RunFence,
  input: ResolveManagedApprovalInput,
  hasRemaining: boolean,
): Promise<ResolveManagedApprovalResult> {
  binding.state = 'accepted';
  binding.releasePayload = selectedOptionPayload(input.requestId, input.optionId);
  if (hasRemaining) {
    return {
      runId: input.runId,
      transportReleased: false,
      operationState: 'accepted',
      blocked: false,
      deferred: true,
    };
  }
  return await host.finalizeApprovedBatch(binding, fence, input, false, 'approved');
}
