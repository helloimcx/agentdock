import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import {
  asAttemptId,
  asPrincipalId,
  asRunId,
  asSubmissionId,
  LeaseLostError,
  type RunFence,
} from '../../apps/daemon/src/execution/run-contracts.js';
import { DefaultRunCoordinator } from '../../apps/daemon/src/execution/run-coordinator.js';
import { SqliteRunStore } from '../../apps/daemon/src/execution/sqlite-run-store.js';
import { SqliteUsageReservationService } from '../../apps/daemon/src/execution/sqlite-usage-reservation-service.js';
import { UsageReservationError } from '../../apps/daemon/src/execution/usage-reservation-store.js';

const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000012';
const SESSION_ID = '00000000-0000-4000-8000-000000000012';
const RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000112:1734685200000');
const ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000212');
const ATTEMPT_ID_2 = asAttemptId('attempt:00000000-0000-4000-8000-000000000213');
const SUBMISSION_ID = asSubmissionId('submission:00000000-0000-4000-8000-000000000312');
const PRINCIPAL_ID = asPrincipalId('principal:00000000-0000-4000-8000-000000000512');
const BOOT_ID = 'boot:00000000-0000-4000-8000-000000000612';

interface Fixture {
  readonly db: DatabaseSync;
  readonly coordinator: DefaultRunCoordinator;
  readonly service: SqliteUsageReservationService;
  readonly fence: RunFence;
}

function insertThread(db: DatabaseSync): void {
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    'workspace-alpha',
    SESSION_ID,
    `pi:workspace-alpha:${SESSION_ID}`,
    'Usage reservation test',
    'pi-durable',
    '2026-12-20T09:00:00.000Z',
    '2026-12-20T09:00:00.000Z',
  );
}

async function createFixture(): Promise<Fixture> {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date('2026-12-20T09:00:00.000Z') });
  insertThread(db);
  const runStore = new SqliteRunStore(db);
  const coordinator = new DefaultRunCoordinator(runStore);
  await coordinator.admitRun({
    runId: RUN_ID,
    submissionId: SUBMISSION_ID,
    threadId: THREAD_ID,
    requestId: 'request:00000000-0000-4000-8000-000000000412',
    operationKind: 'message',
    runtimeType: 'pi-durable',
    principalId: PRINCIPAL_ID,
    kind: 'external',
    payload: { prompt: 'Reserve usage', model: 'gpt-5' },
  });
  const claim = await coordinator.claimRun({
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    owner: 'worker:core-1',
    bootId: BOOT_ID,
    runtimeType: 'pi-durable',
    configDigest: 'config:sha256:1111111111111111',
    boundaryDigest: 'boundary:sha256:2222222222222222',
    leaseTtlMs: 300_000,
    expectedState: 'queued',
  });
  const fence: RunFence = {
    runId: claim.run.id,
    attemptId: claim.attempt.id,
    epoch: claim.attempt.epoch,
    owner: claim.attempt.workerId,
  };
  const service = new SqliteUsageReservationService(db, {
    now: () => new Date('2026-12-20T09:01:00.000Z'),
  });
  return { db, coordinator, service, fence };
}

test('usage reservation is request-idempotent and rejects a conflicting request', async () => {
  const fixture = await createFixture();
  try {
    const first = fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:turn-1',
      unit: 'tokens',
      reservedUnits: 100,
      reservedAmount: 0.25,
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.reservation.state, 'pending');
    assert.equal(first.reservation.reservedUnits, 100);
    assert.equal(first.reservation.reservedAmount, 0.25);

    const replay = fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:turn-1',
      unit: 'tokens',
      reservedUnits: 100,
      reservedAmount: 0.25,
    });
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(replay.reservation, first.reservation);

    assert.throws(
      () => fixture.service.reserve({
        fence: fixture.fence,
        requestKey: 'usage:turn-1',
        unit: 'tokens',
        reservedUnits: 101,
        reservedAmount: 0.25,
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_RESERVATION_CONFLICT'
      ),
    );
    assert.equal(fixture.service.listByRun(RUN_ID).length, 1);
  } finally {
    fixture.db.close();
  }
});

test('unknown usage stays unknown with its reservation and cannot be applied as zero', async () => {
  const fixture = await createFixture();
  try {
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:turn-unknown',
      unit: 'tokens',
      reservedUnits: 80,
      reservedAmount: 0.2,
    });
    const unknown = fixture.service.settleUnknown({
      fence: fixture.fence,
      requestKey: 'usage:turn-unknown',
      reason: 'provider response lost',
    });
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.units, undefined);
    assert.equal(unknown.amount, undefined);
    assert.equal(unknown.reservedUnits, 80);
    assert.equal(unknown.reservedAmount, 0.2);
    assert.equal(unknown.unknownReason, 'provider response lost');

    assert.throws(
      () => fixture.service.apply({
        fence: fixture.fence,
        requestKey: 'usage:turn-unknown',
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_STATE_CONFLICT'
      ),
    );
    assert.throws(
      () => fixture.service.settleKnown({
        fence: fixture.fence,
        requestKey: 'usage:turn-unknown',
        units: 0,
        amount: 0,
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_STATE_CONFLICT'
      ),
    );
    assert.equal(fixture.service.get('usage:turn-unknown')?.state, 'unknown');
  } finally {
    fixture.db.close();
  }
});

test('known usage settles immutably, applies once, and stale Attempts cannot mutate it', async () => {
  const fixture = await createFixture();
  try {
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:turn-known',
      unit: 'tokens',
      reservedUnits: 120,
      reservedAmount: 0.4,
    });
    const known = fixture.service.settleKnown({
      fence: fixture.fence,
      requestKey: 'usage:turn-known',
      units: 117,
      amount: 0.39,
    });
    assert.equal(known.state, 'known');
    assert.equal(known.units, 117);
    assert.equal(known.amount, 0.39);
    assert.equal(known.reservedUnits, 120);
    assert.deepEqual(
      fixture.service.settleKnown({
        fence: fixture.fence,
        requestKey: 'usage:turn-known',
        units: 117,
        amount: 0.39,
      }),
      known,
    );
    assert.throws(
      () => fixture.service.settleKnown({
        fence: fixture.fence,
        requestKey: 'usage:turn-known',
        units: 118,
        amount: 0.39,
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_SETTLEMENT_CONFLICT'
      ),
    );
    const applied = fixture.service.apply({
      fence: fixture.fence,
      requestKey: 'usage:turn-known',
    });
    assert.equal(applied.state, 'applied');
    assert.equal(fixture.service.apply({
      fence: fixture.fence,
      requestKey: 'usage:turn-known',
    }).state, 'applied');

    await fixture.coordinator.releaseAttempt({
      fence: fixture.fence,
      expectedState: 'running',
      nextState: 'queued',
      reason: 'takeover',
    });
    const second = await fixture.coordinator.claimRun({
      runId: RUN_ID,
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID,
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:3333333333333333',
      boundaryDigest: 'boundary:sha256:4444444444444444',
      leaseTtlMs: 300_000,
      expectedState: 'queued',
    });
    assert.equal(second.attempt.epoch, 2);
    assert.throws(
      () => fixture.service.reserve({
        fence: fixture.fence,
        requestKey: 'usage:stale-turn',
        unit: 'tokens',
        reservedUnits: 5,
      }),
      (error: unknown) => error instanceof LeaseLostError && error.reason === 'stale_epoch',
    );
    assert.throws(
      () => fixture.service.settleKnown({
        fence: fixture.fence,
        requestKey: 'usage:turn-known',
        units: 117,
        amount: 0.39,
      }),
      (error: unknown) => error instanceof LeaseLostError && error.reason === 'stale_epoch',
    );
  } finally {
    fixture.db.close();
  }
});

test('budget guards count pending, unknown and applied reservations under the scope prefix', async () => {
  const fixture = await createFixture();
  try {
    const prefix = `orchestration:${RUN_ID}:`;
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: `${prefix}child-a`,
      unit: 'tokens',
      reservedUnits: 60,
      budget: {
        unit: 'tokens',
        maxUnits: 100,
        requestKeyPrefix: prefix,
      },
    });
    assert.throws(
      () => fixture.service.reserve({
        fence: fixture.fence,
        requestKey: `${prefix}child-b`,
        unit: 'tokens',
        reservedUnits: 50,
        budget: {
          unit: 'tokens',
          maxUnits: 100,
          requestKeyPrefix: prefix,
        },
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_BUDGET_EXCEEDED'
      ),
    );
    const second = fixture.service.reserve({
      fence: fixture.fence,
      requestKey: `${prefix}child-b`,
      unit: 'tokens',
      reservedUnits: 40,
      budget: {
        unit: 'tokens',
        maxUnits: 100,
        requestKeyPrefix: prefix,
      },
    });
    assert.equal(second.reservation.state, 'pending');

    fixture.service.settleUnknown({
      fence: fixture.fence,
      requestKey: `${prefix}child-a`,
      reason: 'unknown provider usage',
    });
    assert.throws(
      () => fixture.service.reserve({
        fence: fixture.fence,
        requestKey: `${prefix}child-c`,
        unit: 'tokens',
        reservedUnits: 1,
        budget: {
          unit: 'tokens',
          maxUnits: 100,
          requestKeyPrefix: prefix,
        },
      }),
      (error: unknown) => (
        error instanceof UsageReservationError
        && error.code === 'USAGE_BUDGET_EXCEEDED'
      ),
    );
  } finally {
    fixture.db.close();
  }
});
