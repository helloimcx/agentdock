import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  LOCALCORE_ACP_AGENT_TYPE,
  type RunId,
} from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { resolveManagedContextProjection } from '../../apps/daemon/src/acp/managed-context-prompt.js';
import { prepareManagedRunDispatch } from '../../apps/daemon/src/acp/managed-run-dispatch-support.js';
import type { LocalCoreProjectConfig } from '../../apps/daemon/src/router/workspace-router-types.js';
import {
  asPrincipalId,
  asRunId,
  asSubmissionId,
  type RunFence,
} from '../../apps/daemon/src/execution/run-contracts.js';

const WORKSPACE_ID = `workspace:agentdock::${randomUUID()}`;
const DEVICE_ID = `device:agentdock::${randomUUID()}`;
const PRINCIPAL_ID = asPrincipalId(`principal:agentdock::${randomUUID()}`);
const CONFIG_DIGEST = `config:sha256:${'1'.repeat(16)}`;
const BOUNDARY_DIGEST = `boundary:sha256:${'2'.repeat(16)}`;

interface Fixture {
  readonly userDataPath: string;
  readonly core: LocalCoreAcpStore;
  readonly config: LocalCoreProjectConfig;
  close(): void;
}

function createFixture(): Fixture {
  const userDataPath = mkdtempSync(join(tmpdir(), 'agentdock-managed-context-window-'));
  const workspaceRoot = join(userDataPath, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'source.txt'), 'context window');
  const core = new LocalCoreAcpStore(userDataPath);
  core.upsertWorkspaceRegistryEntry({
    workspaceId: WORKSPACE_ID,
    displayName: 'Managed Context Window',
    path: workspaceRoot,
    deviceId: DEVICE_ID,
  });
  return {
    userDataPath,
    core,
    config: {
      workspaceId: WORKSPACE_ID,
      agentType: LOCALCORE_ACP_AGENT_TYPE,
      workDir: workspaceRoot,
      command: 'node',
      args: [],
      env: {},
      model: 'gpt-5',
    },
    close() {
      core.close();
      rmSync(userDataPath, { recursive: true, force: true });
    },
  };
}

async function admitAndBegin(
  core: LocalCoreAcpStore,
  input: { readonly threadId: string; readonly content: string },
): Promise<{
  readonly fence: RunFence;
  readonly runId: RunId;
  readonly submission: NonNullable<ReturnType<LocalCoreAcpStore['submissions']['get']>>;
}> {
  const runId = asRunId(`run:agentdock::${randomUUID()}:${Date.now()}`);
  const submissionId = asSubmissionId(`submission:${randomUUID()}`);
  const requestId = `request:${randomUUID()}`;
  await core.managedRuns.admit({
    runId,
    submissionId,
    threadId: input.threadId,
    requestId,
    operationKind: 'message',
    runtimeType: LOCALCORE_ACP_AGENT_TYPE,
    principalId: PRINCIPAL_ID,
    scope: WORKSPACE_ID,
    workspaceId: WORKSPACE_ID,
    kind: 'interactive',
    payload: { input: input.content, isCommand: false },
    identity: { input: input.content },
  });
  const attached = core.submissions.attachPreAdmitted({
    threadId: input.threadId,
    requestId,
    operationKind: 'message',
    runtimeType: LOCALCORE_ACP_AGENT_TYPE,
    runId,
    submissionId,
  }, () => {
    const message = core.appendMessageInTransaction(
      input.threadId,
      'user',
      input.content,
      'final',
    );
    return { messageId: message.id };
  });
  const fence = await core.managedRuns.begin(runId, {
    runtimeType: LOCALCORE_ACP_AGENT_TYPE,
    configDigest: CONFIG_DIGEST,
    boundaryDigest: BOUNDARY_DIGEST,
  });
  assert.ok(fence);
  return { fence, runId, submission: attached.submission };
}

test('managed context collection marks bounded thread history omissions explicitly', async () => {
  const fixture = createFixture();
  try {
    const { core } = fixture;
    const thread = core.createThread(
      WORKSPACE_ID,
      'Bounded thread history',
      LOCALCORE_ACP_AGENT_TYPE,
    );
    for (let index = 0; index < 1001; index += 1) {
      core.appendMessage(
        thread.id,
        'user',
        `Historical constraint ${index}: keep workspace state consistent.`,
        'final',
      );
    }
    const content = 'Latest constraint: preserve the deployment invariant.';
    const admitted = await admitAndBegin(core, { threadId: thread.id, content });
    const { projection } = await prepareManagedRunDispatch({
      store: core,
      submission: admitted.submission,
      config: fixture.config,
      fence: admitted.fence,
    });

    assert.ok(projection.omissions.some((entry) => (
      entry.sourceId === 'thread-history-window'
      && entry.reason === 'context_window_truncated'
    )));
    assert.ok(projection.sourceStartSeq < 3);
    assert.ok(projection.workspaceVersionId);
    const workspaceVersion = core.evidence.getWorkspaceVersion(projection.workspaceVersionId);
    assert.equal(workspaceVersion?.workspaceId, WORKSPACE_ID);
    assert.deepEqual(await resolveManagedContextProjection(core, admitted.runId), projection);
    core.updateWorkspaceSecuritySettings(WORKSPACE_ID, {
      permissions: { 'command.execute': 'deny' },
    });
    assert.equal(await resolveManagedContextProjection(core, admitted.runId), undefined);
    const latest = projection.constraints.find((entry) => entry.content === content);
    assert.ok(latest);
    assert.equal(latest.truncated, false);
    assert.equal(projection.usedTokens <= projection.tokenBudget, true);
  } finally {
    fixture.close();
  }
});

test('managed context collection reads the exact event head beyond one thousand events', async () => {
  const fixture = createFixture();
  try {
    const { core } = fixture;
    const thread = core.createThread(
      WORKSPACE_ID,
      'Long event stream',
      LOCALCORE_ACP_AGENT_TYPE,
    );
    const admitted = await admitAndBegin(core, {
      threadId: thread.id,
      content: 'Read the exact tail event identity.',
    });
    let lastEventId = '';
    for (let index = 0; index < 1005; index += 1) {
      const appended = await core.runCoordinator.appendEvent({
        fence: admitted.fence,
        expectedState: 'running',
        type: 'attempt.state_changed',
        payload: { probe: index },
      });
      lastEventId = appended.event.id;
    }
    const snapshot = await core.runCoordinator.getSnapshot(admitted.runId);
    assert.ok(snapshot && snapshot.lastEventSeq > 1000);

    const { projection } = await prepareManagedRunDispatch({
      store: core,
      submission: admitted.submission,
      config: fixture.config,
      fence: admitted.fence,
    });
    assert.equal(projection.headSeq, snapshot.lastEventSeq);
    assert.equal(projection.headEventId, lastEventId);
  } finally {
    fixture.close();
  }
});
