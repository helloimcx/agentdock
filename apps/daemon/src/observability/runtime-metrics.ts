import type { DatabaseSync } from 'node:sqlite';

interface DurationSummary {
  readonly count: number;
  readonly minMs: number | null;
  readonly averageMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
}

interface UnitCostSummary {
  readonly unit: string;
  readonly knownAmount: number;
  readonly knownUnits: number;
  readonly knownReservationCount: number;
  readonly amountPerSuccessfulTask: number | null;
  readonly unitsPerSuccessfulTask: number | null;
}

interface RuntimeMetricsSnapshot {
  readonly generatedAt: string;
  readonly queue: {
    readonly admittedRuns: number;
    readonly claimedRuns: number;
    readonly duration: DurationSummary;
  };
  readonly leases: {
    readonly active: number;
    readonly expired: number;
  };
  readonly leaseLoss: {
    readonly losses: number;
    readonly claimedAttempts: number;
    readonly rate: number | null;
  };
  readonly operations: {
    readonly unknown: number;
    readonly needsReconciliation: number;
    readonly openReconciliationCases: number;
  };
  readonly parkedRuns: {
    readonly count: number;
    readonly oldestAgeMs: number | null;
  };
  readonly sandbox: {
    readonly ready: {
      readonly count: number;
      readonly readyDuration: DurationSummary;
    };
    readonly reclaimed: {
      readonly count: number;
      readonly reclaimDuration: DurationSummary;
    };
    readonly pendingReclaim: number;
    readonly unknownState: number;
    readonly orphanCount: number;
    readonly leases: {
      readonly active: number;
      readonly expired: number;
    };
  };
  readonly acceptedTasks: {
    readonly accepted: number;
    readonly completed: number;
    readonly failed: number;
    readonly canceled: number;
    readonly interrupted: number;
    readonly parked: number;
    readonly inFlight: number;
    readonly successRate: number | null;
  };
  readonly cost: {
    readonly successfulTasks: number;
    readonly knownAmountByUnit: readonly UnitCostSummary[];
    readonly unknownReservations: number;
    readonly pendingReservations: number;
    readonly unknownReservedAmount: number;
    readonly unknownReservedUnits: number;
  };
}

interface RuntimeMetricsSloPolicy {
  readonly queueDurationP95Ms: number;
  readonly maxExpiredRunLeases: number;
  readonly maxLeaseLossRate: number;
  readonly maxUnresolvedOperations: number;
  readonly maxOldestParkedRunAgeMs: number;
  readonly maxOrphanSandboxCount: number;
  readonly minAcceptedTaskSuccessRate: number;
  readonly maxUnknownUsageReservations: number;
  readonly maxCostPerSuccessfulTask: {
    readonly unit: string;
    readonly amount: number;
  };
}

type RuntimeMetricsSloStatus = 'pass' | 'fail' | 'no_data';

interface RuntimeMetricsSloResult {
  readonly id: string;
  readonly status: RuntimeMetricsSloStatus;
  readonly comparator: 'lte' | 'gte';
  readonly target: number;
  readonly observed: number | null;
  readonly unit: string;
}

export interface RuntimeMetricsReport {
  readonly snapshot: RuntimeMetricsSnapshot;
  readonly sloPolicy: RuntimeMetricsSloPolicy;
  readonly slos: readonly RuntimeMetricsSloResult[];
}

export interface RuntimeMetricsOptions {
  readonly now?: () => Date;
  readonly sloPolicy?: Partial<RuntimeMetricsSloPolicy>;
}

interface AcceptedRunRow {
  readonly lifecycle_state: string;
  readonly admitted_at: string | null;
  readonly claimed_at: string | null;
}

interface SandboxMetricRow {
  readonly desired_state: string;
  readonly observed_state: string;
  readonly claim_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly health_observed_at: string | null;
  readonly create_attempted_at: string | null;
  readonly destroy_requested_at: string | null;
  readonly destroy_attempted_at: string | null;
  readonly destroy_confirmed_at: string | null;
  readonly created_at: string;
  readonly capacity_reserved: number | bigint;
  readonly tombstone: number | bigint;
  readonly binding_run_id: string | null;
  readonly binding_run_lifecycle: string | null;
  readonly has_blockers: number | bigint;
}

interface UsageAggregateRow {
  readonly unit: string;
  readonly state: string;
  readonly reservation_count: number | bigint;
  readonly amount_count: number | bigint;
  readonly amount_sum: number | bigint;
  readonly units_count: number | bigint;
  readonly units_sum: number | bigint;
  readonly reserved_amount_sum: number | bigint;
  readonly reserved_units_sum: number | bigint;
}

const DEFAULT_SLO_POLICY: RuntimeMetricsSloPolicy = Object.freeze({
  queueDurationP95Ms: 300_000,
  maxExpiredRunLeases: 0,
  maxLeaseLossRate: 0.05,
  maxUnresolvedOperations: 0,
  maxOldestParkedRunAgeMs: 900_000,
  maxOrphanSandboxCount: 0,
  minAcceptedTaskSuccessRate: 0.95,
  maxUnknownUsageReservations: 0,
  maxCostPerSuccessfulTask: Object.freeze({ unit: 'usd', amount: 5 }),
});

const TERMINAL_RUN_LIFECYCLES = new Set(['completed', 'failed', 'canceled', 'interrupted']);
const ACCEPTED_OUTCOME_BUCKETS: Readonly<Record<string, string>> = Object.freeze({
  completed: 'completed',
  failed: 'failed',
  canceled: 'canceled',
  interrupted: 'interrupted',
  needs_reconciliation: 'parked',
});

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

function elapsedMs(
  start: string | null | undefined,
  end: string | null | undefined,
): number | null {
  const startMs = parseTimestamp(start);
  const endMs = parseTimestamp(end);
  if (startMs === null || endMs === null) return null;
  return Math.max(0, endMs - startMs);
}

function nearestRankIndex(count: number, percentile: number): number {
  return Math.max(0, Math.ceil(count * percentile) - 1);
}

function durationSummary(values: readonly number[]): DurationSummary {
  if (values.length === 0) {
    return { count: 0, minMs: null, averageMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    minMs: sorted[0],
    averageMs: sum / sorted.length,
    p50Ms: sorted[nearestRankIndex(sorted.length, 0.5)],
    p95Ms: sorted[nearestRankIndex(sorted.length, 0.95)],
    maxMs: sorted[sorted.length - 1],
  };
}

function collectAcceptedMetrics(db: DatabaseSync): Pick<RuntimeMetricsSnapshot, 'queue' | 'acceptedTasks'> {
  const rows = db.prepare(`
    SELECT r.lifecycle_state,
      (
        SELECT e.created_at FROM run_events e
        WHERE e.run_id = r.id AND e.type = 'run.admitted'
        ORDER BY e.seq ASC LIMIT 1
      ) AS admitted_at,
      (
        SELECT e.created_at FROM run_events e
        WHERE e.run_id = r.id AND e.type = 'run.claimed'
        ORDER BY e.seq ASC LIMIT 1
      ) AS claimed_at
    FROM runs r
  `).all() as unknown as AcceptedRunRow[];
  let accepted = 0;
  let claimedRuns = 0;
  const queueDurations: number[] = [];
  const outcomes = {
    completed: 0,
    failed: 0,
    canceled: 0,
    interrupted: 0,
    parked: 0,
    inFlight: 0,
  };
  for (const row of rows) {
    if (!row.admitted_at) continue;
    accepted += 1;
    if (row.claimed_at) {
      claimedRuns += 1;
      const duration = elapsedMs(row.admitted_at, row.claimed_at);
      if (duration !== null) queueDurations.push(duration);
    }
    const bucket = ACCEPTED_OUTCOME_BUCKETS[row.lifecycle_state] as keyof typeof outcomes | undefined;
    if (bucket) outcomes[bucket] += 1;
    else outcomes.inFlight += 1;
  }
  const terminal = outcomes.completed + outcomes.failed + outcomes.canceled + outcomes.interrupted;
  return {
    queue: {
      admittedRuns: accepted,
      claimedRuns,
      duration: durationSummary(queueDurations),
    },
    acceptedTasks: {
      accepted,
      ...outcomes,
      successRate: terminal > 0 ? outcomes.completed / terminal : null,
    },
  };
}

function collectLeaseMetrics(
  db: DatabaseSync,
  nowMs: number,
): Pick<RuntimeMetricsSnapshot, 'leases' | 'leaseLoss'> {
  const attempts = db.prepare(`
    SELECT lease_expires_at FROM run_attempts
    WHERE state IN ('claiming', 'active', 'running')
  `).all() as Array<{ lease_expires_at: string | null }>;
  let active = 0;
  let expired = 0;
  for (const attempt of attempts) {
    const expiry = parseTimestamp(attempt.lease_expires_at);
    if (expiry !== null && expiry > nowMs) active += 1;
    else expired += 1;
  }
  const lossRow = db.prepare(`
    SELECT COUNT(*) AS count FROM run_events
    WHERE type = 'attempt.state_changed'
      AND json_extract(payload_json, '$.toState') = 'lost'
  `).get() as { count: number | bigint };
  const claimRow = db.prepare(`
    SELECT COUNT(*) AS count FROM run_events WHERE type = 'run.claimed'
  `).get() as { count: number | bigint };
  const losses = Number(lossRow.count);
  const claimedAttempts = Number(claimRow.count);
  return {
    leases: { active, expired },
    leaseLoss: {
      losses,
      claimedAttempts,
      rate: claimedAttempts > 0 ? losses / claimedAttempts : null,
    },
  };
}

function collectOperationMetrics(db: DatabaseSync): RuntimeMetricsSnapshot['operations'] {
  const stateRows = db.prepare(`
    SELECT state, COUNT(*) AS count FROM tool_operations
    WHERE state IN ('unknown', 'needs_reconciliation')
    GROUP BY state
  `).all() as Array<{ state: string; count: number | bigint }>;
  let unknown = 0;
  let needsReconciliation = 0;
  for (const row of stateRows) {
    if (row.state === 'unknown') unknown = Number(row.count);
    if (row.state === 'needs_reconciliation') needsReconciliation = Number(row.count);
  }
  const caseRow = db.prepare(`
    SELECT COUNT(*) AS count FROM reconciliation_cases
    WHERE state IN ('open', 'in_progress')
  `).get() as { count: number | bigint };
  return { unknown, needsReconciliation, openReconciliationCases: Number(caseRow.count) };
}

function collectParkedMetrics(db: DatabaseSync, nowMs: number): RuntimeMetricsSnapshot['parkedRuns'] {
  const rows = db.prepare(`
    SELECT
      r.updated_at,
      (
        SELECT e.created_at FROM run_events e
        WHERE e.run_id = r.id AND e.type = 'run.state_changed'
          AND json_extract(e.payload_json, '$.toState') = 'needs_reconciliation'
        ORDER BY e.seq DESC LIMIT 1
      ) AS parked_at
    FROM runs r
    WHERE r.lifecycle_state = 'needs_reconciliation'
  `).all() as Array<{ updated_at: string; parked_at: string | null }>;
  let oldestMs: number | null = null;
  for (const row of rows) {
    const parkedAt = parseTimestamp(row.parked_at) ?? parseTimestamp(row.updated_at);
    if (parkedAt !== null && (oldestMs === null || parkedAt < oldestMs)) oldestMs = parkedAt;
  }
  return {
    count: rows.length,
    oldestAgeMs: rows.length > 0 && oldestMs !== null ? Math.max(0, nowMs - oldestMs) : null,
  };
}

function isOrphanSandbox(row: SandboxMetricRow, capacityReserved: boolean): boolean {
  if (!capacityReserved || !row.binding_run_id) return false;
  if (row.desired_state === 'deleted' || row.desired_state === 'unknown' || row.observed_state === 'unknown') {
    return false;
  }
  if (Number(row.has_blockers) === 1) return false;
  return row.binding_run_lifecycle === null
    || TERMINAL_RUN_LIFECYCLES.has(row.binding_run_lifecycle);
}

interface SandboxMetricsAccumulator {
  readyCount: number;
  reclaimedCount: number;
  pendingReclaim: number;
  unknownState: number;
  orphanCount: number;
  activeLeases: number;
  expiredLeases: number;
  readonly readyDurations: number[];
  readonly reclaimDurations: number[];
}

function emptySandboxAccumulator(): SandboxMetricsAccumulator {
  return {
    readyCount: 0,
    reclaimedCount: 0,
    pendingReclaim: 0,
    unknownState: 0,
    orphanCount: 0,
    activeLeases: 0,
    expiredLeases: 0,
    readyDurations: [],
    reclaimDurations: [],
  };
}

function accumulateReclaimedSandbox(
  row: SandboxMetricRow,
  acc: SandboxMetricsAccumulator,
): void {
  acc.reclaimedCount += 1;
  if (!row.destroy_confirmed_at) return;
  const duration = elapsedMs(
    row.destroy_requested_at ?? row.destroy_attempted_at ?? row.created_at,
    row.destroy_confirmed_at,
  );
  if (duration !== null) acc.reclaimDurations.push(duration);
}

function accumulateReadySandbox(
  row: SandboxMetricRow,
  acc: SandboxMetricsAccumulator,
): void {
  if (row.desired_state !== 'ready' || row.observed_state !== 'ready') return;
  acc.readyCount += 1;
  const duration = elapsedMs(row.create_attempted_at ?? row.created_at, row.health_observed_at);
  if (duration !== null) acc.readyDurations.push(duration);
}

function accumulateActiveSandbox(
  row: SandboxMetricRow,
  acc: SandboxMetricsAccumulator,
): void {
  if (row.desired_state === 'deleted') acc.pendingReclaim += 1;
  if (row.desired_state === 'unknown' || row.observed_state === 'unknown') acc.unknownState += 1;
  accumulateReadySandbox(row, acc);
  if (isOrphanSandbox(row, Number(row.capacity_reserved) === 1)) acc.orphanCount += 1;
}

function accumulateSandboxLease(
  row: SandboxMetricRow,
  nowMs: number,
  acc: SandboxMetricsAccumulator,
): void {
  if (!row.claim_owner) return;
  const expiry = parseTimestamp(row.lease_expires_at);
  if (expiry !== null && expiry > nowMs) acc.activeLeases += 1;
  else acc.expiredLeases += 1;
}

function collectSandboxMetrics(db: DatabaseSync, nowMs: number): RuntimeMetricsSnapshot['sandbox'] {
  const rows = db.prepare(`
    SELECT
      r.desired_state, r.observed_state, r.claim_owner, r.lease_expires_at,
      r.health_observed_at, r.create_attempted_at, r.destroy_requested_at,
      r.destroy_attempted_at, r.destroy_confirmed_at, r.created_at,
      r.capacity_reserved, r.tombstone, r.binding_run_id,
      run.lifecycle_state AS binding_run_lifecycle,
      CASE WHEN EXISTS (
        SELECT 1 FROM tool_operations op
        WHERE op.run_id = r.binding_run_id
          AND op.state IN (
            'proposed', 'waiting_approval', 'accepted', 'dispatching',
            'running', 'unknown', 'needs_reconciliation'
          )
      ) OR EXISTS (
        SELECT 1 FROM reconciliation_cases rc
        WHERE rc.state IN ('open', 'in_progress')
          AND (
            rc.run_id = r.binding_run_id
            OR rc.operation_id IN (
              SELECT op.id FROM tool_operations op
              WHERE op.run_id = r.binding_run_id
                AND op.state IN (
                  'proposed', 'waiting_approval', 'accepted', 'dispatching',
                  'running', 'unknown', 'needs_reconciliation'
                )
            )
          )
      ) THEN 1 ELSE 0 END AS has_blockers
    FROM sandbox_resources r
    LEFT JOIN runs run ON run.id = r.binding_run_id
  `).all() as unknown as SandboxMetricRow[];
  const acc = emptySandboxAccumulator();
  for (const row of rows) {
    if (Number(row.tombstone) === 1) accumulateReclaimedSandbox(row, acc);
    else accumulateActiveSandbox(row, acc);
    accumulateSandboxLease(row, nowMs, acc);
  }
  return {
    ready: { count: acc.readyCount, readyDuration: durationSummary(acc.readyDurations) },
    reclaimed: {
      count: acc.reclaimedCount,
      reclaimDuration: durationSummary(acc.reclaimDurations),
    },
    pendingReclaim: acc.pendingReclaim,
    unknownState: acc.unknownState,
    orphanCount: acc.orphanCount,
    leases: { active: acc.activeLeases, expired: acc.expiredLeases },
  };
}

function collectCostMetrics(db: DatabaseSync, successfulTasks: number): RuntimeMetricsSnapshot['cost'] {
  const rows = db.prepare(`
    SELECT
      COALESCE(unit, 'unspecified') AS unit,
      state,
      COUNT(*) AS reservation_count,
      COUNT(amount) AS amount_count,
      COALESCE(SUM(amount), 0) AS amount_sum,
      COUNT(units) AS units_count,
      COALESCE(SUM(units), 0) AS units_sum,
      COALESCE(SUM(reserved_amount), 0) AS reserved_amount_sum,
      COALESCE(SUM(reserved_units), 0) AS reserved_units_sum
    FROM usage_reservations
    GROUP BY COALESCE(unit, 'unspecified'), state
  `).all() as unknown as UsageAggregateRow[];
  const byUnit = new Map<string, {
    amount: number;
    amountCount: number;
    units: number;
    unitsCount: number;
    reservations: number;
  }>();
  let unknownReservations = 0;
  let pendingReservations = 0;
  let unknownReservedAmount = 0;
  let unknownReservedUnits = 0;
  for (const row of rows) {
    const count = Number(row.reservation_count);
    if (row.state === 'known' || row.state === 'applied') {
      const entry = byUnit.get(row.unit) ?? {
        amount: 0,
        amountCount: 0,
        units: 0,
        unitsCount: 0,
        reservations: 0,
      };
      entry.amount += Number(row.amount_sum);
      entry.amountCount += Number(row.amount_count);
      entry.units += Number(row.units_sum);
      entry.unitsCount += Number(row.units_count);
      entry.reservations += count;
      byUnit.set(row.unit, entry);
    } else if (row.state === 'unknown') {
      unknownReservations += count;
      unknownReservedAmount += Number(row.reserved_amount_sum);
      unknownReservedUnits += Number(row.reserved_units_sum);
    } else if (row.state === 'pending') {
      pendingReservations += count;
    }
  }
  const knownAmountByUnit: UnitCostSummary[] = [...byUnit.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([unit, entry]) => ({
      unit,
      knownAmount: entry.amount,
      knownUnits: entry.units,
      knownReservationCount: entry.reservations,
      amountPerSuccessfulTask: successfulTasks > 0 && entry.amountCount > 0
        ? entry.amount / successfulTasks
        : null,
      unitsPerSuccessfulTask: successfulTasks > 0 && entry.unitsCount > 0
        ? entry.units / successfulTasks
        : null,
    }));
  return {
    successfulTasks,
    knownAmountByUnit,
    unknownReservations,
    pendingReservations,
    unknownReservedAmount,
    unknownReservedUnits,
  };
}

function requireNonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number.`);
  }
  return value;
}

function requireRate(value: unknown, label: string): number {
  const rate = requireNonNegativeFinite(value, label);
  if (rate > 1) throw new RangeError(`${label} must be between 0 and 1.`);
  return rate;
}

function requireUnit(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RangeError('maxCostPerSuccessfulTask.unit must be a non-empty string.');
  }
  return value;
}

function resolveSloPolicy(overrides: Partial<RuntimeMetricsSloPolicy> = {}): RuntimeMetricsSloPolicy {
  const costTarget = overrides.maxCostPerSuccessfulTask ?? DEFAULT_SLO_POLICY.maxCostPerSuccessfulTask;
  return {
    queueDurationP95Ms: requireNonNegativeFinite(
      overrides.queueDurationP95Ms ?? DEFAULT_SLO_POLICY.queueDurationP95Ms,
      'queueDurationP95Ms',
    ),
    maxExpiredRunLeases: requireNonNegativeFinite(
      overrides.maxExpiredRunLeases ?? DEFAULT_SLO_POLICY.maxExpiredRunLeases,
      'maxExpiredRunLeases',
    ),
    maxLeaseLossRate: requireRate(
      overrides.maxLeaseLossRate ?? DEFAULT_SLO_POLICY.maxLeaseLossRate,
      'maxLeaseLossRate',
    ),
    maxUnresolvedOperations: requireNonNegativeFinite(
      overrides.maxUnresolvedOperations ?? DEFAULT_SLO_POLICY.maxUnresolvedOperations,
      'maxUnresolvedOperations',
    ),
    maxOldestParkedRunAgeMs: requireNonNegativeFinite(
      overrides.maxOldestParkedRunAgeMs ?? DEFAULT_SLO_POLICY.maxOldestParkedRunAgeMs,
      'maxOldestParkedRunAgeMs',
    ),
    maxOrphanSandboxCount: requireNonNegativeFinite(
      overrides.maxOrphanSandboxCount ?? DEFAULT_SLO_POLICY.maxOrphanSandboxCount,
      'maxOrphanSandboxCount',
    ),
    minAcceptedTaskSuccessRate: requireRate(
      overrides.minAcceptedTaskSuccessRate ?? DEFAULT_SLO_POLICY.minAcceptedTaskSuccessRate,
      'minAcceptedTaskSuccessRate',
    ),
    maxUnknownUsageReservations: requireNonNegativeFinite(
      overrides.maxUnknownUsageReservations ?? DEFAULT_SLO_POLICY.maxUnknownUsageReservations,
      'maxUnknownUsageReservations',
    ),
    maxCostPerSuccessfulTask: {
      unit: requireUnit(costTarget.unit),
      amount: requireNonNegativeFinite(
        costTarget.amount,
        'maxCostPerSuccessfulTask.amount',
      ),
    },
  };
}

function upperBoundSlo(
  id: string,
  unit: string,
  observed: number | null,
  target: number,
): RuntimeMetricsSloResult {
  return {
    id,
    status: observed === null ? 'no_data' : observed <= target ? 'pass' : 'fail',
    comparator: 'lte',
    target,
    observed,
    unit,
  };
}

function lowerBoundSlo(
  id: string,
  unit: string,
  observed: number | null,
  target: number,
): RuntimeMetricsSloResult {
  return {
    id,
    status: observed === null ? 'no_data' : observed >= target ? 'pass' : 'fail',
    comparator: 'gte',
    target,
    observed,
    unit,
  };
}

function evaluateSlo(
  snapshot: RuntimeMetricsSnapshot,
  policy: RuntimeMetricsSloPolicy,
): readonly RuntimeMetricsSloResult[] {
  const leaseTotal = snapshot.leases.active + snapshot.leases.expired;
  const costUnit = policy.maxCostPerSuccessfulTask.unit;
  const costSummary = snapshot.cost.knownAmountByUnit.find((entry) => entry.unit === costUnit);
  return [
    upperBoundSlo(
      'queue.duration_p95_ms',
      'ms',
      snapshot.queue.duration.p95Ms,
      policy.queueDurationP95Ms,
    ),
    upperBoundSlo(
      'leases.expired',
      'count',
      leaseTotal > 0 ? snapshot.leases.expired : null,
      policy.maxExpiredRunLeases,
    ),
    upperBoundSlo(
      'leases.loss_rate',
      'ratio',
      snapshot.leaseLoss.rate,
      policy.maxLeaseLossRate,
    ),
    upperBoundSlo(
      'operations.unresolved',
      'count',
      snapshot.operations.unknown + snapshot.operations.needsReconciliation,
      policy.maxUnresolvedOperations,
    ),
    upperBoundSlo(
      'runs.oldest_parked_age_ms',
      'ms',
      snapshot.parkedRuns.oldestAgeMs,
      policy.maxOldestParkedRunAgeMs,
    ),
    upperBoundSlo(
      'sandbox.orphans',
      'count',
      snapshot.sandbox.orphanCount,
      policy.maxOrphanSandboxCount,
    ),
    lowerBoundSlo(
      'tasks.accepted_success_rate',
      'ratio',
      snapshot.acceptedTasks.successRate,
      policy.minAcceptedTaskSuccessRate,
    ),
    upperBoundSlo(
      'usage.unknown_reservations',
      'count',
      snapshot.cost.unknownReservations,
      policy.maxUnknownUsageReservations,
    ),
    upperBoundSlo(
      'cost.per_successful_task',
      costUnit,
      costSummary?.amountPerSuccessfulTask ?? null,
      policy.maxCostPerSuccessfulTask.amount,
    ),
  ];
}

export function deriveRuntimeMetricsReport(
  db: DatabaseSync,
  options: RuntimeMetricsOptions = {},
): RuntimeMetricsReport {
  const now = options.now ? options.now() : new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError('Runtime metrics clock must return a valid Date.');
  }
  const nowMs = now.getTime();
  const accepted = collectAcceptedMetrics(db);
  const leaseMetrics = collectLeaseMetrics(db, nowMs);
  const sandbox = collectSandboxMetrics(db, nowMs);
  const snapshot: RuntimeMetricsSnapshot = {
    generatedAt: now.toISOString(),
    queue: accepted.queue,
    leases: leaseMetrics.leases,
    leaseLoss: leaseMetrics.leaseLoss,
    operations: collectOperationMetrics(db),
    parkedRuns: collectParkedMetrics(db, nowMs),
    sandbox,
    acceptedTasks: accepted.acceptedTasks,
    cost: collectCostMetrics(db, accepted.acceptedTasks.completed),
  };
  const sloPolicy = resolveSloPolicy(options.sloPolicy);
  return { snapshot, sloPolicy, slos: evaluateSlo(snapshot, sloPolicy) };
}
