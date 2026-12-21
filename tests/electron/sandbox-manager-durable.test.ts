import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentLaunchConfig, AgentSandboxLaunchConfig } from '../../packages/plugin-sdk/src/index.js';
import type {
  ObservedSandbox,
  SandboxBinding,
  SandboxDestroyObservation,
  SandboxIntent,
  SandboxProvider,
  SandboxProviderCapabilities,
  SandboxProviderIdentity,
  SandboxResourceId,
  SandboxResourceState,
} from '../../packages/contracts/src/index.js';
import type {
  DesktopProjectConfig,
  RuntimeConfigState,
} from '../../packages/contracts/src/index.js';
import { buildAcpChildEnvironment } from '../../apps/daemon/src/acp/local-core-acp-transport.js';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import { prepareAgentExecutionLaunch } from '../../apps/daemon/src/execution/agent-execution-backend.js';
import { LocalCoreError } from '../../apps/daemon/src/kernel/local-core-errors.js';
import {
  buildOpenSandboxCreateInput,
  normalizeSandboxLaunchConfig,
  resolveSandboxStateHostPath,
} from '../../apps/daemon/src/sandbox/sandbox-config.js';
import { createDurableSandboxLifecycle } from '../../apps/daemon/src/sandbox/durable-sandbox-lifecycle.js';
import { SandboxManager } from '../../apps/daemon/src/sandbox/sandbox-manager.js';
import { SandboxResourceController } from '../../apps/daemon/src/sandbox/sandbox-resource-controller.js';
import { SandboxResourceSchemaError } from '../../apps/daemon/src/sandbox/sandbox-resource-errors.js';
import { SqliteSandboxResourceStore } from '../../apps/daemon/src/sandbox/sandbox-resource-store.js';
import type {
  OpenSandboxClient,
  OpenSandboxCreateInput,
  OpenSandboxDeleteObservation,
  OpenSandboxRecord,
} from '../../apps/daemon/src/sandbox/opensandbox-client.js';

const BASE_NOW = Date.parse('2026-12-20T10:00:00.000Z');
const RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000';
const SECOND_RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000104:1734685260000';
const THIRD_RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000105:1734685320000';
const OTHER_RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000103:1734685200000';
const THREAD_ID = 'thread:durable-project::00000000-0000-4000-8000-000000000102';
const WORKSPACE_ID = 'durable-project';
const OTHER_WORKSPACE_ID = 'durable-project-other';
const PROVIDER_ID = 'opensandbox-default';
const PRINCIPAL_ID = 'principal:00000000-0000-4000-8000-000000000130';
const OTHER_PRINCIPAL_ID = 'principal:00000000-0000-4000-8000-000000000131';
const SECRET_VALUE = 'sk-test-durable-sandbox-secret';

function configState(root: string): RuntimeConfigState {
  const baseDir = join(root, 'runtime');
  return {
    storage: 'sqlite',
    databasePath: join(baseDir, 'local-core.db'),
    baseDir,
    config: { projects: [] },
  };
}

function project(): DesktopProjectConfig {
  return {
    name: WORKSPACE_ID,
    agent: {
      type: 'pi',
      options: {
        work_dir: '/workspace/source',
        sandbox: { enabled: true, state_scope: 'run' },
      },
      providers: [],
    },
    platforms: [],
  };
}

function launchConfig(): AgentLaunchConfig {
  return {
    workspaceId: WORKSPACE_ID,
    agentType: 'pi',
    workDir: '/workspace/source',
    command: process.execPath,
    args: ['/host/pi-acp/dist/index.js'],
    env: {
      PI_ACP_PI_COMMAND: '/host/pi/dist/cli.js',
      OPENAI_API_KEY: SECRET_VALUE,
    },
    model: 'gpt-5',
  };
}

function sandboxConfig(root: string): AgentSandboxLaunchConfig {
  const config = normalizeSandboxLaunchConfig({
    configState: configState(root),
    project: project(),
    launchConfig: launchConfig(),
  });
  assert.ok(config);
  return config;
}

function perThreadSandboxConfig(root: string): AgentSandboxLaunchConfig {
  const config = normalizeSandboxLaunchConfig({
    configState: configState(root),
    project: {
      ...project(),
      agent: {
        ...project().agent,
        options: {
          work_dir: '/workspace/source',
          sandbox: {
            enabled: true,
            state_scope: 'project',
            sandbox_lifecycle: 'per_thread',
          },
        },
      },
    },
    launchConfig: launchConfig(),
  });
  assert.ok(config);
  return config;
}

function perRunSandboxConfig(root: string): AgentSandboxLaunchConfig {
  const config = normalizeSandboxLaunchConfig({
    configState: configState(root),
    project: {
      ...project(),
      agent: {
        ...project().agent,
        options: {
          work_dir: '/workspace/source',
          sandbox: {
            enabled: true,
            state_scope: 'project',
            sandbox_lifecycle: 'per_run',
          },
        },
      },
    },
    launchConfig: launchConfig(),
  });
  assert.ok(config);
  return config;
}

function durableEnv(dbPath: string): NodeJS.ProcessEnv {
  return {
    LOCAL_AI_WORKSPACE_ID: WORKSPACE_ID,
    LOCAL_AI_THREAD_ID: THREAD_ID,
    AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
    AGENTDOCK_SANDBOX_DB_PATH: dbPath,
    OPEN_SANDBOX_API_KEY: 'test-opensandbox-key',
  };
}

function sandboxOwner(runId: string, attemptEpoch: number): string {
  return `agentdock-sandbox:${runId}:attempt-epoch-${attemptEpoch}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDatabase(root: string, filename = 'local-core.db') {
  mkdirSync(join(root, 'runtime'), { recursive: true });
  const dbPath = join(root, 'runtime', filename);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date(BASE_NOW) });
  return { db, dbPath };
}

function readResourceRow(db: DatabaseSync): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM sandbox_resources').get() as
    | Record<string, unknown>
    | undefined;
  assert.ok(row);
  return row;
}

function insertRunWithPrincipal(
  db: DatabaseSync,
  runId: string,
  principalId: string,
): void {
  const now = new Date(BASE_NOW).toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    WORKSPACE_ID,
    '00000000-0000-4000-8000-000000000102',
    'pi:durable-project:00000000-0000-4000-8000-000000000102',
    'Durable sandbox manager test',
    'pi',
    now,
    now,
  );
  db.prepare(`
    INSERT INTO runs (id, thread_id, status, started_at, updated_at, principal_id)
    VALUES (?, ?, 'running', ?, ?, ?)
  `).run(runId, THREAD_ID, now, now, principalId);
}

async function captureError(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  assert.fail('Expected operation to reject.');
}

function expectLocalCoreError(error: unknown): LocalCoreError {
  assert.ok(error instanceof LocalCoreError, `expected LocalCoreError, received ${String(error)}`);
  return error;
}

function endpointOnlyClient(endpoint = 'sandbox.test:39231'): OpenSandboxClient {
  return {
    async health() {
      return {};
    },
    async getEndpoint() {
      return { endpoint };
    },
  } as unknown as OpenSandboxClient;
}

class FakeSandboxProvider implements SandboxProvider {
  readonly identityState: SandboxProviderIdentity = {
    providerId: PROVIDER_ID,
    instanceIdentity: 'fake-durable-provider',
    displayName: 'Fake Durable OpenSandbox',
  };
  readonly records = new Map<string, ObservedSandbox>();
  readonly byResourceId = new Map<SandboxResourceId, ObservedSandbox>();
  readonly createCalls: SandboxIntent[] = [];
  readonly observeCalls: string[] = [];
  readonly destroyCalls: string[] = [];
  private readonly observeStates: SandboxResourceState[];
  private readonly confirmedDestroy: boolean;

  constructor(options: {
    confirmedDestroy?: boolean;
    observeStates?: SandboxResourceState[];
  } = {}) {
    this.confirmedDestroy = options.confirmedDestroy === true;
    this.observeStates = [...(options.observeStates || [])];
  }

  async identity(): Promise<SandboxProviderIdentity> {
    return { ...this.identityState };
  }

  async capabilities(): Promise<SandboxProviderCapabilities> {
    return {
      lookupByResourceId: true,
      strongLookupConsistency: false,
      confirmedDestroy: this.confirmedDestroy,
      detectsProviderReplacement: true,
    };
  }

  async findByResourceId(resourceId: SandboxResourceId): Promise<ObservedSandbox | null> {
    return this.byResourceId.get(resourceId) ?? null;
  }

  async create(intent: SandboxIntent): Promise<ObservedSandbox> {
    this.createCalls.push(intent);
    const providerResourceId = `sbx-${this.createCalls.length}`;
    const observed: ObservedSandbox = {
      providerResourceId,
      identity: { ...this.identityState },
      state: 'ready',
      provisionProfileDigest: intent.provisionProfileDigest,
      raw: { id: providerResourceId },
    };
    this.records.set(providerResourceId, observed);
    this.byResourceId.set(intent.resourceId, observed);
    return observed;
  }

  async observe(providerResourceId: string): Promise<ObservedSandbox | null> {
    this.observeCalls.push(providerResourceId);
    const stored = this.records.get(providerResourceId);
    if (!stored) {
      return null;
    }
    const nextState = this.observeStates.shift();
    return nextState ? { ...stored, state: nextState } : stored;
  }

  async destroy(providerResourceId: string): Promise<SandboxDestroyObservation> {
    this.destroyCalls.push(providerResourceId);
    if (this.confirmedDestroy) {
      this.records.delete(providerResourceId);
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
}

class FakeOpenSandboxClient {
  healthCalls = 0;
  listCalls = 0;
  readonly createCalls: OpenSandboxCreateInput[] = [];
  readonly deleteCalls: string[] = [];
  readonly records = new Map<string, OpenSandboxRecord>();

  constructor(private readonly mode: 'ready' | 'lost-and-found' | 'lost-not-found') {}

  async health() {
    this.healthCalls += 1;
    return {};
  }

  async createSandbox(input: OpenSandboxCreateInput): Promise<OpenSandboxRecord> {
    this.createCalls.push(input);
    if (this.mode === 'lost-not-found') {
      throw new Error('OpenSandbox create response was lost.');
    }
    const id = `opensandbox-${this.createCalls.length}`;
    const record: OpenSandboxRecord = {
      id,
      status: 'Running',
      metadata: { ...input.metadata },
    };
    this.records.set(id, record);
    if (this.mode === 'lost-and-found') {
      throw new Error('OpenSandbox create response was lost after acceptance.');
    }
    return record;
  }

  async getSandbox(id: string): Promise<OpenSandboxRecord> {
    const record = this.records.get(id);
    if (!record) {
      throw new LocalCoreError('sandbox_request_failed', 'Sandbox not found.', {
        details: { status: 404 },
      });
    }
    return record;
  }

  async listSandboxes(options: {
    metadata?: Record<string, string>;
  } = {}) {
    this.listCalls += 1;
    const filters = Object.entries(options.metadata || {});
    const items = [...this.records.values()].filter((record) => {
      const metadata = record.metadata && typeof record.metadata === 'object'
        ? record.metadata as Record<string, unknown>
        : {};
      return filters.every(([key, value]) => String(metadata[key] ?? '') === value);
    });
    return { items, pagination: { hasNextPage: false } };
  }

  async getEndpoint(id: string, port: number) {
    return { endpoint: `${id}.test:${port}` };
  }

  async deleteSandboxObservation(id: string): Promise<OpenSandboxDeleteObservation> {
    this.deleteCalls.push(id);
    return { status: this.records.has(id) ? 204 : 404 };
  }

  async deleteSandbox(id: string) {
    this.deleteCalls.push(id);
    this.records.delete(id);
  }
}

test('durable start persists a ready resource and confirmed cleanup removes run state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const provider = new FakeSandboxProvider({ confirmedDestroy: true });
    const controller = new SandboxResourceController({
      store: new SqliteSandboxResourceStore(db),
      provider,
    });
    const env = durableEnv(dbPath);
    delete env.AGENTDOCK_SANDBOX_DB_PATH;
    const logs: string[] = [];
    const manager = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: endpointOnlyClient(),
      log: (message) => logs.push(message),
      durable: {
        controller,
        owner: 'durable-confirmed-owner',
        leaseTtlMs: 5000,
      },
    });

    const run = await manager.start();
    assert.ok(run.resourceId);
    assert.match(
      run.resourceId,
      /^sandbox:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(run.sandboxId, 'sbx-1');
    assert.equal(run.endpoint, 'http://sandbox.test:39231');
    assert.equal(existsSync(run.stateHostPath), true);

    const row = readResourceRow(db);
    assert.equal(row.id, run.resourceId);
    assert.equal(row.provider_id, PROVIDER_ID);
    assert.equal(row.provider_resource_id, 'sbx-1');
    assert.equal(row.binding_run_id, RUN_ID);
    assert.equal(row.binding_thread_id, THREAD_ID);
    assert.equal(row.binding_workspace_id, WORKSPACE_ID);
    assert.equal(row.binding_principal_id, null);
    assert.equal(row.observed_state, 'ready');
    assert.equal(row.tombstone, 0);
    assert.match(String(row.provision_profile_digest), /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(row).includes(SECRET_VALUE), false);
    const metadata = (
      provider.createCalls[0]?.createRequest as { metadata?: Record<string, string> }
    )?.metadata || {};
    assert.equal(JSON.stringify(metadata).includes(SECRET_VALUE), false);
    const createRequest = provider.createCalls[0]?.createRequest as {
      env?: Record<string, string>;
    };
    assert.equal(createRequest.env?.OPENAI_API_KEY, undefined);
    assert.equal(JSON.stringify(createRequest).includes(SECRET_VALUE), false);
    assert.equal(logs.join('\n').includes(SECRET_VALUE), false);
    assert.match(logs.join('\n'), /resourceId=sandbox:|providerId=opensandbox-default/);

    await manager.cleanup(run);
    assert.deepEqual(provider.destroyCalls, ['sbx-1']);
    assert.equal(existsSync(run.stateHostPath), false);
    const deleted = readResourceRow(db);
    assert.equal(deleted.tombstone, 1);
    assert.equal(deleted.desired_state, 'deleted');
    assert.equal(deleted.observed_state, 'deleted');
    assert.ok(deleted.destroy_confirmed_at);
    await manager.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('lost create response adopts the provider sandbox through durable lookup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const client = new FakeOpenSandboxClient('lost-and-found');
    const logs: string[] = [];
    const manager = new SandboxManager({
      config: sandboxConfig(root),
      env: durableEnv(dbPath),
      client: client as unknown as OpenSandboxClient,
      log: (message) => logs.push(message),
    });

    const run = await manager.start();
    assert.equal(client.healthCalls, 1);
    assert.equal(client.createCalls.length, 1);
    assert.equal(client.listCalls, 1);
    assert.equal(run.sandboxId, 'opensandbox-1');
    assert.equal(run.endpoint, 'http://opensandbox-1.test:8080');

    const row = readResourceRow(db);
    assert.equal(row.id, run.resourceId);
    assert.equal(row.provider_id, PROVIDER_ID);
    assert.equal(row.provider_resource_id, 'opensandbox-1');
    assert.equal(row.binding_run_id, RUN_ID);
    assert.equal(row.binding_thread_id, THREAD_ID);
    assert.equal(row.binding_workspace_id, WORKSPACE_ID);
    assert.equal(row.observed_state, 'ready');
    assert.equal(row.tombstone, 0);
    assert.equal(JSON.stringify(row).includes(SECRET_VALUE), false);
    assert.equal(client.createCalls[0]?.env.OPENAI_API_KEY, undefined);
    assert.equal(JSON.stringify(client.createCalls[0]).includes(SECRET_VALUE), false);
    assert.equal(logs.join('\n').includes(SECRET_VALUE), false);
    await manager.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing lost-response lookup stays parked without repeating create across restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const client = new FakeOpenSandboxClient('lost-not-found');
    const env = durableEnv(dbPath);
    const first = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });

    const firstError = expectLocalCoreError(await captureError(() => first.start()));
    assert.equal(firstError.info.code, 'sandbox_start_failed');
    assert.equal(firstError.info.details?.lastErrorCode, 'SANDBOX_CREATE_OUTCOME_UNKNOWN');
    assert.equal(client.createCalls.length, 1);
    const firstRow = readResourceRow(db);
    assert.equal(firstError.info.details?.resourceId, firstRow.id);
    assert.equal(firstRow.observed_state, 'unknown');
    assert.equal(firstRow.last_error_code, 'SANDBOX_CREATE_OUTCOME_UNKNOWN');
    assert.equal(firstRow.tombstone, 0);
    assert.equal(String(firstRow.last_error_message).includes(SECRET_VALUE), false);
    await first.close();

    const second = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const secondError = expectLocalCoreError(await captureError(() => second.start()));
    assert.equal(secondError.info.code, 'sandbox_start_failed');
    assert.equal(secondError.info.details?.lastErrorCode, 'SANDBOX_CREATE_OUTCOME_UNKNOWN');
    assert.equal(secondError.info.details?.resourceId, firstRow.id);
    assert.equal(client.createCalls.length, 1);
    const secondRow = readResourceRow(db);
    assert.equal(secondRow.observed_state, 'unknown');
    assert.equal(secondRow.tombstone, 0);
    await second.cleanup();
    assert.equal(client.createCalls.length, 1);
    assert.equal(
      existsSync(resolveSandboxStateHostPath(sandboxConfig(root), THREAD_ID, RUN_ID)),
      true,
    );
    const cleanedRow = readResourceRow(db);
    assert.equal(cleanedRow.tombstone, 0);
    assert.ok(cleanedRow.destroy_requested_at);
    await second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('restarting the same run reuses an existing ready sandbox', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const client = new FakeOpenSandboxClient('ready');
    const env = durableEnv(dbPath);
    const first = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const firstRun = await first.start();
    assert.equal(client.createCalls.length, 1);
    await first.close();

    const second = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const secondRun = await second.start();
    assert.equal(client.createCalls.length, 1);
    assert.equal(client.healthCalls, 2);
    assert.equal(secondRun.resourceId, firstRun.resourceId);
    assert.equal(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(secondRun.endpoint, firstRun.endpoint);
    assert.equal(readResourceRow(db).observed_state, 'ready');
    await second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('per_thread durable lifecycle reuses one ready sandbox across sequential distinct runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    insertRunWithPrincipal(db, SECOND_RUN_ID, PRINCIPAL_ID);
    const client = new FakeOpenSandboxClient('ready');
    const config = perThreadSandboxConfig(root);
    const first = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: RUN_ID },
      client: client as unknown as OpenSandboxClient,
    });
    const firstRun = await first.start();
    assert.equal(client.createCalls.length, 1);
    assert.equal(client.createCalls[0]?.env.AGENTDOCK_SANDBOX_RUN_ID, undefined);
    assert.equal(client.createCalls[0]?.metadata.runId, undefined);
    const active = readResourceRow(db);
    assert.equal(active.binding_run_id, null);
    assert.equal(active.binding_thread_id, THREAD_ID);
    assert.equal(active.binding_workspace_id, WORKSPACE_ID);
    assert.equal(active.binding_principal_id, PRINCIPAL_ID);
    assert.match(String(active.claim_owner), /^agentdock-sandbox:/);
    assert.ok(active.lease_expires_at);
    const firstEpoch = Number(active.lifecycle_epoch);

    await first.cleanup(firstRun);
    await first.close();
    const released = readResourceRow(db);
    assert.equal(released.claim_owner, null);
    assert.equal(Number(released.tombstone), 0);
    assert.equal(released.observed_state, 'ready');
    assert.equal(client.deleteCalls.length, 0);
    assert.equal(existsSync(firstRun.stateHostPath), true);

    const second = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: SECOND_RUN_ID },
      client: client as unknown as OpenSandboxClient,
    });
    const secondRun = await second.start();
    assert.equal(secondRun.resourceId, firstRun.resourceId);
    assert.equal(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(secondRun.endpoint, firstRun.endpoint);
    assert.equal(client.createCalls.length, 1);
    assert.equal(client.healthCalls, 2);
    const secondActive = readResourceRow(db);
    assert.ok(secondActive.claim_owner);
    assert.ok(Number(secondActive.lifecycle_epoch) >= firstEpoch + 1);

    await second.cleanup(secondRun);
    await second.close();
    const afterSecond = readResourceRow(db);
    assert.equal(afterSecond.claim_owner, null);
    assert.equal(Number(afterSecond.tombstone), 0);
    assert.equal(afterSecond.observed_state, 'ready');
    assert.equal(client.deleteCalls.length, 0);
    assert.equal(existsSync(secondRun.stateHostPath), true);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent distinct per_thread runs serialize ownership before reusing the sandbox', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    insertRunWithPrincipal(db, SECOND_RUN_ID, PRINCIPAL_ID);
    const provider = new FakeSandboxProvider({ confirmedDestroy: true });
    const firstOwner = sandboxOwner(RUN_ID, 1);
    const secondOwner = sandboxOwner(SECOND_RUN_ID, 1);
    const config = perThreadSandboxConfig(root);
    const client = endpointOnlyClient('shared-sandbox.test:39231');
    const first = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: RUN_ID },
      client,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      durable: {
        controller: new SandboxResourceController({
          store: new SqliteSandboxResourceStore(db),
          provider,
        }),
        owner: firstOwner,
        leaseTtlMs: 5000,
      },
    });
    const firstRun = await first.start();
    assert.equal(provider.createCalls.length, 1);
    const firstEpoch = Number(readResourceRow(db).lifecycle_epoch);
    assert.equal(readResourceRow(db).claim_owner, firstOwner);

    const second = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: SECOND_RUN_ID },
      client,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      durable: {
        controller: new SandboxResourceController({
          store: new SqliteSandboxResourceStore(db),
          provider,
          claimPollIntervalMs: 10,
        }),
        owner: secondOwner,
        leaseTtlMs: 5000,
      },
    });
    let secondSettled = false;
    const secondOutcome = second.start().then(
      (run) => {
        secondSettled = true;
        return { run, error: undefined };
      },
      (error: unknown) => {
        secondSettled = true;
        return { run: undefined, error };
      },
    );
    await delay(60);
    assert.equal(secondSettled, false);
    assert.equal(provider.createCalls.length, 1);
    assert.equal(readResourceRow(db).claim_owner, firstOwner);

    await first.cleanup(firstRun);
    const outcome = await secondOutcome;
    assert.equal(outcome.error, undefined);
    assert.ok(outcome.run);
    const secondRun = outcome.run;
    assert.equal(secondRun.resourceId, firstRun.resourceId);
    assert.equal(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(provider.createCalls.length, 1);
    assert.equal(provider.destroyCalls.length, 0);
    const secondActive = readResourceRow(db);
    assert.equal(secondActive.claim_owner, secondOwner);
    assert.equal(Number(secondActive.lifecycle_epoch), firstEpoch + 1);

    await second.cleanup(secondRun);
    const released = readResourceRow(db);
    assert.equal(released.claim_owner, null);
    assert.equal(Number(released.tombstone), 0);
    assert.equal(released.observed_state, 'ready');
    assert.equal(provider.destroyCalls.length, 0);
    await first.close();
    await second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('per_thread reuse denies cross-principal and cross-workspace bindings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    insertRunWithPrincipal(db, SECOND_RUN_ID, OTHER_PRINCIPAL_ID);
    insertRunWithPrincipal(db, THIRD_RUN_ID, PRINCIPAL_ID);
    const client = new FakeOpenSandboxClient('ready');
    const config = perThreadSandboxConfig(root);
    const first = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: RUN_ID },
      client: client as unknown as OpenSandboxClient,
    });
    const firstRun = await first.start();
    await first.cleanup(firstRun);
    await first.close();
    assert.equal(client.createCalls.length, 1);

    const otherPrincipal = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: SECOND_RUN_ID },
      client: client as unknown as OpenSandboxClient,
    });
    const principalError = expectLocalCoreError(
      await captureError(() => otherPrincipal.start()),
    );
    assert.equal(principalError.info.code, 'sandbox_start_failed');
    assert.equal(principalError.info.details?.lastErrorCode, 'SANDBOX_INTENT_CONFLICT');
    assert.equal(client.createCalls.length, 1);
    await otherPrincipal.close();

    const otherWorkspace = new SandboxManager({
      config,
      env: {
        ...durableEnv(dbPath),
        LOCAL_AI_WORKSPACE_ID: OTHER_WORKSPACE_ID,
        AGENTDOCK_SANDBOX_RUN_ID: THIRD_RUN_ID,
      },
      client: client as unknown as OpenSandboxClient,
    });
    const workspaceError = expectLocalCoreError(
      await captureError(() => otherWorkspace.start()),
    );
    assert.equal(workspaceError.info.code, 'sandbox_start_failed');
    assert.equal(
      workspaceError.info.details?.lastErrorCode,
      'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    assert.equal(client.createCalls.length, 1);
    await otherWorkspace.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('per-run durable resources stay isolated across distinct runs and cleanup tombstones them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    insertRunWithPrincipal(db, SECOND_RUN_ID, PRINCIPAL_ID);
    const provider = new FakeSandboxProvider({ confirmedDestroy: true });
    const controller = new SandboxResourceController({
      store: new SqliteSandboxResourceStore(db),
      provider,
    });
    const client = endpointOnlyClient();
    const config = perRunSandboxConfig(root);
    const first = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: RUN_ID },
      client,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      durable: {
        controller,
        owner: sandboxOwner(RUN_ID, 1),
        leaseTtlMs: 5000,
      },
    });
    const firstRun = await first.start();
    await first.cleanup(firstRun);
    await first.close();
    assert.equal(provider.createCalls.length, 1);
    assert.equal(provider.destroyCalls.length, 1);
    assert.equal(Number(readResourceRow(db).tombstone), 1);

    const second = new SandboxManager({
      config,
      env: { ...durableEnv(dbPath), AGENTDOCK_SANDBOX_RUN_ID: SECOND_RUN_ID },
      client,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
      durable: {
        controller,
        owner: sandboxOwner(SECOND_RUN_ID, 1),
        leaseTtlMs: 5000,
      },
    });
    const secondRun = await second.start();
    assert.notEqual(secondRun.resourceId, firstRun.resourceId);
    assert.notEqual(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(provider.createCalls.length, 2);
    await second.cleanup(secondRun);
    await second.close();
    assert.equal(provider.destroyCalls.length, 2);
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM sandbox_resources WHERE tombstone = 1')
        .get() as { count: number }).count),
      2,
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable lifecycle binds an explicit principal and preserves it across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const client = new FakeOpenSandboxClient('ready');
    const env = durableEnv(dbPath);
    const first = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    });
    const firstRun = await first.start();
    const row = readResourceRow(db);
    assert.equal(row.id, firstRun.resourceId);
    assert.equal(row.binding_principal_id, PRINCIPAL_ID);
    assert.equal(row.binding_thread_id, THREAD_ID);
    assert.equal(row.binding_workspace_id, WORKSPACE_ID);
    await first.close();

    const second = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
      principalId: PRINCIPAL_ID as SandboxBinding['principalId'],
    });
    const secondRun = await second.start();
    assert.equal(secondRun.resourceId, firstRun.resourceId);
    assert.equal(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(client.createCalls.length, 1);
    assert.equal(readResourceRow(db).binding_principal_id, PRINCIPAL_ID);
    await second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable lifecycle resolves the persisted run principal and denies cross-principal thread reuse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    insertRunWithPrincipal(db, OTHER_RUN_ID, OTHER_PRINCIPAL_ID);
    const client = new FakeOpenSandboxClient('ready');
    const env = durableEnv(dbPath);
    const first = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const firstRun = await first.start();
    assert.equal(readResourceRow(db).binding_principal_id, PRINCIPAL_ID);
    await first.close();

    const restarted = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const restartedRun = await restarted.start();
    assert.equal(restartedRun.resourceId, firstRun.resourceId);
    assert.equal(restartedRun.sandboxId, firstRun.sandboxId);
    assert.equal(client.createCalls.length, 1);
    await restarted.close();

    const foreign = new SandboxManager({
      config: sandboxConfig(root),
      env: { ...env, AGENTDOCK_SANDBOX_RUN_ID: OTHER_RUN_ID },
      client: client as unknown as OpenSandboxClient,
    });
    const error = expectLocalCoreError(await captureError(() => foreign.start()));
    assert.equal(error.info.code, 'sandbox_start_failed');
    assert.equal(
      error.info.details?.lastErrorCode,
      'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
    );
    assert.equal(client.createCalls.length, 1);
    await foreign.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable lifecycle backfills a missing legacy binding principal on restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const client = new FakeOpenSandboxClient('ready');
    const env = durableEnv(dbPath);
    const first = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const firstRun = await first.start();
    assert.equal(readResourceRow(db).binding_principal_id, null);
    await first.close();

    insertRunWithPrincipal(db, RUN_ID, PRINCIPAL_ID);
    const second = new SandboxManager({
      config: sandboxConfig(root),
      env,
      client: client as unknown as OpenSandboxClient,
    });
    const secondRun = await second.start();
    assert.equal(secondRun.resourceId, firstRun.resourceId);
    assert.equal(secondRun.sandboxId, firstRun.sandboxId);
    assert.equal(readResourceRow(db).binding_principal_id, PRINCIPAL_ID);
    assert.equal(client.createCalls.length, 1);
    await second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('unconfirmed durable destroy preserves run state and non-tombstoned resource', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const provider = new FakeSandboxProvider({ confirmedDestroy: false });
    const controller = new SandboxResourceController({
      store: new SqliteSandboxResourceStore(db),
      provider,
    });
    const logs: string[] = [];
    const manager = new SandboxManager({
      config: sandboxConfig(root),
      env: durableEnv(dbPath),
      client: endpointOnlyClient(),
      log: (message) => logs.push(message),
      durable: { controller, owner: 'durable-unconfirmed-owner' },
    });

    const run = await manager.start();
    assert.equal(existsSync(run.stateHostPath), true);
    await manager.cleanup(run);

    assert.deepEqual(provider.destroyCalls, ['sbx-1']);
    assert.equal(existsSync(run.stateHostPath), true);
    const row = readResourceRow(db);
    assert.equal(row.tombstone, 0);
    assert.equal(row.destroy_confirmed_at, null);
    assert.equal(row.desired_state, 'deleted');
    assert.equal(row.observed_state, 'draining');
    assert.equal(row.last_error_code, 'SANDBOX_DESTROY_UNCONFIRMED');
    assert.match(logs.join('\n'), /cleanup preserved run state/);
    assert.equal(logs.join('\n').includes(SECRET_VALUE), false);
    await manager.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable start polls reconcile until provisioning becomes ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const provider = new FakeSandboxProvider({
      confirmedDestroy: true,
      observeStates: ['provisioning', 'ready'],
    });
    const controller = new SandboxResourceController({
      store: new SqliteSandboxResourceStore(db),
      provider,
    });
    const manager = new SandboxManager({
      config: sandboxConfig(root),
      env: durableEnv(dbPath),
      client: endpointOnlyClient(),
      durable: {
        controller,
        owner: 'durable-polling-owner',
        reconcilePollIntervalMs: 5,
      },
    });

    const run = await manager.start();
    assert.equal(provider.observeCalls.length, 2);
    assert.equal(run.sandboxId, 'sbx-1');
    assert.equal(readResourceRow(db).observed_state, 'ready');
    await manager.cleanup(run);
    await manager.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable lifecycle fails closed when sandbox schema or migration ledger is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-schema-'));
  try {
    mkdirSync(join(root, 'runtime'), { recursive: true });
    const unmigratedPath = join(root, 'runtime', 'unmigrated.db');
    const unmigrated = new DatabaseSync(unmigratedPath);
    ensureLocalCoreAcpSchema(unmigrated);
    unmigrated.close();
    const evidencePath = resolveSandboxStateHostPath(sandboxConfig(root), THREAD_ID, RUN_ID);
    mkdirSync(evidencePath, { recursive: true });
    const evidenceFile = join(evidencePath, 'evidence.txt');
    writeFileSync(evidenceFile, 'keep');
    const missingTableClient = new FakeOpenSandboxClient('ready');
    const missingTable = new SandboxManager({
      config: sandboxConfig(root),
      env: durableEnv(unmigratedPath),
      client: missingTableClient as unknown as OpenSandboxClient,
    });
    const tableError = await captureError(() => missingTable.start());
    assert.ok(tableError instanceof SandboxResourceSchemaError);
    assert.match(tableError.message, /sandbox_resources/);
    assert.equal(missingTableClient.createCalls.length, 0);
    await missingTable.cleanup();
    assert.equal(existsSync(evidenceFile), true);
    await missingTable.close();

    const staleLedgerPath = join(root, 'runtime', 'stale-ledger.db');
    const staleLedger = new DatabaseSync(staleLedgerPath);
    ensureLocalCoreAcpSchema(staleLedger);
    runLocalCoreMigrations(staleLedger, { now: () => new Date(BASE_NOW) });
    staleLedger.exec('DELETE FROM schema_migrations WHERE version >= 3');
    staleLedger.close();
    const staleClient = new FakeOpenSandboxClient('ready');
    const staleManager = new SandboxManager({
      config: sandboxConfig(root),
      env: durableEnv(staleLedgerPath),
      client: staleClient as unknown as OpenSandboxClient,
    });
    const ledgerError = await captureError(() => staleManager.start());
    assert.ok(ledgerError instanceof SandboxResourceSchemaError);
    assert.match(ledgerError.message, /schema_migrations/);
    assert.equal(staleClient.createCalls.length, 0);
    await staleManager.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ACP child env exposes the durable database path only to the sandbox proxy', () => {
  const baseConfig: AgentLaunchConfig = {
    workspaceId: WORKSPACE_ID,
    agentType: 'pi',
    command: process.execPath,
    args: [],
    workDir: '/workspace/source',
    model: '',
    env: {
      AGENTDOCK_SANDBOX_DB_PATH: '/core/runtime/local-core.db',
      KEEP_CONFIG_FLAG: '1',
    },
  };
  const runtimeEnv = {
    AGENTDOCK_SANDBOX_DB_PATH: '/runtime/untrusted-local-core.db',
    OPENAI_API_KEY: 'inherited-runtime-provider-key',
    KEEP_RUNTIME_FLAG: '1',
  };
  const inheritedEnv = {
    PATH: '/usr/bin',
    AGENTDOCK_SANDBOX_DB_PATH: '/inherited/local-core.db',
    OPENAI_API_KEY: 'inherited-provider-key',
  };
  const spawnInput = (mode: 'local' | 'sandbox' | 'mesh') => ({
    threadId: THREAD_ID,
    bridgeSessionKey: 'acp:durable-sandbox-env',
    config: {
      ...baseConfig,
      execution: { mode, transport: `${mode}-test` },
    },
    runtimeEnv,
  });

  const sandboxEnv = buildAcpChildEnvironment(spawnInput('sandbox'), inheritedEnv);
  assert.equal(sandboxEnv.AGENTDOCK_SANDBOX_DB_PATH, '/core/runtime/local-core.db');
  assert.equal(sandboxEnv.KEEP_CONFIG_FLAG, '1');
  assert.equal(sandboxEnv.KEEP_RUNTIME_FLAG, '1');
  assert.equal(sandboxEnv.OPENAI_API_KEY, undefined);

  for (const mode of ['local', 'mesh'] as const) {
    const env = buildAcpChildEnvironment(spawnInput(mode), inheritedEnv);
    assert.equal(env.AGENTDOCK_SANDBOX_DB_PATH, undefined);
    assert.equal(env.KEEP_CONFIG_FLAG, '1');
  }

  const sandboxWithoutConfigPath = buildAcpChildEnvironment({
    ...spawnInput('sandbox'),
    config: {
      ...baseConfig,
      env: {},
      execution: { mode: 'sandbox', transport: 'sandbox-test' },
    },
  }, inheritedEnv);
  assert.equal(sandboxWithoutConfigPath.AGENTDOCK_SANDBOX_DB_PATH, undefined);
});

test('sandbox execution backend exports the core database path only to the proxy env', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  try {
    const state = configState(root);
    const launch = prepareAgentExecutionLaunch({
      configState: state,
      project: project(),
      launchConfig: launchConfig(),
    });
    assert.ok(launch.sandbox);
    assert.equal(launch.execution?.mode, 'sandbox');
    assert.equal(launch.env.AGENTDOCK_SANDBOX_DB_PATH, state.databasePath);
    assert.equal(launch.sandbox.runtimeEnv.AGENTDOCK_SANDBOX_DB_PATH, undefined);
    assert.equal(
      buildOpenSandboxCreateInput(launch.sandbox, {}).env.AGENTDOCK_SANDBOX_DB_PATH,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable lifecycle stays disabled without a database path', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-'));
  try {
    const lifecycle = createDurableSandboxLifecycle({
      config: sandboxConfig(root),
      env: {
        LOCAL_AI_WORKSPACE_ID: WORKSPACE_ID,
        LOCAL_AI_THREAD_ID: THREAD_ID,
        AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
      },
      client: endpointOnlyClient(),
    });
    assert.equal(lifecycle, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable profile digest is stable across provider credential rotation', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-durable-sandbox-digest-'));
  const { db, dbPath } = createDatabase(root);
  try {
    const provider = new FakeSandboxProvider({ confirmedDestroy: true });
    const controller = new SandboxResourceController({
      store: new SqliteSandboxResourceStore(db),
      provider,
    });
    const base = sandboxConfig(root);
    const withRotatedSecret: AgentSandboxLaunchConfig = {
      ...base,
      runtimeEnv: {
        ...base.runtimeEnv,
        OPENAI_API_KEY: 'rotated-provider-secret',
      },
    };
    const first = createDurableSandboxLifecycle({
      config: base,
      env: durableEnv(dbPath),
      client: endpointOnlyClient(),
      controller,
      resourceId: 'sandbox:00000000-0000-4000-8000-000000000301' as SandboxResourceId,
      owner: 'digest-owner',
    });
    const second = createDurableSandboxLifecycle({
      config: withRotatedSecret,
      env: durableEnv(dbPath),
      client: endpointOnlyClient(),
      controller,
      resourceId: 'sandbox:00000000-0000-4000-8000-000000000302' as SandboxResourceId,
      owner: 'digest-owner',
    });
    assert.ok(first);
    assert.ok(second);
    assert.equal(first.intent.provisionProfileDigest, second.intent.provisionProfileDigest);
    assert.equal((first.intent.createRequest as OpenSandboxCreateInput).env.OPENAI_API_KEY, undefined);
    assert.equal((second.intent.createRequest as OpenSandboxCreateInput).env.OPENAI_API_KEY, undefined);
    assert.equal(JSON.stringify(first.intent).includes(SECRET_VALUE), false);
    assert.equal(JSON.stringify(second.intent).includes('rotated-provider-secret'), false);
    first.close();
    second.close();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
