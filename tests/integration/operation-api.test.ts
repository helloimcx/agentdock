import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OperationId, RunId } from '@cc/superai-contracts';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { ExternalService } from '../../apps/daemon/src/runtime/external-service.js';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';
import { asOperationId, asRunId } from '../../apps/daemon/src/execution/run-contracts.js';
import {
  OperationBarrierError,
  OperationValidationError,
  type OperationProviderAdapter,
  type ProviderLookupResult,
  type ToolCapabilityDefinition,
} from '../../apps/daemon/src/execution/operation-exports.js';

const CONTROL_TOKEN = 'control-token-0123456789abcdef0123456789abcdef';
const EXTERNAL_TOKEN = 'external-token-0123456789abcdef0123456789abcdef';
const PROJECT_ID = 'project-operation-api';

const EXPIRED_OPERATION = asOperationId('operation:agentdock::00000000-0000-4000-8000-000000000702');

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function readCapability(
  overrides: Partial<ToolCapabilityDefinition> = {},
): ToolCapabilityDefinition {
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

function writeCapability(
  overrides: Partial<ToolCapabilityDefinition> = {},
): ToolCapabilityDefinition {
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

function operationId(suffix: string): OperationId {
  return asOperationId(`operation:agentdock::00000000-0000-4000-8000-${suffix}`);
}

type HarnessOptions = {
  readonly wakeSubmissions?: boolean;
  readonly runPrompt?: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly store: LocalCoreAcpStore;
    readonly execution: number;
  }) => Promise<void>;
};

function createHarness(
  dir = mkdtempSync(join(tmpdir(), 'operation-api-')),
  options: HarnessOptions = {},
) {
  const store = new LocalCoreAcpStore(dir);
  store.upsertModelProvider({
    id: 'provider-managed',
    name: 'Managed Provider',
    base_url: 'https://managed.ai/v1',
    api_key: 'provider-secret',
  });
  const started = new Set<string>();
  const startWaiters = new Map<string, Array<() => void>>();
  const releaseResolvers = new Map<string, () => void>();
  const released = new Set<string>();
  let runPromptExecutionCount = 0;
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap: new Map(),
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: {
      createJob: async () => { throw new Error('unused'); },
      listJobsForThread: async () => [],
      deleteJob: async () => {},
    },
  });
  (backend as unknown as {
    runPrompt: (threadId: string, runId: string) => Promise<void>;
  }).runPrompt = async (threadId, runId) => {
    runPromptExecutionCount += 1;
    const execution = runPromptExecutionCount;
    started.add(runId);
    for (const resolve of startWaiters.get(runId) ?? []) resolve();
    startWaiters.delete(runId);
    if (options.runPrompt) {
      await options.runPrompt({ threadId, runId, store, execution });
      return;
    }
    if (!released.has(runId)) {
      await new Promise<void>((resolve) => {
        releaseResolvers.set(runId, resolve);
      });
    }
    store.appendRunFinalMessage(runId, threadId, 'Managed operation API result');
    store.updateRun(runId, threadId, 'completed');
  };
  const configFor = (threadId: string) => {
    const row = store.getThreadRow(threadId);
    if (!row) throw new Error(`Missing thread ${threadId}`);
    const workspace = store.getWorkspaceRegistryEntry(row.workspace_id);
    return {
      workspaceId: row.workspace_id,
      agentType: row.agent_type,
      command: 'controlled-runtime',
      args: [],
      env: {},
      workDir: workspace?.path || dir,
      model: '',
    };
  };
  const router = {
    async createThread(workspaceId: string, title: string) {
      return store.createThread(workspaceId, title);
    },
    async getThread(threadId: string, options?: { limit?: number }) {
      return store.getThread(threadId, [], options);
    },
    async listAssistantRunMessagesSince(
      threadId: string,
      sinceIso: string,
      options?: { includeToolCall?: boolean },
    ) {
      return store.listAssistantRunMessagesSince(threadId, sinceIso, options);
    },
    getThreadSessionKey(threadId: string) {
      return store.getThreadRow(threadId)?.bridge_session_key || '';
    },
    resolveApprovalRequest(approvalId: string, input: Record<string, unknown>) {
      return store.operations.resolveApprovalRequestAuthoritative(approvalId, input as never);
    },
    sendThreadMessage(threadId: string, content: string, options?: Record<string, unknown>) {
      return backend.sendThreadMessage(threadId, content, configFor(threadId), options as never);
    },
    ...(options.wakeSubmissions
      ? {
          wakeThreadSubmissions(threadId: string) {
            return backend.wakeThreadSubmissions(threadId, async (targetThreadId) => configFor(targetThreadId));
          },
        }
      : {}),
  };
  const service = new ExternalService(
    store,
    router as never,
    {
      readRuntimeConfig: async () => store.readRuntimeConfig(),
      saveRuntimeConfig: async (config) => store.saveRuntimeConfig(config),
      executionLedgerMode: 'managed',
    },
    dir,
  );
  const controller = Object.assign(new EventEmitter(), {
    getRuntimeStatus: async () => ({ status: 'running' as const }),
    startService: async () => ({ status: 'running' as const }),
    stopService: async () => ({ status: 'stopped' as const }),
    restartService: async () => ({ status: 'running' as const }),
    getLogs: () => [],
    getLogEntries: () => [],
    readRuntimeConfig: async () => store.readRuntimeConfig(),
    readRuntimeConfigPublic: async () => store.readRuntimeConfig(),
    saveRuntimeConfig: async (config: Parameters<LocalCoreAcpStore['saveRuntimeConfig']>[0]) => (
      store.saveRuntimeConfig(config)
    ),
    saveSettings: async () => { throw new Error('unused'); },
    getPluginDiagnostics: async () => ({ plugins: [] }),
    runDiagnosticsDoctor: async () => ({ ok: true }),
    runDeploymentDiagnostics: async () => ({ ok: true }),
    emitBridge: () => {},
  });
  return {
    dir,
    store,
    backend,
    service,
    router,
    controller,
    configFor,
    runPromptExecutionCount: () => runPromptExecutionCount,
    waitForRunStarted(runId: string): Promise<void> {
      if (started.has(runId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const waiters = startWaiters.get(runId) ?? [];
        waiters.push(resolve);
        startWaiters.set(runId, waiters);
      });
    },
    releaseRun(runId: string) {
      released.add(runId);
      releaseResolvers.get(runId)?.();
      releaseResolvers.delete(runId);
    },
    releaseAll() {
      for (const [runId, resolve] of releaseResolvers) {
        released.add(runId);
        resolve();
      }
      releaseResolvers.clear();
    },
  };
}

type Harness = ReturnType<typeof createHarness>;

async function startServer(harness: Harness) {
  const server = new LocalAiCoreServer(
    {
      controller: harness.controller,
      store: harness.store,
      workspaceRouter: harness.router,
      externalService: harness.service,
    } as never,
    {
      port: 0,
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        externalToken: EXTERNAL_TOKEN,
        allowedOrigins: [],
        includeDefaultDevOrigins: false,
      },
    },
  );
  await server.start();
  const port = (server as any).server.address().port as number;
  return {
    server,
    base: `http://127.0.0.1:${port}/api/local/v1`,
  };
}

async function requestJson(
  base: string,
  path: string,
  init: RequestInit = {},
  token: string | null = EXTERNAL_TOKEN,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body };
}

function postJson(
  base: string,
  path: string,
  body: Record<string, unknown>,
  token: string | null = EXTERNAL_TOKEN,
) {
  return requestJson(base, path, { method: 'POST', body: JSON.stringify(body) }, token);
}

async function createExternalRun(base: string, suffix: string) {
  const created = await postJson(base, '/external/runs', {
    external_project_id: PROJECT_ID,
    external_thread_id: `external-thread-${suffix}`,
    request_id: `request:${randomUUID()}`,
    prompt: `Operation API work ${suffix}`,
    agent_type: 'pi',
    provider_id: 'provider-managed',
  });
  assert.equal(created.status, 200);
  return created.body.data as { run_id: string; thread_id: string };
}

async function activeFence(store: LocalCoreAcpStore, runId: string) {
  const snapshot = await store.runCoordinator.getSnapshot(asRunId(runId));
  const attempt = snapshot?.activeAttempt;
  assert.ok(attempt, `Run ${runId} must own an active Attempt.`);
  return {
    runId: asRunId(runId),
    attemptId: attempt.id,
    epoch: attempt.epoch,
    owner: attempt.workerId,
  };
}

function runPath(runId: string, suffix: string): string {
  return `/external/runs/${encodeURIComponent(runId)}${suffix}`;
}

test('operation ledger HTTP API binds approvals to the Run, revalidates expiry and records audit', async () => {
  const harness = createHarness();
  const { server, base } = await startServer(harness);
  try {
    const runA = await createExternalRun(base, 'approval-a');
    const runB = await createExternalRun(base, 'approval-b');
    await harness.waitForRunStarted(runA.run_id);
    await harness.waitForRunStarted(runB.run_id);
    harness.store.operations.registerCapability(writeCapability());

    const fence = await activeFence(harness.store, runA.run_id);
    const commit = await harness.store.operations.coordinator.commitBatch({
      fence,
      batchKey: 'batch:http-approval',
      operations: [{
        operationId: operationId('000000000711'),
        operationKey: 'operation-key:http-approval',
        capabilityId: 'tool.workspace.write',
        input: { path: 'notes.md', content: 'reviewed change' },
        approvalExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      }],
    });
    const approvalId = commit.operations[0]?.approvalId;
    assert.ok(approvalId);

    const unauthenticatedList = await requestJson(base, runPath(runA.run_id, '/operations'), {}, null);
    assert.equal(unauthenticatedList.status, 401);
    const unauthenticatedResolve = await postJson(
      base,
      runPath(runA.run_id, `/approvals/${encodeURIComponent(approvalId)}/resolve`),
      { decision: 'approved' },
      null,
    );
    assert.equal(unauthenticatedResolve.status, 401);

    const listed = await requestJson(base, runPath(runA.run_id, '/operations'));
    assert.equal(listed.status, 200);
    const ledger = listed.body.data;
    assert.equal(ledger.runId, runA.run_id);
    assert.equal(ledger.mode, 'managed');
    assert.equal(ledger.operations.length, 1);
    assert.equal(ledger.operations[0].state, 'waiting_approval');
    assert.equal(ledger.operations[0].approvalId, approvalId);
    assert.equal(ledger.batches.length, 1);
    assert.equal(ledger.batches[0].state, 'intents_committed');
    assert.equal(ledger.approvals.length, 1);
    assert.equal(ledger.approvals[0].approvalId, approvalId);
    assert.equal(ledger.approvals[0].kind, 'tool_operation');
    assert.equal(ledger.approvals[0].status, 'pending');

    const snapshot = await requestJson(base, runPath(runA.run_id, '/snapshot'));
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.data.lifecycleState, 'running');
    assert.deepEqual(snapshot.body.data.operationSummary, {
      total: 1,
      active: 1,
      unknown: 0,
      needsReconciliation: 0,
      pendingApprovals: 1,
      openReconciliationCases: 0,
    });

    const otherLedger = await requestJson(base, runPath(runB.run_id, '/operations'));
    assert.equal(otherLedger.status, 200);
    assert.deepEqual(otherLedger.body.data.operations, []);
    assert.deepEqual(otherLedger.body.data.approvals, []);

    const crossRunResolve = await postJson(
      base,
      runPath(runB.run_id, `/approvals/${encodeURIComponent(approvalId)}/resolve`),
      { decision: 'approved' },
    );
    assert.equal(crossRunResolve.status, 409);
    assert.match(String(crossRunResolve.body.error), /does not belong to Run/);

    const invalidDecision = await postJson(
      base,
      runPath(runA.run_id, `/approvals/${encodeURIComponent(approvalId)}/resolve`),
      { decision: 'maybe' },
    );
    assert.equal(invalidDecision.status, 400);

    const missingApproval = await postJson(
      base,
      runPath(runA.run_id, '/approvals/approval%3Amissing/resolve'),
      { decision: 'approved' },
    );
    assert.equal(missingApproval.status, 404);

    const approved = await postJson(
      base,
      runPath(runA.run_id, `/approvals/${encodeURIComponent(approvalId)}/resolve`),
      { decision: 'approved', resolution: 'Reviewed exact operation binding' },
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.status, 'approved');
    assert.equal(approved.body.data.resolvedBy, 'principal:external');
    assert.equal(approved.body.data.resolution, 'Reviewed exact operation binding');

    const audit = harness.store.listAuditEvents({ approvalId, type: 'approval.resolved' });
    assert.equal(audit.events.length, 1);
    assert.equal(audit.events[0]?.actor, 'principal:external');
    assert.equal(audit.events[0]?.metadata?.operationBound, true);

    assert.throws(
      () => harness.store.resolveApprovalRequest(approvalId, { status: 'approved' }),
      (error: unknown) => (
        error instanceof OperationValidationError
        && error.code === 'OPERATION_APPROVAL_AUTHORITY_REQUIRED'
      ),
    );
    const repeatedResolve = await postJson(
      base,
      runPath(runA.run_id, `/approvals/${encodeURIComponent(approvalId)}/resolve`),
      { decision: 'approved' },
    );
    assert.equal(repeatedResolve.status, 409);
    assert.match(String(repeatedResolve.body.error), /already approved/);

    const acceptedLedger = await requestJson(base, runPath(runA.run_id, '/operations'));
    assert.equal(acceptedLedger.body.data.operations[0].state, 'accepted');
    assert.equal(acceptedLedger.body.data.approvals[0].status, 'approved');
    const acceptedSnapshot = await requestJson(base, runPath(runA.run_id, '/snapshot'));
    assert.equal(acceptedSnapshot.body.data.operationSummary.pendingApprovals, 0);
    assert.equal(acceptedSnapshot.body.data.operationSummary.active, 1);

    const dispatchProvider: OperationProviderAdapter = {
      dispatch: async () => ({
        status: 'completed',
        providerIdentity: 'provider:fake:write',
        outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:dddd' },
      }),
    };
    const dispatched = await harness.store.operations.coordinator.dispatchBatch({
      fence,
      batchId: commit.batch.id,
      provider: dispatchProvider,
    });
    assert.equal(dispatched.blocked, false);
    assert.equal(dispatched.outcomes[0]?.state, 'completed');

    const expiredCommit = await harness.store.operations.coordinator.commitBatch({
      fence,
      batchKey: 'batch:http-expired-approval',
      operations: [{
        operationId: EXPIRED_OPERATION,
        operationKey: 'operation-key:http-expired',
        capabilityId: 'tool.workspace.write',
        input: { path: 'expired.md', content: 'must not run' },
        approvalExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      }],
    });
    const expiredApprovalId = expiredCommit.operations[0]?.approvalId;
    assert.ok(expiredApprovalId);
    const db = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE approval_requests SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 60_000).toISOString(), expiredApprovalId);
    } finally {
      db.close();
    }
    const expiredResolve = await postJson(
      base,
      runPath(runA.run_id, `/approvals/${encodeURIComponent(expiredApprovalId)}/resolve`),
      { decision: 'approved' },
    );
    assert.equal(expiredResolve.status, 403);
    assert.match(String(expiredResolve.body.error), /expired/);
    assert.equal(harness.store.getApprovalRequest(expiredApprovalId)?.status, 'pending');
    assert.equal(
      (await harness.store.operations.store.getOperation(EXPIRED_OPERATION))?.state,
      'waiting_approval',
    );
  } finally {
    harness.releaseAll();
    await tick();
    await server.stop();
    await harness.backend.close();
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('control approval HTTP resolution requires the active authoritative lease', async () => {
  const harness = createHarness();
  const { server, base } = await startServer(harness);
  try {
    const run = await createExternalRun(base, 'control-approval');
    await harness.waitForRunStarted(run.run_id);
    harness.store.operations.registerCapability(writeCapability());
    const fence = await activeFence(harness.store, run.run_id);
    const operations = [
      {
        operationId: operationId('000000000731'),
        operationKey: 'operation-key:control-active',
        input: { path: 'active.md', content: 'reviewed' },
      },
      {
        operationId: operationId('000000000732'),
        operationKey: 'operation-key:control-expired',
        input: { path: 'expired.md', content: 'must not run' },
      },
    ];
    const commit = await harness.store.operations.coordinator.commitBatch({
      fence,
      batchKey: 'batch:generic-approval-http',
      operations: operations.map((operation) => ({
        ...operation,
        capabilityId: 'tool.workspace.write',
        approvalExpiresAt: new Date(Date.now() + 300_000).toISOString(),
      })),
    });
    const activeApprovalId = commit.operations[0]?.approvalId;
    const expiredApprovalId = commit.operations[1]?.approvalId;
    assert.ok(activeApprovalId);
    assert.ok(expiredApprovalId);

    const resolved = await postJson(
      base,
      `/approvals/${encodeURIComponent(activeApprovalId)}/resolve`,
      { status: 'approved', resolution: 'Reviewed active authoritative lease' },
      CONTROL_TOKEN,
    );
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.status, 'approved');
    assert.equal(
      (await harness.store.operations.store.getOperation(operations[0]!.operationId))?.state,
      'accepted',
    );

    const db = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const past = new Date(Date.now() - 5_000).toISOString();
      db.prepare('UPDATE runs SET lease_expires_at = ? WHERE id = ?').run(past, run.run_id);
      db.prepare('UPDATE run_attempts SET lease_expires_at = ? WHERE id = ?')
        .run(past, fence.attemptId);
    } finally {
      db.close();
    }
    const staleResolve = await postJson(
      base,
      `/approvals/${encodeURIComponent(expiredApprovalId)}/resolve`,
      { status: 'approved', resolution: 'Expired lease must not resolve' },
      CONTROL_TOKEN,
    );
    assert.equal(staleResolve.status, 409);
    assert.match(String(staleResolve.body.error), /lease.*expired|no longer valid/i);
    assert.equal(harness.store.getApprovalRequest(expiredApprovalId)?.status, 'pending');
    assert.equal(
      (await harness.store.operations.store.getOperation(operations[1]!.operationId))?.state,
      'waiting_approval',
    );
  } finally {
    harness.releaseAll();
    await tick();
    await server.stop();
    await harness.backend.close();
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('reconciliation HTTP API enforces trusted lookup, versions, evidence and no blind retry', async () => {
  const harness = createHarness();
  const { server, base } = await startServer(harness);
  try {
    const runA = await createExternalRun(base, 'reconcile-a');
    const runB = await createExternalRun(base, 'reconcile-b');
    const runC = await createExternalRun(base, 'reconcile-c');
    await Promise.all([
      harness.waitForRunStarted(runA.run_id),
      harness.waitForRunStarted(runB.run_id),
      harness.waitForRunStarted(runC.run_id),
    ]);
    harness.store.operations.registerCapability(readCapability());

    const dispatchCalls: OperationId[] = [];
    const dispatchProvider: OperationProviderAdapter = {
      dispatch: async (request) => {
        dispatchCalls.push(request.operationId);
        return { status: 'unknown', reason: 'response lost after provider accept' };
      },
    };
    const parkWithUnknownOperation = async (
      runId: string,
      suffix: string,
    ): Promise<{ caseId: string; operationId: OperationId; batchId: string }> => {
      const fence = await activeFence(harness.store, runId);
      const opId = operationId(suffix);
      const commit = await harness.store.operations.coordinator.commitBatch({
        fence,
        batchKey: `batch:unknown-${suffix}`,
        operations: [{
          operationId: opId,
          operationKey: `operation-key:unknown-${suffix}`,
          capabilityId: 'tool.workspace.read',
          input: { path: `uncertain-${suffix}.txt` },
        }],
      });
      const dispatched = await harness.store.operations.coordinator.dispatchBatch({
        fence,
        batchId: commit.batch.id,
        provider: dispatchProvider,
      });
      assert.equal(dispatched.blocked, true);
      const caseId = dispatched.outcomes[0]?.reconciliationCaseId;
      assert.ok(caseId);
      return { caseId, operationId: opId, batchId: commit.batch.id };
    };

    const a = await parkWithUnknownOperation(runA.run_id, '000000000721');
    const b = await parkWithUnknownOperation(runB.run_id, '000000000722');
    const c = await parkWithUnknownOperation(runC.run_id, '000000000723');
    assert.deepEqual(new Set(dispatchCalls), new Set([a.operationId, b.operationId, c.operationId]));
    assert.equal(dispatchCalls.length, 3);

    await assert.rejects(
      harness.store.operations.coordinator.assertTurnAllowed(asRunId(runA.run_id)),
      OperationBarrierError,
    );

    const parkedLedger = await requestJson(base, runPath(runA.run_id, '/operations'));
    assert.equal(parkedLedger.status, 200);
    assert.equal(parkedLedger.body.data.operations[0].id, a.operationId);
    assert.equal(parkedLedger.body.data.operations[0].state, 'needs_reconciliation');
    assert.equal(parkedLedger.body.data.batches[0].state, 'blocked');
    assert.equal(parkedLedger.body.data.batches[0].barrierReason, 'operation_unknown');
    assert.equal(parkedLedger.body.data.reconciliationCases.length, 1);
    assert.equal(parkedLedger.body.data.reconciliationCases[0].id, a.caseId);
    assert.equal(parkedLedger.body.data.reconciliationCases[0].state, 'open');
    assert.equal(parkedLedger.body.data.reconciliationCases[0].version, 1);

    const parkedSnapshot = await requestJson(base, runPath(runA.run_id, '/snapshot'));
    assert.equal(parkedSnapshot.body.data.lifecycleState, 'needs_reconciliation');
    assert.equal(parkedSnapshot.body.data.recovery.state, 'needs_reconciliation');
    assert.deepEqual(parkedSnapshot.body.data.operationSummary, {
      total: 1,
      active: 0,
      unknown: 0,
      needsReconciliation: 1,
      pendingApprovals: 0,
      openReconciliationCases: 1,
    });

    const casesResponse = await requestJson(base, runPath(runA.run_id, '/reconciliation-cases'));
    assert.equal(casesResponse.status, 200);
    assert.equal(casesResponse.body.data.runId, runA.run_id);
    assert.equal(casesResponse.body.data.reconciliationCases.length, 1);
    assert.equal(casesResponse.body.data.reconciliationCases[0].id, a.caseId);

    const crossRunCase = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(b.caseId)}/resolve`),
      { action: 'confirm_not_executed', expectedVersion: 1, evidence: { source: 'operator' } },
    );
    assert.equal(crossRunCase.status, 409);
    assert.match(String(crossRunCase.body.error), /does not belong to Run/);

    const missingCase = await postJson(
      base,
      runPath(runA.run_id, '/reconciliation-cases/reconciliation%3Amissing/resolve'),
      { action: 'confirm_not_executed', expectedVersion: 1, evidence: { source: 'operator' } },
    );
    assert.equal(missingCase.status, 404);

    const staleBeforeLookup = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      {
        action: 'record_observed_effect',
        expectedVersion: 99,
        evidence: { source: 'operator-console' },
        outcome: { ok: true, exitCode: 0 },
      },
    );
    assert.equal(staleBeforeLookup.status, 409);
    assert.match(String(staleBeforeLookup.body.error), /version conflict/i);

    const injectedProvider = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      {
        action: 'lookup',
        expectedVersion: 1,
        provider: {
          dispatch: { type: 'object' },
          lookup: { type: 'object' },
        },
      },
    );
    assert.equal(injectedProvider.status, 409);
    assert.match(String(injectedProvider.body.error), /No trusted lookup provider/);
    assert.equal(
      (await harness.store.operations.store.getReconciliationCase(a.caseId))?.version,
      1,
    );

    let lookupCalls = 0;
    let lookupProviderDispatches = 0;
    const lookupProvider: OperationProviderAdapter = {
      dispatch: async () => {
        lookupProviderDispatches += 1;
        throw new Error('reconciliation must never dispatch');
      },
      lookup: async (): Promise<ProviderLookupResult> => {
        lookupCalls += 1;
        if (lookupCalls === 1) {
          return {
            status: 'inconclusive',
            reason: 'provider_timeout',
            evidence: { source: 'provider-lookup', attempt: 1 },
          };
        }
        return {
          status: 'observed',
          providerIdentity: 'provider:fake:lookup',
          observation: {
            status: 'completed',
            outcome: { ok: true, exitCode: 0, resultRef: 'artifact:sha256:bbbb' },
          },
          evidence: { source: 'provider-lookup', receiptId: 'receipt:lookup-2' },
        };
      },
    };
    harness.store.operations.registerProvider('tool.workspace.read', lookupProvider);

    const inconclusive = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      { action: 'lookup', expectedVersion: 1 },
    );
    assert.equal(inconclusive.status, 200);
    assert.equal(inconclusive.body.data.case.state, 'in_progress');
    assert.equal(inconclusive.body.data.case.version, 2);
    assert.equal(inconclusive.body.data.operation.state, 'needs_reconciliation');
    assert.equal(inconclusive.body.data.batch.state, 'blocked');
    assert.equal(inconclusive.body.data.run.lifecycleState, 'needs_reconciliation');
    assert.equal(lookupCalls, 1);
    assert.equal(lookupProviderDispatches, 0);

    const lookupAudit = harness.store.listAuditEvents({ type: 'operation.reconciled' });
    assert.equal(lookupAudit.events.length, 1);
    assert.equal(lookupAudit.events[0]?.actor, 'principal:external');
    assert.equal(lookupAudit.events[0]?.metadata?.caseId, a.caseId);
    assert.equal(lookupAudit.events[0]?.metadata?.action, 'lookup');
    assert.equal(lookupAudit.events[0]?.metadata?.resultingVersion, 2);

    const staleLookup = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      { action: 'lookup', expectedVersion: 1 },
    );
    assert.equal(staleLookup.status, 409);
    assert.match(String(staleLookup.body.error), /version conflict/i);

    const missingConfirmedEvidence = await postJson(
      base,
      runPath(runB.run_id, `/reconciliation-cases/${encodeURIComponent(b.caseId)}/resolve`),
      {
        action: 'confirm_not_executed',
        expectedVersion: 1,
        evidence: { note: 'no receipt reference' },
      },
    );
    assert.equal(missingConfirmedEvidence.status, 400);
    assert.match(String(missingConfirmedEvidence.body.error), /evidence\.source or a provider receipt/);

    const confirmedNotExecuted = await postJson(
      base,
      runPath(runB.run_id, `/reconciliation-cases/${encodeURIComponent(b.caseId)}/resolve`),
      {
        action: 'confirm_not_executed',
        expectedVersion: 1,
        evidence: {
          source: 'provider-control-plane',
          providerReceiptId: 'receipt:not-executed-0001',
        },
      },
    );
    assert.equal(confirmedNotExecuted.status, 200);
    assert.equal(confirmedNotExecuted.body.data.case.state, 'resolved');
    assert.equal(confirmedNotExecuted.body.data.case.resolution, 'not_executed');
    assert.equal(confirmedNotExecuted.body.data.operation.state, 'canceled');
    assert.equal(confirmedNotExecuted.body.data.batch.state, 'completed');
    assert.equal(confirmedNotExecuted.body.data.run.lifecycleState, 'queued');

    const missingAbandonReason = await postJson(
      base,
      runPath(runC.run_id, `/reconciliation-cases/${encodeURIComponent(c.caseId)}/resolve`),
      { action: 'abandon_run', expectedVersion: 1 },
    );
    assert.equal(missingAbandonReason.status, 400);
    assert.match(String(missingAbandonReason.body.error), /reason must be a non-empty string/);

    const abandoned = await postJson(
      base,
      runPath(runC.run_id, `/reconciliation-cases/${encodeURIComponent(c.caseId)}/resolve`),
      {
        action: 'abandon_run',
        expectedVersion: 1,
        reason: 'Operator cannot prove the external effect',
        evidence: { source: 'incident', ticketId: 'INC-2026-0042' },
      },
    );
    assert.equal(abandoned.status, 200);
    assert.equal(abandoned.body.data.case.state, 'abandoned');
    assert.equal(abandoned.body.data.case.version, 2);
    assert.equal(abandoned.body.data.batch.state, 'abandoned');
    assert.equal(abandoned.body.data.run.lifecycleState, 'interrupted');
    assert.equal(abandoned.body.data.run.terminalReason, 'reconciliation_abandoned');

    const resolved = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      { action: 'lookup', expectedVersion: 2 },
    );
    assert.equal(resolved.status, 200);
    assert.equal(lookupCalls, 2);
    assert.equal(lookupProviderDispatches, 0);
    assert.equal(dispatchCalls.length, 3);
    assert.equal(resolved.body.data.case.state, 'resolved');
    assert.equal(resolved.body.data.case.version, 3);
    assert.equal(resolved.body.data.operation.state, 'completed');
    assert.equal(resolved.body.data.operation.resultRef, 'artifact:sha256:bbbb');
    assert.equal(resolved.body.data.batch.state, 'completed');
    assert.equal(resolved.body.data.run.lifecycleState, 'queued');

    const resolvedLedger = await requestJson(base, runPath(runA.run_id, '/operations'));
    assert.equal(resolvedLedger.body.data.operations[0].state, 'completed');
    assert.equal(resolvedLedger.body.data.reconciliationCases[0].state, 'resolved');
    const resolvedSnapshot = await requestJson(base, runPath(runA.run_id, '/snapshot'));
    assert.equal(resolvedSnapshot.body.data.lifecycleState, 'queued');
    assert.deepEqual(resolvedSnapshot.body.data.operationSummary, {
      total: 1,
      active: 0,
      unknown: 0,
      needsReconciliation: 0,
      pendingApprovals: 0,
      openReconciliationCases: 0,
    });

    const closedCase = await postJson(
      base,
      runPath(runA.run_id, `/reconciliation-cases/${encodeURIComponent(a.caseId)}/resolve`),
      { action: 'lookup', expectedVersion: 3 },
    );
    assert.equal(closedCase.status, 409);
    assert.match(String(closedCase.body.error), /resolved/);

    const reconcileAudit = harness.store.listAuditEvents({ type: 'operation.reconciled' });
    assert.equal(reconcileAudit.events.length, 4);
    const actions = reconcileAudit.events.map((event) => event.metadata?.action).sort();
    assert.deepEqual(actions, ['abandon_run', 'confirm_not_executed', 'lookup', 'lookup']);
  } finally {
    harness.releaseAll();
    await tick();
    await server.stop();
    await harness.backend.close();
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('restart recovery parks a running operation and exposes it for HTTP reconciliation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operation-restart-'));
  let runId = '';
  try {
    const first = createHarness(dir);
    const { server: firstServer, base: firstBase } = await startServer(first);
    try {
      const created = await createExternalRun(firstBase, 'restart-a');
      runId = created.run_id;
      await first.waitForRunStarted(runId);
      first.store.operations.registerCapability(readCapability());
      const fence = await activeFence(first.store, runId);
      const opId = operationId('000000000731');
      const commit = await first.store.operations.coordinator.commitBatch({
        fence,
        batchKey: 'batch:restart-running',
        operations: [{
          operationId: opId,
          operationKey: 'operation-key:restart-running',
          capabilityId: 'tool.workspace.read',
          input: { path: 'restart.txt' },
        }],
      });
      const runningProvider: OperationProviderAdapter = {
        dispatch: async () => ({
          status: 'running',
          providerIdentity: 'provider:fake:running',
          resultRef: 'provider:receipt:running',
        }),
      };
      await first.store.operations.coordinator.dispatchBatch({
        fence,
        batchId: commit.batch.id,
        provider: runningProvider,
      });
      assert.equal((await first.store.operations.store.getOperation(opId))?.state, 'running');
      first.releaseRun(runId);
      await tick();
    } finally {
      await firstServer.stop();
      await first.backend.close();
      first.store.close();
    }

    const reopened = createHarness(dir);
    try {
      await reopened.backend.resumePendingSubmissions(async (threadId) => reopened.configFor(threadId));
      const run = await reopened.store.runCoordinator.getRun(asRunId(runId));
      assert.equal(run?.lifecycleState, 'needs_reconciliation');
      assert.equal(
        (await reopened.store.runCoordinator.getSnapshot(asRunId(runId)))?.activeAttempt,
        undefined,
      );
      const operations = await reopened.store.operations.listOperations(runId);
      assert.equal(operations.length, 1);
      assert.equal(operations[0]?.state, 'needs_reconciliation');
      const cases = await reopened.store.operations.listReconciliationCases(runId);
      assert.equal(cases.length, 1);
      assert.equal(cases[0]?.state, 'open');
      const caseId = cases[0]?.id;
      assert.ok(caseId);

      const { server: secondServer, base: secondBase } = await startServer(reopened);
      try {
        const ledger = await requestJson(secondBase, runPath(runId, '/operations'));
        assert.equal(ledger.status, 200);
        assert.equal(ledger.body.data.operations[0].state, 'needs_reconciliation');
        assert.equal(ledger.body.data.reconciliationCases[0].id, caseId);

        const snapshot = await requestJson(secondBase, runPath(runId, '/snapshot'));
        assert.equal(snapshot.body.data.lifecycleState, 'needs_reconciliation');
        assert.deepEqual(snapshot.body.data.operationSummary, {
          total: 1,
          active: 0,
          unknown: 0,
          needsReconciliation: 1,
          pendingApprovals: 0,
          openReconciliationCases: 1,
        });

        const resolved = await postJson(
          secondBase,
          runPath(runId, `/reconciliation-cases/${encodeURIComponent(caseId)}/resolve`),
          {
            action: 'confirm_not_executed',
            expectedVersion: 1,
            evidence: {
              source: 'provider-control-plane',
              receiptId: 'receipt:restart-0001',
            },
          },
        );
        assert.equal(resolved.status, 200);
        assert.equal(resolved.body.data.case.state, 'resolved');
        assert.equal(resolved.body.data.operation.state, 'canceled');
        assert.equal(resolved.body.data.run.lifecycleState, 'queued');
        const audit = reopened.store.listAuditEvents({ type: 'operation.reconciled' });
        assert.equal(audit.events.length, 1);
        assert.equal(audit.events[0]?.metadata?.caseId, caseId);
      } finally {
        await secondServer.stop();
      }
    } finally {
      await reopened.backend.close();
      reopened.store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Run-level reconciliation from shutdown is authenticated, versioned, and audited over HTTP', async () => {
  const harness = createHarness();
  const { server, base } = await startServer(harness);
  try {
    const created = await createExternalRun(base, 'run-level-case');
    await harness.waitForRunStarted(created.run_id);
    assert.equal(await harness.store.managedRuns.shutdown('core_shutdown'), 1);
    const ledger = await requestJson(base, runPath(created.run_id, '/operations'));
    assert.equal(ledger.status, 200);
    assert.equal(ledger.body.data.operations.length, 0);
    assert.equal(ledger.body.data.reconciliationCases.length, 1);
    const caseRow = ledger.body.data.reconciliationCases[0] as {
      id: string;
      state: string;
      version: number;
      operationId?: string;
    };
    assert.equal(caseRow.state, 'open');
    assert.equal(caseRow.version, 1);
    assert.equal(caseRow.operationId, undefined);
    const resolvePath = runPath(
      created.run_id,
      `/reconciliation-cases/${encodeURIComponent(caseRow.id)}/resolve`,
    );

    const unauthenticated = await postJson(
      base,
      resolvePath,
      { action: 'abandon_run', expectedVersion: 1, reason: 'Abandon interrupted run' },
      null,
    );
    assert.equal(unauthenticated.status, 401);

    const operationRequired = await postJson(base, resolvePath, {
      action: 'confirm_not_executed',
      expectedVersion: 1,
      evidence: { source: 'operator-console' },
    });
    assert.equal(operationRequired.status, 409);
    assert.match(String(operationRequired.body.error), /not bound to an operation/);

    const staleVersion = await postJson(base, resolvePath, {
      action: 'abandon_run',
      expectedVersion: 2,
      reason: 'Abandon interrupted run',
      evidence: { source: 'operator-console' },
    });
    assert.equal(staleVersion.status, 409);
    assert.match(String(staleVersion.body.error), /version conflict/i);

    const missingReason = await postJson(base, resolvePath, {
      action: 'abandon_run',
      expectedVersion: 1,
      evidence: { source: 'operator-console' },
    });
    assert.equal(missingReason.status, 400);

    const abandoned = await postJson(base, resolvePath, {
      action: 'abandon_run',
      expectedVersion: 1,
      reason: 'Operator abandons a shutdown-interrupted run',
      evidence: { source: 'operator-console', ticketId: 'INC-2026-0101' },
    });
    assert.equal(abandoned.status, 200);
    assert.equal(abandoned.body.data.case.state, 'abandoned');
    assert.equal(abandoned.body.data.case.version, 2);
    assert.equal(abandoned.body.data.run.lifecycleState, 'interrupted');
    assert.equal(abandoned.body.data.run.terminalReason, 'reconciliation_abandoned');
    assert.equal(
      (await harness.store.runCoordinator.getRun(asRunId(created.run_id)))?.lifecycleState,
      'interrupted',
    );
    const audit = harness.store.listAuditEvents({ type: 'operation.reconciled' });
    assert.equal(audit.events.length, 1);
    assert.equal(audit.events[0]?.actor, 'principal:external');
    assert.equal(audit.events[0]?.metadata?.caseId, caseRow.id);
    assert.equal(audit.events[0]?.metadata?.action, 'abandon_run');
    assert.equal(audit.events[0]?.metadata?.scope, 'run');
    assert.equal(audit.events[0]?.metadata?.resultingState, 'abandoned');
  } finally {
    harness.releaseAll();
    await tick();
    await server.stop();
    await harness.backend.close();
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('reconciliation resolution that queues a Run wakes the dispatcher and resumes execution', async () => {
  let releaseFirstExecution: (() => void) | undefined;
  const harness = createHarness(undefined, {
    wakeSubmissions: true,
    runPrompt: async ({ threadId, runId, store, execution }) => {
      if (execution === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstExecution = resolve;
        });
        return;
      }
      store.appendRunFinalMessage(runId, threadId, 'Resumed after reconciliation');
      store.updateRun(runId, threadId, 'completed');
    },
  });
  const { server, base } = await startServer(harness);
  try {
    const created = await createExternalRun(base, 'wake-after-reconcile');
    await harness.waitForRunStarted(created.run_id);
    const attempt = (await harness.store.runCoordinator.getSnapshot(asRunId(created.run_id)))?.activeAttempt;
    assert.ok(attempt);
    const fence = await activeFence(harness.store, created.run_id);
    const observedId = asOperationId(`acp-observed:${'6'.repeat(16)}:call-wake`);
    const observedBase = {
      runId: asRunId(created.run_id),
      fence,
      attemptEpoch: fence.epoch,
      operationId: observedId,
      operationKey: 'acp:call-wake',
      canonicalInputDigest: '6'.repeat(64),
      providerIdentity: 'local-acp',
    };
    await harness.store.operations.recordObservedOperation({ ...observedBase, state: 'running' });
    const parked = await harness.store.operations.recordObservedOperation({
      ...observedBase,
      state: 'unknown',
    });
    assert.equal(parked.state, 'needs_reconciliation');
    const cases = await harness.store.operations.listReconciliationCases(created.run_id);
    assert.equal(cases.length, 1);
    assert.equal(cases[0]?.operationId, observedId);
    const caseId = cases[0]?.id;
    assert.ok(caseId);
    assert.equal(
      (await harness.store.runCoordinator.getRun(asRunId(created.run_id)))?.lifecycleState,
      'needs_reconciliation',
    );

    releaseFirstExecution?.();
    await waitForCondition(
      () => (harness.backend as unknown as {
        submissionDispatcher: { inFlight: Map<string, Promise<void>> };
      }).submissionDispatcher.inFlight.size === 0,
      'first dispatcher execution to settle',
    );
    assert.equal(harness.runPromptExecutionCount(), 1);

    const resolved = await postJson(
      base,
      runPath(created.run_id, `/reconciliation-cases/${encodeURIComponent(caseId)}/resolve`),
      {
        action: 'confirm_not_executed',
        expectedVersion: 1,
        evidence: {
          source: 'provider-control-plane',
          providerReceiptId: 'receipt:wake-resume-0001',
        },
      },
    );
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.data.operation.state, 'canceled');
    assert.equal(resolved.body.data.run.lifecycleState, 'queued');

    await waitForCondition(
      () => harness.runPromptExecutionCount() === 2,
      'dispatcher wake to resume execution',
    );
    await waitForCondition(
      async () => (
        (await harness.store.runCoordinator.getRun(asRunId(created.run_id)))?.lifecycleState
        === 'completed'
      ),
      'resumed Run completion',
    );
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'completed');
  } finally {
    releaseFirstExecution?.();
    harness.releaseAll();
    await tick();
    await server.stop();
    await harness.backend.close();
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});
