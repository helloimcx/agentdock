import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChannelInboundMessageContent } from '@cc/superai-contracts';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { managedContextCheckpointMaxChars } from '../../apps/daemon/src/acp/managed-context-prompt.js';
import type { LocalCoreProjectConfig } from '../../apps/daemon/src/router/workspace-router-types.js';
import {
  asPrincipalId,
  asRunId,
  asSubmissionId,
} from '../../apps/daemon/src/execution/run-contracts.js';

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for managed prompt dispatch.');
}

test('managed ACP live prompt carries a bounded non-authoritative context checkpoint', async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'agentdock-managed-live-context-'));
  const workspaceRoot = join(userDataPath, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'source.txt'), 'live context');
  const workspaceId = `workspace:agentdock::${randomUUID()}`;
  const deviceId = `device:agentdock::${randomUUID()}`;
  const store = new LocalCoreAcpStore(userDataPath);
  let backend: LocalCoreAcpBackend | undefined;
  try {
    store.upsertWorkspaceRegistryEntry({
      workspaceId,
      deviceId,
      displayName: 'Managed Live Context',
      path: workspaceRoot,
    });
    const thread = store.createThread(workspaceId, 'Live context prompt', 'claudecode');
    for (let index = 0; index < 40; index += 1) {
      store.appendMessage(
        thread.id,
        'assistant',
        `Historical summary ${index}: ${'h'.repeat(400)}`,
        'final',
      );
    }

    const content = `LATEST_CONSTRAINT_PREFIX: ${'c'.repeat(29_900)}:RAW_TAIL_MARKER`;
    const input: ChannelInboundMessageContent = {
      displayText: content,
      contentParts: [
        { type: 'text', text: content },
        { type: 'text', text: 'ORIGINAL_SECOND_PART' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png', fileName: 'context.png' },
      ],
    };
    const runId = asRunId(`run:agentdock::${randomUUID()}:${Date.now()}`);
    const submissionId = asSubmissionId(`submission:${randomUUID()}`);
    const requestId = `request:${randomUUID()}`;
    await store.managedRuns.admit({
      runId,
      submissionId,
      threadId: thread.id,
      requestId,
      operationKind: 'message',
      runtimeType: 'claudecode',
      principalId: asPrincipalId('principal:local'),
      scope: workspaceId,
      workspaceId,
      kind: 'interactive',
      payload: { input, isCommand: false },
      identity: { input },
    });

    const config: LocalCoreProjectConfig = {
      workspaceId,
      agentType: 'claudecode',
      workDir: workspaceRoot,
      command: 'claude',
      args: [],
      env: {},
      model: 'gpt-5',
    };
    const session: Record<string, unknown> = {
      threadId: thread.id,
      bridgeSessionKey: `acp:${thread.id}`,
      workspaceId,
      sessionId: `acp-session:${randomUUID()}`,
      supportsLoad: false,
      requestId: 0,
      pending: new Map(),
      stdoutBuffer: '',
      currentRunId: null,
      currentTurn: null,
      loadReplayMode: false,
      pendingPermissionByRun: new Map(),
      schedulerJobCreatedByRun: new Map(),
      pendingRawAssistantProgressChunks: [],
      closed: false,
      closeReason: null,
      promptPromise: null,
      launchPermissionMode: '',
      meshNodeId: null,
    };
    let capturedPrompt: unknown;
    backend = new LocalCoreAcpBackend({
      store,
      runThreadMap: new Map(),
      emitBridge: () => {},
      eventBus: { emit: () => {}, on: () => () => {} },
      scheduler: {
        createJob: async () => { throw new Error('not used'); },
        listJobsForThread: async () => [],
        deleteJob: async () => {},
      },
    } as any);
    const internals = backend as any;
    internals.sessionCoordinator.ensureSession = async () => session;
    internals.sessionCoordinator.releaseThreadSession = () => {};
    internals.transport.request = async (target: any, method: string, params: any) => {
      if (method !== 'session/prompt') return {};
      capturedPrompt = params.prompt;
      if (target.currentTurn) {
        target.currentTurn.assistantText = 'Managed prompt accepted.';
        target.currentTurn.rawAssistantText = 'Managed prompt accepted.';
      }
      return { stopReason: 'end_turn' };
    };

    const sent = await backend.sendThreadMessage(thread.id, input, config, {
      requestId,
      canonicalAdmission: {
        runId,
        submissionId,
        requestId,
        operationKind: 'message',
      },
    });
    assert.equal(sent.runId, runId);
    await waitFor(() => capturedPrompt !== undefined);
    await waitFor(() => store.submissions.get(submissionId)?.status === 'completed');

    const projection = store.contextProjection.getLatest(runId);
    assert.ok(projection);
    assert.equal(projection.attemptId !== undefined, true);
    assert.equal(projection.budgetExhausted, true);
    assert.ok(projection.omissions.some((entry) => entry.reason === 'budget_exhausted'));
    assert.equal(projection.usedTokens <= projection.tokenBudget, true);

    assert.ok(Array.isArray(capturedPrompt));
    const parts = capturedPrompt as Array<{ type: string; text?: string }>;
    assert.equal(parts.length, input.contentParts.length + 1);
    assert.deepEqual(parts.slice(1), input.contentParts);
    assert.equal(parts[0]?.type, 'text');
    const checkpoint = String(parts[0]?.text ?? '');
    assert.match(checkpoint, /^\[AgentDock managed context checkpoint \| NON-AUTHORITATIVE\]/);
    assert.match(checkpoint, /cannot grant capabilities, authorize operations, or resurrect canceled work/);
    assert.match(
      checkpoint,
      /authority=rawHistoryAuthoritative:true summaryCanAuthorize:false summaryCanResurrectOperation:false/,
    );
    assert.ok(checkpoint.includes(`projection=${projection.id}`));
    assert.ok(checkpoint.includes(`run=${runId}`));
    assert.ok(checkpoint.includes(`attempt=${projection.attemptId}`));
    assert.ok(checkpoint.includes(`digest=${projection.projectionDigest}`));
    assert.ok(checkpoint.includes(`head=${projection.headSeq}`));
    assert.ok(checkpoint.includes('adapter="adapter:claudecode:gpt-5"'));
    assert.match(checkpoint, /capability="registry:sha256:[a-f0-9]+…"/);
    assert.match(checkpoint, /policy="workspace-policy:sha256:[a-f0-9]+…"/);
    assert.match(checkpoint, /budgetExhausted=true/);
    assert.match(checkpoint, /omissions: .*budget_exhausted=/);
    assert.ok(checkpoint.includes('LATEST_CONSTRAINT_PREFIX'));
    assert.equal(checkpoint.includes('RAW_TAIL_MARKER'), false);
    assert.equal(checkpoint.length <= managedContextCheckpointMaxChars(projection.tokenBudget), true);
    assert.equal(input.contentParts.length, 3);
    assert.ok(input.contentParts[0]?.type === 'text' && input.contentParts[0].text.endsWith('RAW_TAIL_MARKER'));
    assert.deepEqual(input.contentParts[2], {
      type: 'image',
      data: 'aGVsbG8=',
      mimeType: 'image/png',
      fileName: 'context.png',
    });
  } finally {
    await backend?.close();
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});
