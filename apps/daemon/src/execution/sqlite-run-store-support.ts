import type { DatabaseSync } from 'node:sqlite';
import { MAX_RUN_EVENT_PAYLOAD_LENGTH, RUN_EVENT_TYPES } from '@cc/superai-contracts';
import { runInReadTransaction } from '../acp/store/sqlite-transaction.js';
import type {
  AttemptId,
  AttemptState,
  CanonicalRun,
  CanonicalRunLifecycle,
  OperationId,
  PrincipalId,
  RunAttempt,
  RunEventType,
  RunId,
  RunKind,
  SandboxResourceId,
  SubmissionId,
} from '@cc/superai-contracts';
import {
  ACTIVE_LEASE_RUN_LIFECYCLES,
  canonicalJson,
  ExecutionSchemaError,
  isTerminalRunLifecycle,
  LeaseLostError,
  requireNonEmptyText,
  requireRequestId,
  requireSha256Digest,
  RunInvalidTransitionError,
  RunValidationError,
  validateLeaseTtlMs,
  type AdmitRunRecord,
  type ClaimRunRecord,
  type ExecutionRunEvent,
  type RunEventPayload,
  type RunFence,
} from './run-contracts.js';
import { OperationBarrierError } from './operation-contracts.js';

export const RUN_COLUMNS = `
  id, thread_id, status, started_at, updated_at, lifecycle_state, workspace_id, principal_id, kind,
  current_attempt_epoch, lease_owner, lease_expires_at, available_at, cancel_requested_at,
  terminal_reason, legacy_baseline
`;

export const ATTEMPT_COLUMNS = `
  id, run_id, epoch, worker_id, boot_id, runtime_type, state, lease_expires_at, heartbeat_at,
  config_digest, boundary_digest, created_at, updated_at
`;

export const EVENT_COLUMNS = `
  id, run_id, seq, schema_version, type, attempt_epoch, operation_id, sandbox_resource_id,
  approval_id, payload_json, created_at, causation_id
`;

export const ACTIVE_ATTEMPT_STATES_SQL = "('claiming', 'active', 'running')";
export const DEFAULT_EVENT_LIMIT = 200;
export const MAX_EVENT_LIMIT = 1000;

export const THREAD_SUBMISSIONS_COLUMNS = [
  'id', 'thread_id', 'request_id', 'operation_kind', 'runtime_type', 'run_id', 'principal_id', 'scope',
  'digest_version', 'message_id', 'task_id', 'digest', 'payload_json', 'status', 'result_json', 'error',
  'created_at', 'updated_at',
] as const;

function threadSubmissionsTableSql(tableName: string, ifNotExists = false): string {
  return `
  CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL,
    operation_kind TEXT NOT NULL, runtime_type TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
    principal_id TEXT NOT NULL DEFAULT 'principal:legacy', scope TEXT NOT NULL DEFAULT '',
    digest_version INTEGER NOT NULL DEFAULT 1 CHECK (digest_version IN (1, 2)),
    message_id TEXT, task_id TEXT, digest TEXT NOT NULL, payload_json TEXT NOT NULL,
    status TEXT NOT NULL, result_json TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  `;
}

const THREAD_SUBMISSIONS_INDEX_SQL = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_submissions_request_key
    ON thread_submissions(thread_id, operation_kind, principal_id, scope, request_id);
  CREATE INDEX IF NOT EXISTS idx_thread_submissions_pending
    ON thread_submissions(status, thread_id);
`;

const THREAD_SUBMISSIONS_SCHEMA_SQL = `
  ${threadSubmissionsTableSql('thread_submissions', true)}
  ${THREAD_SUBMISSIONS_INDEX_SQL}
`;

const RUN_KIND_VALUES = new Set<RunKind>([
  'legacy',
  'interactive',
  'external',
  'automation',
  'scheduler',
  'butler',
  'mesh',
  'child',
]);

const ALLOWED_RUN_TRANSITIONS: Readonly<Record<CanonicalRunLifecycle, readonly CanonicalRunLifecycle[]>> = {
  queued: [
    'running', 'waiting_approval', 'waiting_dependency', 'waiting_external',
    'cancel_requested', 'failed', 'canceled', 'interrupted', 'needs_reconciliation',
  ],
  running: [
    'waiting_approval', 'waiting_dependency', 'waiting_external', 'cancel_requested',
    'completed', 'failed', 'canceled', 'interrupted', 'needs_reconciliation',
  ],
  waiting_approval: [
    'running', 'waiting_dependency', 'waiting_external', 'cancel_requested',
    'completed', 'failed', 'canceled', 'interrupted', 'needs_reconciliation',
  ],
  waiting_dependency: [
    'running', 'waiting_approval', 'waiting_external', 'cancel_requested',
    'completed', 'failed', 'canceled', 'interrupted', 'needs_reconciliation',
  ],
  waiting_external: [
    'running', 'waiting_approval', 'waiting_dependency', 'cancel_requested',
    'completed', 'failed', 'canceled', 'interrupted', 'needs_reconciliation',
  ],
  cancel_requested: ['completed', 'canceled', 'failed', 'interrupted', 'needs_reconciliation'],
  completed: [],
  failed: [],
  canceled: [],
  interrupted: [],
  needs_reconciliation: ['running', 'completed', 'failed', 'canceled', 'interrupted'],
};

export interface RunRow {
  id: string;
  thread_id: string;
  status: string;
  started_at: string;
  updated_at: string;
  lifecycle_state: string;
  workspace_id: string | null;
  principal_id: string | null;
  kind: string;
  current_attempt_epoch: number | bigint;
  lease_owner: string | null;
  lease_expires_at: string | null;
  available_at: string | null;
  cancel_requested_at: string | null;
  terminal_reason: string | null;
  legacy_baseline: number | bigint;
}

export interface AttemptRow {
  id: string;
  run_id: string;
  epoch: number | bigint;
  worker_id: string;
  boot_id: string;
  runtime_type: string;
  state: string;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  config_digest: string;
  boundary_digest: string;
  created_at: string;
  updated_at: string;
}

export interface ActiveAttemptRow extends AttemptRow {
  lease_active: number | bigint;
}

export interface EventRow {
  id: string;
  run_id: string;
  seq: number | bigint;
  schema_version: number | bigint;
  type: string;
  attempt_epoch: number | bigint | null;
  operation_id: string | null;
  sandbox_resource_id: string | null;
  approval_id: string | null;
  payload_json: string;
  created_at: string;
  causation_id: string | null;
}

export interface SubmissionKeyRow {
  id: string;
  run_id: string;
  digest: string;
  digest_version: number | bigint;
  payload_json: string;
}

export interface EventRange {
  eventsStartSeq: number;
  lastEventSeq: number;
  count: number;
  contiguous: boolean;
}

export function assertTerminalOperationBarrier(db: DatabaseSync, runId: RunId): void {
  if (hasTable(db, 'operation_batches')) {
    const batch = db.prepare(`
      SELECT id, state, barrier_reason, blocked_by_operation_id
      FROM operation_batches
      WHERE run_id = ? AND state IN ('intents_committed', 'dispatching', 'blocked')
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `).get(runId) as
      | {
          id: string;
          state: string;
          barrier_reason: string | null;
          blocked_by_operation_id: string | null;
        }
      | undefined;
    if (batch) {
      if (batch.state === 'blocked') {
        throw new OperationBarrierError({
          kind: batch.barrier_reason === 'operation_unknown' ? 'operation_unknown' : 'batch_blocked',
          message: `Operation batch ${batch.id} is blocked (${batch.barrier_reason ?? 'unknown'}).`,
          batchId: batch.id,
          ...(batch.blocked_by_operation_id
            ? { operationId: batch.blocked_by_operation_id as OperationId }
            : {}),
        });
      }
      throw new OperationBarrierError({
        kind: 'active_batch',
        message: `Operation batch ${batch.id} is ${batch.state}.`,
        batchId: batch.id,
      });
    }
  }
  if (hasTable(db, 'tool_operations')) {
    const operation = db.prepare(`
      SELECT id, state
      FROM tool_operations
      WHERE run_id = ?
        AND state NOT IN ('rejected', 'completed', 'failed', 'canceled')
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `).get(runId) as { id: string; state: string } | undefined;
    if (operation) {
      const unknown = operation.state === 'unknown'
        || operation.state === 'needs_reconciliation';
      throw new OperationBarrierError({
        kind: unknown ? 'operation_unknown' : 'active_batch',
        message: `Operation ${operation.id} is still ${operation.state}.`,
        operationId: operation.id as OperationId,
      });
    }
  }
  if (hasTable(db, 'reconciliation_cases')) {
    const reconciliationCase = db.prepare(`
      SELECT id, state, operation_id
      FROM reconciliation_cases
      WHERE run_id = ? AND state IN ('open', 'in_progress')
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `).get(runId) as
      | { id: string; state: string; operation_id: string | null }
      | undefined;
    if (reconciliationCase) {
      throw new OperationBarrierError({
        kind: 'reconciliation_open',
        message: `Reconciliation case ${reconciliationCase.id} is ${reconciliationCase.state}.`,
        reconciliationCaseId: reconciliationCase.id,
        ...(reconciliationCase.operation_id
          ? { operationId: reconciliationCase.operation_id as OperationId }
          : {}),
      });
    }
  }
}

export function cancelActiveObservedOperations(
  db: DatabaseSync,
  runId: RunId,
): void {
  if (!hasTable(db, 'tool_operations')) return;
  db.prepare(`
    UPDATE tool_operations
    SET state = 'canceled',
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE run_id = ?
      AND observation_mode = 'observed'
      AND state IN ('waiting_approval', 'accepted', 'dispatching', 'running')
  `).run(runId);
}

export interface Clocks {
  now: string;
  leaseExpiresAt: string | null;
}

export interface InsertEventInput {
  runId: RunId;
  type: RunEventType;
  payload?: RunEventPayload;
  schemaVersion?: number;
  attemptEpoch?: number;
  operationId?: OperationId;
  sandboxResourceId?: SandboxResourceId;
  approvalId?: string;
  causationId?: string;
  now: string;
}

export function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

export function requireColumns(db: DatabaseSync, table: string, required: readonly string[]): void {
  const columns = columnNames(db, table);
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new ExecutionSchemaError(`Table ${table} is missing execution authority columns: ${missing.join(', ')}.`);
  }
}

function needsThreadSubmissionsUpgrade(db: DatabaseSync, columns: ReadonlySet<string>): boolean {
  const hasMetadata = ['principal_id', 'scope', 'digest_version'].every((column) => columns.has(column));
  const indexColumns = (db.prepare(`
    PRAGMA index_info('idx_thread_submissions_request_key')
  `).all() as Array<{ name: string | null }>).map((row) => row.name).join(',');
  const hasRequestKeyIndex = indexColumns
    === 'thread_id,operation_kind,principal_id,scope,request_id';
  return !hasMetadata || !hasRequestKeyIndex;
}

function rebuildThreadSubmissions(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = columnNames(db, 'thread_submissions');
    if (!needsThreadSubmissionsUpgrade(db, columns)) {
      db.exec('COMMIT');
      return;
    }
    const principalProjection = columns.has('principal_id')
      ? `COALESCE(
          principal_id,
          (SELECT runs.principal_id FROM runs WHERE runs.id = thread_submissions.run_id),
          'principal:legacy'
        )`
      : `COALESCE(
          (SELECT runs.principal_id FROM runs WHERE runs.id = thread_submissions.run_id),
          'principal:legacy'
        )`;
    const scopeProjection = columns.has('scope') ? `COALESCE(scope, '')` : `''`;
    const digestVersionProjection = columns.has('digest_version')
      ? `CASE WHEN digest_version IN (1, 2) THEN digest_version ELSE 1 END`
      : '1';
    const columnList = THREAD_SUBMISSIONS_COLUMNS.join(', ');
    db.exec('DROP TABLE IF EXISTS thread_submissions_next');
    db.exec(threadSubmissionsTableSql('thread_submissions_next'));
    db.exec(`
      INSERT INTO thread_submissions_next (${columnList})
      SELECT
        id, thread_id, request_id, operation_kind, runtime_type, run_id,
        ${principalProjection}, ${scopeProjection}, ${digestVersionProjection},
        message_id, task_id, digest, payload_json, status, result_json, error,
        created_at, updated_at
      FROM thread_submissions
      ORDER BY rowid ASC
    `);
    db.exec('DROP TABLE thread_submissions');
    db.exec('ALTER TABLE thread_submissions_next RENAME TO thread_submissions');
    db.exec(THREAD_SUBMISSIONS_INDEX_SQL);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function ensureThreadSubmissionsSchema(db: DatabaseSync): void {
  if (!hasTable(db, 'thread_submissions')) {
    db.exec(THREAD_SUBMISSIONS_SCHEMA_SQL);
    requireColumns(db, 'thread_submissions', THREAD_SUBMISSIONS_COLUMNS);
    return;
  }
  const columns = columnNames(db, 'thread_submissions');
  if (needsThreadSubmissionsUpgrade(db, columns)) rebuildThreadSubmissions(db);
  requireColumns(db, 'thread_submissions', THREAD_SUBMISSIONS_COLUMNS);
}

export function validateRunEventType(value: string): asserts value is RunEventType {
  if (!(RUN_EVENT_TYPES as readonly string[]).includes(value)) {
    throw new RunValidationError(`Unsupported Run event type: ${value}.`);
  }
}

export function validateAdmitRecord(input: AdmitRunRecord): void {
  if (input.runId !== undefined) requireNonEmptyText(input.runId, 'runId');
  requireNonEmptyText(input.submissionId, 'submissionId');
  requireNonEmptyText(input.threadId, 'threadId');
  requireRequestId(input.requestId);
  requireNonEmptyText(input.operationKind, 'operationKind');
  requireNonEmptyText(input.runtimeType, 'runtimeType');
  requireNonEmptyText(input.principalId, 'principalId');
  requireSha256Digest(input.digest, 'digest');
  if (input.legacyDigest !== undefined) requireSha256Digest(input.legacyDigest, 'legacyDigest');
  if (!RUN_KIND_VALUES.has(input.kind)) throw new RunValidationError(`Unsupported run kind: ${input.kind}.`);
  if (input.scope !== undefined) requireNonEmptyText(input.scope, 'scope');
  if (input.workspaceId !== undefined) requireNonEmptyText(input.workspaceId, 'workspaceId');
  if (typeof input.payloadJson !== 'string') throw new RunValidationError('payloadJson must be valid JSON.');
  try {
    JSON.parse(input.payloadJson);
  } catch {
    throw new RunValidationError('payloadJson must be valid JSON.');
  }
}

export function validateClaimRecord(input: ClaimRunRecord): void {
  requireNonEmptyText(input.runId, 'runId');
  requireNonEmptyText(input.attemptId, 'attemptId');
  requireNonEmptyText(input.owner, 'owner');
  requireNonEmptyText(input.bootId, 'bootId');
  requireNonEmptyText(input.runtimeType, 'runtimeType');
  requireNonEmptyText(input.configDigest, 'configDigest');
  requireNonEmptyText(input.boundaryDigest, 'boundaryDigest');
  validateLeaseTtlMs(input.leaseTtlMs);
}

export function mapRunRow(row: RunRow): CanonicalRun {
  return {
    id: row.id as RunId,
    threadId: row.thread_id,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    ...(row.principal_id ? { principalId: row.principal_id as PrincipalId } : {}),
    kind: row.kind as RunKind,
    lifecycleState: row.lifecycle_state as CanonicalRunLifecycle,
    currentAttemptEpoch: Number(row.current_attempt_epoch),
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}),
    ...(row.available_at ? { availableAt: row.available_at } : {}),
    ...(row.cancel_requested_at ? { cancelRequestedAt: row.cancel_requested_at } : {}),
    ...(row.terminal_reason ? { terminalReason: row.terminal_reason } : {}),
    legacyBaseline: Number(row.legacy_baseline) === 1,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

export function mapAttemptRow(row: AttemptRow): RunAttempt {
  return {
    id: row.id as AttemptId,
    runId: row.run_id as RunId,
    epoch: Number(row.epoch),
    workerId: row.worker_id,
    bootId: row.boot_id,
    runtimeType: row.runtime_type,
    state: row.state as AttemptState,
    ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}),
    ...(row.heartbeat_at ? { heartbeatAt: row.heartbeat_at } : {}),
    configDigest: row.config_digest,
    boundaryDigest: row.boundary_digest,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseEventPayload(payloadJson: string): RunEventPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    throw new ExecutionSchemaError('Stored Run event payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ExecutionSchemaError('Stored Run event payload must be a JSON object.');
  }
  return parsed as RunEventPayload;
}

export function mapEventRow(row: EventRow): ExecutionRunEvent {
  return {
    id: row.id,
    runId: row.run_id as RunId,
    seq: Number(row.seq),
    schemaVersion: Number(row.schema_version),
    type: row.type as RunEventType,
    ...(row.attempt_epoch !== null ? { attemptEpoch: Number(row.attempt_epoch) } : {}),
    ...(row.operation_id ? { operationId: row.operation_id as OperationId } : {}),
    ...(row.sandbox_resource_id ? { sandboxResourceId: row.sandbox_resource_id as SandboxResourceId } : {}),
    ...(row.approval_id ? { approvalId: row.approval_id } : {}),
    payload: parseEventPayload(row.payload_json),
    createdAt: row.created_at,
    ...(row.causation_id ? { causationId: row.causation_id } : {}),
  };
}

export function readDatabaseClock(db: DatabaseSync, leaseTtlMs?: number): Clocks {
  if (leaseTtlMs === undefined) {
    const row = db.prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now",
    ).get() as { now: string };
    return { now: row.now, leaseExpiresAt: null };
  }
  const modifier = `+${(leaseTtlMs / 1000).toFixed(3)} seconds`;
  const row = db.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now,
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) AS expires
  `).get(modifier) as { now: string; expires: string | null };
  if (!row.now || !row.expires) throw new ExecutionSchemaError('SQLite database clock returned an invalid timestamp.');
  return { now: row.now, leaseExpiresAt: row.expires };
}

export function isRunAttemptLeaseActive(
  db: DatabaseSync,
  run: RunRow,
  attempt: AttemptRow,
): boolean {
  if (!run.lease_expires_at || !attempt.lease_expires_at) return false;
  const row = db.prepare(`
    SELECT
      julianday(?) > julianday('now')
      AND julianday(?) > julianday('now') AS active
  `).get(run.lease_expires_at, attempt.lease_expires_at) as { active: number | bigint | null } | undefined;
  return Number(row?.active ?? 0) === 1;
}

export function assertRunAttemptFenceState(
  run: RunRow,
  attempt: AttemptRow,
  fence: RunFence,
  leaseActive: boolean,
  options: {
    readonly expectedState?: CanonicalRunLifecycle;
    readonly requireActiveLeaseLifecycle?: boolean;
  } = {},
): void {
  if (attempt.run_id !== run.id) throw new LeaseLostError('attempt_run_mismatch');
  if (
    Number(run.current_attempt_epoch) !== fence.epoch
    || Number(attempt.epoch) !== fence.epoch
  ) {
    throw new LeaseLostError('stale_epoch');
  }
  if (run.lease_owner !== fence.owner || attempt.worker_id !== fence.owner) {
    throw new LeaseLostError('owner_mismatch');
  }
  if (fence.bootId !== undefined && attempt.boot_id !== fence.bootId) {
    throw new LeaseLostError('boot_mismatch');
  }
  if (!['claiming', 'active', 'running'].includes(attempt.state)) {
    throw new LeaseLostError('attempt_not_active');
  }
  const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
  const lifecycleAllowed = options.requireActiveLeaseLifecycle === false
    ? !isTerminalRunLifecycle(lifecycle)
    : ACTIVE_LEASE_RUN_LIFECYCLES.includes(lifecycle);
  if (!lifecycleAllowed) throw new LeaseLostError('run_state_not_fenced');
  if (!leaseActive) throw new LeaseLostError('lease_expired');
  if (options.expectedState !== undefined && lifecycle !== options.expectedState) {
    throw new LeaseLostError('expected_state_mismatch');
  }
}

export { runInReadTransaction };

export function assertRunTransition(
  current: CanonicalRunLifecycle,
  next: CanonicalRunLifecycle,
): void {
  if (current === next || !(ALLOWED_RUN_TRANSITIONS[current] ?? []).includes(next)) {
    throw new RunInvalidTransitionError(current, next);
  }
}

export function lifecycleAfterClaim(current: CanonicalRunLifecycle): CanonicalRunLifecycle {
  return current === 'queued' || current === 'interrupted' ? 'running' : current;
}

export function submissionStatusForLifecycle(state: CanonicalRunLifecycle): string {
  if (state === 'queued') return 'pending';
  if (state === 'completed') return 'completed';
  if (state === 'failed') return 'failed';
  if (state === 'canceled' || state === 'interrupted') return 'interrupted';
  if (state === 'needs_reconciliation') return 'unknown';
  return 'running';
}

export function attemptOutcomeForLifecycle(
  next: CanonicalRunLifecycle,
  current: AttemptState,
): { state: AttemptState; releaseLease: boolean } {
  switch (next) {
    case 'completed':
      return { state: 'completed', releaseLease: true };
    case 'failed':
      return { state: 'failed', releaseLease: true };
    case 'canceled':
      return { state: 'canceled', releaseLease: true };
    case 'interrupted':
      return { state: 'lost', releaseLease: true };
    case 'needs_reconciliation':
      return { state: 'released', releaseLease: true };
    case 'running':
      return { state: 'running', releaseLease: false };
    default:
      return { state: current, releaseLease: false };
  }
}

export function serializeEventPayload(
  payload: RunEventPayload | undefined,
): { payloadJson: string; storedPayload: RunEventPayload } {
  const candidate = payload ?? {};
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    throw new RunValidationError('Run event payload must be a JSON object.');
  }
  const payloadJson = canonicalJson(candidate);
  if (
    payloadJson.length > MAX_RUN_EVENT_PAYLOAD_LENGTH
    || Buffer.byteLength(payloadJson, 'utf8') > MAX_RUN_EVENT_PAYLOAD_LENGTH
  ) {
    throw new RunValidationError(
      `Run event payload exceeds the ${MAX_RUN_EVENT_PAYLOAD_LENGTH} character limit.`,
    );
  }
  return { payloadJson, storedPayload: JSON.parse(payloadJson) as RunEventPayload };
}

export function submissionPayloadsEqual(storedPayloadJson: string, incomingPayloadJson: string): boolean {
  let storedPayload: unknown;
  try {
    storedPayload = JSON.parse(storedPayloadJson);
  } catch {
    throw new ExecutionSchemaError('Stored thread submission payload is not valid JSON.');
  }
  let incomingPayload: unknown;
  try {
    incomingPayload = JSON.parse(incomingPayloadJson);
  } catch {
    return false;
  }
  return canonicalJson(storedPayload) === canonicalJson(incomingPayload);
}

export function validateEventAttemptEpoch(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RunValidationError('Run event attemptEpoch must be a positive integer.');
  }
  return value;
}

export function nextEventSequence(range: EventRange, runId: RunId): number {
  if (!range.contiguous) {
    throw new ExecutionSchemaError(`Run ${runId} event sequence is not contiguous.`);
  }
  return range.lastEventSeq + 1;
}

export function eventOptionalFields(
  input: InsertEventInput,
  attemptEpoch: number | undefined,
): Partial<ExecutionRunEvent> {
  return {
    ...(attemptEpoch !== undefined ? { attemptEpoch } : {}),
    ...(input.operationId ? { operationId: input.operationId } : {}),
    ...(input.sandboxResourceId ? { sandboxResourceId: input.sandboxResourceId } : {}),
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    ...(input.causationId ? { causationId: input.causationId } : {}),
  };
}
