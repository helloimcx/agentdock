import type { DatabaseSync } from 'node:sqlite';
import type { RunId, RunRelationship } from '@cc/superai-contracts';
import { OrchestrationError } from './run-orchestrator-support.js';

interface BudgetReservationRow {
  readonly id: string;
  readonly run_id: string;
  readonly request_key: string;
  readonly state: string;
  readonly unit: string | null;
  readonly units: number | null;
  readonly amount: number | null;
  readonly unknown_reason: string | null;
}

interface ChildUsage {
  readonly tokens: number;
  readonly costUsd: number;
}

type BudgetResolution =
  | { readonly state: 'known'; readonly units: number; readonly amount: number }
  | { readonly state: 'unknown'; readonly reason: string };

function conflict(code: string, message: string): OrchestrationError {
  return new OrchestrationError(code, message, 409);
}

function loadReservation(
  db: DatabaseSync,
  relationship: RunRelationship,
): BudgetReservationRow | undefined {
  if (!relationship.budgetReservationId) return undefined;
  const row = db.prepare(`
    SELECT id, run_id, request_key, state, unit, units, amount, unknown_reason
    FROM usage_reservations
    WHERE id = ?
  `).get(relationship.budgetReservationId) as BudgetReservationRow | undefined;
  if (!row) {
    throw conflict(
      'ORCHESTRATION_BUDGET_RESERVATION_NOT_FOUND',
      `Child budget reservation ${relationship.budgetReservationId} does not exist.`,
    );
  }
  const expectedKey = `orchestration:${relationship.parentRunId}:${relationship.requestKey}`;
  if (row.run_id !== relationship.parentRunId || row.request_key !== expectedKey) {
    throw conflict(
      'ORCHESTRATION_BUDGET_RESERVATION_CONFLICT',
      `Child budget reservation ${row.id} does not belong to parent ${relationship.parentRunId}.`,
    );
  }
  return row;
}

function childUsage(db: DatabaseSync, childRunId: RunId): ChildUsage | string {
  const table = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cost_events'",
  ).get();
  if (!table) return 'child_usage_unknown';
  const row = db.prepare(`
    SELECT
      COUNT(*) AS event_count,
      COALESCE(SUM(CASE
        WHEN typeof(tokens_total) NOT IN ('integer', 'real')
          OR tokens_total < 0
          OR typeof(cost_usd) NOT IN ('integer', 'real')
          OR cost_usd < 0
        THEN 1 ELSE 0 END), 0) AS invalid_count,
      COALESCE(SUM(tokens_total), 0) AS tokens,
      COALESCE(SUM(cost_usd), 0) AS cost_usd
    FROM cost_events
    WHERE run_id = ?
  `).get(childRunId) as {
    event_count: number | bigint;
    invalid_count: number | bigint;
    tokens: number | bigint;
    cost_usd: number | bigint;
  };
  if (Number(row.event_count) === 0) return 'child_usage_unknown';
  if (Number(row.invalid_count) > 0) return 'child_usage_malformed';
  const tokens = Number(row.tokens);
  const costUsd = Number(row.cost_usd);
  if (!Number.isFinite(tokens) || !Number.isFinite(costUsd) || tokens < 0 || costUsd < 0) {
    return 'child_usage_malformed';
  }
  return {
    tokens,
    costUsd: Math.round(costUsd * 1_000_000_000_000) / 1_000_000_000_000,
  };
}

function resolveBudget(
  reservation: BudgetReservationRow,
  usage: ChildUsage | string,
): BudgetResolution {
  if (typeof usage === 'string') return { state: 'unknown', reason: usage };
  const unit = String(reservation.unit || '').trim().toLowerCase();
  if (unit === 'tokens' || unit === 'token') {
    return { state: 'known', units: usage.tokens, amount: usage.costUsd };
  }
  if (unit === 'usd' || unit === 'cost_usd' || unit === 'usd_cost') {
    return { state: 'known', units: usage.costUsd, amount: usage.costUsd };
  }
  if (unit === 'usd_cents' || unit === 'cents') {
    const cents = Math.round(usage.costUsd * 100 * 1_000_000_000_000) / 1_000_000_000_000;
    return { state: 'known', units: cents, amount: usage.costUsd };
  }
  return { state: 'unknown', reason: 'child_usage_unit_unsupported' };
}

function amountsEqual(left: number | null, right: number): boolean {
  return left !== null && Math.abs(left - right) <= 1e-12;
}

function assertImmutableSettlementMatches(
  reservation: BudgetReservationRow,
  resolution: BudgetResolution,
): boolean {
  if (reservation.state === 'known' || reservation.state === 'applied') {
    if (
      resolution.state === 'known'
      && reservation.units === resolution.units
      && amountsEqual(reservation.amount, resolution.amount)
    ) {
      return true;
    }
    throw conflict(
      'USAGE_SETTLEMENT_CONFLICT',
      `Child budget reservation ${reservation.id} is already settled with different known usage.`,
    );
  }
  if (reservation.state === 'unknown') {
    if (resolution.state === 'unknown' && reservation.unknown_reason === resolution.reason) {
      return true;
    }
    throw conflict(
      'USAGE_SETTLEMENT_CONFLICT',
      `Child budget reservation ${reservation.id} is already settled as unknown.`,
    );
  }
  return false;
}

function persistResolution(
  db: DatabaseSync,
  reservation: BudgetReservationRow,
  resolution: BudgetResolution,
  now: string,
): void {
  const result = resolution.state === 'known'
    ? db.prepare(`
        UPDATE usage_reservations
        SET state = 'known', units = ?, amount = ?, unknown_reason = NULL, updated_at = ?
        WHERE id = ? AND state = 'pending'
      `).run(resolution.units, resolution.amount, now, reservation.id)
    : db.prepare(`
        UPDATE usage_reservations
        SET state = 'unknown', units = NULL, amount = NULL, unknown_reason = ?, updated_at = ?
        WHERE id = ? AND state = 'pending'
      `).run(resolution.reason, now, reservation.id);
  if (result.changes !== 1) {
    throw conflict(
      'USAGE_SETTLEMENT_CONFLICT',
      `Child budget reservation ${reservation.id} changed during settlement.`,
    );
  }
}

/**
 * Settles the parent-owned budget reservation linked to a terminal child
 * relationship in the caller's immediate transaction. Known usage is recorded
 * once; missing or malformed usage becomes explicitly unknown, never zero.
 */
export function settleChildBudgetInTransaction(
  db: DatabaseSync,
  input: {
    readonly relationship: RunRelationship;
    readonly childRunId: RunId;
    readonly now: string;
  },
): void {
  const reservation = loadReservation(db, input.relationship);
  if (!reservation) return;
  const resolution = resolveBudget(
    reservation,
    childUsage(db, input.childRunId),
  );
  if (assertImmutableSettlementMatches(reservation, resolution)) return;
  persistResolution(db, reservation, resolution, input.now);
}
