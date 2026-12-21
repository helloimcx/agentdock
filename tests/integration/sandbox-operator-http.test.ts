import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  DesktopConnectConfig,
  SandboxIntent,
  SandboxResourceId,
} from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';
import { OpenSandboxProvider, resolveOpenSandboxInstanceIdentity } from '../../apps/daemon/src/sandbox/opensandbox-provider.js';
import { SandboxResourceController } from '../../apps/daemon/src/sandbox/sandbox-resource-controller.js';
import type { OpenSandboxRecord } from '../../apps/daemon/src/sandbox/opensandbox-client.js';

const TOKEN = 'sandbox-operator-control-token';
const PROVIDER_ID = 'opensandbox-default';
const WORKSPACE_ID = 'workspace-sandbox-operator';
const RESOURCE_ID = 'sandbox:11111111-1111-4111-8111-111111111111' as SandboxResourceId;
const PROFILE_DIGEST = 'a'.repeat(64);

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function startSandboxFixture() {
  const records = new Map<string, OpenSandboxRecord>();
  const calls = { create: 0, observe: 0, delete: 0 };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/v1/sandboxes') {
        const body = await readJson(request);
        calls.create += 1;
        const id = `sandbox-fixture-${calls.create}`;
        const record: OpenSandboxRecord = {
          id,
          status: 'Running',
          metadata: (body.metadata || {}) as Record<string, string>,
        };
        records.set(id, record);
        sendJson(response, 200, record);
        return;
      }
      const idMatch = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)$/);
      if (idMatch && request.method === 'GET') {
        calls.observe += 1;
        const record = records.get(idMatch[1]);
        if (!record) return sendJson(response, 404, { message: 'not found' });
        return sendJson(response, 200, record);
      }
      if (idMatch && request.method === 'DELETE') {
        calls.delete += 1;
        const record = records.get(idMatch[1]);
        if (record) record.status = 'Terminated';
        response.writeHead(204);
        response.end();
        return;
      }
      sendJson(response, 404, { message: 'not found' });
    })().catch(() => {
      if (!response.headersSent) sendJson(response, 500, { message: 'fixture error' });
      else response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    records,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function request(method: string, body?: unknown, token = TOKEN): RequestInit {
  return {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

test('sandbox operator HTTP API authenticates, reconciles, garbage collects and audits', async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'sandbox-operator-http-'));
  const fixture = await startSandboxFixture();
  const store = new LocalCoreAcpStore(userDataPath);
  const thread = store.createThread(WORKSPACE_ID, 'Sandbox operator thread', 'localcore-acp');
  const admitted = await store.runCoordinator.admitRun({
    threadId: thread.id,
    requestId: `request:${randomUUID()}`,
    runtimeType: 'pi-durable',
    workspaceId: WORKSPACE_ID,
    payload: { prompt: 'seed completed run for sandbox operator test' },
  });
  const runId = String(admitted.run.id);
  const claim = await store.runCoordinator.claimRun({
    runId: admitted.run.id,
    owner: 'fixture-seed',
    bootId: 'fixture-boot',
    runtimeType: 'pi-durable',
    configDigest: `config:sha256:${'1'.repeat(16)}`,
    boundaryDigest: `boundary:sha256:${'2'.repeat(16)}`,
    leaseTtlMs: 60_000,
    expectedState: 'queued',
  });
  await store.runCoordinator.completeRun({
    fence: {
      runId: admitted.run.id,
      attemptId: claim.attempt.id,
      epoch: claim.attempt.epoch,
      owner: claim.attempt.workerId,
    },
  });
  const instanceIdentity = resolveOpenSandboxInstanceIdentity(PROVIDER_ID, fixture.url);
  const seedProvider = new OpenSandboxProvider({
    providerId: PROVIDER_ID,
    serverUrl: fixture.url,
    instanceIdentity,
    destroyPollIntervalMs: 10,
    destroyPollTimeoutMs: 200,
  });
  const seedController = new SandboxResourceController({
    store: store.sandboxResources,
    provider: seedProvider,
  });
  const intent: SandboxIntent = {
    resourceId: RESOURCE_ID,
    providerId: PROVIDER_ID,
    provisionProfileDigest: PROFILE_DIGEST,
    binding: {
      runId: runId as NonNullable<SandboxIntent['binding']['runId']>,
      threadId: thread.id,
      workspaceId: WORKSPACE_ID,
    },
    createRequest: {
      image: 'agentdock/pi-acp:local',
      entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
      env: {},
      metadata: {},
      volumes: [],
      ports: [8080],
      timeoutSeconds: 120,
      cpu: '1000m',
      memory: '2Gi',
    },
  };
  await seedController.provision({ intent, owner: 'fixture-seed' });
  store.saveRuntimeConfig({
    projects: [],
    sandbox_providers: [{
      id: PROVIDER_ID,
      type: 'opensandbox',
      name: 'Fixture OpenSandbox',
      server_url: fixture.url,
      api_key_env: 'AGENTDOCK_TEST_SANDBOX_KEY',
    }],
  } as DesktopConnectConfig);
  const server = new LocalAiCoreServer({
    controller: {
      getRuntimeStatus: async () => ({}),
      getLogEntries: () => [],
      on: () => {},
      emit: () => {},
    },
    store,
    workspaceRouter: {
      listAuditEvents: (query: Parameters<LocalCoreAcpStore['listAuditEvents']>[0]) =>
        store.listAuditEvents(query),
    },
    externalService: {},
    scheduledJobs: {},
    automationMonitors: {},
    knowledgeProvider: {},
    runtimeDetection: {},
    channelService: {},
    standardsService: {},
  } as never, {
    port: 0,
    auth: { mode: 'required', controlToken: TOKEN },
  });
  await server.start();
  const address = (server as unknown as { server: { address(): { port: number } } }).server.address();
  const base = `http://127.0.0.1:${address.port}/api/local/v1`;
  const resourcePath = `${base}/sandboxes/${encodeURIComponent(RESOURCE_ID)}`;
  try {
    const denied = await fetch(`${base}/sandboxes`, request('GET', undefined, ''));
    assert.equal(denied.status, 401);

    const listed = await fetch(`${base}/sandboxes`, request('GET'));
    assert.equal(listed.status, 200);
    const resources = (await listed.json()).data as Array<Record<string, unknown>>;
    assert.equal(resources.length, 1);
    assert.equal(resources[0].id, RESOURCE_ID);
    assert.equal(resources[0].observedState, 'ready');

    const inspected = await fetch(resourcePath, request('GET'));
    assert.equal(inspected.status, 200);
    assert.equal((await inspected.json()).data.providerId, PROVIDER_ID);

    const missing = await fetch(
      `${base}/sandboxes/${encodeURIComponent('sandbox:missing')}`,
      request('GET'),
    );
    assert.equal(missing.status, 404);

    const invalidLease = await fetch(
      `${resourcePath}/reconcile`,
      request('POST', { lease_ttl_ms: -1 }),
    );
    assert.equal(invalidLease.status, 400);
    const observeCallsBefore = fixture.calls.observe;
    const reconciled = await fetch(
      `${resourcePath}/reconcile`,
      request('POST', { lease_ttl_ms: 5000 }),
    );
    assert.equal(reconciled.status, 200);
    const reconciledResource = (await reconciled.json()).data;
    assert.equal(reconciledResource.observedState, 'ready');
    assert.equal(fixture.calls.observe, observeCallsBefore + 1);

    const dryRun = await fetch(`${base}/sandboxes/gc`, request('POST', { apply: false }));
    assert.equal(dryRun.status, 200);
    const dryRunReport = (await dryRun.json()).data;
    assert.deepEqual(dryRunReport.candidates, [RESOURCE_ID]);
    assert.equal(dryRunReport.collected.length, 0);
    assert.equal(fixture.calls.delete, 0);

    const applied = await fetch(
      `${base}/sandboxes/gc`,
      request('POST', { apply: true, lease_ttl_ms: 5000 }),
    );
    assert.equal(applied.status, 200);
    const report = (await applied.json()).data;
    assert.equal(report.collected.length, 1);
    assert.equal(report.collected[0].id, RESOURCE_ID);
    assert.equal(report.collected[0].tombstone, true);
    assert.equal(report.collected[0].capacityReserved, false);
    assert.equal(fixture.calls.delete, 1);

    const after = await fetch(resourcePath, request('GET'));
    assert.equal(after.status, 200);
    const tombstoned = (await after.json()).data;
    assert.equal(tombstoned.tombstone, true);
    assert.equal(tombstoned.capacityReserved, false);

    const auditResponse = await fetch(
      `${base}/audit-events?type=sandbox.operator&limit=20`,
      request('GET'),
    );
    assert.equal(auditResponse.status, 200);
    const events = (await auditResponse.json()).data.events as Array<Record<string, any>>;
    assert.ok(events.length >= 6);
    assert.equal(events.every((event) => event.type === 'sandbox.operator'), true);
    assert.equal(events.every((event) => event.actor === 'principal:control'), true);
    const reconcileCompleted = events.find(
      (event) => event.metadata?.action === 'sandbox.reconcile' && event.metadata?.phase === 'completed',
    );
    assert.ok(reconcileCompleted);
    assert.equal(reconcileCompleted.metadata.resourceId, RESOURCE_ID);
    const gcCompleted = events.find(
      (event) => event.metadata?.action === 'sandbox.garbage_collect'
        && event.metadata?.phase === 'completed'
        && event.metadata?.apply === true,
    );
    assert.ok(gcCompleted);
    assert.match(String(gcCompleted.metadata.outcome), /collected=1/);
  } finally {
    await server.stop();
    await fixture.close();
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});
