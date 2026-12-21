import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DesktopConnectConfig } from '@cc/superai-contracts';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { ExternalService } from '../../apps/daemon/src/runtime/external-service.js';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await tick();
  }
  throw new Error('Timed out waiting for condition.');
}

type FixtureRunPrompt = (input: {
  store: LocalCoreAcpStore;
  threadId: string;
  runId: string;
}) => Promise<void>;

function createFixtures(options: {
  runPrompt?: FixtureRunPrompt;
  executionLedgerMode?: 'managed' | 'compatibility';
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-sse-'));
  const store = new LocalCoreAcpStore(dir);
  store.upsertModelProvider({
    id: 'provider-managed',
    name: 'Managed Provider',
    base_url: 'https://managed.ai/v1',
    api_key: 'provider-secret',
  });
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
  (backend as unknown as { runPrompt: (threadId: string, runId: string) => Promise<void> }).runPrompt =
    async (threadId, runId) => {
      if (options.runPrompt) {
        await options.runPrompt({ store, threadId, runId });
        return;
      }
      store.appendRunFinalMessage(runId, threadId, 'Managed HTTP result');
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
      executionLedgerMode: options.executionLedgerMode ?? 'managed',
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
    saveRuntimeConfig: async (config: DesktopConnectConfig) => store.saveRuntimeConfig(config),
    saveSettings: async () => {
      throw new Error('unused');
    },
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
    close() {
      backend.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface SseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: Record<string, any>;
}

async function readSseUntil(
  response: Response,
  predicate: (events: SseEvent[]) => boolean,
  timeoutMs = 3000,
): Promise<SseEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Timed out reading SSE stream.')), remaining).unref();
        }),
      ]);
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      let separator = buffer.indexOf('\n\n');
      while (separator >= 0) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const parsed = parseSseBlock(block);
        if (parsed) events.push(parsed);
        if (predicate(events)) return events;
        separator = buffer.indexOf('\n\n');
      }
    }
    if (predicate(events)) return events;
    throw new Error(`Timed out waiting for SSE predicate; received ${events.map((event) => event.event).join(', ')}`);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function parseSseBlock(block: string): SseEvent | undefined {
  let id: string | undefined;
  let event = '';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (!event || data.length === 0) return undefined;
  return { ...(id !== undefined ? { id } : {}), event, data: JSON.parse(data.join('\n')) };
}

async function createManagedRun(base: string, suffix: string) {
  const response = await fetch(`${base}/external/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      external_project_id: `project-${suffix}`,
      external_thread_id: `external-thread-${suffix}`,
      request_id: `request:${randomUUID()}`,
      prompt: 'Run over HTTP',
      agent_type: 'pi',
      provider_id: 'provider-managed',
    }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).data as {
    run_id: string;
    thread_id: string;
    snapshot_url: string;
  };
}

async function getManagedSnapshot(base: string, runId: string) {
  const response = await fetch(`${base}/external/runs/${encodeURIComponent(runId)}/snapshot`);
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

function appendLargeRunEvents(
  dir: string,
  runId: string,
  startSeq: number,
  count: number,
  payloadBytes: number,
) {
  const db = new DatabaseSync(join(dir, 'runtime', 'local-core.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const insert = db.prepare(`
      INSERT INTO run_events (
        id, run_id, seq, schema_version, type, payload_json, created_at
      ) VALUES (?, ?, ?, 1, 'run.state_changed', ?, ?)
    `);
    const payload = JSON.stringify({ note: 'x'.repeat(payloadBytes) });
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let index = 1; index <= count; index += 1) {
        insert.run(
          `event:${randomUUID()}`,
          runId,
          startSeq + index,
          payload,
          new Date().toISOString(),
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

function collectSseResponse(response: http.IncomingMessage) {
  const events: SseEvent[] = [];
  let pending = '';
  const onData = (chunk: Buffer | string) => {
    pending += chunk.toString();
    let separator = pending.indexOf('\n\n');
    while (separator >= 0) {
      const parsed = parseSseBlock(pending.slice(0, separator));
      pending = pending.slice(separator + 2);
      if (parsed) events.push(parsed);
      separator = pending.indexOf('\n\n');
    }
  };
  return {
    events,
    attach() {
      response.on('data', onData);
      response.resume();
    },
  };
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

test('managed external HTTP snapshot and SSE cursor replay are resumable and bounded', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const createdResponse = await fetch(`${base}/external/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_project_id: 'project-managed-http',
        external_thread_id: 'external-thread-http',
        request_id: 'request:7d23f8d4-0e6b-4a2a-b12c-a1e28483d8be',
        prompt: 'Run over HTTP',
        agent_type: 'pi',
        provider_id: 'provider-managed',
      }),
    });
    assert.equal(createdResponse.status, 200);
    const created = (await createdResponse.json()).data;
    assert.match(created.run_id, /^run:agentdock::/);
    assert.equal(created.snapshot_url, `/api/local/v1/external/runs/${encodeURIComponent(created.run_id)}/snapshot`);

    await waitFor(async () => {
      const response = await fetch(`${base}/external/runs/${encodeURIComponent(created.run_id)}/snapshot`);
      if (response.status !== 200) return false;
      return (await response.json()).data.lifecycleState === 'completed';
    });
    const snapshotResponse = await fetch(`${base}/external/runs/${encodeURIComponent(created.run_id)}/snapshot`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = (await snapshotResponse.json()).data;
    assert.equal(snapshot.lifecycleState, 'completed');
    assert.equal(snapshot.continuity, 'complete');
    assert.equal(snapshot.recovery.mode, 'managed');
    assert.ok(snapshot.lastEventSeq >= 2);
    assert.equal(snapshot.eventsStartSeq, 1);

    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    const baselineResponse = await fetch(eventsUrl);
    assert.equal(baselineResponse.status, 200);
    const baseline = await readSseUntil(
      baselineResponse,
      (events) => events.some((event) => event.event === 'external.run.snapshot'),
    );
    assert.equal(baseline[0].event, 'external.run.snapshot');
    assert.equal(baseline[0].id, String(snapshot.lastEventSeq));

    const replayResponse = await fetch(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    assert.equal(replayResponse.status, 200);
    const replayed = await readSseUntil(
      replayResponse,
      (events) => events.filter((event) => event.event === 'external.run.event').length >= snapshot.lastEventSeq,
    );
    assert.equal(replayed.some((event) => event.event === 'external.run.snapshot'), false);
    const replayEvents = replayed.filter((event) => event.event === 'external.run.event');
    assert.deepEqual(replayEvents.map((event) => Number(event.id)), replayEvents.map((_, index) => index + 1));
    assert.equal(replayEvents.at(-1)?.id, String(snapshot.lastEventSeq));

    const resyncResponse = await fetch(eventsUrl, { headers: { 'Last-Event-ID': '99999' } });
    assert.equal(resyncResponse.status, 200);
    const resynced = await readSseUntil(
      resyncResponse,
      (events) => events.some((event) => event.event === 'external.run.resync_required'),
    );
    const resync = resynced.find((event) => event.event === 'external.run.resync_required');
    assert.equal(resync?.data.afterSeq, snapshot.lastEventSeq);
    assert.equal(resync?.data.lastEventSeq, snapshot.lastEventSeq);
    assert.equal(resync?.data.reason, 'cursor_outside_retained_history');

    const invalid = await fetch(eventsUrl, { headers: { 'Last-Event-ID': 'not-a-number' } });
    assert.equal(invalid.status, 400);
  } finally {
    await server.stop();
    f.close();
  }
});

test('compatibility SSE treats snapshot messages as a baseline without replaying them', async () => {
  const f = createFixtures({ executionLedgerMode: 'compatibility' });
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  let request: http.ClientRequest | undefined;
  let cursorRequest: http.ClientRequest | undefined;
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'compatibility-snapshot-baseline');
    let snapshot: Record<string, any> | undefined;
    await waitFor(async () => {
      const current = await getManagedSnapshot(base, created.run_id);
      snapshot = current;
      return current.recovery?.mode === 'compatibility'
        && current.thread?.messages?.some((message: any) => message.content === 'Managed HTTP result');
    }, 5000);
    assert.ok(snapshot);
    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;

    request = http.get(eventsUrl);
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request!.once('response', resolve);
      request!.once('error', reject);
    });
    assert.equal(response.statusCode, 200);
    const collector = collectSseResponse(response);
    collector.attach();
    await waitFor(
      () => collector.events.some((event) => event.event === 'external.run.snapshot'),
      3000,
    );
    const baseline = collector.events.find((event) => event.event === 'external.run.snapshot');
    assert.equal(
      baseline?.data.snapshot.thread.messages.some(
        (message: any) => message.content === 'Managed HTTP result',
      ),
      true,
    );
    await delay(1100);
    assert.equal(
      collector.events.some((event) => (
        event.event === 'external.run.stream'
        && event.data.stream.content === 'Managed HTTP result'
      )),
      false,
    );

    f.store.appendMessage(
      created.thread_id,
      'assistant',
      'Compatibility follow-up',
      'progress',
    );
    await waitFor(
      () => collector.events.some((event) => (
        event.event === 'external.run.stream'
        && event.data.stream.content === 'Compatibility follow-up'
      )),
      3000,
    );
    assert.equal(
      collector.events.filter((event) => (
        event.event === 'external.run.stream'
        && event.data.stream.content === 'Compatibility follow-up'
      )).length,
      1,
    );
    request.destroy();

    await waitFor(async () => {
      const current = await getManagedSnapshot(base, created.run_id);
      snapshot = current;
      return current.thread?.messages?.some(
        (message: any) => message.content === 'Compatibility follow-up',
      );
    });
    cursorRequest = http.get(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    const cursorResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
      cursorRequest!.once('response', resolve);
      cursorRequest!.once('error', reject);
    });
    assert.equal(cursorResponse.statusCode, 200);
    const cursorCollector = collectSseResponse(cursorResponse);
    cursorCollector.attach();
    await waitFor(
      () => cursorCollector.events.some((event) => event.event === 'external.run.resync_required'),
      3000,
    );
    assert.equal(
      cursorCollector.events.some((event) => event.event === 'external.run.snapshot'),
      false,
    );
    await delay(1100);
    assert.equal(
      cursorCollector.events.some((event) => event.event === 'external.run.stream'),
      false,
    );
  } finally {
    request?.destroy();
    cursorRequest?.destroy();
    await server.stop();
    f.close();
  }
});

test('managed SSE reconnect across an active run resumes without gaps or duplicate event ids', async () => {
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
  const f = createFixtures({
    runPrompt: async ({ store, threadId, runId }) => {
      await runGate;
      store.appendRunFinalMessage(runId, threadId, 'Managed reconnect result');
      store.updateRun(runId, threadId, 'completed');
    },
  });
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'sse-active-reconnect');
    let runningSnapshot: Record<string, any> | undefined;
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      runningSnapshot = snapshot;
      return snapshot.lifecycleState === 'running'
        && Number(snapshot.lastEventSeq) >= 1;
    });
    assert.ok(runningSnapshot);
    const activeWatermark = Number(runningSnapshot.lastEventSeq);
    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    const initialResponse = await fetch(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    assert.equal(initialResponse.status, 200);
    const initialEvents = await readSseUntil(
      initialResponse,
      (events) => events.filter((event) => event.event === 'external.run.event').length >= activeWatermark,
    );
    const initialIds = initialEvents
      .filter((event) => event.event === 'external.run.event')
      .map((event) => Number(event.id));
    assert.deepEqual(initialIds, Array.from({ length: activeWatermark }, (_, index) => index + 1));

    releaseRun();
    let finalSnapshot: Record<string, any> | undefined;
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      finalSnapshot = snapshot;
      return snapshot.lifecycleState === 'completed'
        && Number(snapshot.lastEventSeq) > activeWatermark;
    });
    assert.ok(finalSnapshot);
    const finalWatermark = Number(finalSnapshot.lastEventSeq);
    const resumedResponse = await fetch(eventsUrl, {
      headers: { 'Last-Event-ID': String(activeWatermark) },
    });
    assert.equal(resumedResponse.status, 200);
    const resumedEvents = await readSseUntil(
      resumedResponse,
      (events) => events.some((event) => (
        event.event === 'external.run.event' && Number(event.id) === finalWatermark
      )),
    );
    assert.equal(resumedEvents.some((event) => event.event === 'external.run.snapshot'), false);
    assert.equal(
      resumedEvents.find((event) => event.event === 'external.run.event')?.id,
      String(activeWatermark + 1),
    );
    const resumedIds = resumedEvents
      .filter((event) => event.event === 'external.run.event')
      .map((event) => Number(event.id));
    assert.deepEqual(
      resumedIds,
      Array.from(
        { length: finalWatermark - activeWatermark },
        (_, index) => activeWatermark + index + 1,
      ),
    );
    assert.equal(resumedIds.some((id) => initialIds.includes(id)), false);
  } finally {
    releaseRun();
    await server.stop();
    f.close();
  }
});

test('managed SSE emits cursor events only and ignores legacy bridge stream broadcasts', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' }, managedSseBackpressure: { pollIntervalMs: 10 } },
  );
  let request: http.ClientRequest | undefined;
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'sse-managed-wire-isolation');
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      return snapshot.lifecycleState === 'completed' && Number(snapshot.lastEventSeq) >= 2;
    });
    const snapshot = await getManagedSnapshot(base, created.run_id);
    const initialSeq = Number(snapshot.lastEventSeq);
    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    request = http.get(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request!.once('response', resolve);
      request!.once('error', reject);
    });
    assert.equal(response.statusCode, 200);
    const collector = collectSseResponse(response);
    collector.attach();
    await waitFor(
      () => collector.events.filter((event) => event.event === 'external.run.event').length >= initialSeq,
      5000,
    );

    f.controller.emit('bridge', {
      type: 'update_message',
      replyCtx: created.run_id,
      content: 'legacy bridge broadcast',
    });
    await delay(80);
    assert.equal(collector.events.some((event) => event.event === 'external.run.stream'), false);

    appendLargeRunEvents(f.dir, created.run_id, initialSeq, 1, 64);
    await waitFor(
      () => collector.events.some((event) => (
        event.event === 'external.run.event' && Number(event.id) === initialSeq + 1
      )),
      3000,
    );
    assert.equal(collector.events.some((event) => event.event === 'external.run.stream'), false);
  } finally {
    request?.destroy();
    await server.stop();
    f.close();
  }
});

test('managed SSE returns an explicit resync baseline after retained event history is pruned', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'sse-retention-prune');
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      return snapshot.lifecycleState === 'completed' && Number(snapshot.lastEventSeq) >= 2;
    });
    const db = new DatabaseSync(join(f.dir, 'runtime', 'local-core.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('DELETE FROM run_events WHERE run_id = ? AND seq <= 1').run(created.run_id);
    } finally {
      db.close();
    }
    const prunedSnapshot = await getManagedSnapshot(base, created.run_id);
    assert.equal(prunedSnapshot.continuity, 'gap');
    assert.equal(prunedSnapshot.eventsStartSeq, 2);
    assert.ok(Number(prunedSnapshot.lastEventSeq) >= 2);
    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    const response = await fetch(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    assert.equal(response.status, 200);
    const events = await readSseUntil(
      response,
      (received) => received.some((event) => event.event === 'external.run.resync_required'),
    );
    const resync = events.find((event) => event.event === 'external.run.resync_required');
    assert.equal(resync?.data.reason, 'cursor_outside_retained_history');
    assert.equal(resync?.data.afterSeq, prunedSnapshot.lastEventSeq);
    assert.equal(resync?.data.lastEventSeq, prunedSnapshot.lastEventSeq);
    assert.equal(resync?.data.snapshot.eventsStartSeq, 2);
    assert.equal(resync?.id, String(prunedSnapshot.lastEventSeq));
  } finally {
    await server.stop();
    f.close();
  }
});

test('managed SSE resync aligns its snapshot watermark, event id, and cursor after an interleaved commit', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const createdResponse = await fetch(`${base}/external/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_project_id: 'project-managed-http-resync',
        external_thread_id: 'external-thread-http-resync',
        request_id: 'request:8a451f9f-5b86-4f49-b3c6-0ab166c89fd5',
        prompt: 'Run resync consistency check',
        agent_type: 'pi',
        provider_id: 'provider-managed',
      }),
    });
    assert.equal(createdResponse.status, 200);
    const created = (await createdResponse.json()).data;
    await waitFor(async () => {
      const response = await fetch(`${base}/external/runs/${encodeURIComponent(created.run_id)}/snapshot`);
      if (response.status !== 200) return false;
      return (await response.json()).data.lifecycleState === 'completed';
    });
    const initialSnapshotResponse = await fetch(
      `${base}/external/runs/${encodeURIComponent(created.run_id)}/snapshot`,
    );
    assert.equal(initialSnapshotResponse.status, 200);
    const initialSnapshot = (await initialSnapshotResponse.json()).data;
    const initialLastSeq = Number(initialSnapshot.lastEventSeq);
    assert.ok(initialLastSeq >= 2);

    const dbPath = join(f.dir, 'runtime', 'local-core.db');
    const originalGetRunSnapshot = f.service.getRunSnapshot.bind(f.service);
    let snapshotCalls = 0;
    f.service.getRunSnapshot = async (runId, context) => {
      snapshotCalls += 1;
      if (snapshotCalls === 2) {
        const db = new DatabaseSync(dbPath);
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          db.prepare(`
            INSERT INTO run_events (
              id, run_id, seq, schema_version, type, payload_json, created_at
            ) VALUES (?, ?, ?, 1, 'run.state_changed', ?, ?)
          `).run(
            `event:${randomUUID()}`,
            runId,
            initialLastSeq + 1,
            JSON.stringify({ interleaved: true }),
            new Date().toISOString(),
          );
        } finally {
          db.close();
        }
      }
      return originalGetRunSnapshot(runId, context);
    };

    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    const resyncResponse = await fetch(eventsUrl, { headers: { 'Last-Event-ID': '99999' } });
    assert.equal(resyncResponse.status, 200);
    const events = await readSseUntil(
      resyncResponse,
      (received) => received.some((event) => event.event === 'external.run.resync_required'),
    );
    const resync = events.find((event) => event.event === 'external.run.resync_required');
    const committedSeq = initialLastSeq + 1;
    assert.equal(snapshotCalls, 2);
    assert.equal(resync?.data.snapshot.lastEventSeq, committedSeq);
    assert.equal(resync?.data.afterSeq, committedSeq);
    assert.equal(resync?.data.lastEventSeq, committedSeq);
    assert.equal(resync?.id, String(committedSeq));
  } finally {
    await server.stop();
    f.close();
  }
});

test('managed SSE slow client overflows to an explicit resync baseline and continues', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    {
      port: 0,
      auth: { mode: 'off' },
      managedSseBackpressure: {
        maxBufferedBytes: 128 * 1024,
        drainTimeoutMs: 100,
        resyncTimeoutMs: 3000,
        pollIntervalMs: 10,
      },
    },
  );
  let request: http.ClientRequest | undefined;
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'sse-slow-client-overflow');
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      return snapshot.lifecycleState === 'completed' && Number(snapshot.lastEventSeq) >= 2;
    });
    const initialSnapshot = await getManagedSnapshot(base, created.run_id);
    appendLargeRunEvents(f.dir, created.run_id, initialSnapshot.lastEventSeq, 400, 16 * 1024);
    const saturatedSnapshot = await getManagedSnapshot(base, created.run_id);
    assert.equal(saturatedSnapshot.lastEventSeq, initialSnapshot.lastEventSeq + 400);

    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    request = http.get(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request!.once('response', resolve);
      request!.once('error', reject);
    });
    assert.equal(response.statusCode, 200);
    response.pause();
    response.socket?.pause();
    const collector = collectSseResponse(response);
    await delay(500);
    collector.attach();
    response.socket?.resume();

    await waitFor(
      () => collector.events.some((event) => event.event === 'external.run.resync_required'),
      5000,
    );
    const resync = collector.events.find((event) => event.event === 'external.run.resync_required');
    assert.equal(resync?.data.reason, 'slow_client_buffer_overflow');
    assert.equal(resync?.data.afterSeq, saturatedSnapshot.lastEventSeq);
    assert.equal(resync?.data.lastEventSeq, saturatedSnapshot.lastEventSeq);
    assert.equal(resync?.data.snapshot.lastEventSeq, saturatedSnapshot.lastEventSeq);
    assert.equal(resync?.id, String(saturatedSnapshot.lastEventSeq));

    appendLargeRunEvents(f.dir, created.run_id, saturatedSnapshot.lastEventSeq, 1, 128);
    await waitFor(
      () => collector.events.some((event) => (
        event.event === 'external.run.event'
        && Number(event.id) === saturatedSnapshot.lastEventSeq + 1
      )),
      3000,
    );
  } finally {
    request?.destroy();
    await server.stop();
    f.close();
  }
});

test('managed SSE closes a permanently stalled client after the bounded overflow window', async () => {
  const f = createFixtures();
  const server = new LocalAiCoreServer(
    {
      controller: f.controller,
      store: f.store,
      workspaceRouter: f.router,
      externalService: f.service,
    } as never,
    {
      port: 0,
      auth: { mode: 'off' },
      managedSseBackpressure: {
        maxBufferedBytes: 128 * 1024,
        drainTimeoutMs: 100,
        resyncTimeoutMs: 200,
        pollIntervalMs: 10,
      },
    },
  );
  let request: http.ClientRequest | undefined;
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const base = `http://127.0.0.1:${port}/api/local/v1`;
    const created = await createManagedRun(base, 'sse-stalled-client-close');
    await waitFor(async () => {
      const snapshot = await getManagedSnapshot(base, created.run_id);
      return snapshot.lifecycleState === 'completed' && Number(snapshot.lastEventSeq) >= 2;
    });
    const initialSnapshot = await getManagedSnapshot(base, created.run_id);
    appendLargeRunEvents(f.dir, created.run_id, initialSnapshot.lastEventSeq, 400, 16 * 1024);

    const eventsUrl = `${base}/external/runs/${encodeURIComponent(created.run_id)}/events`;
    request = http.get(eventsUrl, { headers: { 'Last-Event-ID': '0' } });
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request!.once('response', resolve);
      request!.once('error', reject);
    });
    response.pause();
    await waitFor(
      () => ((server as any).externalRunSseClients.get(created.run_id)?.size ?? 0) === 0,
      3000,
    );
    const closed = new Promise<boolean>((resolve) => {
      const finish = () => resolve(true);
      request!.once('close', finish);
      request!.once('error', finish);
      response.once('aborted', finish);
      response.once('close', finish);
      response.once('error', finish);
    });
    response.resume();
    const outcome = await Promise.race([
      closed,
      delay(1000).then(() => false),
    ]);
    assert.equal(outcome, true);
  } finally {
    request?.destroy();
    await server.stop();
    f.close();
  }
});
