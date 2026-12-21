import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { RunId } from '@cc/superai-contracts';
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
import {
  OrchestrationError,
  SqliteRunOrchestrator,
} from '../../apps/daemon/src/orchestration/run-orchestrator.js';

const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000013';
const SESSION_ID = '00000000-0000-4000-8000-000000000013';
const PARENT_RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000113:1734685200000');
const CHILD_A_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000114:1734685200000');
const CHILD_B_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000115:1734685200000');
const CHILD_C_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000116:1734685200000');
const CHILD_D_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000117:1734685200000');
const GRANDCHILD_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000118:1734685200000');
const GREAT_GRANDCHILD_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000119:1734685200000');
const PRINCIPAL_ID = asPrincipalId('principal:00000000-0000-4000-8000-000000000513');
const BOOT_ID = 'boot:00000000-0000-4000-8000-000000000613';
const INPUT_DIGEST = 'a'.repeat(64);
const OUTPUT_DIGEST = 'b'.repeat(64);

interface RelationshipFixture {
  readonly db: DatabaseSync;
  readonly coordinator: DefaultRunCoordinator;
  readonly parentFence: RunFence;
  readonly makeOrchestrator: (
    options?: {
      readonly maxDepth?: number;
      readonly maxFanout?: number;
      readonly mergeValidator?: (input: {
        readonly parentRunId: RunId;
        readonly childRunId: RunId;
        readonly workspaceBranch?: string;
      }) => Promise<void> | void;
    },
  ) => SqliteRunOrchestrator;
  readonly admitChild: (runId: RunId, requestKey: string) => Promise<void>;
  readonly claimRun: (runId: RunId, attemptSequence: number, owner: string) => Promise<RunFence>;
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
    'Run orchestration test',
    'pi-durable',
    '2026-12-20T09:00:00.000Z',
    '2026-12-20T09:00:00.000Z',
  );
}

async function createFixture(): Promise<RelationshipFixture> {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date('2026-12-20T09:00:00.000Z') });
  insertThread(db);
  const runStore = new SqliteRunStore(db);
  const coordinator = new DefaultRunCoordinator(runStore);
  await coordinator.admitRun({
    runId: PARENT_RUN_ID,
    submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000313'),
    threadId: THREAD_ID,
    requestId: 'request:00000000-0000-4000-8000-000000000413',
    operationKind: 'message',
    runtimeType: 'pi-durable',
    principalId: PRINCIPAL_ID,
    kind: 'external',
    payload: { prompt: 'Coordinate child tasks', model: 'gpt-5' },
  });
  const parentFence = await claimRunWithCoordinator(
    coordinator,
    PARENT_RUN_ID,
    1,
    'worker:parent',
  );
  const admitChild = async (runId: RunId, requestKey: string): Promise<void> => {
    await coordinator.admitRun({
      runId,
      submissionId: asSubmissionId(`submission:${runId.slice(-16)}`),
      threadId: THREAD_ID,
      requestId: `request:${requestKey}`,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      kind: 'child',
      payload: { prompt: requestKey, model: 'gpt-5' },
    });
  };
  return {
    db,
    coordinator,
    parentFence,
    makeOrchestrator: (options = {}) => new SqliteRunOrchestrator(db, {
      coordinator,
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      ...(options.maxFanout !== undefined ? { maxFanout: options.maxFanout } : {}),
      ...(options.mergeValidator ? { mergeValidator: options.mergeValidator } : {}),
      now: () => new Date('2026-12-20T09:01:00.000Z'),
    }),
    admitChild,
    claimRun: (runId, attemptSequence, owner) => claimRunWithCoordinator(
      coordinator,
      runId,
      attemptSequence,
      owner,
    ),
  };
}

async function claimRunWithCoordinator(
  coordinator: DefaultRunCoordinator,
  runId: RunId,
  attemptSequence: number,
  owner: string,
): Promise<RunFence> {
  const suffix = String(attemptSequence).padStart(12, '0');
  const claim = await coordinator.claimRun({
    runId,
    attemptId: asAttemptId(`attempt:00000000-0000-4000-8000-${suffix}`),
    owner,
    bootId: BOOT_ID,
    runtimeType: 'pi-durable',
    configDigest: `config:sha256:${String(attemptSequence).padStart(16, '1')}`,
    boundaryDigest: `boundary:sha256:${String(attemptSequence).padStart(16, '2')}`,
    leaseTtlMs: 300_000,
    expectedState: 'queued',
  });
  return {
    runId: claim.run.id,
    attemptId: claim.attempt.id,
    epoch: claim.attempt.epoch,
    owner: claim.attempt.workerId,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function readOnlyChildInput(
  fence: RunFence,
  childRunId: RunId,
  requestKey: string,
) {
  return {
    fence,
    childRunId,
    requestKey,
    allowedCapabilities: ['tool.workspace.read'],
    parentCapabilities: ['tool.workspace.read', 'tool.workspace.write'],
    inputContractDigest: INPUT_DIGEST,
    outputContractDigest: OUTPUT_DIGEST,
    acceptanceRule: 'Child artifact matches the declared contract.',
    writeAccess: false,
    serialization: 'parallel' as const,
    mergePolicy: 'none' as const,
  };
}

function insertChildCostEvent(input: {
  readonly db: DatabaseSync;
  readonly id: string;
  readonly runId: RunId;
  readonly tokensTotal: number | string;
  readonly costUsd: number | string;
}): void {
  input.db.prepare(`
    INSERT INTO cost_events (
      id, workspace_id, thread_id, run_id, agent_type, source_kind,
      tokens_in, tokens_out, tokens_cache, tokens_total, cost_usd, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    'workspace-alpha',
    THREAD_ID,
    input.runId,
    'pi-durable',
    'provider',
    input.tokensTotal,
    0,
    0,
    input.tokensTotal,
    input.costUsd,
    '2026-12-20T09:02:00.000Z',
  );
}

function readBudgetReservation(db: DatabaseSync, id: string): {
  readonly id: string;
  readonly run_id: string;
  readonly state: string;
  readonly units: number | null;
  readonly amount: number | null;
  readonly reserved_units: number | null;
  readonly unknown_reason: string | null;
  readonly updated_at: string;
} {
  return db.prepare(`
    SELECT id, run_id, state, units, amount, reserved_units, unknown_reason, updated_at
    FROM usage_reservations
    WHERE id = ?
  `).get(id) as {
    id: string;
    run_id: string;
    state: string;
    units: number | null;
    amount: number | null;
    reserved_units: number | null;
    unknown_reason: string | null;
    updated_at: string;
  };
}

test('child relationship persists capability policy, is idempotent and rejects escalation', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'child-a');
    const orchestrator = fixture.makeOrchestrator();
    const input = readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'child-request-a');
    const created = orchestrator.createChildRelationship(input);
    assert.equal(created.deduplicated, false);
    assert.equal(created.relationship.parentRunId, PARENT_RUN_ID);
    assert.equal(created.relationship.childRunId, CHILD_A_ID);
    assert.equal(created.relationship.depth, 1);
    assert.equal(created.relationship.fanoutIndex, 0);
    assert.deepEqual(created.relationship.allowedCapabilities, ['tool.workspace.read']);
    assert.match(created.relationship.parentCapabilitiesDigest, /^[a-f0-9]{64}$/);
    assert.equal(created.relationship.inputContractDigest, INPUT_DIGEST);
    assert.equal(created.relationship.outputContractDigest, OUTPUT_DIGEST);
    assert.equal(created.relationship.state, 'pending');

    const replay = orchestrator.createChildRelationship(input);
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.relationship.id, created.relationship.id);
    assert.equal(orchestrator.listChildren(PARENT_RUN_ID).length, 1);

    assert.throws(
      () => orchestrator.createChildRelationship({
        ...input,
        allowedCapabilities: ['tool.admin.delete'],
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_CAPABILITY_ESCALATION'
      ),
    );
    assert.throws(
      () => orchestrator.createChildRelationship({
        ...input,
        acceptanceRule: 'A conflicting idempotent request.',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_IDEMPOTENCY_CONFLICT'
      ),
    );
  } finally {
    fixture.db.close();
  }
});

test('depth, fan-out and workspace branch policies fail closed before creating relationships', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'child-a');
    await fixture.admitChild(CHILD_B_ID, 'child-b');
    await fixture.admitChild(CHILD_C_ID, 'child-c');
    const fanoutOrchestrator = fixture.makeOrchestrator({ maxFanout: 1, maxDepth: 2 });
    fanoutOrchestrator.createChildRelationship(
      readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'fanout-a'),
    );
    assert.throws(
      () => fanoutOrchestrator.createChildRelationship(
        readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'fanout-b'),
      ),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_FANOUT_EXCEEDED'
      ),
    );

    const orchestrator = fixture.makeOrchestrator({
      maxFanout: 4,
      maxDepth: 2,
      mergeValidator: () => {},
    });
    await fixture.admitChild(GRANDCHILD_ID, 'grandchild');
    await fixture.admitChild(GREAT_GRANDCHILD_ID, 'great-grandchild');
    const childAFence = await fixture.claimRun(CHILD_A_ID, 20, 'worker:child-a');
    orchestrator.createChildRelationship(
      readOnlyChildInput(childAFence, GRANDCHILD_ID, 'grandchild-request'),
    );
    const grandchildFence = await fixture.claimRun(GRANDCHILD_ID, 21, 'worker:grandchild');
    assert.throws(
      () => orchestrator.createChildRelationship(
        readOnlyChildInput(grandchildFence, GREAT_GRANDCHILD_ID, 'great-grandchild-request'),
      ),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_DEPTH_EXCEEDED'
      ),
    );

    const writeBase = {
      ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'write-b'),
      writeAccess: true,
    };
    assert.throws(
      () => orchestrator.createChildRelationship({
        ...writeBase,
        mergePolicy: 'none',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_MERGE_POLICY_REQUIRED'
      ),
    );
    assert.throws(
      () => orchestrator.createChildRelationship({
        ...writeBase,
        mergePolicy: 'validated_merge',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_PARALLEL_WRITES_UNSUPPORTED'
      ),
    );
    const writeRelationship = orchestrator.createChildRelationship({
      ...writeBase,
      serialization: 'serial',
      mergePolicy: 'validated_merge',
    });
    assert.equal(writeRelationship.relationship.writeAccess, true);
    assert.equal(writeRelationship.relationship.serialization, 'serial');
    assert.equal(writeRelationship.relationship.mergePolicy, 'validated_merge');

    await fixture.admitChild(CHILD_D_ID, 'child-d');
    assert.throws(
      () => fixture.makeOrchestrator({ maxFanout: 4, maxDepth: 2 }).createChildRelationship({
        ...readOnlyChildInput(fixture.parentFence, CHILD_D_ID, 'write-d-validator'),
        serialization: 'serial',
        writeAccess: true,
        mergePolicy: 'validated_merge',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_MERGE_VALIDATION_REQUIRED'
      ),
    );
    assert.throws(
      () => orchestrator.createChildRelationship({
        ...readOnlyChildInput(fixture.parentFence, CHILD_D_ID, 'write-d'),
        serialization: 'serial',
        writeAccess: true,
        mergePolicy: 'validated_merge',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_WRITE_SERIALIZATION_CONFLICT'
      ),
    );
  } finally {
    fixture.db.close();
  }
});

test('waiting parent releases its lease and resumes only after fresh merge validation passes', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'write-child-a');
    let validatorCalls = 0;
    let validatorFails = true;
    const orchestrator = fixture.makeOrchestrator({
      mergeValidator: ({ childRunId }) => {
        validatorCalls += 1;
        assert.equal(childRunId, CHILD_A_ID);
        if (validatorFails) throw new Error('Workspace changed after verification.');
      },
    });
    const relationship = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'write-child-a'),
      allowedCapabilities: ['tool.workspace.write'],
      writeAccess: true,
      serialization: 'serial',
      mergePolicy: 'validated_merge',
    }).relationship;
    const waiting = await orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    });
    assert.equal(waiting.state, 'waiting');
    assert.equal((await orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    })).id, waiting.id);
    const waitingParent = await fixture.coordinator.getRun(PARENT_RUN_ID);
    assert.equal(waitingParent?.lifecycleState, 'waiting_dependency');
    assert.equal(waitingParent?.leaseOwner, undefined);
    const releasedAttempt = await fixture.coordinator.getAttempt(fixture.parentFence.attemptId);
    assert.equal(releasedAttempt?.state, 'released');
    await assert.rejects(
      fixture.coordinator.renewLease({ fence: fixture.parentFence, leaseTtlMs: 30_000 }),
      (error: unknown) => error instanceof LeaseLostError,
    );

    const childFence = await fixture.claimRun(CHILD_A_ID, 30, 'worker:child-a');
    const completion = await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:child-a' },
    });
    assert.equal(completion.run.lifecycleState, 'completed');

    await assert.rejects(
      orchestrator.settleChild({ childRunId: CHILD_A_ID, outcome: 'completed' }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_MERGE_VALIDATION_FAILED'
      ),
    );
    assert.equal(validatorCalls, 1);
    assert.equal((await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState, 'waiting_dependency');
    assert.equal(orchestrator.getByChild(CHILD_A_ID)?.state, 'waiting');

    validatorFails = false;
    const settled = await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'completed',
      reason: 'validated child output',
    });
    assert.equal(settled.parentResumed, true);
    assert.equal(settled.relationship.state, 'completed');
    assert.equal(settled.relationship.id, relationship.id);
    assert.equal(validatorCalls, 2);
    const resumedParent = await fixture.coordinator.getRun(PARENT_RUN_ID);
    assert.equal(resumedParent?.lifecycleState, 'queued');
    assert.ok(resumedParent?.availableAt);
    const snapshot = await fixture.coordinator.getSnapshot(PARENT_RUN_ID);
    assert.equal(snapshot?.activeAttempt, undefined);
    const events = await fixture.coordinator.readEvents({ runId: PARENT_RUN_ID });
    assert.ok(events?.events.some((event) => (
      event.type === 'run.state_changed'
      && event.payload.toState === 'queued'
      && event.payload.reason === 'children_settled'
    )));
    const reClaimed = await fixture.coordinator.claimRun({
      runId: PARENT_RUN_ID,
      owner: 'worker:parent-2',
      bootId: BOOT_ID,
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:5555555555555555',
      boundaryDigest: 'boundary:sha256:6666666666666666',
      leaseTtlMs: 300_000,
      expectedState: 'queued',
    });
    assert.equal(reClaimed.attempt.epoch, 2);
  } finally {
    fixture.db.close();
  }
});

test('child budget reservations are transactionally capped and linked to relationships', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-a');
    await fixture.admitChild(CHILD_B_ID, 'budget-b');
    const orchestrator = fixture.makeOrchestrator();
    const base = readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-request-a');
    const first = orchestrator.createChildRelationship({
      ...base,
      budget: {
        unit: 'tokens',
        reserveUnits: 60,
        maxUnits: 100,
      },
    });
    assert.ok(first.relationship.budgetReservationId);
    assert.equal(orchestrator.createChildRelationship({
      ...base,
      budget: {
        unit: 'tokens',
        reserveUnits: 60,
        maxUnits: 100,
      },
    }).deduplicated, true);
    assert.throws(
      () => orchestrator.createChildRelationship(base),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_IDEMPOTENCY_CONFLICT'
      ),
    );
    const reservation = fixture.db.prepare(`
      SELECT request_key, state, reserved_units FROM usage_reservations WHERE id = ?
    `).get(first.relationship.budgetReservationId) as {
      request_key: string;
      state: string;
      reserved_units: number;
    };
    assert.equal(reservation.request_key, `orchestration:${PARENT_RUN_ID}:budget-request-a`);
    assert.equal(reservation.state, 'pending');
    assert.equal(Number(reservation.reserved_units), 60);

    assert.throws(
      () => orchestrator.createChildRelationship({
        ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'budget-request-b'),
        budget: {
          unit: 'tokens',
          reserveUnits: 50,
          maxUnits: 100,
        },
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'USAGE_BUDGET_EXCEEDED'
      ),
    );
    assert.equal(orchestrator.getByChild(CHILD_B_ID), undefined);
    assert.equal(
      Number((fixture.db.prepare('SELECT COUNT(*) AS count FROM usage_reservations').get() as {
        count: number;
      }).count),
      1,
    );
    const second = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'budget-request-b'),
      budget: {
        unit: 'tokens',
        reserveUnits: 40,
        maxUnits: 100,
      },
    });
    assert.ok(second.relationship.budgetReservationId);
    assert.equal(orchestrator.listChildren(PARENT_RUN_ID).length, 2);
  } finally {
    fixture.db.close();
  }
});

test('terminal child settlement records actual token usage on the parent budget reservation', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-actual-child');
    const orchestrator = fixture.makeOrchestrator();
    const created = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-actual-edge'),
      budget: {
        unit: 'tokens',
        reserveUnits: 60,
        maxUnits: 100,
      },
    });
    const reservationId = created.relationship.budgetReservationId;
    assert.ok(reservationId);
    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000901',
      runId: CHILD_A_ID,
      tokensTotal: 25,
      costUsd: 0.0125,
    });
    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000902',
      runId: CHILD_A_ID,
      tokensTotal: 15,
      costUsd: 0.02,
    });

    const childFence = await fixture.claimRun(CHILD_A_ID, 60, 'worker:budget-actual');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:budget-actual' },
    });
    const settled = await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'completed',
      reason: 'child completed with provider usage',
    });
    assert.equal(settled.relationship.state, 'completed');

    const reservation = readBudgetReservation(fixture.db, reservationId);
    assert.equal(reservation.run_id, PARENT_RUN_ID);
    assert.equal(reservation.state, 'known');
    assert.equal(Number(reservation.units), 40);
    assert.ok(Math.abs(Number(reservation.amount) - 0.0325) <= 1e-12);
    assert.equal(Number(reservation.reserved_units), 60);
    assert.equal(reservation.unknown_reason, null);

    await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'completed',
    });
    assert.deepEqual(readBudgetReservation(fixture.db, reservationId), reservation);
  } finally {
    fixture.db.close();
  }
});

test('terminal child without authoritative usage makes the budget reservation unknown and immutable', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-missing-child');
    const orchestrator = fixture.makeOrchestrator();
    const created = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-missing-edge'),
      budget: {
        unit: 'tokens',
        reserveUnits: 20,
        maxUnits: 100,
      },
    });
    const reservationId = created.relationship.budgetReservationId;
    assert.ok(reservationId);
    const childFence = await fixture.claimRun(CHILD_A_ID, 61, 'worker:budget-missing');
    await fixture.coordinator.transitionRun({
      fence: childFence,
      expectedState: 'running',
      nextState: 'failed',
      terminalReason: 'child process failed before reporting usage',
    });

    const settled = await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'failed',
    });
    assert.equal(settled.relationship.state, 'failed');
    const reservation = readBudgetReservation(fixture.db, reservationId);
    assert.equal(reservation.run_id, PARENT_RUN_ID);
    assert.equal(reservation.state, 'unknown');
    assert.equal(reservation.units, null);
    assert.equal(reservation.amount, null);
    assert.equal(reservation.unknown_reason, 'child_usage_unknown');

    await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'failed',
    });
    assert.deepEqual(readBudgetReservation(fixture.db, reservationId), reservation);

    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000903',
      runId: CHILD_A_ID,
      tokensTotal: 7,
      costUsd: 0.001,
    });
    await assert.rejects(
      orchestrator.settleChild({ childRunId: CHILD_A_ID, outcome: 'failed' }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'USAGE_SETTLEMENT_CONFLICT'
      ),
    );
    assert.deepEqual(readBudgetReservation(fixture.db, reservationId), reservation);
  } finally {
    fixture.db.close();
  }
});

test('canceled child budgets settle known usage while malformed usage fails closed as unknown', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-canceled-child');
    await fixture.admitChild(CHILD_B_ID, 'budget-malformed-child');
    const orchestrator = fixture.makeOrchestrator();
    const canceledRelationship = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-canceled-edge'),
      budget: {
        unit: 'tokens',
        reserveUnits: 30,
        maxUnits: 100,
      },
    });
    const malformedRelationship = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'budget-malformed-edge'),
      budget: {
        unit: 'tokens',
        reserveUnits: 20,
        maxUnits: 100,
      },
    });
    const canceledReservationId = canceledRelationship.relationship.budgetReservationId;
    const malformedReservationId = malformedRelationship.relationship.budgetReservationId;
    assert.ok(canceledReservationId);
    assert.ok(malformedReservationId);

    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000904',
      runId: CHILD_A_ID,
      tokensTotal: 12,
      costUsd: 0.004,
    });
    const canceledFence = await fixture.claimRun(CHILD_A_ID, 62, 'worker:budget-canceled');
    await fixture.coordinator.requestCancellation({
      runId: CHILD_A_ID,
      expectedState: 'running',
      reason: 'operator canceled child',
    });
    await fixture.coordinator.transitionRun({
      fence: canceledFence,
      expectedState: 'cancel_requested',
      nextState: 'canceled',
      terminalReason: 'operator canceled child',
    });
    await orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'canceled',
    });
    const canceledReservation = readBudgetReservation(fixture.db, canceledReservationId);
    assert.equal(canceledReservation.state, 'known');
    assert.equal(Number(canceledReservation.units), 12);
    assert.ok(Math.abs(Number(canceledReservation.amount) - 0.004) <= 1e-12);

    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000905',
      runId: CHILD_B_ID,
      tokensTotal: -5,
      costUsd: 0.01,
    });
    const malformedFence = await fixture.claimRun(CHILD_B_ID, 63, 'worker:budget-malformed');
    await fixture.coordinator.requestCancellation({
      runId: CHILD_B_ID,
      expectedState: 'running',
      reason: 'operator canceled malformed child',
    });
    await fixture.coordinator.transitionRun({
      fence: malformedFence,
      expectedState: 'cancel_requested',
      nextState: 'canceled',
      terminalReason: 'operator canceled malformed child',
    });
    await orchestrator.settleChild({
      childRunId: CHILD_B_ID,
      outcome: 'canceled',
    });
    const malformedReservation = readBudgetReservation(fixture.db, malformedReservationId);
    assert.equal(malformedReservation.state, 'unknown');
    assert.equal(malformedReservation.units, null);
    assert.equal(malformedReservation.amount, null);
    assert.equal(malformedReservation.unknown_reason, 'child_usage_malformed');
  } finally {
    fixture.db.close();
  }
});

test('child budget settlement supports explicit USD units and rejects tampered reservation ownership', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-usd-child');
    await fixture.admitChild(CHILD_B_ID, 'budget-unsupported-child');
    const orchestrator = fixture.makeOrchestrator();
    const usdRelationship = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-usd-edge'),
      budget: {
        unit: 'usd',
        reserveUnits: 1,
        maxUnits: 10,
      },
    });
    const unsupportedRelationship = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'budget-unsupported-edge'),
      budget: {
        unit: 'requests',
        reserveUnits: 1,
        maxUnits: 10,
      },
    });
    const usdReservationId = usdRelationship.relationship.budgetReservationId;
    const unsupportedReservationId = unsupportedRelationship.relationship.budgetReservationId;
    assert.ok(usdReservationId);
    assert.ok(unsupportedReservationId);

    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000906',
      runId: CHILD_A_ID,
      tokensTotal: 500,
      costUsd: 0.25,
    });
    const usdFence = await fixture.claimRun(CHILD_A_ID, 64, 'worker:budget-usd');
    await fixture.coordinator.completeRun({
      fence: usdFence,
      payload: { verifiedOutput: 'artifact:budget-usd' },
    });
    await orchestrator.settleChild({ childRunId: CHILD_A_ID, outcome: 'completed' });
    const usdReservation = readBudgetReservation(fixture.db, usdReservationId);
    assert.equal(usdReservation.state, 'known');
    assert.ok(Math.abs(Number(usdReservation.units) - 0.25) <= 1e-12);
    assert.ok(Math.abs(Number(usdReservation.amount) - 0.25) <= 1e-12);

    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000907',
      runId: CHILD_B_ID,
      tokensTotal: 3,
      costUsd: 0.001,
    });
    const unsupportedFence = await fixture.claimRun(
      CHILD_B_ID,
      65,
      'worker:budget-unsupported',
    );
    await fixture.coordinator.completeRun({
      fence: unsupportedFence,
      payload: { verifiedOutput: 'artifact:budget-unsupported' },
    });
    await orchestrator.settleChild({ childRunId: CHILD_B_ID, outcome: 'completed' });
    const unsupportedReservation = readBudgetReservation(
      fixture.db,
      unsupportedReservationId,
    );
    assert.equal(unsupportedReservation.state, 'unknown');
    assert.equal(unsupportedReservation.unknown_reason, 'child_usage_unit_unsupported');

    fixture.db.prepare(`
      UPDATE usage_reservations SET run_id = ? WHERE id = ?
    `).run(CHILD_B_ID, unsupportedReservationId);
    await assert.rejects(
      orchestrator.settleChild({ childRunId: CHILD_B_ID, outcome: 'completed' }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_BUDGET_RESERVATION_CONFLICT'
      ),
    );
    assert.equal(
      readBudgetReservation(fixture.db, unsupportedReservationId).state,
      'unknown',
    );
  } finally {
    fixture.db.close();
  }
});

test('child budget integrity failure rolls back the relationship settlement transaction', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'budget-atomic-child');
    const orchestrator = fixture.makeOrchestrator();
    const created = orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'budget-atomic-edge'),
      budget: {
        unit: 'tokens',
        reserveUnits: 30,
        maxUnits: 100,
      },
    });
    const reservationId = created.relationship.budgetReservationId;
    assert.ok(reservationId);
    insertChildCostEvent({
      db: fixture.db,
      id: 'cost:agentdock::00000000-0000-4000-8000-000000000908',
      runId: CHILD_A_ID,
      tokensTotal: 11,
      costUsd: 0.002,
    });
    const childFence = await fixture.claimRun(CHILD_A_ID, 66, 'worker:budget-atomic');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:budget-atomic' },
    });
    fixture.db.prepare('UPDATE usage_reservations SET request_key = ? WHERE id = ?')
      .run(`orchestration:${CHILD_A_ID}:budget-atomic-edge`, reservationId);

    await assert.rejects(
      orchestrator.settleChild({ childRunId: CHILD_A_ID, outcome: 'completed' }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_BUDGET_RESERVATION_CONFLICT'
      ),
    );
    assert.equal(orchestrator.getByChild(CHILD_A_ID)?.state, 'pending');
    const reservation = readBudgetReservation(fixture.db, reservationId);
    assert.equal(reservation.state, 'pending');
    assert.equal(reservation.units, null);
  } finally {
    fixture.db.close();
  }
});

test('parent cancellation propagates to active descendants and relationship records', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'cancel-child-a');
    await fixture.admitChild(GRANDCHILD_ID, 'cancel-grandchild');
    const orchestrator = fixture.makeOrchestrator();
    orchestrator.createChildRelationship(
      readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'cancel-edge-a'),
    );
    const childFence = await fixture.claimRun(CHILD_A_ID, 40, 'worker:child-a');
    orchestrator.createChildRelationship(
      readOnlyChildInput(childFence, GRANDCHILD_ID, 'cancel-edge-grandchild'),
    );

    const results = await orchestrator.cancelSubtree({
      runId: PARENT_RUN_ID,
      reason: 'operator canceled the subtree',
      requestedBy: PRINCIPAL_ID,
    });
    assert.deepEqual(
      new Set(results.map((result) => result.runId)),
      new Set([PARENT_RUN_ID, CHILD_A_ID, GRANDCHILD_ID]),
    );
    assert.equal(results.every((result) => result.applied), true);
    assert.equal((await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState, 'cancel_requested');
    assert.equal((await fixture.coordinator.getRun(CHILD_A_ID))?.lifecycleState, 'cancel_requested');
    assert.equal((await fixture.coordinator.getRun(GRANDCHILD_ID))?.lifecycleState, 'cancel_requested');
    assert.equal(orchestrator.getByChild(CHILD_A_ID)?.state, 'cancel_requested');
    assert.equal(orchestrator.getByChild(GRANDCHILD_ID)?.state, 'cancel_requested');
  } finally {
    fixture.db.close();
  }
});

test('parent defer reconciles a child that already reached a terminal lifecycle', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'terminal-before-defer');
    const orchestrator = fixture.makeOrchestrator();
    orchestrator.createChildRelationship(
      readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'terminal-before-defer-edge'),
    );
    const childFence = await fixture.claimRun(CHILD_A_ID, 50, 'worker:terminal-child');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:terminal-child' },
    });

    const deferred = await orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    });

    assert.equal(deferred.state, 'completed');
    const parent = await fixture.coordinator.getRun(PARENT_RUN_ID);
    assert.equal(parent?.lifecycleState, 'queued');
    assert.equal(parent?.leaseOwner, undefined);
    const released = await fixture.coordinator.getAttempt(fixture.parentFence.attemptId);
    assert.equal(released?.state, 'released');
    assert.equal(
      await orchestrator.deferParentForChildren({
        fence: fixture.parentFence,
        childRunId: CHILD_A_ID,
      }).then((relationship) => relationship.state),
      'completed',
    );
  } finally {
    fixture.db.close();
  }
});

test('concurrent parent defer and merge validation share one validation and resume the parent', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'concurrent-merge-child');
    let validationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      validationStarted = resolve;
    });
    let releaseValidation!: () => void;
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    let validationCalls = 0;
    const orchestrator = fixture.makeOrchestrator({
      mergeValidator: async () => {
        validationCalls += 1;
        validationStarted();
        await validationGate;
      },
    });
    orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'concurrent-merge-edge'),
      allowedCapabilities: ['tool.workspace.write'],
      writeAccess: true,
      serialization: 'serial',
      mergePolicy: 'validated_merge',
    });
    const childFence = await fixture.claimRun(CHILD_A_ID, 51, 'worker:merge-child');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:merge-child' },
    });

    const settlement = orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'completed',
    });
    await started;
    await assert.rejects(
      orchestrator.settleChild({
        childRunId: CHILD_A_ID,
        outcome: 'failed',
      }),
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_CHILD_STATE_CONFLICT'
      ),
    );
    const deferral = orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    });
    await waitFor(
      async () => (
        (await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState
        === 'waiting_dependency'
      ),
      'parent to release its lease while validation is pending',
    );
    await new Promise((resolve) => setImmediate(resolve));
    releaseValidation();
    const [settled, deferred] = await Promise.all([settlement, deferral]);

    assert.equal(validationCalls, 1);
    assert.equal(settled.parentResumed, true);
    assert.equal(settled.relationship.state, 'completed');
    assert.equal(deferred.state, 'completed');
    assert.equal((await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState, 'queued');
  } finally {
    fixture.db.close();
  }
});

test('merge validation cannot overwrite a cancellation request', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'cancel-validation-child');
    let validationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      validationStarted = resolve;
    });
    let releaseValidation!: () => void;
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const orchestrator = fixture.makeOrchestrator({
      mergeValidator: async () => {
        validationStarted();
        await validationGate;
      },
    });
    orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'cancel-validation-edge'),
      allowedCapabilities: ['tool.workspace.write'],
      writeAccess: true,
      serialization: 'serial',
      mergePolicy: 'validated_merge',
    });
    const childFence = await fixture.claimRun(CHILD_A_ID, 52, 'worker:cancel-validation');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:cancel-validation' },
    });
    const settlement = orchestrator.settleChild({
      childRunId: CHILD_A_ID,
      outcome: 'completed',
    });
    await started;
    await orchestrator.cancelSubtree({
      runId: PARENT_RUN_ID,
      reason: 'operator canceled during merge validation',
      requestedBy: PRINCIPAL_ID,
    });
    releaseValidation();

    await assert.rejects(
      settlement,
      (error: unknown) => (
        error instanceof OrchestrationError
        && error.code === 'ORCHESTRATION_CANCELLATION_CONFLICT'
      ),
    );
    assert.equal(orchestrator.getByChild(CHILD_A_ID)?.state, 'cancel_requested');
    assert.equal(
      (await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState,
      'cancel_requested',
    );
  } finally {
    fixture.db.close();
  }
});

test('terminal child reconciliation reports retryable failures and resumes after all settle', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'reconcile-read-child');
    await fixture.admitChild(CHILD_B_ID, 'reconcile-write-child');
    let validationFails = true;
    const orchestrator = fixture.makeOrchestrator({
      mergeValidator: () => {
        if (validationFails) throw new Error('Workspace branch is not ready.');
      },
    });
    orchestrator.createChildRelationship(
      readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'reconcile-read-edge'),
    );
    orchestrator.createChildRelationship({
      ...readOnlyChildInput(fixture.parentFence, CHILD_B_ID, 'reconcile-write-edge'),
      allowedCapabilities: ['tool.workspace.write'],
      writeAccess: true,
      serialization: 'serial',
      mergePolicy: 'validated_merge',
    });
    await orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    });
    const readFence = await fixture.claimRun(CHILD_A_ID, 53, 'worker:reconcile-read');
    const writeFence = await fixture.claimRun(CHILD_B_ID, 54, 'worker:reconcile-write');
    await fixture.coordinator.completeRun({
      fence: readFence,
      payload: { verifiedOutput: 'artifact:reconcile-read' },
    });
    await fixture.coordinator.completeRun({
      fence: writeFence,
      payload: { verifiedOutput: 'artifact:reconcile-write' },
    });

    const first = await orchestrator.reconcileTerminalChildren();
    assert.deepEqual(first.settled.map((entry) => entry.relationship.childRunId), [CHILD_A_ID]);
    assert.equal(first.failed.length, 1);
    assert.equal(first.failed[0]?.childRunId, CHILD_B_ID);
    assert.equal(first.failed[0]?.code, 'ORCHESTRATION_MERGE_VALIDATION_FAILED');
    assert.equal(orchestrator.getByChild(CHILD_A_ID)?.state, 'completed');
    assert.notEqual(orchestrator.getByChild(CHILD_B_ID)?.state, 'completed');
    assert.equal(
      (await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState,
      'waiting_dependency',
    );

    validationFails = false;
    const second = await orchestrator.reconcileTerminalChildren();
    assert.deepEqual(second.settled.map((entry) => entry.relationship.childRunId), [CHILD_B_ID]);
    assert.equal(second.failed.length, 0);
    assert.equal(orchestrator.getByChild(CHILD_B_ID)?.state, 'completed');
    assert.equal((await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState, 'queued');
  } finally {
    fixture.db.close();
  }
});

test('reconciliation resumes a waiting parent left with only terminal relationships', async () => {
  const fixture = await createFixture();
  try {
    await fixture.admitChild(CHILD_A_ID, 'waiting-parent-recovery');
    const orchestrator = fixture.makeOrchestrator();
    orchestrator.createChildRelationship(
      readOnlyChildInput(fixture.parentFence, CHILD_A_ID, 'waiting-parent-recovery-edge'),
    );
    await orchestrator.deferParentForChildren({
      fence: fixture.parentFence,
      childRunId: CHILD_A_ID,
    });
    const childFence = await fixture.claimRun(CHILD_A_ID, 55, 'worker:waiting-parent-child');
    await fixture.coordinator.completeRun({
      fence: childFence,
      payload: { verifiedOutput: 'artifact:waiting-parent-child' },
    });
    fixture.db.prepare(`
      UPDATE run_relationships SET state = 'completed', completed_at = ?
      WHERE child_run_id = ?
    `).run('2026-12-20T09:01:00.000Z', CHILD_A_ID);

    const result = await orchestrator.reconcileTerminalChildren();

    assert.deepEqual(result.resumedParents, [PARENT_RUN_ID]);
    assert.equal((await fixture.coordinator.getRun(PARENT_RUN_ID))?.lifecycleState, 'queued');
  } finally {
    fixture.db.close();
  }
});
