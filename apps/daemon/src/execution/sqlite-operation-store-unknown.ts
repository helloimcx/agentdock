import { randomUUID } from 'node:crypto';
import {
  projectLegacyRunStatus,
  type CanonicalRunLifecycle,
  type ExecutionId,
  type OperationId,
  type RunId,
} from '@cc/superai-contracts';
import {
  ExecutionAuthorityError,
  ExecutionSchemaError,
  LeaseLostError,
  isTerminalRunLifecycle,
  type RunFence,
} from './run-contracts.js';
import type { RunRow } from './sqlite-run-store-support.js';
import {
  ApprovalValidationError,
  OperationNotFoundError,
  OperationStateConflictError,
  automaticRetryAllowed,
  type OperationIntentRecord,
  type OperationUnknownResult,
  type RecordOperationUnknownRecord,
} from './operation-contracts.js';
import {
  CASE_COLUMNS,
  appendRunEvent,
  assertActiveRunFence,
  assertCapabilityMatchesIntent,
  assertRunDispatchable,
  loadBatchRow,
  loadCaseRow,
  loadIntentRow,
  loadOperationRow,
  loadRunRow,
  mapBatchRow,
  mapCaseRow,
  mapIntentRow,
  mapOperationRow,
  mapRunIfPresent,
  mapRunRow,
  outOfBandAuditPayload,
  updateSubmissionProjection,
  validateApprovalBinding,
  type BatchRow,
  type CaseRow,
  type OperationWriteAudit,
  type OperationRow,
} from './operation-store-support.js';
import { evidenceToString } from './sqlite-operation-store-core.js';
import { SqliteOperationStoreDispatchBase } from './sqlite-operation-store-dispatch.js';

type UnknownWriteInput = Omit<RecordOperationUnknownRecord, 'fence'> & {
  readonly fence?: RunFence;
};

type AutomaticRetryResult = {
  operation: OperationRow;
  retry?: { executionId: ExecutionId; attemptNumber: number };
  blockedReason?: string;
};

function canScheduleAutomaticRetry(
  operation: OperationRow,
  intent: OperationIntentRecord,
  input: UnknownWriteInput,
  attemptNumber: number,
): boolean {
  return input.allowRetry
    && automaticRetryAllowed(
      intent.capability.effectClass,
      intent.capability.idempotencyScope,
      intent.capability.maxAttempts,
    )
    && attemptNumber < intent.capability.maxAttempts
    && Boolean(input.capability)
    && operation.state !== 'needs_reconciliation';
}

function buildUnknownEvidence(
  input: UnknownWriteInput,
  attempts: number,
  retryBlockedReason: string | undefined,
  audit?: OperationWriteAudit,
): Record<string, unknown> {
  return {
    reason: input.reason,
    executionId: input.executionId,
    attemptNumber: attempts,
    ...(input.providerIdentity ? { providerIdentity: input.providerIdentity } : {}),
    ...(retryBlockedReason ? { retryBlockedReason } : {}),
    ...(input.evidence ?? {}),
    ...outOfBandAuditPayload(audit),
  };
}

export class SqliteOperationStoreUnknownBase extends SqliteOperationStoreDispatchBase {
  protected recordOperationUnknownInTransaction(
    input: UnknownWriteInput,
    audit?: OperationWriteAudit,
  ): OperationUnknownResult {
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intentRow = loadIntentRow(this.db, input.operationId);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${input.operationId} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    const dispatch = this.assertOperationWriteBinding(
      operation,
      input.executionId,
      input.fence,
      audit,
    );
    const now = this.currentNow();
    if (operation.state === 'needs_reconciliation' && dispatch.state === 'unknown') {
      return this.existingUnknownResult(operation, dispatch);
    }
    const attempts = Number(dispatch.attempt_number);
    const retry: AutomaticRetryResult = audit
      ? { operation }
      : this.tryScheduleAutomaticRetry(operation, intent, dispatch, input, now);
    if (retry.retry) {
      return {
        operation: mapOperationRow(retry.operation),
        retry: retry.retry,
        attempts: retry.retry.attemptNumber,
      };
    }
    const current = this.markOperationUnknownForReconciliation(operation, input, audit, now);
    const evidence = buildUnknownEvidence(input, attempts, retry.blockedReason, audit);
    const caseRow = this.openReconciliationCase(current, evidence, now, input.reason);
    const batch = this.blockBatchForUnknown(current.id, now);
    const run = this.parkRunForReconciliation(
      current.run_id,
      current.id,
      caseRow.id,
      now,
      'operation_unknown',
      audit,
    );
    const fresh = loadOperationRow(this.db, current.id);
    if (!fresh) throw new ExecutionSchemaError(`Operation ${current.id} is missing.`);
    return {
      operation: mapOperationRow(fresh),
      reconciliationCase: mapCaseRow(caseRow),
      ...(batch ? { batch: mapBatchRow(batch) } : {}),
      ...(run ? { run: mapRunRow(run) } : {}),
      attempts,
    };
  }

  private existingUnknownResult(
    operation: OperationRow,
    dispatch: { state: string; attempt_number: number | bigint },
  ): OperationUnknownResult {
    const existingCase = this.activeCaseRow(operation.id);
    const batch = this.membershipBatchId(operation.id);
    return {
      operation: mapOperationRow(operation),
      ...(existingCase ? { reconciliationCase: mapCaseRow(existingCase) } : {}),
      ...(batch && loadBatchRow(this.db, batch)
        ? { batch: mapBatchRow(loadBatchRow(this.db, batch)!) }
        : {}),
      ...(mapRunIfPresent(this.db, operation.run_id)
        ? { run: mapRunIfPresent(this.db, operation.run_id) }
        : {}),
      attempts: Number(dispatch.attempt_number),
    };
  }

  private markOperationUnknownForReconciliation(
    operation: OperationRow,
    input: UnknownWriteInput,
    audit: OperationWriteAudit | undefined,
    now: string,
  ): OperationRow {
    this.updateDispatchRow(
      input.executionId,
      'unknown',
      input.providerIdentity ?? null,
      null,
      now,
    );
    let current = operation;
    if (current.state === 'dispatching' || current.state === 'running') {
      current = this.transitionOperationRow(current.id, 'unknown', {
        now,
        providerIdentity: input.providerIdentity ?? current.provider_identity,
        eventReason: input.reason,
        eventPayload: outOfBandAuditPayload(audit),
      });
    }
    if (current.state === 'unknown') {
      return this.transitionOperationRow(current.id, 'needs_reconciliation', {
        now,
        eventReason: 'reconciliation_required',
        eventPayload: outOfBandAuditPayload(audit),
      });
    }
    if (current.state !== 'needs_reconciliation') {
      throw new OperationStateConflictError(
        'OPERATION_NOT_UNCERTAIN',
        `Operation ${current.id} is ${current.state} and cannot be parked as unknown.`,
      );
    }
    return current;
  }

  private tryScheduleAutomaticRetry(
    operation: OperationRow,
    intent: OperationIntentRecord,
    dispatch: { execution_id: string; attempt_number: number | bigint },
    input: UnknownWriteInput,
    now: string,
  ): AutomaticRetryResult {
    const attemptNumber = Number(dispatch.attempt_number);
    if (!canScheduleAutomaticRetry(operation, intent, input, attemptNumber)) {
      return { operation };
    }
    let blockedReason: string | undefined;
    try {
      this.assertAutomaticRetryAllowed(operation, intent, input, now);
    } catch (error) {
      if (error instanceof ApprovalValidationError) blockedReason = error.reason;
      else if (error instanceof ExecutionAuthorityError) blockedReason = error.code;
      else blockedReason = error instanceof Error ? error.message : String(error);
      return { operation, blockedReason };
    }
    this.updateDispatchRow(
      dispatch.execution_id,
      'unknown',
      input.providerIdentity ?? null,
      null,
      now,
    );
    const nextExecutionId = `execution:${randomUUID()}` as ExecutionId;
    const nextAttempt = attemptNumber + 1;
    this.db.prepare(`
      INSERT INTO operation_dispatches (
        execution_id, operation_id, attempt_id, attempt_epoch, attempt_number, state,
        provider_identity, result_ref, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'dispatching', NULL, NULL, ?, ?)
    `).run(
      nextExecutionId,
      operation.id,
      operation.attempt_id,
      operation.attempt_epoch,
      nextAttempt,
      now,
      now,
    );
    const nextState = operation.state === 'unknown' ? 'dispatching' : operation.state;
    this.db.prepare(`
      UPDATE tool_operations
      SET state = ?, execution_id = ?, provider_identity = NULL, result_ref = NULL, updated_at = ?
      WHERE id = ?
    `).run(nextState, nextExecutionId, now, operation.id);
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'operation.state_changed',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      payload: {
        operationId: operation.id,
        fromState: operation.state,
        toState: operation.state,
        reason: 'automatic_retry',
        automaticRetry: true,
        previousExecutionId: dispatch.execution_id,
        executionId: nextExecutionId,
        attemptNumber: nextAttempt,
      },
      now,
    });
    const updated = loadOperationRow(this.db, operation.id);
    return {
      operation: updated!,
      retry: { executionId: nextExecutionId, attemptNumber: nextAttempt },
    };
  }

  private assertAutomaticRetryAllowed(
    operation: OperationRow,
    intent: OperationIntentRecord,
    input: UnknownWriteInput,
    now: string,
  ): void {
    if (!input.fence) throw new LeaseLostError('retry_fence_required');
    const { run } = assertActiveRunFence(this.db, input.fence);
    assertRunDispatchable(run, operation.id as OperationId);
    if (
      input.fence.runId !== operation.run_id
      || input.fence.attemptId !== operation.attempt_id
      || input.fence.epoch !== Number(operation.attempt_epoch)
    ) {
      throw new LeaseLostError('stale_operation_attempt');
    }
    const batchId = this.membershipBatchId(operation.id);
    if (batchId && loadBatchRow(this.db, batchId)?.state === 'blocked') {
      throw new LeaseLostError('batch_blocked');
    }
    assertCapabilityMatchesIntent(intent, input.capability!, {
      operationId: operation.id as OperationId,
    });
    validateApprovalBinding(
      this.db,
      operation,
      intent,
      input.capability!,
      input.approvalRequiredNow === true,
      now,
      'retry',
    );
  }

  protected activeCaseRow(operationId: string): CaseRow | undefined {
    return this.db.prepare(`
      SELECT ${CASE_COLUMNS} FROM reconciliation_cases
      WHERE operation_id = ? AND state IN ('open', 'in_progress')
      ORDER BY created_at DESC LIMIT 1
    `).get(operationId) as CaseRow | undefined;
  }

  protected openReconciliationCase(
    operation: OperationRow,
    evidence: Record<string, unknown>,
    now: string,
    reason: string,
  ): CaseRow {
    const existing = this.activeCaseRow(operation.id);
    if (existing) return existing;
    const caseId = `reconciliation:${randomUUID()}`;
    const evidenceJson = evidenceToString(evidence, 'reconciliation-opened');
    this.db.prepare(`
      INSERT INTO reconciliation_cases (
        id, run_id, operation_id, state, version, evidence_json, resolved_by,
        resolution, created_at, updated_at, resolved_at
      ) VALUES (?, ?, ?, 'open', 1, ?, NULL, NULL, ?, ?, NULL)
    `).run(caseId, operation.run_id, operation.id, evidenceJson, now, now);
    appendRunEvent(this.db, {
      runId: operation.run_id as RunId,
      type: 'reconciliation.opened',
      attemptEpoch: Number(operation.attempt_epoch),
      operationId: operation.id as OperationId,
      ...(operation.approval_id ? { approvalId: operation.approval_id } : {}),
      payload: {
        caseId,
        runId: operation.run_id,
        operationId: operation.id,
        state: 'open',
        version: 1,
        reason,
        ...(operation.execution_id ? { executionId: operation.execution_id } : {}),
      },
      now,
    });
    const row = loadCaseRow(this.db, caseId);
    if (!row) throw new ExecutionSchemaError(`Reconciliation case ${caseId} is missing.`);
    return row;
  }

  protected blockBatchForUnknown(operationId: string, now: string): BatchRow | undefined {
    const batchId = this.membershipBatchId(operationId);
    if (!batchId) return undefined;
    const batch = loadBatchRow(this.db, batchId);
    if (!batch || batch.state === 'abandoned') return batch;
    this.updateBatchState(batchId, 'blocked', operationId, 'operation_unknown', now);
    return loadBatchRow(this.db, batchId);
  }

  protected parkRunForReconciliation(
    runId: string,
    operationId: string,
    caseId: string,
    now: string,
    reason: string,
    audit?: OperationWriteAudit,
  ): RunRow | undefined {
    const run = loadRunRow(this.db, runId);
    if (!run) return undefined;
    const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
    if (lifecycle === 'needs_reconciliation' || isTerminalRunLifecycle(lifecycle)) return run;
    this.db.prepare(`
      UPDATE run_attempts
      SET state = 'released', lease_expires_at = NULL, updated_at = ?
      WHERE run_id = ? AND state IN ('claiming', 'active', 'running')
    `).run(now, runId);
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = 'needs_reconciliation', status = ?,
          lease_owner = NULL, lease_expires_at = NULL,
          terminal_reason = COALESCE(terminal_reason, 'operation_outcome_unknown'), updated_at = ?
      WHERE id = ?
    `).run(projectLegacyRunStatus('needs_reconciliation'), now, runId);
    updateSubmissionProjection(this.db, runId as RunId, 'needs_reconciliation', now);
    appendRunEvent(this.db, {
      runId: runId as RunId,
      type: 'run.state_changed',
      ...(Number(run.current_attempt_epoch) > 0
        ? { attemptEpoch: Number(run.current_attempt_epoch) }
        : {}),
      operationId: operationId as OperationId,
      payload: {
        fromState: lifecycle,
        toState: 'needs_reconciliation',
        reason,
        operationId,
        reconciliationCaseId: caseId,
        ...(audit ? { outOfBand: true, observedBy: audit.operator } : {}),
      },
      now,
    });
    return loadRunRow(this.db, runId);
  }
}
