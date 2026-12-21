import { createHash, randomUUID } from 'node:crypto';
import { RUN_EVENT_TYPES } from '@cc/superai-contracts';
import type {
  AttemptId,
  CanonicalRunLifecycle,
  RunEventType,
  RunId,
} from '@cc/superai-contracts';
import {
  asAttemptId,
  asPrincipalId,
  asRunId,
  asSubmissionId,
  canonicalJson,
  canonicalRunRequestDigest,
  isTerminalRunLifecycle,
  LeaseLostError,
  requireNonEmptyText,
  requireRequestId,
  requireSchemaVersion,
  RunValidationError,
  validateLeaseTtlMs,
  type AdmitRunInput,
  type AppendRunEventInput,
  type ClaimRunInput,
  type CompleteRunInput,
  type ListRunsQuery,
  type ReadRunEventsQuery,
  type ReleaseAttemptInput,
  type RenewLeaseInput,
  type RequestCancellationInput,
  type RunAdmissionResult,
  type RunCancellationResult,
  type RunClaimResult,
  type RunCoordinator,
  type RunEventAppendResult,
  type RunEventPayload,
  type RunEventRead,
  type RunLeaseResult,
  type RunReleaseResult,
  type RunSnapshot,
  type RunStore,
  type RunTransitionInput,
  type RunTransitionResult,
} from './run-contracts.js';
import { canonicalSubmissionJson } from '../acp/store/submission-store.js';

const DEFAULT_PRINCIPAL_ID = asPrincipalId('principal:local');

function requireEventType(value: string): RunEventType {
  if (!(RUN_EVENT_TYPES as readonly string[]).includes(value)) {
    throw new RunValidationError(`Unsupported Run event type: ${value}.`);
  }
  return value as RunEventType;
}

function generatedAttemptId(): ReturnType<typeof asAttemptId> {
  return asAttemptId(`attempt:${randomUUID()}`);
}

function completionPayload(
  payload: RunEventPayload | undefined,
  completedAfterCancel: boolean,
): RunEventPayload {
  return {
    ...(payload ?? {}),
    ...(completedAfterCancel ? { completedAfterCancelRequest: true } : {}),
  };
}

function canRetryCompletionAfterCancel(
  error: unknown,
  attempt: number,
  expectedState: CanonicalRunLifecycle,
): boolean {
  return error instanceof LeaseLostError
    && error.reason === 'expected_state_mismatch'
    && attempt === 0
    && expectedState !== 'cancel_requested'
    && !isTerminalRunLifecycle(expectedState);
}

export class DefaultRunCoordinator implements RunCoordinator {
  constructor(private readonly store: RunStore) {}

  async admitRun(input: AdmitRunInput): Promise<RunAdmissionResult> {
    const threadId = requireNonEmptyText(input.threadId, 'threadId');
    const requestId = requireRequestId(input.requestId ?? `request:${randomUUID()}`);
    const operationKind = requireNonEmptyText(input.operationKind ?? 'message', 'operationKind');
    const runtimeType = requireNonEmptyText(input.runtimeType ?? 'acp', 'runtimeType');
    const principalId = input.principalId ?? DEFAULT_PRINCIPAL_ID;
    if (typeof principalId !== 'string' || !principalId.trim()) {
      throw new RunValidationError('principalId must be a non-empty string.');
    }
    const scope = input.scope === undefined ? undefined : requireNonEmptyText(input.scope, 'scope');
    const kind = input.kind ?? 'interactive';
    const workspaceId = input.workspaceId === undefined
      ? undefined
      : requireNonEmptyText(input.workspaceId, 'workspaceId');
    const runId = input.runId ? asRunId(requireNonEmptyText(input.runId, 'runId')) : undefined;
    const submissionId = input.submissionId
      ? asSubmissionId(requireNonEmptyText(input.submissionId, 'submissionId'))
      : asSubmissionId(`submission:${randomUUID()}`);
    const identity = input.identity !== undefined ? input.identity : input.payload;
    const digest = canonicalRunRequestDigest({ principalId, scope, identity });
    const legacyDigest = createHash('sha256')
      .update(canonicalSubmissionJson(identity))
      .digest('hex');
    const payloadJson = canonicalJson(input.payload);

    return this.store.admitRun({
      runId,
      submissionId,
      threadId,
      requestId,
      operationKind,
      runtimeType,
      principalId,
      scope,
      kind,
      workspaceId,
      payloadJson,
      digest,
      legacyDigest,
      messageId: input.messageId,
      taskId: input.taskId,
    });
  }

  async claimRun(input: ClaimRunInput): Promise<RunClaimResult> {
    requireNonEmptyText(input.runId, 'runId');
    const attemptId = input.attemptId
      ? asAttemptId(requireNonEmptyText(input.attemptId, 'attemptId'))
      : generatedAttemptId();
    validateLeaseTtlMs(input.leaseTtlMs);
    return this.store.claimRun({
      ...input,
      attemptId,
      owner: requireNonEmptyText(input.owner, 'owner'),
      bootId: requireNonEmptyText(input.bootId, 'bootId'),
      runtimeType: requireNonEmptyText(input.runtimeType, 'runtimeType'),
      configDigest: requireNonEmptyText(input.configDigest, 'configDigest'),
      boundaryDigest: requireNonEmptyText(input.boundaryDigest, 'boundaryDigest'),
    });
  }

  async renewLease(input: RenewLeaseInput): Promise<RunLeaseResult> {
    validateLeaseTtlMs(input.leaseTtlMs);
    return this.store.renewLease(input);
  }

  async releaseAttempt(input: ReleaseAttemptInput): Promise<RunReleaseResult> {
    return this.store.releaseAttempt(input);
  }

  async transitionRun(input: RunTransitionInput): Promise<RunTransitionResult> {
    if (input.eventType !== undefined) requireEventType(input.eventType);
    requireSchemaVersion(input.schemaVersion);
    return this.store.transitionRun(input);
  }

  async appendEvent(input: AppendRunEventInput): Promise<RunEventAppendResult> {
    requireEventType(input.type);
    requireSchemaVersion(input.schemaVersion);
    return this.store.appendEvent(input);
  }

  async requestCancellation(input: RequestCancellationInput): Promise<RunCancellationResult> {
    requireNonEmptyText(input.runId, 'runId');
    return this.store.requestCancellation(input);
  }

  async completeRun(input: CompleteRunInput): Promise<RunTransitionResult> {
    let expectedState = input.expectedState;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!expectedState) {
        const current = await this.store.getRun(input.fence.runId);
        if (!current) throw new LeaseLostError('run_not_found');
        expectedState = current.lifecycleState;
      }
      const completedAfterCancel = expectedState === 'cancel_requested';
      try {
        return await this.store.transitionRun({
          fence: input.fence,
          expectedState,
          nextState: 'completed',
          terminalReason: input.terminalReason
            ?? (completedAfterCancel ? 'completed_after_cancel_request' : undefined),
          eventType: 'run.state_changed',
          payload: completionPayload(input.payload, completedAfterCancel),
          causationId: input.causationId,
          operationId: input.operationId,
          sandboxResourceId: input.sandboxResourceId,
          approvalId: input.approvalId,
        });
      } catch (error) {
        if (!canRetryCompletionAfterCancel(error, attempt, expectedState)) throw error;
        const current = await this.store.getRun(input.fence.runId);
        if (!current || current.lifecycleState !== 'cancel_requested') throw error;
        expectedState = 'cancel_requested';
      }
    }
    throw new LeaseLostError('expected_state_mismatch');
  }

  async getRun(runId: RunId) {
    return this.store.getRun(runId);
  }

  async getAttempt(attemptId: AttemptId) {
    return this.store.getAttempt(attemptId);
  }

  async getSnapshot(runId: RunId): Promise<RunSnapshot | undefined> {
    return this.store.getSnapshot(runId);
  }

  async readEvents(query: ReadRunEventsQuery): Promise<RunEventRead | undefined> {
    return this.store.readEvents(query);
  }

  async listRuns(query?: ListRunsQuery) {
    return this.store.listRuns(query);
  }
}

