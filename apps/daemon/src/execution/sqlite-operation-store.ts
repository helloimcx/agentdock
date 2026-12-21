import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AttemptId,
  OperationId,
  PrincipalId,
  ReconciliationCase,
  RunId,
  ToolOperation,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  ExecutionSchemaError,
  LeaseLostError,
  type RunFence,
} from './run-contracts.js';
import {
  ApprovalValidationError,
  OperationIdempotencyConflictError,
  OperationNotFoundError,
  OperationStateConflictError,
  OperationValidationError,
  isTerminalOperationState,
  toOperationObservationResult,
  type ApplyReconciliationRecord,
  type BeginOperationDispatchRecord,
  type BoundApprovalRecord,
  type CommitBatchRecord,
  type CreateApprovalStoreRecord,
  type OperationBatch,
  type OperationBatchCommitResult,
  type OperationBatchView,
  type OperationIntentRecord,
  type OperationObservationResult,
  type OperationStore,
  type OperationTurnBarrier,
  type OperationUnknownResult,
  type OpenRunReconciliationCaseInput,
  type PrepareBatchDispatchRecord,
  type PreparedBatchDispatch,
  type ReconciliationApplyResult,
  type RecoverOperationsRecord,
  type RecoverOperationsResult,
  type RecordOutOfBandObservationRecord,
  type RecordOperationObservationRecord,
  type RecordOperationUnknownRecord,
  type ResolveApprovalResult,
  type ResolveApprovalStoreRecord,
  type StartedOperationDispatch,
} from './operation-contracts.js';
import {
  BATCH_COLUMNS,
  CASE_COLUMNS,
  OPERATION_COLUMNS,
  appendRunEvent,
  assertActiveRunFence,
  assertCapabilityMatchesIntent,
  assertOperationAttemptFence,
  assertRunDispatchable,
  buildApprovalInsert,
  computeTurnBarrier,
  insertApprovalRow,
  loadApprovalRow,
  loadBatchRow,
  loadBatchRowByKey,
  loadCaseRow,
  loadIntentRow,
  loadOperationRow,
  loadRunRow,
  mapApprovalRow,
  mapBatchRow,
  mapCaseRow,
  mapIntentRow,
  mapOperationRow,
  validateApprovalBinding,
  validateIsoTimestamp,
  type ApprovalRow,
  type BatchRow,
  type CaseRow,
  type OperationRow,
} from './operation-store-support.js';
import {
  evidenceToString,
  normalizeErrors,
  requireBoundedText,
  requireNonEmpty,
  type SqliteOperationStoreOptions,
} from './sqlite-operation-store-core.js';
import { SqliteOperationStoreObservedBase } from './sqlite-operation-store-observed.js';

export type { SqliteOperationStoreOptions } from './sqlite-operation-store-core.js';

export interface CancelUndispatchedOperationRecord {
  readonly fence: import('./run-contracts.js').RunFence;
  readonly operationId: OperationId;
  readonly reason: string;
  readonly resolvedBy: PrincipalId;
}

export interface CancelUndispatchedOperationResult {
  readonly operation: ToolOperation;
  readonly previousState: ToolOperation['state'];
  readonly batch?: OperationBatch;
}

export interface UpdateApprovalPresentationRecord {
  readonly approvalId: string;
  readonly fence: import('./run-contracts.js').RunFence;
  readonly title?: string;
  readonly description?: string;
  readonly requestedAction?: string;
  readonly command?: string;
  readonly options?: ReadonlyArray<{
    readonly optionId: string;
    readonly label: string;
    readonly action: string;
  }>;
  readonly taskId?: string;
}

export class SqliteOperationStore extends SqliteOperationStoreObservedBase implements OperationStore {
  constructor(db: DatabaseSync, options: SqliteOperationStoreOptions = {}) {
    super(db, options);
  }

  async commitBatch(input: CommitBatchRecord): Promise<OperationBatchCommitResult> {
    this.validateCommitBatchRecord(input);
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.commitBatchInTransaction(input))
    ));
  }

  async getBatch(batchId: string): Promise<OperationBatchView | undefined> {
    const row = loadBatchRow(this.db, batchId);
    return row ? this.loadBatchView(row) : undefined;
  }

  async getBatchByKey(runId: RunId, batchKey: string): Promise<OperationBatchView | undefined> {
    const row = loadBatchRowByKey(this.db, runId, batchKey);
    return row ? this.loadBatchView(row) : undefined;
  }

  async listBatches(runId: RunId): Promise<readonly OperationBatch[]> {
    const rows = this.db.prepare(`
      SELECT ${BATCH_COLUMNS} FROM operation_batches WHERE run_id = ? ORDER BY created_at ASC
    `).all(runId) as unknown as BatchRow[];
    return rows.map(mapBatchRow);
  }

  async listOperations(runId: RunId): Promise<readonly ToolOperation[]> {
    return this.listOperationsSync(runId);
  }

  listOperationsSync(runId: RunId): readonly ToolOperation[] {
    const rows = this.db.prepare(`
      SELECT ${OPERATION_COLUMNS} FROM tool_operations
      WHERE run_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(runId) as unknown as OperationRow[];
    return rows.map(mapOperationRow);
  }

  hasApprovalBinding(approvalId: string): boolean {
    const row = this.db.prepare(`
      SELECT operation_id FROM approval_requests WHERE id = ? AND operation_id IS NOT NULL
    `).get(approvalId) as { operation_id?: string | null } | undefined;
    return Boolean(row?.operation_id);
  }

  async getOperation(operationId: OperationId): Promise<ToolOperation | undefined> {
    const row = loadOperationRow(this.db, operationId);
    return row ? mapOperationRow(row) : undefined;
  }

  async getOperationIntent(operationId: OperationId): Promise<OperationIntentRecord | undefined> {
    const row = loadIntentRow(this.db, operationId);
    return row ? mapIntentRow(row) : undefined;
  }

  async getApproval(approvalId: string): Promise<BoundApprovalRecord | undefined> {
    const row = loadApprovalRow(this.db, approvalId);
    return row ? mapApprovalRow(row) : undefined;
  }

  async getReconciliationCase(caseId: string): Promise<ReconciliationCase | undefined> {
    const row = loadCaseRow(this.db, caseId);
    return row ? mapCaseRow(row) : undefined;
  }

  async listReconciliationCases(runId: RunId): Promise<readonly ReconciliationCase[]> {
    return this.listReconciliationCasesSync(runId);
  }

  listReconciliationCasesSync(runId: RunId): readonly ReconciliationCase[] {
    const rows = this.db.prepare(`
      SELECT ${CASE_COLUMNS} FROM reconciliation_cases
      WHERE run_id = ? ORDER BY created_at DESC
    `).all(runId) as unknown as CaseRow[];
    return rows.map(mapCaseRow);
  }

  async getTurnBarrier(runId: RunId): Promise<OperationTurnBarrier> {
    return computeTurnBarrier(this.db, runId);
  }

  async prepareBatchDispatch(input: PrepareBatchDispatchRecord): Promise<PreparedBatchDispatch> {
    return runInImmediateTransaction(this.db, () => this.prepareBatchDispatchInTransaction(input));
  }

  async beginOperationDispatch(
    input: BeginOperationDispatchRecord,
  ): Promise<StartedOperationDispatch> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.beginOperationDispatchInTransaction(input))
    ));
  }

  async recordOperationObservation(
    input: RecordOperationObservationRecord,
  ): Promise<OperationObservationResult> {
    if (input.observation.status === 'unknown') {
      const unknown = await this.recordOperationUnknown({
        operationId: input.operationId,
        executionId: input.executionId,
        reason: input.observation.reason,
        providerIdentity: input.observation.providerIdentity,
        evidence: input.observation.evidence,
        allowRetry: false,
        fence: input.fence,
      });
      return toOperationObservationResult(unknown);
    }
    return runInImmediateTransaction(this.db, () => (
      this.recordOperationObservationInTransaction(input)
    ));
  }

  async recordOutOfBandObservation(
    input: RecordOutOfBandObservationRecord,
  ): Promise<OperationObservationResult> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.recordOutOfBandObservationInTransaction(input))
    ));
  }

  async recordOperationUnknown(
    input: RecordOperationUnknownRecord,
  ): Promise<OperationUnknownResult> {
    requireNonEmpty(input.reason, 'reason');
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.recordOperationUnknownInTransaction(input))
    ));
  }

  async openRunReconciliationCase(
    input: OpenRunReconciliationCaseInput,
  ): Promise<ReconciliationCase | undefined> {
    requireNonEmpty(input.runId, 'runId');
    requireNonEmpty(input.reason, 'reason');
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.openRunReconciliationCaseInTransaction(input))
    ));
  }

  private openRunReconciliationCaseInTransaction(
    input: OpenRunReconciliationCaseInput,
  ): ReconciliationCase | undefined {
    const run = loadRunRow(this.db, input.runId);
    if (!run) throw new ExecutionSchemaError(`Run ${input.runId} does not exist.`);
    const existing = this.db.prepare(`
      SELECT ${CASE_COLUMNS} FROM reconciliation_cases
      WHERE run_id = ? AND operation_id IS NULL AND state IN ('open', 'in_progress')
      ORDER BY created_at DESC LIMIT 1
    `).get(input.runId) as unknown as CaseRow | undefined;
    if (existing) return mapCaseRow(existing);
    const unresolved = this.db.prepare(`
      SELECT COUNT(*) AS count FROM tool_operations
      WHERE run_id = ? AND state NOT IN ('rejected', 'completed', 'failed', 'canceled')
    `).get(input.runId) as { count: number | bigint };
    if (Number(unresolved.count) > 0) return undefined;
    const now = this.currentNow();
    const caseId = `reconciliation:${randomUUID()}`;
    const evidence = {
      ...(input.evidence ?? {}),
      scope: 'run',
      reason: input.reason,
    };
    const evidenceJson = evidenceToString(evidence, 'reconciliation-opened');
    this.db.prepare(`
      INSERT INTO reconciliation_cases (
        id, run_id, operation_id, state, version, evidence_json, resolved_by,
        resolution, created_at, updated_at, resolved_at
      ) VALUES (?, ?, NULL, 'open', 1, ?, NULL, NULL, ?, ?, NULL)
    `).run(caseId, input.runId, evidenceJson, now, now);
    appendRunEvent(this.db, {
      runId: input.runId,
      type: 'reconciliation.opened',
      ...(Number(run.current_attempt_epoch) > 0
        ? { attemptEpoch: Number(run.current_attempt_epoch) }
        : {}),
      payload: {
        caseId,
        runId: input.runId,
        scope: 'run',
        state: 'open',
        version: 1,
        reason: input.reason,
      },
      now,
    });
    const row = loadCaseRow(this.db, caseId);
    if (!row) throw new ExecutionSchemaError(`Reconciliation case ${caseId} is missing.`);
    return mapCaseRow(row);
  }

  async createApprovalRequest(input: CreateApprovalStoreRecord): Promise<BoundApprovalRecord> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.createApprovalRequestInTransaction(input))
    ));
  }

  async resolveApproval(input: ResolveApprovalStoreRecord): Promise<ResolveApprovalResult> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.resolveApprovalInTransaction(input))
    ));
  }

  async applyReconciliation(
    input: ApplyReconciliationRecord,
  ): Promise<ReconciliationApplyResult> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.applyReconciliationInTransaction(input))
    ));
  }

  async recoverAfterRestart(
    input: RecoverOperationsRecord = {},
  ): Promise<RecoverOperationsResult> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.recoverAfterRestartInTransaction(input))
    ));
  }

  async cancelUndispatched(
    input: CancelUndispatchedOperationRecord,
  ): Promise<CancelUndispatchedOperationResult> {
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.cancelUndispatchedInTransaction(input))
    ));
  }

  async updateApprovalPresentation(
    input: UpdateApprovalPresentationRecord,
  ): Promise<void> {
    runInImmediateTransaction(this.db, () => {
      const approval = loadApprovalRow(this.db, input.approvalId);
      if (!approval) {
        throw new OperationNotFoundError(`Approval ${input.approvalId} does not exist.`);
      }
      if (!approval.operation_id) {
        throw new ApprovalValidationError(
          'approval_operation_mismatch',
          'Approval is missing its Operation binding.',
          { approvalId: approval.id },
        );
      }
      const operation = loadOperationRow(this.db, approval.operation_id);
      if (!operation) {
        throw new ExecutionSchemaError(`Approval ${approval.id} references missing operation.`);
      }
      assertOperationAttemptFence(this.db, {
        runId: operation.run_id,
        attemptId: operation.attempt_id,
        attemptEpoch: Number(operation.attempt_epoch),
      }, input.fence);
      if (
        approval.run_id !== input.fence.runId
        || approval.attempt_id !== input.fence.attemptId
        || Number(approval.attempt_epoch) !== input.fence.epoch
      ) {
        throw new LeaseLostError('stale_operation_attempt');
      }
      if (approval.status !== 'pending' || operation.state !== 'waiting_approval') {
        throw new OperationStateConflictError(
          'APPROVAL_PRESENTATION_NOT_ACTIONABLE',
          `Approval ${approval.id} is no longer waiting for presentation.`,
        );
      }
      const now = this.currentNow();
      this.db.prepare(`
        UPDATE approval_requests
        SET title = COALESCE(?, title),
            description = COALESCE(?, description),
            requested_action = COALESCE(?, requested_action),
            command = COALESCE(?, command),
            options_json = COALESCE(?, options_json),
            task_id = COALESCE(?, task_id),
            updated_at = ?
        WHERE id = ?
      `).run(
        input.title ?? null,
        input.description ?? null,
        input.requestedAction ?? null,
        input.command ?? null,
        input.options ? JSON.stringify(input.options) : null,
        input.taskId ?? null,
        now,
        input.approvalId,
      );
    });
  }

  private cancelUndispatchedInTransaction(
    input: CancelUndispatchedOperationRecord,
  ): CancelUndispatchedOperationResult {
    requireNonEmpty(input.reason, 'reason');
    requireNonEmpty(input.resolvedBy, 'resolvedBy');
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intentRow = loadIntentRow(this.db, input.operationId);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${input.operationId} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    assertActiveRunFence(this.db, input.fence);
    if (
      operation.run_id !== input.fence.runId
      || operation.attempt_id !== input.fence.attemptId
      || Number(operation.attempt_epoch) !== input.fence.epoch
    ) {
      throw new LeaseLostError('stale_operation_attempt');
    }
    if (isTerminalOperationState(operation.state)) {
      return this.cancelUndispatchedResult(operation, operation.state);
    }
    if (operation.state !== 'waiting_approval' && operation.state !== 'accepted') {
      throw new OperationStateConflictError(
        'OPERATION_ALREADY_DISPATCHED',
        `Operation ${operation.id} is ${operation.state} and cannot be canceled before dispatch.`,
      );
    }
    const now = this.currentNow();
    const approvalId = operation.approval_id;
    if (operation.state === 'waiting_approval' && approvalId) {
      this.cancelPendingApproval(operation, intent, approvalId, input, now);
    }
    const updated = this.finalizeUndispatchedCancellation({
      operation,
      reason: input.reason,
      resolvedBy: input.resolvedBy,
      now,
    });
    const batchId = this.membershipBatchId(updated.id);
    if (batchId) this.refreshBatchAfterOperationChange(batchId, now);
    return this.cancelUndispatchedResult(updated, operation.state);
  }

  private cancelPendingApproval(
    operation: OperationRow,
    intent: OperationIntentRecord,
    approvalId: string,
    input: CancelUndispatchedOperationRecord,
    now: string,
  ): void {
    const approval = loadApprovalRow(this.db, approvalId);
    if (!approval) {
      throw new ExecutionSchemaError(`Approval ${approvalId} is missing for operation ${operation.id}.`);
    }
    validateApprovalBinding(
      this.db,
      operation,
      intent,
      intent.capability,
      intent.approvalRequired,
      now,
      'waiting_approval',
    );
    const updated = this.db.prepare(`
      UPDATE approval_requests
      SET status = 'cancelled', resolved_by = ?, resolution = ?, resolved_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(
      input.resolvedBy,
      input.reason,
      now,
      now,
      approvalId,
    );
    if (Number(updated.changes) !== 1) {
      throw new OperationStateConflictError(
        'APPROVAL_ALREADY_RESOLVED',
        `Approval ${approvalId} is no longer pending.`,
      );
    }
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'approval.resolved',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      approvalId,
      payload: {
        approvalId,
        operationId: operation.id,
        decision: 'cancelled',
        status: 'cancelled',
        resolvedBy: input.resolvedBy,
        reason: input.reason,
      },
      now,
    });
  }

  private cancelUndispatchedResult(
    operation: OperationRow,
    previousState: ToolOperation['state'],
  ): CancelUndispatchedOperationResult {
    const batchId = this.membershipBatchId(operation.id);
    const batchRow = batchId ? loadBatchRow(this.db, batchId) : undefined;
    return {
      operation: mapOperationRow(operation),
      previousState,
      ...(batchRow ? { batch: mapBatchRow(batchRow) } : {}),
    };
  }

  private createApprovalRequestInTransaction(
    input: CreateApprovalStoreRecord,
  ): BoundApprovalRecord {
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intentRow = loadIntentRow(this.db, input.operationId);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${input.operationId} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    const { run } = assertActiveRunFence(this.db, input.fence);
    assertRunDispatchable(run, input.operationId);
    if (
      operation.run_id !== input.fence.runId
      || operation.attempt_id !== input.fence.attemptId
      || Number(operation.attempt_epoch) !== input.fence.epoch
    ) {
      throw new LeaseLostError('stale_operation_attempt');
    }
    assertCapabilityMatchesIntent(intent, input.capability, { operationId: input.operationId });
    if (!intent.approvalRequired) {
      throw new OperationValidationError(
        'Approval is not required for this operation.',
        'APPROVAL_NOT_REQUIRED',
      );
    }
    if (operation.state !== 'waiting_approval') {
      throw new OperationStateConflictError(
        'OPERATION_NOT_WAITING_APPROVAL',
        `Operation ${operation.id} is ${operation.state}, not waiting_approval.`,
      );
    }
    if (operation.approval_id) {
      throw new OperationStateConflictError(
        'APPROVAL_ALREADY_BOUND',
        `Operation ${operation.id} already has approval ${operation.approval_id}.`,
      );
    }
    if (!Number.isFinite(validateIsoTimestamp(input.expiresAt, 'Approval expiresAt'))) {
      throw new OperationValidationError('Approval expiresAt is invalid.');
    }
    const approvalId = input.approvalId
      ? requireBoundedText(input.approvalId, 'approvalId', 512)
      : `approval:${randomUUID()}`;
    const now = this.currentNow();
    const values = buildApprovalInsert(this.db, {
      approvalId,
      run,
      operationId: operation.id as OperationId,
      attemptId: operation.attempt_id as AttemptId,
      attemptEpoch: Number(operation.attempt_epoch),
      inputDigest: operation.canonical_input_digest,
      capability: input.capability,
      inputRef: intent.inputRef,
      targetRef: intent.targetRef,
      resourceGeneration: intent.resourceGeneration,
      expiresAt: input.expiresAt,
      requestedBy: input.requestedBy,
      scopes: input.scopes,
    }, now);
    insertApprovalRow(this.db, values);
    this.db.prepare(`
      UPDATE tool_operations SET approval_id = ?, updated_at = ? WHERE id = ?
    `).run(approvalId, now, operation.id);
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'approval.requested',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      approvalId,
      payload: {
        approvalId,
        operationId: operation.id,
        expiresAt: input.expiresAt,
        inputDigest: operation.canonical_input_digest,
        policyDigest: input.capability.policyDigest,
        effectClass: input.capability.effectClass,
      },
      now,
    });
    const row = loadApprovalRow(this.db, approvalId);
    if (!row) throw new ExecutionSchemaError(`Approval ${approvalId} is missing after insert.`);
    return mapApprovalRow(row);
  }

  private resolveApprovalInTransaction(
    input: ResolveApprovalStoreRecord,
  ): ResolveApprovalResult {
    requireNonEmpty(input.resolvedBy, 'resolvedBy');
    if (input.decision !== 'approved' && input.decision !== 'rejected') {
      throw new OperationValidationError('Approval decision must be approved or rejected.');
    }
    const { approval, operation, intent } = this.loadApprovalResolutionContext(
      input,
    );
    const now = this.currentNow();
    validateApprovalBinding(
      this.db,
      operation,
      intent,
      input.capability,
      true,
      now,
      'waiting_approval',
    );
    return this.completeApprovalResolution(input, approval, operation, now);
  }

  private loadApprovalResolutionContext(input: ResolveApprovalStoreRecord): {
    approval: ApprovalRow;
    operation: OperationRow;
    intent: OperationIntentRecord;
  } {
    const approvalId = input.approvalId;
    const approval = loadApprovalRow(this.db, approvalId);
    if (!approval) throw new OperationNotFoundError(`Approval ${approvalId} does not exist.`);
    if (!approval.operation_id) {
      throw new ApprovalValidationError(
        'approval_operation_mismatch',
        'Approval is missing its Operation binding.',
        { approvalId },
      );
    }
    const operation = loadOperationRow(this.db, approval.operation_id);
    if (!operation) {
      throw new ExecutionSchemaError(`Approval ${approval.id} references missing operation.`);
    }
    const intentRow = loadIntentRow(this.db, operation.id);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${operation.id} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    const { run } = assertOperationAttemptFence(this.db, {
      runId: operation.run_id,
      attemptId: operation.attempt_id,
      attemptEpoch: Number(operation.attempt_epoch),
    }, input.fence);
    assertRunDispatchable(run, operation.id as OperationId);
    return { approval, operation, intent };
  }

  private completeApprovalResolution(
    input: ResolveApprovalStoreRecord,
    approval: ApprovalRow,
    operation: OperationRow,
    now: string,
  ): ResolveApprovalResult {
    const nextStatus = input.decision === 'approved' ? 'approved' : 'rejected';
    const update = this.db.prepare(`
      UPDATE approval_requests
      SET status = ?, resolved_by = ?, resolution = ?, resolved_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(
      nextStatus,
      input.resolvedBy,
      input.resolution ?? null,
      now,
      now,
      approval.id,
    );
    if (Number(update.changes) !== 1) {
      throw new OperationStateConflictError(
        'APPROVAL_ALREADY_RESOLVED',
        `Approval ${approval.id} is no longer pending.`,
      );
    }
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'approval.resolved',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      approvalId: approval.id,
      payload: {
        approvalId: approval.id,
        operationId: operation.id,
        decision: input.decision,
        status: nextStatus,
        resolvedBy: input.resolvedBy,
        ...(input.resolution ? { resolution: input.resolution } : {}),
      },
      now,
    });
    const updatedOperation = this.transitionOperationRow(
      operation.id,
      input.decision === 'approved' ? 'accepted' : 'rejected',
      {
        now,
        eventReason: input.decision === 'approved' ? 'approval_approved' : 'approval_rejected',
      },
    );
    const batchId = this.membershipBatchId(operation.id);
    if (batchId) this.refreshBatchAfterOperationChange(batchId, now);
    const freshApproval = loadApprovalRow(this.db, approval.id);
    if (!freshApproval) throw new ExecutionSchemaError(`Approval ${approval.id} is missing.`);
    const batchRow = batchId ? loadBatchRow(this.db, batchId) : undefined;
    return {
      approval: mapApprovalRow(freshApproval),
      operation: mapOperationRow(updatedOperation),
      ...(batchRow ? { batch: mapBatchRow(batchRow) } : {}),
    };
  }
}
