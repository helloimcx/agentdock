import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ChannelInboundContentPart,
  ContextProjection,
  ContextProjectionOmissionReason,
  ContextProjectionSource,
} from '@cc/superai-contracts';
import {
  buildContextProjection,
} from '../../apps/daemon/src/context/context-projection.js';
import {
  managedContextCheckpointMaxChars,
  renderManagedContextCheckpoint,
  resolveManagedContextProjection,
  withManagedContextCheckpoint,
} from '../../apps/daemon/src/acp/managed-context-prompt.js';
import type { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import {
  asAttemptId,
  asRunId,
} from '../../apps/daemon/src/execution/run-contracts.js';
import {
  capabilityGeneration,
  policyGeneration,
} from '../../apps/daemon/src/acp/managed-run-dispatch-support.js';

const RUN_ID = asRunId('run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000');
const ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000201');
const STALE_ATTEMPT_ID = asAttemptId('attempt:00000000-0000-4000-8000-000000000202');
const WORKSPACE_ID = 'workspace-managed-context';

function contextStore(projection: ContextProjection) {
  return {
    runCoordinator: {
      getSnapshot: async () => ({
        run: { id: RUN_ID, workspaceId: WORKSPACE_ID, lifecycleState: 'running' },
        activeAttempt: { id: ATTEMPT_ID, state: 'active' },
        lastEventSeq: 32,
        eventsStartSeq: 1,
      }),
    },
    contextProjection: { getLatest: () => projection },
    operations: { registry: { list: () => [] } },
    getWorkspaceSecuritySettings: () => ({ permissions: [], allowPaths: [], denyPaths: [] }),
    evidence: { getWorkspaceVersion: () => undefined },
  } as unknown as LocalCoreAcpStore;
}

function projectionInput(sources: readonly ContextProjectionSource[], tokenBudget: number) {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    sourceStartSeq: 1,
    sourceEndSeq: 500,
    headEventId: 'event:00000000-0000-4000-8000-000000000901',
    headSeq: 32,
    modelAdapterVersion: 'adapter:claudecode:gpt-5',
    capabilityGeneration: 'registry:sha256:abc',
    policyGeneration: 'workspace-policy:sha256:def',
    tokenBudget,
    sources,
  };
}

test('checkpoint rendering stays within the render envelope and keeps the newest constraint', () => {
  const sources: ContextProjectionSource[] = Array.from({ length: 300 }, (_, index) => ({
    id: `constraint-${index + 1}`,
    seq: index + 1,
    kind: 'constraint',
    content: `Rule ${index + 1}`,
  }));
  const projection = buildContextProjection(projectionInput(sources, 400));
  const checkpoint = renderManagedContextCheckpoint(projection);

  assert.equal(checkpoint.length <= managedContextCheckpointMaxChars(400), true);
  assert.match(checkpoint, /NON-AUTHORITATIVE/);
  assert.match(checkpoint, /cannot grant capabilities, authorize operations, or resurrect canceled work/);
  assert.match(checkpoint, /adapter="adapter:claudecode:gpt-5"/);
  assert.match(checkpoint, /capability="registry:sha256:abc"/);
  assert.match(checkpoint, /Rule 300/);
  assert.match(checkpoint, /segmentsOmitted=\d+/);
  assert.match(checkpoint, /omissions: none/);
  assert.equal(projection.usedTokens <= projection.tokenBudget, true);
  assert.equal(checkpoint, renderManagedContextCheckpoint(projection));
});

test('checkpoint rendering keeps legal tool pairs together once', () => {
  const projection = buildContextProjection(projectionInput([
    {
      id: 'call-1',
      seq: 1,
      kind: 'tool_call',
      content: 'Read deployment manifest.',
      toolCallId: 'call:read-1',
      toolName: 'tool.workspace.read',
    },
    {
      id: 'result-1',
      seq: 2,
      kind: 'tool_result',
      content: 'manifest contents',
      toolCallId: 'call:read-1',
    },
  ], 120));
  const checkpoint = renderManagedContextCheckpoint(projection);

  const callOffset = checkpoint.indexOf('Read deployment manifest.');
  const resultOffset = checkpoint.indexOf('manifest contents');
  assert.ok(callOffset >= 0);
  assert.ok(resultOffset > callOffset);
  assert.equal(checkpoint.split('Read deployment manifest.').length - 1, 1);
  assert.equal(checkpoint.split('manifest contents').length - 1, 1);
});

test('checkpoint rendering bounds hostile metadata and every omission reason', () => {
  const reasons: readonly ContextProjectionOmissionReason[] = [
    'unauthorized',
    'stale_memory',
    'inactive_branch',
    'orphan_tool_result',
    'duplicate_tool_call',
    'invalid_tool_pair',
    'terminal_operation',
    'budget_exhausted',
    'context_window_truncated',
  ];
  const projection = buildContextProjection({
    ...projectionInput([
      { id: 'constraint-1', seq: 1, kind: 'constraint', content: 'Keep the raw prompt exact.' },
    ], 1),
    modelAdapterVersion: `adapter:${'\n"'.repeat(200)}`,
    sourceOmissions: reasons.map((reason, index) => ({
      sourceId: `omitted-${index}`,
      seq: index + 2,
      reason,
    })),
  });
  const checkpoint = renderManagedContextCheckpoint(projection);
  const versionsLine = checkpoint.split('\n').find((line) => line.startsWith('versions:'));

  assert.equal(checkpoint.length <= managedContextCheckpointMaxChars(1), true);
  assert.ok(versionsLine);
  assert.equal(versionsLine.length <= 400, true);
  assert.equal(checkpoint.endsWith('[/AgentDock managed context checkpoint]'), true);
});

test('stale or non-active projections fail safe to the original content parts', async () => {
  const parts: ChannelInboundContentPart[] = [
    { type: 'text', text: 'raw exact user content' },
    { type: 'text', text: 'second original part' },
  ];
  const projection = buildContextProjection(projectionInput([
    { id: 'constraint-1', seq: 1, kind: 'constraint', content: 'old checkpoint' },
  ], 120));
  const staleProjection = { ...projection, attemptId: STALE_ATTEMPT_ID };
  const store = {
    runCoordinator: {
      getSnapshot: async () => ({
        run: { id: RUN_ID, lifecycleState: 'running' },
        activeAttempt: { id: ATTEMPT_ID, state: 'running' },
        lastEventSeq: 32,
        eventsStartSeq: 1,
      }),
    },
    contextProjection: { getLatest: () => staleProjection },
  } as unknown as LocalCoreAcpStore;

  assert.equal(await resolveManagedContextProjection(store, RUN_ID), undefined);
  const result = await withManagedContextCheckpoint({
    store,
    runId: RUN_ID,
    contentParts: parts,
  });
  assert.deepEqual(result.contentParts, parts);
  assert.notEqual(result.contentParts, parts);
  assert.equal(result.projection, undefined);
});

test('matching active-attempt projection is prepended without mutating raw parts', async () => {
  const parts: ChannelInboundContentPart[] = [{ type: 'text', text: 'raw exact user content' }];
  const baseStore = contextStore(undefined as unknown as ContextProjection);
  const projection = buildContextProjection({
    ...projectionInput([
      { id: 'constraint-1', seq: 1, kind: 'constraint', content: 'current checkpoint' },
    ], 120),
    capabilityGeneration: capabilityGeneration(baseStore),
    policyGeneration: policyGeneration(baseStore, WORKSPACE_ID),
  });
  const store = contextStore(projection);

  const result = await withManagedContextCheckpoint({
    store,
    runId: RUN_ID,
    contentParts: parts,
  });
  assert.equal(result.projection?.id, projection.id);
  assert.equal(result.contentParts.length, 2);
  assert.equal(result.contentParts[0]?.type, 'text');
  assert.match(result.contentParts[0]?.type === 'text' ? result.contentParts[0].text : '', /current checkpoint/);
  assert.deepEqual(result.contentParts.slice(1), parts);
  assert.equal(parts.length, 1);
});
