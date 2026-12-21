import type { DatabaseSync } from 'node:sqlite';
import type {
  AttemptId,
  ObservedToolOperation,
  RunId,
  ToolOperation,
} from '@cc/superai-contracts';
import { MANAGED_OPERATION_STATES } from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  ExecutionSchemaError,
  LeaseLostError,
  isTerminalRunLifecycle,
  type RunFence,
} from './run-contracts.js';
import {
  OperationIdempotencyConflictError,
  OperationStateConflictError,
  OperationValidationError,
  assertOperationStateTransition,
  type RecordObservedOperationRecord,
} from './operation-contracts.js';
import {
  OPERATION_COLUMNS,
  appendRunEvent,
  assertActiveRunFence,
  loadOperationRow,
  loadRunRow,
  mapOperationRow,
  type OperationRow,
} from './operation-store-support.js';
import type { RunRow } from './sqlite-run-store-support.js';
import { resolveOperationSandboxResourceId } from './operation-sandbox-binding.js';
import {
  normalizeErrors,
  requireNonEmpty,
} from './sqlite-operation-store-core.js';
import { SqliteOperationStoreReconciliationBase } from './sqlite-operation-store-reconciliation.js';

interface ObservedOperationContext {
  readonly managed: boolean;
  readonly attemptId: AttemptId | null;
  readonly attemptEpoch: number;
  readonly existingByKey: OperationRow | undefined;
  readonly existingById: OperationRow | undefined;
}

const LEGACY_TERMINAL_RUN_STATUSES = ['completed', 'failed', 'canceled', 'cancelled', 'interrupted'];

export class SqliteOperationStoreObservedBase extends SqliteOperationStoreReconciliationBase {
  async recordObservedOperation(
    input: RecordObservedOperationRecord,
  ): Promise<ObservedToolOperation> {
    requireNonEmpty(input.runId, 'runId');
    requireNonEmpty(input.operationId, 'operationId');
    requireNonEmpty(input.operationKey, 'operationKey');
    requireNonEmpty(input.canonicalInputDigest, 'canonicalInputDigest');
    if (!(MANAGED_OPERATION_STATES as readonly string[]).includes(input.state)) {
      throw new OperationValidationError(`Unsupported observed operation state: ${String(input.state)}.`);
    }
    return runInImmediateTransaction(this.db, () => (
      normalizeErrors(() => this.recordObservedOperationInTransaction(input))
    ));
  }

  private recordObservedOperationInTransaction(
    input: RecordObservedOperationRecord,
  ): ObservedToolOperation {
    const context = this.loadObservedOperationContext(input);
    const sandboxResourceId = resolveOperationSandboxResourceId(
      this.db,
      input.runId,
      input.sandboxResourceId,
    );
    this.assertObservedOperationCompatibility(input, context, sandboxResourceId);
    this.assertObservedOperationTransition(input.state, context.existingById);
    const now = this.currentNow();
    const changed = this.writeObservedOperation(input, context, sandboxResourceId, now);
    let stored = loadOperationRow(this.db, input.operationId);
    if (!stored) throw new ExecutionSchemaError(`Observed operation ${input.operationId} is missing after write.`);
    if (changed) {
      appendRunEvent(this.db, {
        runId: input.runId,
        type: 'operation.state_changed',
        ...(context.attemptEpoch > 0 ? { attemptEpoch: context.attemptEpoch } : {}),
        operationId: input.operationId,
        payload: {
          operationId: input.operationId,
          observationMode: 'observed',
          fromState: context.existingById?.state ?? null,
          toState: input.state,
          ...(input.providerIdentity ? { providerIdentity: input.providerIdentity } : {}),
          ...(input.resultRef ? { resultRef: input.resultRef } : {}),
        },
        now,
      });
    }
    if (stored.state === 'unknown' || stored.state === 'needs_reconciliation') {
      if (stored.state === 'unknown') {
        stored = this.transitionOperationRow(stored.id, 'needs_reconciliation', {
          now,
          eventReason: 'reconciliation_required',
        });
      }
      if (context.managed) {
        const caseRow = this.openReconciliationCase(
          stored,
          {
            reason: 'Observed ACP tool outcome requires reconciliation.',
            cause: 'observed_operation_unknown',
            runId: stored.run_id,
          },
          now,
          'observed_operation_unknown',
        );
        this.blockBatchForUnknown(stored.id, now);
        this.parkRunForReconciliation(
          stored.run_id,
          stored.id,
          caseRow.id,
          now,
          'operation_unknown',
        );
      }
    }
    return mapOperationRow(stored) as ObservedToolOperation;
  }

  async discardObservedOperation(input: {
    readonly runId: RunId;
    readonly operationKey: string;
    readonly fence: RunFence;
  }): Promise<void> {
    runInImmediateTransaction(this.db, () => {
      assertActiveRunFence(this.db, input.fence);
      this.db.prepare(`
        DELETE FROM tool_operations
        WHERE run_id = ? AND operation_key = ? AND observation_mode = 'observed'
          AND state IN ('running', 'dispatching')
      `).run(input.runId, input.operationKey);
    });
  }

  private loadObservedOperationContext(
    input: RecordObservedOperationRecord,
  ): ObservedOperationContext {
    const run = loadRunRow(this.db, input.runId);
    if (!run) throw new ExecutionSchemaError(`Run ${input.runId} does not exist for observed operation.`);
    const managed = run.kind !== 'legacy';
    this.assertObservedRunAcceptance(run, input, managed);
    const attemptEpoch = resolveObservedAttemptEpoch(run, input);
    const existingByKey = this.db.prepare(`
      SELECT ${OPERATION_COLUMNS} FROM tool_operations WHERE run_id = ? AND operation_key = ?
    `).get(input.runId, input.operationKey) as unknown as OperationRow | undefined;
    const existingById = loadOperationRow(this.db, input.operationId);
    return {
      managed,
      attemptId: input.fence?.attemptId ?? null,
      attemptEpoch,
      existingByKey,
      existingById,
    };
  }

  private assertObservedRunAcceptance(
    run: RunRow,
    input: RecordObservedOperationRecord,
    managed: boolean,
  ): void {
    if (!managed) {
      const lifecycle = run.lifecycle_state as Parameters<typeof isTerminalRunLifecycle>[0];
      if (
        isTerminalRunLifecycle(lifecycle)
        || LEGACY_TERMINAL_RUN_STATUSES.includes(String(run.status))
      ) {
        throw new LeaseLostError('run_state_not_fenced');
      }
      return;
    }
    const fence = input.fence;
    if (!fence) throw new LeaseLostError('fence_required');
    if (fence.runId !== input.runId) throw new LeaseLostError('run_mismatch');
    assertActiveRunFence(this.db, fence);
    if (input.attemptEpoch !== undefined && input.attemptEpoch !== fence.epoch) {
      throw new LeaseLostError('attempt_epoch_mismatch');
    }
  }

  private assertObservedOperationCompatibility(
    input: RecordObservedOperationRecord,
    context: ObservedOperationContext,
    sandboxResourceId: string | null,
  ): void {
    const existing = findExistingObservedOperation(input, context);
    if (!existing) return;
    assertObservedOperationMetadata(existing, input, sandboxResourceId);
    assertObservedOperationAttempt(existing, input, context);
  }

  private assertObservedOperationTransition(
    nextState: ToolOperation['state'],
    existing: OperationRow | undefined,
  ): void {
    if (!existing) {
      const allowedInitial: readonly ToolOperation['state'][] = [
        'dispatching',
        'running',
        'completed',
        'failed',
        'canceled',
        'unknown',
        'needs_reconciliation',
      ];
      if (!allowedInitial.includes(nextState)) {
        throw new OperationValidationError(
          `Observed Operation cannot start in managed-only state ${nextState}.`,
        );
      }
      return;
    }
    if (existing.state === nextState) return;
    if (existing.state === 'needs_reconciliation') {
      throw new OperationStateConflictError(
        'INVALID_OPERATION_TRANSITION',
        `Observed Operation ${existing.id} is awaiting reconciliation and cannot accept late ${nextState} updates.`,
      );
    }
    if (existing.state === 'unknown') {
      if (nextState !== 'needs_reconciliation') {
        throw new OperationStateConflictError(
          'INVALID_OPERATION_TRANSITION',
          `Observed Operation ${existing.id} has an unknown outcome and requires reconciliation before ${nextState}.`,
        );
      }
      return;
    }
    assertOperationStateTransition(existing.state, nextState);
  }

  private writeObservedOperation(
    input: RecordObservedOperationRecord,
    context: ObservedOperationContext,
    sandboxResourceId: string | null,
    now: string,
  ): boolean {
    const existing = context.existingById ?? context.existingByKey;
    if (!existing) {
      insertObservedOperation(this.db, input, context, sandboxResourceId, now);
      return true;
    }
    return updateObservedOperation(this.db, existing, input, context, sandboxResourceId, now);
  }
}

function resolveObservedAttemptEpoch(
  run: RunRow,
  input: RecordObservedOperationRecord,
): number {
  const attemptEpoch = input.fence?.epoch
    ?? input.attemptEpoch
    ?? Number(run.current_attempt_epoch ?? 0);
  if (!Number.isSafeInteger(attemptEpoch) || attemptEpoch < 0) {
    throw new OperationValidationError('Observed operation attemptEpoch must be a non-negative integer.');
  }
  return attemptEpoch;
}

function findExistingObservedOperation(
  input: RecordObservedOperationRecord,
  context: ObservedOperationContext,
): OperationRow | undefined {
  const { existingByKey, existingById } = context;
  if (existingByKey) {
    if (existingByKey.observation_mode !== 'observed') {
      throw new OperationIdempotencyConflictError(
        `Operation key ${input.operationKey} already identifies a managed operation.`,
      );
    }
    if (existingByKey.id !== input.operationId) {
      throw new OperationIdempotencyConflictError(
        `Observed operation key ${input.operationKey} is bound to ${existingByKey.id}.`,
      );
    }
  }
  if (existingById) {
    if (existingById.run_id !== input.runId || existingById.operation_key !== input.operationKey) {
      throw new OperationIdempotencyConflictError(
        `Observed operation ${input.operationId} is already bound to another run or key.`,
      );
    }
    if (existingById.observation_mode !== 'observed') {
      throw new OperationIdempotencyConflictError(
        `Operation ${input.operationId} already identifies a managed operation.`,
      );
    }
    return existingById;
  }
  return existingByKey;
}

function assertObservedOperationMetadata(
  existing: OperationRow,
  input: RecordObservedOperationRecord,
  sandboxResourceId: string | null,
): void {
  if (existing.canonical_input_digest !== input.canonicalInputDigest) {
    throw new OperationIdempotencyConflictError(
      `Observed operation ${input.operationId} cannot change its canonical input digest.`,
    );
  }
  if (existing.result_ref && input.resultRef && existing.result_ref !== input.resultRef) {
    throw new OperationIdempotencyConflictError(
      `Observed operation ${input.operationId} cannot change its result reference.`,
    );
  }
  if (
    existing.provider_identity
    && input.providerIdentity
    && existing.provider_identity !== input.providerIdentity
  ) {
    throw new OperationIdempotencyConflictError(
      `Observed operation ${input.operationId} cannot change its provider identity.`,
    );
  }
  if (
    existing.sandbox_resource_id
    && sandboxResourceId
    && existing.sandbox_resource_id !== sandboxResourceId
  ) {
    throw new OperationIdempotencyConflictError(
      `Observed operation ${input.operationId} cannot change its sandbox resource binding.`,
    );
  }
}

function assertObservedOperationAttempt(
  existing: OperationRow,
  input: RecordObservedOperationRecord,
  context: ObservedOperationContext,
): void {
  if (context.managed) {
    if (!context.attemptId || Number(existing.attempt_epoch) !== context.attemptEpoch) {
      throw new LeaseLostError('stale_observed_operation_attempt');
    }
    if (existing.attempt_id && existing.attempt_id !== context.attemptId) {
      throw new LeaseLostError('observation_binding_mismatch');
    }
    return;
  }
  if (input.attemptEpoch !== undefined && Number(existing.attempt_epoch) !== context.attemptEpoch) {
    throw new LeaseLostError('stale_observed_operation_attempt');
  }
}

function observedOperationChanged(
  existing: OperationRow,
  input: RecordObservedOperationRecord,
  context: ObservedOperationContext,
  sandboxResourceId: string | null,
): boolean {
  if (existing.state !== input.state) return true;
  if (!existing.provider_identity && input.providerIdentity) return true;
  if (!existing.result_ref && input.resultRef) return true;
  if (!existing.sandbox_resource_id && sandboxResourceId) return true;
  return Boolean(context.managed && !existing.attempt_id);
}

function updateObservedOperation(
  db: DatabaseSync,
  existing: OperationRow,
  input: RecordObservedOperationRecord,
  context: ObservedOperationContext,
  sandboxResourceId: string | null,
  now: string,
): boolean {
  if (!observedOperationChanged(existing, input, context, sandboxResourceId)) return false;
  db.prepare(`
    UPDATE tool_operations
    SET state = ?, updated_at = ?,
        attempt_id = COALESCE(attempt_id, ?),
        attempt_epoch = ?,
        provider_identity = COALESCE(?, provider_identity),
        result_ref = COALESCE(?, result_ref),
        sandbox_resource_id = COALESCE(sandbox_resource_id, ?)
    WHERE id = ? AND observation_mode = 'observed'
  `).run(
    input.state,
    now,
    context.attemptId,
    context.attemptEpoch,
    input.providerIdentity ?? null,
    input.resultRef ?? null,
    sandboxResourceId,
    input.operationId,
  );
  return true;
}

function insertObservedOperation(
  db: DatabaseSync,
  input: RecordObservedOperationRecord,
  context: ObservedOperationContext,
  sandboxResourceId: string | null,
  now: string,
): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
      capability_id, schema_digest, policy_digest, effect_class, execution_id,
      provider_identity, state, approval_id, result_ref, observation_mode,
      sandbox_resource_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, ?, 'observed', ?, ?, ?)
  `).run(
    input.operationId,
    input.runId,
    context.attemptId,
    context.attemptEpoch,
    input.operationKey,
    input.canonicalInputDigest,
    input.providerIdentity ?? null,
    input.state,
    input.resultRef ?? null,
    sandboxResourceId,
    now,
    now,
  );
}
