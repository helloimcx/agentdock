import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { projectLegacyRunStatus } from '@cc/superai-contracts';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import { deriveRuntimeMetricsReport } from '../../apps/daemon/src/observability/runtime-metrics.js';

const BASE_AT = '2026-12-20T10:00:00.000Z';
const NOW_AT = '2026-12-20T11:00:00.000Z';
const BASE_MS = Date.parse(BASE_AT);
const NOW_MS = Date.parse(NOW_AT);
const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000010';
const SESSION_ID = '00000000-0000-4000-8000-000000000010';
const PRINCIPAL_ID = 'principal:00000000-0000-4000-8000-000000000020';
const WORKSPACE_ID = 'agentdock';
const PROFILE_DIGEST = 'a'.repeat(64);

function runId(sequence: number): string {
  return `run:agentdock::00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}:${BASE_MS}`;
}

function attemptId(sequence: number): string {
  return `attempt:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function operationId(sequence: number): string {
  return `operation:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function eventId(sequence: number): string {
  return `event:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function sandboxId(sequence: number): string {
  return `sandbox:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function reservationId(sequence: number): string {
  return `usage-reservation:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function createDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date('2026-12-20T09:00:00.000Z') });
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(THREAD_ID, WORKSPACE_ID, SESSION_ID, `pi:${WORKSPACE_ID}:${SESSION_ID}`, 'Metrics thread', 'pi-durable', BASE_AT, BASE_AT);
  return db;
}

interface RunSeed {
  readonly sequence: number;
  readonly lifecycle: string;
  readonly claimedAt?: string;
  readonly secondClaimAt?: string;
  readonly lostAt?: string;
  readonly updatedAt: string;
}

function insertRunEvent(
  db: DatabaseSync,
  runSequence: number,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  createdAt: string,
): void {
  db.prepare(`
    INSERT INTO run_events (
      id, run_id, seq, schema_version, type, payload_json, created_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?)
  `).run(
    eventId(runSequence * 10 + seq),
    runId(runSequence),
    seq,
    type,
    JSON.stringify(payload),
    createdAt,
  );
}

function insertRun(db: DatabaseSync, seed: RunSeed): void {
  const id = runId(seed.sequence);
  const leaseOwner = seed.lifecycle === 'running' ? `worker:core-${seed.sequence}` : null;
  const leaseExpiresAt = seed.lifecycle === 'running'
    ? new Date(NOW_MS - 60_000).toISOString()
    : null;
  db.prepare(`
    INSERT INTO runs (
      id, thread_id, status, started_at, updated_at, lifecycle_state,
      workspace_id, principal_id, kind, current_attempt_epoch, lease_owner,
      lease_expires_at, terminal_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'external', ?, ?, ?, ?)
  `).run(
    id,
    THREAD_ID,
    projectLegacyRunStatus(seed.lifecycle as never),
    BASE_AT,
    seed.updatedAt,
    seed.lifecycle,
    WORKSPACE_ID,
    PRINCIPAL_ID,
    seed.secondClaimAt ? 2 : seed.claimedAt ? 1 : 0,
    leaseOwner,
    leaseExpiresAt,
    seed.lifecycle === 'completed' || seed.lifecycle === 'failed' ? `run_${seed.lifecycle}` : null,
  );
  insertRunEvent(db, seed.sequence, 1, 'run.admitted', {
    threadId: THREAD_ID,
    principalId: PRINCIPAL_ID,
    kind: 'external',
    operationKind: 'message',
    runtimeType: 'pi-durable',
  }, BASE_AT);
  if (seed.claimedAt) {
    insertRunEvent(db, seed.sequence, 2, 'run.claimed', {
      attemptId: attemptId(seed.sequence),
      epoch: 1,
      owner: `worker:core-${seed.sequence}`,
      lifecycleState: 'running',
    }, seed.claimedAt);
  }
  if (seed.lostAt) {
    insertRunEvent(db, seed.sequence, 3, 'attempt.state_changed', {
      attemptId: attemptId(seed.sequence),
      epoch: 1,
      fromState: 'active',
      toState: 'lost',
      reason: 'lease_expired',
      supersededByEpoch: 2,
    }, seed.lostAt);
  }
  if (seed.secondClaimAt) {
    insertRunEvent(db, seed.sequence, 4, 'run.claimed', {
      attemptId: attemptId(seed.sequence + 50),
      epoch: 2,
      owner: `worker:core-${seed.sequence}`,
      lifecycleState: 'running',
    }, seed.secondClaimAt);
  }
  if (seed.lifecycle === 'needs_reconciliation') {
    insertRunEvent(db, seed.sequence, 3, 'run.state_changed', {
      fromState: 'running',
      toState: 'needs_reconciliation',
      reason: 'operation_outcome_unknown',
    }, seed.updatedAt);
  }
}

function insertAttempt(
  db: DatabaseSync,
  runSequence: number,
  epoch: number,
  state: string,
  leaseExpiresAt: string | null,
  sequenceOffset = 0,
): void {
  const createdAt = new Date(BASE_MS + epoch * 60_000).toISOString();
  db.prepare(`
    INSERT INTO run_attempts (
      id, run_id, epoch, worker_id, boot_id, runtime_type, state, lease_expires_at,
      heartbeat_at, config_digest, boundary_digest, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pi-durable', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    attemptId(runSequence + sequenceOffset + epoch),
    runId(runSequence),
    epoch,
    `worker:core-${runSequence}`,
    'boot:00000000-0000-4000-8000-000000000090',
    state,
    leaseExpiresAt,
    leaseExpiresAt,
    `config:sha256:${'1'.repeat(16)}`,
    `boundary:sha256:${'2'.repeat(16)}`,
    createdAt,
    leaseExpiresAt ?? createdAt,
  );
}

function insertOperation(
  db: DatabaseSync,
  sequence: number,
  runSequence: number,
  state: string,
): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, operation_key, canonical_input_digest, observation_mode,
      state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'observed', ?, ?, ?)
  `).run(
    operationId(sequence),
    runId(runSequence),
    `operation-key:${sequence}`,
    `sha256:${String(sequence).padStart(64, '0')}`,
    state,
    BASE_AT,
    BASE_AT,
  );
}

interface SandboxSeed {
  readonly sequence: number;
  readonly desiredState: string;
  readonly observedState: string;
  readonly bindingRunSequence?: number;
  readonly claimOwner?: string;
  readonly leaseExpiresAt?: string;
  readonly healthObservedAt?: string;
  readonly createAttemptedAt?: string;
  readonly destroyRequestedAt?: string;
  readonly destroyConfirmedAt?: string;
  readonly tombstone?: boolean;
  readonly capacityReserved?: boolean;
}

function insertSandbox(db: DatabaseSync, seed: SandboxSeed): void {
  const tombstone = seed.tombstone === true;
  db.prepare(`
    INSERT INTO sandbox_resources (
      id, provider_id, provision_profile_digest,
      binding_run_id, binding_thread_id, binding_workspace_id, binding_principal_id,
      desired_state, observed_state, lifecycle_epoch, claim_owner, lease_expires_at,
      health_observed_at, capacity_reserved, tombstone, create_attempted_at,
      destroy_requested_at, destroy_confirmed_at, created_at, updated_at, deleted_at
    ) VALUES (?, 'opensandbox-default', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sandboxId(seed.sequence),
    PROFILE_DIGEST,
    seed.bindingRunSequence ? runId(seed.bindingRunSequence) : null,
    seed.bindingRunSequence ? THREAD_ID : null,
    seed.bindingRunSequence ? WORKSPACE_ID : null,
    seed.bindingRunSequence ? PRINCIPAL_ID : null,
    seed.desiredState,
    seed.observedState,
    seed.claimOwner ?? null,
    seed.leaseExpiresAt ?? null,
    seed.healthObservedAt ?? null,
    tombstone ? 0 : seed.capacityReserved === false ? 0 : 1,
    tombstone ? 1 : 0,
    seed.createAttemptedAt ?? null,
    seed.destroyRequestedAt ?? null,
    seed.destroyConfirmedAt ?? null,
    '2026-12-20T09:55:00.000Z',
    seed.destroyConfirmedAt ?? seed.healthObservedAt ?? '2026-12-20T10:35:00.000Z',
    tombstone ? seed.destroyConfirmedAt ?? '2026-12-20T10:35:00.000Z' : null,
  );
}

function insertReservation(
  db: DatabaseSync,
  input: {
    readonly sequence: number;
    readonly runSequence: number;
    readonly state: string;
    readonly unit: string;
    readonly units?: number;
    readonly amount?: number;
    readonly reservedUnits?: number;
    readonly reservedAmount?: number;
    readonly unknownReason?: string;
  },
): void {
  db.prepare(`
    INSERT INTO usage_reservations (
      id, run_id, request_key, state, unit, units, amount,
      reserved_units, reserved_amount, unknown_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    reservationId(input.sequence),
    runId(input.runSequence),
    `usage:run-${input.runSequence}:${input.sequence}`,
    input.state,
    input.unit,
    input.units ?? null,
    input.amount ?? null,
    input.reservedUnits ?? null,
    input.reservedAmount ?? null,
    input.unknownReason ?? null,
    BASE_AT,
    '2026-12-20T10:30:00.000Z',
  );
}

function seedMetricsFixture(db: DatabaseSync): void {
  insertRun(db, { sequence: 1, lifecycle: 'completed', claimedAt: '2026-12-20T10:01:00.000Z', updatedAt: '2026-12-20T10:05:00.000Z' });
  insertRun(db, { sequence: 2, lifecycle: 'failed', claimedAt: '2026-12-20T10:03:00.000Z', updatedAt: '2026-12-20T10:06:00.000Z' });
  insertRun(db, { sequence: 3, lifecycle: 'canceled', claimedAt: '2026-12-20T10:04:00.000Z', updatedAt: '2026-12-20T10:07:00.000Z' });
  insertRun(db, { sequence: 4, lifecycle: 'running', claimedAt: '2026-12-20T10:02:00.000Z', updatedAt: '2026-12-20T10:03:00.000Z' });
  insertRun(db, { sequence: 5, lifecycle: 'queued', updatedAt: BASE_AT });
  insertRun(db, { sequence: 6, lifecycle: 'needs_reconciliation', claimedAt: '2026-12-20T10:01:00.000Z', updatedAt: '2026-12-20T10:20:00.000Z' });
  insertRun(db, {
    sequence: 7,
    lifecycle: 'running',
    claimedAt: '2026-12-20T10:01:00.000Z',
    lostAt: '2026-12-20T10:09:00.000Z',
    secondClaimAt: '2026-12-20T10:10:00.000Z',
    updatedAt: '2026-12-20T10:10:00.000Z',
  });
  insertAttempt(db, 4, 1, 'active', new Date(NOW_MS + 300_000).toISOString());
  insertAttempt(db, 6, 1, 'released', null);
  insertAttempt(db, 7, 1, 'lost', null);
  insertAttempt(db, 7, 2, 'active', new Date(NOW_MS - 300_000).toISOString());

  insertOperation(db, 1, 7, 'unknown');
  insertOperation(db, 2, 7, 'unknown');
  insertOperation(db, 3, 6, 'needs_reconciliation');
  insertOperation(db, 4, 1, 'completed');
  insertOperation(db, 5, 3, 'unknown');
  insertOperation(db, 6, 4, 'running');
  db.prepare(`
    INSERT INTO reconciliation_cases (
      id, run_id, operation_id, state, version, evidence_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, '{}', ?, ?)
  `).run(
    'reconciliation-case:00000000-0000-4000-8000-000000000001',
    runId(7),
    operationId(1),
    'open',
    BASE_AT,
    BASE_AT,
  );
  db.prepare(`
    INSERT INTO reconciliation_cases (
      id, run_id, operation_id, state, version, evidence_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, '{}', ?, ?)
  `).run(
    'reconciliation-case:00000000-0000-4000-8000-000000000002',
    runId(6),
    operationId(3),
    'in_progress',
    BASE_AT,
    BASE_AT,
  );
  db.prepare(`
    INSERT INTO reconciliation_cases (
      id, run_id, operation_id, state, version, evidence_json, created_at, updated_at, resolved_at
    ) VALUES (?, ?, ?, 'resolved', 1, '{}', ?, ?, ?)
  `).run(
    'reconciliation-case:00000000-0000-4000-8000-000000000003',
    runId(1),
    operationId(4),
    BASE_AT,
    '2026-12-20T10:05:00.000Z',
    '2026-12-20T10:05:00.000Z',
  );

  insertSandbox(db, {
    sequence: 101,
    desiredState: 'ready',
    observedState: 'ready',
    bindingRunSequence: 4,
    healthObservedAt: '2026-12-20T10:00:30.000Z',
    createAttemptedAt: BASE_AT,
  });
  insertSandbox(db, {
    sequence: 102,
    desiredState: 'deleted',
    observedState: 'deleted',
    bindingRunSequence: 1,
    destroyRequestedAt: '2026-12-20T10:00:00.000Z',
    destroyConfirmedAt: '2026-12-20T10:02:00.000Z',
    tombstone: true,
  });
  insertSandbox(db, {
    sequence: 103,
    desiredState: 'ready',
    observedState: 'ready',
    bindingRunSequence: 2,
    healthObservedAt: '2026-12-20T10:01:00.000Z',
    createAttemptedAt: BASE_AT,
  });
  insertSandbox(db, {
    sequence: 104,
    desiredState: 'ready',
    observedState: 'ready',
    bindingRunSequence: 3,
    healthObservedAt: '2026-12-20T10:01:30.000Z',
    createAttemptedAt: BASE_AT,
  });
  insertSandbox(db, {
    sequence: 105,
    desiredState: 'deleted',
    observedState: 'draining',
    bindingRunSequence: 1,
    claimOwner: 'worker:gc-1',
    leaseExpiresAt: new Date(NOW_MS + 60_000).toISOString(),
    createAttemptedAt: BASE_AT,
    destroyRequestedAt: '2026-12-20T10:30:00.000Z',
  });
  insertSandbox(db, {
    sequence: 106,
    desiredState: 'unknown',
    observedState: 'unknown',
    claimOwner: 'worker:gc-2',
    leaseExpiresAt: new Date(NOW_MS - 60_000).toISOString(),
  });

  insertReservation(db, { sequence: 1, runSequence: 1, state: 'known', unit: 'usd', units: 1000, amount: 0.75, reservedUnits: 1200, reservedAmount: 1 });
  insertReservation(db, { sequence: 2, runSequence: 1, state: 'applied', unit: 'usd', units: 500, amount: 0.25, reservedUnits: 500, reservedAmount: 0.25 });
  insertReservation(db, { sequence: 3, runSequence: 2, state: 'known', unit: 'usd', units: 800, amount: 0.5, reservedUnits: 800, reservedAmount: 0.5 });
  insertReservation(db, { sequence: 4, runSequence: 3, state: 'unknown', unit: 'usd', reservedUnits: 600, reservedAmount: 0.4, unknownReason: 'provider response lost' });
  insertReservation(db, { sequence: 5, runSequence: 4, state: 'pending', unit: 'usd', reservedUnits: 300, reservedAmount: 0.15 });
  insertReservation(db, { sequence: 6, runSequence: 6, state: 'known', unit: 'tokens', units: 250, reservedUnits: 250 });
}

function assertFixtureMetrics(db: DatabaseSync): void {
  const report = deriveRuntimeMetricsReport(db, { now: () => new Date(NOW_AT) });
  const { snapshot } = report;
  assert.equal(snapshot.generatedAt, NOW_AT);

  assert.deepEqual(snapshot.queue, {
    admittedRuns: 7,
    claimedRuns: 6,
    duration: {
      count: 6,
      minMs: 60_000,
      averageMs: 120_000,
      p50Ms: 60_000,
      p95Ms: 240_000,
      maxMs: 240_000,
    },
  });
  assert.deepEqual(snapshot.leases, { active: 1, expired: 1 });
  assert.equal(snapshot.leaseLoss.losses, 1);
  assert.equal(snapshot.leaseLoss.claimedAttempts, 7);
  assert.ok(Math.abs((snapshot.leaseLoss.rate ?? 0) - 1 / 7) < 1e-12);
  assert.deepEqual(snapshot.operations, {
    unknown: 3,
    needsReconciliation: 1,
    openReconciliationCases: 2,
  });
  assert.deepEqual(snapshot.parkedRuns, { count: 1, oldestAgeMs: 2_400_000 });

  assert.equal(snapshot.sandbox.ready.count, 3);
  assert.deepEqual(snapshot.sandbox.ready.readyDuration, {
    count: 3,
    minMs: 30_000,
    averageMs: 60_000,
    p50Ms: 60_000,
    p95Ms: 90_000,
    maxMs: 90_000,
  });
  assert.equal(snapshot.sandbox.reclaimed.count, 1);
  assert.deepEqual(snapshot.sandbox.reclaimed.reclaimDuration, {
    count: 1,
    minMs: 120_000,
    averageMs: 120_000,
    p50Ms: 120_000,
    p95Ms: 120_000,
    maxMs: 120_000,
  });
  assert.equal(snapshot.sandbox.pendingReclaim, 1);
  assert.equal(snapshot.sandbox.unknownState, 1);
  assert.equal(snapshot.sandbox.orphanCount, 1);
  assert.deepEqual(snapshot.sandbox.leases, { active: 1, expired: 1 });

  assert.deepEqual(snapshot.acceptedTasks, {
    accepted: 7,
    completed: 1,
    failed: 1,
    canceled: 1,
    interrupted: 0,
    parked: 1,
    inFlight: 3,
    successRate: 1 / 3,
  });
  assert.equal(snapshot.cost.successfulTasks, 1);
  assert.deepEqual(snapshot.cost.knownAmountByUnit, [
    {
      unit: 'tokens',
      knownAmount: 0,
      knownUnits: 250,
      knownReservationCount: 1,
      amountPerSuccessfulTask: null,
      unitsPerSuccessfulTask: 250,
    },
    {
      unit: 'usd',
      knownAmount: 1.5,
      knownUnits: 2300,
      knownReservationCount: 3,
      amountPerSuccessfulTask: 1.5,
      unitsPerSuccessfulTask: 2300,
    },
  ]);
  assert.equal(snapshot.cost.unknownReservations, 1);
  assert.equal(snapshot.cost.pendingReservations, 1);
  assert.equal(snapshot.cost.unknownReservedAmount, 0.4);
  assert.equal(snapshot.cost.unknownReservedUnits, 600);

  const sloById = new Map(report.slos.map((slo) => [slo.id, slo]));
  assert.deepEqual(
    [...sloById.values()].map((slo) => [slo.id, slo.status]),
    [
      ['queue.duration_p95_ms', 'pass'],
      ['leases.expired', 'fail'],
      ['leases.loss_rate', 'fail'],
      ['operations.unresolved', 'fail'],
      ['runs.oldest_parked_age_ms', 'fail'],
      ['sandbox.orphans', 'fail'],
      ['tasks.accepted_success_rate', 'fail'],
      ['usage.unknown_reservations', 'fail'],
      ['cost.per_successful_task', 'pass'],
    ],
  );
  assert.equal(sloById.get('cost.per_successful_task')?.observed, 1.5);
  assert.equal(sloById.get('cost.per_successful_task')?.target, 5);
  assert.equal(sloById.get('queue.duration_p95_ms')?.observed, 240_000);

  const serialized = JSON.stringify(report);
  const sensitiveIds = [
    THREAD_ID,
    PRINCIPAL_ID,
    ...Array.from({ length: 7 }, (_, index) => runId(index + 1)),
    ...Array.from({ length: 6 }, (_, index) => operationId(index + 1)),
    ...Array.from({ length: 6 }, (_, index) => sandboxId(index + 101)),
    ...Array.from({ length: 6 }, (_, index) => reservationId(index + 1)),
  ];
  for (const sensitiveId of sensitiveIds) {
    assert.equal(serialized.includes(sensitiveId), false, `metrics must not expose ${sensitiveId}`);
  }
}

test('runtime metrics derive queue, leases, operations, sandbox, task success and cost without run labels', () => {
  const db = createDatabase();
  try {
    seedMetricsFixture(db);
    assertFixtureMetrics(db);

    const relaxed = deriveRuntimeMetricsReport(db, {
      now: () => new Date(NOW_AT),
      sloPolicy: {
        queueDurationP95Ms: 240_000,
        maxExpiredRunLeases: 1,
        maxLeaseLossRate: 0.2,
        maxUnresolvedOperations: 4,
        maxOldestParkedRunAgeMs: 2_400_000,
        maxOrphanSandboxCount: 1,
        minAcceptedTaskSuccessRate: 1 / 3,
        maxUnknownUsageReservations: 1,
        maxCostPerSuccessfulTask: { unit: 'usd', amount: 1.5 },
      },
    });
    assert.equal(relaxed.slos.every((slo) => slo.status === 'pass'), true);
  } finally {
    db.close();
  }
});

test('runtime metrics report no_data SLOs on an empty database and validate policies', () => {
  const db = createDatabase();
  try {
    const report = deriveRuntimeMetricsReport(db, { now: () => new Date(NOW_AT) });
    assert.equal(report.snapshot.queue.admittedRuns, 0);
    assert.equal(report.snapshot.queue.duration.count, 0);
    assert.equal(report.snapshot.queue.duration.p95Ms, null);
    assert.deepEqual(report.snapshot.leases, { active: 0, expired: 0 });
    assert.equal(report.snapshot.leaseLoss.rate, null);
    assert.deepEqual(report.snapshot.parkedRuns, { count: 0, oldestAgeMs: null });
    assert.equal(report.snapshot.sandbox.orphanCount, 0);
    assert.equal(report.snapshot.acceptedTasks.successRate, null);
    assert.deepEqual(report.snapshot.cost.knownAmountByUnit, []);
    const statuses = Object.fromEntries(report.slos.map((slo) => [slo.id, slo.status]));
    assert.deepEqual(statuses, {
      'queue.duration_p95_ms': 'no_data',
      'leases.expired': 'no_data',
      'leases.loss_rate': 'no_data',
      'operations.unresolved': 'pass',
      'runs.oldest_parked_age_ms': 'no_data',
      'sandbox.orphans': 'pass',
      'tasks.accepted_success_rate': 'no_data',
      'usage.unknown_reservations': 'pass',
      'cost.per_successful_task': 'no_data',
    });
    assert.throws(
      () => deriveRuntimeMetricsReport(db, {
        now: () => new Date(NOW_AT),
        sloPolicy: { maxLeaseLossRate: 1.5 },
      }),
      (error: unknown) => error instanceof RangeError,
    );
    assert.throws(
      () => deriveRuntimeMetricsReport(db, {
        now: () => new Date(NOW_AT),
        sloPolicy: { maxCostPerSuccessfulTask: { unit: ' ', amount: 1 } },
      }),
      (error: unknown) => error instanceof RangeError,
    );
  } finally {
    db.close();
  }
});
