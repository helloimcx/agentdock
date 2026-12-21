import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CanonicalRunLifecycle,
  PrincipalId,
  RunId,
  RunRelationship,
  RunRelationshipState,
  RunWorkspaceMergePolicy,
  RunWorkspaceSerialization,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  canonicalJson,
  ExecutionSchemaError,
  requireNonEmptyText,
  type RunCoordinator,
  type RunFence,
} from '../execution/run-contracts.js';
import {
  assertActiveRunFence,
  assertRunDispatchable,
} from '../execution/operation-store-records.js';
import {
  loadUsageReservation,
  reserveUsageInTransaction,
  UsageReservationError,
} from '../execution/usage-reservation-store.js';
import {
  appendParentResumeEvent,
  assertCapabilitySubset,
  loadRelationshipByChild,
  loadRunState,
  mapRelationship,
  OrchestrationError,
  reconcileTerminalChildren,
  RELATIONSHIP_COLUMNS,
  requireBoundedText,
  requireDigest,
  TERMINAL_RELATIONSHIP_STATES,
  terminalOutcomeForLifecycle,
  type ReconcileTerminalChildrenResult,
  type RunRelationshipRow,
} from './run-orchestrator-support.js';
import { settleChildBudgetInTransaction } from './run-orchestrator-budget.js';

export {
  OrchestrationError,
  type ReconcileTerminalChildrenResult,
} from './run-orchestrator-support.js';

interface SiblingRow {
  id: string;
  write_access: number | bigint;
  workspace_branch: string | null;
}

interface CreateChildRelationshipInput {
  readonly fence: RunFence;
  readonly childRunId: RunId;
  readonly requestKey: string;
  readonly allowedCapabilities: readonly string[];
  readonly parentCapabilities: readonly string[];
  readonly inputContractDigest: string;
  readonly outputContractDigest?: string;
  readonly acceptanceRule: string;
  readonly writeAccess: boolean;
  readonly serialization: RunWorkspaceSerialization;
  readonly workspaceBranch?: string;
  readonly mergePolicy: RunWorkspaceMergePolicy;
  readonly budget?: {
    readonly unit: string;
    readonly reserveUnits?: number;
    readonly reserveAmount?: number;
    readonly maxUnits?: number;
    readonly maxAmount?: number;
  };
}

interface DeferParentInput {
  readonly fence: RunFence;
  readonly childRunId: RunId;
  readonly reason?: string;
}

interface SettleChildInput {
  readonly childRunId: RunId;
  readonly outcome: Extract<RunRelationshipState, 'completed' | 'failed' | 'canceled'>;
  readonly reason?: string;
}

interface CancelSubtreeInput {
  readonly runId: RunId;
  readonly reason?: string;
  readonly requestedBy?: PrincipalId;
}

interface MergeValidationInput {
  readonly parentRunId: RunId;
  readonly childRunId: RunId;
  readonly workspaceBranch?: string;
}

export interface SqliteRunOrchestratorOptions {
  readonly coordinator: RunCoordinator;
  readonly maxDepth?: number;
  readonly maxFanout?: number;
  readonly mergeValidator?: (input: MergeValidationInput) => Promise<void> | void;
  readonly now?: () => Date;
}

function parentDepth(db: DatabaseSync, parentRunId: RunId): number {
  const row = db.prepare(`
    SELECT depth FROM run_relationships WHERE child_run_id = ?
  `).get(parentRunId) as { depth: number | bigint } | undefined;
  return row ? Number(row.depth) : 0;
}

function assertNoCycle(db: DatabaseSync, parentRunId: RunId, childRunId: RunId): void {
  if (parentRunId === childRunId) {
    throw new OrchestrationError(
      'ORCHESTRATION_CYCLE',
      'A Run cannot be its own parent.',
    );
  }
  let cursor = parentRunId;
  for (let steps = 0; steps < 100; steps += 1) {
    const row = db.prepare(`
      SELECT parent_run_id FROM run_relationships WHERE child_run_id = ?
    `).get(cursor) as { parent_run_id: string } | undefined;
    if (!row) return;
    if (row.parent_run_id === childRunId) {
      throw new OrchestrationError(
        'ORCHESTRATION_CYCLE',
        'The parent/child relationship would introduce a cycle.',
      );
    }
    cursor = row.parent_run_id as RunId;
  }
  throw new OrchestrationError('ORCHESTRATION_CYCLE', 'The Run relationship graph is too deep.');
}

function listActiveSiblings(db: DatabaseSync, parentRunId: RunId): readonly SiblingRow[] {
  return db.prepare(`
    SELECT id, write_access, workspace_branch
    FROM run_relationships
    WHERE parent_run_id = ?
      AND state IN ('pending', 'waiting', 'running', 'cancel_requested', 'blocked')
  `).all(parentRunId) as unknown as SiblingRow[];
}

function validateWorkspacePolicy(
  input: CreateChildRelationshipInput,
  siblings: readonly SiblingRow[],
  hasMergeValidator: boolean,
): void {
  if (!input.writeAccess) {
    if (input.mergePolicy !== 'none') {
      throw new OrchestrationError(
        'ORCHESTRATION_INVALID',
        'Read-only children must use mergePolicy none.',
        400,
      );
    }
    return;
  }
  if (input.mergePolicy !== 'validated_merge') {
    throw new OrchestrationError(
      'ORCHESTRATION_MERGE_POLICY_REQUIRED',
      'Write children require a validated merge policy.',
      409,
    );
  }
  if (!hasMergeValidator) {
    throw new OrchestrationError(
      'ORCHESTRATION_MERGE_VALIDATION_REQUIRED',
      'Write children require a configured merge validator before creation.',
      409,
    );
  }
  if (input.serialization !== 'serial') {
    throw new OrchestrationError(
      'ORCHESTRATION_PARALLEL_WRITES_UNSUPPORTED',
      'Parallel write children require isolated Workspace versions; use conservative serialization.',
      409,
    );
  }
  if (siblings.some((sibling) => Number(sibling.write_access) === 1)) {
    throw new OrchestrationError(
      'ORCHESTRATION_WRITE_SERIALIZATION_CONFLICT',
      'A serialized write child cannot overlap another active write child.',
      409,
    );
  }
  if (
    input.workspaceBranch
    && siblings.some((sibling) => (
      Number(sibling.write_access) === 1
      && sibling.workspace_branch === input.workspaceBranch
    ))
  ) {
    throw new OrchestrationError(
      'ORCHESTRATION_WORKSPACE_BRANCH_CONFLICT',
      'An active sibling already owns the requested Workspace branch.',
      409,
    );
  }
}

function sameRelationshipRequest(
  existing: RunRelationship,
  input: CreateChildRelationshipInput,
  normalized: {
    readonly allowed: readonly string[];
    readonly parentDigest: string;
    readonly inputDigest: string;
    readonly outputDigest?: string;
    readonly acceptanceRule: string;
    readonly workspaceBranch?: string;
  },
): boolean {
  return existing.childRunId === input.childRunId
    && canonicalJson(existing.allowedCapabilities) === canonicalJson(normalized.allowed)
    && existing.parentCapabilitiesDigest === normalized.parentDigest
    && existing.inputContractDigest === normalized.inputDigest
    && (existing.outputContractDigest ?? null) === (normalized.outputDigest ?? null)
    && existing.acceptanceRule === normalized.acceptanceRule
    && existing.writeAccess === input.writeAccess
    && existing.serialization === input.serialization
    && (existing.workspaceBranch ?? null) === (normalized.workspaceBranch ?? null)
    && existing.mergePolicy === input.mergePolicy;
}

function normalizeCreateInput(input: CreateChildRelationshipInput): {
  readonly requestKey: string;
  readonly allowed: readonly string[];
  readonly parentDigest: string;
  readonly inputDigest: string;
  readonly outputDigest?: string;
  readonly acceptanceRule: string;
  readonly workspaceBranch?: string;
} {
  const requestKey = requireBoundedText(input.requestKey, 'requestKey', 256);
  const capabilities = assertCapabilitySubset(input.allowedCapabilities, input.parentCapabilities);
  const inputDigest = requireDigest(input.inputContractDigest, 'inputContractDigest');
  const outputDigest = input.outputContractDigest === undefined
    ? undefined
    : requireDigest(input.outputContractDigest, 'outputContractDigest');
  const acceptanceRule = requireBoundedText(input.acceptanceRule, 'acceptanceRule', 2048);
  const workspaceBranch = input.workspaceBranch === undefined
    ? undefined
    : requireBoundedText(input.workspaceBranch, 'workspaceBranch', 512);
  if (input.serialization !== 'parallel' && input.serialization !== 'serial') {
    throw new OrchestrationError('ORCHESTRATION_INVALID', 'serialization is invalid.', 400);
  }
  if (input.mergePolicy !== 'none' && input.mergePolicy !== 'validated_merge') {
    throw new OrchestrationError('ORCHESTRATION_INVALID', 'mergePolicy is invalid.', 400);
  }
  return {
    requestKey,
    allowed: capabilities.allowed,
    parentDigest: capabilities.parentDigest,
    inputDigest,
    ...(outputDigest ? { outputDigest } : {}),
    acceptanceRule,
    ...(workspaceBranch ? { workspaceBranch } : {}),
  };
}

export class SqliteRunOrchestrator {
  private readonly db: DatabaseSync;
  private readonly coordinator: RunCoordinator;
  private readonly maxDepth: number;
  private readonly maxFanout: number;
  private readonly mergeValidator?: SqliteRunOrchestratorOptions['mergeValidator'];
  private readonly now: () => Date;
  private readonly inFlightSettlements = new Map<
    RunId,
    {
      readonly outcome: SettleChildInput['outcome'];
      readonly promise: Promise<{
        readonly relationship: RunRelationship;
        readonly parentResumed: boolean;
      }>;
    }
  >();

  constructor(db: DatabaseSync, options: SqliteRunOrchestratorOptions) {
    this.db = db;
    this.coordinator = options.coordinator;
    this.maxDepth = options.maxDepth ?? 4;
    this.maxFanout = options.maxFanout ?? 8;
    if (!Number.isSafeInteger(this.maxDepth) || this.maxDepth < 1) {
      throw new OrchestrationError('ORCHESTRATION_INVALID', 'maxDepth must be a positive integer.', 400);
    }
    if (!Number.isSafeInteger(this.maxFanout) || this.maxFanout < 1) {
      throw new OrchestrationError('ORCHESTRATION_INVALID', 'maxFanout must be a positive integer.', 400);
    }
    this.mergeValidator = options.mergeValidator;
    this.now = options.now ?? (() => new Date());
    this.ensureSchema();
  }

  createChildRelationship(
    input: CreateChildRelationshipInput,
  ): { readonly relationship: RunRelationship; readonly deduplicated: boolean } {
    const normalized = normalizeCreateInput(input);
    return runInImmediateTransaction(this.db, () => {
      const { run: parent } = assertActiveRunFence(this.db, input.fence);
      assertRunDispatchable(parent);
      const existingByKey = this.loadByParentAndKey(input.fence.runId, normalized.requestKey);
      if (existingByKey) {
        if (!sameRelationshipRequest(existingByKey, input, normalized)) {
          throw new OrchestrationError(
            'ORCHESTRATION_IDEMPOTENCY_CONFLICT',
            'The request key already binds a different child relationship.',
          );
        }
        this.assertExistingBudgetMatches(existingByKey, input, normalized.requestKey);
        return { relationship: existingByKey, deduplicated: true };
      }
      const child = loadRunState(this.db, input.childRunId);
      if (!child) {
        throw new OrchestrationError('ORCHESTRATION_CHILD_NOT_FOUND', 'Child Run does not exist.', 404);
      }
      if (child.kind !== 'child') {
        throw new OrchestrationError(
          'ORCHESTRATION_CHILD_KIND_INVALID',
          'Relationship targets must be admitted with kind child.',
        );
      }
      if (loadRelationshipByChild(this.db, input.childRunId)) {
        throw new OrchestrationError(
          'ORCHESTRATION_CHILD_ALREADY_BOUND',
          'Child Run already has a parent relationship.',
        );
      }
      assertNoCycle(this.db, input.fence.runId, input.childRunId);
      this.assertCaps(input.fence.runId);
      const siblings = listActiveSiblings(this.db, input.fence.runId);
      validateWorkspacePolicy(input, siblings, this.mergeValidator !== undefined);
      const now = this.now().toISOString();
      const relationshipId = `run-relationship:${randomUUID()}`;
      const budgetReservationId = this.reserveChildBudget(input, relationshipId, now);
      const fanoutIndex = this.countChildren(input.fence.runId);
      const depth = parentDepth(this.db, input.fence.runId) + 1;
      this.db.prepare(`
        INSERT INTO run_relationships (
          id, parent_run_id, child_run_id, request_key, depth, fanout_index, state,
          allowed_capabilities_json, parent_capabilities_digest, input_contract_digest,
          output_contract_digest, acceptance_rule, write_access, serialization,
          workspace_branch, merge_policy, budget_reservation_id, created_at, updated_at,
          completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        relationshipId,
        input.fence.runId,
        input.childRunId,
        normalized.requestKey,
        depth,
        fanoutIndex,
        JSON.stringify(normalized.allowed),
        normalized.parentDigest,
        normalized.inputDigest,
        normalized.outputDigest ?? null,
        normalized.acceptanceRule,
        input.writeAccess ? 1 : 0,
        input.serialization,
        normalized.workspaceBranch ?? null,
        input.mergePolicy,
        budgetReservationId ?? null,
        now,
        now,
      );
      return {
        relationship: this.getByChild(input.childRunId) as RunRelationship,
        deduplicated: false,
      };
    });
  }

  async deferParentForChildren(input: DeferParentInput): Promise<RunRelationship> {
    const relationship = this.getByChild(input.childRunId);
    if (!relationship || relationship.parentRunId !== input.fence.runId) {
      throw new OrchestrationError(
        'ORCHESTRATION_RELATIONSHIP_NOT_FOUND',
        'Child relationship does not exist for the parent fence.',
        404,
      );
    }
    if (TERMINAL_RELATIONSHIP_STATES.has(relationship.state)) {
      return this.settleTerminalDefer(input, relationship);
    }
    this.assertDeferrableRelationship(relationship);
    const parent = loadRunState(this.db, input.fence.runId);
    if (!this.parentIsWaitingForChildren(parent)) {
      await this.coordinator.releaseAttempt({
        fence: input.fence,
        expectedState: 'running',
        nextState: 'waiting_dependency',
        reason: input.reason ?? 'waiting_for_child',
        causationId: relationship.id,
        payload: {
          childRunId: input.childRunId,
          relationshipId: relationship.id,
        },
      });
    }
    const reconciled = runInImmediateTransaction(
      this.db,
      () => this.reconcileDeferredStateInTransaction(input),
    );
    if (reconciled.outcome) {
      const settled = await this.settleChild({
        childRunId: input.childRunId,
        outcome: reconciled.outcome,
        reason: input.reason ?? 'child_terminal_during_parent_defer',
      });
      return settled.relationship;
    }
    if (reconciled.relationship.state === 'cancel_requested') {
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_STATE_CONFLICT',
        'Child relationship was canceled while the parent was deferring.',
      );
    }
    return reconciled.relationship;
  }

  private assertDeferrableRelationship(relationship: RunRelationship): void {
    if (!['pending', 'running', 'waiting'].includes(relationship.state)) {
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_STATE_CONFLICT',
        `Child relationship is ${relationship.state} and cannot defer the parent.`,
      );
    }
  }

  private parentIsWaitingForChildren(
    parent: ReturnType<typeof loadRunState>,
  ): boolean {
    return parent?.lifecycle_state === 'waiting_dependency'
      && parent.cancel_requested_at === null;
  }

  private reconcileDeferredStateInTransaction(input: DeferParentInput): {
    readonly relationship: RunRelationship;
    readonly outcome: SettleChildInput['outcome'] | undefined;
  } {
    const now = this.now().toISOString();
    const current = this.requireByChild(input.childRunId);
    if (TERMINAL_RELATIONSHIP_STATES.has(current.state)) {
      const currentParent = loadRunState(this.db, input.fence.runId);
      if (currentParent?.lifecycle_state === 'waiting_dependency') {
        this.resumeParentIfReady(
          current.parentRunId,
          current.childRunId,
          current.id,
          now,
        );
      }
      return {
        relationship: this.requireByChild(input.childRunId),
        outcome: undefined,
      };
    }
    this.updateRelationshipStateInTransaction(current.id, 'waiting', now);
    const child = loadRunState(this.db, input.childRunId);
    return {
      relationship: this.requireByChild(input.childRunId),
      outcome: child ? terminalOutcomeForLifecycle(child.lifecycle_state) : undefined,
    };
  }

  private async settleTerminalDefer(
    input: DeferParentInput,
    relationship: RunRelationship,
  ): Promise<RunRelationship> {
    const child = loadRunState(this.db, input.childRunId);
    const outcome = child ? terminalOutcomeForLifecycle(child.lifecycle_state) : undefined;
    if (!outcome || outcome !== relationship.state) {
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_STATE_CONFLICT',
        `Child relationship is ${relationship.state} and does not match the child Run terminal state.`,
      );
    }
    const settled = await this.settleChild({
      childRunId: input.childRunId,
      outcome,
      reason: input.reason ?? 'child_settled_before_parent_defer',
    });
    return settled.relationship;
  }

  async settleChild(
    input: SettleChildInput,
  ): Promise<{ readonly relationship: RunRelationship; readonly parentResumed: boolean }> {
    const inFlight = this.inFlightSettlements.get(input.childRunId);
    if (inFlight) {
      if (inFlight.outcome !== input.outcome) {
        throw new OrchestrationError(
          'ORCHESTRATION_CHILD_STATE_CONFLICT',
          `Child Run is already settling as ${inFlight.outcome}, not ${input.outcome}.`,
        );
      }
      return inFlight.promise;
    }
    const settlement = this.settleChildSerialized(input);
    this.inFlightSettlements.set(input.childRunId, {
      outcome: input.outcome,
      promise: settlement,
    });
    try {
      return await settlement;
    } finally {
      if (this.inFlightSettlements.get(input.childRunId)?.promise === settlement) {
        this.inFlightSettlements.delete(input.childRunId);
      }
    }
  }

  private async settleChildSerialized(
    input: SettleChildInput,
  ): Promise<{ readonly relationship: RunRelationship; readonly parentResumed: boolean }> {
    const initial = this.getByChild(input.childRunId);
    if (!initial) {
      throw new OrchestrationError(
        'ORCHESTRATION_RELATIONSHIP_NOT_FOUND',
        'Child relationship does not exist.',
        404,
      );
    }
    if (TERMINAL_RELATIONSHIP_STATES.has(initial.state)) {
      return runInImmediateTransaction(this.db, () => this.settleChildInTransaction(input));
    }
    if (initial.state === 'cancel_requested' && input.outcome !== 'canceled') {
      throw new OrchestrationError(
        'ORCHESTRATION_CANCELLATION_CONFLICT',
        `Child relationship is cancel_requested and cannot settle as ${input.outcome}.`,
      );
    }
    if (
      input.outcome === 'completed'
      && initial.writeAccess
      && initial.mergePolicy === 'validated_merge'
      && !TERMINAL_RELATIONSHIP_STATES.has(initial.state)
    ) {
      if (initial.serialization !== 'serial') {
        throw new OrchestrationError(
          'ORCHESTRATION_PARALLEL_WRITES_UNSUPPORTED',
          'A parallel write relationship cannot settle without isolated Workspace version support.',
          409,
        );
      }
      this.assertChildTerminalForOutcome(input.childRunId, input.outcome);
      await this.validateMerge(initial);
    }
    return runInImmediateTransaction(this.db, () => this.settleChildInTransaction(input));
  }

  /**
   * Reconciles relationships whose child Run reached a terminal lifecycle
   * before the relationship settlement committed, plus parents left waiting
   * after an already-terminal relationship. Failures are returned explicitly
   * and remain retryable.
   */
  async reconcileTerminalChildren(): Promise<ReconcileTerminalChildrenResult> {
    return reconcileTerminalChildren({
      db: this.db,
      now: this.now,
      settleChild: (settlement) => this.settleChild(settlement),
      resumeParentIfReady: (parentRunId, childRunId, relationshipId, now) => (
        this.resumeParentIfReady(parentRunId, childRunId, relationshipId, now)
      ),
    });
  }

  async cancelSubtree(input: CancelSubtreeInput): Promise<readonly {
    readonly runId: RunId;
    readonly applied: boolean;
    readonly reason?: string;
  }[]> {
    requireNonEmptyText(input.runId, 'runId');
    const descendants = this.listDescendantRunIds(input.runId);
    const runIds = [input.runId, ...descendants];
    const results = [];
    for (const runId of runIds) {
      const result = await this.coordinator.requestCancellation({
        runId,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
      });
      results.push({
        runId,
        applied: result.applied,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    }
    const now = this.now().toISOString();
    runInImmediateTransaction(this.db, () => {
      const placeholders = runIds.map(() => '?').join(', ');
      this.db.prepare(`
        UPDATE run_relationships
        SET state = 'cancel_requested', updated_at = ?
        WHERE parent_run_id IN (${placeholders})
          AND state IN ('pending', 'waiting', 'running', 'blocked')
      `).run(now, ...runIds);
    });
    return results;
  }

  getByChild(childRunId: RunId): RunRelationship | undefined {
    return loadRelationshipByChild(this.db, childRunId);
  }

  listChildren(parentRunId: RunId): readonly RunRelationship[] {
    const rows = this.db.prepare(`
      SELECT ${RELATIONSHIP_COLUMNS}
      FROM run_relationships
      WHERE parent_run_id = ?
      ORDER BY fanout_index ASC, created_at ASC
    `).all(parentRunId) as unknown as RunRelationshipRow[];
    return rows.map(mapRelationship);
  }

  private settleChildInTransaction(
    input: SettleChildInput,
  ): { readonly relationship: RunRelationship; readonly parentResumed: boolean } {
    const relationship = this.requireByChild(input.childRunId);
    const child = loadRunState(this.db, input.childRunId);
    if (!child) {
      throw new OrchestrationError('ORCHESTRATION_CHILD_NOT_FOUND', 'Child Run does not exist.', 404);
    }
    const expectedLifecycles: readonly CanonicalRunLifecycle[] = input.outcome === 'canceled'
      ? ['canceled', 'interrupted']
      : [input.outcome];
    if (!expectedLifecycles.includes(child.lifecycle_state as CanonicalRunLifecycle)) {
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_NOT_TERMINAL',
        `Child Run is ${child.lifecycle_state}, not ${input.outcome}.`,
      );
    }
    if (TERMINAL_RELATIONSHIP_STATES.has(relationship.state)) {
      if (relationship.state === input.outcome) {
        const now = this.now().toISOString();
        settleChildBudgetInTransaction(this.db, {
          relationship,
          childRunId: input.childRunId,
          now,
        });
        const parentResumed = this.resumeParentIfReady(
          relationship.parentRunId,
          input.childRunId,
          relationship.id,
          now,
        );
        return {
          relationship: this.requireByChild(input.childRunId),
          parentResumed,
        };
      }
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_STATE_CONFLICT',
        `Child relationship is already ${relationship.state}.`,
      );
    }
    if (relationship.state === 'cancel_requested' && input.outcome !== 'canceled') {
      throw new OrchestrationError(
        'ORCHESTRATION_CANCELLATION_CONFLICT',
        `Child relationship is cancel_requested and cannot settle as ${input.outcome}.`,
      );
    }
    const now = this.now().toISOString();
    this.db.prepare(`
      UPDATE run_relationships
      SET state = ?, updated_at = ?, completed_at = ?
      WHERE id = ?
    `).run(input.outcome, now, now, relationship.id);
    settleChildBudgetInTransaction(this.db, {
      relationship,
      childRunId: input.childRunId,
      now,
    });
    const parentResumed = this.resumeParentIfReady(relationship.parentRunId, input.childRunId, relationship.id, now);
    return { relationship: this.requireByChild(input.childRunId), parentResumed };
  }

  private resumeParentIfReady(
    parentRunId: RunId,
    childRunId: RunId,
    relationshipId: string,
    now: string,
  ): boolean {
    const parent = loadRunState(this.db, parentRunId);
    if (
      !parent
      || parent.lifecycle_state !== 'waiting_dependency'
      || parent.cancel_requested_at !== null
    ) {
      return false;
    }
    const active = this.db.prepare(`
      SELECT 1 FROM run_relationships
      WHERE parent_run_id = ?
        AND state IN ('pending', 'waiting', 'running', 'cancel_requested', 'blocked')
      LIMIT 1
    `).get(parentRunId);
    if (active) return false;
    this.db.prepare(`
      UPDATE runs
      SET lifecycle_state = 'queued', status = 'queued', lease_owner = NULL,
          lease_expires_at = NULL, available_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, parentRunId);
    this.db.prepare(`
      UPDATE thread_submissions SET status = 'pending', updated_at = ? WHERE run_id = ?
    `).run(now, parentRunId);
    appendParentResumeEvent(this.db, {
      runId: parentRunId,
      epoch: Number(parent.current_attempt_epoch),
      relationshipId,
      childRunId,
      now,
    });
    return true;
  }

  private async validateMerge(relationship: RunRelationship): Promise<void> {
    if (!this.mergeValidator) {
      throw new OrchestrationError(
        'ORCHESTRATION_MERGE_VALIDATION_REQUIRED',
        'A configured merge validator must verify the child Workspace before completion.',
      );
    }
    try {
      await this.mergeValidator({
        parentRunId: relationship.parentRunId,
        childRunId: relationship.childRunId,
        ...(relationship.workspaceBranch ? { workspaceBranch: relationship.workspaceBranch } : {}),
      });
    } catch (error) {
      throw new OrchestrationError(
        'ORCHESTRATION_MERGE_VALIDATION_FAILED',
        error instanceof Error
          ? `Merge validation failed: ${error.message}`
          : 'Merge validation failed.',
      );
    }
  }

  private assertChildTerminalForOutcome(
    childRunId: RunId,
    outcome: SettleChildInput['outcome'],
  ): void {
    const child = loadRunState(this.db, childRunId);
    if (!child) {
      throw new OrchestrationError('ORCHESTRATION_CHILD_NOT_FOUND', 'Child Run does not exist.', 404);
    }
    const expectedLifecycles: readonly CanonicalRunLifecycle[] = outcome === 'canceled'
      ? ['canceled', 'interrupted']
      : [outcome];
    if (!expectedLifecycles.includes(child.lifecycle_state as CanonicalRunLifecycle)) {
      throw new OrchestrationError(
        'ORCHESTRATION_CHILD_NOT_TERMINAL',
        `Child Run is ${child.lifecycle_state}, not ${outcome}.`,
      );
    }
  }

  private reserveChildBudget(
    input: CreateChildRelationshipInput,
    relationshipId: string,
    now: string,
  ): string | undefined {
    if (!input.budget) return undefined;
    const prefix = `orchestration:${input.fence.runId}:`;
    const requestKey = `${prefix}${input.requestKey}`;
    if (requestKey.length > 512) {
      throw new OrchestrationError(
        'ORCHESTRATION_INVALID',
        'Child budget request key exceeds the reservation key bound.',
        400,
      );
    }
    let reserved;
    try {
      reserved = reserveUsageInTransaction(this.db, {
        fence: input.fence,
        requestKey,
        unit: input.budget.unit,
        ...(input.budget.reserveUnits !== undefined
          ? { reservedUnits: input.budget.reserveUnits }
          : {}),
        ...(input.budget.reserveAmount !== undefined
          ? { reservedAmount: input.budget.reserveAmount }
          : {}),
        budget: {
          unit: input.budget.unit,
          ...(input.budget.maxUnits !== undefined ? { maxUnits: input.budget.maxUnits } : {}),
          ...(input.budget.maxAmount !== undefined ? { maxAmount: input.budget.maxAmount } : {}),
          requestKeyPrefix: prefix,
        },
        now,
      });
    } catch (error) {
      if (error instanceof UsageReservationError) {
        throw new OrchestrationError(error.code, error.message, error.statusCode);
      }
      throw error;
    }
    if (reserved.deduplicated) {
      throw new OrchestrationError(
        'ORCHESTRATION_BUDGET_IDEMPOTENCY_CONFLICT',
        `Budget reservation for ${relationshipId} already exists.`,
      );
    }
    return reserved.reservation.id;
  }

  private assertCaps(parentRunId: RunId): void {
    const countRow = this.db.prepare(`
      SELECT COUNT(*) AS count FROM run_relationships WHERE parent_run_id = ?
    `).get(parentRunId) as { count: number | bigint };
    if (Number(countRow.count) >= this.maxFanout) {
      throw new OrchestrationError(
        'ORCHESTRATION_FANOUT_EXCEEDED',
        `Parent Run already has ${Number(countRow.count)} children (max ${this.maxFanout}).`,
      );
    }
    const depth = parentDepth(this.db, parentRunId) + 1;
    if (depth > this.maxDepth) {
      throw new OrchestrationError(
        'ORCHESTRATION_DEPTH_EXCEEDED',
        `Child depth ${depth} exceeds configured maxDepth ${this.maxDepth}.`,
      );
    }
  }

  private countChildren(parentRunId: RunId): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM run_relationships WHERE parent_run_id = ?
    `).get(parentRunId) as { count: number | bigint };
    return Number(row.count);
  }

  private loadByParentAndKey(parentRunId: RunId, requestKey: string): RunRelationship | undefined {
    const row = this.db.prepare(`
      SELECT ${RELATIONSHIP_COLUMNS}
      FROM run_relationships
      WHERE parent_run_id = ? AND request_key = ?
    `).get(parentRunId, requestKey) as RunRelationshipRow | undefined;
    return row ? mapRelationship(row) : undefined;
  }

  private requireByChild(childRunId: RunId): RunRelationship {
    const relationship = this.getByChild(childRunId);
    if (!relationship) {
      throw new OrchestrationError(
        'ORCHESTRATION_RELATIONSHIP_NOT_FOUND',
        'Child relationship does not exist.',
        404,
      );
    }
    return relationship;
  }

  private updateRelationshipState(
    relationshipId: string,
    state: Extract<RunRelationshipState, 'waiting'>,
  ): void {
    const now = this.now().toISOString();
    runInImmediateTransaction(this.db, () => {
      this.updateRelationshipStateInTransaction(relationshipId, state, now);
    });
  }

  private updateRelationshipStateInTransaction(
    relationshipId: string,
    state: Extract<RunRelationshipState, 'waiting'>,
    now: string,
  ): void {
    this.db.prepare(`
      UPDATE run_relationships
      SET state = ?, updated_at = ?
      WHERE id = ? AND state IN ('pending', 'running')
    `).run(state, now, relationshipId);
  }

  private assertExistingBudgetMatches(
    relationship: RunRelationship,
    input: CreateChildRelationshipInput,
    requestKey: string,
  ): void {
    if (!input.budget) {
      if (relationship.budgetReservationId) {
        throw new OrchestrationError(
          'ORCHESTRATION_IDEMPOTENCY_CONFLICT',
          'The existing child relationship already includes a budget reservation.',
        );
      }
      return;
    }
    if (!relationship.budgetReservationId) {
      throw new OrchestrationError(
        'ORCHESTRATION_IDEMPOTENCY_CONFLICT',
        'The existing child relationship has no budget reservation.',
      );
    }
    const prefix = `orchestration:${input.fence.runId}:`;
    const current = loadUsageReservation(this.db, `${prefix}${requestKey}`);
    if (
      !current
      || current.id !== relationship.budgetReservationId
      || (current.unit ?? null) !== input.budget.unit
      || (current.reservedUnits ?? null) !== (input.budget.reserveUnits ?? null)
      || (current.reservedAmount ?? null) !== (input.budget.reserveAmount ?? null)
    ) {
      throw new OrchestrationError(
        'ORCHESTRATION_IDEMPOTENCY_CONFLICT',
        'The existing child relationship binds a different budget reservation.',
      );
    }
  }

  listDescendantRunIds(runId: RunId): readonly RunId[] {
    const rows = this.db.prepare(`
      WITH RECURSIVE descendants(run_id) AS (
        SELECT child_run_id FROM run_relationships WHERE parent_run_id = ?
        UNION
        SELECT relation.child_run_id
        FROM run_relationships relation
        JOIN descendants ON relation.parent_run_id = descendants.run_id
      )
      SELECT run_id FROM descendants ORDER BY run_id ASC
    `).all(runId) as Array<{ run_id: string }>;
    return rows.map((row) => row.run_id as RunId);
  }

  private ensureSchema(): void {
    const table = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_relationships'",
    ).get();
    if (!table) {
      throw new ExecutionSchemaError(
        'Run orchestration requires table run_relationships; run local core migrations first.',
      );
    }
    const required = [
      'parent_capabilities_digest',
      'allowed_capabilities_json',
      'budget_reservation_id',
    ];
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(run_relationships)').all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    const missing = required.filter((column) => !columns.has(column));
    if (missing.length > 0) {
      throw new ExecutionSchemaError(
        `run_relationships is missing columns: ${missing.join(', ')}.`,
      );
    }
  }
}
