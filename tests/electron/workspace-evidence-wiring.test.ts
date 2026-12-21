import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DeliveryEvidenceBinding, DeliveryRecord } from '@cc/superai-contracts';
import type { ChannelRuntime } from '@cc/plugin-sdk';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { ThreadSubmissionDispatcher } from '../../apps/daemon/src/acp/thread-submission-dispatcher.js';
import { AutomationActionExecutor } from '../../apps/daemon/src/automation/automation-action-executor.js';
import { DeliveryOutboxService } from '../../apps/daemon/src/automation/delivery-outbox-service.js';
import {
  asPrincipalId,
  asRunId,
  asSubmissionId,
} from '../../apps/daemon/src/execution/run-contracts.js';

const WORKSPACE_ID = 'workspace:evidence-wiring::11111111-1111-4111-8111-111111111111';
const ROUTE = { type: 'channel.chat' as const, channelId: 'oc_evidence' };

function createFixture() {
  const userDataPath = mkdtempSync(join(tmpdir(), 'workspace-evidence-wiring-'));
  const workspaceRoot = join(userDataPath, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'source.txt'), 'version-one');
  const core = new LocalCoreAcpStore(userDataPath);
  core.upsertWorkspaceRegistryEntry({
    workspaceId: WORKSPACE_ID,
    displayName: 'Evidence Wiring',
    path: workspaceRoot,
    deviceId: 'device:agentdock::22222222-2222-4222-8222-222222222222',
  });
  return { userDataPath, workspaceRoot, core };
}

function closeFixture(fixture: ReturnType<typeof createFixture>): void {
  fixture.core.close();
  rmSync(fixture.userDataPath, { recursive: true, force: true });
}

function createGateway() {
  let sends = 0;
  const runtime = {
    platform: 'lark',
    getStatus: () => ({ connected: true }),
    sendOutboundMessage: async () => {
      sends += 1;
      return { deliveryAcknowledgement: 'confirmed', messageIds: [`om_${sends}`] };
    },
  } as unknown as ChannelRuntime;
  return { runtime, sendCount: () => sends };
}

function createDelivery(
  core: LocalCoreAcpStore,
  suffix: string,
  evidence?: DeliveryEvidenceBinding,
): DeliveryRecord {
  const thread = core.createThread(WORKSPACE_ID, `Evidence delivery ${suffix}`);
  const automation = core.createAutomation({
    workspaceId: WORKSPACE_ID,
    title: `Evidence ${suffix}`,
    enabled: false,
    activation: { kind: 'once', runAt: '2026-10-04T00:00:00.000Z' },
    condition: { kind: 'always' },
    action: { kind: 'agent-prompt', promptTemplate: 'report', executionMode: 'same-thread' },
    delivery: { platform: 'lark', route: ROUTE },
    policies: { concurrency: 'skip-if-running', cooldownMs: 0 },
  });
  const evaluation = core.createAutomationEvaluation(automation.id, {
    activationKind: 'once',
    startedAt: '2026-10-04T00:00:00.000Z',
  });
  core.finishAutomationEvaluation(evaluation.id, {
    finishedAt: '2026-10-04T00:00:01.000Z',
    conditionOutcome: 'matched',
    triggerDecision: 'triggered',
  });
  const acpRunId = `run:agentdock::${randomUUID()}:${Date.now()}`;
  const run = core.createAutomationRun(automation.id, evaluation.id, {
    status: 'running',
    acpRunId,
    threadId: thread.id,
  });
  core.deliveries.rememberDestination(run.id, {
    workspaceId: WORKSPACE_ID,
    platform: 'lark',
    route: ROUTE,
    threadId: thread.id,
  });
  return core.deliveries.enqueue({
    ownerKind: 'automation',
    ownerRunId: run.id,
    workspaceId: WORKSPACE_ID,
    platform: 'lark',
    route: ROUTE,
    threadId: thread.id,
    acpRunId,
    content: `Evidence-gated report ${suffix}`,
    ...(evidence ? { evidence } : {}),
  });
}

function createExecutor(core: LocalCoreAcpStore, runtime: ChannelRuntime): AutomationActionExecutor {
  return new AutomationActionExecutor({
    store: core,
    getWorkspaceRouter: () => ({} as never),
    getChannelRuntime: () => runtime,
  });
}

test('managed external completion captures a workspace version in the canonical completion event', async () => {
  const fixture = createFixture();
  const runId = asRunId(`run:agentdock::${randomUUID()}:${Date.now()}`);
  const submissionId = asSubmissionId(`submission:${randomUUID()}`);
  const requestId = `external:${randomUUID()}`;
  try {
    const thread = fixture.core.createThread(WORKSPACE_ID, 'Managed evidence', 'localcore-acp');
    await fixture.core.managedRuns.admit({
      runId,
      submissionId,
      threadId: thread.id,
      requestId,
      operationKind: 'message',
      runtimeType: 'localcore-acp',
      principalId: asPrincipalId('principal:evidence-wiring'),
      scope: WORKSPACE_ID,
      workspaceId: WORKSPACE_ID,
      payload: { input: { displayText: 'Capture the workspace' }, isCommand: false },
      identity: { prompt: 'Capture the workspace' },
    });
    fixture.core.submissions.attachPreAdmitted({
      threadId: thread.id,
      requestId,
      operationKind: 'message',
      runtimeType: 'localcore-acp',
      runId,
      submissionId,
    }, () => ({ messageId: `message:${randomUUID()}` }));
    const dispatcher = new ThreadSubmissionDispatcher(fixture.core, async (submission) => {
      fixture.core.updateRun(submission.runId, submission.threadId, 'completed');
    });
    dispatcher.remember(submissionId, {
      agentType: 'localcore-acp',
      workDir: fixture.workspaceRoot,
    } as never, {});
    await dispatcher.drain(thread.id);

    const run = await fixture.core.runCoordinator.getRun(runId);
    assert.equal(run?.lifecycleState, 'completed');
    const events = await fixture.core.runCoordinator.readEvents({ runId, afterSeq: 0, limit: 100 });
    assert.ok(events);
    const completedEvent = events.events.find((event) => (
      event.type === 'run.state_changed' && event.payload.toState === 'completed'
    ));
    assert.ok(completedEvent);
    const captured = completedEvent.payload.workspaceEvidence as {
      state: string;
      workspaceVersionId?: string;
      manifestDigest?: string;
    };
    assert.equal(captured.state, 'captured');
    assert.ok(captured.workspaceVersionId);
    assert.match(captured.manifestDigest || '', /^[a-f0-9]{64}$/);
    const version = fixture.core.evidence.getWorkspaceVersion(captured.workspaceVersionId as never);
    assert.ok(version);
    assert.equal(version.workspaceId, WORKSPACE_ID);
    assert.equal(version.runId, runId);
    assert.equal(version.threadId, thread.id);
    const entries = fixture.core.evidenceStore.listWorkspaceVersionEntries(version.id);
    assert.deepEqual(entries.map((entry) => entry.path), ['source.txt']);
    assert.equal(
      entries[0]?.sha256,
      createHash('sha256').update('version-one').digest('hex'),
    );
  } finally {
    closeFixture(fixture);
  }
});

test('delivery outbox allows current or artifact-pinned evidence and blocks stale unpinned evidence', async () => {
  const fixture = createFixture();
  const gateway = createGateway();
  try {
    const executor = createExecutor(fixture.core, gateway.runtime);
    const initial = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const currentDelivery = createDelivery(fixture.core, 'current', {
      verificationId: initial.id,
      workspaceVersionId: initial.workspaceVersionId,
    });
    assert.equal((await executor.deliveryService.deliver(currentDelivery.id))?.status, 'delivered');
    assert.equal(gateway.sendCount(), 1);

    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'version-two');
    const staleDelivery = createDelivery(fixture.core, 'stale', {
      verificationId: initial.id,
      workspaceVersionId: initial.workspaceVersionId,
    });
    const stale = await executor.deliveryService.deliver(staleDelivery.id);
    assert.equal(stale?.status, 'failed');
    assert.match(stale?.error || '', /Workspace evidence is stale.*renewed verification/i);
    assert.equal(gateway.sendCount(), 1);

    const pinnedBase = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const artifact = await fixture.core.evidence.registerArtifact({
      buffer: 'pinned-test-report',
      source: 'test-report',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: pinnedBase.workspaceVersionId,
      originalName: 'report.txt',
    });
    const pinned = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: pinnedBase.workspaceVersionId,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });
    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'version-three');
    const pinnedWithoutArtifacts = createDelivery(fixture.core, 'pinned-without-artifacts', {
      verificationId: pinned.id,
      workspaceVersionId: pinned.workspaceVersionId,
    });
    const pinnedWithoutArtifactsResult = await executor.deliveryService.deliver(
      pinnedWithoutArtifacts.id,
    );
    assert.equal(pinnedWithoutArtifactsResult?.status, 'failed');
    assert.match(pinnedWithoutArtifactsResult?.error || '', /pinned artifacts/i);
    assert.equal(gateway.sendCount(), 1);

    const pinnedDelivery = createDelivery(fixture.core, 'pinned', {
      verificationId: pinned.id,
      workspaceVersionId: pinned.workspaceVersionId,
      artifactIds: [artifact.artifact.id],
    });
    assert.equal((await executor.deliveryService.deliver(pinnedDelivery.id))?.status, 'delivered');
    assert.equal(gateway.sendCount(), 2);
    const pinnedCheckWithoutArtifacts = await fixture.core.evidence.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      verificationId: pinned.id,
    });
    assert.equal(pinnedCheckWithoutArtifacts.state, 'stale');
    assert.equal(pinnedCheckWithoutArtifacts.reason, 'workspace_changed');
    assert.equal(pinnedCheckWithoutArtifacts.deliveryAllowed, false);

    const pinnedCheck = await fixture.core.evidence.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      verificationId: pinned.id,
      deliveryArtifactIds: [artifact.artifact.id],
    });
    assert.equal(pinnedCheck.state, 'stale');
    assert.equal(pinnedCheck.reason, 'pinned_artifacts');
    assert.equal(pinnedCheck.deliveryAllowed, true);
  } finally {
    closeFixture(fixture);
  }
});

test('delivery evidence bindings fail closed while legacy deliveries remain compatible', async () => {
  const fixture = createFixture();
  const gateway = createGateway();
  try {
    const executor = createExecutor(fixture.core, gateway.runtime);
    const legacy = createDelivery(fixture.core, 'legacy');
    assert.equal((await executor.deliveryService.deliver(legacy.id))?.status, 'delivered');
    assert.equal(gateway.sendCount(), 1);

    const missing = createDelivery(fixture.core, 'missing', {
      verificationId: 'verification:missing',
    });
    const missingResult = await executor.deliveryService.deliver(missing.id);
    assert.equal(missingResult?.status, 'failed');
    assert.match(missingResult?.error || '', /Workspace evidence is missing/i);
    assert.equal(gateway.sendCount(), 1);

    const verification = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const strayArtifact = await fixture.core.evidence.registerArtifact({
      buffer: 'unpinned-artifact',
      source: 'stray',
    });
    const unpinned = createDelivery(fixture.core, 'unpinned-artifact', {
      verificationId: verification.id,
      artifactIds: [strayArtifact.artifact.id],
    });
    const unpinnedResult = await executor.deliveryService.deliver(unpinned.id);
    assert.equal(unpinnedResult?.status, 'failed');
    assert.match(unpinnedResult?.error || '', /unpinned workspace artifact/i);
    assert.equal(gateway.sendCount(), 1);

    assert.throws(
      () => createDelivery(fixture.core, 'malformed', { verificationId: '' }),
      /verificationId/,
    );
    const noValidatorRecord = createDelivery(fixture.core, 'no-validator', {
      verificationId: verification.id,
    });
    const noValidator = new DeliveryOutboxService(
      fixture.core.deliveries,
      () => gateway.runtime,
      () => true,
    );
    const noValidatorResult = await noValidator.deliver(noValidatorRecord.id);
    assert.equal(noValidatorResult?.status, 'failed');
    assert.match(noValidatorResult?.error || '', /cannot be validated/i);
    assert.equal(gateway.sendCount(), 1);
  } finally {
    closeFixture(fixture);
  }
});

test('delivery outbox fails closed when a cited artifact blob is tampered', async () => {
  const fixture = createFixture();
  const gateway = createGateway();
  try {
    const executor = createExecutor(fixture.core, gateway.runtime);
    const initial = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const artifact = await fixture.core.evidence.registerArtifact({
      buffer: 'signed-report',
      source: 'test-report',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: initial.workspaceVersionId,
      originalName: 'report.txt',
    });
    const verification = await fixture.core.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: initial.workspaceVersionId,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });
    const delivery = createDelivery(fixture.core, 'tampered-artifact', {
      verificationId: verification.id,
      workspaceVersionId: verification.workspaceVersionId,
      artifactIds: [artifact.artifact.id],
    });
    writeFileSync(
      join(
        fixture.core.artifactStore.rootDir,
        'sha256',
        artifact.artifact.sha256.slice(0, 2),
        artifact.artifact.sha256,
      ),
      'tampered-report',
    );
    const result = await executor.deliveryService.deliver(delivery.id);
    assert.equal(result?.status, 'failed');
    assert.match(result?.error || '', /integrity/i);
    assert.equal(gateway.sendCount(), 0);
  } finally {
    closeFixture(fixture);
  }
});
