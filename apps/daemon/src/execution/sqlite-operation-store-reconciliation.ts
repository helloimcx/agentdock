import {
  projectLegacyRunStatus,
  type CanonicalRunLifecycle,
  type ManagedOperationState,
  type OperationId,
  type PrincipalId,
  type RunId,
} from '@cc/superai-contracts';
import {
  ACTIVE_LEASE_RUN_LIFECYCLES,
  ExecutionSchemaError,
  isTerminalRunLifecycle,
} from './run-contracts.js';
import type { RunRow } from './sqlite-run-store-support.js';
import {
  OperationNotFoundError,
  OperationStateConflictError,
  ReconciliationValidationError,
  ReconciliationVersionConflictError,
  isTerminalOperationState,
  type ApplyReconciliationRecord,
  type OperationObservationResult,
  type ProviderOperationObservation,
  type RecordOutOfBandObservationRecord,
  type ReconciliationApplyResult,
  type RecoverOperationsRecord,
  type RecoverOperationsResult,
  toOperationObservationResult,
} from './operation-contracts.js';
import {
  BATCH_COLUMNS,
  OPERATION_COLUMNS,
  appendRunEvent,
  assertOutOfBandObservationEligible,
  loadApprovalRow,
  loadBatchRow,
  loadCaseRow,
  loadDispatchRow,
  loadIntentRow,
  loadOperationRow,
  loadRunRow,
  mapBatchRow,
  mapCaseRow,
  mapOperationRow,
  mapRunIfPresent,
  updateSubmissionProjection,
  validateOutOfBandAudit,
  validateProviderObservation,
  type BatchRow,
  type CaseRow,
  type OperationRow,
} from './operation-store-support.js';
import {
  evidenceToString,
  mergeCaseEvidence,
  requireNonEmpty,
} from './sqlite-operation-store-core.js';
import { SqliteOperationStoreUnknownBase } from './sqlite-operation-store-unknown.js';
import { settleTerminalRunUsageInTransaction } from './run-usage-settlement.js';

const RESTART_PENDING_RUN_LIFECYCLES: readonly CanonicalRunLifecycle[] = [
  ...ACTIVE_LEASE_RUN_LIFECYCLES,
  'needs_reconciliation',
];

export class SqliteOperationStoreReconciliationBase extends SqliteOperationStoreUnknownBase {
  protected finalizeUndispatchedCancellation(input: {
    readonly operation: OperationRow;
    readonly reason: string;
    readonly resolvedBy: PrincipalId;
    readonly now: string;
    readonly restartRecovery?: boolean;
  }): OperationRow {
    const { operation } = input;
    const updated = this.transitionOperationRow(operation.id, 'canceled', {
      now: input.now,
      eventReason: input.reason,
      eventPayload: {
        undispatched: true,
        ...(input.restartRecovery
          ? { restartRecovery: true, previousState: operation.state }
          : {}),
        ...(operation.approval_id ? { approvalId: operation.approval_id } : {}),
        resolvedBy: input.resolvedBy,
      },
    });
    appendRunEvent(this.db, {
      runId: updated.run_id as RunId,
      type: 'operation.result',
      attemptEpoch: Number(updated.attempt_epoch),
      operationId: updated.id as OperationId,
      ...(updated.approval_id ? { approvalId: updated.approval_id } : {}),
      payload: {
        operationId: updated.id,
        canceled: true,
        undispatched: true,
        reason: input.reason,
        resolvedBy: input.resolvedBy,
        ...(input.restartRecovery
          ? { restartRecovery: true, previousState: operation.state }
          : {}),
      },
      now: input.now,
    });
    return updated;
  }

  protected recordOutOfBandObservationInTransaction(
    input: RecordOutOfBandObservationRecord,
  ): OperationObservationResult {
    const audit = validateOutOfBandAudit(input.operator, input.evidence);
    const observation = validateProviderObservation(input.observation);
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    assertOutOfBandObservationEligible(this.db, operation);
    if (observation.status === 'unknown') {
      const unknown = this.recordOperationUnknownInTransaction({
        operationId: input.operationId,
        executionId: input.executionId,
        reason: observation.reason,
        ...(observation.providerIdentity
          ? { providerIdentity: observation.providerIdentity }
          : {}),
        ...(observation.evidence ? { evidence: observation.evidence } : {}),
        allowRetry: false,
      }, audit);
      return toOperationObservationResult(unknown);
    }
    return this.recordOperationObservationInTransaction({
      operationId: input.operationId,
      executionId: input.executionId,
      observation,
    }, audit);
  }

  protected applyReconciliationInTransaction(
    input: ApplyReconciliationRecord,
  ): ReconciliationApplyResult {
    const caseRow = this.loadActiveCaseForUpdate(input.caseId, input.expectedVersion);
    requireNonEmpty(input.operator, 'operator');
    const existingEvidence = mapCaseRow(caseRow).evidence;
    const now = this.currentNow();
    const operation = caseRow.operation_id
      ? loadOperationRow(this.db, caseRow.operation_id)
      : undefined;
    if (input.action === 'lookup_inconclusive') {
      if (!operation) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OPERATION_REQUIRED',
          `Reconciliation case ${caseRow.id} is not bound to an operation.`,
          409,
        );
      }
      return this.applyLookupInconclusiveReconciliation(
        caseRow,
        existingEvidence,
        operation,
        input,
        now,
      );
    }
    if (input.action === 'abandon_run') {
      return this.applyAbandonRunReconciliation(
        caseRow,
        existingEvidence,
        operation,
        input,
        now,
      );
    }
    if (!operation) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_OPERATION_REQUIRED',
        `Reconciliation case ${caseRow.id} is not bound to an operation.`,
        409,
      );
    }
    if (input.action === 'observed_effect') {
      return this.applyObservedEffectReconciliation(
        caseRow,
        existingEvidence,
        operation,
        input,
        now,
      );
    }
    if (input.action === 'confirm_not_executed') {
      return this.applyNotExecutedReconciliation(
        caseRow,
        existingEvidence,
        operation,
        input,
        now,
      );
    }
    throw new ReconciliationValidationError(
      'RECONCILIATION_ACTION_UNSUPPORTED',
      `Unsupported reconciliation action: ${(input as { action?: unknown }).action ?? 'unknown'}.`,
      409,
    );
  }

  private applyLookupInconclusiveReconciliation(
    caseRow: CaseRow,
    existingEvidence: Record<string, unknown>,
    operation: OperationRow | undefined,
    input: Extract<ApplyReconciliationRecord, { action: 'lookup_inconclusive' }>,
    now: string,
  ): ReconciliationApplyResult {
    const existingLookups = Array.isArray(existingEvidence.lookups)
      ? existingEvidence.lookups as unknown[]
      : [];
    const merged = mergeCaseEvidence(
      existingEvidence,
      input.evidence,
      'lookup',
      input.operator,
      now,
      { lookups: [...existingLookups, input.lookup] },
    );
    const updated = this.updateCaseState(
      caseRow,
      'in_progress',
      merged,
      null,
      null,
      null,
      now,
    );
    return this.buildReconciliationResult(updated, operation);
  }

  private applyObservedEffectReconciliation(
    caseRow: CaseRow,
    existingEvidence: Record<string, unknown>,
    operation: OperationRow,
    input: Extract<ApplyReconciliationRecord, { action: 'observed_effect' }>,
    now: string,
  ): ReconciliationApplyResult {
    const observation = validateProviderObservation(input.observation);
    if (!['completed', 'failed', 'canceled'].includes(observation.status)) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_OBSERVATION_REQUIRED',
        'Observed effect reconciliation requires a terminal provider observation.',
        400,
      );
    }
    const merged = mergeCaseEvidence(
      existingEvidence,
      input.evidence,
      'record_observed_effect',
      input.operator,
      now,
    );
    const updatedCase = this.updateCaseState(
      caseRow,
      'resolved',
      merged,
      input.operator,
      'observed_effect',
      now,
      now,
    );
    const updatedOperation = this.applyObservedEffectToOperation(
      operation,
      observation,
      input.providerIdentity,
      updatedCase.id,
      now,
    );
    this.appendReconciliationResolved(
      updatedCase,
      updatedOperation,
      'observed_effect',
      now,
    );
    this.handleAfterReconciliation(operation.id, now);
    return this.buildReconciliationResult(
      updatedCase,
      updatedOperation,
      updatedOperation.run_id as RunId,
    );
  }

  private applyNotExecutedReconciliation(
    caseRow: CaseRow,
    existingEvidence: Record<string, unknown>,
    operation: OperationRow,
    input: Extract<ApplyReconciliationRecord, { action: 'confirm_not_executed' }>,
    now: string,
  ): ReconciliationApplyResult {
    const merged = mergeCaseEvidence(
      existingEvidence,
      input.evidence,
      'confirm_not_executed',
      input.operator,
      now,
    );
    const updatedCase = this.updateCaseState(
      caseRow,
      'resolved',
      merged,
      input.operator,
      'not_executed',
      now,
      now,
    );
    const current = this.requireNeedsReconciliation(operation, now);
    const updatedOperation = this.transitionOperationRow(current.id, 'canceled', {
      now,
      eventReason: 'reconciled_not_executed',
      eventPayload: { reconciliationCaseId: updatedCase.id },
    });
    if (updatedOperation.execution_id) {
      this.updateDispatchRow(updatedOperation.execution_id, 'canceled', null, null, now);
    }
    appendRunEvent(this.db, {
      runId: updatedOperation.run_id as RunId,
      type: 'operation.result',
      attemptEpoch: Number(updatedOperation.attempt_epoch),
      operationId: updatedOperation.id as OperationId,
      ...(updatedOperation.approval_id ? { approvalId: updatedOperation.approval_id } : {}),
      payload: {
        operationId: updatedOperation.id,
        observed: true,
        canceled: true,
        reconciledNotExecuted: true,
        reconciliationCaseId: updatedCase.id,
      },
      now,
    });
    this.appendReconciliationResolved(updatedCase, updatedOperation, 'not_executed', now);
    this.handleAfterReconciliation(operation.id, now);
    return this.buildReconciliationResult(
      updatedCase,
      updatedOperation,
      updatedOperation.run_id as RunId,
    );
  }

  private applyAbandonRunReconciliation(
    caseRow: CaseRow,
    existingEvidence: Record<string, unknown>,
    operation: OperationRow | undefined,
    input: Extract<ApplyReconciliationRecord, { action: 'abandon_run' }>,
    now: string,
  ): ReconciliationApplyResult {
    requireNonEmpty(input.reason, 'reason');
    const merged = mergeCaseEvidence(
      existingEvidence,
      input.evidence,
      'abandon_run',
      input.operator,
      now,
      { abandonmentReason: input.reason },
    );
    const updatedCase = this.updateCaseState(
      caseRow,
      'abandoned',
      merged,
      input.operator,
      'run_abandoned',
      now,
      now,
    );
    this.abandonPendingOperations(caseRow.run_id as RunId, now);
    this.terminateRunForReconciliation(
      caseRow.run_id as RunId,
      operation?.id,
      updatedCase.id,
      now,
    );
    this.appendReconciliationResolved(
      updatedCase,
      operation,
      'run_abandoned',
      now,
    );
    return this.buildReconciliationResult(updatedCase, operation, caseRow.run_id as RunId);
  }

  private loadActiveCaseForUpdate(caseId: string, expectedVersion: number): CaseRow {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion <= 0) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_VERSION_INVALID',
        'Reconciliation expectedVersion must be a positive integer.',
        400,
      );
    }
    const row = loadCaseRow(this.db, caseId);
    if (!row) {
      throw new OperationNotFoundError(`Reconciliation case ${caseId} does not exist.`);
    }
    const currentVersion = Number(row.version);
    if (currentVersion !== expectedVersion) {
      throw new ReconciliationVersionConflictError(expectedVersion, currentVersion);
    }
    if (row.state !== 'open' && row.state !== 'in_progress') {
      throw new ReconciliationValidationError(
        'RECONCILIATION_CASE_CLOSED',
        `Reconciliation case ${caseId} is already ${row.state}.`,
        409,
      );
    }
    return row;
  }

  private updateCaseState(
    caseRow: CaseRow,
    state: CaseRow['state'],
    evidence: Record<string, unknown>,
    resolvedBy: string | null,
    resolution: string | null,
    resolvedAt: string | null,
    now: string,
  ): CaseRow {
    const evidenceJson = evidenceToString(evidence, 'reconciliation');
    const update = this.db.prepare(`
      UPDATE reconciliation_cases
      SET state = ?, version = version + 1, evidence_json = ?, resolved_by = ?,
          resolution = ?, resolved_at = ?, updated_at = ?
      WHERE id = ? AND version = ?
    `).run(
      state,
      evidenceJson,
      resolvedBy,
      resolution,
      resolvedAt,
      now,
      caseRow.id,
      Number(caseRow.version),
    );
    if (Number(update.changes) !== 1) {
      const current = loadCaseRow(this.db, caseRow.id);
      throw new ReconciliationVersionConflictError(
        Number(caseRow.version),
        current ? Number(current.version) : undefined,
      );
    }
    const updated = loadCaseRow(this.db, caseRow.id);
    if (!updated) {
      throw new ExecutionSchemaError(`Reconciliation case ${caseRow.id} disappeared.`);
    }
    return updated;
  }

  private applyObservedEffectToOperation(
    operation: OperationRow,
    observation: ProviderOperationObservation,
    providerIdentityOverride: string | undefined,
    caseId: string,
    now: string,
  ): OperationRow {
    const current = this.requireNeedsReconciliation(operation, now);
    const providerIdentity = providerIdentityOverride
      ?? observation.providerIdentity
      ?? current.provider_identity;
    const terminal: ManagedOperationState = observation.status === 'completed'
      ? 'completed'
      : observation.status === 'failed'
        ? 'failed'
        : 'canceled';
    const resultRef = observation.status === 'completed'
      ? observation.outcome.resultRef ?? null
      : observation.status === 'failed'
        ? observation.resultRef ?? null
        : null;
    const updated = this.transitionOperationRow(current.id, terminal, {
      now,
      providerIdentity,
      resultRef,
      eventReason: 'reconciliation_observed_effect',
      eventPayload: { reconciliationCaseId: caseId },
    });
    if (updated.execution_id) {
      this.updateDispatchRow(updated.execution_id, terminal, providerIdentity, resultRef, now);
    }
    this.appendObservedEffectResult(updated, observation, caseId, now);
    return updated;
  }

  private requireNeedsReconciliation(operation: OperationRow, now: string): OperationRow {
    let current = operation;
    if (current.state === 'unknown') {
      current = this.transitionOperationRow(current.id, 'needs_reconciliation', {
        now,
        eventReason: 'reconciliation_started',
      });
    }
    if (current.state !== 'needs_reconciliation') {
      throw new OperationStateConflictError(
        'OPERATION_NOT_NEEDS_RECONCILIATION',
        `Operation ${current.id} is ${current.state}.`,
      );
    }
    return current;
  }

  private appendObservedEffectResult(
    operation: OperationRow,
    observation: ProviderOperationObservation,
    caseId: string,
    now: string,
  ): void {
    let payload: Record<string, unknown>;
    if (observation.status === 'completed') {
      payload = {
        operationId: operation.id,
        observed: true,
        reconciliation: true,
        reconciliationCaseId: caseId,
        ok: observation.outcome.ok,
        ...(observation.outcome.exitCode !== undefined
          ? { exitCode: observation.outcome.exitCode }
          : {}),
        ...(observation.outcome.resultRef ? { resultRef: observation.outcome.resultRef } : {}),
      };
    } else if (observation.status === 'failed') {
      payload = {
        operationId: operation.id,
        observed: true,
        reconciliation: true,
        reconciliationCaseId: caseId,
        ok: false,
        reason: observation.reason,
        definitelyNotExecuted: observation.definitelyNotExecuted === true,
        ...(observation.resultRef ? { resultRef: observation.resultRef } : {}),
      };
    } else {
      payload = {
        operationId: operation.id,
        observed: true,
        canceled: true,
        reconciliation: true,
        reconciliationCaseId: caseId,
        ...(observation.status === 'canceled' ? { reason: observation.reason } : {}),
      };
    }
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'operation.result',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      ...(operation.approval_id ? { approvalId: operation.approval_id } : {}),
      payload,
      now,
    });
  }

  private appendReconciliationResolved(
    reconciliationCase: CaseRow,
    operation: OperationRow | undefined,
    resolution: string,
    now: string,
  ): void {
    appendRunEvent(this.db, {
      runId: reconciliationCase.run_id as RunId,
      type: 'reconciliation.resolved',
      ...(operation ? { attemptEpoch: Number(operation.attempt_epoch) } : {}),
      ...(operation ? { operationId: operation.id as OperationId } : {}),
      ...(operation?.approval_id ? { approvalId: operation.approval_id } : {}),
      payload: {
        caseId: reconciliationCase.id,
        runId: reconciliationCase.run_id,
        ...(operation ? { operationId: operation.id } : {}),
        state: reconciliationCase.state,
        version: Number(reconciliationCase.version),
        resolution,
        ...(reconciliationCase.resolved_by
          ? { resolvedBy: reconciliationCase.resolved_by }
          : {}),
      },
      now,
    });
  }

  private buildReconciliationResult(
    reconciliationCase: CaseRow,
    operation?: OperationRow,
    runId?: RunId | string,
  ): ReconciliationApplyResult {
    const batchId = operation ? this.membershipBatchId(operation.id) : undefined;
    const batchRow = batchId ? loadBatchRow(this.db, batchId) : undefined;
    const resolvedRunId = runId ?? operation?.run_id;
    const run = resolvedRunId ? mapRunIfPresent(this.db, resolvedRunId) : undefined;
    return {
      case: mapCaseRow(reconciliationCase),
      ...(operation && loadOperationRow(this.db, operation.id)
        ? { operation: mapOperationRow(loadOperationRow(this.db, operation.id)!) }
        : {}),
      ...(batchRow ? { batch: mapBatchRow(batchRow) } : {}),
      ...(run ? { run } : {}),
    };
  }

  private abandonPendingOperations(runId: RunId, now: string): void {
    const batches = this.db.prepare(`
      SELECT ${BATCH_COLUMNS} FROM operation_batches
      WHERE run_id = ? AND state IN ('intents_committed', 'dispatching', 'blocked')
    `).all(runId) as unknown as BatchRow[];
    for (const batch of batches) {
      for (const operation of this.loadBatchOperations(batch.id)) {
        if (['accepted', 'waiting_approval', 'proposed'].includes(operation.state)) {
          this.transitionOperationRow(operation.id, 'canceled', {
            now,
            eventReason: 'run_abandoned',
          });
        }
      }
      this.updateBatchState(batch.id, 'abandoned', null, 'run_abandoned', now);
    }
  }

  private terminateRunForReconciliation(
    runId: RunId,
    operationId: string | undefined,
    caseId: string,
    now: string,
  ): ReturnType<typeof loadRunRow> {
    const run = loadRunRow(this.db, runId);
    if (!run) return undefined;
    const previous = run.lifecycle_state as CanonicalRunLifecycle;
    if (isTerminalRunLifecycle(previous)) return run;
    this.db.prepare(`
      UPDATE run_attempts
      SET state = 'lost', lease_expires_at = NULL, updated_at = ?
      WHERE run_id = ? AND state IN ('claiming', 'active', 'running')
    `).run(now, runId);
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = 'interrupted', status = ?, terminal_reason = 'reconciliation_abandoned',
          lease_owner = NULL, lease_expires_at = NULL, available_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(projectLegacyRunStatus('interrupted'), now, runId);
    updateSubmissionProjection(this.db, runId, 'interrupted', now);
    appendRunEvent(this.db, {
      runId,
      type: 'run.state_changed',
      ...(Number(run.current_attempt_epoch) > 0
        ? { attemptEpoch: Number(run.current_attempt_epoch) }
        : {}),
      ...(operationId ? { operationId: operationId as OperationId } : {}),
      payload: {
        fromState: previous,
        toState: 'interrupted',
        reason: 'reconciliation_abandoned',
        ...(operationId ? { operationId } : {}),
        reconciliationCaseId: caseId,
      },
      now,
    });
    settleTerminalRunUsageInTransaction(this.db, { runId, now });
    return loadRunRow(this.db, runId);
  }

  protected recoverAfterRestartInTransaction(
    input: RecoverOperationsRecord,
  ): RecoverOperationsResult {
    if (input.runId !== undefined) requireNonEmpty(input.runId, 'runId');
    const now = this.currentNow();
    const recoveredBy = input.recoveredBy ?? ('principal:system-recovery' as PrincipalId);
    const rows = (input.runId
      ? this.db.prepare(`
          SELECT ${OPERATION_COLUMNS} FROM tool_operations
          WHERE state IN ('dispatching', 'running')
            AND run_id = ? ORDER BY created_at ASC
        `).all(input.runId)
      : this.db.prepare(`
          SELECT ${OPERATION_COLUMNS} FROM tool_operations
          WHERE state IN ('dispatching', 'running')
          ORDER BY created_at ASC
        `).all()) as unknown as OperationRow[];
    const operationIds = new Set<string>();
    const caseIds = new Set<string>();
    const batchIds = new Set<string>();
    const runIds = new Set<string>();
    for (const row of rows) {
      if (row.observation_mode === 'managed') {
        const intentRow = loadIntentRow(this.db, row.id);
        if (!intentRow) throw new ExecutionSchemaError(`Operation ${row.id} is missing its intent.`);
      }
      const attempts = this.dispatchAttempts(row.execution_id);
      const cause = row.state === 'running'
        ? 'process_restart_during_running_operation'
        : 'process_restart_during_dispatch';
      if (row.execution_id && loadDispatchRow(this.db, row.execution_id)) {
        this.updateDispatchRow(row.execution_id, 'unknown', null, null, now);
      }
      let current = this.transitionOperationRow(row.id, 'unknown', {
        now,
        eventReason: cause,
      });
      current = this.transitionOperationRow(current.id, 'needs_reconciliation', {
        now,
        eventReason: 'reconciliation_required',
      });
      const evidence: Record<string, unknown> = {
        reason: row.state === 'running'
          ? 'Process restarted with an unresolved running operation.'
          : 'Process restarted with an unresolved dispatch.',
        cause,
        recoveredBy,
        attemptNumber: attempts,
        observationMode: row.observation_mode,
        ...(row.execution_id ? { executionId: row.execution_id } : {}),
      };
      const caseRow = this.openReconciliationCase(
        current,
        evidence,
        now,
        cause,
      );
      const batch = this.blockBatchForUnknown(current.id, now);
      this.parkRunForReconciliation(
        current.run_id,
        current.id,
        caseRow.id,
        now,
        'operation_unknown',
      );
      operationIds.add(current.id);
      caseIds.add(caseRow.id);
      if (batch) batchIds.add(batch.id);
      runIds.add(current.run_id);
    }
    this.cancelRestartPendingOperations({
      now,
      recoveredBy,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      operationIds,
      batchIds,
      runIds,
    });
    return {
      operations: [...operationIds].map((id) => {
        const row = loadOperationRow(this.db, id);
        if (!row) throw new ExecutionSchemaError(`Recovered operation ${id} is missing.`);
        return mapOperationRow(row);
      }),
      cases: [...caseIds].map((id) => {
        const row = loadCaseRow(this.db, id);
        if (!row) throw new ExecutionSchemaError(`Recovered case ${id} is missing.`);
        return mapCaseRow(row);
      }),
      batches: [...batchIds].map((id) => {
        const row = loadBatchRow(this.db, id);
        if (!row) throw new ExecutionSchemaError(`Recovered batch ${id} is missing.`);
        return mapBatchRow(row);
      }),
      runs: [...runIds].flatMap((id) => {
        const run = mapRunIfPresent(this.db, id);
        return run ? [run] : [];
      }),
    };
  }

  /**
   * A managed Operation that was still waiting for approval (or approved but
   * never dispatched) when Core stopped cannot be released by any surviving
   * ACP transport. Cancel it without requiring a live fence and record the
   * restart reason in run events. Dispatched/running work is handled above and
   * continues to park for reconciliation.
   */
  private cancelRestartPendingOperations(input: {
    readonly now: string;
    readonly recoveredBy: PrincipalId;
    readonly runId?: RunId;
    readonly operationIds: Set<string>;
    readonly batchIds: Set<string>;
    readonly runIds: Set<string>;
  }): void {
    const reason = 'process_restart_before_dispatch';
    const affectedBatches = new Set<string>();
    for (const row of this.loadRestartPendingRows(input.runId)) {
      const run = loadRunRow(this.db, row.run_id);
      if (!run) continue;
      if (!RESTART_PENDING_RUN_LIFECYCLES.includes(run.lifecycle_state as CanonicalRunLifecycle)) {
        continue;
      }
      const updated = this.cancelRestartPendingOperation(row, input.now, input.recoveredBy, reason);
      input.operationIds.add(updated.id);
      input.runIds.add(updated.run_id);
      const batchId = this.membershipBatchId(updated.id);
      if (batchId) {
        affectedBatches.add(batchId);
        input.batchIds.add(batchId);
      }
    }
    for (const batchId of affectedBatches) {
      this.settleRestartCanceledBatch(batchId, input.now, reason);
    }
  }

  private loadRestartPendingRows(runId?: RunId): OperationRow[] {
    if (runId !== undefined) {
      return this.db.prepare(`
        SELECT ${OPERATION_COLUMNS} FROM tool_operations
        WHERE state IN ('waiting_approval', 'accepted') AND observation_mode = 'managed'
          AND run_id = ? ORDER BY created_at ASC
      `).all(runId) as unknown as OperationRow[];
    }
    return this.db.prepare(`
      SELECT ${OPERATION_COLUMNS} FROM tool_operations
      WHERE state IN ('waiting_approval', 'accepted') AND observation_mode = 'managed'
      ORDER BY created_at ASC
    `).all() as unknown as OperationRow[];
  }

  private cancelRestartPendingOperation(
    row: OperationRow,
    now: string,
    recoveredBy: PrincipalId,
    reason: string,
  ): OperationRow {
    const previousState = row.state;
    const approvalId = row.approval_id;
    if (previousState === 'waiting_approval' && approvalId) {
      this.cancelRestartPendingApproval(row, approvalId, now, recoveredBy, reason);
    }
    return this.finalizeUndispatchedCancellation({
      operation: row,
      reason,
      resolvedBy: recoveredBy,
      now,
      restartRecovery: true,
    });
  }

  private cancelRestartPendingApproval(
    row: OperationRow,
    approvalId: string,
    now: string,
    recoveredBy: PrincipalId,
    reason: string,
  ): void {
    const approval = loadApprovalRow(this.db, approvalId);
    if (approval?.status !== 'pending') return;
    const update = this.db.prepare(`
      UPDATE approval_requests
      SET status = 'cancelled', resolved_by = ?, resolution = ?, resolved_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(recoveredBy, reason, now, now, approvalId);
    if (Number(update.changes) !== 1) return;
    appendRunEvent(this.db, {
      runId: row.run_id as RunId,
      type: 'approval.resolved',
      attemptEpoch: Number(row.attempt_epoch),
      operationId: row.id as OperationId,
      approvalId,
      payload: {
        approvalId,
        operationId: row.id,
        decision: 'cancelled',
        status: 'cancelled',
        resolvedBy: recoveredBy,
        reason,
        restartRecovery: true,
      },
      now,
    });
  }

  private settleRestartCanceledBatch(batchId: string, now: string, reason: string): void {
    const operations = this.loadBatchOperations(batchId);
    const hasLiveMember = operations.some(
      (operation) => !isTerminalOperationState(operation.state as ManagedOperationState),
    );
    if (hasLiveMember) {
      this.refreshBatchAfterOperationChange(batchId, now);
      return;
    }
    const batch = loadBatchRow(this.db, batchId);
    if (!batch || batch.state === 'abandoned') return;
    this.updateBatchState(batchId, 'abandoned', null, reason, now);
  }

  private dispatchAttempts(executionId: string | null): number {
    if (!executionId) return 0;
    const row = loadDispatchRow(this.db, executionId);
    return row ? Number(row.attempt_number) : 0;
  }
}
