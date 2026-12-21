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
  type RunFence,
} from '../../apps/daemon/src/execution/run-contracts.js';
import { DefaultRunCoordinator } from '../../apps/daemon/src/execution/run-coordinator.js';
import { SqliteRunStore } from '../../apps/daemon/src/execution/sqlite-run-store.js';
import { SqliteUsageReservationService } from '../../apps/daemon/src/execution/sqlite-usage-reservation-service.js';
import { TERMINAL_UNSETTLED_USAGE_REASON } from '../../apps/daemon/src/execution/run-usage-settlement.js';
import { OperationBarrierError } from '../../apps/daemon/src/execution/operation-contracts.js';

const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000013';
const SESSION_ID = '00000000-0000-4000-8000-000000000013';
const RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000113:1797760800000');
const ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000213');
const SUBMISSION_ID = asSubmissionId('submission:00000000-0000-4000-8000-000000000313');
const PRINCIPAL_ID = asPrincipalId('principal:00000000-0000-4000-8000-000000000513');
const BOOT_ID = 'boot:00000000-0000-4000-8000-000000000613';

interface Fixture {
  readonly db: DatabaseSync;
  readonly coordinator: DefaultRunCoordinator;
  readonly service: SqliteUsageReservationService;
  readonly fence: RunFence;
}

async function createFixture(): Promise<Fixture> {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date('2026-12-20T09:00:00.000Z') });
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    'workspace-alpha',
    SESSION_ID,
    `pi:workspace-alpha:${SESSION_ID}`,
    'Usage settlement wiring test',
    'pi-durable',
    '2026-12-20T09:00:00.000Z',
    '2026-12-20T09:00:00.000Z',
  );
  const coordinator = new DefaultRunCoordinator(new SqliteRunStore(db));
  await coordinator.admitRun({
    runId: RUN_ID,
    submissionId: SUBMISSION_ID,
    threadId: THREAD_ID,
    requestId: 'request:00000000-0000-4000-8000-000000000413',
    operationKind: 'message',
    runtimeType: 'pi-durable',
    principalId: PRINCIPAL_ID,
    kind: 'external',
    payload: { prompt: 'Settle usage on terminal transition', model: 'gpt-5' },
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
  const service = new SqliteUsageReservationService(db);
  return { db, coordinator, service, fence };
}

function insertRunningOperation(db: DatabaseSync): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
      capability_id, schema_digest, policy_digest, effect_class,
      observation_mode, state, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, ?, 'tool.workspace.write', ?, ?, 'non_idempotent_write',
      'managed', 'running', ?, ?)
  `).run(
    'operation:00000000-0000-4000-8000-000000000713',
    RUN_ID,
    ATTEMPT_ID,
    'operation-key:settlement-barrier',
    `sha256:${'a'.repeat(64)}`,
    `sha256:${'b'.repeat(64)}`,
    `sha256:${'c'.repeat(64)}`,
    new Date().toISOString(),
    new Date().toISOString(),
  );
}

test('terminal Run completion applies known usage and preserves unresolved usage as unknown', async () => {
  const fixture = await createFixture();
  try {
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:settlement:known',
      unit: 'usd',
      reservedUnits: 120,
      reservedAmount: 0.4,
    });
    fixture.service.settleKnown({
      fence: fixture.fence,
      requestKey: 'usage:settlement:known',
      units: 117,
      amount: 0.39,
    });
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:settlement:pending',
      unit: 'usd',
      reservedUnits: 50,
      reservedAmount: 0.2,
    });
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:settlement:unknown',
      unit: 'usd',
      reservedUnits: 80,
      reservedAmount: 0.3,
    });
    fixture.service.settleUnknown({
      fence: fixture.fence,
      requestKey: 'usage:settlement:unknown',
      reason: 'provider response lost',
    });

    await fixture.coordinator.completeRun({ fence: fixture.fence });

    const known = fixture.service.get('usage:settlement:known');
    assert.equal(known?.state, 'applied');
    assert.equal(known?.units, 117);
    assert.equal(known?.amount, 0.39);

    const pending = fixture.service.get('usage:settlement:pending');
    assert.equal(pending?.state, 'unknown');
    assert.equal(pending?.units, undefined);
    assert.equal(pending?.amount, undefined);
    assert.equal(pending?.reservedUnits, 50);
    assert.equal(pending?.reservedAmount, 0.2);
    assert.equal(pending?.unknownReason, TERMINAL_UNSETTLED_USAGE_REASON);

    const unknown = fixture.service.get('usage:settlement:unknown');
    assert.equal(unknown?.state, 'unknown');
    assert.equal(unknown?.units, undefined);
    assert.equal(unknown?.amount, undefined);
    assert.equal(unknown?.reservedUnits, 80);
    assert.equal(unknown?.unknownReason, 'provider response lost');
  } finally {
    fixture.db.close();
  }
});

test('terminal settlement rolls back with the Run transition when an Operation barrier blocks it', async () => {
  const fixture = await createFixture();
  try {
    fixture.service.reserve({
      fence: fixture.fence,
      requestKey: 'usage:settlement:barrier',
      unit: 'usd',
      reservedUnits: 60,
      reservedAmount: 0.25,
    });
    insertRunningOperation(fixture.db);
    await assert.rejects(
      fixture.coordinator.completeRun({ fence: fixture.fence }),
      (error: unknown) => error instanceof OperationBarrierError,
    );
    assert.equal(fixture.service.get('usage:settlement:barrier')?.state, 'pending');
    assert.equal((await fixture.coordinator.getRun(RUN_ID))?.lifecycleState, 'running');

    fixture.db.prepare(`
      UPDATE tool_operations SET state = 'completed', updated_at = ? WHERE run_id = ?
    `).run(new Date().toISOString(), RUN_ID);
    await fixture.coordinator.transitionRun({
      fence: fixture.fence,
      expectedState: 'running',
      nextState: 'failed',
      terminalReason: 'settlement_test_failure',
    });
    const settled = fixture.service.get('usage:settlement:barrier');
    assert.equal(settled?.state, 'unknown');
    assert.equal(settled?.unknownReason, TERMINAL_UNSETTLED_USAGE_REASON);
    assert.equal(settled?.reservedUnits, 60);
  } finally {
    fixture.db.close();
  }
});
