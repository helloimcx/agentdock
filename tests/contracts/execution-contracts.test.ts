import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_ATTEMPT_STATES,
  ATTEMPT_STATES,
  CANONICAL_RUN_LIFECYCLES,
  MANAGED_OPERATION_STATES,
  MAX_RUN_EVENT_PAYLOAD_LENGTH,
  RECONCILIATION_CASE_STATES,
  RUN_EVENT_TYPES,
  USAGE_RESERVATION_STATES,
  normalizeRunStatus,
  projectLegacyRunStatus,
  type ApprovalBinding,
  type AttemptId,
  type CanonicalRun,
  type CanonicalRunLifecycle,
  type ExecutionId,
  type ManagedOperation,
  type ObservedToolOperation,
  type OperationId,
  type PrincipalId,
  type ReconciliationCase,
  type RunAttempt,
  type RunEvent,
  type RunId,
  type RunSummary,
  type SandboxResourceId,
  type SubmissionId,
  type ToolCapability,
  type UsageReservation,
  type WorkspaceVersionId,
} from '../../packages/contracts/src/index.js';

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type BrandedIdsAreDistinct =
  IsAssignable<RunId, OperationId> extends false
    ? IsAssignable<PrincipalId, SubmissionId> extends false
      ? IsAssignable<AttemptId, ExecutionId> extends false
        ? IsAssignable<SandboxResourceId, WorkspaceVersionId> extends false
          ? true
          : false
        : false
      : false
    : false;

test('projectLegacyRunStatus maps every canonical lifecycle into the frozen legacy union', () => {
  const expected: Record<CanonicalRunLifecycle, RunSummary['status']> = {
    queued: 'queued',
    running: 'running',
    waiting_approval: 'awaiting_input',
    waiting_dependency: 'running',
    waiting_external: 'running',
    cancel_requested: 'running',
    completed: 'completed',
    failed: 'failed',
    canceled: 'interrupted',
    interrupted: 'interrupted',
    needs_reconciliation: 'interrupted',
  };
  const allowedLegacyStatuses = new Set<RunSummary['status']>([
    'queued',
    'running',
    'awaiting_input',
    'completed',
    'failed',
    'interrupted',
  ]);

  assert.equal(CANONICAL_RUN_LIFECYCLES.length, Object.keys(expected).length);
  for (const canonical of CANONICAL_RUN_LIFECYCLES) {
    const projected = projectLegacyRunStatus(canonical);
    assert.equal(projected, expected[canonical], canonical);
    assert.equal(allowedLegacyStatuses.has(projected), true, canonical);
    assert.equal(normalizeRunStatus(projected), projected, canonical);
  }
  assert.equal(projectLegacyRunStatus('not_a_state' as CanonicalRunLifecycle), 'interrupted');
});

test('execution domain types and constants are exported for shared consumers', () => {
  const brandedIdsAreDistinct: BrandedIdsAreDistinct = true;
  assert.equal(brandedIdsAreDistinct, true);

  const principalId = 'principal:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as PrincipalId;
  const submissionId = 'submission:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as SubmissionId;
  const runId = 'run:agentdock::cccccccc-cccc-4ccc-8ccc-cccccccccccc:1734685200000' as RunId;
  const attemptId = 'attempt:dddddddd-dddd-4ddd-8ddd-dddddddddddd' as AttemptId;
  const operationId = 'operation:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' as OperationId;
  const executionId = 'execution:ffffffff-ffff-4fff-8fff-ffffffffffff' as ExecutionId;
  const sandboxResourceId = 'sandbox-resource:11111111-1111-4111-8111-111111111111' as SandboxResourceId;
  const workspaceVersionId = 'workspace-version:22222222-2222-4222-8222-222222222222' as WorkspaceVersionId;
  const now = '2026-12-20T09:00:00.000Z';

  const capability: ToolCapability = {
    capabilityId: 'tool.bash',
    schemaVersion: 1,
    schemaDigest: 'schema:sha256:1111',
    executionTarget: 'sandbox',
    effectClass: 'non_idempotent_write',
    idempotencyScope: 'run',
    supportsLookup: true,
    supportsCancel: true,
    approvalPolicy: 'always',
    timeoutMs: 30_000,
  };
  const run: CanonicalRun = {
    id: runId,
    threadId: 'thread:agentdock::33333333-3333-4333-8333-333333333333',
    workspaceId: 'agentdock',
    principalId,
    kind: 'external',
    lifecycleState: 'running',
    currentAttemptEpoch: 1,
    availableAt: now,
    legacyBaseline: false,
    startedAt: now,
    updatedAt: now,
  };
  const attempt: RunAttempt = {
    id: attemptId,
    runId,
    epoch: 1,
    workerId: 'worker:local-1',
    bootId: 'boot:44444444-4444-4444-8444-444444444444',
    runtimeType: 'pi',
    state: 'running',
    leaseExpiresAt: now,
    heartbeatAt: now,
    configDigest: 'config:sha256:2222',
    boundaryDigest: 'boundary:sha256:3333',
    createdAt: now,
    updatedAt: now,
  };
  const operation: ManagedOperation = {
    id: operationId,
    runId,
    attemptId,
    attemptEpoch: 1,
    operationKey: 'tool-call-1',
    canonicalInputDigest: 'input:sha256:4444',
    capabilityId: capability.capabilityId,
    schemaDigest: capability.schemaDigest,
    policyDigest: 'policy:sha256:5555',
    effectClass: capability.effectClass,
    executionId,
    providerIdentity: 'provider:opensandbox:local',
    state: 'dispatching',
    approvalId: 'approval:55555555-5555-4555-8555-555555555555',
    resultRef: 'artifact:sha256:6666',
    observationMode: 'managed',
    createdAt: now,
    updatedAt: now,
  };
  const observedOperation: ObservedToolOperation = {
    id: 'operation:66666666-6666-4666-8666-666666666666' as OperationId,
    runId,
    attemptEpoch: 1,
    operationKey: 'observed-tool-call',
    canonicalInputDigest: 'input:sha256:observed',
    state: 'completed',
    observationMode: 'observed',
    toolReplaySafe: false,
    createdAt: now,
    updatedAt: now,
  };
  const event: RunEvent<{ state: CanonicalRunLifecycle }> = {
    id: 'event:77777777-7777-4777-8777-777777777777',
    runId,
    seq: 1,
    schemaVersion: 1,
    type: 'run.state_changed',
    attemptEpoch: 1,
    operationId,
    sandboxResourceId,
    approvalId: operation.approvalId,
    payload: { state: 'running' },
    createdAt: now,
    causationId: 'event:00000000-0000-4000-8000-000000000001',
  };
  const approvalBinding: ApprovalBinding = {
    operationId,
    attemptId,
    attemptEpoch: 1,
    inputDigest: operation.canonicalInputDigest,
    policyDigest: operation.policyDigest,
    approvalDigest: 'approval:sha256:7777',
  };
  const reconciliationCase: ReconciliationCase = {
    id: 'reconciliation:88888888-8888-4888-8888-888888888888',
    runId,
    operationId,
    state: 'open',
    version: 1,
    evidence: { providerStatus: 'unknown' },
    createdAt: now,
    updatedAt: now,
  };
  const reservation: UsageReservation = {
    id: 'usage:99999999-9999-4999-8999-999999999999',
    runId,
    operationId,
    requestKey: 'request:aaaaaaaa-aaaa-4aaa-8aaa-bbbbbbbbbbbb',
    state: 'unknown',
    unit: 'token',
    reservedUnits: 1000,
    reservedAmount: 0.05,
    unknownReason: 'provider timeout',
    createdAt: now,
    updatedAt: now,
  };

  assert.equal(submissionId.length > 0, true);
  assert.equal(workspaceVersionId.length > 0, true);
  assert.equal(run.legacyBaseline, false);
  assert.equal(attemptId.length > 0, true);
  assert.equal(ACTIVE_ATTEMPT_STATES.includes(attempt.state), true);
  assert.equal(ATTEMPT_STATES.includes('released'), true);
  assert.equal(MANAGED_OPERATION_STATES.includes(operation.state), true);
  assert.equal(observedOperation.observationMode, 'observed');
  assert.equal(RUN_EVENT_TYPES.includes(event.type), true);
  assert.equal(event.payload.state, 'running');
  assert.equal(MAX_RUN_EVENT_PAYLOAD_LENGTH, 65_536);
  assert.equal(approvalBinding.operationId, operation.id);
  assert.equal(RECONCILIATION_CASE_STATES.includes(reconciliationCase.state), true);
  assert.equal(USAGE_RESERVATION_STATES.includes(reservation.state), true);
  assert.equal(projectLegacyRunStatus(run.lifecycleState), 'running');
});
