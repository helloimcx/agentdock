import { createHash } from 'node:crypto';
import type {
  AttemptId,
  AttemptEpoch,
  CanonicalRun,
  ExecutionId,
  ManagedOperation,
  ManagedOperationState,
  OperationBatch,
  OperationBatchState,
  OperationId,
  ObservedToolOperation,
  PrincipalId,
  ReconciliationCase,
  RunId,
  SandboxResourceId,
  ToolApprovalPolicy,
  ToolCapability,
  ToolEffectClass,
  ToolOperation,
} from '@cc/superai-contracts';
import {
  ExecutionAuthorityError,
  canonicalJson,
  type RunFence,
} from './run-contracts.js';

export type { OperationBatch, OperationBatchState } from '@cc/superai-contracts';

type ToolApprovalDecision = 'approved' | 'rejected';
type ApprovalPolicyDecision = 'required' | 'not_required';

export interface OperationCapabilitySnapshot extends ToolCapability {
  readonly policyDigest: string;
  readonly maxAttempts: number;
}

export interface ToolCapabilityDefinition {
  readonly capabilityId: string;
  readonly schemaVersion: number;
  readonly inputSchema: unknown;
  readonly executionTarget: string;
  readonly effectClass: ToolEffectClass;
  readonly idempotencyScope?: string;
  readonly supportsLookup: boolean;
  readonly supportsCancel: boolean;
  readonly approvalPolicy: ToolApprovalPolicy;
  readonly timeoutMs: number;
  readonly maxAttempts?: number;
  readonly policy?: Record<string, unknown>;
}

export interface RegisteredToolCapability extends OperationCapabilitySnapshot {
  readonly inputSchema: unknown;
  readonly policy: Record<string, unknown>;
}

export interface ToolCapabilityRegistry {
  register(definition: ToolCapabilityDefinition): RegisteredToolCapability;
  get(capabilityId: string): RegisteredToolCapability | undefined;
  require(capabilityId: string): RegisteredToolCapability;
  list(): readonly RegisteredToolCapability[];
}

export interface ApprovalPolicyEvaluationInput {
  readonly capability: RegisteredToolCapability;
  readonly operationId: OperationId;
  readonly operationKey: string;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly context?: Record<string, unknown>;
}

export type ApprovalPolicyEvaluator = (
  input: ApprovalPolicyEvaluationInput,
) => ApprovalPolicyDecision;

interface ProviderBusinessOutcome {
  readonly ok: boolean;
  readonly exitCode?: number;
  readonly resultRef?: string;
}

export type ProviderOperationObservation =
  | {
      readonly status: 'completed';
      readonly providerIdentity?: string;
      readonly outcome: ProviderBusinessOutcome;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'running';
      readonly providerIdentity?: string;
      readonly resultRef?: string;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'failed';
      readonly providerIdentity?: string;
      readonly reason: string;
      readonly definitelyNotExecuted?: boolean;
      readonly resultRef?: string;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'canceled';
      readonly providerIdentity?: string;
      readonly reason: string;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'unknown';
      readonly providerIdentity?: string;
      readonly reason: string;
      readonly evidence?: Record<string, unknown>;
    };

export interface ProviderDispatchRequest {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly attemptNumber: number;
  readonly capabilityId: string;
  readonly executionTarget: string;
  readonly effectClass: ToolEffectClass;
  readonly idempotencyScope?: string;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly timeoutMs: number;
  readonly input?: unknown;
  readonly signal?: AbortSignal;
}

export interface ProviderLookupRequest {
  readonly operationId: OperationId;
  readonly executionId?: ExecutionId;
  readonly providerIdentity?: string;
  readonly attemptId?: AttemptId;
  readonly attemptEpoch?: AttemptEpoch;
  readonly capabilityId: string;
  readonly executionTarget: string;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type ProviderLookupResult =
  | {
      readonly status: 'observed';
      readonly providerIdentity?: string;
      readonly observation: ProviderOperationObservation;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'not_found';
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'inconclusive';
      readonly evidence?: Record<string, unknown>;
      readonly reason?: string;
    };

interface ProviderCancelRequest extends ProviderLookupRequest {
  readonly reason: string;
}

type ProviderCancelResult =
  | {
      readonly status: 'canceled';
      readonly providerIdentity?: string;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'running';
      readonly providerIdentity?: string;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly status: 'unknown';
      readonly reason: string;
      readonly providerIdentity?: string;
      readonly evidence?: Record<string, unknown>;
    };

export interface OperationProviderAdapter {
  dispatch(request: ProviderDispatchRequest): Promise<ProviderOperationObservation>;
  lookup?(request: ProviderLookupRequest): Promise<ProviderLookupResult>;
  cancel?(request: ProviderCancelRequest): Promise<ProviderCancelResult>;
}

export interface OperationIntentInput {
  readonly operationId?: OperationId;
  readonly operationKey: string;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly capabilityId: string;
  readonly input: unknown;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly approvalExpiresAt?: string;
  readonly approvalScopes?: readonly string[];
  readonly approvalId?: string;
  readonly requestedBy?: PrincipalId;
}

export interface CommitOperationBatchInput {
  readonly fence: RunFence;
  readonly batchKey: string;
  readonly operations: readonly OperationIntentInput[];
  readonly policyContext?: Record<string, unknown>;
}

export interface IntentOperationInput extends OperationIntentInput {
  readonly fence: RunFence;
  readonly policyContext?: Record<string, unknown>;
}

export interface OperationIntentPlan {
  readonly operationId: OperationId;
  readonly operationKey: string;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly capability: OperationCapabilitySnapshot;
  readonly intentDigest: string;
  readonly approvalRequired: boolean;
  readonly approvalId?: string;
  readonly approvalExpiresAt?: string;
  readonly approvalScopes?: readonly string[];
  readonly requestedBy?: PrincipalId;
}

export interface CommitBatchRecord {
  readonly fence: RunFence;
  readonly batchKey: string;
  readonly operations: readonly OperationIntentPlan[];
}

export interface OperationBatchView {
  readonly batch: OperationBatch;
  readonly operations: readonly ToolOperation[];
}

export interface OperationBatchCommitResult {
  readonly batch: OperationBatch;
  readonly operations: readonly ToolOperation[];
  readonly deduplicated: boolean;
}

export interface OperationIntentRecord {
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly operationKey: string;
  readonly intentDigest: string;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly capability: OperationCapabilitySnapshot;
  readonly approvalRequired: boolean;
  readonly createdAt: string;
}

export interface BoundApprovalRecord {
  readonly id: string;
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly inputDigest: string;
  readonly policyDigest: string;
  readonly approvalDigest: string;
  readonly status: string;
  readonly expiresAt: string;
  readonly resolvedBy?: PrincipalId;
  readonly resolution?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt?: string;
  readonly metadata: Record<string, unknown>;
}

export interface DispatchOperationBatchInput {
  readonly fence: RunFence;
  readonly batchId: string;
  readonly provider: OperationProviderAdapter;
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly policyContext?: Record<string, unknown>;
}

export interface OperationDispatchOutcome {
  readonly operationId: OperationId;
  readonly state: ManagedOperationState;
  readonly attempts: number;
  readonly executionId?: ExecutionId;
  readonly providerIdentity?: string;
  readonly outcome?: ProviderBusinessOutcome;
  readonly reconciliationCaseId?: string;
  readonly reason?: string;
}

export interface DispatchOperationBatchResult {
  readonly batch: OperationBatch;
  readonly outcomes: readonly OperationDispatchOutcome[];
  readonly blocked: boolean;
}

export interface ObserveOperationInput {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly observation: ProviderOperationObservation;
  readonly fence: RunFence;
}

export interface RecordOutOfBandObservationInput {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly observation: ProviderOperationObservation;
  readonly operator: PrincipalId;
  readonly evidence: Record<string, unknown>;
}

export type RecordOutOfBandObservationRecord = RecordOutOfBandObservationInput;

export interface OperationObservationResult {
  readonly operation: ToolOperation;
  readonly batch?: OperationBatch;
  readonly run?: CanonicalRun;
  readonly reconciliationCase?: ReconciliationCase;
}

export interface BatchDispatchValidation {
  readonly operationId: OperationId;
  readonly capability: OperationCapabilitySnapshot;
  readonly approvalRequiredNow: boolean;
}

export interface PrepareBatchDispatchRecord {
  readonly fence: RunFence;
  readonly batchId: string;
  readonly validations: readonly BatchDispatchValidation[];
}

export interface PreparedOperationDispatch {
  readonly operation: ManagedOperation;
  readonly intent: OperationIntentRecord;
  readonly capability: OperationCapabilitySnapshot;
  readonly approvalRequiredNow: boolean;
}

export interface PreparedBatchDispatch {
  readonly batch: OperationBatch;
  readonly pending: readonly PreparedOperationDispatch[];
  readonly allTerminal: boolean;
}

export interface BeginOperationDispatchRecord {
  readonly fence: RunFence;
  readonly operationId: OperationId;
  readonly capability: OperationCapabilitySnapshot;
  readonly approvalRequiredNow: boolean;
}

export interface StartedOperationDispatch {
  readonly operation: ManagedOperation;
  readonly intent: OperationIntentRecord;
  readonly executionId: ExecutionId;
  readonly attemptNumber: number;
}

export interface RecordOperationObservationRecord {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly observation: ProviderOperationObservation;
  readonly fence: RunFence;
}

export interface RecordOperationUnknownRecord {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly reason: string;
  readonly providerIdentity?: string;
  readonly evidence?: Record<string, unknown>;
  readonly allowRetry: boolean;
  readonly capability?: OperationCapabilitySnapshot;
  readonly approvalRequiredNow?: boolean;
  readonly fence: RunFence;
}

export interface OperationUnknownResult {
  readonly operation: ToolOperation;
  readonly retry?: {
    readonly executionId: ExecutionId;
    readonly attemptNumber: number;
  };
  readonly reconciliationCase?: ReconciliationCase;
  readonly batch?: OperationBatch;
  readonly run?: CanonicalRun;
  readonly attempts: number;
}

export function toOperationObservationResult(
  unknown: Pick<OperationUnknownResult, 'operation' | 'batch' | 'run' | 'reconciliationCase'>,
): OperationObservationResult {
  return {
    operation: unknown.operation,
    ...(unknown.batch ? { batch: unknown.batch } : {}),
    ...(unknown.run ? { run: unknown.run } : {}),
    ...(unknown.reconciliationCase ? { reconciliationCase: unknown.reconciliationCase } : {}),
  };
}

export interface CreateApprovalStoreRecord {
  readonly fence: RunFence;
  readonly operationId: OperationId;
  readonly approvalId?: string;
  readonly expiresAt: string;
  readonly requestedBy?: PrincipalId;
  readonly scopes?: readonly string[];
  readonly capability: OperationCapabilitySnapshot;
}

export interface RequestOperationApprovalInput {
  readonly fence: RunFence;
  readonly operationId: OperationId;
  readonly approvalId?: string;
  readonly expiresAt: string;
  readonly requestedBy?: PrincipalId;
  readonly scopes?: readonly string[];
}

export interface ResolveApprovalStoreRecord {
  readonly approvalId: string;
  readonly decision: ToolApprovalDecision;
  readonly resolvedBy: PrincipalId;
  readonly resolution?: string;
  readonly capability: OperationCapabilitySnapshot;
  readonly fence?: RunFence;
}

export interface ResolveOperationApprovalInput {
  readonly approvalId: string;
  readonly decision: ToolApprovalDecision;
  readonly resolvedBy: PrincipalId;
  readonly resolution?: string;
  readonly fence?: RunFence;
  readonly assertFence?: () => RunFence;
}

export interface ResolveApprovalResult {
  readonly approval: BoundApprovalRecord;
  readonly operation: ToolOperation;
  readonly batch?: OperationBatch;
}

export type ReconciliationCommand =
  | {
      readonly kind: 'lookup';
      readonly caseId: string;
      readonly expectedVersion: number;
      readonly operator: PrincipalId;
      readonly provider: OperationProviderAdapter;
      readonly evidence?: Record<string, unknown>;
    }
  | {
      readonly kind: 'record_observed_effect';
      readonly caseId: string;
      readonly expectedVersion: number;
      readonly operator: PrincipalId;
      readonly outcome: ProviderBusinessOutcome;
      readonly evidence: Record<string, unknown>;
    }
  | {
      readonly kind: 'confirm_not_executed';
      readonly caseId: string;
      readonly expectedVersion: number;
      readonly operator: PrincipalId;
      readonly evidence: Record<string, unknown>;
    }
  | {
      readonly kind: 'abandon_run';
      readonly caseId: string;
      readonly expectedVersion: number;
      readonly operator: PrincipalId;
      readonly reason: string;
      readonly evidence?: Record<string, unknown>;
    };

interface ReconciliationLookupInconclusiveRecord {
  readonly action: 'lookup_inconclusive';
  readonly caseId: string;
  readonly expectedVersion: number;
  readonly operator: PrincipalId;
  readonly evidence: Record<string, unknown>;
  readonly lookup: Record<string, unknown>;
}

interface ReconciliationObservedEffectRecord {
  readonly action: 'observed_effect';
  readonly caseId: string;
  readonly expectedVersion: number;
  readonly operator: PrincipalId;
  readonly evidence: Record<string, unknown>;
  readonly observation: ProviderOperationObservation;
  readonly providerIdentity?: string;
}

interface ReconciliationNotExecutedRecord {
  readonly action: 'confirm_not_executed';
  readonly caseId: string;
  readonly expectedVersion: number;
  readonly operator: PrincipalId;
  readonly evidence: Record<string, unknown>;
}

interface ReconciliationAbandonRecord {
  readonly action: 'abandon_run';
  readonly caseId: string;
  readonly expectedVersion: number;
  readonly operator: PrincipalId;
  readonly reason: string;
  readonly evidence?: Record<string, unknown>;
}

export type ApplyReconciliationRecord =
  | ReconciliationLookupInconclusiveRecord
  | ReconciliationObservedEffectRecord
  | ReconciliationNotExecutedRecord
  | ReconciliationAbandonRecord;

export interface ReconciliationApplyResult {
  readonly case: ReconciliationCase;
  readonly operation?: ToolOperation;
  readonly batch?: OperationBatch;
  readonly run?: CanonicalRun;
}

export interface RecoverOperationsRecord {
  readonly runId?: RunId;
  readonly recoveredBy?: PrincipalId;
}

export interface RecoverOperationsResult {
  readonly operations: readonly ToolOperation[];
  readonly cases: readonly ReconciliationCase[];
  readonly batches: readonly OperationBatch[];
  readonly runs: readonly CanonicalRun[];
}

export interface RecordObservedOperationRecord {
  readonly runId: RunId;
  readonly fence?: RunFence;
  readonly attemptEpoch?: number;
  readonly operationId: OperationId;
  readonly operationKey: string;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly canonicalInputDigest: string;
  readonly state: ManagedOperationState;
  readonly providerIdentity?: string;
  readonly resultRef?: string;
}

export interface OpenRunReconciliationCaseInput {
  readonly runId: RunId;
  readonly evidence?: Record<string, unknown>;
  readonly reason: string;
}

type OperationBarrierKind =
  | 'active_batch'
  | 'batch_blocked'
  | 'operation_unknown'
  | 'reconciliation_open'
  | 'run_parked'
  | 'run_cancel_requested'
  | 'run_terminal';

export interface OperationBarrierBlocker {
  readonly kind: OperationBarrierKind;
  readonly message: string;
  readonly batchId?: string;
  readonly operationId?: OperationId;
  readonly reconciliationCaseId?: string;
}

export interface OperationTurnBarrier {
  readonly allowed: boolean;
  readonly blockers: readonly OperationBarrierBlocker[];
}

export interface OperationStore {
  commitBatch(input: CommitBatchRecord): Promise<OperationBatchCommitResult>;
  getBatch(batchId: string): Promise<OperationBatchView | undefined>;
  getBatchByKey(runId: RunId, batchKey: string): Promise<OperationBatchView | undefined>;
  listBatches(runId: RunId): Promise<readonly OperationBatch[]>;
  listOperations(runId: RunId): Promise<readonly ToolOperation[]>;
  getOperation(operationId: OperationId): Promise<ToolOperation | undefined>;
  getOperationIntent(operationId: OperationId): Promise<OperationIntentRecord | undefined>;
  getApproval(approvalId: string): Promise<BoundApprovalRecord | undefined>;
  getReconciliationCase(caseId: string): Promise<ReconciliationCase | undefined>;
  listReconciliationCases(runId: RunId): Promise<readonly ReconciliationCase[]>;
  getTurnBarrier(runId: RunId): Promise<OperationTurnBarrier>;
  prepareBatchDispatch(input: PrepareBatchDispatchRecord): Promise<PreparedBatchDispatch>;
  beginOperationDispatch(input: BeginOperationDispatchRecord): Promise<StartedOperationDispatch>;
  recordOperationObservation(
    input: RecordOperationObservationRecord,
  ): Promise<OperationObservationResult>;
  recordOutOfBandObservation(
    input: RecordOutOfBandObservationRecord,
  ): Promise<OperationObservationResult>;
  recordOperationUnknown(input: RecordOperationUnknownRecord): Promise<OperationUnknownResult>;
  recordObservedOperation(input: RecordObservedOperationRecord): Promise<ObservedToolOperation>;
  openRunReconciliationCase(
    input: OpenRunReconciliationCaseInput,
  ): Promise<ReconciliationCase | undefined>;
  createApprovalRequest(input: CreateApprovalStoreRecord): Promise<BoundApprovalRecord>;
  resolveApproval(input: ResolveApprovalStoreRecord): Promise<ResolveApprovalResult>;
  applyReconciliation(input: ApplyReconciliationRecord): Promise<ReconciliationApplyResult>;
  recoverAfterRestart(input?: RecoverOperationsRecord): Promise<RecoverOperationsResult>;
}

export interface OperationCoordinator {
  commitBatch(input: CommitOperationBatchInput): Promise<OperationBatchCommitResult>;
  intentOperation(input: IntentOperationInput): Promise<OperationBatchCommitResult>;
  dispatchBatch(input: DispatchOperationBatchInput): Promise<DispatchOperationBatchResult>;
  observeOperation(input: ObserveOperationInput): Promise<OperationObservationResult>;
  recordOutOfBandObservation(
    input: RecordOutOfBandObservationInput,
  ): Promise<OperationObservationResult>;
  requestApproval(input: RequestOperationApprovalInput): Promise<BoundApprovalRecord>;
  resolveApproval(input: ResolveOperationApprovalInput): Promise<ResolveApprovalResult>;
  reconcile(command: ReconciliationCommand): Promise<ReconciliationApplyResult>;
  openRunReconciliationCase(
    input: OpenRunReconciliationCaseInput,
  ): Promise<ReconciliationCase | undefined>;
  recoverAfterRestart(input?: RecoverOperationsRecord): Promise<RecoverOperationsResult>;
  getTurnBarrier(runId: RunId): Promise<OperationTurnBarrier>;
  assertTurnAllowed(runId: RunId): Promise<void>;
  getBatch(batchId: string): Promise<OperationBatchView | undefined>;
  listOperations(runId: RunId): Promise<readonly ToolOperation[]>;
  listBatches(runId: RunId): Promise<readonly OperationBatch[]>;
  getOperation(operationId: OperationId): Promise<ToolOperation | undefined>;
  getReconciliationCase(caseId: string): Promise<ReconciliationCase | undefined>;
  listReconciliationCases(runId: RunId): Promise<readonly ReconciliationCase[]>;
}

export class OperationValidationError extends ExecutionAuthorityError {
  constructor(message: string, code = 'OPERATION_VALIDATION_ERROR') {
    super(code, message, 400);
    this.name = 'OperationValidationError';
  }
}

export class OperationNotFoundError extends ExecutionAuthorityError {
  constructor(message = 'Operation ledger record does not exist.') {
    super('OPERATION_NOT_FOUND', message, 404);
    this.name = 'OperationNotFoundError';
  }
}

export class OperationIdempotencyConflictError extends ExecutionAuthorityError {
  constructor(message = 'Operation or batch identity already binds a different canonical intent.') {
    super('OPERATION_IDEMPOTENCY_CONFLICT', message, 409);
    this.name = 'OperationIdempotencyConflictError';
  }
}

export class OperationStateConflictError extends ExecutionAuthorityError {
  constructor(code: string, message: string) {
    super(code, message, 409);
    this.name = 'OperationStateConflictError';
  }
}

export class ApprovalValidationError extends ExecutionAuthorityError {
  readonly reason: string;
  readonly operationId?: OperationId;
  readonly approvalId?: string;

  constructor(
    reason: string,
    message: string,
    details: { operationId?: OperationId; approvalId?: string } = {},
  ) {
    super('APPROVAL_VALIDATION_FAILED', message, 403);
    this.name = 'ApprovalValidationError';
    this.reason = reason;
    this.operationId = details.operationId;
    this.approvalId = details.approvalId;
  }
}

export class OperationBatchNotReadyError extends ExecutionAuthorityError {
  readonly operationId?: OperationId;

  constructor(operationId: OperationId | undefined, message: string) {
    super('OPERATION_BATCH_NOT_READY', message, 409);
    this.name = 'OperationBatchNotReadyError';
    this.operationId = operationId;
  }
}

export class OperationBarrierError extends ExecutionAuthorityError {
  readonly blocker: OperationBarrierBlocker;

  constructor(blocker: OperationBarrierBlocker) {
    super('OPERATION_BARRIER', blocker.message, 409);
    this.name = 'OperationBarrierError';
    this.blocker = blocker;
  }
}

export class ReconciliationValidationError extends ExecutionAuthorityError {
  constructor(code: string, message: string, statusCode = 409) {
    super(code, message, statusCode);
    this.name = 'ReconciliationValidationError';
  }
}

export class ReconciliationVersionConflictError extends ExecutionAuthorityError {
  readonly expectedVersion: number;
  readonly actualVersion?: number;

  constructor(expectedVersion: number, actualVersion?: number) {
    super(
      'RECONCILIATION_VERSION_CONFLICT',
      `Reconciliation case version conflict: expected ${expectedVersion}, actual ${actualVersion ?? 'unknown'}.`,
      409,
    );
    this.name = 'ReconciliationVersionConflictError';
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class ToolCapabilityNotFoundError extends ExecutionAuthorityError {
  constructor(capabilityId: string) {
    super(
      'TOOL_CAPABILITY_NOT_FOUND',
      `Trusted ToolCapability ${capabilityId} is not registered.`,
      400,
    );
    this.name = 'ToolCapabilityNotFoundError';
  }
}

const ALLOWED_OPERATION_TRANSITIONS: Readonly<
  Record<ManagedOperationState, readonly ManagedOperationState[]>
> = {
  proposed: ['waiting_approval', 'rejected', 'accepted'],
  waiting_approval: ['accepted', 'rejected', 'canceled'],
  rejected: [],
  accepted: ['dispatching', 'canceled'],
  dispatching: ['running', 'failed', 'canceled', 'unknown'],
  running: ['completed', 'failed', 'canceled', 'unknown'],
  completed: [],
  failed: [],
  canceled: [],
  unknown: ['needs_reconciliation'],
  needs_reconciliation: ['completed', 'failed', 'canceled'],
};

const TERMINAL_OPERATION_STATES: readonly ManagedOperationState[] = Object.freeze([
  'rejected',
  'completed',
  'failed',
  'canceled',
]);

export function isTerminalOperationState(state: ManagedOperationState): boolean {
  return TERMINAL_OPERATION_STATES.includes(state);
}

export function assertOperationStateTransition(
  current: ManagedOperationState,
  next: ManagedOperationState,
): void {
  if (current === next || !(ALLOWED_OPERATION_TRANSITIONS[current] ?? []).includes(next)) {
    throw new OperationStateConflictError(
      'INVALID_OPERATION_TRANSITION',
      `Operation cannot transition from ${current} to ${next}.`,
    );
  }
}

export function automaticRetryAllowed(
  effectClass: ToolEffectClass,
  idempotencyScope: string | undefined,
  maxAttempts: number,
): boolean {
  if (maxAttempts <= 1) return false;
  if (effectClass === 'read_only') return true;
  return effectClass === 'idempotent_write' && Boolean(idempotencyScope?.trim());
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function digestCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function canonicalInputDigest(input: unknown): string {
  return digestCanonicalJson(input);
}

export function computeIntentDigest(input: {
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly operationKey: string;
  readonly inputDigest: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly capability: OperationCapabilitySnapshot;
  readonly approvalRequired: boolean;
  readonly approvalExpiresAt?: string;
  readonly approvalScopes?: readonly string[];
}): string {
  return digestCanonicalJson({
    version: 1,
    runId: input.runId,
    attemptId: input.attemptId,
    attemptEpoch: input.attemptEpoch,
    operationKey: input.operationKey,
    inputDigest: input.inputDigest,
    inputRef: input.inputRef ?? null,
    targetRef: input.targetRef ?? null,
    resourceGeneration: input.resourceGeneration ?? null,
    capability: {
      capabilityId: input.capability.capabilityId,
      schemaVersion: input.capability.schemaVersion,
      schemaDigest: input.capability.schemaDigest,
      policyDigest: input.capability.policyDigest,
      executionTarget: input.capability.executionTarget,
      effectClass: input.capability.effectClass,
      idempotencyScope: input.capability.idempotencyScope ?? null,
      supportsLookup: input.capability.supportsLookup,
      supportsCancel: input.capability.supportsCancel,
      approvalPolicy: input.capability.approvalPolicy,
      timeoutMs: input.capability.timeoutMs,
      maxAttempts: input.capability.maxAttempts,
    },
    approvalRequired: input.approvalRequired,
    approvalExpiresAt: input.approvalExpiresAt ?? null,
    approvalScopes: input.approvalScopes ?? [],
  });
}

export function computeBatchDigest(input: {
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly batchKey: string;
  readonly operations: readonly {
    readonly operationId: OperationId;
    readonly intentDigest: string;
  }[];
}): string {
  return digestCanonicalJson({
    version: 1,
    runId: input.runId,
    attemptId: input.attemptId,
    attemptEpoch: input.attemptEpoch,
    batchKey: input.batchKey,
    operations: input.operations.map((operation) => ({
      operationId: operation.operationId,
      intentDigest: operation.intentDigest,
    })),
  });
}

export function normalizeApprovalScopes(scopes: readonly string[] | undefined): string[] {
  if (!scopes) return [];
  const normalized: string[] = [];
  for (const scope of scopes) {
    const value = typeof scope === 'string' ? scope.trim() : '';
    if (!value) {
      throw new OperationValidationError('Approval scopes must contain non-empty strings.');
    }
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized.sort();
}

export function computeApprovalDigest(input: {
  readonly approvalId: string;
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly attemptEpoch: AttemptEpoch;
  readonly inputDigest: string;
  readonly policyDigest: string;
  readonly schemaDigest: string;
  readonly capabilityId: string;
  readonly executionTarget: string;
  readonly inputRef?: string;
  readonly targetRef?: string;
  readonly resourceGeneration?: number;
  readonly expiresAt: string;
  readonly scopes: readonly string[];
}): string {
  return digestCanonicalJson({
    protocolVersion: 1,
    approvalId: input.approvalId,
    operationId: input.operationId,
    runId: input.runId,
    attemptId: input.attemptId,
    attemptEpoch: input.attemptEpoch,
    inputDigest: input.inputDigest,
    policyDigest: input.policyDigest,
    schemaDigest: input.schemaDigest,
    capabilityId: input.capabilityId,
    executionTarget: input.executionTarget,
    inputRef: input.inputRef ?? null,
    targetRef: input.targetRef ?? null,
    resourceGeneration: input.resourceGeneration ?? null,
    expiresAt: input.expiresAt,
    scopes: normalizeApprovalScopes(input.scopes),
  });
}

