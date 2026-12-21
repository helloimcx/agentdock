import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type {
  RunId,
  RunRelationship,
  RunRelationshipState,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  canonicalJson,
  ExecutionAuthorityError,
  ExecutionSchemaError,
} from '../execution/run-contracts.js';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export class OrchestrationError extends ExecutionAuthorityError {
  constructor(code: string, message: string, statusCode = 409) {
    super(code, message, statusCode);
    this.name = 'OrchestrationError';
  }
}

export interface RunRelationshipRow {
  id: string;
  parent_run_id: string;
  child_run_id: string;
  request_key: string;
  depth: number | bigint;
  fanout_index: number | bigint;
  state: string;
  allowed_capabilities_json: string;
  parent_capabilities_digest: string;
  input_contract_digest: string;
  output_contract_digest: string | null;
  acceptance_rule: string;
  write_access: number | bigint;
  serialization: string;
  workspace_branch: string | null;
  merge_policy: string;
  budget_reservation_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface RunStateRow {
  id: string;
  kind: string;
  lifecycle_state: string;
  cancel_requested_at: string | null;
  current_attempt_epoch: number | bigint;
}

export interface ReconcileSettledRelationship {
  readonly relationship: RunRelationship;
  readonly parentResumed: boolean;
}

export interface ReconcileTerminalChildrenResult {
  readonly settled: readonly ReconcileSettledRelationship[];
  readonly failed: readonly {
    readonly childRunId: RunId;
    readonly parentRunId: RunId;
    readonly outcome: Extract<RunRelationshipState, 'completed' | 'failed' | 'canceled'>;
    readonly code: string;
    readonly message: string;
  }[];
  readonly resumedParents: readonly RunId[];
}

export const RELATIONSHIP_COLUMNS = `
  id, parent_run_id, child_run_id, request_key, depth, fanout_index, state,
  allowed_capabilities_json, parent_capabilities_digest, input_contract_digest,
  output_contract_digest, acceptance_rule, write_access, serialization,
  workspace_branch, merge_policy, budget_reservation_id, created_at, updated_at,
  completed_at
`;

export const ACTIVE_RELATIONSHIP_STATE_LIST = `
  ('pending', 'waiting', 'running', 'cancel_requested', 'blocked')
`;

export const TERMINAL_RELATIONSHIP_STATES = new Set<RunRelationshipState>([
  'completed',
  'failed',
  'canceled',
]);

export function requireDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new OrchestrationError(
      'ORCHESTRATION_INVALID',
      `${label} must be a lowercase SHA-256 digest.`,
      400,
    );
  }
  return value;
}

export function requireBoundedText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationError(
      'ORCHESTRATION_INVALID',
      `${label} must be a non-empty string.`,
      400,
    );
  }
  const text = value;
  if (text.length > maxLength) {
    throw new OrchestrationError(
      'ORCHESTRATION_INVALID',
      `${label} must be at most ${maxLength} characters.`,
      400,
    );
  }
  return text;
}

function normalizeCapabilities(value: readonly string[], label: string): readonly string[] {
  const unique = new Set<string>();
  for (const capability of value) unique.add(requireBoundedText(capability, label, 256));
  return [...unique].sort();
}

export function assertCapabilitySubset(
  allowed: readonly string[],
  parent: readonly string[],
): { readonly allowed: readonly string[]; readonly parentDigest: string } {
  const normalizedAllowed = normalizeCapabilities(allowed, 'allowedCapabilities entry');
  const normalizedParent = normalizeCapabilities(parent, 'parentCapabilities entry');
  const parentSet = new Set(normalizedParent);
  const prohibited = normalizedAllowed.filter((capability) => !parentSet.has(capability));
  if (prohibited.length > 0) {
    throw new OrchestrationError(
      'ORCHESTRATION_CAPABILITY_ESCALATION',
      `Child capabilities exceed parent policy: ${prohibited.join(', ')}.`,
      403,
    );
  }
  const parentDigest = createHash('sha256')
    .update(canonicalJson(normalizedParent))
    .digest('hex');
  return { allowed: normalizedAllowed, parentDigest };
}

function parseStringArray(value: string): readonly string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
      throw new Error('not a string array');
    }
    return parsed;
  } catch {
    throw new ExecutionSchemaError('Run relationship capabilities JSON is malformed.');
  }
}

export function mapRelationship(row: RunRelationshipRow): RunRelationship {
  return {
    id: row.id,
    parentRunId: row.parent_run_id as RunId,
    childRunId: row.child_run_id as RunId,
    requestKey: row.request_key,
    depth: Number(row.depth),
    fanoutIndex: Number(row.fanout_index),
    state: row.state as RunRelationshipState,
    allowedCapabilities: parseStringArray(row.allowed_capabilities_json),
    parentCapabilitiesDigest: row.parent_capabilities_digest,
    inputContractDigest: row.input_contract_digest,
    ...(row.output_contract_digest ? { outputContractDigest: row.output_contract_digest } : {}),
    acceptanceRule: row.acceptance_rule,
    writeAccess: Number(row.write_access) === 1,
    serialization: row.serialization as RunRelationship['serialization'],
    ...(row.workspace_branch ? { workspaceBranch: row.workspace_branch } : {}),
    mergePolicy: row.merge_policy as RunRelationship['mergePolicy'],
    ...(row.budget_reservation_id ? { budgetReservationId: row.budget_reservation_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

export function loadRelationshipByChild(
  db: DatabaseSync,
  childRunId: RunId,
): RunRelationship | undefined {
  const row = db.prepare(`
    SELECT ${RELATIONSHIP_COLUMNS} FROM run_relationships WHERE child_run_id = ?
  `).get(childRunId) as RunRelationshipRow | undefined;
  return row ? mapRelationship(row) : undefined;
}

export function loadRunState(
  db: DatabaseSync,
  runId: RunId,
): RunStateRow | undefined {
  return db.prepare(`
    SELECT id, kind, lifecycle_state, cancel_requested_at, current_attempt_epoch
    FROM runs WHERE id = ?
  `).get(runId) as RunStateRow | undefined;
}

export function terminalOutcomeForLifecycle(
  lifecycle: string,
): Extract<RunRelationshipState, 'completed' | 'failed' | 'canceled'> | undefined {
  if (lifecycle === 'completed') return 'completed';
  if (lifecycle === 'failed') return 'failed';
  if (lifecycle === 'canceled' || lifecycle === 'interrupted') return 'canceled';
  return undefined;
}

function nextEventSequence(db: DatabaseSync, runId: RunId): number {
  const row = db.prepare(`
    SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?
  `).get(runId) as { seq: number | bigint };
  return Number(row.seq) + 1;
}

export function appendParentResumeEvent(
  db: DatabaseSync,
  input: {
    readonly runId: RunId;
    readonly epoch: number;
    readonly relationshipId: string;
    readonly childRunId: RunId;
    readonly now: string;
  },
): void {
  const payload = canonicalJson({
    fromState: 'waiting_dependency',
    toState: 'queued',
    reason: 'children_settled',
    childRunId: input.childRunId,
    relationshipId: input.relationshipId,
  });
  db.prepare(`
    INSERT INTO run_events (
      id, run_id, seq, schema_version, type, attempt_epoch, operation_id,
      sandbox_resource_id, approval_id, payload_json, created_at, causation_id
    ) VALUES (?, ?, ?, 1, 'run.state_changed', ?, NULL, NULL, NULL, ?, ?, ?)
  `).run(
    `event:${randomUUID()}`,
    input.runId,
    nextEventSequence(db, input.runId),
    input.epoch > 0 ? input.epoch : null,
    payload,
    input.now,
    input.relationshipId,
  );
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'ORCHESTRATION_RECONCILIATION_FAILED';
}

export async function reconcileTerminalChildren(input: {
  readonly db: DatabaseSync;
  readonly now: () => Date;
  readonly settleChild: (input: {
    readonly childRunId: RunId;
    readonly outcome: Extract<RunRelationshipState, 'completed' | 'failed' | 'canceled'>;
    readonly reason: string;
  }) => Promise<ReconcileSettledRelationship>;
  readonly resumeParentIfReady: (
    parentRunId: RunId,
    childRunId: RunId,
    relationshipId: string,
    now: string,
  ) => boolean;
}): Promise<ReconcileTerminalChildrenResult> {
  const candidates = input.db.prepare(`
    SELECT relation.id, relation.parent_run_id, relation.child_run_id,
           relation.request_key, relation.depth, relation.fanout_index,
           relation.state, relation.allowed_capabilities_json,
           relation.parent_capabilities_digest, relation.input_contract_digest,
           relation.output_contract_digest, relation.acceptance_rule,
           relation.write_access, relation.serialization,
           relation.workspace_branch, relation.merge_policy,
           relation.budget_reservation_id, relation.created_at,
           relation.updated_at, relation.completed_at,
           child.lifecycle_state AS child_lifecycle
    FROM run_relationships relation
    JOIN runs child ON child.id = relation.child_run_id
    WHERE relation.state IN ${ACTIVE_RELATIONSHIP_STATE_LIST}
      AND child.lifecycle_state IN ('completed', 'failed', 'canceled', 'interrupted')
    ORDER BY relation.fanout_index ASC, relation.created_at ASC, relation.id ASC
  `).all() as unknown as Array<RunRelationshipRow & { child_lifecycle: string }>;
  const settled: ReconcileSettledRelationship[] = [];
  const failed: ReconcileTerminalChildrenResult['failed'][number][] = [];
  for (const row of candidates) {
    const relationship = mapRelationship(row);
    const outcome = terminalOutcomeForLifecycle(row.child_lifecycle);
    if (!outcome) continue;
    try {
      const result = await input.settleChild({
        childRunId: relationship.childRunId,
        outcome,
        reason: 'reconcile_terminal_child',
      });
      settled.push(result);
    } catch (error) {
      failed.push({
        childRunId: relationship.childRunId,
        parentRunId: relationship.parentRunId,
        outcome,
        code: errorCode(error),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const resumedParents = runInImmediateTransaction(input.db, () => {
    const now = input.now().toISOString();
    const waiting = input.db.prepare(`
      SELECT id FROM runs
      WHERE lifecycle_state = 'waiting_dependency'
        AND cancel_requested_at IS NULL
      ORDER BY updated_at ASC, id ASC
    `).all() as Array<{ id: string }>;
    const resumed: RunId[] = [];
    for (const parent of waiting) {
      const parentRunId = parent.id as RunId;
      const active = input.db.prepare(`
        SELECT 1 FROM run_relationships
        WHERE parent_run_id = ?
          AND state IN ${ACTIVE_RELATIONSHIP_STATE_LIST}
        LIMIT 1
      `).get(parentRunId);
      if (active) continue;
      const relation = input.db.prepare(`
        SELECT ${RELATIONSHIP_COLUMNS}
        FROM run_relationships
        WHERE parent_run_id = ?
          AND state IN ('completed', 'failed', 'canceled')
        ORDER BY completed_at DESC, updated_at DESC, id DESC
        LIMIT 1
      `).get(parentRunId) as RunRelationshipRow | undefined;
      if (!relation) continue;
      if (input.resumeParentIfReady(
        parentRunId,
        relation.child_run_id as RunId,
        relation.id,
        now,
      )) {
        resumed.push(parentRunId);
      }
    }
    return resumed;
  });
  return { settled, failed, resumedParents };
}
