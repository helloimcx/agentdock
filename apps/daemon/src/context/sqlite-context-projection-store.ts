import type { DatabaseSync } from 'node:sqlite';
import type {
  ContextProjection,
  ContextProjectionApproval,
  ContextProjectionBuildInput,
  ContextProjectionConstraint,
  ContextProjectionOmission,
  ContextProjectionOpenOperation,
  ContextProjectionSegment,
  ContextProjectionToolPair,
  RunId,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  ExecutionSchemaError,
  LeaseLostError,
  requireNonEmptyText,
  type RunFence,
} from '../execution/run-contracts.js';
import { assertActiveRunFence } from '../execution/operation-store-records.js';
import { buildContextProjection } from './context-projection.js';

interface ContextProjectionRow {
  id: string;
  run_id: string;
  attempt_id: string | null;
  source_start_seq: number | bigint;
  source_end_seq: number | bigint;
  head_event_id: string | null;
  head_seq: number | bigint;
  active_branch_id: string | null;
  model_adapter_version: string;
  workspace_version_id: string | null;
  capability_generation: string;
  policy_generation: string;
  token_budget: number | bigint;
  used_tokens: number | bigint;
  budget_exhausted: number | bigint;
  projection_digest: string;
  segments_json: string;
  omissions_json: string;
  constraints_json: string;
  approvals_json: string;
  open_operations_json: string;
  tool_pairs_json: string;
  allowed_capabilities_json: string;
  created_at: string;
}

const PROJECTION_COLUMNS = `
  id, run_id, attempt_id, source_start_seq, source_end_seq, head_event_id, head_seq,
  active_branch_id, model_adapter_version, workspace_version_id, capability_generation,
  policy_generation, token_budget, used_tokens, budget_exhausted, projection_digest,
  segments_json, omissions_json, constraints_json, approvals_json, open_operations_json,
  tool_pairs_json, allowed_capabilities_json, created_at
`;

const REQUIRED_COLUMNS = [
  'id',
  'run_id',
  'attempt_id',
  'source_start_seq',
  'source_end_seq',
  'head_event_id',
  'head_seq',
  'active_branch_id',
  'model_adapter_version',
  'workspace_version_id',
  'capability_generation',
  'policy_generation',
  'token_budget',
  'used_tokens',
  'budget_exhausted',
  'projection_digest',
  'segments_json',
  'omissions_json',
  'constraints_json',
  'approvals_json',
  'open_operations_json',
  'tool_pairs_json',
  'allowed_capabilities_json',
  'created_at',
] as const;

export interface SqliteContextProjectionServiceOptions {
  readonly now?: () => Date;
}

export interface PersistContextProjectionInput extends ContextProjectionBuildInput {
  readonly fence?: RunFence;
}

function parseJsonArray<T>(value: string, label: string): readonly T[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed as T[];
  } catch {
    throw new ExecutionSchemaError(`Context projection ${label} JSON is malformed.`);
  }
}

function mapRow(row: ContextProjectionRow): ContextProjection {
  return {
    id: row.id,
    runId: row.run_id as RunId,
    ...(row.attempt_id ? { attemptId: row.attempt_id as ContextProjection['attemptId'] } : {}),
    sourceStartSeq: Number(row.source_start_seq),
    sourceEndSeq: Number(row.source_end_seq),
    ...(row.head_event_id ? { headEventId: row.head_event_id } : {}),
    headSeq: Number(row.head_seq),
    ...(row.active_branch_id ? { activeBranchId: row.active_branch_id } : {}),
    modelAdapterVersion: row.model_adapter_version,
    ...(row.workspace_version_id
      ? { workspaceVersionId: row.workspace_version_id as ContextProjection['workspaceVersionId'] }
      : {}),
    capabilityGeneration: row.capability_generation,
    policyGeneration: row.policy_generation,
    tokenBudget: Number(row.token_budget),
    usedTokens: Number(row.used_tokens),
    budgetExhausted: Number(row.budget_exhausted) === 1,
    projectionDigest: row.projection_digest,
    segments: parseJsonArray<ContextProjectionSegment>(row.segments_json, 'segments'),
    omissions: parseJsonArray<ContextProjectionOmission>(row.omissions_json, 'omissions'),
    constraints: parseJsonArray<ContextProjectionConstraint>(row.constraints_json, 'constraints'),
    approvals: parseJsonArray<ContextProjectionApproval>(row.approvals_json, 'approvals'),
    openOperations: parseJsonArray<ContextProjectionOpenOperation>(
      row.open_operations_json,
      'open operations',
    ),
    toolPairs: parseJsonArray<ContextProjectionToolPair>(row.tool_pairs_json, 'tool pairs'),
    allowedCapabilities: parseJsonArray<string>(
      row.allowed_capabilities_json,
      'allowed capabilities',
    ),
    authority: {
      rawHistoryAuthoritative: true,
      summaryCanAuthorize: false,
      summaryCanResurrectOperation: false,
    },
    createdAt: row.created_at,
  };
}

export class SqliteContextProjectionService {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: SqliteContextProjectionServiceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.ensureSchema();
  }

  persist(input: PersistContextProjectionInput): ContextProjection {
    return runInImmediateTransaction(this.db, () => {
      const runRow = this.db.prepare(`
        SELECT kind FROM runs WHERE id = ?
      `).get(input.runId) as { kind?: string | null } | undefined;
      const managedRun = Boolean(runRow && runRow.kind && runRow.kind !== 'legacy');
      if (managedRun && !input.fence) {
        throw new LeaseLostError('context_projection_fence_required');
      }
      if (input.fence) {
        if (input.fence.runId !== input.runId) {
          throw new LeaseLostError('context_projection_run_mismatch');
        }
        if (input.attemptId && input.attemptId !== input.fence.attemptId) {
          throw new LeaseLostError('context_projection_attempt_mismatch');
        }
        assertActiveRunFence(this.db, input.fence);
      }
      const attemptId = input.fence?.attemptId ?? input.attemptId;
      const projection = buildContextProjection({
        ...input,
        ...(attemptId ? { attemptId } : {}),
        createdAt: input.createdAt ?? this.now().toISOString(),
      });
      this.insert(projection);
      return projection;
    });
  }

  getLatest(runId: RunId): ContextProjection | undefined {
    requireNonEmptyText(runId, 'runId');
    const row = this.db.prepare(`
      SELECT ${PROJECTION_COLUMNS}
      FROM context_projections
      WHERE run_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(runId) as ContextProjectionRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  getProjection(id: string): ContextProjection | undefined {
    requireNonEmptyText(id, 'id');
    const row = this.db.prepare(`
      SELECT ${PROJECTION_COLUMNS} FROM context_projections WHERE id = ?
    `).get(id) as ContextProjectionRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  listByRun(runId: RunId, limit = 20): readonly ContextProjection[] {
    requireNonEmptyText(runId, 'runId');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Context projection list limit must be between 1 and 100.');
    }
    const rows = this.db.prepare(`
      SELECT ${PROJECTION_COLUMNS}
      FROM context_projections
      WHERE run_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(runId, limit) as unknown as ContextProjectionRow[];
    return rows.map(mapRow);
  }

  private ensureSchema(): void {
    const table = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'context_projections'",
    ).get();
    if (!table) {
      throw new ExecutionSchemaError(
        'Context projection requires table context_projections; run local core migrations first.',
      );
    }
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(context_projections)').all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    const missing = REQUIRED_COLUMNS.filter((column) => !columns.has(column));
    if (missing.length > 0) {
      throw new ExecutionSchemaError(
        `Context projection table is missing columns: ${missing.join(', ')}.`,
      );
    }
  }

  private insert(projection: ContextProjection): void {
    this.db.prepare(`
      INSERT INTO context_projections (
        id, run_id, attempt_id, source_start_seq, source_end_seq, head_event_id, head_seq,
        active_branch_id, model_adapter_version, workspace_version_id, capability_generation,
        policy_generation, token_budget, used_tokens, budget_exhausted, projection_digest,
        segments_json, omissions_json, constraints_json, approvals_json, open_operations_json,
        tool_pairs_json, allowed_capabilities_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      projection.id,
      projection.runId,
      projection.attemptId ?? null,
      projection.sourceStartSeq,
      projection.sourceEndSeq,
      projection.headEventId ?? null,
      projection.headSeq,
      projection.activeBranchId ?? null,
      projection.modelAdapterVersion,
      projection.workspaceVersionId ?? null,
      projection.capabilityGeneration,
      projection.policyGeneration,
      projection.tokenBudget,
      projection.usedTokens,
      projection.budgetExhausted ? 1 : 0,
      projection.projectionDigest,
      JSON.stringify(projection.segments),
      JSON.stringify(projection.omissions),
      JSON.stringify(projection.constraints),
      JSON.stringify(projection.approvals),
      JSON.stringify(projection.openOperations),
      JSON.stringify(projection.toolPairs),
      JSON.stringify(projection.allowedCapabilities),
      projection.createdAt,
    );
  }
}
