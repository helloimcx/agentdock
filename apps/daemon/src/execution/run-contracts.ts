import { createHash } from 'node:crypto';
import type {
  AttemptId,
  AttemptEpoch,
  CanonicalRun,
  CanonicalRunLifecycle,
  OperationId,
  PrincipalId,
  RunAttempt,
  RunEvent,
  RunEventType,
  RunId,
  RunKind,
  SandboxResourceId,
  SubmissionId,
} from '@cc/superai-contracts';

export type RunEventPayload = Record<string, unknown>;
export type ExecutionRunEvent = RunEvent<RunEventPayload>;

const TERMINAL_RUN_LIFECYCLES: readonly CanonicalRunLifecycle[] = Object.freeze([
  'completed',
  'failed',
  'canceled',
  'interrupted',
]);

export const ACTIVE_LEASE_RUN_LIFECYCLES: readonly CanonicalRunLifecycle[] = Object.freeze([
  'running',
  'waiting_approval',
  'waiting_dependency',
  'waiting_external',
  'cancel_requested',
]);

export const RELEASE_TO_QUEUE_RUN_LIFECYCLES: readonly CanonicalRunLifecycle[] = Object.freeze([
  'running',
  'waiting_approval',
  'waiting_dependency',
  'waiting_external',
]);

export function isTerminalRunLifecycle(state: CanonicalRunLifecycle): boolean {
  return TERMINAL_RUN_LIFECYCLES.includes(state);
}

export function asPrincipalId(value: string): PrincipalId {
  return value as PrincipalId;
}

export function asSubmissionId(value: string): SubmissionId {
  return value as SubmissionId;
}

export function asRunId(value: string): RunId {
  return value as RunId;
}

export function asAttemptId(value: string): AttemptId {
  return value as AttemptId;
}

export function asOperationId(value: string): OperationId {
  return value as OperationId;
}

export class ExecutionAuthorityError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'ExecutionAuthorityError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class RunValidationError extends ExecutionAuthorityError {
  constructor(message: string, code = 'RUN_VALIDATION_ERROR') {
    super(code, message, 400);
    this.name = 'RunValidationError';
  }
}

export class RunNotFoundError extends ExecutionAuthorityError {
  constructor(message = 'Run does not exist.') {
    super('RUN_NOT_FOUND', message, 404);
    this.name = 'RunNotFoundError';
  }
}

export class RunConflictError extends ExecutionAuthorityError {
  constructor(code: string, message: string) {
    super(code, message, 409);
    this.name = 'RunConflictError';
  }
}

export class IdempotencyConflictError extends RunConflictError {
  constructor(message = 'The request key already identifies a different canonical request.') {
    super('IDEMPOTENCY_CONFLICT', message);
    this.name = 'IdempotencyConflictError';
  }
}

export class RunClaimConflictError extends RunConflictError {
  constructor(message = 'Run is already claimed or cannot be claimed in its current state.') {
    super('RUN_CLAIM_CONFLICT', message);
    this.name = 'RunClaimConflictError';
  }
}

export class RunStateConflictError extends RunConflictError {
  constructor(message = 'Run state does not match the expected state.') {
    super('RUN_STATE_CONFLICT', message);
    this.name = 'RunStateConflictError';
  }
}

export class RunInvalidTransitionError extends RunConflictError {
  constructor(current: CanonicalRunLifecycle, next: CanonicalRunLifecycle) {
    super('INVALID_RUN_TRANSITION', `Run lifecycle cannot transition from ${current} to ${next}.`);
    this.name = 'RunInvalidTransitionError';
  }
}

export class LeaseLostError extends ExecutionAuthorityError {
  readonly reason: string;

  constructor(reason: string, message = `Run lease is no longer valid (${reason}).`) {
    super('LEASE_LOST', message, 409);
    this.name = 'LeaseLostError';
    this.reason = reason;
  }
}

export class ExecutionSchemaError extends ExecutionAuthorityError {
  constructor(message: string) {
    super('EXECUTION_SCHEMA_ERROR', message, 500);
    this.name = 'ExecutionSchemaError';
  }
}

export interface RunFence {
  readonly runId: RunId;
  readonly attemptId: AttemptId;
  readonly epoch: AttemptEpoch;
  readonly owner: string;
  readonly bootId?: string;
}

export interface AdmitRunInput {
  readonly runId?: RunId;
  readonly submissionId?: SubmissionId;
  readonly threadId: string;
  readonly requestId?: string;
  readonly operationKind?: string;
  readonly runtimeType?: string;
  readonly principalId?: PrincipalId;
  readonly scope?: string;
  readonly kind?: RunKind;
  readonly workspaceId?: string;
  readonly payload: unknown;
  readonly identity?: unknown;
  readonly messageId?: string;
  readonly taskId?: string;
}

export interface AdmitRunRecord {
  readonly runId?: RunId;
  readonly submissionId: SubmissionId;
  readonly threadId: string;
  readonly requestId: string;
  readonly operationKind: string;
  readonly runtimeType: string;
  readonly principalId: PrincipalId;
  readonly scope?: string;
  readonly kind: RunKind;
  readonly workspaceId?: string;
  readonly payloadJson: string;
  readonly digest: string;
  readonly legacyDigest?: string;
  readonly messageId?: string;
  readonly taskId?: string;
}

export interface RunAdmissionResult {
  readonly run: CanonicalRun;
  readonly submissionId: SubmissionId;
  readonly digest: string;
  readonly deduplicated: boolean;
  readonly event?: ExecutionRunEvent;
}

export interface ClaimRunInput {
  readonly runId: RunId;
  readonly attemptId?: AttemptId;
  readonly owner: string;
  readonly bootId: string;
  readonly runtimeType: string;
  readonly configDigest: string;
  readonly boundaryDigest: string;
  readonly leaseTtlMs: number;
  readonly expectedState?: CanonicalRunLifecycle;
}

export interface ClaimRunRecord extends Omit<ClaimRunInput, 'attemptId'> {
  readonly attemptId: AttemptId;
}

export interface RunClaimResult {
  readonly run: CanonicalRun;
  readonly attempt: RunAttempt;
  readonly events: readonly ExecutionRunEvent[];
  readonly leaseExpiresAt: string;
}

export interface RenewLeaseInput {
  readonly fence: RunFence;
  readonly leaseTtlMs: number;
}

export type RenewLeaseRecord = RenewLeaseInput;

export interface RunLeaseResult {
  readonly run: CanonicalRun;
  readonly attempt: RunAttempt;
  readonly leaseExpiresAt: string;
  readonly heartbeatAt: string;
}

export interface ReleaseAttemptInput {
  readonly fence: RunFence;
  readonly expectedState?: CanonicalRunLifecycle;
  readonly nextState?: CanonicalRunLifecycle;
  readonly reason?: string;
  readonly payload?: RunEventPayload;
  readonly causationId?: string;
}

export type ReleaseAttemptRecord = ReleaseAttemptInput;

export interface RunReleaseResult {
  readonly run: CanonicalRun;
  readonly attempt: RunAttempt;
  readonly events: readonly ExecutionRunEvent[];
}

export interface RunTransitionInput {
  readonly fence: RunFence;
  readonly expectedState: CanonicalRunLifecycle;
  readonly nextState: CanonicalRunLifecycle;
  readonly terminalReason?: string;
  readonly eventType?: RunEventType;
  readonly payload?: RunEventPayload;
  readonly schemaVersion?: number;
  readonly causationId?: string;
  readonly operationId?: OperationId;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly approvalId?: string;
}

export type RunTransitionRecord = RunTransitionInput;

export interface RunTransitionResult {
  readonly run: CanonicalRun;
  readonly attempt: RunAttempt;
  readonly event: ExecutionRunEvent;
}

export interface AppendRunEventInput {
  readonly fence: RunFence;
  readonly expectedState: CanonicalRunLifecycle;
  readonly type: RunEventType;
  readonly payload?: RunEventPayload;
  readonly schemaVersion?: number;
  readonly causationId?: string;
  readonly operationId?: OperationId;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly approvalId?: string;
}

export type AppendRunEventRecord = AppendRunEventInput;

export interface RunEventAppendResult {
  readonly run: CanonicalRun;
  readonly attempt: RunAttempt;
  readonly event: ExecutionRunEvent;
}

export interface RequestCancellationInput {
  readonly runId: RunId;
  readonly expectedState?: CanonicalRunLifecycle;
  readonly reason?: string;
  readonly requestedBy?: PrincipalId;
  readonly causationId?: string;
}

export type RequestCancellationRecord = RequestCancellationInput;

export interface RunCancellationResult {
  readonly run: CanonicalRun;
  readonly applied: boolean;
  readonly reason?: 'terminal' | 'already_requested';
  readonly event?: ExecutionRunEvent;
}

export interface RunSnapshot {
  readonly run: CanonicalRun;
  readonly activeAttempt?: RunAttempt;
  readonly lastEventSeq: number;
  readonly eventsStartSeq: number;
  readonly contiguous?: boolean;
}

export interface ReadRunEventsQuery {
  readonly runId: RunId;
  readonly afterSeq?: number;
  readonly limit?: number;
}

export interface ListRunsQuery {
  readonly kind?: RunKind;
  readonly lifecycleStates?: readonly CanonicalRunLifecycle[];
}

export interface RunEventRead {
  readonly runId: RunId;
  readonly events: readonly ExecutionRunEvent[];
  readonly afterSeq: number;
  readonly lastEventSeq: number;
  readonly eventsStartSeq: number;
  readonly hasMore: boolean;
  readonly resyncRequired: boolean;
  readonly snapshot?: RunSnapshot;
}

export interface CompleteRunInput {
  readonly fence: RunFence;
  readonly expectedState?: CanonicalRunLifecycle;
  readonly terminalReason?: string;
  readonly payload?: RunEventPayload;
  readonly causationId?: string;
  readonly operationId?: OperationId;
  readonly sandboxResourceId?: SandboxResourceId;
  readonly approvalId?: string;
}

export interface RunStore {
  admitRun(input: AdmitRunRecord): Promise<RunAdmissionResult>;
  claimRun(input: ClaimRunRecord): Promise<RunClaimResult>;
  renewLease(input: RenewLeaseRecord): Promise<RunLeaseResult>;
  releaseAttempt(input: ReleaseAttemptRecord): Promise<RunReleaseResult>;
  transitionRun(input: RunTransitionRecord): Promise<RunTransitionResult>;
  appendEvent(input: AppendRunEventRecord): Promise<RunEventAppendResult>;
  requestCancellation(input: RequestCancellationRecord): Promise<RunCancellationResult>;
  getRun(runId: RunId): Promise<CanonicalRun | undefined>;
  getAttempt(attemptId: AttemptId): Promise<RunAttempt | undefined>;
  getSnapshot(runId: RunId): Promise<RunSnapshot | undefined>;
  readEvents(query: ReadRunEventsQuery): Promise<RunEventRead | undefined>;
  listRuns(query?: ListRunsQuery): Promise<readonly CanonicalRun[]>;
}

export interface RunCoordinator {
  admitRun(input: AdmitRunInput): Promise<RunAdmissionResult>;
  claimRun(input: ClaimRunInput): Promise<RunClaimResult>;
  renewLease(input: RenewLeaseInput): Promise<RunLeaseResult>;
  releaseAttempt(input: ReleaseAttemptInput): Promise<RunReleaseResult>;
  transitionRun(input: RunTransitionInput): Promise<RunTransitionResult>;
  appendEvent(input: AppendRunEventInput): Promise<RunEventAppendResult>;
  requestCancellation(input: RequestCancellationInput): Promise<RunCancellationResult>;
  completeRun(input: CompleteRunInput): Promise<RunTransitionResult>;
  getRun(runId: RunId): Promise<CanonicalRun | undefined>;
  getAttempt(attemptId: AttemptId): Promise<RunAttempt | undefined>;
  getSnapshot(runId: RunId): Promise<RunSnapshot | undefined>;
  readEvents(query: ReadRunEventsQuery): Promise<RunEventRead | undefined>;
  listRuns(query?: ListRunsQuery): Promise<readonly CanonicalRun[]>;
}

function canonicalize(value: unknown, seen: Set<object>): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RunValidationError('Canonical payload cannot contain non-finite numbers.');
    }
    return value;
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') throw new RunValidationError('Canonical payload cannot contain bigint values.');
    return value;
  }
  if (seen.has(value)) throw new RunValidationError('Canonical payload must not contain circular references.');
  seen.add(value);
  let normalized: unknown;
  if (Array.isArray(value)) {
    normalized = value.map((item) => canonicalize(item === undefined ? null : item, seen));
  } else {
    const object = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(object).sort()) {
      if (object[key] !== undefined) sorted[key] = canonicalize(object[key], seen);
    }
    normalized = sorted;
  }
  seen.delete(value);
  return normalized;
}

export function canonicalJson(value: unknown): string {
  try {
    return JSON.stringify(canonicalize(value, new Set())) ?? 'null';
  } catch (error) {
    if (error instanceof RunValidationError) throw error;
    throw new RunValidationError('Canonical payload must be JSON serializable.');
  }
}

export function canonicalRunRequestDigest(input: {
  readonly principalId: PrincipalId;
  readonly scope?: string;
  readonly identity: unknown;
}): string {
  return createHash('sha256').update(canonicalJson({
    principalId: input.principalId,
    scope: input.scope ?? null,
    identity: input.identity,
  })).digest('hex');
}

export function validateLeaseTtlMs(leaseTtlMs: number): void {
  const maxTtlMs = 30 * 24 * 60 * 60 * 1000;
  if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0 || leaseTtlMs > maxTtlMs) {
    throw new RunValidationError(`leaseTtlMs must be an integer between 1 and ${maxTtlMs}.`);
  }
}

export function requireNonEmptyText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RunValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function requireRequestId(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) {
    throw new RunValidationError('requestId must contain 1 to 512 characters.');
  }
  return value;
}

export function requireSchemaVersion(value: number | undefined): number {
  const schemaVersion = value ?? 1;
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion <= 0) {
    throw new RunValidationError('Run event schemaVersion must be a positive integer.');
  }
  return schemaVersion;
}

export function requireSha256Digest(value: string, label: string): string {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new RunValidationError(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}
