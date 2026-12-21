import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_RUN_EVENT_PAYLOAD_LENGTH,
  RUN_EVENT_TYPES,
  type AttemptId,
  type AttemptEpoch,
  type CanonicalRun,
  type CanonicalRunLifecycle,
  type ExecutionId,
  type ManagedOperation,
  type ManagedOperationState,
  type OperationId,
  type PrincipalId,
  type ReconciliationCase,
  type ReconciliationCaseState,
  type RunEventType,
  type RunId,
  type SandboxResourceId,
  type ToolOperation,
  type ToolOperationBase,
} from '@cc/superai-contracts';
import { sqliteColumnExists } from '../kernel/sqlite-schema-inspection.js';
import {
  ExecutionSchemaError,
  LeaseLostError,
  RunValidationError,
  isTerminalRunLifecycle,
  requireSchemaVersion,
  type ExecutionRunEvent,
  type RunEventPayload,
  type RunFence,
} from './run-contracts.js';
import {
  ATTEMPT_COLUMNS,
  RUN_COLUMNS,
  assertRunAttemptFenceState,
  hasTable,
  isRunAttemptLeaseActive,
  mapAttemptRow,
  mapRunRow,
  serializeEventPayload,
  submissionStatusForLifecycle,
  validateEventAttemptEpoch,
  type AttemptRow,
  type RunRow,
} from './sqlite-run-store-support.js';
import {
  ApprovalValidationError,
  OperationStateConflictError,
  OperationValidationError,
  type BoundApprovalRecord,
  type OperationBatch,
  type OperationCapabilitySnapshot,
  type OperationIntentRecord,
} from './operation-contracts.js';

export const OPERATION_COLUMNS = `
  id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
  capability_id, schema_digest, policy_digest, effect_class, execution_id, provider_identity,
  state, approval_id, result_ref, observation_mode, sandbox_resource_id, created_at, updated_at
`;

const INTENT_COLUMNS = `
  operation_id, run_id, attempt_id, attempt_epoch, operation_key, intent_digest,
  canonical_input_digest, input_ref, target_ref, resource_generation, capability_id,
  schema_version, schema_digest, policy_digest, effect_class, idempotency_scope,
  execution_target, supports_lookup, supports_cancel, approval_policy, timeout_ms,
  max_attempts, approval_required, created_at
`;

export const BATCH_COLUMNS = `
  id, run_id, attempt_id, attempt_epoch, batch_key, batch_digest, state,
  blocked_by_operation_id, barrier_reason, created_at, updated_at
`;

export const APPROVAL_COLUMNS = `
  id, run_id, thread_id, workspace_id, status, expires_at, resolved_by, resolution,
  created_at, updated_at, resolved_at, metadata_json, operation_id, attempt_id,
  attempt_epoch, input_digest, policy_digest, approval_digest, scopes_json
`;

export const CASE_COLUMNS = `
  id, run_id, operation_id, state, version, evidence_json, resolved_by, resolution,
  created_at, updated_at, resolved_at
`;

const DISPATCH_COLUMNS = `
  execution_id, operation_id, attempt_id, attempt_epoch, attempt_number, state,
  provider_identity, result_ref, created_at, updated_at
`;

export interface OperationRow {
  id: string;
  run_id: string;
  sandbox_resource_id: string | null;
  attempt_id: string | null;
  attempt_epoch: number | bigint;
  operation_key: string;
  canonical_input_digest: string;
  capability_id: string | null;
  schema_digest: string | null;
  policy_digest: string | null;
  effect_class: string | null;
  execution_id: string | null;
  provider_identity: string | null;
  state: ManagedOperationState;
  approval_id: string | null;
  result_ref: string | null;
  observation_mode: 'managed' | 'observed';
  created_at: string;
  updated_at: string;
}

export interface IntentRow {
  operation_id: string;
  run_id: string;
  attempt_id: string;
  attempt_epoch: number | bigint;
  operation_key: string;
  intent_digest: string;
  canonical_input_digest: string;
  input_ref: string | null;
  target_ref: string | null;
  resource_generation: number | bigint | null;
  capability_id: string;
  schema_version: number | bigint;
  schema_digest: string;
  policy_digest: string;
  effect_class: string;
  idempotency_scope: string | null;
  execution_target: string;
  supports_lookup: number | bigint;
  supports_cancel: number | bigint;
  approval_policy: string;
  timeout_ms: number | bigint;
  max_attempts: number | bigint;
  approval_required: number | bigint;
  created_at: string;
}

export interface BatchRow {
  id: string;
  run_id: string;
  attempt_id: string;
  attempt_epoch: number | bigint;
  batch_key: string;
  batch_digest: string;
  state: OperationBatch['state'];
  blocked_by_operation_id: string | null;
  barrier_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRow {
  id: string;
  run_id: string;
  thread_id: string | null;
  workspace_id: string;
  status: string;
  expires_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  metadata_json: string;
  operation_id: string | null;
  attempt_id: string | null;
  attempt_epoch: number | bigint | null;
  input_digest: string | null;
  policy_digest: string | null;
  approval_digest: string | null;
  scopes_json: string;
}

export interface CaseRow {
  id: string;
  run_id: string;
  operation_id: string | null;
  state: ReconciliationCaseState;
  version: number | bigint;
  evidence_json: string;
  resolved_by: string | null;
  resolution: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface DispatchRow {
  execution_id: string;
  operation_id: string;
  attempt_id: string;
  attempt_epoch: number | bigint;
  attempt_number: number | bigint;
  state: string;
  provider_identity: string | null;
  result_ref: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalInsertValues {
  id: string;
  workspace_id: string;
  thread_id: string;
  run_id: string;
  device_id: string;
  kind: string;
  status: string;
  risk_level: string;
  title: string;
  description: string;
  requested_action: string;
  scopes_json: string;
  options_json: string;
  requested_by: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  metadata_json: string;
  operation_id: string;
  attempt_id: string;
  attempt_epoch: number;
  input_digest: string;
  policy_digest: string;
  approval_digest: string;
}

export interface ApprovalSource {
  approvalId: string;
  run: RunRow;
  operationId: OperationId;
  attemptId: AttemptId;
  attemptEpoch: AttemptEpoch;
  inputDigest: string;
  capability: OperationCapabilitySnapshot;
  inputRef?: string;
  targetRef?: string;
  resourceGeneration?: number;
  expiresAt: string;
  requestedBy?: PrincipalId;
  scopes?: readonly string[];
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ExecutionSchemaError(`${label} contains invalid JSON.`);
  }
}

export function parseJsonObject(value: string, label: string): Record<string, unknown> {
  const parsed = parseJson(value, label);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ExecutionSchemaError(`${label} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function optionalString(value: string | null): string | undefined {
  return value ? value : undefined;
}

function mapCapabilityFromIntent(row: IntentRow): OperationCapabilitySnapshot {
  return {
    capabilityId: row.capability_id,
    schemaVersion: Number(row.schema_version),
    schemaDigest: row.schema_digest,
    executionTarget: row.execution_target,
    effectClass: row.effect_class as OperationCapabilitySnapshot['effectClass'],
    ...(row.idempotency_scope ? { idempotencyScope: row.idempotency_scope } : {}),
    supportsLookup: Number(row.supports_lookup) === 1,
    supportsCancel: Number(row.supports_cancel) === 1,
    approvalPolicy: row.approval_policy as OperationCapabilitySnapshot['approvalPolicy'],
    timeoutMs: Number(row.timeout_ms),
    policyDigest: row.policy_digest,
    maxAttempts: Number(row.max_attempts),
  };
}

function mapOperationBase(row: OperationRow): ToolOperationBase {
  return {
    id: row.id as OperationId,
    runId: row.run_id as RunId,
    ...(row.sandbox_resource_id
      ? { sandboxResourceId: row.sandbox_resource_id as SandboxResourceId }
      : {}),
    ...(row.attempt_id ? { attemptId: row.attempt_id as AttemptId } : {}),
    attemptEpoch: Number(row.attempt_epoch),
    operationKey: row.operation_key,
    canonicalInputDigest: row.canonical_input_digest,
    ...(row.execution_id ? { executionId: row.execution_id as ExecutionId } : {}),
    ...(row.provider_identity ? { providerIdentity: row.provider_identity } : {}),
    state: row.state,
    ...(row.approval_id ? { approvalId: row.approval_id } : {}),
    ...(row.result_ref ? { resultRef: row.result_ref } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireManagedOperationMetadata(row: OperationRow): {
  readonly capabilityId: string;
  readonly schemaDigest: string;
  readonly policyDigest: string;
  readonly effectClass: ManagedOperation['effectClass'];
} {
  if (!row.capability_id || !row.schema_digest || !row.policy_digest || !row.effect_class) {
    throw new ExecutionSchemaError(`Managed operation ${row.id} is missing capability metadata.`);
  }
  return {
    capabilityId: row.capability_id,
    schemaDigest: row.schema_digest,
    policyDigest: row.policy_digest,
    effectClass: row.effect_class as ManagedOperation['effectClass'],
  };
}

function mapManagedOperation(row: OperationRow): ManagedOperation {
  return {
    ...mapOperationBase(row),
    ...requireManagedOperationMetadata(row),
    observationMode: 'managed',
  };
}

function mapObservedOperation(row: OperationRow): ToolOperation {
  return {
    ...mapOperationBase(row),
    ...(row.capability_id ? { capabilityId: row.capability_id } : {}),
    ...(row.schema_digest ? { schemaDigest: row.schema_digest } : {}),
    ...(row.policy_digest ? { policyDigest: row.policy_digest } : {}),
    ...(row.effect_class ? { effectClass: row.effect_class as ManagedOperation['effectClass'] } : {}),
    observationMode: 'observed',
    toolReplaySafe: false,
  };
}

export function mapOperationRow(row: OperationRow): ToolOperation {
  return row.observation_mode === 'managed'
    ? mapManagedOperation(row)
    : mapObservedOperation(row);
}

export function mapIntentRow(row: IntentRow): OperationIntentRecord {
  return {
    operationId: row.operation_id as OperationId,
    runId: row.run_id as RunId,
    attemptId: row.attempt_id as AttemptId,
    attemptEpoch: Number(row.attempt_epoch),
    operationKey: row.operation_key,
    intentDigest: row.intent_digest,
    inputDigest: row.canonical_input_digest,
    ...(row.input_ref ? { inputRef: row.input_ref } : {}),
    ...(row.target_ref ? { targetRef: row.target_ref } : {}),
    ...(row.resource_generation === null ? {} : { resourceGeneration: Number(row.resource_generation) }),
    capability: mapCapabilityFromIntent(row),
    approvalRequired: Number(row.approval_required) === 1,
    createdAt: row.created_at,
  };
}

export function mapBatchRow(row: BatchRow): OperationBatch {
  return {
    id: row.id,
    runId: row.run_id as RunId,
    attemptId: row.attempt_id as AttemptId,
    attemptEpoch: Number(row.attempt_epoch),
    batchKey: row.batch_key,
    batchDigest: row.batch_digest,
    state: row.state,
    ...(row.blocked_by_operation_id
      ? { blockedByOperationId: row.blocked_by_operation_id as OperationId }
      : {}),
    ...(row.barrier_reason ? { barrierReason: row.barrier_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapApprovalRow(row: ApprovalRow): BoundApprovalRecord {
  const metadata = parseJsonObject(row.metadata_json, `approval ${row.id} metadata_json`);
  if (!row.operation_id || !row.attempt_id || row.attempt_epoch === null) {
    throw new ExecutionSchemaError(`Approval ${row.id} is missing its Operation binding.`);
  }
  return {
    id: row.id,
    operationId: row.operation_id as OperationId,
    runId: row.run_id as RunId,
    attemptId: row.attempt_id as AttemptId,
    attemptEpoch: Number(row.attempt_epoch),
    inputDigest: row.input_digest ?? '',
    policyDigest: row.policy_digest ?? '',
    approvalDigest: row.approval_digest ?? '',
    status: row.status,
    expiresAt: row.expires_at ?? '',
    ...(row.resolved_by ? { resolvedBy: row.resolved_by as PrincipalId } : {}),
    ...(row.resolution ? { resolution: row.resolution } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    metadata,
  };
}

export function mapCaseRow(row: CaseRow): ReconciliationCase {
  return {
    id: row.id,
    runId: row.run_id as RunId,
    ...(row.operation_id ? { operationId: row.operation_id as OperationId } : {}),
    state: row.state,
    version: Number(row.version),
    evidence: parseJsonObject(row.evidence_json, `reconciliation ${row.id} evidence_json`),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by as PrincipalId } : {}),
    ...(row.resolution ? { resolution: row.resolution } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  };
}

export function readOperationNow(db: DatabaseSync, nowFn?: () => string): string {
  if (!nowFn) {
    const row = db.prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now",
    ).get() as { now: string };
    return row.now;
  }
  const value = nowFn();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new OperationValidationError('Operation store clock returned an invalid timestamp.');
  }
  return new Date(parsed).toISOString();
}

export function validateIsoTimestamp(value: string, label: string): number {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OperationValidationError(`${label} must be an ISO timestamp.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new OperationValidationError(`${label} must be an ISO timestamp.`);
  }
  return parsed;
}

export function loadRunRow(db: DatabaseSync, runId: string): RunRow | undefined {
  return db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(runId) as RunRow | undefined;
}

function loadAttemptRow(db: DatabaseSync, attemptId: string): AttemptRow | undefined {
  return db.prepare(`SELECT ${ATTEMPT_COLUMNS} FROM run_attempts WHERE id = ?`)
    .get(attemptId) as AttemptRow | undefined;
}

export function loadOperationRow(db: DatabaseSync, operationId: string): OperationRow | undefined {
  return db.prepare(`SELECT ${OPERATION_COLUMNS} FROM tool_operations WHERE id = ?`)
    .get(operationId) as OperationRow | undefined;
}

export function loadIntentRow(db: DatabaseSync, operationId: string): IntentRow | undefined {
  return db.prepare(`SELECT ${INTENT_COLUMNS} FROM operation_intents WHERE operation_id = ?`)
    .get(operationId) as IntentRow | undefined;
}

export function loadBatchRow(db: DatabaseSync, batchId: string): BatchRow | undefined {
  return db.prepare(`SELECT ${BATCH_COLUMNS} FROM operation_batches WHERE id = ?`)
    .get(batchId) as BatchRow | undefined;
}

export function loadBatchRowByKey(
  db: DatabaseSync,
  runId: string,
  batchKey: string,
): BatchRow | undefined {
  return db.prepare(`
    SELECT ${BATCH_COLUMNS} FROM operation_batches WHERE run_id = ? AND batch_key = ?
  `).get(runId, batchKey) as BatchRow | undefined;
}

export function loadApprovalRow(db: DatabaseSync, approvalId: string): ApprovalRow | undefined {
  return db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM approval_requests WHERE id = ?`)
    .get(approvalId) as ApprovalRow | undefined;
}

export function loadCaseRow(db: DatabaseSync, caseId: string): CaseRow | undefined {
  return db.prepare(`SELECT ${CASE_COLUMNS} FROM reconciliation_cases WHERE id = ?`)
    .get(caseId) as CaseRow | undefined;
}

export function loadDispatchRow(
  db: DatabaseSync,
  executionId: string,
): DispatchRow | undefined {
  return db.prepare(`SELECT ${DISPATCH_COLUMNS} FROM operation_dispatches WHERE execution_id = ?`)
    .get(executionId) as DispatchRow | undefined;
}

export function assertActiveRunFence(
  db: DatabaseSync,
  fence: RunFence,
): { run: RunRow; attempt: AttemptRow } {
  const run = loadRunRow(db, fence.runId);
  if (!run) throw new LeaseLostError('run_not_found');
  const attempt = loadAttemptRow(db, fence.attemptId);
  if (!attempt) throw new LeaseLostError('attempt_not_found');
  assertRunAttemptFenceState(run, attempt, fence, isRunAttemptLeaseActive(db, run, attempt));
  return { run, attempt };
}

export function assertOperationAttemptFence(
  db: DatabaseSync,
  binding: {
    readonly runId: string;
    readonly attemptId: string | null;
    readonly attemptEpoch: number;
  },
  fence?: RunFence,
): { run: RunRow; attempt: AttemptRow } {
  if (!binding.attemptId) throw new LeaseLostError('attempt_not_found');
  if (fence) {
    if (
      fence.runId !== binding.runId
      || fence.attemptId !== binding.attemptId
      || fence.epoch !== binding.attemptEpoch
    ) {
      throw new LeaseLostError('operation_attempt_mismatch');
    }
    return assertActiveRunFence(db, fence);
  }
  const run = loadRunRow(db, binding.runId);
  if (!run) throw new LeaseLostError('run_not_found');
  const attempt = loadAttemptRow(db, binding.attemptId);
  if (!attempt) throw new LeaseLostError('attempt_not_found');
  if (attempt.run_id !== run.id) throw new LeaseLostError('attempt_run_mismatch');
  if (
    Number(run.current_attempt_epoch) !== binding.attemptEpoch
    || Number(attempt.epoch) !== binding.attemptEpoch
  ) {
    throw new LeaseLostError('stale_epoch');
  }
  return assertActiveRunFence(db, {
    runId: run.id as RunId,
    attemptId: attempt.id as AttemptId,
    epoch: binding.attemptEpoch as AttemptEpoch,
    owner: attempt.worker_id,
    bootId: attempt.boot_id,
  });
}

export function assertRunDispatchable(run: RunRow, operationId?: OperationId): void {
  const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
  if (lifecycle === 'cancel_requested' || run.cancel_requested_at) {
    throw new ApprovalValidationError(
      'run_state_invalid',
      `Run ${run.id} has cancellation intent and cannot dispatch new operations.`,
      { ...(operationId ? { operationId } : {}) },
    );
  }
  if (isTerminalRunLifecycle(lifecycle) || lifecycle === 'needs_reconciliation') {
    throw new ApprovalValidationError(
      'run_state_invalid',
      `Run ${run.id} is ${lifecycle} and cannot dispatch new operations.`,
      { ...(operationId ? { operationId } : {}) },
    );
  }
}

export function assertObservationFenceBinding(
  db: DatabaseSync,
  fence: RunFence,
  operation: OperationRow,
): { run: RunRow; attempt: AttemptRow } {
  if (!fence || typeof fence !== 'object') {
    throw new LeaseLostError('fence_required');
  }
  const { run, attempt } = assertActiveRunFence(db, fence);
  if (
    fence.runId !== operation.run_id
    || fence.attemptId !== operation.attempt_id
    || fence.epoch !== Number(operation.attempt_epoch)
    || attempt.worker_id !== fence.owner
  ) {
    throw new LeaseLostError('observation_binding_mismatch');
  }
  return { run, attempt };
}

export function assertOutOfBandObservationEligible(
  db: DatabaseSync,
  operation: OperationRow,
): { run: RunRow; attempt: AttemptRow } {
  const run = loadRunRow(db, operation.run_id);
  if (!run) throw new LeaseLostError('run_not_found');
  if (run.lifecycle_state !== 'needs_reconciliation') {
    throw new OperationStateConflictError(
      'OUT_OF_BAND_OBSERVATION_REQUIRES_PARKED_RUN',
      `Run ${run.id} is ${run.lifecycle_state}; out-of-band observation requires a parked reconciliation run.`,
    );
  }
  const attempt = operation.attempt_id
    ? loadAttemptRow(db, operation.attempt_id)
    : undefined;
  if (
    !attempt
    || attempt.run_id !== run.id
    || Number(attempt.epoch) !== Number(operation.attempt_epoch)
    || Number(operation.attempt_epoch) !== Number(run.current_attempt_epoch)
  ) {
    throw new LeaseLostError('observation_binding_mismatch');
  }
  return { run, attempt };
}

function eventRange(db: DatabaseSync, runId: string): { lastSeq: number } {
  const row = db.prepare(`
    SELECT COALESCE(MIN(seq), 0) AS min_seq, COALESCE(MAX(seq), 0) AS max_seq,
      COUNT(*) AS count
    FROM run_events WHERE run_id = ?
  `).get(runId) as { min_seq: number | bigint; max_seq: number | bigint; count: number | bigint };
  const count = Number(row.count);
  const minSeq = Number(row.min_seq);
  const maxSeq = Number(row.max_seq);
  if (count > 0 && count !== maxSeq - minSeq + 1) {
    throw new ExecutionSchemaError(`Run ${runId} event sequence is not contiguous.`);
  }
  return { lastSeq: maxSeq };
}

function assertEventType(type: string): asserts type is RunEventType {
  if (!(RUN_EVENT_TYPES as readonly string[]).includes(type)) {
    throw new RunValidationError(`Unsupported Run event type: ${type}.`);
  }
}

export function appendRunEvent(
  db: DatabaseSync,
  input: {
    readonly runId: RunId;
    readonly type: RunEventType;
    readonly attemptEpoch?: AttemptEpoch;
    readonly operationId?: OperationId;
    readonly sandboxResourceId?: SandboxResourceId;
    readonly approvalId?: string;
    readonly causationId?: string;
    readonly payload?: RunEventPayload;
    readonly schemaVersion?: number;
    readonly now: string;
  },
): ExecutionRunEvent {
  assertEventType(input.type);
  const schemaVersion = requireSchemaVersion(input.schemaVersion);
  const { payloadJson, storedPayload } = serializeEventPayload(input.payload);
  if (Buffer.byteLength(payloadJson, 'utf8') > MAX_RUN_EVENT_PAYLOAD_LENGTH) {
    throw new RunValidationError('Run event payload exceeds the bounded size.');
  }
  const attemptEpoch = validateEventAttemptEpoch(input.attemptEpoch);
  const sandboxResourceId = input.sandboxResourceId
    ?? resolveEventSandboxResourceId(db, input.operationId);
  const seq = eventRange(db, input.runId).lastSeq + 1;
  const id = `event:${randomUUID()}`;
  db.prepare(`
    INSERT INTO run_events (
      id, run_id, seq, schema_version, type, attempt_epoch, operation_id,
      sandbox_resource_id, approval_id, payload_json, created_at, causation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.runId,
    seq,
    schemaVersion,
    input.type,
    attemptEpoch ?? null,
    input.operationId ?? null,
    sandboxResourceId ?? null,
    input.approvalId ?? null,
    payloadJson,
    input.now,
    input.causationId ?? null,
  );
  return {
    id,
    runId: input.runId,
    seq,
    schemaVersion,
    type: input.type,
    ...(attemptEpoch !== undefined ? { attemptEpoch } : {}),
    ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    ...(sandboxResourceId !== undefined ? { sandboxResourceId } : {}),
    ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
    payload: storedPayload,
    createdAt: input.now,
    ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
  };
}

function resolveEventSandboxResourceId(
  db: DatabaseSync,
  operationId: OperationId | undefined,
): SandboxResourceId | undefined {
  if (!operationId || !sqliteColumnExists(db, 'tool_operations', 'sandbox_resource_id')) {
    return undefined;
  }
  const row = db.prepare(`
    SELECT sandbox_resource_id FROM tool_operations WHERE id = ?
  `).get(operationId) as { sandbox_resource_id?: string | null } | undefined;
  return row?.sandbox_resource_id
    ? row.sandbox_resource_id as SandboxResourceId
    : undefined;
}

export function updateSubmissionProjection(
  db: DatabaseSync,
  runId: RunId,
  lifecycle: CanonicalRunLifecycle,
  now: string,
): void {
  if (!hasTable(db, 'thread_submissions')) return;
  db.prepare('UPDATE thread_submissions SET status = ?, updated_at = ? WHERE run_id = ?')
    .run(submissionStatusForLifecycle(lifecycle), now, runId);
}

export function mapRunIfPresent(db: DatabaseSync, runId: string): CanonicalRun | undefined {
  const row = loadRunRow(db, runId);
  return row ? mapRunRow(row) : undefined;
}

