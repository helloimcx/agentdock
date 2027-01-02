import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PgEffectsPort } from './effects-port.js';
import type { BudgetCreateInput, RunSpan } from '@cc/superai-contracts';

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
function rate(v: number) {
  if (!Number.isFinite(v) || v < 0 || v > 1_000_000 || Math.round(v * 1_000_000) / 1_000_000 !== v)
    throw Error('Invalid USD/million tariff.');
  return v;
}
function span(s: any): RunSpan {
  return {
    id: s.id,
    runId: s.run_id,
    parentSpanId: s.parent_span_id,
    kind: s.kind,
    name: s.name,
    status: s.status,
    startedAt: s.started_at.toISOString(),
    endedAt: s.ended_at?.toISOString() ?? null,
    durationMs: s.duration_ms === null ? null : Number(s.duration_ms),
    usageJson: s.usage_json,
    outputJson: s.output_json,
  };
}
function cost(r: any) {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    threadId: r.thread_id,
    runId: r.run_id,
    agentType: r.agent_type,
    providerId: r.provider_id,
    modelId: r.model_id,
    channelId: r.channel_id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    tokensIn: Number(r.tokens_in),
    tokensOut: Number(r.tokens_out),
    tokensCache: Number(r.tokens_cache),
    tokensTotal: Number(r.tokens_total),
    usageStatus: r.usage_status,
    costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
    costBasis: r.cost_usd === null ? 'unpriced-or-incomplete' : 'configured-estimate',
    recordedAt: r.recorded_at.toISOString(),
  };
}
export async function usageSummaryIn(c: PoolClient, workspaceId: string, threadId?: string, since?: string) {
  const r = (
    await c.query(
      `SELECT COALESCE(SUM(e.tokens_in),0) AS tokens_in,COALESCE(SUM(e.tokens_out),0) AS tokens_out,
    COALESCE(SUM(e.tokens_cache),0) AS tokens_cache,COALESCE(SUM(e.tokens_total),0) AS tokens_total,
    COALESCE(SUM(e.cost_usd),0) AS cost_usd,COUNT(*)::int AS runs,
    COUNT(*) FILTER(WHERE e.usage_status IS DISTINCT FROM 'known')::int AS incomplete_usage,
    COUNT(*) FILTER(WHERE e.cost_usd IS NULL)::int AS unpriced
    FROM runs r JOIN threads t ON t.id=r.thread_id LEFT JOIN cost_events e ON e.run_id=r.id
    WHERE t.workspace_id=$1 AND ($2::text IS NULL OR t.id=$2) AND ($3::timestamptz IS NULL OR COALESCE(e.recorded_at,r.updated_at::timestamptz)>=$3)
    AND r.status NOT IN ('queued')`,
      [workspaceId, threadId ?? null, since ?? null],
    )
  ).rows[0];
  return {
    tokensIn: Number(r.tokens_in),
    tokensOut: Number(r.tokens_out),
    tokensCache: Number(r.tokens_cache),
    tokensTotal: Number(r.tokens_total),
    costUsd: Number(r.cost_usd),
    costUsdExact: String(r.cost_usd),
    totalRuns: r.runs,
    incompleteUsageRuns: r.incomplete_usage,
    unpricedRuns: r.unpriced,
    costBasis: 'configured-estimate-subtotal' as const,
  };
}

function budgetValues(input: BudgetCreateInput) {
  if (
    !['daily', 'weekly', 'monthly'].includes(input.periodKind) ||
    !input.name.trim() ||
    input.name.length > 256 ||
    !Number.isFinite(input.limitUsd) ||
    input.limitUsd <= 0 ||
    input.limitUsd > 1e9
  )
    throw Error('Invalid budget.');
  const soft = input.softThreshold ?? 0.8,
    hard = input.hardThreshold ?? 1;
  if (!Number.isFinite(soft) || !Number.isFinite(hard) || soft <= 0 || hard < soft || hard > 1)
    throw Error('Invalid thresholds.');
  return { soft, hard };
}
export class PgObservabilityStore {
  constructor(
    private readonly store: PgEffectsPort,
    private readonly workspaceId: string,
  ) {}
  /** Explicit immutable tariff bound to the managed workspace's pinned provider revision. No provider billing lookup. */
  provisionTariff(rates: Rates) {
    const values = [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].map(rate);
    return this.store.transaction(async (c) => {
      const id = 'tariff:' + randomUUID();
      const result = await c.query(
        `INSERT INTO pg_metering_tariffs(id,workspace_id,provider_id,provider_revision,input_rate,output_rate,cache_read_rate,cache_write_rate)
        SELECT $1,workspace_id,provider_id,provider_revision,$3,$4,$5,$6 FROM runtime_config WHERE workspace_id=$2 RETURNING id`,
        [id, this.workspaceId, ...values],
      );
      if (!result.rowCount) throw Error('Managed workspace required.');
      return id;
    });
  }
  async createBudget(input: BudgetCreateInput) {
    if (
      input.workspaceId !== this.workspaceId ||
      input.scopeKind !== 'workspace' ||
      input.scopeId ||
      (input.action && input.action !== 'alert')
    )
      throw Error('Pilot supports monitor-only workspace budgets.');
    const { soft, hard } = budgetValues(input);
    return this.store.transaction(async (c) => {
      const id = input.id ?? 'budget:' + randomUUID();
      await c.query(
        "INSERT INTO budgets(id,workspace_id,name,scope_kind,period_kind,limit_usd,soft_threshold,hard_threshold,action,enabled) VALUES($1,$2,$3,'workspace',$4,$5,$6,$7,'alert',$8)",
        [
          id,
          this.workspaceId,
          input.name,
          input.periodKind,
          input.limitUsd,
          soft,
          hard,
          input.enabled !== false,
        ],
      );
      return id;
    });
  }
  trace(runId: string) {
    return this.store.transaction(async (c) => {
      const r = (
        await c.query(
          'SELECT r.* FROM runs r JOIN threads t ON t.id=r.thread_id WHERE r.id=$1 AND t.workspace_id=$2',
          [runId, this.workspaceId],
        )
      ).rows[0];
      if (!r) return undefined;
      const spans = (
        await c.query('SELECT * FROM run_spans WHERE run_id=$1 ORDER BY started_at,id', [runId])
      ).rows.map(span);
      const event = (await c.query('SELECT * FROM cost_events WHERE run_id=$1', [runId])).rows[0];
      return {
        runId,
        threadId: r.thread_id,
        status: r.status,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
        durationMs: Math.max(0, Date.parse(r.updated_at) - Date.parse(r.started_at)),
        totalSpans: spans.length,
        totalTokens: event ? Number(event.tokens_total) : undefined,
        totalCostUsd: event?.cost_usd == null ? undefined : Number(event.cost_usd),
        usageStatus: event?.usage_status ?? 'unknown',
        costBasis: event?.cost_usd == null ? 'unpriced-or-incomplete' : 'configured-estimate',
        spans,
      };
    }, 'snapshot');
  }
  events(limit = 50, offset = 0, runId?: string, threadId?: string) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 100000
    )
      throw Error('Invalid event page.');
    return this.store.transaction(async (c) => {
      const where =
        'WHERE workspace_id=$1 AND ($2::text IS NULL OR run_id=$2) AND ($3::text IS NULL OR thread_id=$3)';
      const params = [this.workspaceId, runId ?? null, threadId ?? null];
      const total = (await c.query('SELECT count(*)::int AS n FROM cost_events ' + where, params)).rows[0].n;
      const rows = (
        await c.query(
          'SELECT * FROM cost_events ' + where + ' ORDER BY recorded_at DESC,id LIMIT $4 OFFSET $5',
          [...params, limit, offset],
        )
      ).rows.map(cost);
      return { events: rows, total };
    }, 'snapshot');
  }
  summary() {
    return this.store.transaction((c) => usageSummaryIn(c, this.workspaceId), 'snapshot');
  }
  budgets(id?: string) {
    return this.store.transaction(async (c) => {
      const rows = (
        await c.query(
          'SELECT * FROM budgets WHERE workspace_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY created_at,id',
          [this.workspaceId, id ?? null],
        )
      ).rows;
      const result = [];
      for (const b of rows) {
        const period = b.period_kind === 'daily' ? 'day' : b.period_kind === 'weekly' ? 'week' : 'month';
        const since = (
          await c.query(
            "SELECT date_trunc($1,clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS since",
            [period],
          )
        ).rows[0].since.toISOString();
        const u = await usageSummaryIn(c, this.workspaceId, undefined, since);
        const limit = Number(b.limit_usd),
          soft = Number(b.soft_threshold),
          hard = Number(b.hard_threshold);
        const thresholds = (
          await c.query(
            'SELECT $1::numeric >= $2::numeric*$3::numeric AS hard, $1::numeric >= $2::numeric*$4::numeric AS soft',
            [u.costUsdExact, b.limit_usd, b.hard_threshold, b.soft_threshold],
          )
        ).rows[0];
        const status = !b.enabled
          ? 'disabled'
          : thresholds.hard
            ? 'hard_exceeded'
            : thresholds.soft
              ? 'soft_warning'
              : u.unpricedRuns
                ? 'incomplete'
                : 'normal';
        result.push({
          id: b.id,
          workspaceId: b.workspace_id,
          name: b.name,
          scopeKind: 'workspace',
          periodKind: b.period_kind,
          limitUsd: limit,
          softThreshold: soft,
          hardThreshold: hard,
          action: 'alert',
          enabled: b.enabled,
          currentSpendUsd: u.costUsd,
          unpricedRuns: u.unpricedRuns,
          costBasis: u.costBasis,
          status,
          createdAt: b.created_at.toISOString(),
          updatedAt: b.updated_at.toISOString(),
          periodStart: since,
          monitorOnly: true,
        });
      }
      return result;
    }, 'snapshot');
  }
}
