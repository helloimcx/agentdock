import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { settleManagedRunEnd } from '../../apps/daemon/src/acp/local-core-acp-run-projection.js';
import { asOperationId, asPrincipalId, asRunId, asSubmissionId } from '../../apps/daemon/src/execution/run-contracts.js';

const WORKSPACE_ID = 'agentdock';
const CALL_ID = 'call:terminal:00000000-0000-4000-8000-000000000501';
const TOOL_PARAMS = { command: 'ls -la' };
const PERMISSION_OPTIONS = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createSession(threadId: string, runId: string, agentType = 'claudecode') {
  return {
    threadId,
    bridgeSessionKey: `session:${threadId}`,
    child: { stdin: { writable: true }, killed: false, kill: () => {} },
    pending: new Map(),
    closed: false,
    closeReason: null,
    sessionId: `acp-${runId}`,
    supportsLoad: false,
    workspaceId: WORKSPACE_ID,
    currentRunId: runId,
    loadReplayMode: false,
    currentTurn: {
      runId,
      startedAtIso: new Date().toISOString(),
      replyCtx: runId,
      previewHandle: `preview-${runId}`,
      thoughtPreviewHandle: `thought-${runId}`,
      thoughtMessageId: `${runId}-thought-1`,
      agentType,
      assistantText: '',
      rawAssistantText: '',
      thoughtText: '',
      typingStarted: true,
      previewStarted: false,
      thoughtPreviewStarted: false,
      pendingToolCalls: {},
      pendingToolCallOrder: [],
      toolCallSequence: 0,
      toolObservations: [],
      permission: null,
    },
    pendingPermissionByRun: new Map(),
    schedulerJobCreatedByRun: new Map(),
    pendingRawAssistantProgressChunks: [],
    evictedRawAssistantProgressChunks: new Set(),
    promptPromise: null,
    launchPermissionMode: '',
    requestId: 1,
  } as any;
}

async function createHarness(agentMode = 'default') {
  const dir = mkdtempSync(join(tmpdir(), 'managed-acp-ops-'));
  const store = new LocalCoreAcpStore(dir);
  const thread = store.createThread(WORKSPACE_ID, 'Managed ACP tool operations', 'claudecode', agentMode);
  const bridgeEvents: any[] = [];
  const sent: Array<{ session: any; payload: any }> = [];
  const runThreadMap = new Map<string, string>();
  let onSendRaw: ((session: any, payload: any) => void) | undefined;
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap,
    emitBridge: (event: any) => bridgeEvents.push(event),
    eventBus: { emit: () => {}, on: () => () => {} },
    scheduler: {
      createJob: async () => { throw new Error('not used'); },
      listJobsForThread: async () => [],
      deleteJob: async () => {},
    },
  } as any);
  (backend as any).transport.sendRaw = (session: any, payload: any) => {
    if (session.closed || !session.child.stdin.writable) return false;
    sent.push({ session, payload });
    onSendRaw?.(session, payload);
    return true;
  };
  const cleanup = async () => {
    await backend.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, thread, backend, runThreadMap, bridgeEvents, sent, cleanup, setOnSendRaw: (fn?: (session: any, payload: any) => void) => { onSendRaw = fn; } };
}

async function beginManagedRun(harness: Harness) {
  const runId = asRunId(`run:${WORKSPACE_ID}::${randomUUID()}:${Date.now()}`);
  await harness.store.managedRuns.admit({
    runId,
    submissionId: asSubmissionId(`submission:${randomUUID()}`),
    threadId: harness.thread.id,
    requestId: `request:${randomUUID()}`,
    operationKind: 'message',
    runtimeType: 'claudecode',
    payload: { prompt: 'Run a managed tool call' },
    kind: 'interactive',
  });
  const fence = await harness.store.managedRuns.begin(runId, {
    runtimeType: 'claudecode',
    configDigest: 'config:sha256:1111111111111111',
    boundaryDigest: 'boundary:sha256:2222222222222222',
  });
  assert.ok(fence, 'managed run should begin with a fence');
  const session = createSession(harness.thread.id, runId);
  (harness.backend as any).sessionCoordinator.getSession = () => session;
  (harness.backend as any).sessionCoordinator.sessions.set(harness.thread.id, session);
  harness.runThreadMap.set(runId, harness.thread.id);
  return { runId, fence: fence!, session };
}

function startToolCallAndPermission(harness: Harness, session: any, requestId = 501) {
  (harness.backend as any).handleAgentNotification(session, {
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: CALL_ID,
        title: 'Terminal',
        name: 'terminal',
        input: TOOL_PARAMS,
      },
    },
  });
  (harness.backend as any).handleAgentRequest(session, {
    method: 'session/request_permission',
    id: requestId,
    params: {
      toolCall: { toolCallId: CALL_ID, title: 'Terminal', name: 'terminal', input: TOOL_PARAMS },
      options: PERMISSION_OPTIONS,
    },
  });
}

function managedOperations(store: LocalCoreAcpStore, runId: string) {
  return store.operations.listOperationsSync(runId).filter((operation) => operation.observationMode === 'managed');
}

test('explicit ACP permission persists managed Operation intent before card and dispatch', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);

    const pending = await waitFor(
      () => session.pendingPermissionByRun.get(runId),
      'managed permission card',
    );
    assert.ok(pending.approvalId, 'managed permission must bind an approval id');
    const operations = managedOperations(harness.store, runId);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.state, 'waiting_approval');
    assert.equal(operations[0]?.approvalId, pending.approvalId);
    assert.equal(harness.store.getApprovalRequest(pending.approvalId)?.status, 'pending');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'waiting_approval');
    assert.equal(harness.sent.length, 0, 'no transport response may be released before a decision');
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 1);

    const releaseSnapshots: Array<{ state?: string; approvalStatus?: string }> = [];
    harness.setOnSendRaw(() => {
      const operation = managedOperations(harness.store, runId)[0];
      releaseSnapshots.push({
        state: operation?.state,
        approvalStatus: harness.store.getApprovalRequest(pending.approvalId!)?.status,
      });
    });
    const result = await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    assert.equal(result.runId, runId);
    assert.deepEqual(releaseSnapshots, [{ state: 'dispatching', approvalStatus: 'approved' }]);
    assert.equal(harness.sent.length, 1);
    assert.deepEqual((harness.sent[0]!.payload as any).result.outcome, { outcome: 'selected', optionId: 'allow-once' });
    assert.equal(session.pendingPermissionByRun.size, 0);

    const running = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'running'),
      'running managed operation',
    );
    assert.ok(running.executionId, 'dispatched operation must carry an execution id');

    (harness.backend as any).handleAgentNotification(session, {
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: CALL_ID,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
        },
      },
    });
    const completed = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'completed'),
      'completed managed operation',
    );
    assert.equal(completed.id, running.id);
    assert.equal((await harness.store.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, true);
  } finally {
    await harness.cleanup();
  }
});

test('managed permission fails closed without card when call id or normalized parameters are missing or mismatched', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    (harness.backend as any).handleAgentRequest(session, {
      method: 'session/request_permission',
      id: 601,
      params: {
        toolCall: { title: 'Terminal', name: 'terminal', input: TOOL_PARAMS },
        options: PERMISSION_OPTIONS,
      },
    });
    assert.deepEqual((harness.sent[0]!.payload as any).result.outcome, { outcome: 'cancelled' });
    assert.equal(managedOperations(harness.store, runId).length, 0);
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 0);
    assert.equal(session.pendingPermissionByRun.size, 0);

    (harness.backend as any).handleAgentNotification(session, {
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: CALL_ID,
          title: 'Terminal',
          name: 'terminal',
          input: TOOL_PARAMS,
        },
      },
    });
    (harness.backend as any).handleAgentRequest(session, {
      method: 'session/request_permission',
      id: 602,
      params: {
        toolCall: { toolCallId: CALL_ID, title: 'Terminal', name: 'terminal', input: { command: 'rm -rf /' } },
        options: PERMISSION_OPTIONS,
      },
    });
    assert.deepEqual((harness.sent[1]!.payload as any).result.outcome, { outcome: 'cancelled' });
    assert.equal(managedOperations(harness.store, runId).length, 0);
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('unconfirmed managed tool outcome parks for reconciliation and blocks terminal success until reconciled', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    const running = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'running'),
      'running managed operation',
    );
    assert.ok(pending.approvalId);

    (harness.backend as any).handleAgentNotification(session, {
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: CALL_ID,
          status: 'cancelled',
          content: [{ type: 'content', content: { type: 'text', text: 'canceled' } }],
        },
      },
    });
    const parked = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'needs_reconciliation'),
      'parked managed operation',
    );
    assert.equal(parked.id, running.id);
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'needs_reconciliation');
    const barrier = await harness.store.operations.coordinator.getTurnBarrier(asRunId(runId));
    assert.equal(barrier.allowed, false);
    const unknownAudit = harness.store.listAuditEvents({ type: 'permission.changed' });
    assert.ok(unknownAudit.events.some((event) => event.metadata?.requiresReconciliation === true));

    const settledBlocked = await settleManagedRunEnd({
      store: harness.store,
      managedOperations: (harness.backend as any).managedOperations,
      runId,
      reason: 'acp_prompt_finished',
    });
    assert.equal(settledBlocked, true, 'active unknown operation must block terminal run success');

    const cases = await harness.store.operations.listReconciliationCases(runId);
    assert.equal(cases.length, 1);
    await harness.store.operations.coordinator.reconcile({
      kind: 'confirm_not_executed',
      caseId: cases[0]!.id,
      expectedVersion: cases[0]!.version,
      operator: asPrincipalId('principal:operator'),
      evidence: { source: 'provider-control-plane', receiptId: 'receipt:manual-0001' },
    });
    assert.equal(managedOperations(harness.store, runId)[0]?.state, 'canceled');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'queued');
    assert.equal((await harness.store.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, true);
  } finally {
    await harness.cleanup();
  }
});

test('concurrent managed approval decisions release the transport at most once', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');

    const outcomes = await Promise.allSettled([
      harness.backend.sendThreadAction(harness.thread.id, 'allow', undefined, { requestId: `request:${randomUUID()}` }),
      harness.backend.sendThreadAction(harness.thread.id, 'allow', undefined, { requestId: `request:${randomUUID()}` }),
    ]);
    assert.equal(outcomes.filter((entry) => entry.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((entry) => entry.status === 'rejected').length, 1);
    assert.equal(harness.sent.length, 1, 'only the winning decision may release the ACP transport');
    assert.equal((await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'running'),
      'running managed operation',
    )).state, 'running');
  } finally {
    await harness.cleanup();
  }
});

test('cancel while waiting approval terminalizes undispatched operation with fence and audit', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);

    const interrupted = await harness.backend.interruptRun(runId);
    assert.equal(interrupted.interrupted, true);
    const operation = managedOperations(harness.store, runId)[0];
    assert.equal(operation?.state, 'canceled');
    assert.equal(harness.store.getApprovalRequest(pending.approvalId)?.status, 'cancelled');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'canceled');
    assert.equal(session.pendingPermissionByRun.size, 0);
    assert.equal(harness.sent.some(({ payload }) => (payload as any).result?.outcome?.outcome === 'selected'), false);
    assert.ok(harness.sent.some(({ payload }) => (payload as any).method === 'session/cancel'));
    const auditEvents = harness.store.listAuditEvents({ type: 'approval.resolved' });
    assert.ok(auditEvents.events.some((event) => event.approvalId === pending.approvalId));
  } finally {
    await harness.cleanup();
  }
});

test('approval resume failure aborts without releasing the transport', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);
    (harness.store.managedRuns as any).fences.delete(runId);

    await assert.rejects(
      () => harness.backend.sendThreadAction(harness.thread.id, 'allow'),
      /no longer owns the fence|did not release the transport/,
    );
    assert.equal(
      harness.sent.some(({ payload }) => (payload as any).result?.outcome?.outcome === 'selected'),
      false,
      'resume failure must never release an allow decision to the transport',
    );
    assert.equal(managedOperations(harness.store, runId)[0]?.state, 'canceled');
    assert.equal(session.pendingPermissionByRun.size, 0);
  } finally {
    await harness.cleanup();
  }
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function pauseDecisionResolution(store: LocalCoreAcpStore) {
  const original = store.operations.resolveApprovalRequestAuthoritative
    .bind(store.operations);
  const entered = createDeferred<void>();
  const gate = createDeferred<void>();
  let calls = 0;
  (store.operations as any).resolveApprovalRequestAuthoritative = async (approvalId: string, input: any) => {
    calls += 1;
    entered.resolve();
    await gate.promise;
    return original(approvalId, input);
  };
  return {
    entered: entered.promise,
    release: () => gate.resolve(),
    calls: () => calls,
  };
}

test('interrupt racing an in-flight approval decision fails closed without releasing the transport', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);
    const paused = await pauseDecisionResolution(harness.store);

    const decision = harness.backend.sendThreadAction(harness.thread.id, 'allow');
    await paused.entered;
    const interrupt = harness.backend.interruptRun(runId);
    await waitFor(
      async () => (
        (await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState === 'cancel_requested'
          ? true
          : undefined
      ),
      'cancel_requested run lifecycle',
    );
    paused.release();

    await assert.rejects(decision, /did not release the transport|no longer|cancel|cannot dispatch|invalid/i);
    const interrupted = await interrupt;
    assert.equal(interrupted.interrupted, true);
    assert.equal(paused.calls(), 1);
    assert.equal(
      harness.sent.some(({ payload }) => (payload as any).result?.outcome?.outcome === 'selected'),
      false,
      'a decision that lost the cancellation race must never release the transport',
    );
    assert.equal(managedOperations(harness.store, runId)[0]?.state, 'canceled');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'canceled');
    assert.equal(session.pendingPermissionByRun.size, 0);
    const audit = harness.store.listAuditEvents({ type: 'approval.resolved' });
    assert.ok(audit.events.some((event) => (
      event.approvalId === pending.approvalId && event.metadata?.undispatched === true
    )));
  } finally {
    await harness.cleanup();
  }
});

test('fence loss during an in-flight approval decision aborts without releasing the transport', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);
    const paused = await pauseDecisionResolution(harness.store);

    const decision = harness.backend.sendThreadAction(harness.thread.id, 'allow');
    await paused.entered;
    (harness.store.managedRuns as any).fences.delete(runId);
    paused.release();

    await assert.rejects(decision, /no longer owns the fence|did not release the transport/);
    assert.equal(
      harness.sent.some(({ payload }) => (payload as any).result?.outcome?.outcome === 'selected'),
      false,
      'fence loss must never release an allow decision to the transport',
    );
    assert.equal(managedOperations(harness.store, runId)[0]?.state, 'canceled');
    assert.equal(session.pendingPermissionByRun.size, 0);
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'waiting_approval');
  } finally {
    await harness.cleanup();
  }
});

test('transport close racing an in-flight approval decision never releases the transport', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);
    const paused = await pauseDecisionResolution(harness.store);

    const decision = harness.backend.sendThreadAction(harness.thread.id, 'allow');
    await paused.entered;
    const closed = (harness.backend as any).sessionCoordinator.handleTransportSessionClosed(
      session,
      new Error('runtime exited'),
    );
    await waitFor(() => (session.closed ? true : undefined), 'session closed');
    paused.release();

    await assert.rejects(decision, /did not release the transport|no longer|closed/);
    await closed;
    assert.equal(harness.sent.length, 0, 'closed session must never receive an approval release');
    const operation = managedOperations(harness.store, runId)[0];
    assert.ok(
      operation && ['failed', 'canceled'].includes(operation.state),
      `operation should be terminal, got ${operation?.state}`,
    );
    assert.equal(operation.state, 'failed');
    assert.equal(harness.store.getRun(runId)?.status, 'failed');
    assert.equal(session.pendingPermissionByRun.size, 0);
  } finally {
    await harness.cleanup();
  }
});

test('transport disconnect while a managed tool is running parks unknown instead of failed or canceled', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'running'),
      'running managed operation',
    );

    await (harness.backend as any).sessionCoordinator.handleTransportSessionClosed(
      session,
      new Error('runtime exited'),
    );
    const parked = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'needs_reconciliation'),
      'parked managed operation',
    );
    assert.equal(parked.state, 'needs_reconciliation');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'needs_reconciliation');
    assert.equal(harness.store.getRun(runId)?.status, 'interrupted');
    assert.equal((await harness.store.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, false);
  } finally {
    await harness.cleanup();
  }
});

test('restart recovery keeps a running managed operation and run barrier until reconciled', async () => {
  const harness = await createHarness();
  let secondStore: LocalCoreAcpStore | undefined;
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    const running = await waitFor(
      () => managedOperations(harness.store, runId).find((operation) => operation.state === 'running'),
      'running managed operation',
    );
    assert.ok(running.executionId);
    harness.store.close();

    secondStore = new LocalCoreAcpStore(harness.dir);
    const recovery = await secondStore.operations.coordinator.recoverAfterRestart();
    assert.equal(recovery.operations.length, 1);
    assert.equal(recovery.cases.length, 1);
    assert.equal(recovery.operations[0]?.state, 'needs_reconciliation');
    assert.equal(recovery.cases[0]?.state, 'open');
    await secondStore.managedRuns.reconcileInterruptedRuns();
    assert.equal((await secondStore.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'needs_reconciliation');
    assert.equal((await secondStore.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, false);

    const resolved = await secondStore.operations.coordinator.reconcile({
      kind: 'confirm_not_executed',
      caseId: recovery.cases[0]!.id,
      expectedVersion: recovery.cases[0]!.version,
      operator: asPrincipalId('principal:system-recovery'),
      evidence: { source: 'provider-control-plane', receiptId: 'receipt:restart-0001' },
    });
    assert.equal(resolved.operation?.state, 'canceled');
    assert.equal(resolved.run?.lifecycleState, 'queued');
    assert.equal((await secondStore.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, true);
  } finally {
    secondStore?.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('bypassPermissions auto-approval stays observed-only and never creates a managed operation or approval', async () => {
  const harness = await createHarness('bypassPermissions');
  try {
    const { runId, session } = await beginManagedRun(harness);
    session.launchPermissionMode = 'bypassPermissions';
    startToolCallAndPermission(harness, session);
    await waitFor(
      () => harness.sent.find(({ payload }) => (payload as any).id === 501),
      'auto-approved permission response',
    );
    const autoResponse = harness.sent.find(({ payload }) => (payload as any).id === 501)!;
    assert.deepEqual((autoResponse.payload as any).result.outcome, { outcome: 'selected', optionId: 'allow-always' });
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 0);
    assert.equal(session.pendingPermissionByRun.size, 0);
    assert.equal(managedOperations(harness.store, runId).length, 0);
    assert.equal(harness.store.listRunApprovals(harness.thread.id, runId).length, 0);
    const observed = await waitFor(
      () => harness.store.operations.listOperationsSync(runId).find((operation) => operation.observationMode === 'observed'),
      'observed tool operation',
    );
    assert.equal(observed.state, 'running');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'running');
    assert.equal(harness.store.getThreadExecutionSnapshot(harness.thread.id).capabilities.toolReplaySafe, false);
  } finally {
    await harness.cleanup();
  }
});

test('remembered allow-all auto-approval stays observed-only on managed runs', async () => {
  const harness = await createHarness();
  try {
    (harness.backend as any).threadAllowAll.add(harness.thread.id);
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const autoResponse = await waitFor(
      () => harness.sent.find(({ payload }) => (payload as any).id === 501),
      'remembered allow-all permission response',
    );
    assert.deepEqual((autoResponse.payload as any).result.outcome, { outcome: 'selected', optionId: 'allow-always' });
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 0);
    assert.equal(session.pendingPermissionByRun.size, 0);
    assert.equal(managedOperations(harness.store, runId).length, 0);
    assert.equal(harness.store.listRunApprovals(harness.thread.id, runId).length, 0);
    const observed = await waitFor(
      () => harness.store.operations.listOperationsSync(runId).find((operation) => operation.observationMode === 'observed'),
      'observed tool operation',
    );
    assert.equal(observed.state, 'running');
    assert.equal((await harness.store.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'running');
    assert.equal(harness.store.getThreadExecutionSnapshot(harness.thread.id).capabilities.toolReplaySafe, false);
  } finally {
    await harness.cleanup();
  }
});

test('restart cancels undispatched waiting_approval and accepted operations and abandons their batches', async () => {
  const harness = await createHarness();
  let secondStore: LocalCoreAcpStore | undefined;
  try {
    const { runId, session } = await beginManagedRun(harness);
    startToolCallAndPermission(harness, session);
    const pending = await waitFor(() => session.pendingPermissionByRun.get(runId), 'managed permission card');
    assert.ok(pending.approvalId);
    assert.equal(managedOperations(harness.store, runId)[0]?.state, 'waiting_approval');

    const acceptedThread = harness.store.createThread(WORKSPACE_ID, 'Restart accepted approval', 'claudecode', 'default');
    const acceptedRunId = asRunId(`run:${WORKSPACE_ID}::${randomUUID()}:${Date.now()}`);
    await harness.store.managedRuns.admit({
      runId: acceptedRunId,
      submissionId: asSubmissionId(`submission:${randomUUID()}`),
      threadId: acceptedThread.id,
      requestId: `request:${randomUUID()}`,
      operationKind: 'message',
      runtimeType: 'claudecode',
      payload: { prompt: 'Accepted approval before restart' },
      kind: 'interactive',
    });
    const acceptedFence = await harness.store.managedRuns.begin(acceptedRunId, {
      runtimeType: 'claudecode',
      configDigest: 'config:sha256:1111111111111111',
      boundaryDigest: 'boundary:sha256:2222222222222222',
    });
    assert.ok(acceptedFence);
    const acceptedOperationId = asOperationId(`operation:acp-tool:restart-accepted:${randomUUID()}`);
    const acceptedApprovalId = `approval:${randomUUID()}`;
    const committed = await harness.store.operations.coordinator.commitBatch({
      fence: acceptedFence!,
      batchKey: `acp:restart-accepted:${randomUUID()}`,
      operations: [{
        operationId: acceptedOperationId,
        operationKey: `acp:restart-accepted:${randomUUID()}`,
        capabilityId: 'acp.permissioned_tool',
        input: { toolCallId: `call:terminal:${randomUUID()}`, toolName: 'terminal', parameters: { command: 'echo accepted' } },
        approvalId: acceptedApprovalId,
        approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    assert.equal(committed.operations[0]?.state, 'waiting_approval');
    const accepted = await harness.store.operations.coordinator.resolveApproval({
      approvalId: acceptedApprovalId,
      decision: 'approved',
      resolvedBy: asPrincipalId('principal:operator'),
    });
    assert.equal(accepted.operation?.state, 'accepted');
    harness.store.close();

    secondStore = new LocalCoreAcpStore(harness.dir);
    const recovery = await secondStore.operations.coordinator.recoverAfterRestart();
    assert.equal(recovery.operations.length, 2);
    assert.deepEqual(
      recovery.operations.map((operation) => operation.state),
      ['canceled', 'canceled'],
      'undispatched approvals are canceled instead of being replayed or parked unknown',
    );
    assert.equal(recovery.cases.length, 0);
    assert.equal(recovery.batches.length, 2);
    assert.ok(recovery.batches.every((batch) => batch.state === 'abandoned'));
    assert.equal(
      managedOperations(secondStore, runId)[0]?.state,
      'canceled',
    );
    assert.equal(
      (await secondStore.operations.coordinator.getOperation(acceptedOperationId))?.state,
      'canceled',
    );
    assert.equal(secondStore.getApprovalRequest(pending.approvalId)?.status, 'cancelled');

    const storedDb = (secondStore as any).db as { prepare: (sql: string) => { all: (...args: any[]) => any[] } };
    const restartEvents = storedDb.prepare(`
      SELECT payload_json FROM run_events
      WHERE type = 'operation.result' AND run_id IN (?, ?)
    `).all(runId, acceptedRunId) as Array<{ payload_json: string }>;
    assert.equal(restartEvents.length, 2);
    for (const event of restartEvents) {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      assert.equal(payload.reason, 'process_restart_before_dispatch');
      assert.equal(payload.undispatched, true);
      assert.equal(payload.restartRecovery, true);
    }

    const beforeReconcile = await secondStore.operations.coordinator.getTurnBarrier(asRunId(runId));
    assert.equal(
      beforeReconcile.blockers.some((blocker) => blocker.kind === 'active_batch' || blocker.kind === 'batch_blocked'),
      false,
      'abandoned restart batches must not block turns',
    );
    await secondStore.managedRuns.reconcileInterruptedRuns();
    assert.equal((await secondStore.runCoordinator.getRun(asRunId(runId)))?.lifecycleState, 'needs_reconciliation');
    assert.equal((await secondStore.runCoordinator.getRun(acceptedRunId))?.lifecycleState, 'needs_reconciliation');
    const barrier = await secondStore.operations.coordinator.getTurnBarrier(asRunId(runId));
    assert.equal(barrier.allowed, false);
    assert.ok(barrier.blockers.some((blocker) => blocker.kind === 'run_parked'));

    await assert.rejects(
      () => secondStore!.operations.coordinator.resolveApproval({
        approvalId: pending.approvalId!,
        decision: 'approved',
        resolvedBy: asPrincipalId('principal:operator'),
      }),
      /no longer registered|cannot dispatch|run_state_invalid|not.*pending|state/i,
    );
  } finally {
    secondStore?.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('restart cancels pending operations on waiting_external and waiting_dependency runs', async () => {
  const harness = await createHarness();
  let secondStore: LocalCoreAcpStore | undefined;
  const runs: Array<{ runId: string; approvalId: string }> = [];
  try {
    for (const [label, lifecycle] of [
      ['external', 'waiting_external'],
      ['dependency', 'waiting_dependency'],
    ] as const) {
      const thread = harness.store.createThread(
        WORKSPACE_ID,
        `Restart pending ${label}`,
        'claudecode',
        'default',
      );
      const runId = `run:${WORKSPACE_ID}::${randomUUID()}:${Date.now()}`;
      await harness.store.managedRuns.admit({
        runId: asRunId(runId),
        submissionId: asSubmissionId(`submission:${randomUUID()}`),
        threadId: thread.id,
        requestId: `request:${randomUUID()}`,
        operationKind: 'message',
        runtimeType: 'claudecode',
        payload: { prompt: `Pending approval while ${lifecycle}` },
        kind: 'interactive',
      });
      const fence = await harness.store.managedRuns.begin(asRunId(runId), {
        runtimeType: 'claudecode',
        configDigest: 'config:sha256:1111111111111111',
        boundaryDigest: 'boundary:sha256:2222222222222222',
      });
      assert.ok(fence);
      const approvalId = `approval:${randomUUID()}`;
      const committed = await harness.store.operations.coordinator.commitBatch({
        fence: fence!,
        batchKey: `acp:restart-${label}:${randomUUID()}`,
        operations: [{
          operationId: asOperationId(`operation:acp-tool:restart-${label}:${randomUUID()}`),
          operationKey: `acp:restart-${label}:${randomUUID()}`,
          capabilityId: 'acp.permissioned_tool',
          input: {
            toolCallId: `call:terminal:${randomUUID()}`,
            toolName: 'terminal',
            parameters: { command: `echo ${label}` },
          },
          approvalId,
          approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        }],
      });
      assert.equal(committed.operations[0]?.state, 'waiting_approval');
      await harness.store.runCoordinator.transitionRun({
        fence: fence!,
        expectedState: 'running',
        nextState: lifecycle,
        eventType: 'run.state_changed',
        payload: { reason: `test_${lifecycle}` },
      });
      runs.push({ runId, approvalId });
    }
    harness.store.close();

    secondStore = new LocalCoreAcpStore(harness.dir);
    const recovery = await secondStore.operations.coordinator.recoverAfterRestart();
    assert.equal(recovery.operations.length, 2);
    assert.ok(
      recovery.operations.every((operation) => operation.state === 'canceled'),
      'undispatched approvals on waiting runs must be canceled at restart',
    );
    for (const run of runs) {
      assert.equal(secondStore.getApprovalRequest(run.approvalId)?.status, 'cancelled');
      const operations = managedOperations(secondStore, run.runId);
      assert.equal(operations.length, 1);
      assert.equal(operations[0]?.state, 'canceled');
    }
  } finally {
    secondStore?.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

test('session shutdown sweep waits for in-flight managed permission preparation', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    const coordinator = harness.store.operations.coordinator as any;
    const originalCommitBatch = coordinator.commitBatch.bind(coordinator);
    let entered!: () => void;
    const enteredCommit = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const releaseCommit = new Promise<void>((resolve) => { release = resolve; });
    coordinator.commitBatch = async (...args: any[]) => {
      entered();
      await releaseCommit;
      return originalCommitBatch(...args);
    };

    startToolCallAndPermission(harness, session);
    await enteredCommit;
    (harness.backend as any).sessionCoordinator.closeAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(
      (harness.backend as any).managedSweeps.size > 0,
      'session-close sweep must wait for a permission intent already being prepared',
    );

    release();
    await waitFor(
      () => (
        (harness.backend as any).managedSweeps.size === 0
          && managedOperations(harness.store, runId)
            .every((operation) => operation.state === 'canceled')
      ) ? true : undefined,
      'drained managed permission sweep',
    );
    assert.equal(session.pendingPermissionByRun.size, 0);
    assert.ok(
      harness.store.listRunApprovals(harness.thread.id, runId)
        .every((approval) => approval.status !== 'pending'),
      'no pending approval may survive session shutdown',
    );
  } finally {
    await harness.cleanup();
  }
});

test('parallel ACP permission requests commit one batch, present approvals in order, and release after batch validation', async () => {
  const harness = await createHarness();
  try {
    const { runId, session } = await beginManagedRun(harness);
    const firstCallId = 'call:terminal:00000000-0000-4000-8000-000000000511';
    const secondCallId = 'call:terminal:00000000-0000-4000-8000-000000000512';
    const firstParams = { command: 'ls -la' };
    const secondParams = { command: 'git status' };
    for (const [callId, title, input] of [
      [firstCallId, 'Terminal A', firstParams],
      [secondCallId, 'Terminal B', secondParams],
    ] as const) {
      (harness.backend as any).handleAgentNotification(session, {
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            title,
            name: 'terminal',
            input,
          },
        },
      });
    }
    for (const [requestId, callId, title, input] of [
      [511, firstCallId, 'Terminal A', firstParams],
      [512, secondCallId, 'Terminal B', secondParams],
    ] as const) {
      (harness.backend as any).handleAgentRequest(session, {
        method: 'session/request_permission',
        id: requestId,
        params: {
          toolCall: { toolCallId: callId, title, name: 'terminal', input },
          options: PERMISSION_OPTIONS,
        },
      });
    }
    const firstPending = await waitFor(
      () => session.pendingPermissionByRun.get(runId),
      'first batched permission card',
    );
    const operations = managedOperations(harness.store, runId);
    assert.equal(operations.length, 2);
    assert.ok(operations.every((operation) => operation.state === 'waiting_approval'));
    const batches = await harness.store.operations.coordinator.listBatches(asRunId(runId));
    assert.equal(batches.length, 1);
    const batch = await harness.store.operations.coordinator.getBatch(batches[0]!.id);
    assert.equal(batch?.operations.length, 2);
    assert.ok(batch?.operations.every((operation) => operation.state === 'waiting_approval'));
    assert.equal(harness.bridgeEvents.filter((event) => event.type === 'buttons').length, 1);
    assert.equal(harness.sent.length, 0);

    const firstDecision = await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    assert.equal(firstDecision.runId, runId);
    const secondPending = await waitFor(
      () => {
        const pending = session.pendingPermissionByRun.get(runId);
        return pending && pending.approvalId !== firstPending.approvalId ? pending : undefined;
      },
      'second batched permission card',
    );
    assert.ok(secondPending.approvalId);
    assert.ok(operations[0]?.approvalId && operations[1]?.approvalId);
    const approvals = harness.store.listRunApprovals(harness.thread.id, runId);
    assert.equal(approvals.find((approval) => approval.approvalId === firstPending.approvalId)?.status, 'approved');
    assert.equal(approvals.find((approval) => approval.approvalId === secondPending.approvalId)?.status, 'pending');
    assert.equal(
      harness.sent.length,
      0,
      'approved member must not release its transport until the whole batch has decisions',
    );

    const secondDecision = await harness.backend.sendThreadAction(harness.thread.id, 'allow');
    assert.equal(secondDecision.runId, runId);
    assert.equal(harness.sent.length, 2);
    assert.deepEqual(
      harness.sent.map(({ payload }) => (payload as any).id).sort(),
      [511, 512],
    );
    await waitFor(
      () => managedOperations(harness.store, runId).every((operation) => (
        operation.state === 'running' && Boolean(operation.executionId)
      )) ? true : undefined,
      'all batched operations running',
    );
    assert.equal(session.pendingPermissionByRun.size, 0);

    for (const callId of [firstCallId, secondCallId]) {
      (harness.backend as any).handleAgentNotification(session, {
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
          },
        },
      });
    }
    await waitFor(
      () => managedOperations(harness.store, runId).every((operation) => operation.state === 'completed')
        ? true
        : undefined,
      'all batched operations completed',
    );
    assert.equal((await harness.store.operations.coordinator.getTurnBarrier(asRunId(runId))).allowed, true);
  } finally {
    await harness.cleanup();
  }
});

test('legacy compatibility run keeps legacy approval path without managed operation rows', async () => {
  const harness = await createHarness();
  try {
    const session = createSession(harness.thread.id, 'run:agentdock::00000000-0000-4000-8000-000000000099:1734685200000');
    (harness.backend as any).sessionCoordinator.getSession = () => session;
    (harness.backend as any).handleAgentRequest(session, {
      method: 'session/request_permission',
      id: 701,
      params: {
        toolCall: { toolCallId: CALL_ID, title: 'Terminal', name: 'terminal', input: TOOL_PARAMS },
        options: PERMISSION_OPTIONS,
      },
    });
    assert.ok(harness.bridgeEvents.some((event) => event.type === 'buttons'), 'legacy run still emits permission card');
    assert.equal(managedOperations(harness.store, session.currentRunId).length, 0);
    const pending = session.pendingPermissionByRun.get(session.currentRunId);
    assert.ok(pending?.approvalId);
    assert.equal(harness.store.operations.isApprovalBound(pending.approvalId), false);
    assert.equal(harness.store.listRunApprovals(harness.thread.id, session.currentRunId).length, 1);
  } finally {
    await harness.cleanup();
  }
});
