import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type {
  ObservedSandbox,
  SandboxBinding,
  SandboxDestroyObservation,
  SandboxIntent,
  SandboxProvider,
  SandboxProviderCapabilities,
  SandboxProviderIdentity,
  SandboxResource,
  SandboxResourceId,
  SandboxResourceState,
} from '@cc/superai-contracts';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { executionAuthorityMigration } from '../../apps/daemon/src/acp/store/migrations/002-execution-authority.js';
import {
  localCoreMigrations,
  runLocalCoreMigrations,
  sandboxResourcesMigration,
  securityFoundationMigration,
} from '../../apps/daemon/src/acp/store/migrations/index.js';
import {
  runSqliteMigrations,
  SqliteMigrationError,
} from '../../apps/daemon/src/acp/store/migrations/runner.js';
import {
  SandboxResourceController,
} from '../../apps/daemon/src/sandbox/sandbox-resource-controller.js';
import {
  SandboxResourceConflictError,
  SandboxResourceLeaseLostError,
  SandboxResourceTombstoneError,
} from '../../apps/daemon/src/sandbox/sandbox-resource-errors.js';
import { SqliteSandboxResourceStore } from '../../apps/daemon/src/sandbox/sandbox-resource-store.js';
import {
  OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY,
  OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY,
  OPENSANDBOX_PROVIDER_ID_METADATA_KEY,
  OPENSANDBOX_RESOURCE_ID_METADATA_KEY,
  OpenSandboxProvider,
} from '../../apps/daemon/src/sandbox/opensandbox-provider.js';

const BASE_NOW = Date.parse('2026-12-20T10:00:00.000Z');
const NOW = '2026-12-20T10:00:00.000Z';
const WORKSPACE_ID = 'workspace-sandbox-controller';
const OTHER_WORKSPACE_ID = 'workspace-sandbox-controller-other';
const THREAD_ID = 'thread:workspace-sandbox-controller::00000000-0000-4000-8000-000000000010';
const PRINCIPAL_ID = 'principal:00000000-0000-4000-8000-000000000030';
const OTHER_PRINCIPAL_ID = 'principal:00000000-0000-4000-8000-000000000031';
const PROVIDER_ID = 'opensandbox-default';
const PROFILE_A = 'a'.repeat(64);
const PROFILE_B = 'b'.repeat(64);
const RESOURCE_A = resourceId(201);
const RESOURCE_B = resourceId(202);
const RESOURCE_C = resourceId(203);
const RESOURCE_D = resourceId(204);
const RESOURCE_E = resourceId(205);
const RESOURCE_F = resourceId(206);

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function resourceId(sequence: number): SandboxResourceId {
  return `sandbox:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}` as SandboxResourceId;
}

function runId(sequence: number): string {
  return `run:agentdock::00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}:1734685200000`;
}

function operationId(sequence: number): string {
  return `operation:00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

function makeIntent(
  id: SandboxResourceId = RESOURCE_A,
  binding: SandboxBinding = {
    runId: runId(20) as SandboxBinding['runId'],
    threadId: THREAD_ID,
    workspaceId: WORKSPACE_ID,
    principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
  },
): SandboxIntent {
  return {
    resourceId: id,
    providerId: PROVIDER_ID,
    provisionProfileDigest: PROFILE_A,
    binding,
    createRequest: {
      image: 'agentdock/pi-acp:local',
      entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
      env: { AGENTDOCK_TEST: '1' },
      metadata: {},
      volumes: [],
      ports: [8080],
      timeoutSeconds: 120,
      cpu: '1000m',
      memory: '2Gi',
    },
  };
}

function ensureThread(db: DatabaseSync): void {
  db.prepare(`
    INSERT OR IGNORE INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    WORKSPACE_ID,
    '00000000-0000-4000-8000-000000000010',
    'pi:workspace-sandbox-controller:00000000-0000-4000-8000-000000000010',
    'Sandbox controller test',
    'pi',
    NOW,
    NOW,
  );
}

function insertRun(db: DatabaseSync, id: string, lifecycleState: string): void {
  ensureThread(db);
  db.prepare(`
    INSERT INTO runs (id, thread_id, status, started_at, updated_at, lifecycle_state)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, THREAD_ID, lifecycleState === 'completed' ? 'completed' : 'running', NOW, NOW, lifecycleState);
}

function insertOperation(
  db: DatabaseSync,
  input: { id: string; runId: string; state: string; sandboxResourceId?: SandboxResourceId },
): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, attempt_epoch, operation_key, canonical_input_digest,
      capability_id, schema_digest, policy_digest, effect_class,
      state, observation_mode, sandbox_resource_id, created_at, updated_at
    ) VALUES (?, ?, 1, ?, 'input:sha256:1111', 'tool.bash', 'schema:sha256:2222',
      'policy:sha256:3333', 'non_idempotent_write', ?, 'managed', ?, ?, ?)
  `).run(
    input.id,
    input.runId,
    input.id,
    input.state,
    input.sandboxResourceId ?? null,
    NOW,
    NOW,
  );
}

function createEnvironment() {
  let currentTime = BASE_NOW;
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date(BASE_NOW) });
  const clock = () => new Date(currentTime);
  const store = new SqliteSandboxResourceStore(db, { now: clock });
  const provider = new FakeSandboxProvider();
  const controller = new SandboxResourceController({ store, provider, defaultLeaseTtlMs: 1000 });
  return {
    db,
    store,
    provider,
    controller,
    advance(milliseconds: number) {
      currentTime += milliseconds;
    },
  };
}

class FakeSandboxProvider implements SandboxProvider {
  identityState: SandboxProviderIdentity = {
    providerId: PROVIDER_ID,
    instanceIdentity: 'opensandbox-instance-a',
    displayName: 'Fake OpenSandbox',
  };
  capabilityState: SandboxProviderCapabilities = {
    lookupByResourceId: true,
    strongLookupConsistency: false,
    confirmedDestroy: false,
    detectsProviderReplacement: true,
  };
  readonly records = new Map<string, ObservedSandbox>();
  readonly byResourceId = new Map<SandboxResourceId, ObservedSandbox>();
  readonly createCalls: SandboxIntent[] = [];
  readonly findCalls: SandboxResourceId[] = [];
  readonly observeCalls: string[] = [];
  readonly destroyCalls: string[] = [];
  onCreate?: (intent: SandboxIntent) => Promise<ObservedSandbox>;
  onFind?: (resourceId: SandboxResourceId) => Promise<ObservedSandbox | null>;
  onObserve?: (providerResourceId: string) => Promise<ObservedSandbox | null>;
  onDestroy?: (providerResourceId: string) => Promise<SandboxDestroyObservation>;
  confirmDestroyed?: (providerResourceId: string) => Promise<SandboxDestroyObservation>;
  identityError?: Error;
  capabilitiesError?: Error;
  private sequence = 0;

  async identity(): Promise<SandboxProviderIdentity> {
    if (this.identityError) throw this.identityError;
    return { ...this.identityState };
  }

  async capabilities(): Promise<SandboxProviderCapabilities> {
    if (this.capabilitiesError) throw this.capabilitiesError;
    return { ...this.capabilityState };
  }

  async findByResourceId(resource: SandboxResourceId): Promise<ObservedSandbox | null> {
    this.findCalls.push(resource);
    if (this.onFind) return this.onFind(resource);
    return this.byResourceId.get(resource) ?? null;
  }

  async create(intent: SandboxIntent): Promise<ObservedSandbox> {
    this.createCalls.push(intent);
    if (this.onCreate) return this.onCreate(intent);
    return this.defaultRecord(intent, 'ready');
  }

  async observe(providerResourceId: string): Promise<ObservedSandbox | null> {
    this.observeCalls.push(providerResourceId);
    if (this.onObserve) return this.onObserve(providerResourceId);
    return this.records.get(providerResourceId) ?? null;
  }

  async destroy(providerResourceId: string): Promise<SandboxDestroyObservation> {
    this.destroyCalls.push(providerResourceId);
    if (this.onDestroy) return this.onDestroy(providerResourceId);
    if (this.capabilityState.confirmedDestroy) {
      return {
        outcome: 'confirmed_deleted',
        acknowledged: true,
        confirmed: true,
        observedState: 'deleted',
        providerResourceId,
      };
    }
    return {
      outcome: 'accepted_unconfirmed',
      acknowledged: true,
      confirmed: false,
      observedState: 'draining',
      providerResourceId,
    };
  }

  defaultRecord(
    intent: SandboxIntent,
    state: SandboxResourceState,
    providerResourceId = `sbx-${++this.sequence}`,
  ): ObservedSandbox {
    const observed: ObservedSandbox = {
      providerResourceId,
      identity: { ...this.identityState },
      state,
      provisionProfileDigest: intent.provisionProfileDigest,
      raw: { id: providerResourceId },
    };
    this.records.set(providerResourceId, observed);
    this.byResourceId.set(intent.resourceId, observed);
    return observed;
  }

  replaceInstance(instanceIdentity: string): void {
    this.identityState = { ...this.identityState, instanceIdentity };
  }
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .map((row) => row.name);
}

function indexSql(db: DatabaseSync, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { sql?: string } | undefined;
  assert.ok(row?.sql);
  return row.sql;
}

test('migration 003 creates the sandbox resource schema on a fresh database', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureLocalCoreAcpSchema(db);
    const result = runLocalCoreMigrations(db, { now: () => new Date(NOW) });
    assert.deepEqual(result, {
      previousVersion: 0,
      currentVersion: 10,
      appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    });
    assert.equal(localCoreMigrations[2], sandboxResourcesMigration);
    assert.deepEqual(columnNames(db, 'sandbox_resources'), [
      'id', 'provider_id', 'provider_identity', 'provision_profile_digest',
      'binding_run_id', 'binding_thread_id', 'binding_workspace_id', 'binding_principal_id',
      'provider_resource_id', 'desired_state', 'observed_state', 'lifecycle_epoch',
      'claim_owner', 'lease_expires_at', 'health_observed_at', 'capacity_reserved', 'tombstone',
      'create_attempted_at', 'destroy_requested_at', 'destroy_attempted_at', 'destroy_confirmed_at',
      'last_error_code', 'last_error_message', 'created_at', 'updated_at', 'deleted_at',
    ]);
    const uniqueSql = indexSql(db, 'idx_sandbox_resources_provider_resource');
    assert.match(uniqueSql, /WHERE provider_resource_id IS NOT NULL/);
    assert.doesNotMatch(uniqueSql, /tombstone = 0/);
  } finally {
    db.close();
  }
});

test('migration 003 upgrades v2 data, is idempotent, and preserves checksum compatibility', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureLocalCoreAcpSchema(db);
    const baseline = runSqliteMigrations(
      db,
      [securityFoundationMigration, executionAuthorityMigration],
      { now: () => new Date(NOW) },
    );
    assert.deepEqual(baseline.appliedVersions, [1, 2]);
    insertRun(db, runId(1), 'completed');
    const runsBefore = (db.prepare('SELECT id, lifecycle_state FROM runs ORDER BY id').all())
      .map((row) => ({ ...row }));

    const upgraded = runLocalCoreMigrations(db, { now: () => new Date(NOW) });
    assert.deepEqual(upgraded, {
      previousVersion: 2,
      currentVersion: 10,
      appliedVersions: [3, 4, 5, 6, 7, 8, 9, 10],
    });
    assert.deepEqual(
      (db.prepare('SELECT id, lifecycle_state FROM runs ORDER BY id').all()).map((row) => ({ ...row })),
      runsBefore,
    );
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM sandbox_resources').get() as { count: number }).count),
      0,
    );
    const ledgerBefore = db.prepare(`
      SELECT version, name, checksum, applied_at, duration_ms
      FROM schema_migrations ORDER BY version ASC
    `).all().map((row) => ({ ...row }));

    const noOp = runLocalCoreMigrations(db, { now: () => new Date('2030-01-01T00:00:00.000Z') });
    assert.deepEqual(noOp, { previousVersion: 10, currentVersion: 10, appliedVersions: [] });
    assert.deepEqual(
      db.prepare(`
        SELECT version, name, checksum, applied_at, duration_ms
        FROM schema_migrations ORDER BY version ASC
      `).all().map((row) => ({ ...row })),
      ledgerBefore,
    );
    assert.equal((ledgerBefore[2] as { checksum: string }).checksum, sandboxResourcesMigration.checksum);

    db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 3').run('0'.repeat(64));
    assert.throws(
      () => runLocalCoreMigrations(db),
      (error: unknown) => error instanceof SqliteMigrationError && error.code === 'CHECKSUM_MISMATCH',
    );
  } finally {
    db.close();
  }
});

test('lost create response is resolved by durable lookup without repeating create', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent();
    let persistedBeforeCreate = false;
    let lookupVisible = false;
    let record: ObservedSandbox | undefined;
    env.provider.onCreate = async (input) => {
      const inFlight = await env.store.getResource(input.resourceId);
      persistedBeforeCreate = Boolean(inFlight?.createAttemptedAt)
        && inFlight?.observedState === 'provisioning';
      record = env.provider.defaultRecord(input, 'ready', 'sbx-lost-create');
      throw new Error('connection reset after create was accepted');
    };
    env.provider.onFind = async (resource) => (
      lookupVisible ? env.provider.byResourceId.get(resource) ?? null : null
    );

    const parked = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.equal(persistedBeforeCreate, true);
    assert.equal(parked.observedState, 'unknown');
    assert.equal(parked.capacityReserved, true);
    assert.equal(parked.tombstone, false);
    assert.ok(parked.createAttemptedAt);
    assert.equal(env.provider.createCalls.length, 1);
    assert.equal(env.provider.findCalls.length, 1);

    const stillParked = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.equal(stillParked.observedState, 'unknown');
    assert.equal(env.provider.createCalls.length, 1);
    assert.equal(env.provider.findCalls.length, 2);

    lookupVisible = true;
    const adopted = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.equal(adopted.observedState, 'ready');
    assert.equal(adopted.providerResourceId, record?.providerResourceId);
    assert.equal(adopted.providerIdentity, env.provider.identityState.instanceIdentity);
    assert.equal(adopted.capacityReserved, true);
    assert.ok(adopted.healthObservedAt);
    assert.equal(env.provider.createCalls.length, 1);
  } finally {
    env.db.close();
  }
});

test('durable claim serializes concurrent controllers', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent();
    const entered = deferred<void>();
    const release = deferred<ObservedSandbox>();
    let pendingIntent: SandboxIntent | undefined;
    env.provider.onCreate = async (input) => {
      pendingIntent = input;
      entered.resolve();
      return release.promise;
    };
    const first = env.controller.provision({ intent, owner: 'controller-a' });
    await entered.promise;

    await assert.rejects(
      env.controller.provision({ intent, owner: 'controller-b' }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_RESOURCE_CLAIMED',
    );
    assert.equal(env.provider.createCalls.length, 1);
    assert.ok(pendingIntent);
    release.resolve(env.provider.defaultRecord(pendingIntent, 'ready', 'sbx-concurrent'));
    const ready = await first;
    assert.equal(ready.observedState, 'ready');
    assert.equal(ready.claimOwner, undefined);
    assert.equal(env.provider.createCalls.length, 1);
    assert.equal(env.provider.observeCalls.length, 1);
  } finally {
    env.db.close();
  }
});

test('per-thread ownership lease serializes distinct run owners and preserves ready resource', async () => {
  const env = createEnvironment();
  try {
    const firstOwner = `sandbox-lease:${runId(71)}:attempt:1`;
    const secondOwner = `sandbox-lease:${runId(72)}:attempt:1`;
    const blockedOwner = `sandbox-lease:${runId(73)}:attempt:1`;
    const intent = makeIntent(RESOURCE_A, {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    });
    const first = await env.controller.provisionWithLease({
      intent,
      owner: firstOwner,
      leaseTtlMs: 1000,
      exclusiveBindingScope: 'thread',
    });
    assert.equal(first.resource.observedState, 'ready');
    assert.equal(first.resource.claimOwner, firstOwner);
    assert.equal(env.provider.createCalls.length, 1);

    await assert.rejects(
      env.controller.provisionWithLease({
        intent,
        owner: blockedOwner,
        leaseTtlMs: 1000,
        exclusiveBindingScope: 'thread',
        waitTimeoutMs: 20,
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_RESOURCE_CLAIM_TIMEOUT',
    );

    let secondSettled = false;
    const secondPromise = env.controller.provisionWithLease({
      intent,
      owner: secondOwner,
      leaseTtlMs: 1000,
      exclusiveBindingScope: 'thread',
      waitTimeoutMs: 1000,
    }).then((result) => {
      secondSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(secondSettled, false);
    assert.equal(env.provider.createCalls.length, 1);

    const released = await first.lease.release();
    assert.equal(released.claimOwner, undefined);
    const second = await secondPromise;
    assert.equal(second.resource.id, RESOURCE_A);
    assert.equal(second.resource.observedState, 'ready');
    assert.equal(second.resource.claimOwner, secondOwner);
    assert.equal(second.resource.lifecycleEpoch, first.resource.lifecycleEpoch + 1);
    assert.equal(env.provider.createCalls.length, 1);

    await second.lease.release();
    const stored = await env.store.getResource(RESOURCE_A);
    assert.equal(stored?.observedState, 'ready');
    assert.equal(stored?.tombstone, false);
    assert.equal(stored?.claimOwner, undefined);
    assert.equal(env.provider.destroyCalls.length, 0);
  } finally {
    env.db.close();
  }
});

test('expired leases fence stale controller writes after a new epoch claims ownership', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent();
    const entered = deferred<void>();
    const release = deferred<ObservedSandbox>();
    let pendingIntent: SandboxIntent | undefined;
    env.provider.onCreate = async (input) => {
      pendingIntent = input;
      entered.resolve();
      return release.promise;
    };
    const staleProvision = env.controller.provision({
      intent,
      owner: 'controller-a',
      leaseTtlMs: 1000,
    });
    await entered.promise;
    env.advance(5000);

    const reconciled = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
      leaseTtlMs: 1000,
    });
    assert.equal(reconciled.lifecycleEpoch, 3);
    assert.equal(reconciled.observedState, 'unknown');
    assert.equal(reconciled.claimOwner, undefined);

    assert.ok(pendingIntent);
    release.resolve(env.provider.defaultRecord(pendingIntent, 'ready', 'sbx-stale'));
    await assert.rejects(
      staleProvision,
      (error: unknown) => error instanceof SandboxResourceLeaseLostError
        && error.reason === 'fence_mismatch',
    );
    const stored = await env.store.getResource(RESOURCE_A);
    assert.equal(stored?.lifecycleEpoch, 3);
    assert.equal(stored?.providerResourceId, undefined);
    assert.equal(stored?.observedState, 'unknown');
    assert.equal(env.provider.createCalls.length, 1);
  } finally {
    env.db.close();
  }
});

test('provider replacement parks the resource without destructive provider calls', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent();
    const ready = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.equal(ready.observedState, 'ready');
    const observeCallsBefore = env.provider.observeCalls.length;
    env.provider.replaceInstance('opensandbox-instance-b');

    const parked = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(parked.desiredState, 'unknown');
    assert.equal(parked.observedState, 'unknown');
    assert.equal(parked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(parked.capacityReserved, true);
    assert.equal(parked.tombstone, false);
    assert.equal(env.provider.observeCalls.length, observeCallsBefore);

    const destroyResult = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-c',
    });
    assert.equal(destroyResult.tombstone, false);
    assert.equal(env.provider.destroyCalls.length, 0);
  } finally {
    env.db.close();
  }
});

test('observed profile digest mismatch parks the resource without releasing capacity', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent();
    const ready = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.ok(ready.providerResourceId);
    const original = env.provider.records.get(ready.providerResourceId);
    assert.ok(original);
    env.provider.onObserve = async () => ({ ...original, provisionProfileDigest: PROFILE_B });

    const parked = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(parked.lastErrorCode, 'SANDBOX_PROFILE_MISMATCH');
    assert.equal(parked.observedState, 'unknown');
    assert.equal(parked.capacityReserved, true);
    assert.equal(parked.tombstone, false);
  } finally {
    env.db.close();
  }
});

test('markerless and foreign observations park managed resources without deletion', async () => {
  const env = createEnvironment();
  try {
    const scope = {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    };
    const markerlessReady = await env.controller.provision({
      intent: makeIntent(RESOURCE_A, scope),
      owner: `sandbox-lease:${runId(74)}:attempt:1`,
    });
    assert.ok(markerlessReady.providerResourceId);
    const markerlessRecord = env.provider.records.get(markerlessReady.providerResourceId);
    assert.ok(markerlessRecord);
    env.provider.onObserve = async () => ({
      ...markerlessRecord,
      identity: {
        providerId: PROVIDER_ID,
        instanceIdentity: '',
      },
      identityMarkerPresent: false,
    });
    const markerlessParked = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: `sandbox-lease:${runId(74)}:attempt:2`,
    });
    assert.equal(markerlessParked.desiredState, 'unknown');
    assert.equal(markerlessParked.observedState, 'unknown');
    assert.equal(markerlessParked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(markerlessParked.capacityReserved, true);
    assert.equal(markerlessParked.tombstone, false);
    assert.equal(markerlessParked.providerResourceId, markerlessReady.providerResourceId);
    assert.equal(env.provider.destroyCalls.length, 0);

    delete env.provider.onObserve;
    const foreignReady = await env.controller.provision({
      intent: makeIntent(RESOURCE_B, scope),
      owner: `sandbox-lease:${runId(75)}:attempt:1`,
    });
    assert.ok(foreignReady.providerResourceId);
    const foreignRecord = env.provider.records.get(foreignReady.providerResourceId);
    assert.ok(foreignRecord);
    env.provider.onObserve = async () => ({
      ...foreignRecord,
      identity: {
        providerId: PROVIDER_ID,
        instanceIdentity: 'opensandbox-instance-foreign',
      },
      identityMarkerPresent: true,
    });
    const foreignParked = await env.controller.reconcile({
      resourceId: RESOURCE_B,
      owner: `sandbox-lease:${runId(75)}:attempt:2`,
    });
    assert.equal(foreignParked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(foreignParked.observedState, 'unknown');
    assert.equal(foreignParked.capacityReserved, true);
    assert.equal(foreignParked.tombstone, false);
    assert.equal(env.provider.destroyCalls.length, 0);

    delete env.provider.onObserve;
    const providerMismatchReady = await env.controller.provision({
      intent: makeIntent(RESOURCE_C, scope),
      owner: `sandbox-lease:${runId(76)}:attempt:1`,
    });
    assert.ok(providerMismatchReady.providerResourceId);
    const providerMismatchRecord = env.provider.records.get(providerMismatchReady.providerResourceId);
    assert.ok(providerMismatchRecord);
    env.provider.onObserve = async () => ({
      ...providerMismatchRecord,
      identity: {
        providerId: 'opensandbox-foreign-provider',
        instanceIdentity: env.provider.identityState.instanceIdentity,
      },
      identityMarkerPresent: true,
    });
    const providerMismatchParked = await env.controller.reconcile({
      resourceId: RESOURCE_C,
      owner: `sandbox-lease:${runId(76)}:attempt:2`,
    });
    assert.equal(providerMismatchParked.lastErrorCode, 'SANDBOX_PROVIDER_ID_MISMATCH');
    assert.equal(providerMismatchParked.observedState, 'unknown');
    assert.equal(providerMismatchParked.capacityReserved, true);
    assert.equal(providerMismatchParked.tombstone, false);

    for (const resourceId of [RESOURCE_A, RESOURCE_B, RESOURCE_C]) {
      const destroyed = await env.controller.destroy({
        resourceId,
        owner: `sandbox-lease:${runId(77)}:attempt:1`,
      });
      assert.equal(destroyed.tombstone, false);
      assert.equal(destroyed.capacityReserved, true);
    }
    assert.equal(env.provider.destroyCalls.length, 0);
  } finally {
    env.db.close();
  }
});

test('markerless create and lookup responses park without deleting or repeating create', async () => {
  const env = createEnvironment();
  try {
    env.provider.onCreate = async (input) => ({
      providerResourceId: 'sbx-unmarked-create',
      identity: {
        providerId: PROVIDER_ID,
        instanceIdentity: '',
      },
      identityMarkerPresent: false,
      state: 'ready',
      provisionProfileDigest: input.provisionProfileDigest,
    });
    const createParked = await env.controller.provision({
      intent: makeIntent(RESOURCE_D, {
        threadId: THREAD_ID,
        workspaceId: WORKSPACE_ID,
        principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      }),
      owner: `sandbox-lease:${runId(78)}:attempt:1`,
    });
    assert.equal(createParked.providerResourceId, 'sbx-unmarked-create');
    assert.equal(createParked.observedState, 'unknown');
    assert.equal(createParked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(createParked.capacityReserved, true);
    assert.equal(createParked.tombstone, false);
    assert.equal(env.provider.createCalls.length, 1);
    assert.equal(env.provider.observeCalls.length, 0);
    assert.equal(env.provider.destroyCalls.length, 0);

    env.provider.onCreate = async () => {
      throw new Error('connection reset after create was accepted');
    };
    env.provider.onFind = async () => ({
      providerResourceId: 'sbx-unmarked-lookup',
      identity: {
        providerId: PROVIDER_ID,
        instanceIdentity: '',
      },
      identityMarkerPresent: false,
      state: 'ready',
      provisionProfileDigest: PROFILE_A,
    });
    const lookupParked = await env.controller.provision({
      intent: makeIntent(RESOURCE_E, {
        threadId: THREAD_ID,
        workspaceId: WORKSPACE_ID,
        principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      }),
      owner: `sandbox-lease:${runId(79)}:attempt:1`,
    });
    assert.equal(lookupParked.providerResourceId, undefined);
    assert.equal(lookupParked.observedState, 'unknown');
    assert.equal(lookupParked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(lookupParked.capacityReserved, true);
    assert.equal(lookupParked.tombstone, false);
    assert.ok(lookupParked.createAttemptedAt);
    assert.equal(env.provider.createCalls.length, 2);
    assert.equal(env.provider.findCalls.length, 1);

    const destroyParked = await env.controller.destroy({
      resourceId: RESOURCE_E,
      owner: `sandbox-lease:${runId(79)}:attempt:2`,
    });
    assert.equal(destroyParked.tombstone, false);
    assert.equal(destroyParked.capacityReserved, true);
    assert.equal(env.provider.destroyCalls.length, 0);
  } finally {
    env.db.close();
  }
});

test('active and unknown operations plus unconfirmed cancellation block destroy', async () => {
  const env = createEnvironment();
  try {
    const boundRunId = runId(31);
    const opId = operationId(41);
    insertRun(env.db, boundRunId, 'running');
    const intent = makeIntent(RESOURCE_A, {
      runId: boundRunId as SandboxBinding['runId'],
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    });
    await env.controller.provision({ intent, owner: 'controller-a' });
    insertOperation(env.db, { id: opId, runId: boundRunId, state: 'running' });

    const blocked = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(blocked.lastErrorCode, 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS');
    assert.equal(blocked.desiredState, 'ready');
    assert.equal(blocked.capacityReserved, true);
    assert.equal(blocked.tombstone, false);
    assert.equal(env.provider.destroyCalls.length, 0);

    env.db.prepare('UPDATE tool_operations SET state = ? WHERE id = ?').run('unknown', opId);
    const unknownBlocked = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(unknownBlocked.lastErrorCode, 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS');
    assert.equal(env.provider.destroyCalls.length, 0);

    env.db.prepare('UPDATE tool_operations SET state = ? WHERE id = ?').run('completed', opId);
    env.db.prepare('UPDATE runs SET lifecycle_state = ? WHERE id = ?').run('cancel_requested', boundRunId);
    const cancelBlocked = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(cancelBlocked.lastErrorCode, 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS');
    assert.equal(env.provider.destroyCalls.length, 0);

    env.db.prepare('UPDATE runs SET lifecycle_state = ? WHERE id = ?').run('completed', boundRunId);
    const unconfirmed = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(unconfirmed.lastErrorCode, 'SANDBOX_DESTROY_UNCONFIRMED');
    assert.equal(env.provider.destroyCalls.length, 1);
    assert.equal(unconfirmed.capacityReserved, true);
    assert.equal(unconfirmed.tombstone, false);
  } finally {
    env.db.close();
  }
});

test('per-thread and explicitly bound sandbox resources protect active Operations', async () => {
  const env = createEnvironment();
  try {
    const boundRunId = runId(32);
    const otherRunId = runId(33);
    const opId = operationId(42);
    const explicitOpId = operationId(43);
    insertRun(env.db, boundRunId, 'running');
    insertRun(env.db, otherRunId, 'running');
    env.db.prepare('UPDATE runs SET workspace_id = ?, principal_id = ? WHERE id = ?').run(
      WORKSPACE_ID,
      PRINCIPAL_ID,
      boundRunId,
    );
    const intent = makeIntent(RESOURCE_B, {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    });
    await env.controller.provision({ intent, owner: 'controller-a' });
    insertOperation(env.db, { id: opId, runId: boundRunId, state: 'running' });

    const blocked = await env.controller.destroy({ resourceId: RESOURCE_B, owner: 'controller-b' });
    assert.equal(blocked.lastErrorCode, 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS');
    assert.equal(env.provider.destroyCalls.length, 0);

    env.db.prepare('UPDATE tool_operations SET state = ? WHERE id = ?').run('completed', opId);
    insertOperation(env.db, {
      id: explicitOpId,
      runId: otherRunId,
      state: 'unknown',
      sandboxResourceId: RESOURCE_B,
    });
    const explicitBlocked = await env.controller.destroy({
      resourceId: RESOURCE_B,
      owner: 'controller-b',
    });
    assert.equal(explicitBlocked.lastErrorCode, 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS');
    assert.equal(env.provider.destroyCalls.length, 0);
  } finally {
    env.db.close();
  }
});

test('unconfirmed destroy and unsupported confirmation keep capacity reserved', async () => {
  const env = createEnvironment();
  try {
    const intentA = makeIntent(RESOURCE_A, {});
    await env.controller.provision({ intent: intentA, owner: 'controller-a' });
    const first = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(first.desiredState, 'deleted');
    assert.equal(first.observedState, 'draining');
    assert.equal(first.capacityReserved, true);
    assert.equal(first.tombstone, false);
    assert.equal(first.destroyConfirmedAt, undefined);
    assert.equal(first.lastErrorCode, 'SANDBOX_DESTROY_UNCONFIRMED');
    const firstResource = first.providerResourceId;
    assert.ok(firstResource);

    await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(env.provider.destroyCalls.filter((id) => id === firstResource).length, 1);

    const intentB = makeIntent(RESOURCE_B, {});
    await env.controller.provision({ intent: intentB, owner: 'controller-a' });
    env.provider.onDestroy = async (providerResourceId) => ({
      outcome: 'confirmed_deleted',
      acknowledged: true,
      confirmed: true,
      observedState: 'deleted',
      providerResourceId,
    });
    const unsupported = await env.controller.destroy({ resourceId: RESOURCE_B, owner: 'controller-b' });
    assert.equal(unsupported.capacityReserved, true);
    assert.equal(unsupported.tombstone, false);
    assert.equal(unsupported.destroyConfirmedAt, undefined);
    assert.equal(unsupported.lastErrorCode, 'SANDBOX_DESTROY_UNCONFIRMED');
  } finally {
    env.db.close();
  }
});

test('lost delete response remains unknown and is never retried blindly', async () => {
  const env = createEnvironment();
  try {
    const intent = makeIntent(RESOURCE_A, {});
    const ready = await env.controller.provision({ intent, owner: 'controller-a' });
    const providerResourceId = ready.providerResourceId;
    assert.ok(providerResourceId);
    env.provider.onDestroy = async () => {
      throw new Error('connection reset after DELETE');
    };

    const unknown = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(unknown.desiredState, 'deleted');
    assert.equal(unknown.observedState, 'unknown');
    assert.equal(unknown.capacityReserved, true);
    assert.equal(unknown.tombstone, false);
    assert.equal(unknown.destroyConfirmedAt, undefined);
    assert.ok(unknown.destroyAttemptedAt);
    assert.equal(unknown.lastErrorCode, 'SANDBOX_DESTROY_OUTCOME_UNKNOWN');
    assert.equal(unknown.binding.runId, intent.binding.runId);
    assert.equal(unknown.providerResourceId, providerResourceId);

    await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(env.provider.destroyCalls.filter((id) => id === providerResourceId).length, 1);
    const stored = await env.store.getResource(RESOURCE_A);
    assert.equal(stored?.capacityReserved, true);
    assert.equal(stored?.tombstone, false);
  } finally {
    env.db.close();
  }
});

test('persisted destroy attempt converges through provider confirmation without reissuing delete', async () => {
  const env = createEnvironment();
  try {
    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    await env.controller.provision({ intent: makeIntent(RESOURCE_A, {}), owner: 'controller-a' });
    const providerResourceId = (await env.store.getResource(RESOURCE_A))?.providerResourceId;
    assert.ok(providerResourceId);
    env.provider.onDestroy = async () => {
      throw new Error('connection reset after DELETE');
    };
    const unknown = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(unknown.observedState, 'unknown');
    assert.ok(unknown.destroyAttemptedAt);
    assert.equal(env.provider.destroyCalls.length, 1);

    const confirmDestroyedCalls: string[] = [];
    env.provider.confirmDestroyed = async (id) => {
      confirmDestroyedCalls.push(id);
      return {
      outcome: 'confirmed_deleted',
      acknowledged: false,
      confirmed: true,
      observedState: 'deleted',
      providerResourceId: id,
      reason: 'provider no longer returns the resource after the persisted attempt',
      };
    };
    const reconciled = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-c',
    });
    assert.equal(reconciled.tombstone, true);
    assert.equal(reconciled.capacityReserved, false);
    assert.ok(reconciled.destroyConfirmedAt);
    assert.equal(env.provider.destroyCalls.length, 1);
    assert.deepEqual(confirmDestroyedCalls, [providerResourceId]);
  } finally {
    env.db.close();
  }
});

test('exclusive thread binding rejects concurrent durable sandbox ownership', async () => {
  const env = createEnvironment();
  try {
    await env.controller.provision({
      intent: makeIntent(RESOURCE_A, { threadId: THREAD_ID }),
      owner: 'controller-a',
      exclusiveBindingScope: 'thread',
    });
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, { threadId: THREAD_ID }),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_CONCURRENCY_CONFLICT',
    );
    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    const next = await env.controller.provision({
      intent: makeIntent(RESOURCE_B, { threadId: THREAD_ID }),
      owner: 'controller-b',
      exclusiveBindingScope: 'thread',
    });
    assert.equal(next.id, RESOURCE_B);
    assert.equal(next.observedState, 'ready');
  } finally {
    env.db.close();
  }
});

test('exclusive thread reuse rejects cross-workspace and cross-principal boundaries', async () => {
  const env = createEnvironment();
  try {
    const scope = {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    };
    await env.controller.provision({
      intent: makeIntent(RESOURCE_A, scope),
      owner: 'controller-a',
      exclusiveBindingScope: 'thread',
    });

    const reused = await env.controller.provision({
      intent: makeIntent(RESOURCE_A, scope),
      owner: 'controller-b',
      exclusiveBindingScope: 'thread',
    });
    assert.equal(reused.id, RESOURCE_A);
    assert.equal(env.provider.createCalls.length, 1);

    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_A, {
          ...scope,
          principalId: OTHER_PRINCIPAL_ID as SandboxBinding['principalId'],
        }),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_INTENT_CONFLICT',
    );
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, {
          ...scope,
          workspaceId: OTHER_WORKSPACE_ID,
        }),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, {
          ...scope,
          principalId: OTHER_PRINCIPAL_ID as SandboxBinding['principalId'],
        }),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, scope),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_CONCURRENCY_CONFLICT',
    );

    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    const sequential = await env.controller.provision({
      intent: makeIntent(RESOURCE_B, scope),
      owner: 'controller-b',
      exclusiveBindingScope: 'thread',
    });
    assert.equal(sequential.id, RESOURCE_B);
    assert.equal(sequential.observedState, 'ready');

    await env.controller.destroy({ resourceId: RESOURCE_B, owner: 'controller-c' });
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_C, {
          ...scope,
          workspaceId: OTHER_WORKSPACE_ID,
        }),
        owner: 'controller-c',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_C, {
          ...scope,
          principalId: OTHER_PRINCIPAL_ID as SandboxBinding['principalId'],
        }),
        owner: 'controller-c',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    const reusedAfterDelete = await env.controller.provision({
      intent: makeIntent(RESOURCE_C, scope),
      owner: 'controller-c',
      exclusiveBindingScope: 'thread',
    });
    assert.equal(reusedAfterDelete.id, RESOURCE_C);
    assert.equal(reusedAfterDelete.observedState, 'ready');
    assert.equal(env.provider.createCalls.length, 3);
  } finally {
    env.db.close();
  }
});

test('expired claim takeover parks the resource unknown until provider reconciliation', async () => {
  const env = createEnvironment();
  try {
    const scope = {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    };
    const ready = await env.controller.provision({
      intent: makeIntent(RESOURCE_A, scope),
      owner: 'controller-a',
      exclusiveBindingScope: 'thread',
    });
    assert.ok(ready.providerResourceId);
    await env.store.claimResource({
      resourceId: RESOURCE_A,
      owner: 'dead-node',
      leaseTtlMs: 1000,
    });
    env.advance(5000);

    const observeStarted = deferred<void>();
    const observeRelease = deferred<ObservedSandbox | null>();
    env.provider.onObserve = async () => {
      observeStarted.resolve();
      return observeRelease.promise;
    };
    const reconciling = env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
      leaseTtlMs: 1000,
    });
    await observeStarted.promise;

    const parked = await env.store.getResource(RESOURCE_A);
    assert.equal(parked?.observedState, 'unknown');
    assert.equal(parked?.lastErrorCode, 'SANDBOX_CLAIM_LEASE_EXPIRED');
    assert.equal(parked?.capacityReserved, true);
    assert.equal(parked?.tombstone, false);
    assert.equal(parked?.providerResourceId, ready.providerResourceId);
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, scope),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_CONCURRENCY_CONFLICT',
    );
    const duringReconcile = await env.controller.garbageCollect({
      owner: 'gc',
      leaseTtlMs: 1000,
      apply: true,
    });
    assert.equal(duringReconcile.collected.length, 0);
    assert.equal(
      duringReconcile.skipped.find((entry) => entry.resourceId === RESOURCE_A)?.reason,
      'unknown_state',
    );
    assert.equal(env.provider.destroyCalls.length, 0);

    const record = env.provider.records.get(ready.providerResourceId);
    assert.ok(record);
    delete env.provider.onObserve;
    observeRelease.resolve(record);
    const recovered = await reconciling;
    assert.equal(recovered.observedState, 'ready');
    assert.equal(recovered.lastErrorCode, undefined);
    assert.equal(recovered.capacityReserved, true);
    assert.equal(recovered.providerResourceId, ready.providerResourceId);
    assert.equal(env.provider.createCalls.length, 1);

    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    const deleted = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(deleted.tombstone, true);
    assert.equal(deleted.capacityReserved, false);
    const reused = await env.controller.provision({
      intent: makeIntent(RESOURCE_B, scope),
      owner: 'controller-b',
      exclusiveBindingScope: 'thread',
    });
    assert.equal(reused.observedState, 'ready');
  } finally {
    env.db.close();
  }
});

test('provider identity and capability outages park resources without releasing capacity', async () => {
  const env = createEnvironment();
  try {
    const scope = {
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    };
    const ready = await env.controller.provision({
      intent: makeIntent(RESOURCE_A, scope),
      owner: 'controller-a',
      exclusiveBindingScope: 'thread',
    });
    assert.ok(ready.providerResourceId);
    const providerResourceId = ready.providerResourceId;

    env.provider.identityError = new Error('provider node is unreachable');
    const identityParked = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(identityParked.observedState, 'unknown');
    assert.equal(identityParked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_UNAVAILABLE');
    assert.equal(identityParked.providerResourceId, providerResourceId);
    assert.equal(identityParked.capacityReserved, true);
    assert.equal(identityParked.tombstone, false);

    const unconfirmedDestroy = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(unconfirmedDestroy.observedState, 'unknown');
    assert.equal(unconfirmedDestroy.capacityReserved, true);
    assert.equal(unconfirmedDestroy.tombstone, false);
    assert.equal(env.provider.destroyCalls.length, 0);
    await assert.rejects(
      env.controller.provision({
        intent: makeIntent(RESOURCE_B, scope),
        owner: 'controller-b',
        exclusiveBindingScope: 'thread',
      }),
      (error: unknown) => error instanceof SandboxResourceConflictError
        && error.code === 'SANDBOX_BINDING_CONCURRENCY_CONFLICT',
    );
    const skipped = await env.controller.garbageCollect({
      owner: 'gc',
      leaseTtlMs: 1000,
      apply: true,
    });
    assert.equal(skipped.collected.length, 0);
    assert.equal(
      skipped.skipped.find((entry) => entry.resourceId === RESOURCE_A)?.reason,
      'unknown_state',
    );
    assert.equal(env.provider.destroyCalls.length, 0);

    delete env.provider.identityError;
    env.provider.capabilitiesError = new Error('provider capabilities are unavailable');
    const capabilityParked = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(capabilityParked.observedState, 'unknown');
    assert.equal(capabilityParked.lastErrorCode, 'SANDBOX_PROVIDER_CAPABILITIES_UNAVAILABLE');
    assert.equal(capabilityParked.capacityReserved, true);
    assert.equal(capabilityParked.tombstone, false);

    delete env.provider.capabilitiesError;
    const recovered = await env.controller.reconcile({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(recovered.observedState, 'ready');
    assert.equal(recovered.providerResourceId, providerResourceId);
    assert.equal(recovered.capacityReserved, true);
    assert.equal(env.provider.createCalls.length, 1);

    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    const confirmedDelete = await env.controller.destroy({
      resourceId: RESOURCE_A,
      owner: 'controller-b',
    });
    assert.equal(confirmedDelete.tombstone, true);
    assert.equal(confirmedDelete.capacityReserved, false);
  } finally {
    env.db.close();
  }
});

test('confirmed deletion tombstones the durable key and prevents reuse', async () => {
  const env = createEnvironment();
  try {
    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    const intent = makeIntent();
    const ready = await env.controller.provision({ intent, owner: 'controller-a' });
    assert.ok(ready.providerResourceId);
    const deleted = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(deleted.desiredState, 'deleted');
    assert.equal(deleted.observedState, 'deleted');
    assert.equal(deleted.capacityReserved, false);
    assert.equal(deleted.tombstone, true);
    assert.ok(deleted.deletedAt);
    assert.ok(deleted.destroyConfirmedAt);
    assert.equal(deleted.binding.runId, intent.binding.runId);
    assert.equal(deleted.providerResourceId, ready.providerResourceId);

    await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(env.provider.destroyCalls.length, 1);
    await assert.rejects(
      env.controller.provision({ intent, owner: 'controller-c' }),
      (error: unknown) => error instanceof SandboxResourceTombstoneError
        && error.code === 'SANDBOX_RESOURCE_TOMBSTONED',
    );
    assert.equal(env.provider.createCalls.length, 1);
  } finally {
    env.db.close();
  }
});

test('confirmed deletion keeps capacity reserved while an operation is still active', async () => {
  const env = createEnvironment();
  try {
    const boundRunId = runId(57);
    const opId = operationId(62);
    insertRun(env.db, boundRunId, 'running');
    const intent = makeIntent(RESOURCE_A, {
      runId: boundRunId as SandboxBinding['runId'],
      threadId: THREAD_ID,
    });
    await env.controller.provision({ intent, owner: 'controller-a' });
    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    env.provider.onDestroy = async (providerResourceId) => {
      insertOperation(env.db, { id: opId, runId: boundRunId, state: 'unknown' });
      return {
        outcome: 'confirmed_deleted',
        acknowledged: true,
        confirmed: true,
        observedState: 'deleted',
        providerResourceId,
      };
    };

    const deferredDelete = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(deferredDelete.observedState, 'deleted');
    assert.equal(deferredDelete.destroyConfirmedAt !== undefined, true);
    assert.equal(deferredDelete.capacityReserved, true);
    assert.equal(deferredDelete.tombstone, false);
    assert.equal(deferredDelete.lastErrorCode, 'SANDBOX_DESTROY_DEFERRED_BY_OPERATIONS');
    assert.equal(env.provider.destroyCalls.length, 1);

    env.db.prepare('UPDATE tool_operations SET state = ? WHERE id = ?').run('completed', opId);
    const finalized = await env.controller.destroy({ resourceId: RESOURCE_A, owner: 'controller-b' });
    assert.equal(finalized.tombstone, true);
    assert.equal(finalized.capacityReserved, false);
    assert.equal(env.provider.destroyCalls.length, 1);
  } finally {
    env.db.close();
  }
});

test('garbage collection skips active bindings, unknown operations, unconfirmed deletes and tombstones', async () => {
  const env = createEnvironment();
  try {
    const activeRun = runId(51);
    const blockedRun = runId(52);
    const cleanRun = runId(53);
    const unknownRun = runId(54);
    const drainingRun = runId(55);
    const tombstoneRun = runId(56);
    insertRun(env.db, activeRun, 'running');
    insertRun(env.db, blockedRun, 'completed');
    insertRun(env.db, cleanRun, 'completed');
    insertRun(env.db, unknownRun, 'completed');
    insertRun(env.db, drainingRun, 'completed');
    insertRun(env.db, tombstoneRun, 'completed');
    env.provider.onCreate = async (input) => {
      if (input.resourceId === RESOURCE_D) throw new Error('lost create');
      return env.provider.defaultRecord(input, 'ready');
    };
    await env.controller.provision({
      intent: makeIntent(RESOURCE_A, { runId: activeRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    await env.controller.provision({
      intent: makeIntent(RESOURCE_B, { runId: blockedRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    await env.controller.provision({
      intent: makeIntent(RESOURCE_C, { runId: cleanRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    await env.controller.provision({
      intent: makeIntent(RESOURCE_D, { runId: unknownRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    await env.controller.provision({
      intent: makeIntent(RESOURCE_E, { runId: drainingRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    await env.controller.provision({
      intent: makeIntent(RESOURCE_F, { runId: tombstoneRun as SandboxBinding['runId'], threadId: THREAD_ID }),
      owner: 'seed',
    });
    insertOperation(env.db, { id: operationId(61), runId: blockedRun, state: 'unknown' });
    await env.controller.destroy({ resourceId: RESOURCE_E, owner: 'seed' });
    env.provider.capabilityState = { ...env.provider.capabilityState, confirmedDestroy: true };
    await env.controller.destroy({ resourceId: RESOURCE_F, owner: 'seed' });
    const destroyCallsBeforeGc = env.provider.destroyCalls.length;

    const report = await env.controller.garbageCollect({ owner: 'gc', leaseTtlMs: 1000 });
    assert.equal(report.scanned, 6);
    assert.deepEqual(report.candidates, [RESOURCE_C]);
    assert.equal(report.collected.length, 0);
    const reasons = new Map(report.skipped.map((skip) => [skip.resourceId, skip.reason]));
    assert.equal(reasons.get(RESOURCE_A), 'active_binding:run_running');
    assert.equal(reasons.get(RESOURCE_B), 'active_or_unknown_operations');
    assert.equal(reasons.get(RESOURCE_D), 'unknown_state');
    assert.equal(reasons.get(RESOURCE_E), 'destroy_unconfirmed');
    assert.equal(reasons.get(RESOURCE_F), 'tombstoned');
    assert.equal(env.provider.destroyCalls.length, destroyCallsBeforeGc);

    const applied = await env.controller.garbageCollect({
      owner: 'gc',
      leaseTtlMs: 1000,
      apply: true,
    });
    assert.equal(applied.collected.length, 1);
    assert.equal(applied.collected[0].id, RESOURCE_C);
    assert.equal(applied.collected[0].tombstone, true);
    assert.equal(applied.collected[0].capacityReserved, false);
    assert.equal(env.provider.destroyCalls.length, destroyCallsBeforeGc + 1);

    const active = await env.store.getResource(RESOURCE_A);
    const blocked = await env.store.getResource(RESOURCE_B);
    assert.equal(active?.tombstone, false);
    assert.equal(blocked?.tombstone, false);
    env.db.prepare('UPDATE tool_operations SET state = ? WHERE id = ?').run('completed', operationId(61));
    const afterResolution = await env.controller.garbageCollect({ owner: 'gc', leaseTtlMs: 1000 });
    assert.deepEqual(afterResolution.candidates, [RESOURCE_B]);
  } finally {
    env.db.close();
  }
});

test('OpenSandbox adapter confirms destroy only from termination or post-delete absence', async () => {
  const requests: Array<{ method: string; url: URL; body?: Record<string, unknown> }> = [];
  let deleteStatus = 204;
  let createdPollCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = String(init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ method, url, ...(body ? { body } : {}) });
    if (method === 'GET' && url.pathname === '/v1/sandboxes') {
      return new Response(JSON.stringify({
        items: [{
          id: 'sbx-listed',
          status: { state: 'Running' },
          metadata: {
            [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
            [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
            [OPENSANDBOX_PROVIDER_ID_METADATA_KEY]: PROVIDER_ID,
            [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: 'opensandbox-instance-a',
          },
        }],
        pagination: { hasNextPage: false },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'POST' && url.pathname === '/v1/sandboxes') {
      return new Response(JSON.stringify({
        sandbox: { id: 'sbx-created', status: { state: 'Pending' }, metadata: body?.metadata },
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/v1/sandboxes/sbx-terminated') {
      return new Response(JSON.stringify({
        id: 'sbx-terminated',
        status: { state: 'Terminated' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
          [OPENSANDBOX_PROVIDER_ID_METADATA_KEY]: PROVIDER_ID,
          [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: 'opensandbox-instance-a',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/v1/sandboxes/sbx-missing') {
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }
    if (method === 'GET' && url.pathname === '/v1/sandboxes/sbx-stuck') {
      return new Response(JSON.stringify({
        id: 'sbx-stuck',
        status: { state: 'Running' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
          [OPENSANDBOX_PROVIDER_ID_METADATA_KEY]: PROVIDER_ID,
          [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: 'opensandbox-instance-a',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/v1/sandboxes/sbx-created') {
      createdPollCount += 1;
      return new Response(JSON.stringify({
        id: 'sbx-created',
        status: { state: createdPollCount > 1 ? 'Terminated' : 'Stopping' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
          [OPENSANDBOX_PROVIDER_ID_METADATA_KEY]: PROVIDER_ID,
          [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: 'opensandbox-instance-a',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/v1/sandboxes/sbx-unmarked-terminated') {
      return new Response(JSON.stringify({
        id: 'sbx-unmarked-terminated',
        status: { state: 'Terminated' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'DELETE') {
      return new Response(null, { status: deleteStatus });
    }
    throw new Error(`Unexpected request ${method} ${url.pathname}`);
  }) as typeof fetch;
  const provider = new OpenSandboxProvider({
    providerId: PROVIDER_ID,
    serverUrl: 'http://opensandbox.test:8080',
    apiKey: 'test-key',
    instanceIdentity: 'opensandbox-instance-a',
    fetchImpl,
    destroyPollIntervalMs: 1,
    destroyPollTimeoutMs: 100,
  });
  const capabilities = await provider.capabilities();
  assert.deepEqual(capabilities, {
    lookupByResourceId: true,
    strongLookupConsistency: false,
    confirmedDestroy: true,
    detectsProviderReplacement: false,
  });
  const found = await provider.findByResourceId(RESOURCE_A);
  assert.equal(found?.providerResourceId, 'sbx-listed');
  assert.equal(found?.state, 'ready');
  assert.equal(found?.provisionProfileDigest, PROFILE_A);
  assert.equal(found?.identityMarkerPresent, true);
  assert.equal(
    requests[0].url.searchParams.get('metadata'),
    `${OPENSANDBOX_RESOURCE_ID_METADATA_KEY}=${RESOURCE_A}`,
  );

  const intent = makeIntent();
  const created = await provider.create(intent);
  assert.equal(created.providerResourceId, 'sbx-created');
  assert.equal(created.state, 'provisioning');
  const post = requests.find((request) => request.method === 'POST');
  const metadata = post?.body?.metadata as Record<string, string>;
  assert.equal(metadata[OPENSANDBOX_RESOURCE_ID_METADATA_KEY], RESOURCE_A);
  assert.equal(metadata[OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY], PROFILE_A);
  assert.equal(metadata[OPENSANDBOX_PROVIDER_ID_METADATA_KEY], PROVIDER_ID);
  assert.equal(
    metadata[OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY],
    'opensandbox-instance-a',
  );

  const terminated = await provider.observe('sbx-terminated');
  assert.equal(terminated?.state, 'deleted');
  assert.equal(await provider.observe('sbx-missing'), null);
  const accepted = await provider.destroy('sbx-created');
  assert.equal(accepted.outcome, 'confirmed_deleted');
  assert.equal(accepted.confirmed, true);
  assert.equal(accepted.observedState, 'deleted');
  assert.equal(createdPollCount, 2);
  const unmarkedDestroy = await provider.destroy('sbx-unmarked-terminated');
  assert.equal(unmarkedDestroy.outcome, 'accepted_unconfirmed');
  assert.equal(unmarkedDestroy.confirmed, false);
  assert.equal(unmarkedDestroy.observedState, 'unknown');
  assert.match(unmarkedDestroy.reason || '', /instance marker/);
  const unconfirmed = await provider.destroy('sbx-stuck');
  assert.equal(unconfirmed.outcome, 'accepted_unconfirmed');
  assert.equal(unconfirmed.acknowledged, true);
  assert.equal(unconfirmed.confirmed, false);
  assert.equal(unconfirmed.observedState, 'ready');
  const confirmedAbsent = await provider.confirmDestroyed('sbx-missing');
  assert.equal(confirmedAbsent.outcome, 'already_absent_unconfirmed');
  assert.equal(confirmedAbsent.confirmed, false);
  assert.equal(confirmedAbsent.observedState, 'unknown');
  deleteStatus = 404;
  const absent = await provider.destroy('sbx-created');
  assert.equal(absent.outcome, 'already_absent_unconfirmed');
  assert.equal(absent.confirmed, false);
  assert.equal(absent.observedState, 'unknown');
});

test('OpenSandbox observation preserves the recorded provider instance marker', async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/v1/sandboxes/sbx-old-instance') {
      return new Response(JSON.stringify({
        id: 'sbx-old-instance',
        status: { state: 'Running' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
          [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: 'opensandbox-instance-old',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  }) as typeof fetch;
  const provider = new OpenSandboxProvider({
    providerId: PROVIDER_ID,
    serverUrl: 'http://opensandbox.test:8080',
    instanceIdentity: 'opensandbox-instance-new',
    fetchImpl,
  });
  const observed = await provider.observe('sbx-old-instance');
  assert.equal(observed?.identity.instanceIdentity, 'opensandbox-instance-old');
  assert.equal(observed?.identityMarkerPresent, true);
});

test('OpenSandbox observation does not infer an active instance for an unmarked record', async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === '/v1/sandboxes/sbx-unmarked') {
      return new Response(JSON.stringify({
        id: 'sbx-unmarked',
        status: { state: 'Running' },
        metadata: {
          [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: RESOURCE_A,
          [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: PROFILE_A,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  }) as typeof fetch;
  const provider = new OpenSandboxProvider({
    providerId: PROVIDER_ID,
    serverUrl: 'http://opensandbox.test:8080',
    instanceIdentity: 'opensandbox-instance-active',
    fetchImpl,
  });
  const observed = await provider.observe('sbx-unmarked');
  assert.equal(observed?.identityMarkerPresent, false);
  assert.equal(observed?.identity.instanceIdentity, '');
  assert.equal(observed?.identity.providerId, PROVIDER_ID);
});
