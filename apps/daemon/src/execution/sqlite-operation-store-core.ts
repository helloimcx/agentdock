import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_RUN_EVENT_PAYLOAD_LENGTH,
  type ManagedOperationState,
  type OperationId,
  type PrincipalId,
  type ToolOperation,
} from '@cc/superai-contracts';
import {
  ExecutionSchemaError,
  canonicalJson,
  type RunFence,
} from './run-contracts.js';
import {
  hasTable,
  requireColumns,
  type RunRow,
} from './sqlite-run-store-support.js';
import {
  OperationBarrierError,
  OperationIdempotencyConflictError,
  OperationStateConflictError,
  OperationValidationError,
  ReconciliationValidationError,
  computeBatchDigest,
  computeIntentDigest,
  type CommitBatchRecord,
  type OperationBatchCommitResult,
  type OperationBatchView,
  type OperationIntentPlan,
} from './operation-contracts.js';
import { resolveOperationSandboxResourceId } from './operation-sandbox-binding.js';
import {
  appendRunEvent,
  assertActiveRunFence,
  assertRunDispatchable,
  buildApprovalInsert,
  computeTurnBarrier,
  insertApprovalRow,
  loadApprovalRow,
  loadBatchRow,
  loadBatchRowByKey,
  loadIntentRow,
  loadOperationRow,
  mapBatchRow,
  mapOperationRow,
  readOperationNow,
  validateIsoTimestamp,
  type ApprovalInsertValues,
  type BatchRow,
  type IntentRow,
  type OperationRow,
} from './operation-store-support.js';

export interface SqliteOperationStoreOptions {
  readonly now?: () => string;
}

const REQUIRED_TABLES = [
  'threads',
  'runs',
  'run_attempts',
  'run_events',
  'tool_operations',
  'reconciliation_cases',
  'usage_reservations',
  'approval_requests',
  'operation_batches',
  'operation_intents',
  'operation_batch_members',
  'operation_dispatches',
] as const;

const OPERATION_COLUMNS_REQUIRED = [
  'id',
  'run_id',
  'attempt_id',
  'attempt_epoch',
  'operation_key',
  'canonical_input_digest',
  'capability_id',
  'schema_digest',
  'policy_digest',
  'effect_class',
  'execution_id',
  'provider_identity',
  'state',
  'approval_id',
  'result_ref',
  'observation_mode',
  'sandbox_resource_id',
  'created_at',
  'updated_at',
] as const;

const INTENT_COLUMNS_REQUIRED = [
  'operation_id',
  'run_id',
  'attempt_id',
  'attempt_epoch',
  'operation_key',
  'intent_digest',
  'canonical_input_digest',
  'input_ref',
  'target_ref',
  'resource_generation',
  'capability_id',
  'schema_version',
  'schema_digest',
  'policy_digest',
  'effect_class',
  'idempotency_scope',
  'execution_target',
  'supports_lookup',
  'supports_cancel',
  'approval_policy',
  'timeout_ms',
  'max_attempts',
  'approval_required',
  'created_at',
] as const;

const BATCH_COLUMNS_REQUIRED = [
  'id',
  'run_id',
  'attempt_id',
  'attempt_epoch',
  'batch_key',
  'batch_digest',
  'state',
  'blocked_by_operation_id',
  'barrier_reason',
  'created_at',
  'updated_at',
] as const;

const APPROVAL_COLUMNS_REQUIRED = [
  'id',
  'workspace_id',
  'thread_id',
  'run_id',
  'status',
  'expires_at',
  'resolved_by',
  'resolution',
  'created_at',
  'updated_at',
  'resolved_at',
  'metadata_json',
  'operation_id',
  'attempt_id',
  'attempt_epoch',
  'input_digest',
  'policy_digest',
  'approval_digest',
  'scopes_json',
] as const;

export function hasOwn<T extends object>(value: T, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OperationValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function requireBoundedText(value: unknown, label: string, maxLength: number): string {
  const text = requireNonEmpty(value, label);
  if (text.length > maxLength) {
    throw new OperationValidationError(`${label} must be at most ${maxLength} characters.`);
  }
  return text;
}

function assertDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new OperationValidationError(`${label} must be a lowercase SHA-256 digest.`);
  }
  return value;
}

export function normalizeErrors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      throw new OperationIdempotencyConflictError(error.message);
    }
    throw error;
  }
}

export function evidenceToString(evidence: Record<string, unknown>, label: string): string {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new ReconciliationValidationError(
      'RECONCILIATION_EVIDENCE_INVALID',
      `${label} evidence must be a JSON object.`,
      400,
    );
  }
  const serialized = canonicalJson(evidence);
  if (
    serialized.length > MAX_RUN_EVENT_PAYLOAD_LENGTH
    || Buffer.byteLength(serialized, 'utf8') > MAX_RUN_EVENT_PAYLOAD_LENGTH
  ) {
    throw new ReconciliationValidationError(
      'RECONCILIATION_EVIDENCE_TOO_LARGE',
      `${label} evidence exceeds the bounded size.`,
      400,
    );
  }
  return serialized;
}

export function mergeCaseEvidence(
  existing: Record<string, unknown>,
  update: Record<string, unknown> | undefined,
  action: string,
  operator: PrincipalId,
  now: string,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  const existingActions = Array.isArray(existing.actions) ? existing.actions : [];
  return {
    ...existing,
    ...(update ?? {}),
    ...extras,
    actions: [
      ...existingActions,
      { action, operator, at: now },
    ],
  };
}

function validateIntentPlanIdentity(plan: OperationIntentPlan): void {
  requireBoundedText(plan.operationId, 'operationId', 512);
  requireBoundedText(plan.operationKey, 'operationKey', 256);
  assertDigest(plan.inputDigest, 'inputDigest');
  assertDigest(plan.intentDigest, 'intentDigest');
  if (plan.capability.policyDigest && !/^[a-f0-9]{64}$/.test(plan.capability.policyDigest)) {
    throw new OperationValidationError('capability.policyDigest must be a SHA-256 digest.');
  }
  if (plan.inputRef !== undefined) requireBoundedText(plan.inputRef, 'inputRef', 2048);
  if (plan.targetRef !== undefined) requireBoundedText(plan.targetRef, 'targetRef', 1024);
  if (plan.sandboxResourceId !== undefined) {
    requireBoundedText(plan.sandboxResourceId, 'sandboxResourceId', 512);
  }
  if (
    plan.resourceGeneration !== undefined
    && (!Number.isSafeInteger(plan.resourceGeneration) || plan.resourceGeneration < 0)
  ) {
    throw new OperationValidationError('resourceGeneration must be a non-negative integer.');
  }
}

function validateIntentPlanApprovalFields(plan: OperationIntentPlan): void {
  if (plan.approvalRequired && plan.approvalExpiresAt !== undefined) {
    validateIsoTimestamp(plan.approvalExpiresAt, 'approvalExpiresAt');
  }
  if (!plan.approvalRequired && (plan.approvalExpiresAt || plan.approvalId)) {
    throw new OperationValidationError('Approval fields are forbidden when approval is not required.');
  }
  if (plan.approvalId !== undefined && plan.approvalExpiresAt === undefined) {
    throw new OperationValidationError('approvalId requires approvalExpiresAt.');
  }
}

function operationMatchesReplayBinding(
  operation: OperationRow,
  plan: OperationIntentPlan,
  fence: RunFence,
): boolean {
  return operation.run_id === fence.runId
    && operation.attempt_id === fence.attemptId
    && Number(operation.attempt_epoch) === fence.epoch
    && operation.operation_key === plan.operationKey
    && operation.canonical_input_digest === plan.inputDigest
    && (plan.sandboxResourceId === undefined
      || operation.sandbox_resource_id === plan.sandboxResourceId);
}

function intentAttemptMatchesReplayBinding(
  intentRow: IntentRow,
  plan: OperationIntentPlan,
  fence: RunFence,
): boolean {
  return intentRow.run_id === fence.runId
    && intentRow.attempt_id === fence.attemptId
    && Number(intentRow.attempt_epoch) === fence.epoch
    && intentRow.operation_key === plan.operationKey
    && intentRow.canonical_input_digest === plan.inputDigest
    && intentRow.intent_digest === plan.intentDigest;
}

function intentReferencesMatchReplayBinding(
  intentRow: IntentRow,
  plan: OperationIntentPlan,
): boolean {
  return (intentRow.input_ref ?? undefined) === (plan.inputRef ?? undefined)
    && (intentRow.target_ref ?? undefined) === (plan.targetRef ?? undefined)
    && (intentRow.resource_generation === null
      ? undefined
      : Number(intentRow.resource_generation)) === plan.resourceGeneration
    && (Number(intentRow.approval_required) === 1) === plan.approvalRequired;
}

function intentCapabilityIdentityMatchesReplayBinding(
  intentRow: IntentRow,
  capability: OperationIntentPlan['capability'],
): boolean {
  return intentRow.capability_id === capability.capabilityId
    && Number(intentRow.schema_version) === capability.schemaVersion
    && intentRow.schema_digest === capability.schemaDigest
    && intentRow.policy_digest === capability.policyDigest
    && intentRow.effect_class === capability.effectClass
    && (intentRow.idempotency_scope ?? undefined) === (capability.idempotencyScope ?? undefined)
    && intentRow.execution_target === capability.executionTarget;
}

function intentCapabilityBehaviorMatchesReplayBinding(
  intentRow: IntentRow,
  capability: OperationIntentPlan['capability'],
): boolean {
  return Number(intentRow.supports_lookup) === (capability.supportsLookup ? 1 : 0)
    && Number(intentRow.supports_cancel) === (capability.supportsCancel ? 1 : 0)
    && intentRow.approval_policy === capability.approvalPolicy
    && Number(intentRow.timeout_ms) === capability.timeoutMs
    && Number(intentRow.max_attempts) === capability.maxAttempts;
}

function intentMatchesReplayBinding(
  intentRow: IntentRow,
  plan: OperationIntentPlan,
  fence: RunFence,
): boolean {
  return intentAttemptMatchesReplayBinding(intentRow, plan, fence)
    && intentReferencesMatchReplayBinding(intentRow, plan)
    && intentCapabilityIdentityMatchesReplayBinding(intentRow, plan.capability)
    && intentCapabilityBehaviorMatchesReplayBinding(intentRow, plan.capability);
}

export class SqliteOperationStoreCore {
  protected readonly db: DatabaseSync;
  protected readonly nowFn?: () => string;

  constructor(db: DatabaseSync, options: SqliteOperationStoreOptions = {}) {
    this.db = db;
    this.nowFn = options.now;
    db.exec('PRAGMA foreign_keys = ON');
    this.ensureSchema();
  }

  protected ensureSchema(): void {
    for (const table of REQUIRED_TABLES) {
      if (!hasTable(this.db, table)) {
        throw new ExecutionSchemaError(
          `Operation ledger requires table ${table}; run local core migrations through version 4.`,
        );
      }
    }
    requireColumns(this.db, 'tool_operations', [...OPERATION_COLUMNS_REQUIRED]);
    requireColumns(this.db, 'operation_intents', [...INTENT_COLUMNS_REQUIRED]);
    requireColumns(this.db, 'operation_batches', [...BATCH_COLUMNS_REQUIRED]);
    requireColumns(this.db, 'approval_requests', [...APPROVAL_COLUMNS_REQUIRED]);
    requireColumns(this.db, 'operation_batch_members', ['batch_id', 'operation_id', 'member_index']);
    requireColumns(this.db, 'operation_dispatches', [
      'execution_id', 'operation_id', 'attempt_id', 'attempt_epoch', 'attempt_number',
      'state', 'provider_identity', 'result_ref', 'created_at', 'updated_at',
    ]);
    requireColumns(this.db, 'reconciliation_cases', [
      'id', 'run_id', 'operation_id', 'state', 'version', 'evidence_json',
      'resolved_by', 'resolution', 'created_at', 'updated_at', 'resolved_at',
    ]);
  }

  protected currentNow(): string {
    return readOperationNow(this.db, this.nowFn);
  }

  protected validateCommitBatchRecord(input: CommitBatchRecord): void {
    requireBoundedText(input.batchKey, 'batchKey', 512);
    if (!Array.isArray(input.operations) || input.operations.length === 0) {
      throw new OperationValidationError('A batch must contain at least one operation intent.');
    }
    if (input.operations.length > 256) {
      throw new OperationValidationError('A batch may contain at most 256 operation intents.');
    }
    const operationIds = new Set<string>();
    const operationKeys = new Set<string>();
    for (const plan of input.operations) {
      this.validateIntentPlan(plan, input.fence);
      if (operationIds.has(plan.operationId) || operationKeys.has(plan.operationKey)) {
        throw new OperationValidationError('A batch must not repeat operationId or operationKey.');
      }
      operationIds.add(plan.operationId);
      operationKeys.add(plan.operationKey);
    }
  }

  protected validateIntentPlan(plan: OperationIntentPlan, fence: RunFence): void {
    validateIntentPlanIdentity(plan);
    validateIntentPlanApprovalFields(plan);
    const expectedIntentDigest = computeIntentDigest({
      runId: fence.runId,
      attemptId: fence.attemptId,
      attemptEpoch: fence.epoch,
      operationKey: plan.operationKey,
      inputDigest: plan.inputDigest,
      inputRef: plan.inputRef,
      targetRef: plan.targetRef,
      resourceGeneration: plan.resourceGeneration,
      capability: plan.capability,
      approvalRequired: plan.approvalRequired,
      approvalExpiresAt: plan.approvalExpiresAt,
      approvalScopes: plan.approvalScopes,
    });
    if (plan.intentDigest !== expectedIntentDigest) {
      throw new OperationValidationError(
        'intentDigest does not match the canonical operation intent binding.',
        'OPERATION_INTENT_DIGEST_MISMATCH',
      );
    }
  }

  protected commitBatchInTransaction(input: CommitBatchRecord): OperationBatchCommitResult {
    const { run } = assertActiveRunFence(this.db, input.fence);
    const batchDigest = computeBatchDigest({
      runId: input.fence.runId,
      attemptId: input.fence.attemptId,
      attemptEpoch: input.fence.epoch,
      batchKey: input.batchKey,
      operations: input.operations.map((plan) => ({
        operationId: plan.operationId,
        intentDigest: plan.intentDigest,
      })),
    });
    const duplicate = this.resolveDuplicateOperationBatch(input, batchDigest);
    if (duplicate) return duplicate;
    const existingBatch = loadBatchRowByKey(
      this.db,
      input.fence.runId,
      input.batchKey,
    );
    if (existingBatch) {
      if (
        existingBatch.run_id !== input.fence.runId
        || existingBatch.attempt_id !== input.fence.attemptId
        || Number(existingBatch.attempt_epoch) !== input.fence.epoch
        || existingBatch.batch_key !== input.batchKey
        || existingBatch.batch_digest !== batchDigest
        || !this.batchMembershipMatches(existingBatch.id, input.operations)
      ) {
        throw new OperationIdempotencyConflictError(
          `Batch key ${input.batchKey} already binds a different canonical batch digest or member sequence.`,
        );
      }
      const view = this.loadBatchView(existingBatch);
      return { ...view, deduplicated: true };
    }
    assertRunDispatchable(run);
    const barrier = computeTurnBarrier(this.db, input.fence.runId);
    if (!barrier.allowed) throw new OperationBarrierError(barrier.blockers[0]);
    const now = this.currentNow();
    this.preflightNewBatch(input, now);
    const batchId = `batch:${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO operation_batches (
        id, run_id, attempt_id, attempt_epoch, batch_key, batch_digest, state,
        blocked_by_operation_id, barrier_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'intents_committed', NULL, NULL, ?, ?)
    `).run(
      batchId,
      run.id,
      input.fence.attemptId,
      input.fence.epoch,
      input.batchKey,
      batchDigest,
      now,
      now,
    );
    for (let index = 0; index < input.operations.length; index += 1) {
      this.insertIntentPlan(batchId, index, input.operations[index], run, input.fence, now);
    }
    const row = loadBatchRow(this.db, batchId);
    if (!row) throw new ExecutionSchemaError(`Batch ${batchId} is missing after commit.`);
    const view = this.loadBatchView(row);
    return { ...view, deduplicated: false };
  }

  private resolveDuplicateOperationBatch(
    input: CommitBatchRecord,
    batchDigest: string,
  ): OperationBatchCommitResult | undefined {
    const existing: Array<{ operation: OperationRow; batchId: string }> = [];
    for (const plan of input.operations) {
      const operation = loadOperationRow(this.db, plan.operationId);
      if (!operation) continue;
      const intentRow = loadIntentRow(this.db, plan.operationId);
      if (!intentRow) {
        throw new ExecutionSchemaError(`Operation ${plan.operationId} is missing its persisted intent.`);
      }
      this.assertReplayIntentBinding(plan, operation, intentRow, input.fence);
      const batchId = this.membershipBatchId(plan.operationId);
      if (!batchId) {
        throw new ExecutionSchemaError(`Operation ${plan.operationId} is missing its batch membership.`);
      }
      existing.push({ operation, batchId });
    }
    if (existing.length === 0) return undefined;
    if (existing.length !== input.operations.length) {
      throw new OperationIdempotencyConflictError(
        'A batch cannot mix existing operation intents with new operation intents.',
      );
    }
    const batchId = existing[0].batchId;
    if (existing.some((entry) => entry.batchId !== batchId)) {
      throw new OperationIdempotencyConflictError(
        'Operation intents already belong to different committed batches.',
      );
    }
    const row = loadBatchRow(this.db, batchId);
    if (!row) throw new ExecutionSchemaError(`Batch ${batchId} is missing after commit.`);
    if (
      row.run_id !== input.fence.runId
      || row.attempt_id !== input.fence.attemptId
      || Number(row.attempt_epoch) !== input.fence.epoch
      || row.batch_key !== input.batchKey
      || row.batch_digest !== batchDigest
      || !this.batchMembershipMatches(batchId, input.operations)
    ) {
      throw new OperationIdempotencyConflictError(
        `Batch ${batchId} already binds a different batch key, attempt binding or member sequence.`,
      );
    }
    return { ...this.loadBatchView(row), deduplicated: true };
  }

  private assertReplayIntentBinding(
    plan: OperationIntentPlan,
    operation: OperationRow,
    intentRow: IntentRow,
    fence: RunFence,
  ): void {
    const operationMatches = operationMatchesReplayBinding(operation, plan, fence);
    const intentMatches = intentMatchesReplayBinding(intentRow, plan, fence);
    if (!operationMatches || !intentMatches) {
      throw new OperationIdempotencyConflictError(
        `Operation ${plan.operationId} already binds a different canonical intent or attempt binding.`,
      );
    }
  }

  private batchMembershipMatches(
    batchId: string,
    operations: readonly OperationIntentPlan[],
  ): boolean {
    const members = this.loadBatchOperations(batchId);
    if (members.length !== operations.length) return false;
    return operations.every((plan, index) => members[index]?.id === plan.operationId);
  }

  private preflightNewBatch(input: CommitBatchRecord, now: string): void {
    const operationIds = new Set<string>();
    const operationKeys = new Set<string>();
    for (const plan of input.operations) {
      if (operationIds.has(plan.operationId) || operationKeys.has(plan.operationKey)) {
        throw new OperationValidationError('A batch must not repeat operationId or operationKey.');
      }
      operationIds.add(plan.operationId);
      operationKeys.add(plan.operationKey);
      if (loadOperationRow(this.db, plan.operationId)) {
        throw new OperationIdempotencyConflictError(
          `Operation ${plan.operationId} already exists in another batch.`,
        );
      }
      const keyRow = this.db.prepare(`
        SELECT id FROM tool_operations WHERE run_id = ? AND operation_key = ?
      `).get(input.fence.runId, plan.operationKey) as { id: string } | undefined;
      if (keyRow) {
        throw new OperationIdempotencyConflictError(
          `Operation key ${plan.operationKey} is already bound to ${keyRow.id}.`,
        );
      }
      if (plan.approvalRequired && plan.approvalExpiresAt) {
        const expiryMs = validateIsoTimestamp(plan.approvalExpiresAt, 'approvalExpiresAt');
        if (expiryMs <= Date.parse(now)) {
          throw new OperationValidationError(
            'Approval expiry must be in the future.',
            'APPROVAL_EXPIRY_INVALID',
          );
        }
      }
      if (plan.approvalId && loadApprovalRow(this.db, plan.approvalId)) {
        throw new OperationStateConflictError(
          'APPROVAL_ID_CONFLICT',
          `Approval ${plan.approvalId} already exists.`,
        );
      }
    }
  }

  private insertIntentPlan(
    batchId: string,
    memberIndex: number,
    plan: OperationIntentPlan,
    run: RunRow,
    fence: RunFence,
    now: string,
  ): void {
    const { autoApprovalId, approvalValues } = this.prepareIntentApproval(
      plan,
      run,
      fence,
      now,
    );
    const state: ManagedOperationState = plan.approvalRequired ? 'waiting_approval' : 'accepted';
    const sandboxResourceId = resolveOperationSandboxResourceId(
      this.db,
      fence.runId,
      plan.sandboxResourceId,
    );
    this.db.prepare(`
      INSERT INTO tool_operations (
        id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
        capability_id, schema_digest, policy_digest, effect_class, execution_id,
        provider_identity, state, approval_id, result_ref, observation_mode,
        sandbox_resource_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, 'managed', ?, ?, ?)
    `).run(
      plan.operationId,
      fence.runId,
      fence.attemptId,
      fence.epoch,
      plan.operationKey,
      plan.inputDigest,
      plan.capability.capabilityId,
      plan.capability.schemaDigest,
      plan.capability.policyDigest,
      plan.capability.effectClass,
      state,
      autoApprovalId ?? null,
      sandboxResourceId,
      now,
      now,
    );
    this.insertIntentRow(plan, fence, now);
    this.db.prepare(`
      INSERT INTO operation_batch_members (batch_id, operation_id, member_index)
      VALUES (?, ?, ?)
    `).run(batchId, plan.operationId, memberIndex);
    if (approvalValues) {
      insertApprovalRow(this.db, approvalValues);
      appendRunEvent(this.db, {
        runId: fence.runId,
        type: 'approval.requested',
        attemptEpoch: fence.epoch,
        operationId: plan.operationId,
        approvalId: autoApprovalId,
        payload: {
          approvalId: autoApprovalId,
          operationId: plan.operationId,
          expiresAt: plan.approvalExpiresAt,
          inputDigest: plan.inputDigest,
          policyDigest: plan.capability.policyDigest,
          effectClass: plan.capability.effectClass,
        },
        now,
      });
    }
    appendRunEvent(this.db, {
      runId: fence.runId,
      type: 'operation.intent',
      attemptEpoch: fence.epoch,
      operationId: plan.operationId,
      ...(autoApprovalId ? { approvalId: autoApprovalId } : {}),
      payload: {
        batchId,
        operationId: plan.operationId,
        operationKey: plan.operationKey,
        capabilityId: plan.capability.capabilityId,
        schemaVersion: plan.capability.schemaVersion,
        schemaDigest: plan.capability.schemaDigest,
        policyDigest: plan.capability.policyDigest,
        effectClass: plan.capability.effectClass,
        inputDigest: plan.inputDigest,
        intentDigest: plan.intentDigest,
        approvalPolicy: plan.capability.approvalPolicy,
        approvalRequired: plan.approvalRequired,
        state,
        ...(plan.inputRef ? { inputRef: plan.inputRef } : {}),
        ...(plan.targetRef ? { targetRef: plan.targetRef } : {}),
        ...(plan.resourceGeneration !== undefined
          ? { resourceGeneration: plan.resourceGeneration }
          : {}),
        ...(autoApprovalId ? { approvalId: autoApprovalId } : {}),
      },
      now,
    });
  }

  private prepareIntentApproval(
    plan: OperationIntentPlan,
    run: RunRow,
    fence: RunFence,
    now: string,
  ): {
    autoApprovalId: string | undefined;
    approvalValues: ApprovalInsertValues | undefined;
  } {
    const autoApprovalId = plan.approvalRequired && plan.approvalExpiresAt
      ? plan.approvalId ?? `approval:${randomUUID()}`
      : undefined;
    const approvalValues = autoApprovalId && plan.approvalExpiresAt
      ? buildApprovalInsert(this.db, {
          approvalId: autoApprovalId,
          run,
          operationId: plan.operationId,
          attemptId: fence.attemptId,
          attemptEpoch: fence.epoch,
          inputDigest: plan.inputDigest,
          capability: plan.capability,
          inputRef: plan.inputRef,
          targetRef: plan.targetRef,
          resourceGeneration: plan.resourceGeneration,
          expiresAt: plan.approvalExpiresAt,
          requestedBy: plan.requestedBy,
          scopes: plan.approvalScopes,
        }, now)
      : undefined;
    return { autoApprovalId, approvalValues };
  }

  private insertIntentRow(plan: OperationIntentPlan, fence: RunFence, now: string): void {
    this.db.prepare(`
      INSERT INTO operation_intents (
        operation_id, run_id, attempt_id, attempt_epoch, operation_key, intent_digest,
        canonical_input_digest, input_ref, target_ref, resource_generation, capability_id,
        schema_version, schema_digest, policy_digest, effect_class, idempotency_scope,
        execution_target, supports_lookup, supports_cancel, approval_policy, timeout_ms,
        max_attempts, approval_required, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      plan.operationId,
      fence.runId,
      fence.attemptId,
      fence.epoch,
      plan.operationKey,
      plan.intentDigest,
      plan.inputDigest,
      plan.inputRef ?? null,
      plan.targetRef ?? null,
      plan.resourceGeneration ?? null,
      plan.capability.capabilityId,
      plan.capability.schemaVersion,
      plan.capability.schemaDigest,
      plan.capability.policyDigest,
      plan.capability.effectClass,
      plan.capability.idempotencyScope ?? null,
      plan.capability.executionTarget,
      plan.capability.supportsLookup ? 1 : 0,
      plan.capability.supportsCancel ? 1 : 0,
      plan.capability.approvalPolicy,
      plan.capability.timeoutMs,
      plan.capability.maxAttempts,
      plan.approvalRequired ? 1 : 0,
      now,
    );
  }

  protected loadBatchView(row: BatchRow): OperationBatchView {
    const memberRows = this.db.prepare(`
      SELECT operation_id FROM operation_batch_members WHERE batch_id = ? ORDER BY member_index ASC
    `).all(row.id) as Array<{ operation_id: string }>;
    const operations: ToolOperation[] = [];
    for (const member of memberRows) {
      const operation = loadOperationRow(this.db, member.operation_id);
      if (!operation) {
        throw new ExecutionSchemaError(
          `Batch ${row.id} references missing operation ${member.operation_id}.`,
        );
      }
      operations.push(mapOperationRow(operation));
    }
    return { batch: mapBatchRow(row), operations };
  }

  protected loadBatchOperations(batchId: string): OperationRow[] {
    const memberRows = this.db.prepare(`
      SELECT operation_id FROM operation_batch_members WHERE batch_id = ? ORDER BY member_index ASC
    `).all(batchId) as Array<{ operation_id: string }>;
    const operations: OperationRow[] = [];
    for (const member of memberRows) {
      const row = loadOperationRow(this.db, member.operation_id);
      if (!row) throw new ExecutionSchemaError(`Missing operation ${member.operation_id} in batch ${batchId}.`);
      operations.push(row);
    }
    return operations;
  }

  protected membershipBatchId(operationId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT batch_id FROM operation_batch_members WHERE operation_id = ?
    `).get(operationId) as { batch_id: string } | undefined;
    return row?.batch_id;
  }

  protected blockerFromBatch(batch: BatchRow): {
    kind: 'operation_unknown' | 'batch_blocked';
    message: string;
    batchId: string;
    operationId?: OperationId;
  } {
    return {
      kind: batch.barrier_reason === 'operation_unknown' ? 'operation_unknown' : 'batch_blocked',
      message: `Operation batch ${batch.id} is blocked (${batch.barrier_reason ?? 'unknown'}).`,
      batchId: batch.id,
      ...(batch.blocked_by_operation_id
        ? { operationId: batch.blocked_by_operation_id as OperationId }
        : {}),
    };
  }
}
