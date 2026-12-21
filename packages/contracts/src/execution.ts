import type { RunSummary } from './thread-types.js';

type BrandedString<TBrand extends string> = string & { readonly __brand: TBrand };

export type PrincipalId = BrandedString<'PrincipalId'>;
export type SubmissionId = BrandedString<'SubmissionId'>;
export type RunId = BrandedString<'RunId'>;
export type AttemptId = BrandedString<'AttemptId'>;
export type OperationId = BrandedString<'OperationId'>;
export type ExecutionId = BrandedString<'ExecutionId'>;
export type SandboxResourceId = BrandedString<'SandboxResourceId'>;
export type WorkspaceVersionId = BrandedString<'WorkspaceVersionId'>;
export type AttemptEpoch = number;

export const CANONICAL_RUN_LIFECYCLES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_dependency',
  'waiting_external',
  'cancel_requested',
  'completed',
  'failed',
  'canceled',
  'interrupted',
  'needs_reconciliation',
] as const;

export type CanonicalRunLifecycle = (typeof CANONICAL_RUN_LIFECYCLES)[number];

export type RunKind =
  | 'legacy'
  | 'interactive'
  | 'external'
  | 'automation'
  | 'scheduler'
  | 'butler'
  | 'mesh'
  | 'child';

export interface CanonicalRun {
  id: RunId;
  threadId: string;
  workspaceId?: string;
  principalId?: PrincipalId;
  kind: RunKind;
  lifecycleState: CanonicalRunLifecycle;
  currentAttemptEpoch: AttemptEpoch;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  availableAt?: string;
  cancelRequestedAt?: string;
  terminalReason?: string;
  legacyBaseline: boolean;
  startedAt: string;
  updatedAt: string;
}

const LEGACY_RUN_STATUS_BY_LIFECYCLE: Readonly<Record<CanonicalRunLifecycle, RunSummary['status']>> = {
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

/**
 * Projects canonical lifecycle onto the frozen legacy RunSummary.status union.
 * queued->queued, running->running, waiting_approval->awaiting_input,
 * waiting_dependency/waiting_external/cancel_requested->running,
 * completed->completed, failed->failed,
 * canceled/interrupted/needs_reconciliation->interrupted.
 */
export function projectLegacyRunStatus(canonicalState: CanonicalRunLifecycle): RunSummary['status'] {
  return LEGACY_RUN_STATUS_BY_LIFECYCLE[canonicalState] ?? 'interrupted';
}

export const ATTEMPT_STATES = [
  'claiming',
  'active',
  'running',
  'released',
  'lost',
  'completed',
  'failed',
  'canceled',
] as const;

export type AttemptState = (typeof ATTEMPT_STATES)[number];

/**
 * Attempt ownership state: claiming/active/running retain the unique active
 * lease for a Run; released/lost/completed/failed/canceled end ownership.
 */
export const ACTIVE_ATTEMPT_STATES: readonly AttemptState[] = [
  'claiming',
  'active',
  'running',
];

export interface RunAttempt {
  id: AttemptId;
  runId: RunId;
  epoch: AttemptEpoch;
  workerId: string;
  bootId: string;
  runtimeType: string;
  state: AttemptState;
  leaseExpiresAt?: string;
  heartbeatAt?: string;
  configDigest: string;
  boundaryDigest: string;
  createdAt: string;
  updatedAt: string;
}

export const RUN_EVENT_TYPES = [
  'run.admitted',
  'run.claimed',
  'run.state_changed',
  'run.cancel_requested',
  'attempt.state_changed',
  'operation.intent',
  'operation.state_changed',
  'operation.result',
  'approval.requested',
  'approval.resolved',
  'sandbox.state_changed',
  'delivery.receipt',
  'reconciliation.opened',
  'reconciliation.resolved',
] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export const MAX_RUN_EVENT_PAYLOAD_LENGTH = 65536;

export interface RunEvent<TPayload = Record<string, unknown>> {
  id: string;
  runId: RunId;
  seq: number;
  schemaVersion: number;
  type: RunEventType;
  attemptEpoch?: AttemptEpoch;
  operationId?: OperationId;
  sandboxResourceId?: SandboxResourceId;
  approvalId?: string;
  payload: TPayload;
  createdAt: string;
  causationId?: string;
}

export type ToolEffectClass = 'read_only' | 'idempotent_write' | 'non_idempotent_write';
export type ToolApprovalPolicy = 'never' | 'policy' | 'always';

export interface ToolCapability {
  capabilityId: string;
  schemaVersion: number;
  schemaDigest: string;
  executionTarget: string;
  effectClass: ToolEffectClass;
  idempotencyScope?: string;
  supportsLookup: boolean;
  supportsCancel: boolean;
  approvalPolicy: ToolApprovalPolicy;
  timeoutMs: number;
}

/**
 * Managed Operation state machine:
 * proposed -> waiting_approval | rejected | accepted -> dispatching -> running
 * -> completed | failed | canceled | unknown; unknown -> needs_reconciliation.
 */
export const MANAGED_OPERATION_STATES = [
  'proposed',
  'waiting_approval',
  'rejected',
  'accepted',
  'dispatching',
  'running',
  'completed',
  'failed',
  'canceled',
  'unknown',
  'needs_reconciliation',
] as const;

export type ManagedOperationState = (typeof MANAGED_OPERATION_STATES)[number];
export type OperationObservationMode = 'managed' | 'observed';

export interface ToolOperationBase {
  id: OperationId;
  runId: RunId;
  sandboxResourceId?: SandboxResourceId;
  attemptId?: AttemptId;
  attemptEpoch: AttemptEpoch;
  operationKey: string;
  canonicalInputDigest: string;
  executionId?: ExecutionId;
  providerIdentity?: string;
  state: ManagedOperationState;
  approvalId?: string;
  resultRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedOperation extends ToolOperationBase {
  capabilityId: string;
  schemaDigest: string;
  policyDigest: string;
  effectClass: ToolEffectClass;
  observationMode: 'managed';
}

export interface ObservedToolOperation extends ToolOperationBase {
  capabilityId?: string;
  schemaDigest?: string;
  policyDigest?: string;
  effectClass?: ToolEffectClass;
  observationMode: 'observed';
  toolReplaySafe: false;
}

export type ToolOperation = ManagedOperation | ObservedToolOperation;

export interface ApprovalBinding {
  operationId: OperationId;
  attemptId?: AttemptId;
  attemptEpoch?: AttemptEpoch;
  inputDigest: string;
  policyDigest: string;
  approvalDigest: string;
}

export const RECONCILIATION_CASE_STATES = [
  'open',
  'in_progress',
  'resolved',
  'abandoned',
] as const;

export type ReconciliationCaseState = (typeof RECONCILIATION_CASE_STATES)[number];

/** version is an optimistic lock: writers match the current version and increment it atomically. */
export interface ReconciliationCase {
  id: string;
  runId: RunId;
  operationId?: OperationId;
  state: ReconciliationCaseState;
  version: number;
  evidence: Record<string, unknown>;
  resolvedBy?: PrincipalId;
  resolution?: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export type OperationBatchState =
  | 'intents_committed'
  | 'dispatching'
  | 'blocked'
  | 'completed'
  | 'abandoned';

export interface OperationBatch {
  id: string;
  runId: RunId;
  attemptId: AttemptId;
  attemptEpoch: AttemptEpoch;
  batchKey: string;
  batchDigest: string;
  state: OperationBatchState;
  blockedByOperationId?: OperationId;
  barrierReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalRunOperationSummary {
  total: number;
  active: number;
  unknown: number;
  needsReconciliation: number;
  pendingApprovals: number;
  openReconciliationCases: number;
}

export interface ReconciliationResolveInput {
  action: 'lookup' | 'record_observed_effect' | 'confirm_not_executed' | 'abandon_run';
  expectedVersion: number;
  evidence?: Record<string, unknown>;
  outcome?: {
    ok: boolean;
    exitCode?: number;
    resultRef?: string;
  };
  reason?: string;
}

export interface OperationApprovalResolveInput {
  decision: 'approved' | 'rejected';
  resolution?: string;
}

export const USAGE_RESERVATION_STATES = [
  'pending',
  'known',
  'unknown',
  'applied',
] as const;

export type UsageReservationState = (typeof USAGE_RESERVATION_STATES)[number];

export interface UsageReservation {
  id: string;
  runId: RunId;
  operationId?: OperationId;
  requestKey: string;
  state: UsageReservationState;
  unit?: string;
  units?: number;
  amount?: number;
  reservedUnits?: number;
  reservedAmount?: number;
  unknownReason?: string;
  createdAt: string;
  updatedAt: string;
}
