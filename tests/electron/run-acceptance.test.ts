import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { OperationBarrierError } from '../../apps/daemon/src/execution/operation-contracts.js';
import {
  RunConflictError,
  asAttemptId,
  asOperationId,
  asPrincipalId,
  asRunId,
  asSubmissionId,
} from '../../apps/daemon/src/execution/run-contracts.js';
import type { RunFence } from '../../apps/daemon/src/execution/run-contracts.js';

const WORKSPACE_ID = `workspace:run-acceptance::${randomUUID()}`;
const PRINCIPAL_ID = asPrincipalId('principal:run-acceptance');
const BOOT_ID = 'boot:run-acceptance';

interface Fixture {
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly store: LocalCoreAcpStore;
  readonly threadId: string;
  readonly close: () => void;
}

function createFixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-run-acceptance-'));
  const workspaceRoot = join(directory, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  const store = new LocalCoreAcpStore(directory);
  const thread = store.createThread(WORKSPACE_ID, 'Run acceptance', 'localcore-acp');
  return {
    directory,
    workspaceRoot,
    store,
    threadId: thread.id,
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function admitAndClaim(
  fixture: Fixture,
  input: { readonly suffix: string; readonly acceptance?: unknown },
): Promise<{ readonly runId: ReturnType<typeof asRunId>; readonly fence: RunFence }> {
  const runId = asRunId(`run:agentdock::${randomUUID()}:${Date.now()}`);
  const payload = {
    prompt: `Acceptance test ${input.suffix}`,
    ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
  };
  await fixture.store.managedRuns.admit({
    runId,
    submissionId: asSubmissionId(`submission:${randomUUID()}`),
    threadId: fixture.threadId,
    requestId: `request:${randomUUID()}`,
    operationKind: 'message',
    runtimeType: 'localcore-acp',
    principalId: PRINCIPAL_ID,
    workspaceId: WORKSPACE_ID,
    kind: 'external',
    payload,
    identity: payload,
  });
  const claimed = await fixture.store.runCoordinator.claimRun({
    runId,
    attemptId: asAttemptId(`attempt:${randomUUID()}`),
    owner: 'worker:acceptance',
    bootId: BOOT_ID,
    runtimeType: 'localcore-acp',
    configDigest: 'config:sha256:1111111111111111',
    boundaryDigest: 'boundary:sha256:2222222222222222',
    leaseTtlMs: 300_000,
    expectedState: 'queued',
  });
  return {
    runId,
    fence: {
      runId,
      attemptId: claimed.attempt.id,
      epoch: claimed.attempt.epoch,
      owner: claimed.attempt.workerId,
      bootId: BOOT_ID,
    },
  };
}

function workspaceEvidence(version: {
  readonly id: string;
  readonly manifestDigest: string;
}) {
  return {
    state: 'captured',
    workspaceVersionId: version.id,
    manifestDigest: version.manifestDigest,
  };
}

async function registerPassedVerification(input: {
  readonly fixture: Fixture;
  readonly runId: ReturnType<typeof asRunId>;
  readonly kind: string;
  readonly withArtifact: boolean;
}) {
  const version = await input.fixture.store.evidence.captureWorkspaceVersion({
    workspaceId: WORKSPACE_ID,
    rootPath: input.fixture.workspaceRoot,
    source: 'acceptance-test',
    runId: input.runId,
    threadId: input.fixture.threadId,
  });
  const artifact = input.withArtifact
    ? await input.fixture.store.evidence.registerArtifact({
        buffer: `${input.kind}:${version.id}`,
        source: 'acceptance-artifact',
        workspaceId: WORKSPACE_ID,
        workspaceVersionId: version.id,
        runId: input.runId,
        threadId: input.fixture.threadId,
      })
    : undefined;
  const verification = await input.fixture.store.evidence.registerVerification({
    workspaceId: WORKSPACE_ID,
    workspaceVersionId: version.id,
    runId: input.runId,
    threadId: input.fixture.threadId,
    kind: input.kind,
    toolName: 'node:test',
    status: 'passed',
    ...(artifact ? { artifactId: artifact.artifact.id } : {}),
  });
  return { version, artifact, verification };
}

test('completion requires passed immutable artifact evidence and a matching completion Workspace', async () => {
  const fixture = createFixture();
  try {
    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'version-one');
    const { runId, fence } = await admitAndClaim(fixture, {
      suffix: '-accepted',
      acceptance: {
        required_verifications: [{ kind: 'test', require_artifact: true }],
      },
    });
    const first = await registerPassedVerification({
      fixture,
      runId,
      kind: 'test',
      withArtifact: true,
    });

    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /captured Workspace version/i.test(error.message)
      ),
    );

    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'version-two');
    const changed = await fixture.store.evidence.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      source: 'managed-run-completion',
      runId,
      threadId: fixture.threadId,
    });
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({
        fence,
        payload: { workspaceEvidence: workspaceEvidence(changed) },
      }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /Workspace changed after verification/i.test(error.message)
      ),
    );

    const renewed = await registerPassedVerification({
      fixture,
      runId,
      kind: 'test',
      withArtifact: true,
    });
    const completed = await fixture.store.runCoordinator.completeRun({
      fence,
      payload: { workspaceEvidence: workspaceEvidence(changed) },
    });
    assert.equal(completed.run.lifecycleState, 'completed');
    const evidence = completed.event.payload.acceptanceEvidence as {
      status: string;
      workspaceVersionId: string;
      verifications: Array<{ id: string; artifactIds: string[] }>;
    };
    assert.equal(evidence.status, 'passed');
    assert.equal(evidence.workspaceVersionId, changed.id);
    assert.equal(evidence.verifications[0]?.id, renewed.verification.id);
    assert.deepEqual(evidence.verifications[0]?.artifactIds, [
      renewed.artifact?.artifact.id,
    ]);
    assert.notEqual(renewed.version.id, first.version.id);
  } finally {
    fixture.close();
  }
});

test('completion acceptance fails closed for missing, failed, or unbound verification evidence', async () => {
  const fixture = createFixture();
  try {
    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'acceptance-negative');
    const { runId, fence } = await admitAndClaim(fixture, {
      suffix: '-rejected',
      acceptance: { required_verifications: [{ kind: 'test' }] },
    });
    const version = await fixture.store.evidence.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: fixture.workspaceRoot,
      source: 'managed-run-completion',
      runId,
      threadId: fixture.threadId,
    });
    const payload = { workspaceEvidence: workspaceEvidence(version) };

    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence, payload }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /has not passed/i.test(error.message)
      ),
    );

    await fixture.store.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId,
      threadId: fixture.threadId,
      kind: 'test',
      toolName: 'node:test',
      status: 'failed',
    });
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence, payload }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /has not passed/i.test(error.message)
      ),
    );

    await fixture.store.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId,
      threadId: fixture.threadId,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence, payload }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /immutable artifact/i.test(error.message)
      ),
    );
    assert.equal(
      (await fixture.store.runCoordinator.getRun(runId))?.lifecycleState,
      'running',
    );
  } finally {
    fixture.close();
  }
});

test('completion acceptance fails closed when verified artifact blobs are corrupt or missing', async () => {
  const fixture = createFixture();
  try {
    writeFileSync(join(fixture.workspaceRoot, 'source.txt'), 'completion-integrity');
    const { runId, fence } = await admitAndClaim(fixture, {
      suffix: '-integrity',
      acceptance: { required_verifications: [{ kind: 'test', require_artifact: true }] },
    });
    const evidence = await registerPassedVerification({
      fixture,
      runId,
      kind: 'test',
      withArtifact: true,
    });
    assert.ok(evidence.artifact);
    const payload = { workspaceEvidence: workspaceEvidence(evidence.version) };
    const blobPath = join(
      fixture.store.artifactStore.rootDir,
      'sha256',
      evidence.artifact.artifact.sha256.slice(0, 2),
      evidence.artifact.artifact.sha256,
    );
    writeFileSync(blobPath, 'tampered-after-verification');
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence, payload }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /integrity/i.test(error.message)
      ),
    );
    assert.equal(
      (await fixture.store.runCoordinator.getRun(runId))?.lifecycleState,
      'running',
    );

    rmSync(blobPath);
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence, payload }),
      (error: unknown) => (
        error instanceof RunConflictError
        && error.code === 'RUN_ACCEPTANCE_NOT_SATISFIED'
        && /integrity/i.test(error.message)
      ),
    );
    assert.equal(
      (await fixture.store.runCoordinator.getRun(runId))?.lifecycleState,
      'running',
    );

    writeFileSync(blobPath, `test:${evidence.version.id}`);
    const completed = await fixture.store.runCoordinator.completeRun({ fence, payload });
    assert.equal(completed.run.lifecycleState, 'completed');
  } finally {
    fixture.close();
  }
});

test('observed active operations block terminal transitions and undeclared acceptance is recorded', async () => {
  const fixture = createFixture();
  try {
    const { runId, fence } = await admitAndClaim(fixture, { suffix: '-observed' });
    const operationId = asOperationId(`acp-observed:${randomUUID()}`);
    const operationKey = `acp:${randomUUID()}`;
    await fixture.store.operations.recordObservedOperation({
      runId,
      fence,
      attemptEpoch: fence.epoch,
      operationId,
      operationKey,
      canonicalInputDigest: 'a'.repeat(64),
      state: 'running',
      providerIdentity: 'local-acp',
    });
    await assert.rejects(
      fixture.store.runCoordinator.completeRun({ fence }),
      (error: unknown) => (
        error instanceof OperationBarrierError
        && error.blocker.kind === 'active_batch'
        && error.blocker.operationId === operationId
      ),
    );
    assert.equal(
      (await fixture.store.runCoordinator.getRun(runId))?.lifecycleState,
      'running',
    );

    await fixture.store.operations.recordObservedOperation({
      runId,
      fence,
      attemptEpoch: fence.epoch,
      operationId,
      operationKey,
      canonicalInputDigest: 'a'.repeat(64),
      state: 'completed',
      providerIdentity: 'local-acp',
    });
    const completed = await fixture.store.runCoordinator.completeRun({ fence });
    assert.deepEqual(completed.event.payload.acceptanceEvidence, {
      status: 'not_declared',
    });
  } finally {
    fixture.close();
  }
});
