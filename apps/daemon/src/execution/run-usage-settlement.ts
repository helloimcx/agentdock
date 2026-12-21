import type { DatabaseSync } from 'node:sqlite';
import type { RunId } from '@cc/superai-contracts';

export const TERMINAL_UNSETTLED_USAGE_REASON = 'run_terminal_without_usage_settlement';

export interface SettleTerminalRunUsageInput {
  readonly runId: RunId;
  readonly now: string;
}

function hasUsageReservationsTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_reservations'",
  ).get());
}

/**
 * Closes every unresolved reservation for a terminal Run inside the same
 * transaction as the Run transition. Known usage is applied once; pending
 * reservations become unknown instead of being silently treated as zero.
 */
export function settleTerminalRunUsageInTransaction(
  db: DatabaseSync,
  input: SettleTerminalRunUsageInput,
): void {
  if (!hasUsageReservationsTable(db)) return;
  db.prepare(`
    UPDATE usage_reservations
    SET state = 'applied', updated_at = ?
    WHERE run_id = ? AND state = 'known'
  `).run(input.now, input.runId);
  db.prepare(`
    UPDATE usage_reservations
    SET state = 'unknown', units = NULL, amount = NULL,
        unknown_reason = COALESCE(unknown_reason, ?), updated_at = ?
    WHERE run_id = ? AND state = 'pending'
  `).run(TERMINAL_UNSETTLED_USAGE_REASON, input.now, input.runId);
}
