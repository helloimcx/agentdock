import { randomUUID } from 'node:crypto';
import {
  projectLegacyRunStatus,
  type CanonicalRunLifecycle,
  type ExecutionId,
  type ManagedOperation,
  type ManagedOperationState,
  type OperationId,
  type RunId,
} from '@cc/superai-contracts';
import {
  ExecutionSchemaError,
  LeaseLostError,
  type RunFence,
} from './run-contracts.js';
import {
  ApprovalValidationError,
  OperationBarrierError,
  OperationBatchNotReadyError,
  OperationNotFoundError,
  OperationStateConflictError,
  OperationValidationError,
  assertOperationStateTransition,
  isTerminalOperationState,
  type BeginOperationDispatchRecord,
  type OperationBatch,
  type OperationIntentRecord,
  type PrepareBatchDispatchRecord,
  type PreparedBatchDispatch,
  type PreparedOperationDispatch,
  type ProviderOperationObservation,
  type RecordOperationObservationRecord,
  type OperationObservationResult,
  type StartedOperationDispatch,
} from './operation-contracts.js';
import {
  appendRunEvent,
  assertActiveRunFence,
  assertOutOfBandObservationEligible,
  assertObservationFenceBinding,
  assertRunDispatchable,
  computeTurnBarrier,
  loadApprovalRow,
  loadBatchRow,
  loadDispatchRow,
  loadIntentRow,
  loadOperationRow,
  loadRunRow,
  mapBatchRow,
  mapIntentRow,
  mapOperationRow,
  mapRunIfPresent,
  outOfBandAuditPayload,
  updateSubmissionProjection,
  validateApprovalBinding,
  validateProviderObservation,
  type BatchRow,
  type DispatchRow,
  type OperationWriteAudit,
  type OperationRow,
} from './operation-store-support.js';
import {
  SqliteOperationStoreCore,
  hasOwn,
  requireNonEmpty,
} from './sqlite-operation-store-core.js';

type OperationUpdateOptions = {
  readonly now: string;
  readonly executionId?: string | null;
  readonly providerIdentity?: string | null;
  readonly resultRef?: string | null;
  readonly approvalId?: string | null;
  readonly emitEvent?: boolean;
  readonly eventReason?: string;
  readonly eventPayload?: Record<string, unknown>;
};

type ObservationWriteInput = Omit<RecordOperationObservationRecord, 'fence'> & {
  readonly fence?: RunFence;
};

function resolveOperationUpdateFields(
  current: OperationRow,
  options: OperationUpdateOptions,
): {
  executionId: string | null;
  providerIdentity: string | null;
  resultRef: string | null;
  approvalId: string | null;
} {
  return {
    executionId: hasOwn(options, 'executionId')
      ? options.executionId ?? null
      : current.execution_id,
    providerIdentity: hasOwn(options, 'providerIdentity')
      ? options.providerIdentity ?? null
      : current.provider_identity,
    resultRef: hasOwn(options, 'resultRef')
      ? options.resultRef ?? null
      : current.result_ref,
    approvalId: hasOwn(options, 'approvalId')
      ? options.approvalId ?? null
      : current.approval_id,
  };
}

export class SqliteOperationStoreDispatchBase extends SqliteOperationStoreCore {
  protected prepareBatchDispatchInTransaction(
    input: PrepareBatchDispatchRecord,
  ): PreparedBatchDispatch {
    requireNonEmpty(input.batchId, 'batchId');
    const batch = loadBatchRow(this.db, input.batchId);
    if (!batch) throw new OperationNotFoundError(`Operation batch ${input.batchId} does not exist.`);
    if (batch.state === 'blocked') throw new OperationBarrierError(this.blockerFromBatch(batch));
    if (batch.state === 'abandoned') {
      throw new OperationBarrierError({
        kind: 'batch_blocked',
        message: `Operation batch ${batch.id} was abandoned.`,
        batchId: batch.id,
      });
    }
    const { run } = assertActiveRunFence(this.db, input.fence);
    this.assertBatchAttemptBinding(batch, input.fence);
    if (batch.state === 'completed') {
      return this.completedBatchDispatch(batch, input.fence);
    }
    assertRunDispatchable(run);
    const otherBarrier = computeTurnBarrier(this.db, input.fence.runId, {
      excludeBatchId: batch.id,
    });
    if (!otherBarrier.allowed) throw new OperationBarrierError(otherBarrier.blockers[0]);
    const now = this.currentNow();
    const validations = new Map(input.validations.map((item) => [item.operationId, item]));
    const pending: PreparedOperationDispatch[] = [];
    let allTerminal = true;
    for (const operation of this.loadBatchOperations(batch.id)) {
      const outcome = this.preflightMember(
        operation,
        batch,
        validations,
        now,
      );
      if (outcome.terminal) continue;
      allTerminal = false;
      if (outcome.pending) pending.push(outcome.pending);
    }
    if (allTerminal) {
      this.updateBatchState(batch.id, 'completed', null, null, now);
      const fresh = loadBatchRow(this.db, batch.id);
      if (!fresh) throw new ExecutionSchemaError(`Batch ${batch.id} is missing.`);
      return { batch: mapBatchRow(fresh), pending: [], allTerminal: true };
    }
    if (batch.state !== 'dispatching') {
      this.updateBatchState(batch.id, 'dispatching', null, null, now);
    }
    const fresh = loadBatchRow(this.db, batch.id);
    if (!fresh) throw new ExecutionSchemaError(`Batch ${batch.id} is missing.`);
    return { batch: mapBatchRow(fresh), pending, allTerminal: false };
  }

  private assertBatchAttemptBinding(batch: BatchRow, fence: RunFence): void {
    if (
      batch.run_id !== fence.runId
      || batch.attempt_id !== fence.attemptId
      || Number(batch.attempt_epoch) !== fence.epoch
    ) {
      throw new LeaseLostError('attempt_binding_mismatch');
    }
  }

  private completedBatchDispatch(
    batch: BatchRow,
    fence: RunFence,
  ): PreparedBatchDispatch {
    const mismatched = this.loadBatchOperations(batch.id).some((operation) => (
      operation.run_id !== fence.runId
      || operation.attempt_id !== fence.attemptId
      || Number(operation.attempt_epoch) !== fence.epoch
    ));
    if (mismatched) throw new LeaseLostError('attempt_binding_mismatch');
    return { batch: mapBatchRow(batch), pending: [], allTerminal: true };
  }

  private preflightMember(
    operation: OperationRow,
    batch: BatchRow,
    validations: Map<OperationId, PrepareBatchDispatchRecord['validations'][number]>,
    now: string,
  ): { terminal: boolean; pending?: PreparedOperationDispatch } {
    if (isTerminalOperationState(operation.state)) return { terminal: true };
    if (operation.state === 'running') return { terminal: false };
    if (operation.state === 'dispatching') {
      throw new OperationBarrierError({
        kind: 'active_batch',
        message: `Operation ${operation.id} has an unresolved in-flight dispatch; recover it before resuming.`,
        batchId: batch.id,
        operationId: operation.id as OperationId,
      });
    }
    if (operation.state === 'unknown' || operation.state === 'needs_reconciliation') {
      throw new OperationBarrierError({
        kind: 'operation_unknown',
        message: `Operation ${operation.id} is ${operation.state}.`,
        batchId: batch.id,
        operationId: operation.id as OperationId,
      });
    }
    const intentRow = loadIntentRow(this.db, operation.id);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${operation.id} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    if (operation.state === 'waiting_approval') {
      if (operation.approval_id) {
        const approval = loadApprovalRow(this.db, operation.approval_id);
        if (approval?.status === 'approved') {
          this.requireAcceptedApprovalValidation(operation, intent, validations, now);
        }
      }
      throw new OperationBatchNotReadyError(
        operation.id as OperationId,
        `Operation ${operation.id} is waiting for approval.`,
      );
    }
    if (operation.state !== 'accepted') {
      throw new OperationBatchNotReadyError(
        operation.id as OperationId,
        `Operation ${operation.id} is ${operation.state}, not accepted.`,
      );
    }
    const validation = this.requireAcceptedApprovalValidation(operation, intent, validations, now);
    return {
      terminal: false,
      pending: {
        operation: mapOperationRow(operation) as ManagedOperation,
        intent,
        capability: validation.capability,
        approvalRequiredNow: validation.approvalRequiredNow,
      },
    };
  }

  private requireAcceptedApprovalValidation(
    operation: OperationRow,
    intent: OperationIntentRecord,
    validations: Map<OperationId, PrepareBatchDispatchRecord['validations'][number]>,
    now: string,
  ): PrepareBatchDispatchRecord['validations'][number] {
    const validation = validations.get(operation.id as OperationId);
    if (!validation) {
      throw new ApprovalValidationError(
        'approval_policy_missing',
        `No current capability validation was supplied for ${operation.id}.`,
        { operationId: operation.id as OperationId },
      );
    }
    validateApprovalBinding(
      this.db,
      operation,
      intent,
      validation.capability,
      validation.approvalRequiredNow,
      now,
      'accepted',
    );
    return validation;
  }

  protected beginOperationDispatchInTransaction(
    input: BeginOperationDispatchRecord,
  ): StartedOperationDispatch {
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intentRow = loadIntentRow(this.db, input.operationId);
    if (!intentRow) throw new ExecutionSchemaError(`Operation ${input.operationId} is missing its intent.`);
    const intent = mapIntentRow(intentRow);
    const batchId = this.membershipBatchId(operation.id);
    if (!batchId) throw new OperationNotFoundError(`Operation ${operation.id} has no batch.`);
    const batch = loadBatchRow(this.db, batchId);
    if (!batch) throw new ExecutionSchemaError(`Operation ${operation.id} references missing batch.`);
    if (batch.state === 'blocked') throw new OperationBarrierError(this.blockerFromBatch(batch));
    const { run } = assertActiveRunFence(this.db, input.fence);
    assertRunDispatchable(run, input.operationId);
    if (
      batch.run_id !== input.fence.runId
      || batch.attempt_id !== input.fence.attemptId
      || Number(batch.attempt_epoch) !== input.fence.epoch
    ) {
      throw new LeaseLostError('attempt_binding_mismatch');
    }
    if (batch.state !== 'dispatching') {
      throw new OperationStateConflictError(
        'OPERATION_BATCH_NOT_DISPATCHING',
        `Batch ${batch.id} is ${batch.state}, not dispatching.`,
      );
    }
    if (
      operation.run_id !== input.fence.runId
      || operation.attempt_id !== input.fence.attemptId
      || Number(operation.attempt_epoch) !== input.fence.epoch
    ) {
      throw new LeaseLostError('stale_operation_attempt');
    }
    const otherBarrier = computeTurnBarrier(this.db, input.fence.runId, {
      excludeBatchId: batch.id,
    });
    if (!otherBarrier.allowed) throw new OperationBarrierError(otherBarrier.blockers[0]);
    if (operation.state !== 'accepted') {
      throw new OperationStateConflictError(
        'OPERATION_NOT_ACCEPTED',
        `Operation ${operation.id} is ${operation.state}, not accepted.`,
      );
    }
    const now = this.currentNow();
    validateApprovalBinding(
      this.db,
      operation,
      intent,
      input.capability,
      input.approvalRequiredNow,
      now,
      'accepted',
    );
    const executionId = `execution:${randomUUID()}` as ExecutionId;
    const attemptRow = this.db.prepare(`
      SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt
      FROM operation_dispatches WHERE operation_id = ?
    `).get(operation.id) as { max_attempt: number | bigint };
    const attemptNumber = Number(attemptRow.max_attempt) + 1;
    this.db.prepare(`
      INSERT INTO operation_dispatches (
        execution_id, operation_id, attempt_id, attempt_epoch, attempt_number, state,
        provider_identity, result_ref, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'dispatching', NULL, NULL, ?, ?)
    `).run(
      executionId,
      operation.id,
      input.fence.attemptId,
      input.fence.epoch,
      attemptNumber,
      now,
      now,
    );
    const updated = this.transitionOperationRow(operation.id, 'dispatching', {
      now,
      executionId,
      providerIdentity: null,
      resultRef: null,
      eventPayload: { executionId, attemptNumber },
    });
    return {
      operation: mapOperationRow(updated) as ManagedOperation,
      intent,
      executionId,
      attemptNumber,
    };
  }

  protected updateBatchState(
    batchId: string,
    state: OperationBatch['state'],
    blockedByOperationId: string | null,
    barrierReason: string | null,
    now: string,
  ): void {
    this.db.prepare(`
      UPDATE operation_batches
      SET state = ?, blocked_by_operation_id = ?, barrier_reason = ?, updated_at = ?
      WHERE id = ?
    `).run(state, blockedByOperationId, barrierReason, now, batchId);
  }

  protected transitionOperationRow(
    operationId: string,
    nextState: ManagedOperationState,
    options: OperationUpdateOptions,
  ): OperationRow {
    const current = loadOperationRow(this.db, operationId);
    if (!current) throw new OperationNotFoundError(`Operation ${operationId} does not exist.`);
    assertOperationStateTransition(current.state, nextState);
    const {
      executionId,
      providerIdentity,
      resultRef,
      approvalId,
    } = resolveOperationUpdateFields(current, options);
    this.db.prepare(`
      UPDATE tool_operations
      SET state = ?, execution_id = ?, provider_identity = ?, result_ref = ?,
          approval_id = ?, updated_at = ?
      WHERE id = ?
    `).run(nextState, executionId, providerIdentity, resultRef, approvalId, options.now, operationId);
    if (options.emitEvent !== false) {
      appendRunEvent(this.db, {
        runId: current.run_id as RunId,
        type: 'operation.state_changed',
        attemptEpoch: Number(current.attempt_epoch),
        operationId: operationId as OperationId,
        ...(approvalId ? { approvalId } : {}),
        payload: {
          operationId,
          fromState: current.state,
          toState: nextState,
          ...(executionId ? { executionId } : {}),
          ...(options.eventReason ? { reason: options.eventReason } : {}),
          ...(options.eventPayload ?? {}),
        },
        now: options.now,
      });
    }
    const updated = loadOperationRow(this.db, operationId);
    if (!updated) throw new ExecutionSchemaError(`Operation ${operationId} disappeared.`);
    return updated;
  }

  protected updateDispatchRow(
    executionId: string,
    state: string,
    providerIdentity: string | null,
    resultRef: string | null,
    now: string,
  ): void {
    this.db.prepare(`
      UPDATE operation_dispatches
      SET state = ?, provider_identity = COALESCE(?, provider_identity),
          result_ref = COALESCE(?, result_ref), updated_at = ?
      WHERE execution_id = ?
    `).run(state, providerIdentity, resultRef, now, executionId);
  }

  protected assertOperationWriteBinding(
    operation: OperationRow,
    executionId: string,
    fence: RunFence | undefined,
    audit?: OperationWriteAudit,
  ): DispatchRow {
    if (audit) {
      assertOutOfBandObservationEligible(this.db, operation);
    } else {
      if (!fence) throw new LeaseLostError('fence_required');
      assertObservationFenceBinding(this.db, fence, operation);
    }
    const dispatch = loadDispatchRow(this.db, executionId);
    if (
      !dispatch
      || dispatch.operation_id !== operation.id
      || operation.execution_id !== executionId
    ) {
      throw new OperationStateConflictError(
        'STALE_EXECUTION_ID',
        `Execution ${executionId} is not the current dispatch for ${operation.id}.`,
      );
    }
    return dispatch;
  }

  protected recordOperationObservationInTransaction(
    input: ObservationWriteInput,
    audit?: OperationWriteAudit,
  ): OperationObservationResult {
    const observation = validateProviderObservation(input.observation);
    if (observation.status === 'unknown') {
      throw new OperationValidationError('Unknown observations must use recordOperationUnknown.');
    }
    const operation = loadOperationRow(this.db, input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    this.assertOperationWriteBinding(operation, input.executionId, input.fence, audit);
    const now = this.currentNow();
    if (isTerminalOperationState(operation.state)) {
      const expected = this.terminalStateForObservation(observation);
      if (expected && operation.state === expected) return this.buildObservationResult(operation);
      throw new OperationStateConflictError(
        'OPERATION_ALREADY_TERMINAL',
        `Operation ${operation.id} is already ${operation.state}.`,
      );
    }
    if (!['dispatching', 'running'].includes(operation.state)) {
      throw new OperationStateConflictError(
        'OPERATION_NOT_DISPATCHING',
        `Operation ${operation.id} is ${operation.state} and cannot accept an observation.`,
      );
    }
    const providerIdentity = observation.providerIdentity ?? operation.provider_identity;
    if (observation.status === 'running') {
      return this.applyRunningObservation(operation, observation, providerIdentity, now, audit);
    }
    if (observation.status === 'completed') {
      return this.applyCompletedObservation(operation, observation, providerIdentity, now, audit);
    }
    if (observation.status === 'failed') {
      return this.applyFailedObservation(operation, observation, providerIdentity, now, audit);
    }
    return this.applyCanceledObservation(operation, observation, providerIdentity, now, audit);
  }

  private terminalStateForObservation(
    observation: ProviderOperationObservation,
  ): ManagedOperationState | undefined {
    if (observation.status === 'completed') return 'completed';
    if (observation.status === 'failed') return 'failed';
    if (observation.status === 'canceled') return 'canceled';
    return undefined;
  }

  private buildObservationResult(operation: OperationRow): OperationObservationResult {
    const batchId = this.membershipBatchId(operation.id);
    const batchRow = batchId ? loadBatchRow(this.db, batchId) : undefined;
    return {
      operation: mapOperationRow(operation),
      ...(batchRow ? { batch: mapBatchRow(batchRow) } : {}),
      ...(mapRunIfPresent(this.db, operation.run_id) ? { run: mapRunIfPresent(this.db, operation.run_id) } : {}),
    };
  }

  private applyRunningObservation(
    operation: OperationRow,
    observation: Extract<ProviderOperationObservation, { status: 'running' }>,
    providerIdentity: string | null,
    now: string,
    audit?: OperationWriteAudit,
  ): OperationObservationResult {
    let updated = operation;
    const resultRef = observation.resultRef ?? null;
    if (operation.state === 'dispatching') {
      updated = this.transitionOperationRow(operation.id, 'running', {
        now,
        providerIdentity,
        resultRef,
        eventReason: 'provider_running',
        eventPayload: outOfBandAuditPayload(audit),
      });
    } else {
      this.db.prepare(`
        UPDATE tool_operations
        SET provider_identity = COALESCE(?, provider_identity),
            result_ref = COALESCE(?, result_ref), updated_at = ?
        WHERE id = ?
      `).run(providerIdentity, resultRef, now, operation.id);
      const refreshed = loadOperationRow(this.db, operation.id);
      if (refreshed) updated = refreshed;
      if (audit) {
        appendRunEvent(this.db, {
          runId: operation.run_id as RunId,
          type: 'operation.state_changed',
          attemptEpoch: Number(operation.attempt_epoch),
          operationId: operation.id as OperationId,
          payload: {
            operationId: operation.id,
            fromState: 'running',
            toState: 'running',
            reason: 'out_of_band_observation',
            ...outOfBandAuditPayload(audit),
          },
          now,
        });
      }
    }
    this.updateDispatchRow(operation.execution_id ?? '', 'running', providerIdentity, resultRef, now);
    return this.buildObservationResult(updated);
  }

  private applyCompletedObservation(
    operation: OperationRow,
    observation: Extract<ProviderOperationObservation, { status: 'completed' }>,
    providerIdentity: string | null,
    now: string,
    audit?: OperationWriteAudit,
  ): OperationObservationResult {
    const current = this.advanceDispatchingObservation(operation, providerIdentity, now, audit);
    const resultRef = observation.outcome.resultRef ?? null;
    const updated = this.transitionOperationRow(current.id, 'completed', {
      now,
      providerIdentity,
      resultRef,
      eventReason: 'provider_result_observed',
      eventPayload: outOfBandAuditPayload(audit),
    });
    if (operation.execution_id) {
      this.updateDispatchRow(operation.execution_id, 'completed', providerIdentity, resultRef, now);
    }
    this.appendOperationResultEvent(updated, {
      ...(providerIdentity ? { providerIdentity } : {}),
      observed: true,
      ok: observation.outcome.ok,
      ...(observation.outcome.exitCode !== undefined
        ? { exitCode: observation.outcome.exitCode }
        : {}),
      ...(resultRef ? { resultRef } : {}),
      ...outOfBandAuditPayload(audit),
    }, now);
    this.afterTerminalOperationChange(updated.id, now);
    return this.buildObservationResult(updated);
  }

  private applyFailedObservation(
    operation: OperationRow,
    observation: Extract<ProviderOperationObservation, { status: 'failed' }>,
    providerIdentity: string | null,
    now: string,
    audit?: OperationWriteAudit,
  ): OperationObservationResult {
    const current = this.advanceDispatchingObservation(operation, providerIdentity, now, audit);
    const resultRef = observation.resultRef ?? null;
    const updated = this.transitionOperationRow(current.id, 'failed', {
      now,
      providerIdentity,
      resultRef,
      eventReason: observation.reason,
      eventPayload: outOfBandAuditPayload(audit),
    });
    if (operation.execution_id) {
      this.updateDispatchRow(operation.execution_id, 'failed', providerIdentity, resultRef, now);
    }
    this.appendOperationResultEvent(updated, {
      observed: true,
      ok: false,
      reason: observation.reason,
      definitelyNotExecuted: observation.definitelyNotExecuted === true,
      ...(resultRef ? { resultRef } : {}),
      ...outOfBandAuditPayload(audit),
    }, now);
    this.afterTerminalOperationChange(updated.id, now);
    return this.buildObservationResult(updated);
  }

  private applyCanceledObservation(
    operation: OperationRow,
    observation: Extract<ProviderOperationObservation, { status: 'canceled' }>,
    providerIdentity: string | null,
    now: string,
    audit?: OperationWriteAudit,
  ): OperationObservationResult {
    const updated = this.transitionOperationRow(operation.id, 'canceled', {
      now,
      providerIdentity,
      eventReason: observation.reason,
      eventPayload: outOfBandAuditPayload(audit),
    });
    if (operation.execution_id) {
      this.updateDispatchRow(operation.execution_id, 'canceled', providerIdentity, null, now);
    }
    this.appendOperationResultEvent(updated, {
      observed: true,
      canceled: true,
      reason: observation.reason,
      ...outOfBandAuditPayload(audit),
    }, now);
    this.afterTerminalOperationChange(updated.id, now);
    return this.buildObservationResult(updated);
  }

  private advanceDispatchingObservation(
    operation: OperationRow,
    providerIdentity: string | null,
    now: string,
    audit?: OperationWriteAudit,
  ): OperationRow {
    if (operation.state !== 'dispatching') return operation;
    return this.transitionOperationRow(operation.id, 'running', {
      now,
      providerIdentity,
      eventReason: 'provider_running',
      eventPayload: outOfBandAuditPayload(audit),
    });
  }

  private appendOperationResultEvent(
    updated: OperationRow,
    payload: Record<string, unknown>,
    now: string,
  ): void {
    appendRunEvent(this.db, {
      runId: updated.run_id as RunId,
      type: 'operation.result',
      attemptEpoch: Number(updated.attempt_epoch),
      operationId: updated.id as OperationId,
      ...(updated.approval_id ? { approvalId: updated.approval_id } : {}),
      payload: {
        operationId: updated.id,
        ...(updated.execution_id ? { executionId: updated.execution_id } : {}),
        ...payload,
      },
      now,
    });
  }

  private afterTerminalOperationChange(operationId: string, now: string): void {
    const operation = loadOperationRow(this.db, operationId);
    if (!operation) return;
    const batchId = this.membershipBatchId(operationId);
    if (batchId) this.refreshBatchAfterOperationChange(batchId, now);
    this.maybeUnparkRun(operation.run_id as RunId, now);
  }

  protected refreshBatchAfterOperationChange(batchId: string, now: string): void {
    const batch = loadBatchRow(this.db, batchId);
    if (!batch || batch.state === 'abandoned') return;
    const operations = this.loadBatchOperations(batchId);
    const unknown = operations.find(
      (operation) => operation.state === 'unknown' || operation.state === 'needs_reconciliation',
    );
    if (unknown) {
      if (
        batch.state !== 'blocked'
        || batch.blocked_by_operation_id !== unknown.id
        || batch.barrier_reason !== 'operation_unknown'
      ) {
        this.updateBatchState(batchId, 'blocked', unknown.id, 'operation_unknown', now);
      }
      return;
    }
    const allTerminal = operations.length > 0
      && operations.every((operation) => isTerminalOperationState(operation.state));
    if (allTerminal) {
      if (batch.state !== 'completed') {
        this.updateBatchState(batchId, 'completed', null, null, now);
      }
      return;
    }
    if (batch.state === 'blocked') {
      this.updateBatchState(batchId, 'dispatching', null, null, now);
    } else if (
      batch.state === 'intents_committed'
      && operations.some((operation) => ['running', 'dispatching'].includes(operation.state))
    ) {
      this.updateBatchState(batchId, 'dispatching', null, null, now);
    }
  }

  protected handleAfterReconciliation(operationId: string, now: string): void {
    const batchId = this.membershipBatchId(operationId);
    if (batchId) {
      const batch = loadBatchRow(this.db, batchId);
      if (batch && batch.state !== 'abandoned') {
        for (const member of this.loadBatchOperations(batchId)) {
          if (member.id === operationId) continue;
          if (['accepted', 'waiting_approval', 'proposed'].includes(member.state)) {
            this.transitionOperationRow(member.id, 'canceled', {
              now,
              eventReason: 'blocked_by_unknown_operation',
            });
          }
        }
        this.refreshBatchAfterOperationChange(batchId, now);
      }
    }
    const operation = loadOperationRow(this.db, operationId);
    if (operation) this.maybeUnparkRun(operation.run_id as RunId, now);
  }

  protected maybeUnparkRun(runId: RunId, now: string): void {
    const run = loadRunRow(this.db, runId);
    if (!run || run.lifecycle_state !== 'needs_reconciliation') return;
    const activeCases = this.db.prepare(`
      SELECT COUNT(*) AS count FROM reconciliation_cases
      WHERE run_id = ? AND state IN ('open', 'in_progress')
    `).get(runId) as { count: number | bigint };
    const unresolvedOperations = this.db.prepare(`
      SELECT COUNT(*) AS count FROM tool_operations
      WHERE run_id = ? AND state IN ('unknown', 'needs_reconciliation')
    `).get(runId) as { count: number | bigint };
    const activeBatches = this.db.prepare(`
      SELECT COUNT(*) AS count FROM operation_batches
      WHERE run_id = ? AND state IN ('intents_committed', 'dispatching', 'blocked')
    `).get(runId) as { count: number | bigint };
    if (
      Number(activeCases.count) > 0
      || Number(unresolvedOperations.count) > 0
      || Number(activeBatches.count) > 0
    ) {
      return;
    }
    const cancellationRequested = Boolean(run.cancel_requested_at?.trim());
    const lifecycle: CanonicalRunLifecycle = cancellationRequested ? 'cancel_requested' : 'queued';
    if (cancellationRequested) {
      this.db.prepare(`
        UPDATE runs
        SET lifecycle_state = ?, status = ?, lease_owner = NULL, lease_expires_at = NULL,
            available_at = NULL, terminal_reason = NULL,
            cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
        WHERE id = ?
      `).run(
        lifecycle,
        projectLegacyRunStatus(lifecycle),
        now,
        now,
        runId,
      );
    } else {
      this.db.prepare(`
        UPDATE runs
        SET lifecycle_state = ?, status = ?, lease_owner = NULL, lease_expires_at = NULL,
            available_at = ?, terminal_reason = NULL, updated_at = ?
        WHERE id = ?
      `).run(
        lifecycle,
        projectLegacyRunStatus(lifecycle),
        now,
        now,
        runId,
      );
    }
    updateSubmissionProjection(this.db, runId, lifecycle, now);
    appendRunEvent(this.db, {
      runId,
      type: 'run.state_changed',
      ...(Number(run.current_attempt_epoch) > 0
        ? { attemptEpoch: Number(run.current_attempt_epoch) }
        : {}),
      payload: {
        fromState: 'needs_reconciliation',
        toState: lifecycle,
        reason: cancellationRequested
          ? 'reconciliation_resolved_cancellation_preserved'
          : 'reconciliation_resolved',
        ...(cancellationRequested
          ? { cancelRequestedAt: run.cancel_requested_at }
          : {}),
      },
      now,
    });
  }
}
