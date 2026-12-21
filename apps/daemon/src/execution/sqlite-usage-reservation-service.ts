import type { DatabaseSync } from 'node:sqlite';
import type {
  OperationId,
  RunId,
  UsageReservation,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import { ExecutionSchemaError } from './run-contracts.js';
import {
  applyKnownUsageInTransaction,
  listUsageReservations,
  loadUsageReservation,
  reserveUsageInTransaction,
  settleKnownUsageInTransaction,
  settleUnknownUsageInTransaction,
  type ApplyUsageRecord,
  type ReserveUsageRecord,
  type ReserveUsageResult,
  type SettleKnownUsageRecord,
  type SettleUnknownUsageRecord,
  type UsageBudgetGuard,
} from './usage-reservation-store.js';

const REQUIRED_COLUMNS = [
  'id',
  'run_id',
  'operation_id',
  'request_key',
  'state',
  'unit',
  'units',
  'amount',
  'reserved_units',
  'reserved_amount',
  'unknown_reason',
  'created_at',
  'updated_at',
] as const;

interface ReserveUsageInput {
  readonly fence: ReserveUsageRecord['fence'];
  readonly requestKey: string;
  readonly operationId?: OperationId;
  readonly unit?: string;
  readonly reservedUnits?: number;
  readonly reservedAmount?: number;
  readonly budget?: UsageBudgetGuard;
}

interface SettleKnownUsageInput {
  readonly fence: SettleKnownUsageRecord['fence'];
  readonly requestKey: string;
  readonly unit?: string;
  readonly units: number;
  readonly amount?: number;
}

interface SettleUnknownUsageInput {
  readonly fence: SettleUnknownUsageRecord['fence'];
  readonly requestKey: string;
  readonly reason: string;
}

interface ApplyUsageInput {
  readonly fence: ApplyUsageRecord['fence'];
  readonly requestKey: string;
}

export class SqliteUsageReservationService {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: { readonly now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.ensureSchema();
  }

  reserve(input: ReserveUsageInput): ReserveUsageResult {
    return runInImmediateTransaction(this.db, () => reserveUsageInTransaction(this.db, {
      ...input,
      now: this.now().toISOString(),
    }));
  }

  settleKnown(input: SettleKnownUsageInput): UsageReservation {
    return runInImmediateTransaction(this.db, () => settleKnownUsageInTransaction(this.db, {
      ...input,
      now: this.now().toISOString(),
    }));
  }

  settleUnknown(input: SettleUnknownUsageInput): UsageReservation {
    return runInImmediateTransaction(this.db, () => settleUnknownUsageInTransaction(this.db, {
      ...input,
      now: this.now().toISOString(),
    }));
  }

  apply(input: ApplyUsageInput): UsageReservation {
    return runInImmediateTransaction(this.db, () => applyKnownUsageInTransaction(this.db, {
      ...input,
      now: this.now().toISOString(),
    }));
  }

  get(requestKey: string): UsageReservation | undefined {
    return loadUsageReservation(this.db, requestKey);
  }

  listByRun(runId: RunId): readonly UsageReservation[] {
    return listUsageReservations(this.db, runId);
  }

  private ensureSchema(): void {
    const table = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_reservations'",
    ).get();
    if (!table) {
      throw new ExecutionSchemaError(
        'Usage reservations require table usage_reservations; run local core migrations first.',
      );
    }
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(usage_reservations)').all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    const missing = REQUIRED_COLUMNS.filter((column) => !columns.has(column));
    if (missing.length > 0) {
      throw new ExecutionSchemaError(
        `usage_reservations is missing columns: ${missing.join(', ')}.`,
      );
    }
  }
}
