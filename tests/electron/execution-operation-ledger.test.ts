import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ExecutionId,
  OperationId,
  RunId,
  SandboxResourceId,
} from '@cc/superai-contracts';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import {
  asAttemptId,
  asOperationId,
  asPrincipalId,
  asRunId,
  asSubmissionId,
  LeaseLostError,
  type RunFence,
} from '../../apps/daemon/src/execution/run-contracts.js';
import { DefaultRunCoordinator } from '../../apps/daemon/src/execution/run-coordinator.js';
import { SqliteRunStore } from '../../apps/daemon/src/execution/sqlite-run-store.js';
import { SqliteSandboxResourceStore } from '../../apps/daemon/src/sandbox/sandbox-resource-store.js';
import {
  ApprovalValidationError,
  OperationBarrierError,
  OperationBatchNotReadyError,
  OperationIdempotencyConflictError,
  OperationStateConflictError,
  OperationValidationError,
  ReconciliationValidationError,
  ReconciliationVersionConflictError,
  SqliteOperationStore,
  createOperationCoordinator,
  createToolCapabilityRegistry,
  type ApprovalPolicyEvaluator,
  type OperationBatchCommitResult,
  type OperationCoordinator,
  type OperationObservationResult,
  type OperationProviderAdapter,
  type ProviderOperationObservation,
  type ProviderDispatchRequest,
  type ProviderLookupRequest,
  type ReconciliationCommand,
  type RegisteredToolCapability,
  type ToolCapabilityDefinition,
} from '../../apps/daemon/src/execution/operation-exports.js';

const THREAD_ID = 'thread:agentdock::00000000-0000-4000-8000-000000000010';
const SESSION_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000');
const ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000201');
const ATTEMPT_ID_2 = asAttemptId('attempt:00000000-0000-4000-8000-000000000202');
const SUBMISSION_ID = asSubmissionId('submission:00000000-0000-4000-8000-000000000301');
const REQUEST_ID = 'request:00000000-0000-4000-8000-000000000401';
const PRINCIPAL_ID = asPrincipalId('principal:00000000-0000-4000-8000-000000000501');
const BOOT_ID = 'boot:00000000-0000-4000-8000-000000000601';
const OP_A = asOperationId('operation:agentdock::00000000-0000-4000-8000-000000000701');
const OP_B = asOperationId('operation:agentdock::00000000-0000-4000-8000-000000000702');
const OP_C = asOperationId('operation:agentdock::00000000-0000-4000-8000-000000000703');
const OP_D = asOperationId('operation:agentdock::00000000-0000-4000-8000-000000000704');
const BASE_NOW_MS = Date.now();
const OTHER_DIGEST = 'f'.repeat(64);

type MutableClock = {
  valueMs: number;
  now: () => string;
  advance: (milliseconds: number) => void;
};

type ScriptedProvider = OperationProviderAdapter & {
  calls: ProviderDispatchRequest[];
  lookupCalls: ProviderLookupRequest[];
};

type FixtureOptions = {
  register?: (registry: ReturnType<typeof createToolCapabilityRegistry>) => void;
  policyEvaluator?: ApprovalPolicyEvaluator;
  initializeRun?: boolean;
  fence?: RunFence;
  clock?: MutableClock;
  path?: string;
};

type LedgerFixture = {
  db: DatabaseSync;
  clock: MutableClock;
  path?: string;
  runStore: SqliteRunStore;
  runCoordinator: DefaultRunCoordinator;
  registry: ReturnType<typeof createToolCapabilityRegistry>;
  store: SqliteOperationStore;
  coordinator: OperationCoordinator;
  fence: RunFence;
  registered: Map<string, RegisteredToolCapability>;
};

function createClock(startMs = BASE_NOW_MS): MutableClock {
  const clock: MutableClock = {
    valueMs: startMs,
    now: () => new Date(clock.valueMs).toISOString(),
    advance: (milliseconds: number) => {
      clock.valueMs += milliseconds;
    },
  };
  return clock;
}

function isoAfter(clock: MutableClock, milliseconds: number): string {
  return new Date(clock.valueMs + milliseconds).toISOString();
}

function readCapability(overrides: Partial<ToolCapabilityDefinition> = {}): ToolCapabilityDefinition {
  return {
    capabilityId: 'tool.workspace.read',
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' } },
      additionalProperties: false,
    },
    executionTarget: 'provider:fake',
    effectClass: 'read_only',
    supportsLookup: true,
    supportsCancel: true,
    approvalPolicy: 'never',
    timeoutMs: 5_000,
    maxAttempts: 1,
    policy: { revision: 1 },
    ...overrides,
  };
}

function writeCapability(overrides: Partial<ToolCapabilityDefinition> = {}): ToolCapabilityDefinition {
  return {
    capabilityId: 'tool.workspace.write',
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      additionalProperties: false,
    },
    executionTarget: 'provider:fake',
    effectClass: 'non_idempotent_write',
    supportsLookup: true,
    supportsCancel: true,
    approvalPolicy: 'always',
    timeoutMs: 5_000,
    maxAttempts: 1,
    policy: { revision: 1 },
    ...overrides,
  };
}

function scriptedProvider(
  dispatch: (request: ProviderDispatchRequest, callNumber: number) => unknown,
  lookup?: (request: ProviderLookupRequest, callNumber: number) => unknown,
): ScriptedProvider {
  const calls: ProviderDispatchRequest[] = [];
  const lookupCalls: ProviderLookupRequest[] = [];
  const provider: ScriptedProvider = {
    calls,
    lookupCalls,
    async dispatch(request) {
      calls.push(request);
      return await dispatch(request, calls.length) as never;
    },
  };
  if (lookup) {
    provider.lookup = async (request) => {
      lookupCalls.push(request);
      return await lookup(request, lookupCalls.length) as never;
    };
  }
  return provider;
}

function countRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number | bigint };
  return Number(row.count);
}

function insertThread(db: DatabaseSync): void {
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    'agentdock',
    SESSION_ID,
    `pi:agentdock:${SESSION_ID}`,
    'Operation ledger test',
    'pi-durable',
    new Date(BASE_NOW_MS).toISOString(),
    new Date(BASE_NOW_MS).toISOString(),
  );
}

async function initializeClaimedRun(db: DatabaseSync): Promise<RunFence> {
  insertThread(db);
  const runStore = new SqliteRunStore(db);
  const runCoordinator = new DefaultRunCoordinator(runStore);
  await runCoordinator.admitRun({
    runId: RUN_ID,
    submissionId: SUBMISSION_ID,
    threadId: THREAD_ID,
    requestId: REQUEST_ID,
    operationKind: 'message',
    runtimeType: 'pi-durable',
    principalId: PRINCIPAL_ID,
    kind: 'external',
    payload: { prompt: 'Perform work', model: 'gpt-5' },
  });
  const claim = await runCoordinator.claimRun({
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
  return {
    runId: claim.run.id,
    attemptId: claim.attempt.id,
    epoch: claim.attempt.epoch,
    owner: claim.attempt.workerId,
  };
}

async function openLedgerFixture(options: FixtureOptions = {}): Promise<LedgerFixture> {
  const db = new DatabaseSync(options.path ?? ':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date(BASE_NOW_MS) });
  const fence = options.fence ?? (
    options.initializeRun === false
      ? {
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          epoch: 1,
          owner: 'worker:core-1',
        }
      : await initializeClaimedRun(db)
  );
  const clock = options.clock ?? createClock();
  const runStore = new SqliteRunStore(db);
  const runCoordinator = new DefaultRunCoordinator(runStore);
  const registry = createToolCapabilityRegistry();
  const registered = new Map<string, RegisteredToolCapability>();
  const wrappedRegistry = {
    register(definition: ToolCapabilityDefinition) {
      const capability = registry.register(definition);
      registered.set(capability.capabilityId, capability);
      return capability;
    },
    get: (capabilityId: string) => registry.get(capabilityId),
    require: (capabilityId: string) => registry.require(capabilityId),
    list: () => registry.list(),
  };
  options.register?.(wrappedRegistry);
  const store = new SqliteOperationStore(db, { now: clock.now });
  const coordinator = createOperationCoordinator({
    store,
    registry: wrappedRegistry,
    policyEvaluator: options.policyEvaluator,
  });
  return {
    db,
    clock,
    path: options.path,
    runStore,
    runCoordinator,
    registry: wrappedRegistry,
    store,
    coordinator,
    fence,
    registered,
  };
}

async function withFixture(
  options: FixtureOptions,
  run: (fixture: LedgerFixture) => Promise<void>,
): Promise<void> {
  const fixture = await openLedgerFixture(options);
  try {
    await run(fixture);
  } finally {
    fixture.db.close();
  }
}

async function commitWrite(
  fixture: LedgerFixture,
  overrides: {
    operationId?: OperationId;
    operationKey?: string;
    batchKey?: string;
    input?: unknown;
    capabilityId?: string;
    approvalExpiresAt?: string;
    policyContext?: Record<string, unknown>;
  } = {},
): Promise<OperationBatchCommitResult> {
  return fixture.coordinator.commitBatch({
    fence: fixture.fence,
    batchKey: overrides.batchKey ?? 'batch:turn-1',
    policyContext: overrides.policyContext,
    operations: [{
      operationId: overrides.operationId ?? OP_A,
      operationKey: overrides.operationKey ?? 'operation-key:write-1',
      capabilityId: overrides.capabilityId ?? 'tool.workspace.write',
      input: overrides.input ?? { path: 'src/index.ts', content: 'export const ready = true;' },
      approvalExpiresAt: overrides.approvalExpiresAt ?? isoAfter(fixture.clock, 300_000),
    }],
  });
}

async function approve(fixture: LedgerFixture, approvalId: string): Promise<void> {
  await fixture.coordinator.resolveApproval({
    approvalId,
    decision: 'approved',
    resolvedBy: PRINCIPAL_ID,
    resolution: 'Reviewed exact operation binding',
    fence: fixture.fence,
  });
}

async function commitSingleRead(
  fixture: LedgerFixture,
  operationId: OperationId,
  batchKey: string,
): Promise<OperationBatchCommitResult> {
  return fixture.coordinator.commitBatch({
    fence: fixture.fence,
    batchKey,
    operations: [{
      operationId,
      operationKey: `key:${batchKey}`,
      capabilityId: 'tool.workspace.read',
      input: { path: `${batchKey}.txt` },
    }],
  });
}

test('managed and observed Operations inherit their Run sandbox resource binding', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability());
    },
  }, async (fixture) => {
    const sandboxResourceId = 'sandbox:00000000-0000-4000-8000-000000000777' as SandboxResourceId;
    const sandboxStore = new SqliteSandboxResourceStore(fixture.db, {
      now: () => new Date(BASE_NOW_MS),
    });
    await sandboxStore.createIntent({
      resourceId: sandboxResourceId,
      providerId: 'opensandbox-default',
      provisionProfileDigest: 'a'.repeat(64),
      binding: {
        threadId: THREAD_ID,
        workspaceId: 'agentdock',
        principalId: PRINCIPAL_ID,
      },
    });

    const committed = await commitSingleRead(fixture, OP_A, 'batch:sandbox-binding');
    assert.equal(committed.operations[0]?.sandboxResourceId, sandboxResourceId);
    const intentEvent = fixture.db.prepare(`
      SELECT sandbox_resource_id FROM run_events
      WHERE operation_id = ? AND type = 'operation.intent'
    `).get(OP_A) as { sandbox_resource_id: string | null };
    assert.equal(intentEvent.sandbox_resource_id, sandboxResourceId);

    const observed = await fixture.store.recordObservedOperation({
      runId: fixture.fence.runId,
      fence: fixture.fence,
      operationId: OP_B,
      operationKey: 'observed:sandbox-binding',
      canonicalInputDigest: 'b'.repeat(64),
      state: 'running',
    });
    assert.equal(observed.sandboxResourceId, sandboxResourceId);
    const observedEvent = fixture.db.prepare(`
      SELECT sandbox_resource_id FROM run_events
      WHERE operation_id = ? AND type = 'operation.state_changed'
    `).get(OP_B) as { sandbox_resource_id: string | null };
    assert.equal(observedEvent.sandbox_resource_id, sandboxResourceId);
  });
});

async function startRunningDispatch(
  fixture: LedgerFixture,
  batchId: string,
): Promise<ExecutionId> {
  const provider = scriptedProvider(() => ({
    status: 'running',
    providerIdentity: 'provider:fake:running',
    resultRef: 'provider:receipt:running',
  }));
  const dispatched = await fixture.coordinator.dispatchBatch({
    fence: fixture.fence,
    batchId,
    provider,
  });
  const executionId = dispatched.outcomes[0]?.executionId;
  assert.ok(executionId);
  return executionId;
}

async function takeoverEpoch(fixture: LedgerFixture): Promise<RunFence> {
  const past = new Date(Date.now() - 5_000).toISOString();
  fixture.db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, RUN_ID);
  fixture.db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
    .run(past, ATTEMPT_ID);
  const claim = await fixture.runStore.claimRun({
    runId: RUN_ID,
    attemptId: ATTEMPT_ID_2,
    owner: 'worker:core-2',
    bootId: BOOT_ID,
    runtimeType: 'pi-durable',
    configDigest: 'config:sha256:7777777777777777',
    boundaryDigest: 'boundary:sha256:8888888888888888',
    leaseTtlMs: 300_000,
    expectedState: 'running',
  });
  return {
    runId: claim.run.id,
    attemptId: claim.attempt.id,
    epoch: claim.attempt.epoch,
    owner: claim.attempt.workerId,
  };
}

function snapshotLedger(db: DatabaseSync): Record<string, unknown> {
  return {
    events: countRows(db, 'run_events'),
    operations: db.prepare(`
      SELECT id, state, execution_id, updated_at FROM tool_operations ORDER BY id
    `).all(),
    runs: db.prepare(`
      SELECT id, lifecycle_state, current_attempt_epoch, lease_owner, updated_at
      FROM runs ORDER BY id
    `).all(),
    dispatches: db.prepare(`
      SELECT execution_id, state, updated_at FROM operation_dispatches ORDER BY execution_id
    `).all(),
    batches: db.prepare(`
      SELECT id, state, barrier_reason, updated_at FROM operation_batches ORDER BY id
    `).all(),
    cases: countRows(db, 'reconciliation_cases'),
    approvals: db.prepare(`
      SELECT id, status, resolved_by, resolution, updated_at, operation_id,
        attempt_id, attempt_epoch
      FROM approval_requests ORDER BY id
    `).all(),
  };
}

function assertApprovalRejected(error: unknown, reason: string): true {
  assert.ok(error instanceof ApprovalValidationError, `expected ApprovalValidationError, got ${String(error)}`);
  assert.equal(error.reason, reason);
  assert.equal(error.statusCode, 403);
  return true;
}

function assertLeaseLost(error: unknown): true {
  assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
  assert.equal((error as { code?: string }).code, 'LEASE_LOST');
  return true;
}

type OutOfBandObservationInput = {
  readonly operationId: OperationId;
  readonly executionId: ExecutionId;
  readonly observation: ProviderOperationObservation;
  readonly operator: typeof PRINCIPAL_ID;
  readonly evidence: Record<string, unknown>;
};

async function observeOutOfBand(
  fixture: LedgerFixture,
  input: OutOfBandObservationInput,
): Promise<OperationObservationResult> {
  const coordinator = fixture.coordinator as unknown as {
    recordOutOfBandObservation(value: OutOfBandObservationInput): Promise<OperationObservationResult>;
  };
  return coordinator.recordOutOfBandObservation(input);
}

test('tool capability registry derives trusted schema and policy digests and normalizes retries', () => {
  const registry = createToolCapabilityRegistry();
  const first = registry.register(readCapability({
    effectClass: 'non_idempotent_write',
    maxAttempts: 5,
    approvalPolicy: 'always',
  }));
  assert.equal(first.maxAttempts, 1);
  assert.match(first.schemaDigest, /^[a-f0-9]{64}$/);
  assert.match(first.policyDigest, /^[a-f0-9]{64}$/);
  const withoutScope = registry.register(readCapability({
    capabilityId: 'tool.idempotent.noscope',
    effectClass: 'idempotent_write',
    maxAttempts: 4,
  }));
  assert.equal(withoutScope.maxAttempts, 1);
  const scoped = registry.register(readCapability({
    capabilityId: 'tool.idempotent.scoped',
    effectClass: 'idempotent_write',
    idempotencyScope: 'workspace:agentdock:requests',
    maxAttempts: 3,
  }));
  assert.equal(scoped.maxAttempts, 3);
  const readOnly = registry.register(readCapability({ capabilityId: 'tool.read.retry', maxAttempts: 2 }));
  assert.equal(readOnly.maxAttempts, 2);
  const changed = registry.register(readCapability({
    effectClass: 'non_idempotent_write',
    maxAttempts: 5,
    approvalPolicy: 'always',
    policy: { revision: 2 },
  }));
  assert.notEqual(changed.policyDigest, first.policyDigest);
  assert.equal(registry.require('tool.workspace.read').capabilityId, 'tool.workspace.read');
});

test('operation intent is idempotent by operation id and canonical digest while changed intent returns 409', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability());
    },
  }, async (fixture) => {
    const intent = {
      fence: fixture.fence,
      operationId: OP_A,
      operationKey: 'operation-key:idempotent',
      capabilityId: 'tool.workspace.write',
      input: { path: 'notes.md', content: 'stable' },
      approvalExpiresAt: isoAfter(fixture.clock, 300_000),
    };
    const first = await fixture.coordinator.intentOperation(intent);
    const original = first.operations[0];
    assert.equal(first.deduplicated, false);
    assert.equal(original.id, OP_A);
    assert.equal(original.state, 'waiting_approval');
    assert.match(original.canonicalInputDigest, /^[a-f0-9]{64}$/);
    const counts = {
      operation_batches: countRows(fixture.db, 'operation_batches'),
      operation_batch_members: countRows(fixture.db, 'operation_batch_members'),
      operation_intents: countRows(fixture.db, 'operation_intents'),
      tool_operations: countRows(fixture.db, 'tool_operations'),
      approval_requests: countRows(fixture.db, 'approval_requests'),
      run_events: countRows(fixture.db, 'run_events'),
    };

    const repeated = await fixture.coordinator.intentOperation({
      ...intent,
      input: { content: 'stable', path: 'notes.md' },
    });
    assert.equal(repeated.deduplicated, true);
    assert.equal(repeated.batch.id, first.batch.id);
    assert.equal(repeated.operations[0].createdAt, original.createdAt);
    assert.equal(repeated.operations[0].state, 'waiting_approval');
    for (const [table, expected] of Object.entries(counts)) {
      assert.equal(countRows(fixture.db, table), expected, `${table} must not gain rows`);
    }

    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:cross-batch-idempotent-replay',
        operations: [{
          operationId: intent.operationId,
          operationKey: intent.operationKey,
          capabilityId: intent.capabilityId,
          input: { content: 'stable', path: 'notes.md' },
          approvalExpiresAt: intent.approvalExpiresAt,
        }],
      }),
      (error: unknown) => {
        assert.ok(error instanceof OperationIdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    await assert.rejects(
      fixture.coordinator.intentOperation({
        ...intent,
        approvalExpiresAt: isoAfter(fixture.clock, 600_000),
      }),
      (error: unknown) => {
        assert.ok(error instanceof OperationIdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    for (const [table, expected] of Object.entries(counts)) {
      assert.equal(countRows(fixture.db, table), expected, `${table} must be unchanged after binding conflict`);
    }

    await assert.rejects(
      fixture.coordinator.intentOperation({
        ...intent,
        input: { path: 'notes.md', content: 'changed' },
      }),
      (error: unknown) => {
        assert.ok(error instanceof OperationIdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:cross-batch-conflict',
        operations: [{
          operationId: intent.operationId,
          operationKey: intent.operationKey,
          capabilityId: intent.capabilityId,
          input: { path: 'notes.md', content: 'changed' },
          approvalExpiresAt: intent.approvalExpiresAt,
        }],
      }),
      (error: unknown) => {
        assert.ok(error instanceof OperationIdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );
    for (const [table, expected] of Object.entries(counts)) {
      assert.equal(countRows(fixture.db, table), expected, `${table} must be unchanged after conflict`);
    }
  });
});

test('batch intent commit rolls back batch, members, operations, approvals, intents and events on event failure', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability());
    },
  }, async (fixture) => {
    const initialEvents = countRows(fixture.db, 'run_events');
    fixture.db.exec(`
      CREATE TRIGGER fail_second_operation_intent
      BEFORE INSERT ON run_events
      WHEN NEW.type = 'operation.intent' AND NEW.operation_id = '${OP_B}'
      BEGIN
        SELECT RAISE(ABORT, 'injected operation intent event failure');
      END
    `);
    const provider = scriptedProvider(() => ({
      status: 'completed',
      providerIdentity: 'provider:fake:rollback',
      outcome: { ok: true },
    }));
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:atomic-rollback',
        operations: [
          {
            operationId: OP_A,
            operationKey: 'operation-key:a',
            capabilityId: 'tool.workspace.read',
            input: { path: 'a.txt' },
          },
          {
            operationId: OP_B,
            operationKey: 'operation-key:b',
            capabilityId: 'tool.workspace.read',
            input: { path: 'b.txt' },
          },
        ],
      }),
      /injected operation intent event failure/,
    );
    for (const table of [
      'operation_batches',
      'operation_batch_members',
      'operation_intents',
      'tool_operations',
      'approval_requests',
    ]) {
      assert.equal(countRows(fixture.db, table), 0, table);
    }
    assert.equal(countRows(fixture.db, 'run_events'), initialEvents);
    const batch = await fixture.store.getBatchByKey(RUN_ID, 'batch:atomic-rollback');
    assert.equal(batch, undefined);
    assert.equal(provider.calls.length, 0);
  });
});

test('batch barrier persists all intents before dispatch and unknown parks siblings and the next turn', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:three-reads',
      operations: [
        { operationId: OP_A, operationKey: 'key:a', capabilityId: 'tool.workspace.read', input: { path: 'a' } },
        { operationId: OP_B, operationKey: 'key:b', capabilityId: 'tool.workspace.read', input: { path: 'b' } },
        { operationId: OP_C, operationKey: 'key:c', capabilityId: 'tool.workspace.read', input: { path: 'c' } },
      ],
    });
    assert.equal(commit.batch.state, 'intents_committed');
    assert.equal(commit.operations.length, 3);
    assert.equal(countRows(fixture.db, 'tool_operations'), 3);
    assert.equal(countRows(fixture.db, 'operation_intents'), 3);
    assert.equal(countRows(fixture.db, 'operation_batch_members'), 3);

    let provider: ScriptedProvider;
    provider = scriptedProvider((request, callNumber) => {
      assert.equal(countRows(fixture.db, 'operation_intents'), 3, 'all intents must exist before first call');
      if (request.operationId === OP_A) {
        return {
          status: 'running',
          providerIdentity: 'provider:fake:execution-a',
          resultRef: 'provider:receipt:a',
        };
      }
      if (request.operationId === OP_B) {
        return { status: 'unknown', reason: 'provider response was lost' };
      }
      throw new Error(`unexpected provider call ${callNumber}`);
    });
    const dispatched = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider,
    });
    assert.equal(dispatched.blocked, true);
    assert.equal(dispatched.outcomes.length, 2);
    assert.equal(provider.calls.length, 2);
    assert.equal(dispatched.batch.state, 'blocked');
    assert.equal(dispatched.batch.blockedByOperationId, OP_B);
    assert.equal(dispatched.batch.barrierReason, 'operation_unknown');

    const operationA = await fixture.store.getOperation(OP_A);
    const operationB = await fixture.store.getOperation(OP_B);
    const operationC = await fixture.store.getOperation(OP_C);
    assert.equal(operationA?.state, 'running');
    assert.equal(operationB?.state, 'needs_reconciliation');
    assert.equal(operationC?.state, 'accepted');
    const unknownOutcome = dispatched.outcomes.find((outcome) => outcome.operationId === OP_B);
    assert.ok(unknownOutcome?.reconciliationCaseId);
    const executionA = dispatched.outcomes.find((outcome) => outcome.operationId === OP_A)?.executionId;
    assert.ok(executionA);

    const parkedRun = await fixture.runStore.getRun(RUN_ID);
    assert.equal(parkedRun?.lifecycleState, 'needs_reconciliation');
    assert.equal(parkedRun?.leaseOwner, undefined);
    const barrier = await fixture.coordinator.getTurnBarrier(RUN_ID);
    assert.equal(barrier.allowed, false);
    assert.ok(barrier.blockers.some((blocker) => blocker.kind === 'operation_unknown'));
    await assert.rejects(fixture.coordinator.assertTurnAllowed(RUN_ID), OperationBarrierError);
    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: commit.batch.id,
        provider,
      }),
      OperationBarrierError,
    );
    assert.equal(provider.calls.length, 2);

    const observedA = await observeOutOfBand(fixture, {
      operationId: OP_A,
      executionId: executionA,
      operator: PRINCIPAL_ID,
      evidence: {
        source: 'provider-console',
        receiptId: 'receipt:00000000-0000-4000-8000-000000000900',
      },
      observation: {
        status: 'completed',
        providerIdentity: 'provider:fake:execution-a',
        outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:aaaa' },
      },
    });
    assert.equal(observedA.operation?.state, 'completed');
    assert.equal((await fixture.store.getBatch(commit.batch.id))?.batch.state, 'blocked');

    const caseId = unknownOutcome.reconciliationCaseId;
    const resolved = await fixture.coordinator.reconcile({
      kind: 'record_observed_effect',
      caseId,
      expectedVersion: 1,
      operator: PRINCIPAL_ID,
      outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:bbbb' },
      evidence: { source: 'provider-console', receiptId: 'receipt:00000000-0000-4000-8000-000000000901' },
    });
    assert.equal(resolved.case.state, 'resolved');
    assert.equal(resolved.operation?.state, 'completed');
    assert.equal(resolved.batch?.state, 'completed');
    assert.equal(resolved.run?.lifecycleState, 'queued');
    assert.equal((await fixture.store.getOperation(OP_C))?.state, 'canceled');
    assert.equal((await fixture.coordinator.getTurnBarrier(RUN_ID)).allowed, true);

    const nextClaim = await fixture.runStore.claimRun({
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
    assert.equal(nextClaim.attempt.epoch, 2);
    const nextTurn = await fixture.coordinator.commitBatch({
      fence: {
        runId: RUN_ID,
        attemptId: ATTEMPT_ID_2,
        epoch: nextClaim.attempt.epoch,
        owner: 'worker:core-2',
      },
      batchKey: 'batch:next-turn',
      operations: [{
        operationId: OP_D,
        operationKey: 'key:d',
        capabilityId: 'tool.workspace.read',
        input: { path: 'd' },
      }],
    });
    assert.equal(nextTurn.batch.state, 'intents_committed');
  });
});

test('approval validation fails closed for missing, unresolved, expired, mismatched, stale and changed state', async (context) => {
  const setupApproved = async (): Promise<{
    fixture: LedgerFixture;
    operationId: OperationId;
    approvalId: string;
  }> => {
    const fixture = await openLedgerFixture({
      register: (registry) => {
        registry.register(writeCapability());
      },
    });
    const commit = await commitWrite(fixture);
    const approvalId = commit.operations[0].approvalId;
    assert.ok(approvalId);
    await approve(fixture, approvalId);
    return { fixture, operationId: OP_A, approvalId };
  };
  const rejectedDispatch = async (
    name: string,
    mutate: (fixture: LedgerFixture, approvalId: string) => void,
    reason: string,
  ): Promise<void> => {
    await context.test(name, async () => {
      const { fixture, approvalId } = await setupApproved();
      try {
        mutate(fixture, approvalId);
        const batchId = commitBatchId(fixture);
        const provider = scriptedProvider(() => ({
          status: 'completed',
          providerIdentity: 'provider:fake:must-not-run',
          outcome: { ok: true },
        }));
        await assert.rejects(
          fixture.coordinator.dispatchBatch({
            fence: fixture.fence,
            batchId,
            provider,
          }),
          (error: unknown) => assertApprovalRejected(error, reason),
        );
        assert.equal(provider.calls.length, 0);
      } finally {
        fixture.db.close();
      }
    });
  };
  const commitBatchId = (fixture: LedgerFixture): string => {
    const row = fixture.db.prepare(
      'SELECT batch_id FROM operation_batch_members WHERE operation_id = ?',
    ).get(OP_A) as { batch_id: string };
    return row.batch_id;
  };

  await context.test('approved exact binding dispatches once', async () => {
    const { fixture, approvalId } = await setupApproved();
    try {
      const approval = await fixture.store.getApproval(approvalId);
      assert.equal(approval?.status, 'approved');
      assert.equal(approval?.operationId, OP_A);
      assert.equal(approval?.attemptEpoch, fixture.fence.epoch);
      assert.match(approval?.approvalDigest ?? '', /^[a-f0-9]{64}$/);
      const provider = scriptedProvider(() => ({
        status: 'completed',
        providerIdentity: 'provider:fake:approved',
        outcome: { ok: true, resultRef: 'artifact:sha256:cccc' },
      }));
      const result = await fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: commitBatchId(fixture),
        provider,
      });
      assert.equal(result.blocked, false);
      assert.equal(provider.calls.length, 1);
      assert.equal((await fixture.store.getOperation(OP_A))?.state, 'completed');
    } finally {
      fixture.db.close();
    }
  });

  await context.test('missing approval request remains waiting and never dispatches', async () => {
    await withFixture({
      register: (registry) => {
        registry.register(writeCapability());
      },
    }, async (fixture) => {
      const commit = await fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:no-approval',
        operations: [{
          operationId: OP_A,
          operationKey: 'key:no-approval',
          capabilityId: 'tool.workspace.write',
          input: { path: 'x', content: 'y' },
        }],
      });
      assert.equal(commit.operations[0].state, 'waiting_approval');
      assert.equal(commit.operations[0].approvalId, undefined);
      const provider = scriptedProvider(() => ({
        status: 'completed',
        providerIdentity: 'provider:fake:no-approval',
        outcome: { ok: true },
      }));
      await assert.rejects(
        fixture.coordinator.dispatchBatch({
          fence: fixture.fence,
          batchId: commit.batch.id,
          provider,
        }),
        OperationBatchNotReadyError,
      );
      assert.equal(provider.calls.length, 0);
    });
  });

  await context.test('pending approval status fails even if operation was accepted', async () => {
    const { fixture, approvalId } = await setupApproved();
    try {
      fixture.db.prepare("UPDATE approval_requests SET status = 'pending' WHERE id = ?").run(approvalId);
      const provider = scriptedProvider(() => ({
        status: 'completed',
        providerIdentity: 'provider:fake:pending',
        outcome: { ok: true },
      }));
      await assert.rejects(
        fixture.coordinator.dispatchBatch({
          fence: fixture.fence,
          batchId: commitBatchId(fixture),
          provider,
        }),
        (error: unknown) => assertApprovalRejected(error, 'approval_not_approved'),
      );
      assert.equal(provider.calls.length, 0);
    } finally {
      fixture.db.close();
    }
  });

  await context.test('missing approval binding fails', async () => {
    const { fixture } = await setupApproved();
    try {
      fixture.db.prepare('UPDATE tool_operations SET approval_id = NULL WHERE id = ?').run(OP_A);
      const provider = scriptedProvider(() => ({
        status: 'completed',
        providerIdentity: 'provider:fake:missing',
        outcome: { ok: true },
      }));
      await assert.rejects(
        fixture.coordinator.dispatchBatch({
          fence: fixture.fence,
          batchId: commitBatchId(fixture),
          provider,
        }),
        (error: unknown) => assertApprovalRejected(error, 'approval_missing'),
      );
      assert.equal(provider.calls.length, 0);
    } finally {
      fixture.db.close();
    }
  });

  await rejectedDispatch('input digest mismatch fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET input_digest = ? WHERE id = ?')
      .run(OTHER_DIGEST, approvalId);
  }, 'approval_input_digest_mismatch');
  await rejectedDispatch('policy digest mismatch fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET policy_digest = ? WHERE id = ?')
      .run(OTHER_DIGEST, approvalId);
  }, 'approval_policy_digest_mismatch');
  await rejectedDispatch('attempt id mismatch fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET attempt_id = ? WHERE id = ?')
      .run(ATTEMPT_ID_2, approvalId);
  }, 'approval_attempt_mismatch');
  await rejectedDispatch('attempt epoch mismatch fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET attempt_epoch = attempt_epoch + 1 WHERE id = ?')
      .run(approvalId);
  }, 'approval_epoch_mismatch');
  await rejectedDispatch('approval digest mismatch fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET approval_digest = ? WHERE id = ?')
      .run('0'.repeat(64), approvalId);
  }, 'approval_digest_mismatch');
  await rejectedDispatch('missing operation binding fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET operation_id = NULL WHERE id = ?').run(approvalId);
  }, 'approval_operation_mismatch');
  await rejectedDispatch('missing expiry fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET expires_at = NULL WHERE id = ?').run(approvalId);
  }, 'approval_expiry_missing');
  await rejectedDispatch('missing approver fails', (fixture, approvalId) => {
    fixture.db.prepare('UPDATE approval_requests SET resolved_by = NULL WHERE id = ?').run(approvalId);
  }, 'approval_state_invalid');
  await rejectedDispatch('expired approval fails', (fixture) => {
    fixture.clock.advance(10 * 60 * 1000);
  }, 'approval_expired');
  await rejectedDispatch('registry policy change fails', (fixture) => {
    fixture.registry.register(writeCapability({ policy: { revision: 2 } }));
  }, 'approval_policy_digest_mismatch');
  await rejectedDispatch('run cancellation fails', (fixture) => {
    fixture.db.prepare(`
      UPDATE runs SET lifecycle_state = 'cancel_requested', status = 'running',
        cancel_requested_at = ?, updated_at = ? WHERE id = ?
    `).run(fixture.clock.now(), fixture.clock.now(), RUN_ID);
  }, 'run_state_invalid');
  await rejectedDispatch('operation state regression fails', (fixture) => {
    fixture.db.prepare("UPDATE tool_operations SET state = 'waiting_approval' WHERE id = ?").run(OP_A);
  }, 'approval_state_invalid');
});

test('approval resolution requires the exact active database fence and lease', async (context) => {
  await context.test('expired leases reject approval resolution without writes', async () => {
    await withFixture({
      register: (registry) => {
        registry.register(writeCapability());
      },
    }, async (fixture) => {
      const commit = await commitWrite(fixture);
      const approvalId = commit.operations[0].approvalId;
      assert.ok(approvalId);
      const past = new Date(Date.now() - 5_000).toISOString();
      fixture.db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, RUN_ID);
      fixture.db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
        .run(past, ATTEMPT_ID);
      const before = snapshotLedger(fixture.db);

      await assert.rejects(
        fixture.coordinator.resolveApproval({
          approvalId,
          decision: 'approved',
          resolvedBy: PRINCIPAL_ID,
          fence: fixture.fence,
        }),
        (error: unknown) => (
          error instanceof LeaseLostError && error.reason === 'lease_expired'
        ),
      );
      assert.deepEqual(snapshotLedger(fixture.db), before);
      assert.equal((await fixture.store.getApproval(approvalId))?.status, 'pending');
      assert.equal((await fixture.store.getOperation(OP_A))?.state, 'waiting_approval');
    });
  });

  await context.test('superseded attempts and wrong boot fences fail with LeaseLost', async () => {
    await withFixture({
      register: (registry) => {
        registry.register(writeCapability());
      },
    }, async (fixture) => {
      const commit = await commitWrite(fixture);
      const approvalId = commit.operations[0].approvalId;
      assert.ok(approvalId);
      const staleFence = fixture.fence;
      const before = snapshotLedger(fixture.db);

      await assert.rejects(
        fixture.coordinator.resolveApproval({
          approvalId,
          decision: 'approved',
          resolvedBy: PRINCIPAL_ID,
          fence: { ...staleFence, bootId: 'boot:00000000-0000-4000-8000-000000000999' },
        }),
        (error: unknown) => (
          error instanceof LeaseLostError && error.reason === 'boot_mismatch'
        ),
      );
      assert.deepEqual(snapshotLedger(fixture.db), before);

      const currentFence = await takeoverEpoch(fixture);
      const afterTakeover = snapshotLedger(fixture.db);
      await assert.rejects(
        fixture.coordinator.resolveApproval({
          approvalId,
          decision: 'approved',
          resolvedBy: PRINCIPAL_ID,
        }),
        (error: unknown) => (
          error instanceof LeaseLostError && error.reason === 'stale_epoch'
        ),
      );
      await assert.rejects(
        fixture.coordinator.resolveApproval({
          approvalId,
          decision: 'approved',
          resolvedBy: PRINCIPAL_ID,
          fence: staleFence,
        }),
        (error: unknown) => (
          error instanceof LeaseLostError && error.reason === 'stale_epoch'
        ),
      );
      await assert.rejects(
        fixture.coordinator.resolveApproval({
          approvalId,
          decision: 'approved',
          resolvedBy: PRINCIPAL_ID,
          fence: currentFence,
        }),
        (error: unknown) => (
          error instanceof LeaseLostError && error.reason === 'operation_attempt_mismatch'
        ),
      );
      assert.deepEqual(snapshotLedger(fixture.db), afterTakeover);
      assert.equal((await fixture.store.getApproval(approvalId))?.status, 'pending');
      assert.equal((await fixture.store.getOperation(OP_A))?.state, 'waiting_approval');
    });
  });
});

test('approval presentation updates require an active matching fence', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability());
    },
  }, async (fixture) => {
    const commit = await commitWrite(fixture);
    const approvalId = commit.operations[0].approvalId;
    assert.ok(approvalId);
    const readTitle = (): string => (
      fixture.db.prepare('SELECT title FROM approval_requests WHERE id = ?').get(approvalId) as {
        title: string;
      }
    ).title;

    await fixture.store.updateApprovalPresentation({
      approvalId,
      title: 'Authoritative approval title',
      fence: fixture.fence,
    });
    assert.equal(readTitle(), 'Authoritative approval title');

    await assert.rejects(
      fixture.store.updateApprovalPresentation({
        approvalId,
        title: 'Wrong owner must not overwrite',
        fence: { ...fixture.fence, owner: 'worker:other' },
      }),
      (error: unknown) => (
        error instanceof LeaseLostError && error.reason === 'owner_mismatch'
      ),
    );
    await assert.rejects(
      fixture.store.updateApprovalPresentation({
        approvalId,
        title: 'Wrong boot must not overwrite',
        fence: { ...fixture.fence, bootId: 'boot:00000000-0000-4000-8000-000000000998' },
      }),
      (error: unknown) => (
        error instanceof LeaseLostError && error.reason === 'boot_mismatch'
      ),
    );
    assert.equal(readTitle(), 'Authoritative approval title');

    const past = new Date(Date.now() - 5_000).toISOString();
    fixture.db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, RUN_ID);
    fixture.db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
      .run(past, ATTEMPT_ID);
    await assert.rejects(
      fixture.store.updateApprovalPresentation({
        approvalId,
        title: 'Expired lease must not overwrite',
        fence: fixture.fence,
      }),
      (error: unknown) => (
        error instanceof LeaseLostError && error.reason === 'lease_expired'
      ),
    );
    assert.equal(readTitle(), 'Authoritative approval title');
  });
});

test('non-idempotent unknown never auto-retries while bounded read-only retry uses a fresh execution id', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability({ maxAttempts: 5 }));
      registry.register(readCapability({
        capabilityId: 'tool.read.retryable',
        maxAttempts: 2,
      }));
      registry.register(readCapability({
        capabilityId: 'tool.idempotent.noscope',
        effectClass: 'idempotent_write',
        maxAttempts: 4,
      }));
    },
  }, async (fixture) => {
    assert.equal(fixture.registry.require('tool.workspace.write').maxAttempts, 1);
    assert.equal(fixture.registry.require('tool.idempotent.noscope').maxAttempts, 1);
    const unsafe = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:unsafe-write',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:unsafe',
        capabilityId: 'tool.workspace.write',
        input: { path: 'critical.txt', content: 'once' },
        approvalExpiresAt: isoAfter(fixture.clock, 300_000),
      }],
    });
    await approve(fixture, unsafe.operations[0].approvalId ?? '');
    const unsafeProvider = scriptedProvider(() => ({
      status: 'unknown',
      reason: 'connection reset after send',
    }));
    const unsafeResult = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: unsafe.batch.id,
      provider: unsafeProvider,
    });
    assert.equal(unsafeProvider.calls.length, 1);
    assert.equal(unsafeResult.blocked, true);
    const unsafeOperation = await fixture.store.getOperation(OP_A);
    assert.equal(unsafeOperation?.state, 'needs_reconciliation');
    const dispatchRows = fixture.db.prepare(
      'SELECT state FROM operation_dispatches WHERE operation_id = ? ORDER BY attempt_number',
    ).all(OP_A) as Array<{ state: string }>;
    assert.deepEqual(dispatchRows.map((row) => row.state), ['unknown']);
    const caseId = unsafeResult.outcomes[0]?.reconciliationCaseId;
    assert.ok(caseId);
    await assert.rejects(
      fixture.coordinator.reconcile({
        kind: 'retry_unknown',
        caseId,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
      } as unknown as ReconciliationCommand),
      (error: unknown) => {
        assert.ok(error instanceof ReconciliationValidationError);
        assert.equal(error.code, 'RECONCILIATION_ACTION_UNSUPPORTED');
        return true;
      },
    );
    assert.equal(unsafeProvider.calls.length, 1);
    assert.equal((await fixture.store.getReconciliationCase(caseId))?.version, 1);
  });
});

test('provider completion with a failed local commit is recovered without a second dispatch', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await commitSingleRead(fixture, OP_A, 'batch:commit-after-provider');
    const provider = scriptedProvider(() => ({
      status: 'completed',
      providerIdentity: 'provider:fake:completed-before-crash',
      outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:1111' },
    }));
    const originalRecordObservation = fixture.store.recordOperationObservation
      .bind(fixture.store);
    let failed = false;
    (fixture.store as unknown as {
      recordOperationObservation: typeof fixture.store.recordOperationObservation;
    }).recordOperationObservation = async (input) => {
      if (!failed) {
        failed = true;
        throw new Error('simulated local commit failure after provider completion');
      }
      return await originalRecordObservation(input);
    };

    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: commit.batch.id,
        provider,
      }),
      /simulated local commit failure/,
    );
    assert.equal(provider.calls.length, 1);
    assert.equal((await fixture.store.getOperation(OP_A))?.state, 'dispatching');

    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: commit.batch.id,
        provider,
      }),
      (error: unknown) => error instanceof OperationBarrierError,
    );
    assert.equal(provider.calls.length, 1);

    (fixture.store as unknown as {
      recordOperationObservation: typeof fixture.store.recordOperationObservation;
    }).recordOperationObservation = originalRecordObservation;
    const recovery = await fixture.coordinator.recoverAfterRestart({
      runId: RUN_ID,
      recoveredBy: PRINCIPAL_ID,
    });
    assert.equal(recovery.operations[0]?.state, 'needs_reconciliation');
    assert.equal(recovery.cases[0]?.state, 'open');
    assert.equal(provider.calls.length, 1);
  });
});

test('scoped idempotent write retry reuses one external effect identity with fresh execution ids', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability({
        capabilityId: 'tool.orders.write',
        effectClass: 'idempotent_write',
        idempotencyScope: 'workspace:agentdock:orders',
        approvalPolicy: 'never',
        maxAttempts: 3,
      }));
    },
  }, async (fixture) => {
    const commit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:scoped-idempotent-write',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:scoped-idempotent-write',
        capabilityId: 'tool.orders.write',
        input: { path: 'orders/42', content: 'ship once' },
      }],
    });
    const externalEffects = new Map<string, string>();
    const provider = scriptedProvider((request, callNumber) => {
      const effectKey = `${request.idempotencyScope}:${request.operationId}`;
      if (!externalEffects.has(effectKey)) {
        externalEffects.set(effectKey, `receipt:order:${externalEffects.size + 1}`);
      }
      if (callNumber === 1) {
        return { status: 'unknown', reason: 'response lost after provider committed write' };
      }
      return {
        status: 'completed',
        providerIdentity: externalEffects.get(effectKey),
        outcome: {
          ok: true,
          exitCode: 0,
          resultRef: `artifact:${externalEffects.get(effectKey)}`,
        },
      };
    });

    const dispatched = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider,
    });
    assert.equal(dispatched.blocked, false);
    assert.equal(dispatched.outcomes[0]?.state, 'completed');
    assert.equal(provider.calls.length, 2);
    assert.equal(provider.calls[0]?.operationId, OP_A);
    assert.equal(provider.calls[1]?.operationId, OP_A);
    assert.equal(provider.calls[0]?.idempotencyScope, 'workspace:agentdock:orders');
    assert.equal(provider.calls[1]?.idempotencyScope, 'workspace:agentdock:orders');
    assert.equal(provider.calls[0]?.inputDigest, provider.calls[1]?.inputDigest);
    assert.notEqual(provider.calls[0]?.executionId, provider.calls[1]?.executionId);
    assert.equal(externalEffects.size, 1);
    assert.equal(countRows(fixture.db, 'operation_intents'), 1);
    const rows = fixture.db.prepare(`
      SELECT state FROM operation_dispatches
      WHERE operation_id = ? ORDER BY attempt_number
    `).all(OP_A) as Array<{ state: string }>;
    assert.deepEqual(rows.map((row) => row.state), ['unknown', 'completed']);
  });
});

test('bounded read-only retry dispatches with fresh execution ids and preserves business failure semantics', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ capabilityId: 'tool.read.retryable', maxAttempts: 2 }));
      registry.register(writeCapability({
        capabilityId: 'tool.business.write',
        approvalPolicy: 'never',
      }));
    },
  }, async (fixture) => {
    const retryCommit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:retryable-read',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:retryable-read',
        capabilityId: 'tool.read.retryable',
        input: { path: 'safe-read.txt' },
      }],
    });
    const retryProvider = scriptedProvider((_request, callNumber) => {
      if (callNumber === 1) {
        return { status: 'unknown', reason: 'temporary provider disconnect' };
      }
      return {
        status: 'completed',
        providerIdentity: 'provider:fake:retry-success',
        outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:eeee' },
      };
    });
    const retried = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: retryCommit.batch.id,
      provider: retryProvider,
    });
    assert.equal(retried.blocked, false);
    assert.equal(retryProvider.calls.length, 2);
    assert.notEqual(retryProvider.calls[0].executionId, retryProvider.calls[1].executionId);
    const rows = fixture.db.prepare(`
      SELECT execution_id, state FROM operation_dispatches
      WHERE operation_id = ? ORDER BY attempt_number
    `).all(OP_A) as Array<{ execution_id: string; state: string }>;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.state), ['unknown', 'completed']);
    assert.equal((await fixture.store.getOperation(OP_A))?.state, 'completed');

    const businessCommit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:business-failure',
      operations: [{
        operationId: OP_B,
        operationKey: 'key:business-failure',
        capabilityId: 'tool.business.write',
        input: { path: 'script.sh', content: 'exit 7' },
      }],
    });
    const businessProvider = scriptedProvider(() => ({
      status: 'completed',
      providerIdentity: 'provider:fake:business-failure',
      outcome: { ok: false, exitCode: 7, resultRef: 'artifact:sha256:ffff' },
    }));
    await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: businessCommit.batch.id,
      provider: businessProvider,
    });
    const businessOperation = await fixture.store.getOperation(OP_B);
    assert.equal(businessOperation?.state, 'completed');
    assert.equal(businessOperation?.resultRef, 'artifact:sha256:ffff');
    const resultEvent = fixture.db.prepare(`
      SELECT payload_json FROM run_events
      WHERE type = 'operation.result' AND operation_id = ? ORDER BY seq DESC LIMIT 1
    `).get(OP_B) as { payload_json: string };
    const resultPayload = JSON.parse(resultEvent.payload_json) as Record<string, unknown>;
    assert.equal(resultPayload.ok, false);
    assert.equal(resultPayload.exitCode, 7);
    assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'running');
  });
});

test('reconciliation lookup preserves uncertainty, enforces versions and resolves only observed evidence', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({
        capabilityId: 'tool.lookup.read',
        maxAttempts: 1,
        supportsLookup: true,
      }));
    },
  }, async (fixture) => {
    const commit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:lookup',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:lookup',
        capabilityId: 'tool.lookup.read',
        input: { path: 'lookup.txt' },
      }],
    });
    const dispatchProvider = scriptedProvider(() => ({
      status: 'unknown',
      reason: 'response lost before receipt',
    }));
    const dispatched = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider: dispatchProvider,
    });
    const caseId = dispatched.outcomes[0]?.reconciliationCaseId;
    assert.ok(caseId);
    const lookingUp = scriptedProvider(
      () => {
        throw new Error('dispatch must not be called by reconciliation');
      },
      (_request, callNumber) => {
        if (callNumber === 1) {
          return {
            status: 'not_found',
            evidence: { source: 'provider-lookup', checkedQueue: 'primary' },
          };
        }
        return {
          status: 'observed',
          providerIdentity: 'provider:fake:lookup',
          observation: {
            status: 'completed',
            outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:9999' },
          },
          evidence: { source: 'provider-lookup', receiptId: 'receipt:lookup-2' },
        };
      },
    );
    const unresolved = await fixture.coordinator.reconcile({
      kind: 'lookup',
      caseId,
      expectedVersion: 1,
      operator: PRINCIPAL_ID,
      provider: lookingUp,
    });
    assert.equal(unresolved.case.state, 'in_progress');
    assert.equal(unresolved.case.version, 2);
    assert.equal(unresolved.operation?.state, 'needs_reconciliation');
    assert.equal((await fixture.store.getBatch(commit.batch.id))?.batch.state, 'blocked');
    assert.equal(lookingUp.lookupCalls.length, 1);

    await assert.rejects(
      fixture.coordinator.reconcile({
        kind: 'record_observed_effect',
        caseId,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
        outcome: { ok: true },
        evidence: { source: 'operator', note: 'stale version' },
      }),
      ReconciliationVersionConflictError,
    );
    assert.equal((await fixture.store.getReconciliationCase(caseId))?.version, 2);

    const resolved = await fixture.coordinator.reconcile({
      kind: 'lookup',
      caseId,
      expectedVersion: 2,
      operator: PRINCIPAL_ID,
      provider: lookingUp,
    });
    assert.equal(lookingUp.lookupCalls.length, 2);
    assert.equal(resolved.case.state, 'resolved');
    assert.equal(resolved.case.version, 3);
    assert.equal(resolved.operation?.state, 'completed');
    assert.equal(resolved.operation?.resultRef, 'artifact:sha256:9999');
    assert.equal(resolved.batch?.state, 'completed');
    assert.equal(resolved.run?.lifecycleState, 'queued');
    const evidence = resolved.case.evidence;
    assert.ok(Array.isArray(evidence.lookups));
  });
});

test('evidence-backed not-executed and run abandonment close cases without generic retry', async () => {
  const prepareUnknownCase = async (): Promise<{
    fixture: LedgerFixture;
    caseId: string;
    batchId: string;
  }> => {
    const fixture = await openLedgerFixture({
      register: (registry) => {
        registry.register(readCapability({ maxAttempts: 1 }));
      },
    });
    const commit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:reconcile-actions',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:reconcile',
        capabilityId: 'tool.workspace.read',
        input: { path: 'uncertain.txt' },
      }],
    });
    const provider = scriptedProvider(() => ({
      status: 'unknown',
      reason: 'socket closed after write',
    }));
    const result = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider,
    });
    const caseId = result.outcomes[0]?.reconciliationCaseId;
    assert.ok(caseId);
    return { fixture, caseId, batchId: commit.batch.id };
  };

  await test('evidence-backed not-executed requires evidence and cancels the operation', async () => {
    const { fixture, caseId, batchId } = await prepareUnknownCase();
    try {
      await assert.rejects(
        fixture.coordinator.reconcile({
          kind: 'confirm_not_executed',
          caseId,
          expectedVersion: 1,
          operator: PRINCIPAL_ID,
          evidence: {},
        }),
        (error: unknown) => {
          assert.ok(error instanceof ReconciliationValidationError);
          assert.equal(error.code, 'RECONCILIATION_EVIDENCE_REQUIRED');
          return true;
        },
      );
      assert.equal((await fixture.store.getReconciliationCase(caseId))?.version, 1);
      const resolved = await fixture.coordinator.reconcile({
        kind: 'confirm_not_executed',
        caseId,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
        evidence: {
          source: 'provider-control-plane',
          providerReceiptId: 'receipt:not-executed-0001',
        },
      });
      assert.equal(resolved.case.state, 'resolved');
      assert.equal(resolved.case.resolution, 'not_executed');
      assert.equal(resolved.operation?.state, 'canceled');
      assert.equal((await fixture.store.getBatch(batchId))?.batch.state, 'completed');
      assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'queued');
    } finally {
      fixture.db.close();
    }
  });

  await test('abandon_run abandons the case, batch and Run', async () => {
    const { fixture, caseId, batchId } = await prepareUnknownCase();
    try {
      const resolved = await fixture.coordinator.reconcile({
        kind: 'abandon_run',
        caseId,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
        reason: 'Operator cannot prove the external effect',
        evidence: { source: 'incident', ticketId: 'INC-2026-0042' },
      });
      assert.equal(resolved.case.state, 'abandoned');
      assert.equal(resolved.case.version, 2);
      assert.equal(resolved.case.resolvedBy, PRINCIPAL_ID);
      assert.equal(resolved.batch?.state, 'abandoned');
      assert.equal(resolved.run?.lifecycleState, 'interrupted');
      assert.equal(resolved.run?.terminalReason, 'reconciliation_abandoned');
      assert.equal((await fixture.store.getBatch(batchId))?.batch.state, 'abandoned');
    } finally {
      fixture.db.close();
    }
  });
});

test('restart recovery reopens persisted intents and parks an interrupted dispatch for reconciliation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-operation-ledger-'));
  const paths = [join(directory, 'normal.sqlite'), join(directory, 'crash.sqlite')];
  try {
    const clock = createClock();
    const register = (registry: ReturnType<typeof createToolCapabilityRegistry>): void => {
      registry.register(readCapability({ maxAttempts: 1 }));
    };
    const normal = await openLedgerFixture({ path: paths[0], register, clock });
    const normalCommit = await normal.coordinator.commitBatch({
      fence: normal.fence,
      batchKey: 'batch:restart-normal',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:restart-normal',
        capabilityId: 'tool.workspace.read',
        input: { path: 'restart.txt' },
      }],
    });
    normal.db.close();
    const reopenedNormal = await openLedgerFixture({
      path: paths[0],
      register,
      clock,
      fence: normal.fence,
      initializeRun: false,
    });
    try {
      const persisted = await reopenedNormal.store.getBatch(normalCommit.batch.id);
      assert.equal(persisted?.batch.state, 'intents_committed');
      assert.equal(persisted?.operations.length, 1);
      const provider = scriptedProvider(() => ({
        status: 'completed',
        providerIdentity: 'provider:fake:restart',
        outcome: { ok: true, resultRef: 'artifact:sha256:1234' },
      }));
      await reopenedNormal.coordinator.dispatchBatch({
        fence: reopenedNormal.fence,
        batchId: normalCommit.batch.id,
        provider,
      });
      assert.equal(provider.calls.length, 1);
      assert.equal((await reopenedNormal.store.getOperation(OP_A))?.state, 'completed');
    } finally {
      reopenedNormal.db.close();
    }

    const crashClock = createClock(BASE_NOW_MS + 1_000);
    const crashing = await openLedgerFixture({ path: paths[1], register, clock: crashClock });
    const crashCommit = await crashing.coordinator.commitBatch({
      fence: crashing.fence,
      batchKey: 'batch:restart-crash',
      operations: [{
        operationId: OP_A,
        operationKey: 'key:restart-crash',
        capabilityId: 'tool.workspace.read',
        input: { path: 'crash.txt' },
      }],
    });
    const capability = crashing.registry.require('tool.workspace.read');
    const crashFence = crashing.fence;
    await crashing.store.prepareBatchDispatch({
      fence: crashFence,
      batchId: crashCommit.batch.id,
      validations: [{
        operationId: OP_A,
        capability,
        approvalRequiredNow: false,
      }],
    });
    await crashing.store.beginOperationDispatch({
      fence: crashFence,
      operationId: OP_A,
      capability,
      approvalRequiredNow: false,
    });
    assert.equal((await crashing.store.getOperation(OP_A))?.state, 'dispatching');
    crashing.db.close();

    const recovered = await openLedgerFixture({
      path: paths[1],
      register,
      clock: crashClock,
      fence: crashFence,
      initializeRun: false,
    });
    try {
      const recovery = await recovered.coordinator.recoverAfterRestart({
        runId: RUN_ID,
        recoveredBy: PRINCIPAL_ID,
      });
      assert.equal(recovery.operations.length, 1);
      assert.equal(recovery.cases.length, 1);
      assert.equal(recovery.cases[0].state, 'open');
      assert.equal(recovery.operations[0].state, 'needs_reconciliation');
      assert.equal((await recovered.runStore.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');
      assert.equal((await recovered.store.getTurnBarrier(RUN_ID)).allowed, false);
      const resolved = await recovered.coordinator.reconcile({
        kind: 'record_observed_effect',
        caseId: recovery.cases[0].id,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
        outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:5678' },
        evidence: { source: 'provider-console', receiptId: 'receipt:restart-1' },
      });
      assert.equal(resolved.case.state, 'resolved');
      assert.equal(resolved.operation?.state, 'completed');
      assert.equal(resolved.run?.lifecycleState, 'queued');
    } finally {
      recovered.db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('stale attempt fences reject dispatch before any provider call', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability());
    },
  }, async (fixture) => {
    const commit = await commitWrite(fixture);
    await approve(fixture, commit.operations[0].approvalId ?? '');
    const past = new Date(Date.now() - 5_000).toISOString();
    fixture.db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, RUN_ID);
    fixture.db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
      .run(past, ATTEMPT_ID);
    const claim = await fixture.runStore.claimRun({
      runId: RUN_ID,
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID,
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:5555555555555555',
      boundaryDigest: 'boundary:sha256:6666666666666666',
      leaseTtlMs: 300_000,
      expectedState: 'running',
    });
    const provider = scriptedProvider(() => ({
      status: 'completed',
      providerIdentity: 'provider:fake:stale',
      outcome: { ok: true },
    }));
    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: commit.batch.id,
        provider,
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'LEASE_LOST');
        return true;
      },
    );
    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: {
          runId: RUN_ID,
          attemptId: claim.attempt.id,
          epoch: claim.attempt.epoch,
          owner: claim.attempt.workerId,
        },
        batchId: commit.batch.id,
        provider,
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'LEASE_LOST');
        return true;
      },
    );
    assert.equal(provider.calls.length, 0);
  });
});

test('cancellation intent survives reconciliation unpark and never returns to queued', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await commitSingleRead(fixture, OP_A, 'batch:cancel-unknown');
    let cancellationRequestedAt: string | undefined;
    const provider = scriptedProvider(async () => {
      const cancelled = await fixture.runCoordinator.requestCancellation({
        runId: RUN_ID,
        expectedState: 'running',
        reason: 'user requested stop',
        requestedBy: PRINCIPAL_ID,
      });
      cancellationRequestedAt = cancelled.run.cancelRequestedAt;
      return { status: 'unknown', reason: 'response lost after cancel request' };
    });
    const blocked = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider,
    });
    assert.equal(blocked.blocked, true);
    assert.ok(cancellationRequestedAt);
    const caseId = blocked.outcomes[0]?.reconciliationCaseId;
    assert.ok(caseId);
    const parked = await fixture.runStore.getRun(RUN_ID);
    assert.equal(parked?.lifecycleState, 'needs_reconciliation');
    assert.equal(parked?.cancelRequestedAt, cancellationRequestedAt);

    const resolved = await fixture.coordinator.reconcile({
      kind: 'record_observed_effect',
      caseId,
      expectedVersion: 1,
      operator: PRINCIPAL_ID,
      outcome: { ok: true, exitCode: 0 },
      evidence: {
        source: 'provider-console',
        receiptId: 'receipt:00000000-0000-4000-8000-000000000902',
      },
    });
    assert.equal(resolved.case.state, 'resolved');
    assert.equal(resolved.operation?.state, 'completed');
    const restored = await fixture.runStore.getRun(RUN_ID);
    assert.equal(restored?.lifecycleState, 'cancel_requested');
    assert.equal(restored?.cancelRequestedAt, cancellationRequestedAt);
    assert.equal(restored?.leaseOwner, undefined);
    const barrier = await fixture.coordinator.getTurnBarrier(RUN_ID);
    assert.equal(barrier.allowed, false);
    assert.ok(barrier.blockers.some((blocker) => blocker.kind === 'run_cancel_requested'));
    const lastStateEvent = fixture.db.prepare(`
      SELECT payload_json FROM run_events
      WHERE run_id = ? AND type = 'run.state_changed' ORDER BY seq DESC LIMIT 1
    `).get(RUN_ID) as { payload_json: string };
    const payload = JSON.parse(lastStateEvent.payload_json) as Record<string, unknown>;
    assert.equal(payload.fromState, 'needs_reconciliation');
    assert.equal(payload.toState, 'cancel_requested');

    const reclaimed = await fixture.runStore.claimRun({
      runId: RUN_ID,
      attemptId: ATTEMPT_ID_2,
      owner: 'worker:core-2',
      bootId: BOOT_ID,
      runtimeType: 'pi-durable',
      configDigest: 'config:sha256:7777777777777777',
      boundaryDigest: 'boundary:sha256:8888888888888888',
      leaseTtlMs: 300_000,
      expectedState: 'cancel_requested',
    });
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: {
          runId: RUN_ID,
          attemptId: reclaimed.attempt.id,
          epoch: reclaimed.attempt.epoch,
          owner: reclaimed.attempt.workerId,
        },
        batchKey: 'batch:after-cancel',
        operations: [{
          operationId: OP_B,
          operationKey: 'key:after-cancel',
          capabilityId: 'tool.workspace.read',
          input: { path: 'blocked.txt' },
        }],
      }),
      (error: unknown) => assertApprovalRejected(error, 'run_state_invalid'),
    );
  });
});

test('stale and superseded workers cannot write observations, unknowns, events or runs', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await commitSingleRead(fixture, OP_A, 'batch:stale-worker');
    const executionId = await startRunningDispatch(fixture, commit.batch.id);
    const staleFence = fixture.fence;
    const currentFence = await takeoverEpoch(fixture);
    const before = snapshotLedger(fixture.db);

    await assert.rejects(
      fixture.coordinator.observeOperation({
        operationId: OP_A,
        executionId,
        fence: staleFence,
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.store.recordOperationUnknown({
        operationId: OP_A,
        executionId,
        reason: 'late unknown from superseded worker',
        allowRetry: false,
        fence: staleFence,
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      (fixture.coordinator as unknown as {
        observeOperation(input: unknown): Promise<unknown>;
      }).observeOperation({
        operationId: OP_A,
        executionId,
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      (fixture.store as unknown as {
        recordOperationObservation(input: unknown): Promise<unknown>;
      }).recordOperationObservation({
        operationId: OP_A,
        executionId,
        observation: { status: 'running' },
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      (fixture.store as unknown as {
        recordOperationUnknown(input: unknown): Promise<unknown>;
      }).recordOperationUnknown({
        operationId: OP_A,
        executionId,
        reason: 'omitted fence',
        allowRetry: false,
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.coordinator.observeOperation({
        operationId: OP_A,
        executionId,
        fence: currentFence,
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      assertLeaseLost,
    );
    assert.deepEqual(snapshotLedger(fixture.db), before);
  });
});

test('expired worker leases cannot write observations or unknown results', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await commitSingleRead(fixture, OP_A, 'batch:expired-lease');
    const executionId = await startRunningDispatch(fixture, commit.batch.id);
    const past = new Date(Date.now() - 5_000).toISOString();
    fixture.db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, RUN_ID);
    fixture.db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
      .run(past, ATTEMPT_ID);
    const before = snapshotLedger(fixture.db);

    await assert.rejects(
      fixture.coordinator.observeOperation({
        operationId: OP_A,
        executionId,
        fence: fixture.fence,
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.store.recordOperationUnknown({
        operationId: OP_A,
        executionId,
        reason: 'unknown after lease expiry',
        allowRetry: false,
        fence: fixture.fence,
      }),
      assertLeaseLost,
    );
    assert.deepEqual(snapshotLedger(fixture.db), before);
  });
});

test('audited out-of-band observation resolves parked siblings only with operator and evidence', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const commit = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:out-of-band',
      operations: [
        {
          operationId: OP_A,
          operationKey: 'key:out-of-band:a',
          capabilityId: 'tool.workspace.read',
          input: { path: 'a.txt' },
        },
        {
          operationId: OP_B,
          operationKey: 'key:out-of-band:b',
          capabilityId: 'tool.workspace.read',
          input: { path: 'b.txt' },
        },
      ],
    });
    const provider = scriptedProvider(() => ({
      status: 'running',
      providerIdentity: 'provider:fake:running',
      resultRef: 'provider:receipt:running',
    }));
    const dispatched = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: commit.batch.id,
      provider,
    });
    const executionA = dispatched.outcomes.find((outcome) => outcome.operationId === OP_A)?.executionId;
    const executionB = dispatched.outcomes.find((outcome) => outcome.operationId === OP_B)?.executionId;
    assert.ok(executionA);
    assert.ok(executionB);
    const evidence = {
      source: 'provider-console',
      receiptId: 'receipt:00000000-0000-4000-8000-000000000903',
    };
    await assert.rejects(
      observeOutOfBand(fixture, {
        operationId: OP_A,
        executionId: executionA,
        operator: PRINCIPAL_ID,
        evidence,
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      OperationStateConflictError,
    );
    await assert.rejects(
      observeOutOfBand(fixture, {
        operationId: OP_A,
        executionId: executionA,
        operator: PRINCIPAL_ID,
        evidence: {},
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      OperationValidationError,
    );

    const unknown = await fixture.coordinator.observeOperation({
      operationId: OP_B,
      executionId: executionB,
      fence: fixture.fence,
      observation: { status: 'unknown', reason: 'provider response lost' },
    });
    assert.equal(unknown.operation.state, 'needs_reconciliation');
    assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');
    await assert.rejects(
      observeOutOfBand(fixture, {
        operationId: OP_A,
        executionId: executionA,
        operator: PRINCIPAL_ID,
        evidence: {},
        observation: { status: 'completed', outcome: { ok: true } },
      }),
      OperationValidationError,
    );
    const observed = await observeOutOfBand(fixture, {
      operationId: OP_A,
      executionId: executionA,
      operator: PRINCIPAL_ID,
      evidence,
      observation: { status: 'completed', outcome: { ok: true } },
    });
    assert.equal(observed.operation.state, 'completed');
    const resultEvent = fixture.db.prepare(`
      SELECT payload_json FROM run_events
      WHERE operation_id = ? AND type = 'operation.result' ORDER BY seq DESC LIMIT 1
    `).get(OP_A) as { payload_json: string };
    const resultPayload = JSON.parse(resultEvent.payload_json) as Record<string, unknown>;
    assert.equal(resultPayload.outOfBand, true);
    assert.equal(resultPayload.observedBy, PRINCIPAL_ID);
    assert.deepEqual(resultPayload.observationEvidence, evidence);
  });
});

test('restart recovery includes running operations and parks them for reconciliation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-operation-ledger-'));
  const path = join(directory, 'running.sqlite');
  try {
    const clock = createClock();
    const register = (registry: ReturnType<typeof createToolCapabilityRegistry>): void => {
      registry.register(readCapability({ maxAttempts: 1 }));
    };
    const crashing = await openLedgerFixture({ path, register, clock });
    const commit = await commitSingleRead(crashing, OP_A, 'batch:restart-running');
    await startRunningDispatch(crashing, commit.batch.id);
    assert.equal((await crashing.store.getOperation(OP_A))?.state, 'running');
    const crashFence = crashing.fence;
    crashing.db.close();

    const recovered = await openLedgerFixture({
      path,
      register,
      clock,
      fence: crashFence,
      initializeRun: false,
    });
    try {
      const recovery = await recovered.coordinator.recoverAfterRestart({
        runId: RUN_ID,
        recoveredBy: PRINCIPAL_ID,
      });
      assert.equal(recovery.operations.length, 1);
      assert.equal(recovery.operations[0].state, 'needs_reconciliation');
      assert.equal(recovery.cases.length, 1);
      assert.equal(recovery.cases[0].state, 'open');
      assert.equal(recovery.batches.length, 1);
      assert.equal(recovery.batches[0].state, 'blocked');
      assert.equal((await recovered.runStore.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');
      assert.equal((await recovered.coordinator.getTurnBarrier(RUN_ID)).allowed, false);
      const dispatch = recovered.db.prepare(`
        SELECT state FROM operation_dispatches WHERE operation_id = ?
      `).get(OP_A) as { state: string };
      assert.equal(dispatch.state, 'unknown');

      const resolved = await recovered.coordinator.reconcile({
        kind: 'record_observed_effect',
        caseId: recovery.cases[0].id,
        expectedVersion: 1,
        operator: PRINCIPAL_ID,
        outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:running1' },
        evidence: {
          source: 'provider-console',
          receiptId: 'receipt:00000000-0000-4000-8000-000000000904',
        },
      });
      assert.equal(resolved.operation?.state, 'completed');
      assert.equal(resolved.batch?.state, 'completed');
      assert.equal(resolved.run?.lifecycleState, 'queued');
    } finally {
      recovered.db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('observed operations on managed runs require an active fence and reject late state changes', async () => {
  await withFixture({}, async (fixture) => {
    const observedId = asOperationId(`acp-observed:${'1'.repeat(16)}:call-managed`);
    const base = {
      runId: RUN_ID,
      operationId: observedId,
      operationKey: 'acp:call-managed',
      canonicalInputDigest: 'c'.repeat(64),
      providerIdentity: 'local-acp',
    };
    await assert.rejects(
      fixture.store.recordObservedOperation({ ...base, state: 'running' }),
      (error: unknown) => error instanceof LeaseLostError && error.reason === 'fence_required',
    );
    await assert.rejects(
      fixture.store.recordObservedOperation({
        ...base,
        state: 'running',
        fence: { ...fixture.fence, epoch: fixture.fence.epoch + 1 },
        attemptEpoch: fixture.fence.epoch + 1,
      }),
      (error: unknown) => error instanceof LeaseLostError && error.reason === 'stale_epoch',
    );
    assert.equal(countRows(fixture.db, 'tool_operations'), 0);

    const started = await fixture.store.recordObservedOperation({
      ...base,
      state: 'running',
      fence: fixture.fence,
      attemptEpoch: fixture.fence.epoch,
    });
    assert.equal(started.state, 'running');
    assert.equal(started.observationMode, 'observed');
    assert.equal(started.attemptEpoch, fixture.fence.epoch);

    await assert.rejects(
      fixture.store.recordObservedOperation({
        ...base,
        canonicalInputDigest: 'd'.repeat(64),
        state: 'running',
        fence: fixture.fence,
        attemptEpoch: fixture.fence.epoch,
      }),
      OperationIdempotencyConflictError,
    );
    await assert.rejects(
      fixture.store.recordObservedOperation({
        ...base,
        operationId: asOperationId(`acp-observed:${'2'.repeat(16)}:call-managed`),
        state: 'running',
        fence: fixture.fence,
        attemptEpoch: fixture.fence.epoch,
      }),
      OperationIdempotencyConflictError,
    );

    const completed = await fixture.store.recordObservedOperation({
      ...base,
      state: 'completed',
      fence: fixture.fence,
      attemptEpoch: fixture.fence.epoch,
    });
    assert.equal(completed.state, 'completed');
    await assert.rejects(
      fixture.store.recordObservedOperation({
        ...base,
        state: 'running',
        fence: fixture.fence,
        attemptEpoch: fixture.fence.epoch,
      }),
      OperationStateConflictError,
    );
    await assert.rejects(
      fixture.store.recordObservedOperation({
        ...base,
        state: 'needs_reconciliation',
        fence: fixture.fence,
        attemptEpoch: fixture.fence.epoch,
      }),
      OperationStateConflictError,
    );
    assert.equal((await fixture.store.getOperation(observedId))?.state, 'completed');
  });
});

test('cancellation leaves active observed operations blocking until completion evidence arrives', async () => {
  await withFixture({}, async (fixture) => {
    const observedId = asOperationId(`acp-observed:${'3'.repeat(16)}:call-cancel`);
    const base = {
      runId: RUN_ID,
      operationId: observedId,
      operationKey: 'acp:call-cancel',
      canonicalInputDigest: 'e'.repeat(64),
      providerIdentity: 'local-acp',
      fence: fixture.fence,
      attemptEpoch: fixture.fence.epoch,
    };
    await fixture.store.recordObservedOperation({ ...base, state: 'running' });
    await fixture.runCoordinator.requestCancellation({
      runId: RUN_ID,
      expectedState: 'running',
      reason: 'user requested stop',
      requestedBy: PRINCIPAL_ID,
    });
    await assert.rejects(
      fixture.runCoordinator.transitionRun({
        fence: fixture.fence,
        expectedState: 'cancel_requested',
        nextState: 'canceled',
      }),
      (error: unknown) => (
        error instanceof OperationBarrierError
        && error.blocker.kind === 'active_batch'
        && error.blocker.operationId === observedId
      ),
    );
    assert.equal((await fixture.store.getOperation(observedId))?.state, 'running');
    assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'cancel_requested');

    const completed = await fixture.store.recordObservedOperation({ ...base, state: 'completed' });
    assert.equal(completed.state, 'completed');
    const completedRun = await fixture.runCoordinator.completeRun({ fence: fixture.fence });
    assert.equal(completedRun.run.lifecycleState, 'completed');
    assert.equal(completedRun.run.terminalReason, 'completed_after_cancel_request');
    assert.equal(completedRun.event.payload.completedAfterCancelRequest, true);
  });
});

test('restart recovery reconciles observed operations without inventing managed intents', async () => {
  await withFixture({}, async (fixture) => {
    const observed = async (
      operationId: OperationId,
      operationKey: string,
      state: 'dispatching' | 'running',
    ) => fixture.store.recordObservedOperation({
      runId: RUN_ID,
      operationId,
      operationKey,
      canonicalInputDigest: 'f'.repeat(64),
      providerIdentity: 'local-acp',
      state,
      fence: fixture.fence,
      attemptEpoch: fixture.fence.epoch,
    });
    const dispatchingId = asOperationId(`acp-observed:${'4'.repeat(16)}:call-dispatch`);
    const runningId = asOperationId(`acp-observed:${'5'.repeat(16)}:call-running`);
    await observed(dispatchingId, 'acp:call-dispatch', 'dispatching');
    await observed(runningId, 'acp:call-running', 'running');

    const recovery = await fixture.coordinator.recoverAfterRestart({ runId: RUN_ID });
    assert.equal(recovery.operations.length, 2);
    assert.ok(recovery.operations.every((operation) => operation.state === 'needs_reconciliation'));
    assert.ok(recovery.operations.every((operation) => operation.observationMode === 'observed'));
    assert.equal(recovery.cases.length, 2);
    assert.ok(recovery.cases.every((entry) => entry.state === 'open' && entry.operationId));
    assert.equal(await fixture.store.getOperationIntent(dispatchingId), undefined);
    assert.equal(await fixture.store.getOperationIntent(runningId), undefined);
    assert.equal(countRows(fixture.db, 'operation_intents'), 0);
    assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');

    const dispatchCase = recovery.cases.find((entry) => entry.operationId === dispatchingId);
    assert.ok(dispatchCase);
    const notExecuted = await fixture.coordinator.reconcile({
      kind: 'confirm_not_executed',
      caseId: dispatchCase.id,
      expectedVersion: 1,
      operator: PRINCIPAL_ID,
      evidence: {
        source: 'provider-control-plane',
        providerReceiptId: 'receipt:observed-not-executed',
      },
    });
    assert.equal(notExecuted.operation?.state, 'canceled');
    assert.equal((await fixture.runStore.getRun(RUN_ID))?.lifecycleState, 'needs_reconciliation');

    const runningCase = recovery.cases.find((entry) => entry.operationId === runningId);
    assert.ok(runningCase);
    const observedEffect = await fixture.coordinator.reconcile({
      kind: 'record_observed_effect',
      caseId: runningCase.id,
      expectedVersion: 1,
      operator: PRINCIPAL_ID,
      outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:observed' },
      evidence: { source: 'operator-console', note: 'verified output' },
    });
    assert.equal(observedEffect.operation?.state, 'completed');
    assert.equal(observedEffect.operation?.resultRef, 'artifact:sha256:observed');
    assert.equal(observedEffect.case.state, 'resolved');
    assert.equal(observedEffect.run?.lifecycleState, 'queued');
  });
});

test('idempotent batch replay binds complete intent metadata and requested batch membership', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ idempotencyScope: 'scope:a' }));
    },
  }, async (fixture) => {
    const baselineOperations = [
      {
        operationId: OP_A,
        operationKey: 'key:binding:a',
        capabilityId: 'tool.workspace.read',
        input: { path: 'a.txt' },
        targetRef: 'artifact:one',
        resourceGeneration: 1,
      },
      {
        operationId: OP_B,
        operationKey: 'key:binding:b',
        capabilityId: 'tool.workspace.read',
        input: { path: 'b.txt' },
        targetRef: 'artifact:two',
        resourceGeneration: 2,
      },
    ] as const;
    const baseline = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:binding',
      operations: baselineOperations,
    });
    const replay = await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:binding',
      operations: baselineOperations,
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.batch.id, baseline.batch.id);
    const counts = {
      operation_batches: countRows(fixture.db, 'operation_batches'),
      operation_batch_members: countRows(fixture.db, 'operation_batch_members'),
      operation_intents: countRows(fixture.db, 'operation_intents'),
      tool_operations: countRows(fixture.db, 'tool_operations'),
      run_events: countRows(fixture.db, 'run_events'),
    };

    const expectConflict = async (operations: readonly unknown[]): Promise<void> => {
      await assert.rejects(
        fixture.coordinator.commitBatch({
          fence: fixture.fence,
          batchKey: 'batch:binding',
          operations: operations as never,
        }),
        (error: unknown) => {
          assert.ok(error instanceof OperationIdempotencyConflictError);
          assert.equal(error.statusCode, 409);
          return true;
        },
      );
    };
    await expectConflict([baselineOperations[1], baselineOperations[0]]);
    await expectConflict([baselineOperations[0]]);
    await expectConflict([
      baselineOperations[0],
      {
        ...baselineOperations[1],
        operationId: OP_C,
        operationKey: 'key:binding:c',
      },
    ]);
    for (const variant of [
      readCapability({ idempotencyScope: 'scope:b' }),
      readCapability({ idempotencyScope: 'scope:a', approvalPolicy: 'always' }),
      readCapability({
        idempotencyScope: 'scope:a',
        effectClass: 'idempotent_write',
        maxAttempts: 1,
      }),
      readCapability({ idempotencyScope: 'scope:a', executionTarget: 'provider:other' }),
      readCapability({ idempotencyScope: 'scope:a', policy: { revision: 2 } }),
    ]) {
      fixture.registry.register(variant);
      await expectConflict(baselineOperations);
      fixture.registry.register(readCapability({ idempotencyScope: 'scope:a' }));
    }
    await expectConflict([
      { ...baselineOperations[0], targetRef: 'artifact:other' },
      baselineOperations[1],
    ]);
    await expectConflict([
      { ...baselineOperations[0], resourceGeneration: 9 },
      baselineOperations[1],
    ]);
    for (const [table, expected] of Object.entries(counts)) {
      assert.equal(countRows(fixture.db, table), expected, `${table} must not grow`);
    }
  });
});

test('idempotent replay binds approval expiry, scopes and policy snapshots', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(writeCapability());
    },
  }, async (fixture) => {
    const approvalExpiresAt = isoAfter(fixture.clock, 300_000);
    const writeOperation = {
      operationId: OP_C,
      operationKey: 'key:binding:write',
      capabilityId: 'tool.workspace.write',
      input: { path: 'write.txt', content: 'once' },
      approvalExpiresAt,
      approvalScopes: ['workspace:agentdock'],
    } as const;
    await fixture.coordinator.commitBatch({
      fence: fixture.fence,
      batchKey: 'batch:write-binding',
      operations: [writeOperation],
    });
    const counts = {
      operation_batches: countRows(fixture.db, 'operation_batches'),
      operation_batch_members: countRows(fixture.db, 'operation_batch_members'),
      operation_intents: countRows(fixture.db, 'operation_intents'),
      tool_operations: countRows(fixture.db, 'tool_operations'),
      run_events: countRows(fixture.db, 'run_events'),
    };
    const expectWriteConflict = async (
      override: Record<string, unknown>,
    ): Promise<void> => {
      await assert.rejects(
        fixture.coordinator.commitBatch({
          fence: fixture.fence,
          batchKey: 'batch:write-binding',
          operations: [{ ...writeOperation, ...override } as never],
        }),
        OperationIdempotencyConflictError,
      );
    };
    await expectWriteConflict({
      approvalExpiresAt: isoAfter(fixture.clock, 300_001),
    });
    await expectWriteConflict({ approvalScopes: ['workspace:other'] });
    fixture.registry.register(writeCapability({ approvalPolicy: 'policy' }));
    await expectWriteConflict({});
    fixture.registry.register(writeCapability({ approvalPolicy: 'never' }));
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:write-binding',
        operations: [{
          operationId: OP_C,
          operationKey: writeOperation.operationKey,
          capabilityId: writeOperation.capabilityId,
          input: writeOperation.input,
        }],
      }),
      OperationIdempotencyConflictError,
    );
    for (const [table, expected] of Object.entries(counts)) {
      assert.equal(countRows(fixture.db, table), expected, `${table} must not grow`);
    }
  });
});

test('stale fences fail closed before idempotent batch and completed-dispatch returns', async () => {
  await withFixture({
    register: (registry) => {
      registry.register(readCapability({ maxAttempts: 1 }));
    },
  }, async (fixture) => {
    const completedCommit = await commitSingleRead(fixture, OP_A, 'batch:completed-replay');
    const firstProvider = scriptedProvider(() => ({
      status: 'completed',
      providerIdentity: 'provider:fake:completed',
      outcome: { ok: true },
    }));
    const completed = await fixture.coordinator.dispatchBatch({
      fence: fixture.fence,
      batchId: completedCommit.batch.id,
      provider: firstProvider,
    });
    assert.equal(completed.batch.state, 'completed');
    assert.equal(firstProvider.calls.length, 1);
    const pendingCommit = await commitSingleRead(fixture, OP_B, 'batch:existing-intent');
    assert.equal(pendingCommit.deduplicated, false);

    const currentFence = await takeoverEpoch(fixture);
    const before = snapshotLedger(fixture.db);
    const replayer = scriptedProvider(() => ({
      status: 'completed',
      outcome: { ok: true },
    }));
    await assert.rejects(
      fixture.coordinator.dispatchBatch({
        fence: fixture.fence,
        batchId: completedCommit.batch.id,
        provider: replayer,
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.store.prepareBatchDispatch({
        fence: fixture.fence,
        batchId: completedCommit.batch.id,
        validations: [],
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.store.prepareBatchDispatch({
        fence: currentFence,
        batchId: completedCommit.batch.id,
        validations: [],
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: fixture.fence,
        batchKey: 'batch:existing-intent',
        operations: [{
          operationId: OP_B,
          operationKey: 'key:batch:existing-intent',
          capabilityId: 'tool.workspace.read',
          input: { path: 'batch:existing-intent.txt' },
        }],
      }),
      assertLeaseLost,
    );
    await assert.rejects(
      fixture.coordinator.commitBatch({
        fence: currentFence,
        batchKey: 'batch:existing-intent',
        operations: [{
          operationId: OP_B,
          operationKey: 'key:batch:existing-intent',
          capabilityId: 'tool.workspace.read',
          input: { path: 'batch:existing-intent.txt' },
        }],
      }),
      OperationIdempotencyConflictError,
    );
    assert.equal(replayer.calls.length, 0);
    assert.deepEqual(snapshotLedger(fixture.db), before);
  });
});
