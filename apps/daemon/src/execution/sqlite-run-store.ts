import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { projectLegacyRunStatus } from '@cc/superai-contracts';
import type {
  AttemptId,
  AttemptState,
  CanonicalRun,
  CanonicalRunLifecycle,
  RunAttempt,
  RunId,
  SubmissionId,
} from '@cc/superai-contracts';
import { configureSqlitePragmas } from '../acp/store/schema.js';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import { settleTerminalRunUsageInTransaction } from './run-usage-settlement.js';
import { evaluateRunCompletionAcceptance } from './run-acceptance.js';
import {
  ACTIVE_LEASE_RUN_LIFECYCLES,
  ExecutionSchemaError,
  IdempotencyConflictError,
  isTerminalRunLifecycle,
  LeaseLostError,
  RELEASE_TO_QUEUE_RUN_LIFECYCLES,
  requireNonEmptyText,
  requireSchemaVersion,
  RunClaimConflictError,
  RunConflictError,
  RunInvalidTransitionError,
  RunNotFoundError,
  RunStateConflictError,
  RunValidationError,
  validateLeaseTtlMs,
  type AdmitRunRecord,
  type AppendRunEventRecord,
  type ClaimRunRecord,
  type ExecutionRunEvent,
  type ListRunsQuery,
  type ReadRunEventsQuery,
  type ReleaseAttemptRecord,
  type RenewLeaseRecord,
  type RequestCancellationRecord,
  type RunAdmissionResult,
  type RunCancellationResult,
  type RunClaimResult,
  type RunEventAppendResult,
  type RunEventRead,
  type RunFence,
  type RunLeaseResult,
  type RunReleaseResult,
  type RunSnapshot,
  type RunStore,
  type RunTransitionRecord,
  type RunTransitionResult,
} from './run-contracts.js';
import {
  ACTIVE_ATTEMPT_STATES_SQL,
  ATTEMPT_COLUMNS,
  assertTerminalOperationBarrier,
  assertRunAttemptFenceState,
  attemptOutcomeForLifecycle,
  assertRunTransition,
  DEFAULT_EVENT_LIMIT,
  ensureThreadSubmissionsSchema,
  EVENT_COLUMNS,
  eventOptionalFields,
  hasTable,
  isRunAttemptLeaseActive,
  lifecycleAfterClaim,
  mapAttemptRow,
  mapEventRow,
  mapRunRow,
  MAX_EVENT_LIMIT,
  nextEventSequence,
  readDatabaseClock,
  requireColumns,
  RUN_COLUMNS,
  runInReadTransaction,
  serializeEventPayload,
  submissionPayloadsEqual,
  submissionStatusForLifecycle,
  THREAD_SUBMISSIONS_COLUMNS,
  validateAdmitRecord,
  validateClaimRecord,
  validateEventAttemptEpoch,
  validateRunEventType,
  type ActiveAttemptRow,
  type AttemptRow,
  type EventRange,
  type EventRow,
  type InsertEventInput,
  type RunRow,
  type SubmissionKeyRow,
} from './sqlite-run-store-support.js';

export interface SqliteRunStoreOptions {
  readonly verifyArtifactBlob?: (sha256: string) => boolean;
}

export class SqliteRunStore implements RunStore {
  private readonly db: DatabaseSync;
  private readonly verifyArtifactBlob?: (sha256: string) => boolean;

  constructor(db: DatabaseSync, options: SqliteRunStoreOptions = {}) {
    this.db = db;
    this.verifyArtifactBlob = options.verifyArtifactBlob;
    configureSqlitePragmas(db);
    db.exec('PRAGMA foreign_keys = ON');
    this.ensureSchema();
  }

  async admitRun(input: AdmitRunRecord): Promise<RunAdmissionResult> {
    validateAdmitRecord(input);
    return runInImmediateTransaction(this.db, () => this.admitRunInTransaction(input));
  }

  async claimRun(input: ClaimRunRecord): Promise<RunClaimResult> {
    validateClaimRecord(input);
    return runInImmediateTransaction(this.db, () => this.claimRunInTransaction(input));
  }

  async renewLease(input: RenewLeaseRecord): Promise<RunLeaseResult> {
    validateLeaseTtlMs(input.leaseTtlMs);
    return runInImmediateTransaction(this.db, () => this.renewLeaseInTransaction(input));
  }

  async releaseAttempt(input: ReleaseAttemptRecord): Promise<RunReleaseResult> {
    return runInImmediateTransaction(this.db, () => this.releaseAttemptInTransaction(input));
  }

  async transitionRun(input: RunTransitionRecord): Promise<RunTransitionResult> {
    if (input.eventType !== undefined) validateRunEventType(input.eventType);
    requireSchemaVersion(input.schemaVersion);
    return runInImmediateTransaction(this.db, () => this.transitionRunInTransaction(input));
  }

  async appendEvent(input: AppendRunEventRecord): Promise<RunEventAppendResult> {
    validateRunEventType(input.type);
    requireSchemaVersion(input.schemaVersion);
    return runInImmediateTransaction(this.db, () => this.appendEventInTransaction(input));
  }

  async requestCancellation(input: RequestCancellationRecord): Promise<RunCancellationResult> {
    requireNonEmptyText(input.runId, 'runId');
    return runInImmediateTransaction(this.db, () => this.requestCancellationInTransaction(input));
  }

  async getRun(runId: RunId): Promise<CanonicalRun | undefined> {
    const row = this.loadRunRow(runId);
    return row ? mapRunRow(row) : undefined;
  }

  async getAttempt(attemptId: AttemptId): Promise<RunAttempt | undefined> {
    const row = this.loadAttemptRow(attemptId);
    return row ? mapAttemptRow(row) : undefined;
  }

  async getSnapshot(runId: RunId): Promise<RunSnapshot | undefined> {
    return runInReadTransaction(this.db, () => this.getSnapshotSync(runId));
  }

  getSnapshotSync(runId: RunId): RunSnapshot | undefined {
    return this.snapshotInTransaction(runId);
  }

  async readEvents(query: ReadRunEventsQuery): Promise<RunEventRead | undefined> {
    const afterSeq = query.afterSeq ?? 0;
    const limit = query.limit ?? DEFAULT_EVENT_LIMIT;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new RunValidationError('afterSeq must be a non-negative integer.');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENT_LIMIT) {
      throw new RunValidationError(`limit must be an integer between 1 and ${MAX_EVENT_LIMIT}.`);
    }
    return runInReadTransaction(this.db, () => this.readEventsInTransaction(query.runId, afterSeq, limit));
  }

  async listRuns(query: ListRunsQuery = {}): Promise<readonly CanonicalRun[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (query.kind) {
      clauses.push('kind = ?');
      params.push(query.kind);
    }
    if (query.lifecycleStates && query.lifecycleStates.length > 0) {
      clauses.push(`lifecycle_state IN (${query.lifecycleStates.map(() => '?').join(', ')})`);
      params.push(...query.lifecycleStates);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT ${RUN_COLUMNS} FROM runs ${where} ORDER BY rowid ASC
    `).all(...params) as unknown as RunRow[];
    return rows.map(mapRunRow);
  }

  private ensureSchema(): void {
    for (const table of ['threads', 'runs', 'run_attempts', 'run_events']) {
      if (!hasTable(this.db, table)) {
        throw new ExecutionSchemaError(
          `Execution authority requires table ${table}; run local core migrations before creating SqliteRunStore.`,
        );
      }
    }
    requireColumns(this.db, 'threads', ['id', 'workspace_id']);
    requireColumns(this.db, 'runs', [
      'id', 'thread_id', 'status', 'started_at', 'updated_at', 'lifecycle_state', 'workspace_id',
      'principal_id', 'kind', 'current_attempt_epoch', 'lease_owner', 'lease_expires_at',
      'available_at', 'cancel_requested_at', 'terminal_reason', 'legacy_baseline',
    ]);
    requireColumns(this.db, 'run_attempts', [
      'id', 'run_id', 'epoch', 'worker_id', 'boot_id', 'runtime_type', 'state',
      'lease_expires_at', 'heartbeat_at', 'config_digest', 'boundary_digest', 'created_at', 'updated_at',
    ]);
    requireColumns(this.db, 'run_events', [
      'id', 'run_id', 'seq', 'schema_version', 'type', 'attempt_epoch', 'operation_id',
      'sandbox_resource_id', 'approval_id', 'payload_json', 'created_at', 'causation_id',
    ]);
    ensureThreadSubmissionsSchema(this.db);
    requireColumns(this.db, 'thread_submissions', THREAD_SUBMISSIONS_COLUMNS);
  }

  private loadRunRow(runId: string): RunRow | undefined {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(runId) as RunRow | undefined;
  }

  private requireRunRow(runId: string): RunRow {
    const row = this.loadRunRow(runId);
    if (!row) throw new ExecutionSchemaError(`Run ${runId} is missing after an authoritative write.`);
    return row;
  }

  private loadAttemptRow(attemptId: string): AttemptRow | undefined {
    return this.db.prepare(`SELECT ${ATTEMPT_COLUMNS} FROM run_attempts WHERE id = ?`)
      .get(attemptId) as AttemptRow | undefined;
  }

  private requireAttemptRow(attemptId: string): AttemptRow {
    const row = this.loadAttemptRow(attemptId);
    if (!row) throw new ExecutionSchemaError(`Attempt ${attemptId} is missing after an authoritative write.`);
    return row;
  }

  private loadSubmissionKey(input: AdmitRunRecord): SubmissionKeyRow | undefined {
    return this.db.prepare(`
      SELECT id, run_id, digest, digest_version, payload_json FROM thread_submissions
      WHERE thread_id = ?
        AND operation_kind = ?
        AND principal_id = ?
        AND scope = ?
        AND request_id = ?
    `).get(
      input.threadId,
      input.operationKind,
      input.principalId,
      input.scope ?? '',
      input.requestId,
    ) as SubmissionKeyRow | undefined;
  }

  private loadActiveAttemptRows(runId: string): AttemptRow[] {
    return this.db.prepare(`
      SELECT ${ATTEMPT_COLUMNS} FROM run_attempts
      WHERE run_id = ? AND state IN ${ACTIVE_ATTEMPT_STATES_SQL}
    `).all(runId) as unknown as AttemptRow[];
  }

  private loadActiveAttemptsWithLease(runId: string): ActiveAttemptRow[] {
    return this.db.prepare(`
      SELECT ${ATTEMPT_COLUMNS},
        CASE
          WHEN lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday('now') THEN 1
          ELSE 0
        END AS lease_active
      FROM run_attempts
      WHERE run_id = ? AND state IN ${ACTIVE_ATTEMPT_STATES_SQL}
    `).all(runId) as unknown as ActiveAttemptRow[];
  }

  private readEventRange(runId: string): EventRange {
    const row = this.db.prepare(`
      SELECT
        COALESCE(MIN(seq), 0) AS min_seq,
        COALESCE(MAX(seq), 0) AS max_seq,
        COUNT(*) AS count
      FROM run_events WHERE run_id = ?
    `).get(runId) as { min_seq: number | bigint; max_seq: number | bigint; count: number | bigint };
    const count = Number(row.count);
    const minSeq = count > 0 ? Number(row.min_seq) : 1;
    const maxSeq = Number(row.max_seq);
    return {
      eventsStartSeq: count > 0 ? minSeq : 1,
      lastEventSeq: maxSeq,
      count,
      contiguous: count === 0 || count === maxSeq - minSeq + 1,
    };
  }

  private isTimestampActive(timestamp: string | null): boolean {
    if (!timestamp) return false;
    const row = this.db.prepare(
      "SELECT julianday(?) > julianday('now') AS active",
    ).get(timestamp) as { active: number | bigint | null } | undefined;
    return Number(row?.active ?? 0) === 1;
  }

  private assertFence(
    fence: RunFence,
    expectedState?: CanonicalRunLifecycle,
  ): { run: RunRow; attempt: AttemptRow } {
    const run = this.loadRunRow(fence.runId);
    if (!run) throw new LeaseLostError('run_not_found');
    const attempt = this.loadAttemptRow(fence.attemptId);
    if (!attempt) throw new LeaseLostError('attempt_not_found');
    assertRunAttemptFenceState(
      run,
      attempt,
      fence,
      isRunAttemptLeaseActive(this.db, run, attempt),
      { expectedState, requireActiveLeaseLifecycle: false },
    );
    return { run, attempt };
  }

  private deduplicatedAdmission(existing: SubmissionKeyRow, input: AdmitRunRecord): RunAdmissionResult {
    const digestMatches = Number(existing.digest_version) === 1
      ? input.legacyDigest !== undefined && existing.digest === input.legacyDigest
      : existing.digest === input.digest;
    if (!digestMatches || !submissionPayloadsEqual(existing.payload_json, input.payloadJson)) {
      throw new IdempotencyConflictError();
    }
    const run = mapRunRow(this.requireRunRow(existing.run_id));
    return {
      run,
      submissionId: existing.id as SubmissionId,
      digest: existing.digest,
      deduplicated: true,
    };
  }

  private assertAdmissionIdentifiersAvailable(input: AdmitRunRecord): void {
    if (input.runId) {
      const run = this.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(input.runId);
      if (run) throw new RunConflictError('RUN_ID_CONFLICT', `Run ${input.runId} already exists.`);
    }
    const submission = this.db.prepare(
      'SELECT 1 FROM thread_submissions WHERE id = ?',
    ).get(input.submissionId);
    if (submission) {
      throw new RunConflictError(
        'SUBMISSION_ID_CONFLICT',
        `Submission ${input.submissionId} already exists.`,
      );
    }
  }

  private translateAdmissionConstraint(
    error: unknown,
    target: 'run' | 'submission',
    input: AdmitRunRecord,
    runId: RunId,
  ): never {
    if (!(error instanceof Error) || !/UNIQUE constraint failed/i.test(error.message)) throw error;
    if (target === 'run' || /thread_submissions\.run_id/i.test(error.message)) {
      throw new RunConflictError('RUN_ID_CONFLICT', `Run ${runId} already exists.`);
    }
    if (/thread_submissions\.id/i.test(error.message)) {
      throw new RunConflictError(
        'SUBMISSION_ID_CONFLICT',
        `Submission ${input.submissionId} already exists.`,
      );
    }
    throw new IdempotencyConflictError();
  }

  private insertAdmissionRun(
    input: AdmitRunRecord,
    runId: RunId,
    workspaceId: string,
    now: string,
  ): void {
    try {
      this.db.prepare(`
        INSERT INTO runs (
          id, thread_id, status, started_at, updated_at, lifecycle_state, workspace_id,
          principal_id, kind, current_attempt_epoch, lease_owner, lease_expires_at,
          available_at, cancel_requested_at, terminal_reason, legacy_baseline
        ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, NULL, NULL, NULL, NULL, NULL, 0)
      `).run(
        runId,
        input.threadId,
        projectLegacyRunStatus('queued'),
        now,
        now,
        workspaceId,
        input.principalId,
        input.kind,
      );
    } catch (error) {
      this.translateAdmissionConstraint(error, 'run', input, runId);
    }
  }

  private insertAdmissionSubmission(input: AdmitRunRecord, runId: RunId, now: string): void {
    try {
      this.db.prepare(`
        INSERT INTO thread_submissions (
          id, thread_id, request_id, operation_kind, runtime_type, run_id, principal_id, scope,
          digest_version, message_id, task_id, digest, payload_json, status, result_json, error,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)
      `).run(
        input.submissionId,
        input.threadId,
        input.requestId,
        input.operationKind,
        input.runtimeType,
        runId,
        input.principalId,
        input.scope ?? '',
        input.messageId ?? null,
        input.taskId ?? null,
        input.digest,
        input.payloadJson,
        now,
        now,
      );
    } catch (error) {
      this.translateAdmissionConstraint(error, 'submission', input, runId);
    }
  }

  private admitRunInTransaction(input: AdmitRunRecord): RunAdmissionResult {
    const thread = this.db.prepare('SELECT workspace_id FROM threads WHERE id = ?')
      .get(input.threadId) as { workspace_id: string } | undefined;
    if (!thread) {
      throw new RunValidationError(`Thread ${input.threadId} does not exist.`, 'THREAD_NOT_FOUND');
    }
    if (input.workspaceId !== undefined && input.workspaceId !== thread.workspace_id) {
      throw new RunValidationError('workspaceId must match the thread workspace.');
    }
    const existing = this.loadSubmissionKey(input);
    if (existing) return this.deduplicatedAdmission(existing, input);
    this.assertAdmissionIdentifiersAvailable(input);

    const now = readDatabaseClock(this.db).now;
    const runId = input.runId ?? (
      `run:agentdock::${randomUUID()}:${Date.parse(now)}` as RunId
    );
    this.insertAdmissionRun(input, runId, thread.workspace_id, now);
    this.insertAdmissionSubmission(input, runId, now);
    const event = this.insertEvent({
      runId,
      type: 'run.admitted',
      payload: {
        threadId: input.threadId,
        principalId: input.principalId,
        kind: input.kind,
        submissionId: input.submissionId,
        operationKind: input.operationKind,
        runtimeType: input.runtimeType,
      },
      now,
    });
    return {
      run: mapRunRow(this.requireRunRow(runId)),
      submissionId: input.submissionId,
      digest: input.digest,
      deduplicated: false,
      event,
    };
  }

  private resolveClaimableRun(input: ClaimRunRecord): {
    run: RunRow;
    nextLifecycle: CanonicalRunLifecycle;
    expiredAttempt: ActiveAttemptRow | undefined;
  } {
    const run = this.loadRunRow(input.runId);
    if (!run) throw new RunNotFoundError(`Run ${input.runId} does not exist.`);
    const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
    if (isTerminalRunLifecycle(lifecycle)) {
      throw new RunClaimConflictError(`Run ${input.runId} is terminal (${lifecycle}).`);
    }
    const nextLifecycle = lifecycleAfterClaim(lifecycle);
    if (!ACTIVE_LEASE_RUN_LIFECYCLES.includes(nextLifecycle)) {
      throw new RunClaimConflictError(
        `Run ${input.runId} is ${lifecycle} and cannot be claimed until reconciliation resolves.`,
      );
    }
    if (input.expectedState !== undefined && input.expectedState !== lifecycle) {
      throw new RunClaimConflictError(`Run ${input.runId} is ${lifecycle}, expected ${input.expectedState}.`);
    }
    const activeAttempts = this.loadActiveAttemptsWithLease(input.runId);
    if (activeAttempts.length > 1) {
      throw new ExecutionSchemaError(`Run ${input.runId} has multiple active Attempts.`);
    }
    const expiredAttempt = activeAttempts[0];
    if (expiredAttempt && Number(expiredAttempt.lease_active) === 1) {
      throw new RunClaimConflictError(`Run ${input.runId} already has an active lease.`);
    }
    if (!expiredAttempt && run.lease_owner && this.isTimestampActive(run.lease_expires_at)) {
      throw new RunClaimConflictError(`Run ${input.runId} has an active lease without a claimable Attempt.`);
    }
    return { run, nextLifecycle, expiredAttempt };
  }

  private claimRunInTransaction(input: ClaimRunRecord): RunClaimResult {
    const { run, nextLifecycle, expiredAttempt } = this.resolveClaimableRun(input);
    const clock = readDatabaseClock(this.db, input.leaseTtlMs);
    if (!clock.leaseExpiresAt) throw new ExecutionSchemaError('SQLite database clock did not produce a lease expiry.');
    const maxEpoch = this.db.prepare(
      'SELECT COALESCE(MAX(epoch), 0) AS max_epoch FROM run_attempts WHERE run_id = ?',
    ).get(input.runId) as { max_epoch: number | bigint };
    const nextEpoch = Math.max(Number(run.current_attempt_epoch), Number(maxEpoch.max_epoch)) + 1;
    const events: ExecutionRunEvent[] = [];

    if (expiredAttempt) {
      this.db.prepare('UPDATE run_attempts SET state = ?, updated_at = ? WHERE id = ?')
        .run('lost', clock.now, expiredAttempt.id);
      events.push(this.insertEvent({
        runId: input.runId,
        type: 'attempt.state_changed',
        attemptEpoch: Number(expiredAttempt.epoch),
        payload: {
          attemptId: expiredAttempt.id,
          epoch: Number(expiredAttempt.epoch),
          fromState: expiredAttempt.state,
          toState: 'lost',
          reason: 'lease_expired',
          supersededByEpoch: nextEpoch,
        },
        now: clock.now,
      }));
    }
    this.db.prepare(`
      INSERT INTO run_attempts (
        id, run_id, epoch, worker_id, boot_id, runtime_type, state, lease_expires_at,
        heartbeat_at, config_digest, boundary_digest, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
    `).run(
      input.attemptId,
      input.runId,
      nextEpoch,
      input.owner,
      input.bootId,
      input.runtimeType,
      clock.leaseExpiresAt,
      clock.now,
      input.configDigest,
      input.boundaryDigest,
      clock.now,
      clock.now,
    );
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = ?, status = ?, current_attempt_epoch = ?, lease_owner = ?,
          lease_expires_at = ?, available_at = NULL, terminal_reason = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      nextLifecycle,
      projectLegacyRunStatus(nextLifecycle),
      nextEpoch,
      input.owner,
      clock.leaseExpiresAt,
      clock.now,
      input.runId,
    );
    events.push(this.insertEvent({
      runId: input.runId,
      type: 'run.claimed',
      attemptEpoch: nextEpoch,
      payload: {
        attemptId: input.attemptId,
        epoch: nextEpoch,
        owner: input.owner,
        bootId: input.bootId,
        runtimeType: input.runtimeType,
        lifecycleState: nextLifecycle,
        ...(expiredAttempt ? {
          previousAttemptId: expiredAttempt.id,
          previousEpoch: Number(expiredAttempt.epoch),
        } : {}),
      },
      now: clock.now,
    }));
    this.updateSubmissionProjection(input.runId, nextLifecycle, clock.now);
    return {
      run: mapRunRow(this.requireRunRow(input.runId)),
      attempt: mapAttemptRow(this.requireAttemptRow(input.attemptId)),
      events,
      leaseExpiresAt: clock.leaseExpiresAt,
    };
  }

  private renewLeaseInTransaction(input: RenewLeaseRecord): RunLeaseResult {
    const { run } = this.assertFence(input.fence);
    const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
    if (!ACTIVE_LEASE_RUN_LIFECYCLES.includes(lifecycle)) {
      throw new LeaseLostError('run_state_not_fenced');
    }
    const clock = readDatabaseClock(this.db, input.leaseTtlMs);
    if (!clock.leaseExpiresAt) throw new ExecutionSchemaError('SQLite database clock did not produce a lease expiry.');
    this.db.prepare(`
      UPDATE run_attempts SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?
    `).run(clock.leaseExpiresAt, clock.now, clock.now, input.fence.attemptId);
    this.db.prepare(`
      UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE id = ?
    `).run(clock.leaseExpiresAt, clock.now, input.fence.runId);
    return {
      run: mapRunRow(this.requireRunRow(input.fence.runId)),
      attempt: mapAttemptRow(this.requireAttemptRow(input.fence.attemptId)),
      leaseExpiresAt: clock.leaseExpiresAt,
      heartbeatAt: clock.now,
    };
  }

  private releaseAttemptInTransaction(input: ReleaseAttemptRecord): RunReleaseResult {
    const { run, attempt } = this.assertFence(input.fence, input.expectedState);
    const current = run.lifecycle_state as CanonicalRunLifecycle;
    const next = input.nextState ?? current;
    if (isTerminalRunLifecycle(next)) throw new RunInvalidTransitionError(current, next);
    if (next !== current) {
      if (next === 'queued') {
        if (!RELEASE_TO_QUEUE_RUN_LIFECYCLES.includes(current)) {
          throw new RunInvalidTransitionError(current, next);
        }
      } else {
        assertRunTransition(current, next);
      }
    }
    const now = readDatabaseClock(this.db).now;
    this.db.prepare(`
      UPDATE run_attempts SET state = 'released', lease_expires_at = NULL, updated_at = ? WHERE id = ?
    `).run(now, input.fence.attemptId);
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = ?, status = ?, lease_owner = NULL, lease_expires_at = NULL,
          available_at = CASE WHEN ? = 'queued' THEN ? ELSE available_at END,
          updated_at = ?
      WHERE id = ?
    `).run(next, projectLegacyRunStatus(next), next, now, now, input.fence.runId);
    const events: ExecutionRunEvent[] = [];
    events.push(this.insertEvent({
      runId: input.fence.runId,
      type: 'attempt.state_changed',
      attemptEpoch: Number(attempt.epoch),
      causationId: input.causationId,
      payload: {
        ...(input.payload ?? {}),
        attemptId: input.fence.attemptId,
        epoch: Number(attempt.epoch),
        owner: attempt.worker_id,
        fromState: attempt.state,
        toState: 'released',
        ...(input.reason ? { reason: input.reason } : {}),
      },
      now,
    }));
    if (next !== current) {
      events.push(this.insertEvent({
        runId: input.fence.runId,
        type: 'run.state_changed',
        attemptEpoch: Number(attempt.epoch),
        causationId: input.causationId,
        payload: {
          ...(input.payload ?? {}),
          fromState: current,
          toState: next,
          releasedByAttemptId: input.fence.attemptId,
          ...(input.reason ? { reason: input.reason } : {}),
        },
        now,
      }));
      this.updateSubmissionProjection(input.fence.runId, next, now);
    }
    return {
      run: mapRunRow(this.requireRunRow(input.fence.runId)),
      attempt: mapAttemptRow(this.requireAttemptRow(input.fence.attemptId)),
      events,
    };
  }

  private evaluateCompletionAcceptance(
    input: RunTransitionRecord,
    workspaceId: string | null,
  ): ReturnType<typeof evaluateRunCompletionAcceptance> {
    return evaluateRunCompletionAcceptance({
      db: this.db,
      runId: input.fence.runId,
      workspaceId,
      completionPayload: input.payload,
      ...(this.verifyArtifactBlob ? { verifyArtifactBlob: this.verifyArtifactBlob } : {}),
    });
  }

  private transitionRunInTransaction(input: RunTransitionRecord): RunTransitionResult {
    const { run, attempt } = this.assertFence(input.fence, input.expectedState);
    const current = run.lifecycle_state as CanonicalRunLifecycle;
    const next = input.nextState;
    assertRunTransition(current, next);
    if (next === 'completed' || next === 'failed' || next === 'canceled') {
      this.assertOperationBarrier(input.fence.runId);
    }
    const acceptanceEvidence = next === 'completed'
      ? this.evaluateCompletionAcceptance(input, run.workspace_id)
      : undefined;
    const now = readDatabaseClock(this.db).now;
    const terminal = isTerminalRunLifecycle(next);
    const parked = next === 'needs_reconciliation';
    const completedAfterCancel = current === 'cancel_requested' && next === 'completed';
    const terminalReason = resolveTransitionTerminalReason(
      input.terminalReason,
      completedAfterCancel,
      terminal,
      parked,
      run.terminal_reason,
    );
    const outcome = attemptOutcomeForLifecycle(next, attempt.state as AttemptState);
    const releaseLease = outcome.releaseLease ? 1 : 0;

    this.db.prepare(`
      UPDATE run_attempts
      SET state = ?,
          lease_expires_at = CASE WHEN ? = 1 THEN NULL ELSE lease_expires_at END,
          updated_at = ?
      WHERE id = ?
    `).run(outcome.state, releaseLease, now, input.fence.attemptId);
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = ?,
          status = ?,
          terminal_reason = ?,
          cancel_requested_at = CASE
            WHEN ? IN ('cancel_requested', 'canceled') THEN COALESCE(cancel_requested_at, ?)
            ELSE cancel_requested_at
          END,
          lease_owner = CASE WHEN ? = 1 THEN NULL ELSE lease_owner END,
          lease_expires_at = CASE WHEN ? = 1 THEN NULL ELSE lease_expires_at END,
          updated_at = ?
      WHERE id = ?
    `).run(
      next,
      projectLegacyRunStatus(next),
      terminalReason,
      next,
      now,
      releaseLease,
      releaseLease,
      now,
      input.fence.runId,
    );
    const eventType = input.eventType
      ?? (next === 'cancel_requested' ? 'run.cancel_requested' : 'run.state_changed');
    const event = this.insertEvent({
      runId: input.fence.runId,
      type: eventType,
      schemaVersion: input.schemaVersion,
      attemptEpoch: Number(input.fence.epoch),
      operationId: input.operationId,
      sandboxResourceId: input.sandboxResourceId,
      approvalId: input.approvalId,
      causationId: input.causationId,
      payload: {
        ...(input.payload ?? {}),
        fromState: current,
        toState: next,
        ...(terminalReason ? { terminalReason } : {}),
        ...(completedAfterCancel ? { completedAfterCancelRequest: true } : {}),
        ...(acceptanceEvidence ? { acceptanceEvidence } : {}),
      },
      now,
    });
    this.updateSubmissionProjection(input.fence.runId, next, now);
    if (terminal) {
      settleTerminalRunUsageInTransaction(this.db, {
        runId: input.fence.runId,
        now,
      });
    }
    return {
      run: mapRunRow(this.requireRunRow(input.fence.runId)),
      attempt: mapAttemptRow(this.requireAttemptRow(input.fence.attemptId)),
      event,
    };
  }

  private appendEventInTransaction(input: AppendRunEventRecord): RunEventAppendResult {
    const { run, attempt } = this.assertFence(input.fence, input.expectedState);
    const now = readDatabaseClock(this.db).now;
    const event = this.insertEvent({
      runId: input.fence.runId,
      type: input.type,
      schemaVersion: input.schemaVersion,
      attemptEpoch: Number(input.fence.epoch),
      operationId: input.operationId,
      sandboxResourceId: input.sandboxResourceId,
      approvalId: input.approvalId,
      causationId: input.causationId,
      payload: input.payload,
      now,
    });
    return { run: mapRunRow(run), attempt: mapAttemptRow(attempt), event };
  }

  private requestCancellationInTransaction(input: RequestCancellationRecord): RunCancellationResult {
    const run = this.loadRunRow(input.runId);
    if (!run) throw new RunNotFoundError(`Run ${input.runId} does not exist.`);
    const current = run.lifecycle_state as CanonicalRunLifecycle;
    if (isTerminalRunLifecycle(current)) {
      return { run: mapRunRow(run), applied: false, reason: 'terminal' };
    }
    if (input.expectedState !== undefined && input.expectedState !== current) {
      throw new RunStateConflictError(`Run ${input.runId} is ${current}, expected ${input.expectedState}.`);
    }
    if (current === 'cancel_requested') {
      return { run: mapRunRow(run), applied: false, reason: 'already_requested' };
    }
    const now = readDatabaseClock(this.db).now;
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = 'cancel_requested',
          status = ?,
          cancel_requested_at = COALESCE(cancel_requested_at, ?),
          updated_at = ?
      WHERE id = ?
    `).run(projectLegacyRunStatus('cancel_requested'), now, now, input.runId);
    const epoch = Number(run.current_attempt_epoch);
    const event = this.insertEvent({
      runId: input.runId,
      type: 'run.cancel_requested',
      ...(epoch > 0 ? { attemptEpoch: epoch } : {}),
      causationId: input.causationId,
      payload: {
        previousState: current,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
      },
      now,
    });
    this.updateSubmissionProjection(input.runId, 'cancel_requested', now);
    return {
      run: mapRunRow(this.requireRunRow(input.runId)),
      applied: true,
      event,
    };
  }

  private insertEvent(input: InsertEventInput): ExecutionRunEvent {
    const schemaVersion = requireSchemaVersion(input.schemaVersion);
    const { payloadJson, storedPayload } = serializeEventPayload(input.payload);
    const attemptEpoch = validateEventAttemptEpoch(input.attemptEpoch);
    const seq = nextEventSequence(this.readEventRange(input.runId), input.runId);
    const id = `event:${randomUUID()}`;
    this.db.prepare(`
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
      input.sandboxResourceId ?? null,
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
      payload: storedPayload,
      createdAt: input.now,
      ...eventOptionalFields(input, attemptEpoch),
    };
  }

  private updateSubmissionProjection(
    runId: RunId,
    lifecycle: CanonicalRunLifecycle,
    now: string,
  ): void {
    this.db.prepare(`
      UPDATE thread_submissions SET status = ?, updated_at = ? WHERE run_id = ?
    `).run(submissionStatusForLifecycle(lifecycle), now, runId);
  }

  private snapshotInTransaction(runId: RunId): RunSnapshot | undefined {
    const run = this.loadRunRow(runId);
    if (!run) return undefined;
    const activeAttempts = this.loadActiveAttemptRows(runId);
    if (activeAttempts.length > 1) {
      throw new ExecutionSchemaError(`Run ${runId} has multiple active Attempts.`);
    }
    const range = this.readEventRange(runId);
    return {
      run: mapRunRow(run),
      ...(activeAttempts[0] ? { activeAttempt: mapAttemptRow(activeAttempts[0]) } : {}),
      lastEventSeq: range.lastEventSeq,
      eventsStartSeq: range.eventsStartSeq,
      contiguous: range.contiguous,
    };
  }

  private assertOperationBarrier(runId: RunId): void {
    assertTerminalOperationBarrier(this.db, runId);
  }

  private readEventsInTransaction(
    runId: RunId,
    afterSeq: number,
    limit: number,
  ): RunEventRead | undefined {
    const snapshot = this.snapshotInTransaction(runId);
    if (!snapshot) return undefined;
    const range = this.readEventRange(runId);
    const resyncRequired = !range.contiguous
      || afterSeq < range.eventsStartSeq - 1
      || afterSeq > range.lastEventSeq;
    if (resyncRequired) {
      return {
        runId,
        events: [],
        afterSeq,
        lastEventSeq: range.lastEventSeq,
        eventsStartSeq: range.eventsStartSeq,
        hasMore: false,
        resyncRequired: true,
        snapshot,
      };
    }
    const rows = this.db.prepare(`
      SELECT ${EVENT_COLUMNS}
      FROM run_events
      WHERE run_id = ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(runId, afterSeq, limit + 1) as unknown as EventRow[];
    const hasMore = rows.length > limit;
    const events = (hasMore ? rows.slice(0, limit) : rows).map(mapEventRow);
    return {
      runId,
      events,
      afterSeq,
      lastEventSeq: range.lastEventSeq,
      eventsStartSeq: range.eventsStartSeq,
      hasMore,
      resyncRequired: false,
    };
  }
}

function resolveTransitionTerminalReason(
  requestedReason: string | undefined,
  completedAfterCancel: boolean,
  terminal: boolean,
  parked: boolean,
  existingReason: string | null,
): string | null {
  if (requestedReason !== undefined) return requestedReason;
  if (completedAfterCancel) return 'completed_after_cancel_request';
  return terminal || parked ? existingReason ?? null : null;
}
