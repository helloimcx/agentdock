import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ThreadGetOptions } from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { ExternalService } from '../../apps/daemon/src/runtime/external-service.js';

const RUN_ID = 'run:agentdock::d41b7c2e-8a35-4f19-9c6d-3e7a1b5f0c88:1790900000000';
const CUTOFF = '2026-11-02T01:00:00.000Z';
const PRINCIPAL_ID = 'principal:external';

function backdateMessageTimestamp(dbPath: string, messageId: string, timestamp: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE messages SET timestamp=? WHERE id=?').run(timestamp, messageId);
  } finally {
    db.close();
  }
}

function createHarness(options: { startedAt?: string } = {}) {
  const userDataPath = mkdtempSync(join(tmpdir(), 'external-run-snapshot-'));
  const dbPath = join(userDataPath, 'runtime', 'local-core.db');
  const store = new LocalCoreAcpStore(userDataPath);
  const thread = store.createThread('workspace-agentdock', 'Snapshot thread');
  store.updateRun(RUN_ID, thread.id, 'running');
  const createdTask = store.createAgentTask({
    workspaceId: 'workspace-agentdock',
    deviceId: 'device:agentdock::11111111-1111-4111-8111-111111111111',
    runtimeId: 'pi',
    threadId: thread.id,
    runId: RUN_ID,
    title: 'Snapshot task',
    prompt: 'Snapshot test',
    status: 'running',
  });
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "UPDATE runs SET lifecycle_state = 'running', kind = 'legacy' WHERE id = ?",
    ).run(RUN_ID);
    db.prepare(
      'UPDATE agent_tasks SET created_at = ?, started_at = ? WHERE id = ?',
    ).run(options.startedAt ?? '', options.startedAt ?? null, createdTask.taskId);
  } finally {
    db.close();
  }
  const task = store.getAgentTaskByRunId(RUN_ID);
  assert.ok(task);
  store.upsertExternalProject({
    userId: PRINCIPAL_ID,
    principalId: PRINCIPAL_ID,
    externalProjectId: 'project-external',
    workspaceId: 'workspace-agentdock',
    workspacePath: userDataPath,
    displayName: 'External snapshot project',
    agentType: 'pi',
    providerId: 'provider-managed',
    createdAt: CUTOFF,
    updatedAt: CUTOFF,
  });
  store.upsertExternalThread({
    userId: PRINCIPAL_ID,
    principalId: PRINCIPAL_ID,
    externalProjectId: 'project-external',
    externalThreadId: 'external-thread',
    workspaceId: 'workspace-agentdock',
    threadId: thread.id,
    workspacePath: userDataPath,
    createdAt: CUTOFF,
    updatedAt: CUTOFF,
  });
  const getThreadCalls: Array<{ threadId: string; options?: ThreadGetOptions }> = [];
  const knowledgeCalls: string[] = [];
  const workspaceRouter = {
    getThread: (threadId: string, options?: ThreadGetOptions) => {
      getThreadCalls.push({ threadId, options });
      return Promise.resolve(store.getThread(threadId, [], options));
    },
    listAssistantRunMessagesSince: (threadId: string, sinceIso: string, options?: { includeToolCall?: boolean }) => {
      return Promise.resolve(store.listAssistantRunMessagesSince(threadId, sinceIso, options));
    },
    listThreadKnowledgeBaseIds: async (threadId: string) => {
      knowledgeCalls.push(threadId);
      return ['kb-snapshot'];
    },
    getThreadSessionKey: (threadId: string) => `localcore-acp:workspace-agentdock::${threadId}`,
  };
  const service = new ExternalService(
    store,
    workspaceRouter as never,
    {
      readRuntimeConfig: async () => store.readRuntimeConfig(),
      saveRuntimeConfig: async (config: Parameters<typeof store.saveRuntimeConfig>[0]) => store.saveRuntimeConfig(config),
    },
    join(userDataPath, 'user-data'),
  );
  return { thread, task, store, service, getThreadCalls, knowledgeCalls, userDataPath, dbPath };
}

test('getRunSnapshot hydrates only the run-window assistant messages', async () => {
  const {
    thread,
    store,
    service,
    getThreadCalls,
    knowledgeCalls,
    userDataPath,
    dbPath,
  } = createHarness({ startedAt: CUTOFF });
  try {
    const userRow = store.appendMessage(thread.id, 'user', 'Run the nightly digest', 'final');
    const oldFinal = store.appendMessage(thread.id, 'assistant', 'Earlier answer', 'final');
    const oldTool = store.appendMessage(
      thread.id,
      'assistant',
      '🔧 Terminal: pnpm test',
      'progress',
      { id: 'call_9', name: 'Terminal', status: 'completed', input: {}, output: 'x'.repeat(4096) },
      'tool',
    );
    const runFinal = store.appendMessage(thread.id, 'assistant', 'Nightly digest body', 'final');
    const runTool = store.appendMessage(
      thread.id,
      'assistant',
      '🔧 Terminal: pnpm lint',
      'progress',
      { id: 'call_10', name: 'Terminal', status: 'completed', input: {}, output: 'y'.repeat(2048) },
      'tool',
      'awaiting_input',
    );
    const runFatTool = store.appendMessage(
      thread.id,
      'assistant',
      '🔧 Terminal: cat big.log',
      'progress',
      { id: 'call_11', name: 'Terminal', status: 'completed', input: {}, output: 'z'.repeat(70000) },
      'tool',
    );
    backdateMessageTimestamp(dbPath, userRow.id, '2026-11-02T00:59:00.000Z');
    backdateMessageTimestamp(dbPath, oldFinal.id, '2026-11-02T00:59:30.000Z');
    backdateMessageTimestamp(dbPath, oldTool.id, '2026-11-02T00:59:45.000Z');
    backdateMessageTimestamp(dbPath, runFinal.id, '2026-11-02T01:00:05.000Z');
    backdateMessageTimestamp(dbPath, runTool.id, '2026-11-02T01:01:30.000Z');
    backdateMessageTimestamp(dbPath, runFatTool.id, '2026-11-02T01:02:45.000Z');

    const snapshot = await service.getRunSnapshot(RUN_ID, { principalId: PRINCIPAL_ID });

    assert.ok(snapshot.thread, 'snapshot must carry the thread detail');
    assert.deepEqual(
      snapshot.thread.messages.map((message) => ({ role: message.role, content: message.content })),
      [
        { role: 'assistant', content: 'Nightly digest body' },
        { role: 'assistant', content: '🔧 Terminal: pnpm lint' },
        { role: 'assistant', content: '🔧 Terminal: cat big.log' },
      ],
      'snapshot messages must be exactly the run-window assistant rows',
    );
    assert.equal(snapshot.thread.messages.length, 3);
    assert.equal(snapshot.thread.messages[0].toolCall, undefined, 'final rows carry no tool payload');
    const toolRow = snapshot.thread.messages[1];
    assert.equal(toolRow.toolCall?.name, 'Terminal', 'run-window tool rows restore toolCall');
    assert.equal(toolRow.toolCall?.output, 'y'.repeat(2048));
    const fatRow = snapshot.thread.messages[2];
    assert.ok(fatRow.toolCall?.output?.endsWith('\n... [output truncated for performance]'), 'oversized output is capped with the truncation marker');
    assert.ok((fatRow.toolCall?.output?.length ?? 0) <= 65536 + 64, 'capped output stays near the 65536 limit');
    assert.equal(snapshot.thread.hasMore, true, 'older history must be signaled via hasMore');
    assert.equal(snapshot.thread.firstSeq, undefined, 'run window carries no firstSeq');
    assert.equal(snapshot.thread.lastSeq, undefined, 'run window carries no lastSeq');
    assert.deepEqual(snapshot.thread.selectedKnowledgeBaseIds, ['kb-snapshot']);
    assert.deepEqual(getThreadCalls, []);
    assert.deepEqual(knowledgeCalls, [thread.id]);
  } finally {
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('snapshot without a parseable run start falls back to the default bounded window', async () => {
  const {
    thread,
    store,
    service,
    getThreadCalls,
    knowledgeCalls,
    userDataPath,
  } = createHarness();
  try {
    store.appendMessage(thread.id, 'user', 'hello', 'final');
    store.appendMessage(thread.id, 'assistant', 'hi there', 'final');

    const snapshot = await service.getRunSnapshot(RUN_ID, { principalId: PRINCIPAL_ID });

    assert.ok(snapshot.thread);
    assert.equal(snapshot.thread.messages.length, 2, 'small threads keep their full history');
    assert.deepEqual(snapshot.thread.selectedKnowledgeBaseIds, ['kb-snapshot']);
    assert.deepEqual(getThreadCalls, []);
    assert.deepEqual(knowledgeCalls, [thread.id]);
  } finally {
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('run snapshot facts are read from one SQLite snapshot while another connection commits', () => {
  const { thread, store, userDataPath, dbPath } = createHarness({ startedAt: CUTOFF });
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA busy_timeout = 5000');
    store.appendMessage(thread.id, 'assistant', 'Before commit', 'progress');
    const state = store.readRunSnapshotState(RUN_ID, (threadId) => {
      writer.exec('BEGIN IMMEDIATE');
      try {
        writer.prepare(
          "UPDATE runs SET status = 'completed', lifecycle_state = 'completed', updated_at = ? WHERE id = ?",
        ).run('2026-11-02T01:03:00.000Z', RUN_ID);
        writer.prepare(`
          INSERT INTO run_events (
            id, run_id, seq, schema_version, type, payload_json, created_at
          ) VALUES (?, ?, 1, 1, 'run.state_changed', ?, ?)
        `).run(
          'event:00000000-0000-4000-8000-000000000901',
          RUN_ID,
          JSON.stringify({ fromState: 'running', toState: 'completed' }),
          '2026-11-02T01:03:00.000Z',
        );
        writer.prepare(
          "UPDATE agent_tasks SET status = 'completed', updated_at = ? WHERE run_id = ?",
        ).run('2026-11-02T01:03:00.000Z', RUN_ID);
        writer.prepare(`
          INSERT INTO messages (
            id, thread_id, role, content, bridge_kind, bridge_status, timestamp, kind, seq
          ) VALUES (?, ?, 'assistant', 'Committed after snapshot', 'assistant', NULL, ?, 'final',
            (SELECT COALESCE(MAX(seq), -1) + 1 FROM messages WHERE thread_id = ?))
        `).run(
          'message:00000000-0000-4000-8000-000000000902',
          threadId,
          '2026-11-02T01:03:00.000Z',
          threadId,
        );
        writer.exec('COMMIT');
      } catch (error) {
        writer.exec('ROLLBACK');
        throw error;
      }
      return threadId;
    });
    assert.equal(state.task?.status, 'running');
    assert.equal(state.canonicalSnapshot?.run.lifecycleState, 'running');
    assert.equal(state.canonicalSnapshot?.lastEventSeq, 0);
    assert.deepEqual(
      state.thread?.messages.map((message) => message.content),
      ['Before commit'],
    );
    assert.equal(state.additional, thread.id);

    assert.equal(store.getAgentTaskByRunId(RUN_ID)?.status, 'completed');
    const after = store.readRunSnapshotState(RUN_ID, () => undefined);
    assert.equal(after.canonicalSnapshot?.run.lifecycleState, 'completed');
    assert.equal(after.canonicalSnapshot?.lastEventSeq, 1);
    assert.match(
      after.thread?.messages.at(-1)?.content || '',
      /Committed after snapshot/,
    );
  } finally {
    writer.close();
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});
