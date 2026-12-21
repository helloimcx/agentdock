import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DesktopConnectConfig, DesktopProjectConfig } from '@cc/superai-contracts';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { OpenSandboxClient } from '../../apps/daemon/src/sandbox/opensandbox-client.js';
import {
  OpenSandboxProvider,
  resolveOpenSandboxInstanceIdentity,
} from '../../apps/daemon/src/sandbox/opensandbox-provider.js';
import { SandboxResourceController } from '../../apps/daemon/src/sandbox/sandbox-resource-controller.js';
import { SqliteSandboxResourceStore } from '../../apps/daemon/src/sandbox/sandbox-resource-store.js';
import { sanitizePathSegment } from '../../apps/daemon/src/sandbox/sandbox-config.js';
import { toLocalCoreProjectConfig } from '../../apps/daemon/src/router/workspace-route-config.js';
import { ExternalService } from '../../apps/daemon/src/runtime/external-service.js';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';

type SandboxServerOptions = {
  createMode?: 'ok' | 'drop_response';
  listMode?: 'normal' | 'empty';
  deleteMode?: 'accepted' | 'drop_response' | 'error';
};

type SandboxServer = {
  url: string;
  endpointUrl: string;
  records: Map<string, { id: string; status: { state: string }; metadata: Record<string, string> }>;
  createInputs: Array<Record<string, unknown>>;
  createCount: number;
  listCount: number;
  deleteCount: number;
  close(): Promise<void>;
};

type AcpBridge = {
  url: string;
  promptCount: number;
  releasePrompt(): void;
  waitForPrompt(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error('Timed out waiting for gate condition.');
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

function parseMetadataQuery(url: URL): Record<string, string> {
  const raw = url.searchParams.get('metadata') || '';
  const [key, ...rest] = raw.split('=');
  if (!key) return {};
  return { [key]: rest.join('=') };
}

function metadataMatches(record: Record<string, string>, filter: Record<string, string>) {
  return Object.entries(filter).every(([key, value]) => record[key] === value);
}

async function handleSandboxRequest(
  state: SandboxServer,
  options: SandboxServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const url = new URL(request.url || '/', state.url);
  const method = request.method || 'GET';
  if (method === 'GET' && url.pathname === '/health') {
    return writeJson(response, 200, { status: 'ok' });
  }
  if (method === 'POST' && url.pathname === '/v1/sandboxes') {
    return handleSandboxCreate(state, options, request, response);
  }
  if (method === 'GET' && url.pathname === '/v1/sandboxes') {
    return handleSandboxList(state, options, url, response);
  }
  const endpointMatch = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/endpoints\/(\d+)$/);
  if (method === 'GET' && endpointMatch) {
    return writeJson(response, 200, { endpoint: state.endpointUrl });
  }
  const idMatch = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)$/);
  if (idMatch && method === 'GET') return handleSandboxGet(state, idMatch[1], response);
  if (idMatch && method === 'DELETE') return handleSandboxDelete(state, options, idMatch[1], response);
  return writeJson(response, 404, { message: 'not found' });
}

async function handleSandboxCreate(
  state: SandboxServer,
  options: SandboxServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const body = JSON.parse(await readBody(request)) as { metadata?: Record<string, string> };
  state.createInputs.push(body);
  state.createCount += 1;
  const id = `sandbox-provider-${state.createCount}`;
  state.records.set(id, {
    id,
    status: { state: 'Running' },
    metadata: body.metadata || {},
  });
  if (options.createMode === 'drop_response') {
    response.destroy();
    return;
  }
  return writeJson(response, 200, state.records.get(id));
}

function handleSandboxList(
  state: SandboxServer,
  options: SandboxServerOptions,
  url: URL,
  response: ServerResponse,
) {
  state.listCount += 1;
  if (options.listMode === 'empty') {
    return writeJson(response, 200, { items: [], pagination: { hasNextPage: false } });
  }
  const filter = parseMetadataQuery(url);
  const items = [...state.records.values()].filter((record) => metadataMatches(record.metadata, filter));
  return writeJson(response, 200, { items, pagination: { hasNextPage: false } });
}

function handleSandboxGet(state: SandboxServer, id: string, response: ServerResponse) {
  const record = state.records.get(id);
  if (!record) return writeJson(response, 404, { message: 'not found' });
  return writeJson(response, 200, record);
}

function handleSandboxDelete(
  state: SandboxServer,
  options: SandboxServerOptions,
  id: string,
  response: ServerResponse,
) {
  state.deleteCount += 1;
  if (options.deleteMode === 'error') return writeJson(response, 500, { message: 'delete failed' });
  if (options.deleteMode === 'drop_response') {
    response.destroy();
    return;
  }
  const record = state.records.get(id);
  if (record) record.status = { state: 'Terminated' };
  response.writeHead(204);
  response.end();
}

async function startSandboxServer(options: SandboxServerOptions): Promise<SandboxServer> {
  const state: SandboxServer = {
    url: '',
    endpointUrl: '',
    records: new Map(),
    createInputs: [],
    createCount: 0,
    listCount: 0,
    deleteCount: 0,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const server = createServer((request, response) => {
    void handleSandboxRequest(state, options, request, response).catch(() => {
      if (!response.headersSent) writeJson(response, 500, { message: 'controlled provider error' });
      else response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  state.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return state;
}

async function startAcpBridge(holdPrompt: boolean): Promise<AcpBridge> {
  const outputs = new Set<ServerResponse>();
  const pending: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const bridge: AcpBridge = {
    url: '',
    promptCount: 0,
    releasePrompt() { release(); },
    async waitForPrompt(timeoutMs = 15000) {
      await waitFor(() => bridge.promptCount > 0, timeoutMs);
    },
    async close() {
      for (const output of outputs) output.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const send = (payload: unknown) => {
    const line = `${JSON.stringify(payload)}\n`;
    if (outputs.size === 0) {
      pending.push(line);
      return;
    }
    for (const output of outputs) output.write(line);
  };
  const dispatch = async (payload: any) => {
    if (payload.method === 'initialize') {
      send({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } });
      return;
    }
    if (payload.method === 'session/new') {
      send({ jsonrpc: '2.0', id: payload.id, result: { sessionId: 'gate-c-session' } });
      return;
    }
    if (payload.method !== 'session/prompt') return;
    bridge.promptCount += 1;
    if (holdPrompt) await gate;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: payload.params?.sessionId || 'gate-c-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Gate C sandbox reply' },
        },
      },
    });
    send({ jsonrpc: '2.0', id: payload.id, result: { stopReason: 'end_turn' } });
  };
  const server = createServer((request, response) => {
    void handleBridgeRequest(request, response, outputs, pending, dispatch).catch(() => {
      if (!response.headersSent) writeJson(response, 500, { message: 'bridge error' });
      else response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  bridge.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return bridge;
}

async function handleBridgeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  outputs: Set<ServerResponse>,
  pending: string[],
  dispatch: (payload: any) => Promise<void>,
) {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  if (process.env.AGENTDOCK_GATE_C_DEBUG) console.error(`[gate-c-bridge] ${request.method} ${url.pathname}`);
  if (request.method === 'GET' && url.pathname === '/healthz') {
    return writeJson(response, 200, { runtimeRunning: true });
  }
  if (request.method === 'GET' && url.pathname === '/v1/acp/output') {
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
    response.flushHeaders();
    outputs.add(response);
    while (pending.length > 0) response.write(pending.shift());
    response.on('close', () => outputs.delete(response));
    return undefined;
  }
  if (request.method === 'POST' && url.pathname === '/v1/acp/close') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
    return undefined;
  }
  if (request.method === 'POST' && url.pathname === '/v1/acp/input') {
    const lines = (await readBody(request)).split(/\r?\n/).filter((line) => line.trim());
    for (const line of lines) void dispatch(JSON.parse(line));
    return writeJson(response, 200, { ok: true });
  }
  return writeJson(response, 404, { message: 'not found' });
}

type GateHarness = {
  dir: string;
  workspaceDir: string;
  store: LocalCoreAcpStore;
  backend: LocalCoreAcpBackend;
  server: LocalAiCoreServer;
  base: string;
  dbPath: string;
  projectName: string;
  sandbox: SandboxServer;
  bridge: AcpBridge;
  createRun(): Promise<string>;
  snapshot(runId: string): Promise<any>;
  close(): Promise<void>;
};

async function createGateHarness(options: {
  sandbox?: SandboxServerOptions;
  holdPrompt?: boolean;
}): Promise<GateHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'gate-c-sandbox-'));
  const workspaceDir = join(dir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  const store = new LocalCoreAcpStore(dir);
  store.upsertModelProvider({ id: 'provider-managed', name: 'Managed Provider', base_url: 'https://managed.ai/v1', api_key: 'provider-secret' });
  const sandbox = await startSandboxServer(options.sandbox || {});
  const bridge = await startAcpBridge(Boolean(options.holdPrompt));
  sandbox.endpointUrl = bridge.url;
  const projectName = 'gate-c-project';
  const project = buildProject(projectName, workspaceDir, sandbox.url);
  saveSandboxConfig(store, project, sandbox.url);
  const backend = createBackend(store);
  const router = createRouter(store, backend, project);
  const service = new ExternalService(store, router as never, {
    readRuntimeConfig: async () => store.readRuntimeConfig(),
    saveRuntimeConfig: async (config: DesktopConnectConfig) => store.saveRuntimeConfig(config),
    executionLedgerMode: 'managed',
  }, dir);
  const server = new LocalAiCoreServer({
    controller: createControllerStub(),
    store,
    workspaceRouter: router,
    externalService: service,
  } as never, { port: 0, auth: { mode: 'off' } });
  await server.start();
  const port = (server as any).server.address().port as number;
  const base = `http://127.0.0.1:${port}/api/local/v1`;
  const harness: GateHarness = {
    dir,
    workspaceDir,
    store,
    backend,
    server,
    base,
    dbPath: join(dir, 'runtime', 'local-core.db'),
    projectName,
    sandbox,
    bridge,
    async createRun() {
      const response = await fetch(`${base}/external/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          external_project_id: `gate-c-project-${Date.now()}`,
          external_thread_id: `gate-c-thread-${Date.now()}`,
          request_id: `request:${randomUUID()}`,
          prompt: 'Run inside controlled sandbox',
          agent_type: 'pi',
          provider_id: 'provider-managed',
        }),
      });
      const payload = await response.json();
      assert.equal(response.status, 200, JSON.stringify(payload));
      return payload.data.run_id as string;
    },
    async snapshot(runId: string) {
      const response = await fetch(`${base}/external/runs/${encodeURIComponent(runId)}/snapshot`);
      assert.equal(response.status, 200);
      return (await response.json()).data;
    },
    async close() {
      await server.stop();
      await backend.close();
      await bridge.close();
      await sandbox.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

function buildProject(name: string, workspaceDir: string, sandboxUrl: string): DesktopProjectConfig {
  return {
    name,
    agent: {
      type: 'pi',
      options: {
        work_dir: workspaceDir,
        command: process.execPath,
        args: [],
        sandbox: {
          enabled: true,
          server_url: sandboxUrl,
          state_scope: 'run',
          timeout_seconds: 20,
          idle_seconds: 300,
        },
      },
      providers: [],
    },
    platforms: [],
  } as DesktopProjectConfig;
}

function saveSandboxConfig(store: LocalCoreAcpStore, project: DesktopProjectConfig, sandboxUrl: string) {
  store.saveRuntimeConfig({
    projects: [project],
    sandbox_providers: [{
      id: 'opensandbox-default',
      type: 'opensandbox',
      name: 'Controlled OpenSandbox',
      server_url: sandboxUrl,
      api_key_env: 'OPEN_SANDBOX_API_KEY',
    }],
  } as DesktopConnectConfig);
}

function createBackend(store: LocalCoreAcpStore): LocalCoreAcpBackend {
  return new LocalCoreAcpBackend({
    store,
    runThreadMap: new Map(),
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: { createJob: async () => { throw new Error('unused'); }, listJobsForThread: async () => [], deleteJob: async () => {} },
    ...(process.env.AGENTDOCK_GATE_C_DEBUG
      ? { log: (message: string) => console.error(`[gate-c] ${message}`) }
      : {}),
  });
}

function createRouter(store: LocalCoreAcpStore, backend: LocalCoreAcpBackend, project: DesktopProjectConfig) {
  return {
    async createThread(workspaceId: string, title: string) {
      return store.createThread(workspaceId, title);
    },
    async getThread(threadId: string, options?: { limit?: number }) {
      return store.getThread(threadId, [], options);
    },
    async listAssistantRunMessagesSince(threadId: string, sinceIso: string, options?: { includeToolCall?: boolean }) {
      return store.listAssistantRunMessagesSince(threadId, sinceIso, options);
    },
    getThreadSessionKey(threadId: string) {
      return store.getThreadRow(threadId)?.bridge_session_key || '';
    },
    sendThreadMessage(threadId: string, content: string, options?: Record<string, unknown>) {
      const row = store.getThreadRow(threadId);
      if (!row) throw new Error(`Missing thread ${threadId}`);
      const state = store.readRuntimeConfig();
      const config = toLocalCoreProjectConfig(state, { ...project, workspace_id: row.workspace_id });
      return backend.sendThreadMessage(threadId, content, config, options as never);
    },
  };
}

function createControllerStub() {
  return Object.assign(new EventEmitter(), {
    getRuntimeStatus: async () => ({ status: 'running' as const }),
    startService: async () => ({ status: 'running' as const }),
    stopService: async () => ({ status: 'stopped' as const }),
    restartService: async () => ({ status: 'running' as const }),
    getLogs: () => [],
    getLogEntries: () => [],
    readRuntimeConfig: async () => ({}),
    readRuntimeConfigPublic: async () => ({}),
    saveRuntimeConfig: async () => undefined,
    saveSettings: async () => { throw new Error('unused'); },
    getPluginDiagnostics: async () => ({ plugins: [] }),
    runDiagnosticsDoctor: async () => ({ ok: true }),
    runDeploymentDiagnostics: async () => ({ ok: true }),
    emitBridge: () => {},
  });
}

function readSandboxRows(dbPath: string): any[] {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare('SELECT * FROM sandbox_resources ORDER BY created_at').all() as any[];
  } finally {
    db.close();
  }
}

function expireSandboxLease(dbPath: string, resourceId: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = db.prepare(`
      UPDATE sandbox_resources
      SET lease_expires_at = '2000-01-01T00:00:00.000Z'
      WHERE id = ?
    `).run(resourceId);
    assert.equal(Number(result.changes), 1);
  } finally {
    db.close();
  }
}

function readRunThreadId(dbPath: string, runId: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT thread_id FROM runs WHERE id = ?').get(runId) as { thread_id?: string } | undefined;
    assert.ok(row?.thread_id);
    return row.thread_id;
  } finally {
    db.close();
  }
}

function readRunPrincipalId(dbPath: string, runId: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT principal_id FROM runs WHERE id = ?').get(runId) as { principal_id?: string } | undefined;
    assert.ok(row?.principal_id);
    return row.principal_id;
  } finally {
    db.close();
  }
}

function expectedStateDir(harness: GateHarness, runId: string) {
  return join(
    harness.dir,
    'sandbox-state',
    'users',
    'local',
    'projects',
    harness.projectName,
    'agents',
    'pi',
    'runs',
    sanitizePathSegment(runId, 'run'),
    'state',
  );
}

test('managed external run completes through real HTTP, SQLite, sandbox proxy and controlled OpenSandbox', async () => {
  const previousKey = process.env.OPEN_SANDBOX_API_KEY;
  process.env.OPEN_SANDBOX_API_KEY = 'gate-c-key';
  const harness = await createGateHarness({ holdPrompt: true, sandbox: { deleteMode: 'accepted' } });
  try {
    const runId = await harness.createRun();
    await harness.bridge.waitForPrompt();
    await waitFor(() => readSandboxRows(harness.dbPath).some((row) => row.observed_state === 'ready'));
    const row = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.ok(row);
    assert.equal(row.provider_resource_id, 'sandbox-provider-1');
    const runThreadId = readRunThreadId(harness.dbPath, runId);
    assert.equal(row.binding_thread_id, runThreadId);
    assert.equal(row.binding_principal_id, readRunPrincipalId(harness.dbPath, runId));
    assert.equal(runThreadId.includes('::'), true);
    const stateDir = expectedStateDir(harness, runId);
    assert.equal(existsSync(stateDir), true);
    writeFileSync(join(stateDir, 'marker.txt'), 'preserve me');
    harness.bridge.releasePrompt();
    await waitFor(async () => (await harness.snapshot(runId)).lifecycleState === 'completed');
    const snapshot = await harness.snapshot(runId);
    assert.equal(snapshot.lifecycleState, 'completed');
    assert.equal(JSON.stringify(snapshot).includes('provider-secret'), false);
    assert.equal(JSON.stringify(harness.sandbox.createInputs).includes('provider-secret'), false);
    assert.equal(JSON.stringify(readSandboxRows(harness.dbPath)).includes('provider-secret'), false);
    await harness.backend.close();
    await waitFor(() => readSandboxRows(harness.dbPath).some((entry) => Number(entry.tombstone) === 1));
    const afterCleanup = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.equal(Number(afterCleanup.tombstone), 1);
    assert.equal(Number(afterCleanup.capacity_reserved), 0);
    assert.equal(afterCleanup.observed_state, 'deleted');
    assert.ok(afterCleanup.destroy_confirmed_at);
    assert.equal(existsSync(join(stateDir, 'marker.txt')), false);
    assert.equal(harness.sandbox.createCount, 1);
    assert.ok(harness.sandbox.deleteCount >= 1);
    const deleteCountBeforeGc = harness.sandbox.deleteCount;
    const controllerHandle = createControllerHandle(harness);
    try {
      const gc = await controllerHandle.controller.garbageCollect({
        owner: 'gate-c-gc',
        leaseTtlMs: 5000,
        apply: true,
      });
      assert.equal(gc.collected.length, 0);
      assert.equal(
        gc.skipped.find((entry) => entry.resourceId === afterCleanup.id)?.reason,
        'tombstoned',
      );
    } finally {
      controllerHandle.close();
    }
    const afterGc = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.equal(Number(afterGc.capacity_reserved), 0);
    assert.equal(Number(afterGc.tombstone), 1);
    assert.equal(harness.sandbox.deleteCount, deleteCountBeforeGc);
  } finally {
    if (previousKey === undefined) delete process.env.OPEN_SANDBOX_API_KEY;
    else process.env.OPEN_SANDBOX_API_KEY = previousKey;
    await harness.close();
  }
});

test('controller restart reuses a ready resource and provider replacement parks without deletion', async () => {
  const harness = await createGateHarness({ holdPrompt: true });
  try {
    const runId = await harness.createRun();
    await harness.bridge.waitForPrompt();
    await waitFor(() => readSandboxRows(harness.dbPath).some((row) => row.observed_state === 'ready'));
    const row = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.ok(row);
    assert.equal(
      row.provider_identity,
      resolveOpenSandboxInstanceIdentity('opensandbox-default', harness.sandbox.url),
    );
    expireSandboxLease(harness.dbPath, row.id);

    const restarted = createControllerHandle(harness);
    try {
      const ready = await restarted.controller.reconcile({
        resourceId: row.id as never,
        owner: 'gate-c-restart',
        leaseTtlMs: 5000,
      });
      assert.equal(ready.observedState, 'ready');
      assert.equal(ready.providerResourceId, 'sandbox-provider-1');
      assert.equal(harness.sandbox.createCount, 1);
    } finally {
      restarted.close();
    }

    const replacement = createControllerHandle(harness, 'opensandbox-default:replacement-instance');
    try {
      const parked = await replacement.controller.reconcile({
        resourceId: row.id as never,
        owner: 'gate-c-replacement',
        leaseTtlMs: 5000,
      });
      assert.equal(parked.desiredState, 'unknown');
      assert.equal(parked.observedState, 'unknown');
      assert.equal(parked.lastErrorCode, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
      assert.equal(parked.capacityReserved, true);
      assert.equal(parked.tombstone, false);
    } finally {
      replacement.close();
    }
    assert.equal(harness.sandbox.deleteCount, 0);
    assert.equal(harness.sandbox.records.has('sandbox-provider-1'), true);

    harness.bridge.releasePrompt();
    await waitFor(async () => (await harness.snapshot(runId)).lifecycleState === 'completed');
    await harness.backend.close();
    const stored = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.equal(stored.observed_state, 'unknown');
    assert.equal(stored.last_error_code, 'SANDBOX_PROVIDER_IDENTITY_MISMATCH');
    assert.equal(Number(stored.capacity_reserved), 1);
    assert.equal(Number(stored.tombstone), 0);
    assert.equal(harness.sandbox.deleteCount, 0);
    assert.equal(harness.sandbox.createCount, 1);
  } finally {
    await harness.close();
  }
});

test('lost create response is recovered by durable resource lookup without a second create', async () => {
  const harness = await createGateHarness({ sandbox: { createMode: 'drop_response' } });
  try {
    const runId = await harness.createRun();
    await waitFor(async () => (await harness.snapshot(runId)).lifecycleState === 'completed');
    assert.equal(harness.sandbox.createCount, 1);
    assert.ok(harness.sandbox.listCount >= 1);
    await waitFor(() => {
      const entry = readSandboxRows(harness.dbPath).find((candidate) => candidate.binding_run_id === runId);
      return Boolean(entry && Number(entry.tombstone) === 1);
    });
    const row = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.ok(row);
    assert.equal(row.provider_resource_id, 'sandbox-provider-1');
    assert.equal(row.observed_state, 'deleted');
    assert.ok(row.destroy_confirmed_at);
  } finally {
    await harness.close();
  }
});

test('lost delete response preserves run state and reserved capacity without blind retry or GC reclamation', async () => {
  const harness = await createGateHarness({ holdPrompt: true, sandbox: { deleteMode: 'drop_response' } });
  try {
    const runId = await harness.createRun();
    await harness.bridge.waitForPrompt();
    await waitFor(() => readSandboxRows(harness.dbPath).some((row) => row.observed_state === 'ready'));
    const stateDir = expectedStateDir(harness, runId);
    assert.equal(existsSync(stateDir), true);
    writeFileSync(join(stateDir, 'marker.txt'), 'preserve after lost delete response');
    harness.bridge.releasePrompt();
    await waitFor(async () => (await harness.snapshot(runId)).lifecycleState === 'completed');
    await harness.backend.close();
    await waitFor(() => {
      const row = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
      return Boolean(row?.destroy_attempted_at && row?.last_error_code);
    });
    const lost = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.ok(lost);
    assert.equal(lost.observed_state, 'unknown');
    assert.equal(lost.last_error_code, 'SANDBOX_DESTROY_OUTCOME_UNKNOWN');
    assert.equal(Number(lost.capacity_reserved), 1);
    assert.equal(Number(lost.tombstone), 0);
    assert.equal(lost.destroy_confirmed_at, null);
    assert.equal(existsSync(join(stateDir, 'marker.txt')), true);
    assert.equal(harness.sandbox.deleteCount, 1);

    const controllerHandle = createControllerHandle(harness);
    try {
      const retried = await controllerHandle.controller.destroy({
        resourceId: lost.id as never,
        owner: 'gate-c-destroy-retry',
        leaseTtlMs: 5000,
      });
      assert.equal(retried.tombstone, false);
      assert.equal(retried.capacityReserved, true);
      assert.equal(harness.sandbox.deleteCount, 1);
      const gc = await controllerHandle.controller.garbageCollect({
        owner: 'gate-c-gc-lost-delete',
        leaseTtlMs: 5000,
        apply: true,
      });
      assert.equal(gc.collected.length, 0);
      assert.equal(
        gc.skipped.find((entry) => entry.resourceId === lost.id)?.reason,
        'unknown_state',
      );
    } finally {
      controllerHandle.close();
    }
    const stored = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.equal(Number(stored.capacity_reserved), 1);
    assert.equal(Number(stored.tombstone), 0);
    assert.equal(harness.sandbox.deleteCount, 1);
    assert.equal(existsSync(join(stateDir, 'marker.txt')), true);
  } finally {
    await harness.close();
  }
});

test('ambiguous create with empty lookup parks the resource and never creates a duplicate', async () => {
  const harness = await createGateHarness({ sandbox: { createMode: 'drop_response', listMode: 'empty' } });
  try {
    const runId = await harness.createRun();
    await waitFor(async () => {
      const snapshot = await harness.snapshot(runId);
      return ['failed', 'needs_reconciliation', 'canceled'].includes(snapshot.lifecycleState);
    });
    const row = readSandboxRows(harness.dbPath).find((entry) => entry.binding_run_id === runId);
    assert.ok(row);
    assert.equal(row.provider_resource_id || null, null);
    assert.equal(row.observed_state, 'unknown');
    assert.ok(row.create_attempted_at);
    assert.equal(harness.sandbox.createCount, 1);
    const retried = await reconcileParkedResource(harness, row.id as string);
    assert.equal(retried.observedState, 'unknown');
    assert.equal(harness.sandbox.createCount, 1);
    assert.equal(harness.sandbox.listCount >= 2, true);
  } finally {
    await harness.close();
  }
});

function createControllerHandle(
  harness: GateHarness,
  instanceIdentity = resolveOpenSandboxInstanceIdentity(
    'opensandbox-default',
    harness.sandbox.url,
  ),
) {
  const db = new DatabaseSync(harness.dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  const store = new SqliteSandboxResourceStore(db);
  const provider = new OpenSandboxProvider({
    providerId: 'opensandbox-default',
    instanceIdentity,
    client: new OpenSandboxClient({ serverUrl: harness.sandbox.url }),
    destroyPollIntervalMs: 10,
    destroyPollTimeoutMs: 50,
  });
  return {
    controller: new SandboxResourceController({ store, provider }),
    close: () => db.close(),
  };
}

async function reconcileParkedResource(harness: GateHarness, resourceId: string) {
  const handle = createControllerHandle(harness);
  try {
    const result = await handle.controller.reconcile({
      resourceId: resourceId as never,
      owner: 'gate-c-reconciler',
      leaseTtlMs: 5000,
    });
    return result;
  } finally {
    handle.close();
  }
}
