import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DesktopConnectConfig } from '@cc/superai-contracts';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { ExternalService } from '../../apps/daemon/src/runtime/external-service.js';
import { RequestValidationError } from '../../apps/daemon/src/runtime/request-validation.js';
import {
  asRunId,
  asPrincipalId,
  asSubmissionId,
  IdempotencyConflictError,
  LeaseLostError,
  RunConflictError,
  RunValidationError,
} from '../../apps/daemon/src/execution/run-contracts.js';

const PRINCIPAL_A = 'principal:external-managed-a';
const PRINCIPAL_B = 'principal:external-managed-b';
const PROJECT_ID = 'project-managed-4f1c';
const REQUEST_ID = 'request:7f4d3a0f-4f5a-4f9e-9a31-90c4e0a02c4b';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error('Timed out waiting for condition.');
}

async function waitForCanonicalCompletion(
  store: LocalCoreAcpStore,
  runId: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await store.runCoordinator.getRun(asRunId(runId));
    if (run?.lifecycleState === 'completed') return;
    await tick();
  }
  throw new Error(`Timed out waiting for canonical completion of ${runId}.`);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function insertToolOperation(
  dir: string,
  runId: string,
  attemptId: string,
  attemptEpoch: number,
  state: string,
  operationId: string,
): void {
  const db = new DatabaseSync(join(dir, 'runtime', 'local-core.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tool_operations (
        id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
        capability_id, schema_digest, policy_digest, effect_class,
        state, observation_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'input-digest', 'tool.bash', 'schema-digest', 'policy-digest',
        'non_idempotent_write', ?, 'managed', ?, ?)
    `).run(operationId, runId, attemptId, attemptEpoch, `op-${operationId}`, state, now, now);
  } finally {
    db.close();
  }
}

function createHarness(
  runPrompt?: (
    threadId: string,
    runId: string,
    store: LocalCoreAcpStore,
  ) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-external-'));
  const store = new LocalCoreAcpStore(dir);
  store.upsertModelProvider({
    id: 'provider-managed',
    name: 'Managed Provider',
    base_url: 'https://managed.ai/v1',
    api_key: 'provider-secret',
  });
  const executions: string[] = [];
  const runThreadMap = new Map<string, string>();
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap,
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: {
      createJob: async () => { throw new Error('unused'); },
      listJobsForThread: async () => [],
      deleteJob: async () => {},
    },
  });
  const originalRunPrompt = (backend as unknown as {
    runPrompt: (threadId: string, runId: string) => Promise<void>;
  }).runPrompt;
  (backend as unknown as {
    runPrompt: (threadId: string, runId: string) => Promise<void>;
  }).runPrompt = async (threadId, runId) => {
    executions.push(runId);
    if (runPrompt) {
      await runPrompt(threadId, runId, store);
      return;
    }
    store.appendRunFinalMessage(runId, threadId, 'Managed result');
    store.updateRun(runId, threadId, 'completed');
  };
  const configFor = (threadId: string, targetStore: LocalCoreAcpStore = store) => {
    const row = targetStore.getThreadRow(threadId);
    if (!row) throw new Error(`Missing thread ${threadId}`);
    const workspace = targetStore.getWorkspaceRegistryEntry(row.workspace_id);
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
    sendThreadMessage(threadId: string, content: string, options?: Record<string, unknown>) {
      return backend.sendThreadMessage(threadId, content, configFor(threadId), options as never);
    },
  };
  const service = new ExternalService(
    store,
    router as never,
    {
      readRuntimeConfig: async () => store.readRuntimeConfig(),
      saveRuntimeConfig: async (config: DesktopConnectConfig) => store.saveRuntimeConfig(config),
      executionLedgerMode: 'managed',
    },
    dir,
  );
  return {
    dir,
    store,
    backend,
    service,
    router,
    executions,
    runThreadMap,
    configFor,
    originalRunPrompt,
    async close() {
      await backend.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('managed external admission creates one canonical run and completes its event ledger', async () => {
  const harness = createHarness();
  try {
    const context = { principalId: PRINCIPAL_A };
    const input = {
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-managed',
      request_id: REQUEST_ID,
      prompt: 'Run the managed task',
      agent_type: 'pi',
      provider_id: 'provider-managed',
      runtime_env: { TRANSIENT_TOKEN: 'do-not-persist-7c9f' },
    };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => harness.service.createRun(input, context)),
    );
    const runIds = new Set(responses.map((response) => response.run_id));
    assert.equal(runIds.size, 1);
    const runId = responses[0].run_id;
    assert.match(runId, /^run:agentdock::/);
    assert.equal(responses[0].task_id !== undefined, true);
    assert.equal(responses[0].snapshot_url, `/api/local/v1/external/runs/${encodeURIComponent(runId)}/snapshot`);
    assert.equal(responses[0].events_url, `/api/local/v1/external/runs/${encodeURIComponent(runId)}/events`);

    await waitForCanonicalCompletion(harness.store, runId);

    const canonical = await harness.store.runCoordinator?.getRun(asRunId(runId));
    assert.ok(canonical);
    assert.equal(canonical.kind, 'external');
    assert.equal(canonical.lifecycleState, 'completed');
    assert.equal(canonical.principalId, PRINCIPAL_A);
    assert.equal(canonical.workspaceId, responses[0].workspace_id);
    assert.equal(harness.executions.filter((id) => id === runId).length, 1);

    const submission = harness.store.submissions.byRun(runId);
    assert.equal(submission?.status, 'completed');
    assert.equal(submission?.messageId !== undefined, true);
    assert.equal(submission?.taskId, responses[0].task_id);
    assert.match(submission?.requestId || '', /^external:[a-f0-9]{64}$/);

    const snapshot = await harness.service.getRunSnapshot(runId, context);
    assert.equal(snapshot.lifecycleState, 'completed');
    assert.equal(snapshot.continuity, 'complete');
    assert.equal(snapshot.recovery?.mode, 'managed');
    assert.equal(snapshot.recovery?.state, 'terminal');
    assert.equal(snapshot.lastEventSeq && snapshot.lastEventSeq >= 2, true);
    assert.equal(snapshot.eventsStartSeq, 1);

    const page = await harness.service.getRunEventPage(runId, context, 0, 100);
    assert.ok(page);
    const sequences = page.events.map((event) => event.seq);
    assert.deepEqual(sequences, sequences.map((_, index) => index + 1));
    assert.equal(page.hasMore, false);
    assert.equal(page.lastEventSeq, sequences.at(-1));
    assert.ok(page.events.some((event) => event.type === 'run.admitted'));
    assert.ok(page.events.some((event) => event.type === 'run.claimed'));
    assert.ok(page.events.some((event) => event.type === 'run.state_changed'));

    const afterFirst = await harness.service.getRunEventPage(runId, context, 1, 100);
    assert.ok(afterFirst);
    assert.equal(afterFirst.events[0]?.seq, 2);

    const db = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      const row = db.prepare('SELECT payload_json FROM thread_submissions WHERE run_id = ?').get(runId) as {
        payload_json: string;
      };
      assert.equal(row.payload_json.includes('do-not-persist-7c9f'), false);
      assert.equal(row.payload_json.includes('canonicalAdmission'), false);
      assert.match(row.payload_json, /"requiresRuntimeEnv":true/);
    } finally {
      db.close();
    }

    const retried = await harness.service.createRun(input, context);
    assert.equal(retried.run_id, runId);
    assert.equal(harness.executions.length, 1);
    assert.equal(
      harness.store.getThread(submission!.threadId, []).messages.filter((message) => message.role === 'user').length,
      1,
    );
    await assert.rejects(
      harness.service.createRun({ ...input, prompt: 'Different intent' }, context),
      IdempotencyConflictError,
    );
  } finally {
    await harness.close();
  }
});

test('managed external runs reject local slash commands without admitting a run', async () => {
  const harness = createHarness();
  try {
    await assert.rejects(
      harness.service.createRun({
        external_project_id: PROJECT_ID,
        external_thread_id: 'slash-thread',
        request_id: REQUEST_ID,
        prompt: '/new child thread',
        agent_type: 'pi',
        provider_id: 'provider-managed',
      }, { principalId: PRINCIPAL_A }),
      RequestValidationError,
    );
    assert.equal(harness.store.getExternalProject(PRINCIPAL_A, PROJECT_ID), undefined);
    assert.equal(harness.executions.length, 0);
  } finally {
    await harness.close();
  }
});

test('managed external admission enforces, normalizes and idempotently binds acceptance', async () => {
  const harness = createHarness(async (threadId, runId, store) => {
    const thread = store.getThreadRow(threadId);
    assert.ok(thread?.workspace_id);
    const workspace = store.getWorkspaceRegistryEntry(thread.workspace_id);
    assert.ok(workspace?.path);
    const version = await store.evidence.captureWorkspaceVersion({
      workspaceId: thread.workspace_id,
      rootPath: workspace.path,
      source: 'managed-external-acceptance-test',
      runId: asRunId(runId),
      threadId,
    });
    const artifact = await store.evidence.registerArtifact({
      buffer: `acceptance:${runId}`,
      source: 'test-artifact',
      workspaceId: thread.workspace_id,
      workspaceVersionId: version.id,
      runId: asRunId(runId),
      threadId,
    });
    await store.evidence.registerVerification({
      workspaceId: thread.workspace_id,
      workspaceVersionId: version.id,
      runId: asRunId(runId),
      threadId,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });
    store.appendRunFinalMessage(runId, threadId, 'Accepted managed result');
    store.updateRun(runId, threadId, 'completed');
  });
  try {
    const context = { principalId: PRINCIPAL_A };
    const baseInput = {
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-acceptance',
      request_id: REQUEST_ID,
      prompt: 'Run with acceptance evidence',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    };
    await assert.rejects(
      harness.service.createRun({
        ...baseInput,
        acceptance: { required_verifications: [] },
      }, context),
      RunValidationError,
    );
    assert.equal(harness.store.getExternalProject(PRINCIPAL_A, PROJECT_ID), undefined);

    const created = await harness.service.createRun({
      ...baseInput,
      acceptance: { required_verifications: [{ kind: 'test' }] },
    }, context);
    const replayed = await harness.service.createRun({
      ...baseInput,
      acceptance: { required_verifications: [{ kind: 'test', require_artifact: true }] },
    }, context);
    assert.equal(replayed.run_id, created.run_id);
    await waitForCanonicalCompletion(harness.store, created.run_id);
    const page = await harness.service.getRunEventPage(created.run_id, context, 0, 100);
    const completedEvent = page?.events.find((event) => (
      event.type === 'run.state_changed'
      && event.payload.toState === 'completed'
    ));
    const acceptanceEvidence = completedEvent?.payload.acceptanceEvidence as {
      status?: string;
      verifications?: Array<{ kind?: string }>;
    } | undefined;
    assert.equal(acceptanceEvidence?.status, 'passed');
    assert.equal(acceptanceEvidence?.verifications?.[0]?.kind, 'test');

    await assert.rejects(
      harness.service.createRun({
        ...baseInput,
        acceptance: { required_verifications: [{ kind: 'lint' }] },
      }, context),
      IdempotencyConflictError,
    );
    assert.equal(harness.executions.length, 1);
  } finally {
    await harness.close();
  }
});

test('managed run failure releases the attempt and records a terminal failed lifecycle', async () => {
  const harness = createHarness(async () => {
    throw new Error('managed runtime exploded');
  });
  try {
    const context = { principalId: PRINCIPAL_A };
    const created = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-failure',
      request_id: REQUEST_ID,
      prompt: 'Fail this managed task',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, context);
    await waitFor(() => harness.store.getRun(created.run_id)?.status === 'failed');
    const canonical = await harness.store.runCoordinator?.getRun(asRunId(created.run_id));
    assert.equal(canonical?.lifecycleState, 'failed');
    const snapshot = await harness.store.runCoordinator?.getSnapshot(asRunId(created.run_id));
    assert.equal(snapshot?.activeAttempt, undefined);
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'failed');
    const page = await harness.service.getRunEventPage(created.run_id, context, 0, 100);
    assert.ok(page?.events.some((event) => event.type === 'run.state_changed'
      && event.payload.toState === 'failed'));
  } finally {
    await harness.close();
  }
});

test('managed external runs isolate principals and reject cross-principal reads', async () => {
  const harness = createHarness();
  try {
    const created = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-shared',
      request_id: REQUEST_ID,
      prompt: 'Principal scoped work',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await waitForCanonicalCompletion(harness.store, created.run_id);

    const other = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-shared',
      request_id: REQUEST_ID,
      prompt: 'Principal scoped work',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_B });
    assert.notEqual(other.run_id, created.run_id);
    assert.notEqual(other.workspace_id, created.workspace_id);
    await waitForCanonicalCompletion(harness.store, other.run_id);

    await assert.rejects(
      harness.service.getRunSnapshot(created.run_id, { principalId: PRINCIPAL_B }),
      /different authenticated principal|not bound/,
    );
    await assert.rejects(
      harness.service.getRunEventPage(created.run_id, { principalId: PRINCIPAL_B }, 0, 10),
      /different authenticated principal|not bound/,
    );
  } finally {
    await harness.close();
  }
});

test('startup reconciliation parks active managed runs instead of replaying them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'managed-restart-'));
  const runId = asRunId('run:agentdock::9c0c0f15-3f28-4e3e-8cc9-5cf24f0a0cda:1790900000000');
  const submissionId = asSubmissionId('submission:0d5e2d7a-5d11-4de2-9f11-5e0a3e3fbd21');
  const store = new LocalCoreAcpStore(dir);
  const thread = store.createThread('workspace-restart', 'Restart recovery', 'localcore-acp');
  await store.managedRuns.admit({
    runId,
    submissionId,
    threadId: thread.id,
    requestId: 'external:restart-recovery',
    operationKind: 'message',
    runtimeType: 'localcore-acp',
    principalId: asPrincipalId('principal:external'),
    scope: 'workspace-restart',
    workspaceId: 'workspace-restart',
    payload: { input: { displayText: 'Recover me' }, isCommand: false },
    identity: { prompt: 'Recover me' },
  });
  const fence = await store.managedRuns.begin(runId, {
    runtimeType: 'localcore-acp',
    configDigest: 'config-digest',
    boundaryDigest: 'boundary-digest',
  });
  assert.ok(fence);
  assert.equal((await store.runCoordinator.getRun(runId))?.lifecycleState, 'running');
  store.close();

  const reopened = new LocalCoreAcpStore(dir);
  const backend = new LocalCoreAcpBackend({
    store: reopened,
    runThreadMap: new Map(),
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: {
      createJob: async () => { throw new Error('unused'); },
      listJobsForThread: async () => [],
      deleteJob: async () => {},
    },
  });
  try {
    await backend.resumePendingSubmissions(async () => ({
      workspaceId: 'workspace-restart',
      agentType: 'localcore-acp',
      command: 'unused',
      args: [],
      env: {},
      workDir: dir,
      model: '',
    }));
    const canonical = await reopened.runCoordinator.getRun(runId);
    assert.equal(canonical?.lifecycleState, 'needs_reconciliation');
    const snapshot = await reopened.runCoordinator.getSnapshot(runId);
    assert.equal(snapshot?.activeAttempt, undefined);
    assert.equal(reopened.submissions.byRun(runId)?.status, 'unknown');
    const page = await reopened.runCoordinator.readEvents({ runId, afterSeq: 0, limit: 100 });
    assert.ok(page?.events.some((event) => event.type === 'reconciliation.opened'));
    const cases = await reopened.operations.listReconciliationCases(runId);
    assert.equal(cases.length, 1);
    assert.equal(cases[0]?.state, 'open');
    assert.equal(cases[0]?.operationId, undefined);
    assert.equal(cases[0]?.version, 1);
    await assert.rejects(
      reopened.managedRuns.begin(runId, {
        runtimeType: 'localcore-acp',
        configDigest: 'config-digest',
        boundaryDigest: 'boundary-digest',
      }),
      (error: unknown) => error instanceof LeaseLostError && error.reason === 'run_state_not_claimable',
    );
  } finally {
    await backend.close();
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pending canonical recovery restores message and task attachment exactly once after a crash', async () => {
  const harness = createHarness();
  const dir = harness.dir;
  let originalClosed = false;
  let reopened: LocalCoreAcpStore | undefined;
  let reopenedBackend: LocalCoreAcpBackend | undefined;
  try {
    const originalSend = harness.router.sendThreadMessage.bind(harness.router);
    let injectedCrash = false;
    harness.router.sendThreadMessage = async (threadId, content, options) => {
      if (!injectedCrash) {
        injectedCrash = true;
        throw new Error('simulated crash after canonical admission');
      }
      return originalSend(threadId, content, options);
    };

    await assert.rejects(
      harness.service.createRun({
        external_project_id: PROJECT_ID,
        external_thread_id: 'external-thread-canonical-crash',
        request_id: REQUEST_ID,
        prompt: 'Recover canonical attachment after crash',
        agent_type: 'pi',
        provider_id: 'provider-managed',
      }, { principalId: PRINCIPAL_A }),
      /simulated crash after canonical admission/,
    );
    const pending = harness.store.submissions.listPending()[0];
    assert.ok(pending);
    assert.equal(pending.messageId, undefined);
    assert.equal(pending.taskId, undefined);
    assert.equal(harness.store.getAgentTaskByRunId(pending.runId), undefined);
    assert.equal(harness.executions.length, 0);

    await harness.backend.close();
    harness.store.close();
    originalClosed = true;

    reopened = new LocalCoreAcpStore(dir);
    reopenedBackend = new LocalCoreAcpBackend({
      store: reopened,
      runThreadMap: new Map(),
      emitBridge: () => {},
      eventBus: { emit: () => {}, on: () => () => {} },
      scheduler: {
        createJob: async () => { throw new Error('unused'); },
        listJobsForThread: async () => [],
        deleteJob: async () => {},
      },
    });
    const resumedRuns: string[] = [];
    (reopenedBackend as unknown as {
      runPrompt: (threadId: string, runId: string) => Promise<void>;
    }).runPrompt = async (threadId, runId) => {
      resumedRuns.push(runId);
      reopened!.appendRunFinalMessage(runId, threadId, 'Recovered managed result');
      reopened!.updateRun(runId, threadId, 'completed');
    };

    await reopenedBackend.resumePendingSubmissions(async (threadId) => (
      harness.configFor(threadId, reopened!)
    ));
    await waitForCanonicalCompletion(reopened!, pending.runId);

    const recovered = reopened.submissions.byRun(pending.runId);
    const task = reopened.getAgentTaskByRunId(pending.runId);
    const canonical = await reopened.runCoordinator.getRun(asRunId(pending.runId));
    assert.deepEqual(resumedRuns, [pending.runId]);
    assert.equal(canonical?.lifecycleState, 'completed');
    assert.equal(recovered?.status, 'completed');
    assert.equal(recovered?.messageId !== undefined, true);
    assert.equal(recovered?.taskId, task?.taskId);
    assert.equal(task?.runId, pending.runId);
    const userMessages = reopened.getThread(pending.threadId, [])
      .messages.filter((message) => message.role === 'user');
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0]?.content, 'Recover canonical attachment after crash');
    assert.equal(reopened.listAgentTasks({}).tasks.filter((item) => item.runId === pending.runId).length, 1);
  } finally {
    await reopenedBackend?.close();
    reopened?.close();
    if (!originalClosed) {
      await harness.backend.close();
      harness.store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('managed pending interruption persists canonical cancellation across restart', async () => {
  const harness = createHarness(async () => {
    throw new Error('cancelled pending run must never execute');
  });
  const dir = harness.dir;
  let originalClosed = false;
  let reopened: LocalCoreAcpStore | undefined;
  try {
    const created = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-pending-cancel',
      request_id: REQUEST_ID,
      prompt: 'Cancel before execution starts',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'pending');

    await harness.backend.interruptRun(created.run_id);
    const canonical = await harness.store.runCoordinator.getRun(asRunId(created.run_id));
    assert.equal(canonical?.lifecycleState, 'canceled');
    assert.ok(canonical?.cancelRequestedAt);
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'interrupted');
    await tick();
    assert.equal(harness.executions.length, 0);

    await harness.backend.close();
    harness.store.close();
    originalClosed = true;
    reopened = new LocalCoreAcpStore(dir);
    const persisted = await reopened.runCoordinator.getRun(asRunId(created.run_id));
    assert.equal(persisted?.lifecycleState, 'canceled');
    assert.equal(persisted?.cancelRequestedAt, canonical?.cancelRequestedAt);
  } finally {
    reopened?.close();
    if (!originalClosed) {
      await harness.backend.close();
      harness.store.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('managed running interruption stops locally and records canonical cancellation', async () => {
  const started = deferred();
  let release!: () => void;
  const harness = createHarness(async (threadId, runId) => {
    harness.runThreadMap.set(runId, threadId);
    started.resolve();
    await new Promise<void>((resolve) => { release = resolve; });
    if (harness.store.getRun(runId)?.status === 'interrupted') return;
    harness.store.appendRunFinalMessage(runId, threadId, 'Managed result');
    harness.store.updateRun(runId, threadId, 'completed');
  });
  try {
    const created = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-running-cancel',
      request_id: REQUEST_ID,
      prompt: 'Cancel a running managed run',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await started.promise;
    await harness.backend.interruptRun(created.run_id);

    const canonical = await harness.store.runCoordinator.getRun(asRunId(created.run_id));
    assert.equal(canonical?.lifecycleState, 'canceled');
    assert.ok(canonical?.cancelRequestedAt);
    assert.equal(harness.store.getRun(created.run_id)?.status, 'interrupted');
    release();
    await tick();
    await tick();
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'interrupted');
    assert.equal(harness.executions.filter((runId) => runId === created.run_id).length, 1);
  } finally {
    release?.();
    await harness.close();
  }
});

test('running managed cancellation retains cancel_requested across an operation barrier and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'managed-cancel-barrier-'));
  const store = new LocalCoreAcpStore(dir);
  store.upsertModelProvider({
    id: 'provider-managed',
    name: 'Managed Provider',
    base_url: 'https://managed.ai/v1',
    api_key: 'provider-secret',
  });
  const runThreadMap = new Map<string, string>();
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap,
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: {
      createJob: async () => { throw new Error('unused'); },
      listJobsForThread: async () => [],
      deleteJob: async () => {},
    },
  });
  const configFor = (threadId: string, targetStore: LocalCoreAcpStore = store) => {
    const row = targetStore.getThreadRow(threadId);
    if (!row) throw new Error(`Missing thread ${threadId}`);
    const workspace = targetStore.getWorkspaceRegistryEntry(row.workspace_id);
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
    sendThreadMessage(threadId: string, content: string, options?: Record<string, unknown>) {
      return backend.sendThreadMessage(threadId, content, configFor(threadId), options as never);
    },
  };
  const service = new ExternalService(
    store,
    router as never,
    {
      readRuntimeConfig: async () => store.readRuntimeConfig(),
      saveRuntimeConfig: async (config: DesktopConnectConfig) => store.saveRuntimeConfig(config),
      executionLedgerMode: 'managed',
    },
    dir,
  );
  const started = deferred();
  let release!: () => void;
  (backend as unknown as {
    runPrompt: (threadId: string, runId: string) => Promise<void>;
  }).runPrompt = async (threadId, runId) => {
    runThreadMap.set(runId, threadId);
    started.resolve();
    await new Promise<void>((resolve) => { release = resolve; });
  };
  try {
    const created = await service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-run-cancel-barrier',
      request_id: REQUEST_ID,
      prompt: 'Retain cancellation while an operation is unresolved',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await started.promise;
    const snapshot = await store.runCoordinator.getSnapshot(asRunId(created.run_id));
    assert.ok(snapshot?.activeAttempt);
    const operationId = 'operation:00000000-0000-4000-8000-0000000009a1';
    insertToolOperation(
      dir,
      created.run_id,
      snapshot.activeAttempt.id,
      snapshot.activeAttempt.epoch,
      'running',
      operationId,
    );

    await backend.interruptRun(created.run_id);
    const cancelRequested = await store.runCoordinator.getRun(asRunId(created.run_id));
    assert.equal(cancelRequested?.lifecycleState, 'cancel_requested');
    assert.ok(cancelRequested?.cancelRequestedAt);
    assert.equal(store.getRun(created.run_id)?.status, 'interrupted');

    release();
    await tick();
    await tick();
    const afterBarrier = await store.runCoordinator.getRun(asRunId(created.run_id));
    assert.equal(afterBarrier?.lifecycleState, 'cancel_requested');
    assert.equal(afterBarrier?.cancelRequestedAt, cancelRequested?.cancelRequestedAt);
    assert.equal(store.submissions.byRun(created.run_id)?.status, 'interrupted');

    // Simulate a crash-restart: reopen the persisted database without graceful
    // backend shutdown, which would park the Run as needs_reconciliation.
    const reopened = new LocalCoreAcpStore(dir);
    try {
      const persisted = await reopened.runCoordinator.getRun(asRunId(created.run_id));
      assert.equal(persisted?.lifecycleState, 'cancel_requested');
      assert.equal(persisted?.cancelRequestedAt, cancelRequested?.cancelRequestedAt);
      const reconciled = await reopened.managedRuns.reconcileInterruptedRuns();
      assert.equal(reconciled, 1);
      const parked = await reopened.runCoordinator.getRun(asRunId(created.run_id));
      assert.equal(parked?.lifecycleState, 'needs_reconciliation');
      assert.equal(parked?.cancelRequestedAt, cancelRequested?.cancelRequestedAt);
    } finally {
      reopened.close();
    }
  } finally {
    release?.();
    try { await backend.close(); } catch { /* already closed after persistence check */ }
    try { store.close(); } catch { /* already closed after persistence check */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('managed run continuity reports gaps for deleted or pruned event history', async () => {
  const harness = createHarness();
  try {
    const first = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-continuity-gap',
      request_id: REQUEST_ID,
      prompt: 'First continuity run',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await waitForCanonicalCompletion(harness.store, first.run_id);
    const complete = await harness.service.getRunSnapshot(first.run_id, { principalId: PRINCIPAL_A });
    assert.equal(complete.continuity, 'complete');

    const db = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db.prepare('DELETE FROM run_events WHERE run_id = ? AND seq = 2').run(first.run_id);
    } finally {
      db.close();
    }
    const gapped = await harness.service.getRunSnapshot(first.run_id, { principalId: PRINCIPAL_A });
    assert.equal(gapped.eventsStartSeq, 1);
    assert.equal(gapped.continuity, 'gap');

    const second = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-continuity-pruned',
      request_id: `${REQUEST_ID}:2`,
      prompt: 'Second continuity run',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await waitForCanonicalCompletion(harness.store, second.run_id);
    const db2 = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db2.prepare('DELETE FROM run_events WHERE run_id = ? AND seq <= 1').run(second.run_id);
    } finally {
      db2.close();
    }
    const pruned = await harness.service.getRunSnapshot(second.run_id, { principalId: PRINCIPAL_A });
    assert.equal(pruned.eventsStartSeq, 2);
    assert.equal(pruned.continuity, 'gap');

    const db3 = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db3.prepare('DELETE FROM run_events WHERE run_id = ?').run(second.run_id);
    } finally {
      db3.close();
    }
    const fullyPruned = await harness.service.getRunSnapshot(second.run_id, { principalId: PRINCIPAL_A });
    assert.equal(fullyPruned.lastEventSeq, 0);
    assert.equal(fullyPruned.continuity, 'gap');

    const db4 = new DatabaseSync(join(harness.dir, 'runtime', 'local-core.db'));
    try {
      db4.prepare('DELETE FROM runs WHERE id = ?').run(first.run_id);
    } finally {
      db4.close();
    }
    const unavailable = await harness.service.getRunSnapshot(first.run_id, { principalId: PRINCIPAL_A });
    assert.equal(unavailable.continuity, 'unavailable');
    assert.equal(unavailable.recovery?.state, 'unavailable');
  } finally {
    await harness.close();
  }
});

test('dispatcher never re-drains a managed submission after execution has started', async () => {
  let calls = 0;
  const harness = createHarness(async () => {
    calls += 1;
    throw new RunConflictError(
      'RUN_CONFLICT_AFTER_START',
      'simulated post-start conflict after side effects',
    );
  });
  try {
    const created = await harness.service.createRun({
      external_project_id: PROJECT_ID,
      external_thread_id: 'external-thread-post-start-failure',
      request_id: REQUEST_ID,
      prompt: 'Do not replay after execution started',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }, { principalId: PRINCIPAL_A });
    await waitFor(() => calls === 1);
    await tick();
    await tick();

    const submission = harness.store.submissions.byRun(created.run_id);
    assert.equal(submission?.status, 'unknown');
    assert.equal(harness.store.submissions.listPending().some((item) => item.runId === created.run_id), false);
    const firstExecutionCount = harness.executions.filter((runId) => runId === created.run_id).length;
    assert.equal(firstExecutionCount, 1);

    await harness.backend.resumePendingSubmissions(async (threadId) => harness.configFor(threadId));
    await tick();
    await tick();
    assert.equal(harness.executions.filter((runId) => runId === created.run_id).length, firstExecutionCount);
    assert.equal(harness.store.submissions.byRun(created.run_id)?.status, 'unknown');
  } finally {
    await harness.close();
  }
});
