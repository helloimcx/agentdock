import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  OperationId,
  RunId,
  UsageReservation,
} from '@cc/superai-contracts';
import {
  ExecutionAuthorityError,
  LeaseLostError,
  type RunFence,
} from './run-contracts.js';
import {
  assertActiveRunFence,
  assertRunDispatchable,
} from './operation-store-records.js';

interface UsageReservationRow {
  id: string;
  run_id: string;
  operation_id: string | null;
  request_key: string;
  state: string;
  unit: string | null;
  units: number | null;
  amount: number | null;
  reserved_units: number | null;
  reserved_amount: number | null;
  unknown_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface UsageBudgetGuard {
  readonly unit: string;
  readonly maxUnits?: number;
  readonly maxAmount?: number;
  readonly requestKeyPrefix?: string;
}

export interface ReserveUsageRecord {
  readonly fence: RunFence;
  readonly requestKey: string;
  readonly operationId?: OperationId;
  readonly unit?: string;
  readonly reservedUnits?: number;
  readonly reservedAmount?: number;
  readonly budget?: UsageBudgetGuard;
  readonly now: string;
}

export interface SettleKnownUsageRecord {
  readonly fence: RunFence;
  readonly requestKey: string;
  readonly unit?: string;
  readonly units: number;
  readonly amount?: number;
  readonly now: string;
}

export interface SettleUnknownUsageRecord {
  readonly fence: RunFence;
  readonly requestKey: string;
  readonly reason: string;
  readonly now: string;
}

export interface ApplyUsageRecord {
  readonly fence: RunFence;
  readonly requestKey: string;
  readonly now: string;
}

export interface ReserveUsageResult {
  readonly reservation: UsageReservation;
  readonly deduplicated: boolean;
}

const USAGE_COLUMNS = `
  id, run_id, operation_id, request_key, state, unit, units, amount,
  reserved_units, reserved_amount, unknown_reason, created_at, updated_at
`;

export class UsageReservationError extends ExecutionAuthorityError {
  constructor(code: string, message: string, statusCode = 409) {
    super(code, message, statusCode);
    this.name = 'UsageReservationError';
  }
}

function requireBoundedText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_INVALID',
      `${label} must be a non-empty string.`,
      400,
    );
  }
  if (value.length > maxLength) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_INVALID',
      `${label} must be at most ${maxLength} characters.`,
      400,
    );
  }
  return value;
}

function optionalAmount(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_INVALID',
      `${label} must be a finite non-negative number.`,
      400,
    );
  }
  return value;
}

function mapRow(row: UsageReservationRow): UsageReservation {
  return {
    id: row.id,
    runId: row.run_id as RunId,
    ...(row.operation_id ? { operationId: row.operation_id as OperationId } : {}),
    requestKey: row.request_key,
    state: row.state as UsageReservation['state'],
    ...(row.unit !== null ? { unit: row.unit } : {}),
    ...(row.units !== null ? { units: row.units } : {}),
    ...(row.amount !== null ? { amount: row.amount } : {}),
    ...(row.reserved_units !== null ? { reservedUnits: row.reserved_units } : {}),
    ...(row.reserved_amount !== null ? { reservedAmount: row.reserved_amount } : {}),
    ...(row.unknown_reason !== null ? { unknownReason: row.unknown_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function loadUsageReservation(
  db: DatabaseSync,
  requestKey: string,
): UsageReservation | undefined {
  const row = db.prepare(`
    SELECT ${USAGE_COLUMNS} FROM usage_reservations WHERE request_key = ?
  `).get(requestKey) as UsageReservationRow | undefined;
  return row ? mapRow(row) : undefined;
}

export function listUsageReservations(
  db: DatabaseSync,
  runId: RunId,
): readonly UsageReservation[] {
  const rows = db.prepare(`
    SELECT ${USAGE_COLUMNS}
    FROM usage_reservations
    WHERE run_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(runId) as unknown as UsageReservationRow[];
  return rows.map(mapRow);
}

function sameReservationRequest(
  existing: UsageReservation,
  input: ReserveUsageRecord,
): boolean {
  return existing.runId === input.fence.runId
    && (existing.operationId ?? null) === (input.operationId ?? null)
    && (existing.unit ?? null) === (input.unit ?? null)
    && (existing.reservedUnits ?? null) === (input.reservedUnits ?? null)
    && (existing.reservedAmount ?? null) === (input.reservedAmount ?? null);
}

function committedUsage(
  db: DatabaseSync,
  input: ReserveUsageRecord,
): { readonly units: number; readonly amount: number } {
  const budget = input.budget;
  if (!budget) return { units: 0, amount: 0 };
  const unit = requireBoundedText(budget.unit, 'budget.unit', 128);
  const prefix = budget.requestKeyPrefix === undefined
    ? null
    : `${requireBoundedText(budget.requestKeyPrefix, 'budget.requestKeyPrefix', 256)}%`;
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE
        WHEN state IN ('known', 'applied') THEN COALESCE(units, reserved_units, 0)
        ELSE COALESCE(reserved_units, units, 0)
      END), 0) AS units,
      COALESCE(SUM(CASE
        WHEN state IN ('known', 'applied') THEN COALESCE(amount, reserved_amount, 0)
        ELSE COALESCE(reserved_amount, amount, 0)
      END), 0) AS amount
    FROM usage_reservations
    WHERE run_id = ? AND unit = ? AND (? IS NULL OR request_key LIKE ?)
  `).get(input.fence.runId, unit, prefix, prefix) as {
    units: number | bigint;
    amount: number | bigint;
  };
  return { units: Number(row.units), amount: Number(row.amount) };
}

function assertBudgetAllows(
  created: { readonly units: number; readonly amount: number },
  input: ReserveUsageRecord,
): void {
  const budget = input.budget;
  if (!budget) return;
  const maxUnits = optionalAmount(budget.maxUnits, 'budget.maxUnits');
  const maxAmount = optionalAmount(budget.maxAmount, 'budget.maxAmount');
  if (budget.unit !== input.unit) {
    throw new UsageReservationError(
      'USAGE_BUDGET_UNIT_MISMATCH',
      'Reservation unit must match the configured budget unit.',
      409,
    );
  }
  if (maxUnits !== undefined && created.units + (input.reservedUnits ?? 0) > maxUnits) {
    throw new UsageReservationError(
      'USAGE_BUDGET_EXCEEDED',
      'The run budget does not allow the requested unit reservation.',
      409,
    );
  }
  if (maxAmount !== undefined && created.amount + (input.reservedAmount ?? 0) > maxAmount) {
    throw new UsageReservationError(
      'USAGE_BUDGET_EXCEEDED',
      'The run budget does not allow the requested amount reservation.',
      409,
    );
  }
}

function validateReserveInput(input: ReserveUsageRecord): void {
  requireBoundedText(input.requestKey, 'requestKey', 512);
  const unit = input.unit === undefined ? undefined : requireBoundedText(input.unit, 'unit', 128);
  const reservedUnits = optionalAmount(input.reservedUnits, 'reservedUnits');
  const reservedAmount = optionalAmount(input.reservedAmount, 'reservedAmount');
  if (unit === undefined && (reservedUnits !== undefined || reservedAmount !== undefined)) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_INVALID',
      'A unit is required when reserving usage or cost.',
      400,
    );
  }
  if (input.budget) {
    if (unit === undefined) {
      throw new UsageReservationError(
        'USAGE_RESERVATION_INVALID',
        'A unit is required with a budget guard.',
        400,
      );
    }
    requireBoundedText(input.budget.unit, 'budget.unit', 128);
    optionalAmount(input.budget.maxUnits, 'budget.maxUnits');
    optionalAmount(input.budget.maxAmount, 'budget.maxAmount');
    if (input.budget.requestKeyPrefix !== undefined) {
      requireBoundedText(input.budget.requestKeyPrefix, 'budget.requestKeyPrefix', 256);
    }
  }
}

export function reserveUsageInTransaction(
  db: DatabaseSync,
  input: ReserveUsageRecord,
): ReserveUsageResult {
  validateReserveInput(input);
  const { run } = assertActiveRunFence(db, input.fence);
  const existing = loadUsageReservation(db, input.requestKey);
  if (existing) {
    if (!sameReservationRequest(existing, input)) {
      throw new UsageReservationError(
        'USAGE_RESERVATION_CONFLICT',
        'The usage request key already binds a different reservation.',
      );
    }
    return { reservation: existing, deduplicated: true };
  }
  assertRunDispatchable(run, input.operationId);
  assertBudgetAllows(committedUsage(db, input), input);
  const id = `usage-reservation:${randomUUID()}`;
  db.prepare(`
    INSERT INTO usage_reservations (
      id, run_id, operation_id, request_key, state, unit, units, amount,
      reserved_units, reserved_amount, unknown_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, NULL, ?, ?)
  `).run(
    id,
    input.fence.runId,
    input.operationId ?? null,
    input.requestKey,
    input.unit ?? null,
    input.reservedUnits ?? null,
    input.reservedAmount ?? null,
    input.now,
    input.now,
  );
  const reservation = loadUsageReservation(db, input.requestKey);
  if (!reservation) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_PERSISTENCE_FAILED',
      'Usage reservation was not persisted.',
      500,
    );
  }
  return { reservation, deduplicated: false };
}

function loadFencedReservation(
  db: DatabaseSync,
  fence: RunFence,
  requestKey: string,
): { reservation: UsageReservation; row: UsageReservationRow } {
  assertActiveRunFence(db, fence);
  const row = db.prepare(`
    SELECT ${USAGE_COLUMNS} FROM usage_reservations WHERE request_key = ?
  `).get(requestKey) as UsageReservationRow | undefined;
  if (!row) {
    throw new UsageReservationError(
      'USAGE_RESERVATION_NOT_FOUND',
      'Usage reservation does not exist.',
      404,
    );
  }
  if (row.run_id !== fence.runId) {
    throw new LeaseLostError('usage_run_mismatch');
  }
  return { reservation: mapRow(row), row };
}

function immutableSettlement(
  reservation: UsageReservation,
  units: number,
  amount: number | undefined,
): boolean {
  return reservation.units === units && (reservation.amount ?? undefined) === amount;
}

export function settleKnownUsageInTransaction(
  db: DatabaseSync,
  input: SettleKnownUsageRecord,
): UsageReservation {
  requireBoundedText(input.requestKey, 'requestKey', 512);
  const units = optionalAmount(input.units, 'units');
  const amount = optionalAmount(input.amount, 'amount');
  if (units === undefined) {
    throw new UsageReservationError('USAGE_RESERVATION_INVALID', 'units is required.', 400);
  }
  const { reservation } = loadFencedReservation(db, input.fence, input.requestKey);
  if (input.unit !== undefined) {
    requireBoundedText(input.unit, 'unit', 128);
    if (reservation.unit !== undefined && reservation.unit !== input.unit) {
      throw new UsageReservationError(
        'USAGE_SETTLEMENT_UNIT_MISMATCH',
        'Settlement unit does not match the reservation unit.',
      );
    }
  }
  const settledAmount = amount ?? reservation.reservedAmount;
  if (reservation.state === 'known' || reservation.state === 'applied') {
    const resolvedUnit = reservation.unit ?? input.unit;
    if (immutableSettlement(reservation, units, settledAmount)
      && (input.unit === undefined || input.unit === resolvedUnit)) {
      return reservation;
    }
    throw new UsageReservationError(
      'USAGE_SETTLEMENT_CONFLICT',
      'Known usage is immutable once settled.',
    );
  }
  if (reservation.state !== 'pending') {
    throw new UsageReservationError(
      'USAGE_STATE_CONFLICT',
      `Usage reservation in state ${reservation.state} cannot be settled as known.`,
    );
  }
  db.prepare(`
    UPDATE usage_reservations
    SET state = 'known', unit = COALESCE(?, unit), units = ?, amount = ?,
        unknown_reason = NULL, updated_at = ?
    WHERE request_key = ?
  `).run(input.unit ?? null, units, settledAmount ?? null, input.now, input.requestKey);
  return loadUsageReservation(db, input.requestKey) as UsageReservation;
}

export function settleUnknownUsageInTransaction(
  db: DatabaseSync,
  input: SettleUnknownUsageRecord,
): UsageReservation {
  const reason = requireBoundedText(input.reason, 'reason', 1024);
  const { reservation } = loadFencedReservation(db, input.fence, input.requestKey);
  if (reservation.state === 'unknown') {
    if (reservation.unknownReason === reason) return reservation;
    throw new UsageReservationError(
      'USAGE_SETTLEMENT_CONFLICT',
      'Unknown usage is immutable once recorded.',
    );
  }
  if (reservation.state !== 'pending') {
    throw new UsageReservationError(
      'USAGE_STATE_CONFLICT',
      `Usage reservation in state ${reservation.state} cannot be settled as unknown.`,
    );
  }
  db.prepare(`
    UPDATE usage_reservations
    SET state = 'unknown', units = NULL, amount = NULL, unknown_reason = ?, updated_at = ?
    WHERE request_key = ?
  `).run(reason, input.now, input.requestKey);
  return loadUsageReservation(db, input.requestKey) as UsageReservation;
}

export function applyKnownUsageInTransaction(
  db: DatabaseSync,
  input: ApplyUsageRecord,
): UsageReservation {
  requireBoundedText(input.requestKey, 'requestKey', 512);
  const { reservation } = loadFencedReservation(db, input.fence, input.requestKey);
  if (reservation.state === 'applied') return reservation;
  if (reservation.state !== 'known') {
    throw new UsageReservationError(
      'USAGE_STATE_CONFLICT',
      `Usage reservation in state ${reservation.state} cannot be applied as known usage.`,
    );
  }
  db.prepare(`
    UPDATE usage_reservations SET state = 'applied', updated_at = ? WHERE request_key = ?
  `).run(input.now, input.requestKey);
  return loadUsageReservation(db, input.requestKey) as UsageReservation;
}
