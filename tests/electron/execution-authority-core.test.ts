import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type {
  CanonicalRunLifecycle,
  RunId,
} from '@cc/superai-contracts';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import {
  asAttemptId,
  asOperationId,
  asPrincipalId,
  asRunId,
  asSubmissionId,
  canonicalJson,
  DefaultRunCoordinator,
  IdempotencyConflictError,
  LeaseLostError,
  RunClaimConflictError,
  RunConflictError,
  RunInvalidTransitionError,
  RunStateConflictError,
  RunValidationError,
  SqliteRunStore,
  type ClaimRunInput,
  type RunCoordinator,
  type RunFence,
  type RunStore,
} from '../../apps/daemon/src/execution/index.js';
import { ManagedRunAuthority } from '../../apps/daemon/src/execution/managed-run-authority.js';
import { OperationBarrierError } from '../../apps/daemon/src/execution/operation-contracts.js';

const NOW = '2026-12-20T09:00:00.000Z';
const WORKSPACE_ID = 'agentdock';
const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000010';
const THREAD_ID_2 = 'thread:agentdock::00000000-0000-4000-8000-000000000011';
const SESSION_ID = '00000000-0000-4000-8000-000000000010';
const SESSION_ID_2 = '00000000-0000-4000-8000-000000000011';
const PRINCIPAL_ID = asPrincipalId('principal:00000000-0000-4000-8000-000000000001');
const PRINCIPAL_ID_2 = asPrincipalId('principal:00000000-0000-4000-8000-000000000002');
const RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000');
const RUN_ID_2 = asRunId('run:agentdock::00000000-0000-4000-8000-000000000102:1734685200001');
const RUN_ID_3 = asRunId('run:agentdock::00000000-0000-4000-8000-000000000103:1734685200002');
const RUN_ID_4 = asRunId('run:agentdock::00000000-0000-4000-8000-000000000104:1734685200003');
const ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000201');
const ATTEMPT_ID_2 = asAttemptId('attempt:00000000-0000-4000-8000-000000000202');
const ATTEMPT_ID_3 = asAttemptId('attempt:00000000-0000-4000-8000-000000000203');
const SUBMISSION_ID = asSubmissionId('submission:00000000-0000-4000-8000-000000000301');
const SUBMISSION_ID_2 = asSubmissionId('submission:00000000-0000-4000-8000-000000000302');
const SUBMISSION_ID_3 = asSubmissionId('submission:00000000-0000-4000-8000-000000000303');
const SUBMISSION_ID_4 = asSubmissionId('submission:00000000-0000-4000-8000-000000000304');
const REQUEST_ID = 'request:00000000-0000-4000-8000-000000000401';
const REQUEST_ID_2 = 'request:00000000-0000-4000-8000-000000000402';
const REQUEST_ID_3 = 'request:00000000-0000-4000-8000-000000000403';
const BOOT_ID = 'boot:00000000-0000-4000-8000-000000000501';
const BOOT_ID_2 = 'boot:00000000-0000-4000-8000-000000000502';
const SHORT_LEASE_TTL_MS = 300;
const SHORT_LEASE_RENEWAL_MS = 60;

type Fixture = {
  db: DatabaseSync;
  store: RunStore;
  coordinator: RunCoordinator;
};

function insertThread(db: DatabaseSync, threadId: string, sessionId: string): void {
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(threadId, WORKSPACE_ID, sessionId, `pi:${WORKSPACE_ID}:${sessionId}`, 'Execution test', 'pi-durable', NOW, NOW);
}

function createFixture(): Fixture {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date(NOW) });
  insertThread(db, THREAD_ID, SESSION_ID);
  insertThread(db, THREAD_ID_2, SESSION_ID_2);
  const sqliteStore = new SqliteRunStore(db);
  const store: RunStore = sqliteStore;
  const coordinator: RunCoordinator = new DefaultRunCoordinator(store);
  return { db, store, coordinator };
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const fixture = createFixture();
  try {
    await run(fixture);
  } finally {
    fixture.db.close();
  }
}

function countRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number | bigint };
  return Number(row.count);
}

function eventSeqs(db: DatabaseSync, runId: RunId): number[] {
  const rows = db.prepare(
    'SELECT seq FROM run_events WHERE run_id = ? ORDER BY seq ASC',
  ).all(runId) as Array<{ seq: number | bigint }>;
  return rows.map((row) => Number(row.seq));
}

async function admitRun(
  coordinator: RunCoordinator,
  overrides: {
    runId?: RunId;
    submissionId?: ReturnType<typeof asSubmissionId>;
    threadId?: string;
    requestId?: string;
    principalId?: ReturnType<typeof asPrincipalId>;
    scope?: string;
    operationKind?: string;
    identity?: unknown;
    payload?: unknown;
  } = {},
): Promise<Awaited<ReturnType<RunCoordinator['admitRun']>>> {
  return coordinator.admitRun({
    runId: overrides.runId ?? RUN_ID,
    submissionId: overrides.submissionId ?? SUBMISSION_ID,
    threadId: overrides.threadId ?? THREAD_ID,
    requestId: overrides.requestId ?? REQUEST_ID,
    operationKind: overrides.operationKind ?? 'message',
    runtimeType: 'pi-durable',
    principalId: overrides.principalId ?? PRINCIPAL_ID,
    ...(overrides.scope !== undefined ? { scope: overrides.scope } : {}),
    kind: 'external',
    ...(overrides.identity !== undefined ? { identity: overrides.identity } : {}),
    payload: overrides.payload ?? { prompt: 'Inspect repository', model: 'gpt-5' },
  });
}

function claimInput(overrides: Partial<ClaimRunInput> = {}): ClaimRunInput {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    owner: 'worker:core-1',
    bootId: BOOT_ID,
    runtimeType: 'pi-durable',
    configDigest: 'config:sha256:1111111111111111',
    boundaryDigest: 'boundary:sha256:2222222222222222',
    leaseTtlMs: 60_000,
    expectedState: 'queued',
    ...overrides,
  };
}

function fenceFrom(
  claim: Awaited<ReturnType<RunCoordinator['claimRun']>>,
  overrides: Partial<RunFence> = {},
): RunFence {
  return {
    runId: claim.run.id,
    attemptId: claim.attempt.id,
    epoch: claim.attempt.epoch,
    owner: claim.attempt.workerId,
    ...overrides,
  };
}

function expireLease(db: DatabaseSync, runId: RunId, attemptId: ReturnType<typeof asAttemptId>): void {
  db.prepare(`
    UPDATE runs
    SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 seconds')
    WHERE id = ?
  `).run(runId);
  db.prepare(`
    UPDATE run_attempts
    SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 seconds')
    WHERE id = ?
  `).run(attemptId);
}

async function expectLeaseLost(
  promise: Promise<unknown>,
  reason?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LeaseLostError);
    assert.equal(error.statusCode, 409);
    if (reason) assert.equal(error.reason, reason);
    return true;
  });
}

async function expectRunConflict(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof RunConflictError);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, 409);
    assert.doesNotMatch(error.message, /UNIQUE constraint failed/i);
    return true;
  });
}

async function expectOperationBarrier(
  promise: Promise<unknown>,
  expected: { operationId?: string; batchId?: string; reconciliationCaseId?: string } = {},
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof OperationBarrierError);
    assert.equal(error.code, 'OPERATION_BARRIER');
    assert.equal(error.statusCode, 409);
    if (expected.operationId) assert.equal(error.blocker.operationId, expected.operationId);
    if (expected.batchId) assert.equal(error.blocker.batchId, expected.batchId);
    if (expected.reconciliationCaseId) {
      assert.equal(error.blocker.reconciliationCaseId, expected.reconciliationCaseId);
    }
    return true;
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition.');
    await delay(10);
  }
}

function countLeaseRenewals(coordinator: RunCoordinator): { readonly count: () => number } {
  const original = coordinator.renewLease.bind(coordinator);
  let renewals = 0;
  coordinator.renewLease = async (input) => {
    renewals += 1;
    return original(input);
  };
  return { count: () => renewals };
}

function insertToolOperation(
  db: DatabaseSync,
  state: string,
  operationId: string,
  attemptId: string = ATTEMPT_ID,
): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
      capability_id, schema_digest, policy_digest, effect_class,
      state, observation_mode, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, 'input-digest', 'tool.bash', 'schema-digest', 'policy-digest',
      'non_idempotent_write', ?, 'managed', ?, ?)
  `).run(operationId, RUN_ID, attemptId, `op-${state}`, state, NOW, NOW);
}

function insertOperationBatch(db: DatabaseSync, state: string, batchId: string): void {
  db.prepare(`
    INSERT INTO operation_batches (
      id, run_id, attempt_id, attempt_epoch, batch_key, batch_digest, state,
      barrier_reason, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, 'batch-digest', ?, ?, ?, ?)
  `).run(
    batchId,
    RUN_ID,
    ATTEMPT_ID,
    `batch-${state}`,
    state,
    state === 'blocked' ? 'operation_unknown' : null,
    NOW,
    NOW,
  );
}

function insertReconciliationCase(db: DatabaseSync, state: string, caseId: string): void {
  db.prepare(`
    INSERT INTO reconciliation_cases (
      id, run_id, operation_id, state, version, evidence_json, created_at, updated_at
    ) VALUES (?, ?, NULL, ?, 1, '{}', ?, ?)
  `).run(caseId, RUN_ID, state, NOW, NOW);
}

test('SqliteRunStore configures a busy timeout', async () => {
  await withFixture(async ({ db }) => {
    const row = db.prepare('PRAGMA busy_timeout').get() as { timeout: number | bigint };
    assert.equal(Number(row.timeout), 5000);
  });
});

test('admission is canonically idempotent and conflicting request reuse returns 409 without writes', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const first = await admitRun(coordinator);
    assert.equal(first.deduplicated, false);
    assert.equal(first.run.id, RUN_ID);
    assert.equal(first.run.lifecycleState, 'queued');
    assert.equal(first.run.legacyBaseline, false);
    assert.equal(first.run.currentAttemptEpoch, 0);
    assert.equal(first.run.workspaceId, WORKSPACE_ID);
    assert.equal(first.submissionId, SUBMISSION_ID);
    assert.equal(first.event?.seq, 1);
    assert.equal(first.event?.type, 'run.admitted');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1]);

    const submission = db.prepare(
      'SELECT status, digest, payload_json FROM thread_submissions WHERE run_id = ?',
    ).get(RUN_ID) as { status: string; digest: string; payload_json: string };
    assert.equal(submission.status, 'pending');
    assert.match(submission.digest, /^[a-f0-9]{64}$/);
    assert.equal(countRows(db, 'run_attempts'), 0);

    const reordered = await admitRun(coordinator, {
      payload: { model: 'gpt-5', prompt: 'Inspect repository' },
    });
    assert.equal(reordered.deduplicated, true);
    assert.equal(reordered.run.id, RUN_ID);
    assert.equal(reordered.submissionId, SUBMISSION_ID);
    assert.equal(reordered.event, undefined);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1]);
    assert.equal(countRows(db, 'runs'), 1);
    assert.equal(countRows(db, 'thread_submissions'), 1);

    await assert.rejects(
      admitRun(coordinator, { payload: { prompt: 'Changed request', model: 'gpt-5' } }),
      (error: unknown) => {
        assert.ok(error instanceof IdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    await assert.rejects(
      admitRun(coordinator, {
        identity: { prompt: 'Inspect repository', model: 'gpt-5' },
        payload: { prompt: 'Changed payload with original identity', model: 'gpt-5' },
      }),
      (error: unknown) => {
        assert.ok(error instanceof IdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    assert.equal(countRows(db, 'runs'), 1);
    assert.equal(countRows(db, 'thread_submissions'), 1);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1]);

    const independent = await admitRun(coordinator, {
      runId: RUN_ID_2,
      submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000302'),
      threadId: THREAD_ID_2,
      requestId: REQUEST_ID_2,
      principalId: PRINCIPAL_ID_2,
    });
    assert.equal(independent.deduplicated, false);
    assert.equal(independent.run.id, RUN_ID_2);
    assert.equal(countRows(db, 'runs'), 2);
    assert.notEqual(independent.run.id, first.run.id);
  });
});

test('admission idempotency isolates principals, scopes, and threads', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const scopeA = 'workspace:agentdock:alpha';
    const scopeB = 'workspace:agentdock:beta';

    const first = await admitRun(coordinator, { scope: scopeA });
    const otherScope = await admitRun(coordinator, {
      runId: RUN_ID_2,
      submissionId: SUBMISSION_ID_2,
      scope: scopeB,
    });
    const otherPrincipal = await admitRun(coordinator, {
      runId: RUN_ID_3,
      submissionId: SUBMISSION_ID_3,
      principalId: PRINCIPAL_ID_2,
      scope: scopeA,
    });
    const otherThread = await admitRun(coordinator, {
      runId: RUN_ID_4,
      submissionId: SUBMISSION_ID_4,
      threadId: THREAD_ID_2,
      scope: scopeA,
    });

    assert.equal(first.deduplicated, false);
    assert.equal(otherScope.deduplicated, false);
    assert.equal(otherPrincipal.deduplicated, false);
    assert.equal(otherThread.deduplicated, false);
    assert.deepEqual(
      [first.run.id, otherScope.run.id, otherPrincipal.run.id, otherThread.run.id],
      [RUN_ID, RUN_ID_2, RUN_ID_3, RUN_ID_4],
    );
    assert.equal(countRows(db, 'runs'), 4);
    assert.equal(countRows(db, 'thread_submissions'), 4);

    const retried = await admitRun(coordinator, { scope: scopeA });
    assert.equal(retried.deduplicated, true);
    assert.equal(retried.run.id, RUN_ID);
    assert.equal(retried.submissionId, SUBMISSION_ID);
    assert.equal(countRows(db, 'runs'), 4);
    assert.equal(countRows(db, 'thread_submissions'), 4);
  });
});

test('duplicate run IDs, submission IDs, and request keys return stable conflicts', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);

    await expectRunConflict(
      admitRun(coordinator, {
        runId: RUN_ID,
        submissionId: SUBMISSION_ID_2,
        requestId: REQUEST_ID_2,
      }),
      'RUN_ID_CONFLICT',
    );
    await expectRunConflict(
      admitRun(coordinator, {
        runId: RUN_ID_2,
        submissionId: SUBMISSION_ID,
        requestId: REQUEST_ID_2,
      }),
      'SUBMISSION_ID_CONFLICT',
    );
    await assert.rejects(
      admitRun(coordinator, {
        runId: RUN_ID_2,
        submissionId: SUBMISSION_ID_2,
        payload: { prompt: 'Different request', model: 'gpt-5' },
      }),
      (error: unknown) => {
        assert.ok(error instanceof IdempotencyConflictError);
        assert.equal(error.code, 'IDEMPOTENCY_CONFLICT');
        assert.equal(error.statusCode, 409);
        assert.doesNotMatch(error.message, /UNIQUE constraint failed/i);
        return true;
      },
    );
    assert.equal(countRows(db, 'runs'), 1);
    assert.equal(countRows(db, 'thread_submissions'), 1);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1]);
  });
});

test('canonical admission JSON rejects non-finite numbers without writes', async () => {
  await withFixture(async ({ db, coordinator }) => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(
        () => canonicalJson({ nested: [value] }),
        (error: unknown) => {
          assert.ok(error instanceof RunValidationError);
          assert.equal(error.statusCode, 400);
          return true;
        },
      );
    }

    await assert.rejects(
      admitRun(coordinator, { payload: { prompt: 'Bad number', temperature: Number.NaN } }),
      (error: unknown) => {
        assert.ok(error instanceof RunValidationError);
        return true;
      },
    );
    assert.equal(countRows(db, 'runs'), 0);
    assert.equal(countRows(db, 'thread_submissions'), 0);
    assert.equal(countRows(db, 'run_events'), 0);
  });
});

test('admission rolls back run, submission, and admitted event together on persistence failure', async () => {
  await withFixture(async ({ db, coordinator }) => {
    db.exec(`
      CREATE TRIGGER fail_admission_event
      BEFORE INSERT ON run_events
      WHEN NEW.type = 'run.admitted'
      BEGIN
        SELECT RAISE(ABORT, 'injected admission event failure');
      END
    `);
    await assert.rejects(admitRun(coordinator), /injected admission event failure/);
    assert.equal(countRows(db, 'runs'), 0);
    assert.equal(countRows(db, 'thread_submissions'), 0);
    assert.equal(countRows(db, 'run_events'), 0);
  });
});

test('concurrent claims through separate store instances admit one active Attempt', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const secondCoordinator = new DefaultRunCoordinator(new SqliteRunStore(db));
    const results = await Promise.allSettled([
      coordinator.claimRun(claimInput()),
      secondCoordinator.claimRun(claimInput({
        attemptId: ATTEMPT_ID_2,
        owner: 'worker:core-2',
        bootId: BOOT_ID_2,
      })),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected');
    assert.ok(rejected.reason instanceof RunClaimConflictError);
    assert.equal(rejected.reason.statusCode, 409);
    const activeAttempts = db.prepare(`
      SELECT COUNT(*) AS count FROM run_attempts
      WHERE run_id = ? AND state IN ('claiming', 'active', 'running')
    `).get(RUN_ID) as { count: number | bigint };
    assert.equal(Number(activeAttempts.count), 1);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);
    assert.equal((await coordinator.getRun(RUN_ID))?.currentAttemptEpoch, 1);
  });
});

test('claim increments epoch, enforces a single active attempt, and renew/release are fenced', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    assert.equal(claimed.attempt.id, ATTEMPT_ID);
    assert.equal(claimed.attempt.epoch, 1);
    assert.equal(claimed.attempt.state, 'active');
    assert.equal(claimed.run.lifecycleState, 'running');
    assert.equal(claimed.run.currentAttemptEpoch, 1);
    assert.equal(claimed.run.leaseOwner, 'worker:core-1');
    assert.equal(claimed.run.leaseExpiresAt, claimed.leaseExpiresAt);
    assert.deepEqual(claimed.events.map((event) => event.type), ['run.claimed']);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);
    const projected = db.prepare('SELECT status FROM thread_submissions WHERE run_id = ?').get(RUN_ID) as { status: string };
    assert.equal(projected.status, 'running');

    await assert.rejects(
      coordinator.claimRun(claimInput({
        attemptId: ATTEMPT_ID_2,
        owner: 'worker:core-2',
        bootId: BOOT_ID_2,
        expectedState: undefined,
      })),
      (error: unknown) => {
        assert.ok(error instanceof RunClaimConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);
    assert.throws(() => {
      db.prepare(`
        INSERT INTO run_attempts (
          id, run_id, epoch, worker_id, boot_id, runtime_type, state, lease_expires_at,
          heartbeat_at, config_digest, boundary_digest, created_at, updated_at
        ) VALUES (?, ?, 2, 'worker:rogue', ?, 'pi-durable', 'active', ?, ?, 'c', 'b', ?, ?)
      `).run(ATTEMPT_ID_2, RUN_ID, BOOT_ID_2, claimed.leaseExpiresAt, NOW, NOW, NOW);
    }, /UNIQUE constraint failed/);

    const fence = fenceFrom(claimed);
    const renewed = await coordinator.renewLease({ fence, leaseTtlMs: 120_000 });
    assert.equal(renewed.attempt.heartbeatAt, renewed.heartbeatAt);
    assert.equal(renewed.leaseExpiresAt, renewed.attempt.leaseExpiresAt);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);

    await expectLeaseLost(coordinator.renewLease({
      fence: { ...fence, owner: 'worker:stale-owner' },
      leaseTtlMs: 60_000,
    }), 'owner_mismatch');
    await expectLeaseLost(coordinator.releaseAttempt({
      fence: { ...fence, epoch: fence.epoch + 1 },
      reason: 'stale release',
    }), 'stale_epoch');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);

    const released = await coordinator.releaseAttempt({ fence, reason: 'worker draining' });
    assert.equal(released.attempt.state, 'released');
    assert.equal(released.run.leaseOwner, undefined);
    assert.equal(released.run.leaseExpiresAt, undefined);
    assert.deepEqual(released.events.map((event) => event.type), ['attempt.state_changed']);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);

    await expectLeaseLost(coordinator.renewLease({ fence, leaseTtlMs: 60_000 }));
    const reclaimed = await coordinator.claimRun(claimInput({
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
      expectedState: 'running',
    }));
    assert.equal(reclaimed.attempt.epoch, 2);
    assert.equal(reclaimed.run.currentAttemptEpoch, 2);
    assert.equal(reclaimed.run.leaseOwner, 'worker:core-2');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);
    await expectLeaseLost(coordinator.renewLease({ fence, leaseTtlMs: 60_000 }));
  });
});

test('ordinary claim rejects runs parked for reconciliation', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const parked = await coordinator.transitionRun({
      fence: fenceFrom(claimed),
      expectedState: 'running',
      nextState: 'needs_reconciliation',
      terminalReason: 'provider outcome unknown',
    });
    assert.equal(parked.run.lifecycleState, 'needs_reconciliation');
    assert.equal(parked.attempt.state, 'released');
    assert.equal(parked.run.leaseOwner, undefined);

    await expectRunConflict(
      coordinator.claimRun(claimInput({
        attemptId: ATTEMPT_ID_2,
        owner: 'worker:core-2',
        bootId: BOOT_ID_2,
        expectedState: undefined,
      })),
      'RUN_CLAIM_CONFLICT',
    );
    assert.equal(countRows(db, 'run_attempts'), 1);
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);
  });
});

test('lease expiry fences stale owners and allows one epoch-incrementing takeover', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);
    expireLease(db, RUN_ID, ATTEMPT_ID);

    await expectLeaseLost(coordinator.renewLease({ fence, leaseTtlMs: 60_000 }), 'lease_expired');
    await expectLeaseLost(coordinator.transitionRun({
      fence,
      expectedState: 'running',
      nextState: 'waiting_approval',
    }), 'lease_expired');
    await expectLeaseLost(coordinator.appendEvent({
      fence,
      expectedState: 'running',
      type: 'operation.intent',
      payload: { operationId: 'operation:00000000-0000-4000-8000-000000000601' },
    }), 'lease_expired');
    await expectLeaseLost(coordinator.releaseAttempt({ fence, reason: 'late release' }), 'lease_expired');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);

    const takeover = await coordinator.claimRun(claimInput({
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
      expectedState: 'running',
    }));
    assert.equal(takeover.attempt.epoch, 2);
    assert.equal(takeover.attempt.state, 'active');
    assert.equal(takeover.run.leaseOwner, 'worker:core-2');
    assert.deepEqual(takeover.events.map((event) => event.type), ['attempt.state_changed', 'run.claimed']);
    assert.deepEqual(takeover.events.map((event) => event.attemptEpoch), [1, 2]);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);
    const attempts = db.prepare(
      'SELECT id, state FROM run_attempts WHERE run_id = ? ORDER BY epoch ASC',
    ).all(RUN_ID) as Array<{ id: string; state: string }>;
    assert.deepEqual(attempts.map((row) => ({ ...row })), [
      { id: ATTEMPT_ID, state: 'lost' },
      { id: ATTEMPT_ID_2, state: 'active' },
    ]);

    await expectLeaseLost(coordinator.transitionRun({
      fence,
      expectedState: 'running',
      nextState: 'completed',
    }));
    const newFence = fenceFrom(takeover);
    const waiting = await coordinator.transitionRun({
      fence: newFence,
      expectedState: 'running',
      nextState: 'waiting_approval',
    });
    assert.equal(waiting.run.lifecycleState, 'waiting_approval');
  });
});

test('fenced transitions bind state and event writes atomically with contiguous sequences', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);

    const waiting = await coordinator.transitionRun({
      fence,
      expectedState: 'running',
      nextState: 'waiting_approval',
      payload: { approvalId: 'approval:00000000-0000-4000-8000-000000000701' },
    });
    assert.equal(waiting.run.lifecycleState, 'waiting_approval');
    assert.equal(waiting.event.seq, 3);
    assert.equal(waiting.event.type, 'run.state_changed');
    assert.equal(waiting.event.payload.fromState, 'running');
    assert.equal(waiting.event.payload.toState, 'waiting_approval');
    const legacy = db.prepare('SELECT status FROM runs WHERE id = ?').get(RUN_ID) as { status: string };
    assert.equal(legacy.status, 'awaiting_input');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);

    await expectLeaseLost(coordinator.transitionRun({
      fence,
      expectedState: 'running',
      nextState: 'completed',
    }), 'expected_state_mismatch');
    await expectLeaseLost(coordinator.transitionRun({
      fence: { ...fence, attemptId: ATTEMPT_ID_2 },
      expectedState: 'waiting_approval',
      nextState: 'completed',
    }), 'attempt_not_found');
    await expectLeaseLost(coordinator.appendEvent({
      fence,
      expectedState: 'running',
      type: 'operation.intent',
      payload: {},
    }), 'expected_state_mismatch');
    assert.equal(countRows(db, 'run_events'), 3);

    db.exec(`
      CREATE TRIGGER fail_run_state_event
      BEFORE INSERT ON run_events
      WHEN NEW.type = 'run.state_changed'
      BEGIN
        SELECT RAISE(ABORT, 'injected transition event failure');
      END
    `);
    await assert.rejects(coordinator.transitionRun({
      fence,
      expectedState: 'waiting_approval',
      nextState: 'running',
    }), /injected transition event failure/);
    const afterRollback = db.prepare(`
      SELECT lifecycle_state, status, lease_owner, lease_expires_at FROM runs WHERE id = ?
    `).get(RUN_ID) as Record<string, unknown>;
    assert.equal(afterRollback.lifecycle_state, 'waiting_approval');
    assert.equal(afterRollback.status, 'awaiting_input');
    assert.equal(afterRollback.lease_owner, fence.owner);
    assert.ok(afterRollback.lease_expires_at);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);
    db.exec('DROP TRIGGER fail_run_state_event');

    const appended = await coordinator.appendEvent({
      fence,
      expectedState: 'waiting_approval',
      type: 'operation.intent',
      operationId: asOperationId('operation:00000000-0000-4000-8000-000000000601'),
      payload: { operationKey: 'tool-1' },
    });
    assert.equal(appended.event.seq, 4);
    assert.equal(appended.event.operationId, 'operation:00000000-0000-4000-8000-000000000601');
    await assert.rejects(
      coordinator.transitionRun({
        fence,
        expectedState: 'waiting_approval',
        nextState: 'failed',
        payload: { oversized: 'x'.repeat(65_537) },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunValidationError);
        assert.equal(error.statusCode, 400);
        return true;
      },
    );
    const stillWaiting = db.prepare('SELECT lifecycle_state FROM runs WHERE id = ?').get(RUN_ID) as { lifecycle_state: string };
    assert.equal(stillWaiting.lifecycle_state, 'waiting_approval');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);

    const resumed = await coordinator.transitionRun({
      fence,
      expectedState: 'waiting_approval',
      nextState: 'running',
    });
    assert.equal(resumed.run.lifecycleState, 'running');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4, 5]);
  });
});

test('cancellation intent and completion race resolve to one authoritative terminal outcome', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);

    const requested = await coordinator.requestCancellation({
      runId: RUN_ID,
      expectedState: 'running',
      reason: 'user requested stop',
      requestedBy: PRINCIPAL_ID,
    });
    assert.equal(requested.applied, true);
    assert.equal(requested.run.lifecycleState, 'cancel_requested');
    assert.ok(requested.run.cancelRequestedAt);
    assert.equal(requested.event?.type, 'run.cancel_requested');
    const repeated = await coordinator.requestCancellation({ runId: RUN_ID });
    assert.equal(repeated.applied, false);
    assert.equal(repeated.reason, 'already_requested');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);

    const completed = await coordinator.completeRun({
      fence,
      expectedState: 'running',
      payload: { resultRef: 'artifact:sha256:3333333333333333' },
    });
    assert.equal(completed.run.lifecycleState, 'completed');
    assert.equal(completed.run.terminalReason, 'completed_after_cancel_request');
    assert.ok(completed.run.cancelRequestedAt);
    assert.equal(completed.run.leaseOwner, undefined);
    assert.equal(completed.event.payload.completedAfterCancelRequest, true);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);
    const completedProjection = db.prepare('SELECT status FROM thread_submissions WHERE run_id = ?').get(RUN_ID) as { status: string };
    assert.equal(completedProjection.status, 'completed');

    await expectLeaseLost(coordinator.transitionRun({
      fence,
      expectedState: 'cancel_requested',
      nextState: 'canceled',
    }));
    const lateCancel = await coordinator.requestCancellation({ runId: RUN_ID });
    assert.equal(lateCancel.applied, false);
    assert.equal(lateCancel.reason, 'terminal');
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);

    await admitRun(coordinator, {
      runId: RUN_ID_2,
      submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000302'),
      requestId: REQUEST_ID_2,
      threadId: THREAD_ID_2,
    });
    const second = await coordinator.claimRun(claimInput({
      runId: RUN_ID_2,
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
    }));
    const secondFence = fenceFrom(second);
    await coordinator.requestCancellation({ runId: RUN_ID_2, expectedState: 'running' });
    const canceled = await coordinator.transitionRun({
      fence: secondFence,
      expectedState: 'cancel_requested',
      nextState: 'canceled',
      terminalReason: 'local planning stopped and operations terminal',
    });
    assert.equal(canceled.run.lifecycleState, 'canceled');
    assert.equal(canceled.run.terminalReason, 'local planning stopped and operations terminal');
    const canceledProjection = db.prepare('SELECT status FROM thread_submissions WHERE run_id = ?').get(RUN_ID_2) as { status: string };
    assert.equal(canceledProjection.status, 'interrupted');
    await expectLeaseLost(coordinator.completeRun({
      fence: secondFence,
      expectedState: 'cancel_requested',
    }));
    const stillCanceled = await coordinator.getRun(RUN_ID_2);
    assert.equal(stillCanceled?.lifecycleState, 'canceled');
    assert.deepEqual(eventSeqs(db, RUN_ID_2), [1, 2, 3, 4]);
  });
});

test('late attempt release cannot requeue cancel_requested or needs_reconciliation runs', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);
    await coordinator.requestCancellation({ runId: RUN_ID, expectedState: 'running' });

    await assert.rejects(
      coordinator.releaseAttempt({ fence, nextState: 'queued', reason: 'late release after cancel' }),
      (error: unknown) => {
        assert.ok(error instanceof RunInvalidTransitionError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    const stillCancelRequested = await coordinator.getRun(RUN_ID);
    assert.equal(stillCancelRequested?.lifecycleState, 'cancel_requested');
    assert.equal(stillCancelRequested?.leaseOwner, fence.owner);
    assert.equal((await coordinator.getAttempt(ATTEMPT_ID))?.state, 'active');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);

    const released = await coordinator.releaseAttempt({ fence, reason: 'late release after cancel' });
    assert.equal(released.run.lifecycleState, 'cancel_requested');
    assert.equal(released.attempt.state, 'released');
    assert.equal(released.run.leaseOwner, undefined);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3, 4]);
    const reclaimed = await coordinator.claimRun(claimInput({
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
      expectedState: 'cancel_requested',
    }));
    assert.equal(reclaimed.run.lifecycleState, 'cancel_requested');
    assert.equal(reclaimed.attempt.epoch, 2);
    await coordinator.renewLease({ fence: fenceFrom(reclaimed), leaseTtlMs: 60_000 });

    await admitRun(coordinator, {
      runId: RUN_ID_2,
      submissionId: SUBMISSION_ID_2,
      threadId: THREAD_ID_2,
      requestId: REQUEST_ID_2,
    });
    const second = await coordinator.claimRun(claimInput({
      runId: RUN_ID_2,
      attemptId: ATTEMPT_ID_3,
      owner: 'worker:core-3',
      bootId: BOOT_ID_2,
    }));
    db.prepare(`
      UPDATE runs SET lifecycle_state = 'needs_reconciliation', status = 'interrupted' WHERE id = ?
    `).run(RUN_ID_2);
    const previousSeqs = eventSeqs(db, RUN_ID_2);
    await assert.rejects(
      coordinator.releaseAttempt({
        fence: fenceFrom(second),
        expectedState: 'needs_reconciliation',
        nextState: 'queued',
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunInvalidTransitionError);
        return true;
      },
    );
    const stillParked = await coordinator.getRun(RUN_ID_2);
    assert.equal(stillParked?.lifecycleState, 'needs_reconciliation');
    assert.equal(stillParked?.leaseOwner, second.attempt.workerId);
    assert.equal((await coordinator.getAttempt(ATTEMPT_ID_3))?.state, 'active');
    assert.deepEqual(eventSeqs(db, RUN_ID_2), previousSeqs);
  });
});

test('snapshots and event cursors expose continuity watermarks and explicit resync signals', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);
    await coordinator.transitionRun({ fence, expectedState: 'running', nextState: 'waiting_approval' });
    await coordinator.transitionRun({ fence, expectedState: 'waiting_approval', nextState: 'running' });

    const snapshot = await coordinator.getSnapshot(RUN_ID);
    assert.ok(snapshot);
    assert.equal(snapshot.run.lifecycleState, 'running');
    assert.equal(snapshot.activeAttempt?.id, ATTEMPT_ID);
    assert.equal(snapshot.lastEventSeq, 4);
    assert.equal(snapshot.eventsStartSeq, 1);
    assert.equal('db' in snapshot, false);
    assert.equal('lifecycle_state' in snapshot.run, false);

    const initial = await coordinator.readEvents({ runId: RUN_ID });
    assert.ok(initial);
    assert.deepEqual(initial.events.map((event) => event.seq), [1, 2, 3, 4]);
    assert.equal(initial.afterSeq, 0);
    assert.equal(initial.lastEventSeq, 4);
    assert.equal(initial.eventsStartSeq, 1);
    assert.equal(initial.hasMore, false);
    assert.equal(initial.resyncRequired, false);
    assert.equal(initial.snapshot, undefined);

    const page = await coordinator.readEvents({ runId: RUN_ID, afterSeq: 1, limit: 2 });
    assert.ok(page);
    assert.deepEqual(page.events.map((event) => event.seq), [2, 3]);
    assert.equal(page.hasMore, true);
    const tail = await coordinator.readEvents({ runId: RUN_ID, afterSeq: 3, limit: 2 });
    assert.ok(tail);
    assert.deepEqual(tail.events.map((event) => event.seq), [4]);
    assert.equal(tail.hasMore, false);

    const ahead = await coordinator.readEvents({ runId: RUN_ID, afterSeq: 99 });
    assert.ok(ahead);
    assert.equal(ahead.resyncRequired, true);
    assert.deepEqual(ahead.events, []);
    assert.equal(ahead.snapshot?.lastEventSeq, 4);

    db.prepare('DELETE FROM run_events WHERE run_id = ? AND seq = 2').run(RUN_ID);
    const gapped = await coordinator.readEvents({ runId: RUN_ID, afterSeq: 0 });
    assert.ok(gapped);
    assert.equal(gapped.resyncRequired, true);
    assert.equal(gapped.snapshot?.lastEventSeq, 4);

    await admitRun(coordinator, {
      runId: RUN_ID_2,
      submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000302'),
      requestId: REQUEST_ID_2,
      threadId: THREAD_ID_2,
    });
    const second = await coordinator.claimRun(claimInput({
      runId: RUN_ID_2,
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
    }));
    await coordinator.transitionRun({
      fence: fenceFrom(second),
      expectedState: 'running',
      nextState: 'waiting_approval',
    });
    db.prepare('DELETE FROM run_events WHERE run_id = ? AND seq <= 1').run(RUN_ID_2);
    const retained = await coordinator.getSnapshot(RUN_ID_2);
    assert.equal(retained?.eventsStartSeq, 2);
    assert.equal(retained?.lastEventSeq, 3);
    const staleCursor = await coordinator.readEvents({ runId: RUN_ID_2, afterSeq: 0 });
    assert.ok(staleCursor);
    assert.equal(staleCursor.resyncRequired, true);
    assert.deepEqual(staleCursor.events, []);
    assert.equal(staleCursor.snapshot?.eventsStartSeq, 2);
    const validCursor = await coordinator.readEvents({ runId: RUN_ID_2, afterSeq: 1 });
    assert.ok(validCursor);
    assert.equal(validCursor.resyncRequired, false);
    assert.deepEqual(validCursor.events.map((event) => event.seq), [2, 3]);
  });
});

test('invalid fenced commands and lifecycle transitions fail closed without writes', async () => {
  await withFixture(async ({ db, coordinator }) => {
    await admitRun(coordinator);
    const claimed = await coordinator.claimRun(claimInput());
    const fence = fenceFrom(claimed);

    await assert.rejects(
      coordinator.renewLease({ fence, leaseTtlMs: 0 }),
      (error: unknown) => {
        assert.ok(error instanceof RunValidationError);
        assert.equal(error.statusCode, 400);
        return true;
      },
    );
    await assert.rejects(
      coordinator.transitionRun({
        fence,
        expectedState: 'running',
        nextState: 'completed',
        eventType: 'not.a.real.event' as never,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunValidationError);
        return true;
      },
    );
    await assert.rejects(
      coordinator.transitionRun({
        fence,
        expectedState: 'running',
        nextState: 'queued',
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunInvalidTransitionError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    await assert.rejects(
      coordinator.requestCancellation({ runId: RUN_ID, expectedState: 'queued' }),
      (error: unknown) => {
        assert.ok(error instanceof RunStateConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    const current = await coordinator.getRun(RUN_ID);
    assert.equal(current?.lifecycleState, 'running');
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);
    assert.equal(countRows(db, 'run_attempts'), 1);
    const snapshot = await coordinator.getSnapshot(RUN_ID);
    assert.equal(typeof snapshot?.lastEventSeq, 'number');
    assert.equal((await coordinator.readEvents({ runId: RUN_ID_3 })), undefined);
  });
});

test('managed authority fences bind boot ownership and reject starts after cancellation intent', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const authority = new ManagedRunAuthority(coordinator);
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);

    const wrongBootFence = { ...fence, bootId: BOOT_ID_2 } as RunFence;
    await expectLeaseLost(
      coordinator.renewLease({ fence: wrongBootFence, leaseTtlMs: 60_000 }),
      'boot_mismatch',
    );
    const currentFence = {
      ...fence,
      bootId: (fence as RunFence & { bootId?: string }).bootId,
    } as RunFence;
    await coordinator.renewLease({ fence: currentFence, leaseTtlMs: 60_000 });

    const staleBootAuthority = new ManagedRunAuthority(coordinator);
    await expectLeaseLost(
      staleBootAuthority.complete(RUN_ID),
      'active_attempt_owned_by_another_worker',
    );
    const stillRunning = await coordinator.getRun(RUN_ID);
    assert.equal(stillRunning?.lifecycleState, 'running');
    assert.equal((await coordinator.getSnapshot(RUN_ID))?.activeAttempt?.id, fence.attemptId);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2]);

    await coordinator.requestCancellation({
      runId: RUN_ID,
      expectedState: 'running',
      reason: 'cancel before begin',
    });
    await expectLeaseLost(
      authority.begin(RUN_ID, {
        runtimeType: 'pi-durable',
        configDigest: 'config:sha256:1111111111111111',
        boundaryDigest: 'boundary:sha256:2222222222222222',
      }),
      'run_state_not_claimable',
    );
    const cancelRequested = await coordinator.getRun(RUN_ID);
    assert.equal(cancelRequested?.lifecycleState, 'cancel_requested');
    assert.ok(cancelRequested?.cancelRequestedAt);
    assert.equal((await coordinator.getSnapshot(RUN_ID))?.activeAttempt?.id, fence.attemptId);
    assert.deepEqual(eventSeqs(db, RUN_ID), [1, 2, 3]);
  });
});

test('terminal run transitions reject every unresolved operation, active batch, and open reconciliation case', async () => {
  const operationStates = [
    'proposed',
    'waiting_approval',
    'accepted',
    'dispatching',
    'running',
    'unknown',
    'needs_reconciliation',
  ];
  for (const [index, state] of operationStates.entries()) {
    await withFixture(async ({ db, coordinator }) => {
      await admitRun(coordinator);
      const claimed = await coordinator.claimRun(claimInput());
      const fence = fenceFrom(claimed);
      const operationId = asOperationId(
        `operation:00000000-0000-4000-8000-${String(600 + index).padStart(12, '0')}`,
      );
      insertToolOperation(db, state, operationId);

      const beforeRun = await coordinator.getRun(RUN_ID);
      const beforeAttempt = await coordinator.getAttempt(ATTEMPT_ID);
      const beforeEvents = eventSeqs(db, RUN_ID);
      await expectOperationBarrier(
        coordinator.completeRun({ fence, expectedState: 'running' }),
        { operationId },
      );
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'running',
          nextState: 'failed',
        }),
        { operationId },
      );
      assert.deepEqual(await coordinator.getRun(RUN_ID), beforeRun);
      assert.deepEqual(await coordinator.getAttempt(ATTEMPT_ID), beforeAttempt);
      assert.deepEqual(eventSeqs(db, RUN_ID), beforeEvents);

      await coordinator.requestCancellation({
        runId: RUN_ID,
        expectedState: 'running',
        reason: `blocked by ${state}`,
      });
      const cancelRequested = await coordinator.getRun(RUN_ID);
      const eventsAfterCancel = eventSeqs(db, RUN_ID);
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'cancel_requested',
          nextState: 'canceled',
        }),
        { operationId },
      );
      assert.deepEqual(await coordinator.getRun(RUN_ID), cancelRequested);
      assert.equal((await coordinator.getAttempt(ATTEMPT_ID))?.state, 'active');
      assert.deepEqual(eventSeqs(db, RUN_ID), eventsAfterCancel);

      const parked = await coordinator.transitionRun({
        fence,
        expectedState: 'cancel_requested',
        nextState: 'needs_reconciliation',
      });
      assert.equal(parked.run.lifecycleState, 'needs_reconciliation');
    });
  }

  for (const state of ['intents_committed', 'dispatching', 'blocked']) {
    await withFixture(async ({ db, coordinator }) => {
      await admitRun(coordinator);
      const claimed = await coordinator.claimRun(claimInput());
      const fence = fenceFrom(claimed);
      const batchId = `batch:00000000-0000-4000-8000-${state === 'blocked' ? '700' : state === 'dispatching' ? '701' : '702'}`;
      insertOperationBatch(db, state, batchId);
      const beforeRun = await coordinator.getRun(RUN_ID);
      const beforeEvents = eventSeqs(db, RUN_ID);
      await expectOperationBarrier(
        coordinator.completeRun({ fence, expectedState: 'running' }),
        { batchId },
      );
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'running',
          nextState: 'failed',
        }),
        { batchId },
      );
      await coordinator.requestCancellation({ runId: RUN_ID, expectedState: 'running' });
      const cancelRequested = await coordinator.getRun(RUN_ID);
      const eventsAfterCancel = eventSeqs(db, RUN_ID);
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'cancel_requested',
          nextState: 'canceled',
        }),
        { batchId },
      );
      assert.deepEqual(await coordinator.getRun(RUN_ID), cancelRequested);
      assert.deepEqual(eventSeqs(db, RUN_ID), eventsAfterCancel);
      assert.equal(beforeRun?.lifecycleState, 'running');
      assert.equal(beforeEvents.length, 2);
    });
  }

  for (const state of ['open', 'in_progress']) {
    await withFixture(async ({ db, coordinator }) => {
      await admitRun(coordinator);
      const claimed = await coordinator.claimRun(claimInput());
      const fence = fenceFrom(claimed);
      const caseId = `reconciliation:00000000-0000-4000-8000-${state === 'open' ? '800' : '801'}`;
      insertReconciliationCase(db, state, caseId);
      const beforeRun = await coordinator.getRun(RUN_ID);
      await expectOperationBarrier(
        coordinator.completeRun({ fence, expectedState: 'running' }),
        { reconciliationCaseId: caseId },
      );
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'running',
          nextState: 'failed',
        }),
        { reconciliationCaseId: caseId },
      );
      await coordinator.requestCancellation({ runId: RUN_ID, expectedState: 'running' });
      const cancelRequested = await coordinator.getRun(RUN_ID);
      await expectOperationBarrier(
        coordinator.transitionRun({
          fence,
          expectedState: 'cancel_requested',
          nextState: 'canceled',
        }),
        { reconciliationCaseId: caseId },
      );
      assert.deepEqual(await coordinator.getRun(RUN_ID), cancelRequested);
      assert.notDeepEqual(cancelRequested, beforeRun);
    });
  }
});

test('managed authority completion and cancellation honor operation barriers', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const authority = new ManagedRunAuthority(coordinator);
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);
    const operationId = asOperationId('operation:00000000-0000-4000-8000-000000000901');
    insertToolOperation(db, 'unknown', operationId, fence.attemptId);

    const before = await coordinator.getRun(RUN_ID);
    await expectOperationBarrier(authority.complete(RUN_ID), { operationId });
    const afterBlockedComplete = await coordinator.getRun(RUN_ID);
    assert.equal(afterBlockedComplete?.lifecycleState, before?.lifecycleState);
    assert.equal(afterBlockedComplete?.cancelRequestedAt, before?.cancelRequestedAt);
    assert.equal(afterBlockedComplete?.terminalReason, before?.terminalReason);
    await expectOperationBarrier(authority.cancel(RUN_ID, 'user cancelled'), { operationId });
    const canceledIntent = await coordinator.getRun(RUN_ID);
    assert.equal(canceledIntent?.lifecycleState, 'cancel_requested');
    assert.ok(canceledIntent?.cancelRequestedAt);
    assert.equal((await coordinator.getSnapshot(RUN_ID))?.activeAttempt?.id, fence.attemptId);
  });
});

test('managed authority renews attempts beyond lease ttl and stops after completion', async () => {
  await withFixture(async ({ coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);
    const initialAttempt = await coordinator.getAttempt(fence.attemptId);
    assert.equal(initialAttempt?.state, 'active');
    assert.equal(renewals.count(), 0);

    await delay(650);

    const renewedAttempt = await coordinator.getAttempt(fence.attemptId);
    assert.equal(renewedAttempt?.state, 'active');
    assert.notEqual(renewedAttempt?.heartbeatAt, initialAttempt?.heartbeatAt);
    assert.ok(renewals.count() >= 2);
    await authority.complete(RUN_ID, { result: 'completed-after-long-task' });
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
    const settledRenewals = renewals.count();
    await delay(180);
    assert.equal(renewals.count(), settledRenewals);
  });
});

test('managed authority keeps waiting approval attempts alive beyond original lease ttl', async () => {
  await withFixture(async ({ coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);
    const initialAttempt = await coordinator.getAttempt(fence.attemptId);
    await authority.waitForApproval(RUN_ID);
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'waiting_approval');

    await delay(650);

    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'waiting_approval');
    const waitingAttempt = await coordinator.getAttempt(fence.attemptId);
    assert.equal(waitingAttempt?.state, 'active');
    assert.notEqual(waitingAttempt?.heartbeatAt, initialAttempt?.heartbeatAt);
    assert.ok(renewals.count() >= 2);
    await authority.complete(RUN_ID, { approved: true });
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
  });
});

test('managed authority stops renewal on lease loss and rejects stale fences', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);
    await waitFor(() => renewals.count() >= 1);
    const eventsBeforeLoss = eventSeqs(db, RUN_ID);

    expireLease(db, RUN_ID, fence.attemptId);
    await delay(180);
    const stoppedRenewals = renewals.count();
    await delay(120);
    assert.equal(renewals.count(), stoppedRenewals);

    await expectLeaseLost(authority.complete(RUN_ID), 'lease_expired');
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'running');
    assert.deepEqual(eventSeqs(db, RUN_ID), eventsBeforeLoss);
    const renewalsAfterStaleCompletion = renewals.count();
    await delay(180);
    assert.equal(renewals.count(), renewalsAfterStaleCompletion);
  });
});

test('managed authority renews rediscovered fences and rejects expired attempts without installing one', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: 60_000,
      leaseRenewalIntervalMs: 60_000,
    });
    const internals = authority as unknown as {
      readonly fences: Map<string, RunFence>;
      readonly heartbeats: Map<string, unknown>;
      forgetLease(runId: string): void;
    };
    const beginInput = {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    };
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Validate rediscovered fence' },
    });
    const fence = await authority.begin(RUN_ID, beginInput);
    assert.ok(fence);
    const initialRenewals = renewals.count();
    internals.forgetLease(RUN_ID);
    assert.equal(internals.fences.has(RUN_ID), false);
    await authority.waitForApproval(RUN_ID);
    assert.equal(renewals.count(), initialRenewals + 1);
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'waiting_approval');
    assert.equal(internals.fences.has(RUN_ID), true);
    const beforeComplete = renewals.count();
    await authority.complete(RUN_ID, { approved: true });
    assert.equal(renewals.count(), beforeComplete + 1);
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
    assert.equal(internals.fences.has(RUN_ID), false);
    assert.equal(internals.heartbeats.has(RUN_ID), false);

    await authority.admit({
      runId: RUN_ID_2,
      submissionId: SUBMISSION_ID_2,
      threadId: THREAD_ID,
      requestId: REQUEST_ID_2,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Reject expired rediscovered fence' },
    });
    const secondFence = await authority.begin(RUN_ID_2, beginInput);
    assert.ok(secondFence);
    internals.forgetLease(RUN_ID_2);
    expireLease(db, RUN_ID_2, secondFence.attemptId);
    await expectLeaseLost(authority.complete(RUN_ID_2), 'lease_expired');
    assert.equal((await coordinator.getRun(RUN_ID_2))?.lifecycleState, 'running');
    assert.equal(internals.fences.has(RUN_ID_2), false);
    assert.equal(internals.heartbeats.has(RUN_ID_2), false);
  });
});

test('managed authority keeps renewing while a terminal transition is blocked', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const fence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(fence);
    const initialAttempt = await coordinator.getAttempt(fence.attemptId);
    const operationId = asOperationId('operation:00000000-0000-4000-8000-000000000902');
    insertToolOperation(db, 'unknown', operationId, fence.attemptId);

    await expectOperationBarrier(authority.complete(RUN_ID), { operationId });
    const renewalsAfterBarrier = renewals.count();
    await delay(520);

    assert.ok(renewals.count() >= renewalsAfterBarrier + 2);
    const stillActive = await coordinator.getAttempt(fence.attemptId);
    assert.equal(stillActive?.state, 'active');
    assert.notEqual(stillActive?.heartbeatAt, initialAttempt?.heartbeatAt);
    db.prepare("UPDATE tool_operations SET state = 'completed', updated_at = ? WHERE id = ?")
      .run(NOW, operationId);
    await authority.complete(RUN_ID, { resolved: true });
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
  });
});

test('managed authority begin renews active attempts and reclaims expired same-worker attempts', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const beginInput = {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    };
    const firstFence = await authority.begin(RUN_ID, beginInput);
    assert.ok(firstFence);
    assert.equal((await coordinator.getAttempt(firstFence.attemptId))?.state, 'active');

    const activeFence = await authority.begin(RUN_ID, beginInput);
    assert.ok(activeFence);
    assert.equal(activeFence.attemptId, firstFence.attemptId);
    assert.equal(activeFence.epoch, firstFence.epoch);
    assert.ok(renewals.count() >= 1);

    expireLease(db, RUN_ID, firstFence.attemptId);
    const reclaimedFence = await authority.begin(RUN_ID, beginInput);
    assert.ok(reclaimedFence);
    assert.notEqual(reclaimedFence.attemptId, firstFence.attemptId);
    assert.equal(reclaimedFence.epoch, firstFence.epoch + 1);
    assert.equal((await coordinator.getAttempt(firstFence.attemptId))?.state, 'lost');
    assert.equal((await coordinator.getAttempt(reclaimedFence.attemptId))?.state, 'active');
    await expectLeaseLost(coordinator.completeRun({ fence: firstFence }), 'stale_epoch');

    await delay(650);
    await authority.complete(RUN_ID, { recovered: true });
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
  });
});

test('managed authority fences delayed completion after another worker takes over an expired attempt', async () => {
  await withFixture(async ({ db, coordinator }) => {
    const renewals = countLeaseRenewals(coordinator);
    const authority = new ManagedRunAuthority(coordinator, {
      defaultLeaseTtlMs: SHORT_LEASE_TTL_MS,
      leaseRenewalIntervalMs: SHORT_LEASE_RENEWAL_MS,
    });
    await authority.admit({
      runId: RUN_ID,
      submissionId: SUBMISSION_ID,
      threadId: THREAD_ID,
      requestId: REQUEST_ID,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: PRINCIPAL_ID,
      payload: { prompt: 'Inspect repository' },
    });
    const firstFence = await authority.begin(RUN_ID, {
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(firstFence);
    await waitFor(() => renewals.count() >= 1);

    expireLease(db, RUN_ID, firstFence.attemptId);
    const takeover = await coordinator.claimRun(claimInput({
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID_2,
      expectedState: 'running',
      leaseTtlMs: SHORT_LEASE_TTL_MS,
    }));
    assert.equal(takeover.attempt.id, ATTEMPT_ID_2);
    assert.equal(takeover.attempt.epoch, firstFence.epoch + 1);
    assert.equal(takeover.attempt.state, 'active');

    await delay(180);
    await expectLeaseLost(authority.complete(RUN_ID));
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'running');
    const snapshot = await coordinator.getSnapshot(RUN_ID);
    assert.equal(snapshot?.activeAttempt?.id, ATTEMPT_ID_2);
    assert.equal(snapshot?.activeAttempt?.epoch, firstFence.epoch + 1);
    const events = (await coordinator.readEvents({ runId: RUN_ID }))?.events ?? [];
    assert.equal(
      events.some((event) => event.type === 'run.state_changed' && event.payload.toState === 'completed'),
      false,
    );

    await coordinator.completeRun({
      fence: {
        runId: RUN_ID,
        attemptId: takeover.attempt.id,
        epoch: takeover.attempt.epoch,
        owner: takeover.attempt.workerId,
        bootId: BOOT_ID_2,
      },
    });
    assert.equal((await coordinator.getRun(RUN_ID))?.lifecycleState, 'completed');
  });
});
