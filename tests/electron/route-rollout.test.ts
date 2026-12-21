import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalRun, RunKind } from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { AcpTraceProjector } from '../../apps/daemon/src/acp/local-core-acp-trace-projector.js';
import { createObservedAcpOperationRecorder } from '../../apps/daemon/src/acp/local-core-acp-observed-operations.js';
import {
  beginManagedRunCancellation,
  finalizeManagedRunCancellation,
} from '../../apps/daemon/src/acp/canonical-submission-admission.js';
import { ScheduledConversationExecutor } from '../../apps/daemon/src/scheduler/scheduled-conversation-executor.js';
import { asRunId, asSubmissionId } from '../../apps/daemon/src/execution/run-contracts.js';
import {
  EXECUTION_ROUTES,
  RouteOwnershipError,
  RouteOwnershipGuard,
  RouteRolloutConfigError,
  mapAutomationRunIdentity,
  mapButlerExecutionIdentity,
  mapExternalRunIdentity,
  mapLocalAcpRunIdentity,
  mapMeshOperationIdentity,
  mapPiDurableExecutionIdentity,
  mapScheduledJobRunIdentity,
  projectObservedAcpOperation,
  projectObservedMeshOperation,
  resolveRouteOwnership,
  routeCapabilityProfile,
} from '../../apps/daemon/src/execution/route-execution.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const CORE_RUN_ID = `run:agentdock::${UUID_A}:1791000000000`;
const THREAD_ID = `thread:agentdock::${UUID_A}`;

function coreRunId(seed = UUID_A): string {
  return `run:agentdock::${seed}:${Date.now()}`;
}

function canonicalRun(id: string, kind: RunKind, lifecycleState: CanonicalRun['lifecycleState'] = 'running'): CanonicalRun {
  return {
    id: asRunId(id),
    threadId: THREAD_ID,
    kind,
    lifecycleState,
    currentAttemptEpoch: 1,
    legacyBaseline: false,
    startedAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:01.000Z',
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition.');
}

const ROUTE_ENV_KEYS = [
  'AGENTDOCK_EXECUTION_LEDGER_MODE',
  'AGENTDOCK_MANAGED_ROUTE_ALLOWLIST',
  'AGENTDOCK_MANAGED_RUNTIME_ALLOWLIST',
] as const;

function snapshotRouteEnv(): Partial<Record<(typeof ROUTE_ENV_KEYS)[number], string>> {
  return Object.fromEntries(
    ROUTE_ENV_KEYS.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]),
  );
}

function restoreRouteEnv(snapshot: Partial<Record<(typeof ROUTE_ENV_KEYS)[number], string>>): void {
  for (const key of ROUTE_ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

test('route ownership resolves compatibility defaults and explicit managed allowlists', () => {
  const compatibility = resolveRouteOwnership('automation', 'localcore-acp', {});
  assert.equal(compatibility.mode, 'compatibility');
  assert.equal(compatibility.kind, 'automation');
  assert.equal(compatibility.capabilities.toolReplaySafe, false);

  const external = resolveRouteOwnership('external', 'localcore-acp', {
    AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
  });
  assert.equal(external.mode, 'managed');

  const managedAutomation = resolveRouteOwnership('automation', 'localcore-acp', {
    AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
    AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'automation',
  });
  assert.equal(managedAutomation.mode, 'managed');
  assert.equal(managedAutomation.kind, 'automation');

  const unlistedRoute = resolveRouteOwnership('scheduler', 'localcore-acp', {
    AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
    AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'automation',
  });
  assert.equal(unlistedRoute.mode, 'compatibility');

  const disabledExternal = resolveRouteOwnership('external', 'localcore-acp', {
    AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
    AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'automation',
  });
  assert.equal(disabledExternal.mode, 'compatibility');

  const mesh = resolveRouteOwnership('mesh', 'localcore-acp', {
    AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
    AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'mesh',
  });
  assert.equal(mesh.mode, 'compatibility');

  assert.throws(
    () => resolveRouteOwnership('automation', 'localcore-acp', {
      AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
      AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'not-a-route',
    }),
    (error: unknown) => error instanceof RouteRolloutConfigError && error.code === 'ROUTE_ROLLOUT_CONFIG_INVALID',
  );
  assert.throws(
    () => resolveRouteOwnership('automation', 'blocked-runtime', {
      AGENTDOCK_EXECUTION_LEDGER_MODE: 'managed',
      AGENTDOCK_MANAGED_ROUTE_ALLOWLIST: 'automation',
      AGENTDOCK_MANAGED_RUNTIME_ALLOWLIST: 'localcore-acp',
    }),
    (error: unknown) => error instanceof RouteOwnershipError
      && error.code === 'MANAGED_RUNTIME_NOT_ALLOWED'
      && error.statusCode === 409,
  );
});

test('route capability profiles never claim managed tools or replay safety without a negotiated capability', () => {
  for (const route of EXECUTION_ROUTES) {
    const profile = routeCapabilityProfile(route);
    assert.equal(profile.toolReplaySafe, false);
    if (route === 'external') {
      assert.equal(profile.managedRunAuthority, true);
      assert.equal(profile.toolOperationMode, 'managed_with_capability');
      assert.equal(profile.defaultObservationMode, 'managed');
      continue;
    }
    if (route === 'mesh') {
      assert.equal(profile.managedRunAuthority, false);
    } else {
      assert.equal(profile.managedRunAuthority, true);
    }
    assert.equal(profile.toolOperationMode, 'observed_projection');
    assert.equal(profile.defaultObservationMode, 'observed');
    assert.equal(profile.capabilityNegotiated, false);
  }
  const durable = routeCapabilityProfile('pi-durable');
  assert.equal(durable.durableCheckpoint, true);
  assert.equal(durable.supportsLookup, true);
  assert.equal(durable.supportsConfirmedCancel, false);
  assert.equal(routeCapabilityProfile('mesh').supportsLookup, true);
});

test('route identity mappers preserve explicit outer/inner domains and reject substitution', () => {
  const outerAutomationRun = `automation-run:${UUID_A}`;
  const automation = mapAutomationRunIdentity({
    automation: { automationId: `automation:${UUID_B}`, workspaceId: 'workspace-route' },
    automationRunId: outerAutomationRun,
    acpRunId: CORE_RUN_ID,
  });
  assert.equal(automation.route, 'automation');
  assert.equal(automation.outerRunId, outerAutomationRun);
  assert.equal(automation.coreRunId, CORE_RUN_ID);
  assert.equal(automation.requestId, `automation:${outerAutomationRun}`);
  assert.throws(
    () => mapAutomationRunIdentity({
      automation: { automationId: `automation:${UUID_B}` },
      automationRunId: CORE_RUN_ID,
      acpRunId: CORE_RUN_ID,
    }),
    /automation-run:/,
  );
  assert.throws(
    () => mapAutomationRunIdentity({
      automation: { automationId: `automation:${UUID_B}` },
      automationRunId: outerAutomationRun,
      acpRunId: outerAutomationRun,
    }),
    /run:/,
  );

  const scheduled = mapScheduledJobRunIdentity({
    scheduledRun: { id: `jobrun:${UUID_A}`, jobId: `scheduled-job:${UUID_B}`, runId: CORE_RUN_ID },
  });
  assert.equal(scheduled.outerRunId, `jobrun:${UUID_A}`);
  assert.equal(scheduled.coreRunId, CORE_RUN_ID);
  assert.throws(
    () => mapScheduledJobRunIdentity({
      scheduledRun: { id: CORE_RUN_ID, jobId: `scheduled-job:${UUID_B}`, runId: CORE_RUN_ID },
    }),
    /jobrun:/,
  );

  const butler = mapButlerExecutionIdentity({
    taskId: `butler-task:${UUID_A}`,
    delegationId: `butler-delegation:${UUID_B}`,
    operationId: `butler-operation:${UUID_A}`,
    runId: CORE_RUN_ID,
  });
  assert.equal(butler.requestId, `butler:worker:butler-operation:${UUID_A}`);
  assert.throws(
    () => mapButlerExecutionIdentity({
      taskId: 'task-1',
      delegationId: `butler-delegation:${UUID_B}`,
      operationId: `butler-operation:${UUID_A}`,
      runId: CORE_RUN_ID,
    }),
    /butler-task:/,
  );
  assert.throws(
    () => mapButlerExecutionIdentity({
      taskId: `butler-task:${UUID_A}`,
      delegationId: `butler-delegation:${UUID_B}`,
      operationId: `butler-operation:${UUID_A}`,
      runId: `butler-operation:${UUID_A}`,
    }),
    /run:/,
  );

  const durable = mapPiDurableExecutionIdentity({
    coreRunId: CORE_RUN_ID,
    coreSubmissionId: `submission:${UUID_A}`,
    result: {
      conversationId: 17,
      durableSubmissionId: 42,
      status: 'done',
      answer: 'done',
      usage: null,
    },
  });
  assert.equal(durable.conversationId, '17');
  assert.equal(durable.durableSubmissionId, '42');
  assert.throws(
    () => mapPiDurableExecutionIdentity({
      coreRunId: CORE_RUN_ID,
      coreSubmissionId: `submission:${UUID_A}`,
      result: {
        conversationId: 17,
        durableSubmissionId: `submission:${UUID_A}`,
        status: 'done',
        answer: 'done',
        usage: null,
      },
    }),
    /must not be substituted/,
  );
  assert.throws(
    () => mapPiDurableExecutionIdentity({
      coreRunId: CORE_RUN_ID,
      coreSubmissionId: `submission:${UUID_A}`,
      result: {
        conversationId: 17,
        durableSubmissionId: 1.5,
        status: 'done',
        answer: 'done',
        usage: null,
      },
    }),
    /safe integer/,
  );

  const meshExecution = {
    id: `mesh-request:${UUID_A}`,
    nodeId: `node:${UUID_B}`,
    operationId: `mesh-operation:${UUID_A}`,
    capability: 'shell.exec' as const,
    args: { program: 'true' },
    status: 'running' as const,
    createdAt: '2026-12-20T09:00:00.000Z',
    receiptSupportedAtDispatch: true,
  };
  const mesh = mapMeshOperationIdentity({ execution: meshExecution });
  assert.equal(mesh.executionId, meshExecution.id);
  assert.equal(mesh.operationId, meshExecution.operationId);
  assert.equal(mesh.lookupSupported, true);
  assert.throws(
    () => mapMeshOperationIdentity({ execution: { ...meshExecution, id: meshExecution.operationId } }),
    /mesh-request:/,
  );
  assert.throws(
    () => mapMeshOperationIdentity({
      execution: meshExecution,
      operationId: `mesh-operation:${UUID_B}`,
    }),
    /does not match/,
  );

  const external = mapExternalRunIdentity({
    externalProjectId: `external-project:${UUID_A}`,
    externalThreadId: `external-thread:${UUID_B}`,
    runId: CORE_RUN_ID,
  });
  assert.equal(external.externalThreadId, `external-thread:${UUID_B}`);
  assert.throws(
    () => mapExternalRunIdentity({
      externalProjectId: `external-project:${UUID_A}`,
      externalThreadId: CORE_RUN_ID,
      runId: CORE_RUN_ID,
    }),
    /must not be substituted/,
  );

  const localAcp = mapLocalAcpRunIdentity({
    runId: CORE_RUN_ID,
    submissionId: `submission:${UUID_A}`,
    requestId: `request:${UUID_B}`,
    operationKind: 'message',
  });
  assert.equal(localAcp.route, 'local-acp');
  assert.throws(
    () => mapLocalAcpRunIdentity({
      runId: CORE_RUN_ID,
      submissionId: `submission:${UUID_A}`,
      requestId: CORE_RUN_ID,
      operationKind: 'message',
    }),
    /must not be substituted/,
  );
});

test('observed Mesh and Local ACP projections are stable and never replay-safe', () => {
  const acp = projectObservedAcpOperation({ callId: `call-${UUID_A}`, toolName: 'write_file', attemptEpoch: 2 });
  assert.equal(acp.route, 'local-acp');
  assert.equal(acp.observationMode, 'observed');
  assert.equal(acp.toolReplaySafe, false);
  assert.equal(acp.state, 'observed');
  assert.equal(acp.lookupSupported, false);
  assert.equal(acp.cancelSupport, 'none');
  assert.equal(acp.operationId, `acp-observed:call-${UUID_A}`);
  assert.equal(acp.operationKey, `acp:call-${UUID_A}`);
  assert.equal(
    acp.canonicalInputDigest,
    projectObservedAcpOperation({ callId: `call-${UUID_A}`, toolName: 'write_file', attemptEpoch: 2 }).canonicalInputDigest,
  );
  assert.notEqual(
    acp.canonicalInputDigest,
    projectObservedAcpOperation({ callId: `call-${UUID_A}`, toolName: 'read_file', attemptEpoch: 2 }).canonicalInputDigest,
  );
  const firstRunProjection = projectObservedAcpOperation({
    callId: `call-${UUID_A}`,
    toolName: 'write_file',
    runId: CORE_RUN_ID,
    attemptEpoch: 2,
  });
  const secondRunProjection = projectObservedAcpOperation({
    callId: `call-${UUID_A}`,
    toolName: 'write_file',
    runId: coreRunId(UUID_B),
    attemptEpoch: 2,
  });
  assert.notEqual(firstRunProjection.operationId, `acp-observed:call-${UUID_A}`);
  assert.notEqual(firstRunProjection.operationId, secondRunProjection.operationId);
  assert.notEqual(firstRunProjection.canonicalInputDigest, secondRunProjection.canonicalInputDigest);
  assert.equal(firstRunProjection.operationKey, secondRunProjection.operationKey);
  assert.equal(firstRunProjection.toolReplaySafe, false);
  assert.equal(secondRunProjection.lookupSupported, false);

  const execution = {
    id: `mesh-request:${UUID_A}`,
    nodeId: `node:${UUID_B}`,
    operationId: `mesh-operation:${UUID_A}`,
    capability: 'shell.exec' as const,
    args: { program: 'true' },
    status: 'interrupted' as const,
    createdAt: '2026-12-20T09:00:00.000Z',
    receiptSupportedAtDispatch: true,
    recovery: {
      state: 'completed' as const,
      observedAt: '2026-12-20T09:00:05.000Z',
      result: { exitCode: 0 },
    },
  };
  const mesh = projectObservedMeshOperation({ execution });
  assert.equal(mesh.route, 'mesh');
  assert.equal(mesh.observationMode, 'observed');
  assert.equal(mesh.toolReplaySafe, false);
  assert.equal(mesh.state, 'completed');
  assert.equal(mesh.executionId, execution.id);
  assert.equal(mesh.providerIdentity, `mesh-node:${execution.nodeId}`);
  assert.equal(mesh.lookupSupported, true);
  assert.equal(mesh.cancelSupport, 'request_only');
  assert.deepEqual(mesh.evidence, {
    meshRecoveryState: 'completed',
    observedAt: '2026-12-20T09:00:05.000Z',
  });
  const unknown = projectObservedMeshOperation({
    execution: { ...execution, status: 'failed', recovery: { state: 'unknown', observedAt: '2026-12-20T09:00:06.000Z', error: 'no receipt' } },
  });
  assert.equal(unknown.state, 'needs_reconciliation');
  assert.equal(unknown.canonicalInputDigest, mesh.canonicalInputDigest);
  assert.notEqual(
    mesh.canonicalInputDigest,
    projectObservedMeshOperation({ execution: { ...execution, args: { program: 'false' } } }).canonicalInputDigest,
  );
});

test('RouteOwnershipGuard serializes thread admission and blocks cross-mode flips', async () => {
  const managedRunId = coreRunId();
  const legacyRunId = coreRunId(UUID_B);
  const runs = new Map<string, CanonicalRun>([
    [THREAD_ID, canonicalRun(managedRunId, 'automation')],
    [managedRunId, canonicalRun(managedRunId, 'automation')],
    [legacyRunId, canonicalRun(legacyRunId, 'legacy', 'queued')],
  ]);
  let active = [{
    id: `submission:${UUID_A}`,
    threadId: THREAD_ID,
    runId: managedRunId,
    status: 'running',
  }];
  const guard = new RouteOwnershipGuard({
    coordinator: { getRun: async (runId: string) => runs.get(String(runId)) } as never,
    activeSubmissions: (threadId) => active.filter((submission) => submission.threadId === threadId),
  });

  await guard.assertNewAdmission(THREAD_ID, 'managed');
  await guard.assertNewAdmission(`thread:agentdock::${UUID_B}`, 'compatibility');
  await assert.rejects(
    guard.assertNewAdmission(THREAD_ID, 'compatibility'),
    (error: unknown) => error instanceof RouteOwnershipError
      && error.code === 'EXECUTION_MODE_FLIP_BLOCKED'
      && error.statusCode === 409,
  );

  active = [{
    id: `submission:${UUID_B}`,
    threadId: THREAD_ID,
    runId: legacyRunId,
    status: 'running',
  }];
  await assert.rejects(
    guard.assertNewAdmission(THREAD_ID, 'managed'),
    (error: unknown) => error instanceof RouteOwnershipError
      && error.code === 'EXECUTION_MODE_FLIP_BLOCKED',
  );
  await guard.assertNewAdmission(THREAD_ID, 'compatibility');

  const order: string[] = [];
  await Promise.all([
    guard.runExclusive(THREAD_ID, async () => {
      order.push('first-start');
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push('first-end');
    }),
    guard.runExclusive(THREAD_ID, async () => {
      order.push('second');
    }),
  ]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
});

test('RouteOwnershipGuard blocks cross-thread mode flips across the same route', async () => {
  const managedRunId = coreRunId();
  const otherThread = `thread:agentdock::${UUID_B}`;
  const runs = new Map<string, CanonicalRun>([
    [managedRunId, canonicalRun(managedRunId, 'automation')],
  ]);
  const guard = new RouteOwnershipGuard({
    coordinator: { getRun: async (runId: string) => runs.get(String(runId)) } as never,
    activeSubmissions: () => [],
    allActiveSubmissions: () => [{
      id: `submission:${UUID_A}`,
      threadId: THREAD_ID,
      runId: managedRunId,
      status: 'running',
      runtimeType: 'localcore-acp',
    }],
  });
  await assert.rejects(
    guard.assertNewAdmission(otherThread, 'compatibility', 'automation'),
    (error: unknown) => error instanceof RouteOwnershipError
      && error.code === 'EXECUTION_MODE_FLIP_BLOCKED'
      && /route automation/.test(error.message),
  );
  await guard.assertNewAdmission(otherThread, 'managed', 'automation');
  await guard.assertNewAdmission(otherThread, 'compatibility', 'scheduler');
});

test('managed cancellation accepts every managed canonical kind and leaves legacy runs compatible', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-route-cancellation-'));
  const store = new LocalCoreAcpStore(directory);
  try {
    const thread = store.createThread('workspace-route', 'Managed cancellation', 'localcore-acp');
    const row = store.getThreadRow(thread.id)!;
    const kinds: RunKind[] = ['interactive', 'external', 'automation', 'scheduler', 'butler', 'mesh', 'child'];
    for (const [index, kind] of kinds.entries()) {
      const runId = `run:agentdock::${randomUUID()}:${Date.now() + index}`;
      const admitted = await store.managedRuns.admit({
        runId: asRunId(runId),
        submissionId: asSubmissionId(`submission:${randomUUID()}`),
        threadId: thread.id,
        requestId: `request:${randomUUID()}`,
        operationKind: 'message',
        runtimeType: 'localcore-acp',
        scope: row.workspace_id,
        workspaceId: row.workspace_id,
        kind,
        payload: { input: `cancel ${kind}` },
        identity: { input: `cancel ${kind}` },
      });
      assert.equal(admitted.run.kind, kind);
      const cancellation = await beginManagedRunCancellation(store, runId, 'route_rollout_cancel');
      assert.deepEqual(cancellation, { managed: true, threadId: thread.id });
      await finalizeManagedRunCancellation(store, runId, 'route_rollout_cancel');
      const run = await store.runCoordinator.getRun(asRunId(runId));
      assert.equal(run?.lifecycleState, 'canceled');
    }
    const legacyRunId = `run:agentdock::${randomUUID()}:${Date.now()}`;
    store.updateRun(legacyRunId, thread.id, 'queued');
    assert.deepEqual(
      await beginManagedRunCancellation(store, legacyRunId, 'legacy_cancel'),
      { managed: false },
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('ACP tool spans persist observed Operations with toolReplaySafe=false', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-route-observed-acp-'));
  const store = new LocalCoreAcpStore(directory);
  try {
    const thread = store.createThread('workspace-route', 'Observed ACP tools', 'localcore-acp');
    const runId = coreRunId();
    store.updateRun(runId, thread.id, 'running');
    const projector = new AcpTraceProjector(
      store.trace,
      undefined,
      createObservedAcpOperationRecorder(store),
    );
    const callId = `call-${UUID_A}`;
    const projection = projectObservedAcpOperation({ callId, toolName: 'write_file', runId });
    projector.onToolCallStart(runId, 'write_file', { path: 'notes.txt' }, callId);
    await waitFor(async () => (await store.operations.listOperations(runId)).length === 1);
    projector.onToolCallEnd(runId, 'write_file', 'completed', { ok: true }, callId);
    await waitFor(async () => {
      const [operation] = await store.operations.listOperations(runId);
      return operation?.state === 'completed';
    });
    const operations = await store.operations.listOperations(runId);
    assert.equal(operations.length, 1);
    const operation = operations[0];
    assert.equal(operation.observationMode, 'observed');
    if (operation.observationMode === 'observed') {
      assert.equal(operation.toolReplaySafe, false);
    }
    assert.equal(operation.providerIdentity, 'local-acp');
    assert.equal(operation.operationKey, `acp:${callId}`);
    assert.equal(operation.id, projection.operationId);
    assert.equal(operation.canonicalInputDigest, projection.canonicalInputDigest);
    assert.equal(projection.toolReplaySafe, false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rollout flag flip blocks new cross-mode work, preserves idempotent retries, and settles in-flight managed runs', async () => {
  const previousEnv = snapshotRouteEnv();
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-route-rollback-'));
  let backend: LocalCoreAcpBackend | undefined;
  let releaseFirst: (() => void) | undefined;
  const store = new LocalCoreAcpStore(directory);
  try {
    process.env.AGENTDOCK_EXECUTION_LEDGER_MODE = 'managed';
    process.env.AGENTDOCK_MANAGED_ROUTE_ALLOWLIST = 'automation';
    delete process.env.AGENTDOCK_MANAGED_RUNTIME_ALLOWLIST;
    store.upsertWorkspaceRegistryEntry({
      workspaceId: 'workspace-route',
      displayName: 'Route rollback',
      path: directory,
      deviceId: 'local',
    });
    const thread = store.createThread('workspace-route', 'Route rollback', 'localcore-acp');
    const row = store.getThreadRow(thread.id)!;
    const config = {
      workspaceId: row.workspace_id,
      agentType: row.agent_type,
      command: 'controlled-runtime',
      args: [],
      env: {},
      workDir: directory,
      model: '',
    };
    backend = new LocalCoreAcpBackend({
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
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let enteredResolve!: () => void;
    const firstEntered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let calls = 0;
    (backend as unknown as { runPrompt: (threadId: string, runId: string) => Promise<void> }).runPrompt = async (threadId, runId) => {
      calls += 1;
      if (calls === 1) {
        enteredResolve();
        await firstGate;
      }
      store.appendRunFinalMessage(runId, threadId, 'route completed');
      store.updateRun(runId, threadId, 'completed');
    };
    const requestId = `request:${randomUUID()}`;
    const first = await backend.sendThreadMessage(thread.id, 'managed automation request', config, {
      executionRoute: 'automation',
      requestId,
    });
    await firstEntered;
    const canonical = await store.runCoordinator.getRun(asRunId(first.runId));
    assert.equal(canonical?.kind, 'automation');

    process.env.AGENTDOCK_EXECUTION_LEDGER_MODE = 'compatibility';
    delete process.env.AGENTDOCK_MANAGED_ROUTE_ALLOWLIST;
    const retry = await backend.sendThreadMessage(thread.id, 'managed automation request', config, {
      executionRoute: 'automation',
      requestId,
    });
    assert.equal(retry.runId, first.runId);
    assert.equal(retry.deduplicated, true);
    await assert.rejects(
      backend.sendThreadMessage(thread.id, 'compatibility request while active', config, {
        executionRoute: 'automation',
      }),
      (error: unknown) => error instanceof RouteOwnershipError
        && error.code === 'EXECUTION_MODE_FLIP_BLOCKED',
    );
    releaseFirst?.();
    await waitFor(async () => {
      const run = await store.runCoordinator.getRun(asRunId(first.runId));
      return run?.lifecycleState === 'completed';
    });
    const fallback = await backend.sendThreadMessage(thread.id, 'compatibility after settle', config, {
      executionRoute: 'automation',
      requestId: `request:${randomUUID()}`,
    });
    await waitFor(() => store.getRun(fallback.runId)?.status === 'completed');
    const fallbackCanonical = await store.runCoordinator.getRun(asRunId(fallback.runId));
    assert.equal(fallbackCanonical?.kind, 'legacy');
    assert.notEqual(fallback.runId, first.runId);
  } finally {
    releaseFirst?.();
    await backend?.close();
    restoreRouteEnv(previousEnv);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('ScheduledConversationExecutor dispatches the scheduler route with explicit outer/inner identity', async () => {
  const job = {
    id: `scheduled-job:${UUID_A}`,
    workspaceId: 'workspace-route',
    platform: 'local',
    route: { type: 'local.thread' as const, channelId: 'workspace-route' },
    executionMode: 'same-thread' as const,
    triggerType: 'cron' as const,
    cronExpr: '*/5 * * * *',
    promptTemplate: 'ping',
    description: 'route test',
    enabled: true,
    concurrencyPolicy: 'skip_if_running' as const,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
  };
  let captured: Record<string, unknown> | undefined;
  const executor = new ScheduledConversationExecutor({
    store: { getRun: () => ({ status: 'completed' }) } as never,
    getWorkspaceRouter: () => ({
      sendThreadMessage: async (_threadId: string, _prompt: string, options?: Record<string, unknown>) => {
        captured = options;
        return { runId: CORE_RUN_ID };
      },
      getThread: async (threadId: string) => ({
        id: threadId,
        messages: [{ role: 'assistant', kind: 'final', content: 'done' }],
      }),
    }) as never,
  });
  const policy = {
    resolveTarget: async () => ({
      kind: 'local:thread',
      threadId: THREAD_ID,
      workspaceId: 'workspace-route',
      platform: 'local',
      route: job.route,
    }),
  };
  const outerRunId = `jobrun:${UUID_A}`;
  const result = await executor.execute(job, 'ping', policy, 1_000, outerRunId);
  assert.equal(result.runId, CORE_RUN_ID);
  assert.equal(captured?.executionRoute, 'scheduler');
  assert.equal(captured?.requestId, `scheduler:${outerRunId}`);
  await assert.rejects(
    executor.execute(job, 'ping', policy, 1_000, 'not-a-jobrun'),
    /jobrun:/,
  );
});
