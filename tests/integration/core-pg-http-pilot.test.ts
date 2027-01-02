import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
import {
  PgPiExecutionPilot,
  pilotBoundary,
} from '../../apps/daemon/src/storage/postgres/pi-execution-pilot.js';
import { PgApprovalStore } from '../../apps/daemon/src/storage/postgres/approval-store.js';
import { PgDeliveryOutboxStore } from '../../apps/daemon/src/storage/postgres/delivery-store.js';
import type { DurableConfig } from '../../apps/daemon/src/agents/pi-durable/protocol.js';

const coreFile = process.env.AGENTDOCK_TEST_HTTP_PG_CONFIG_FILE;
const durableFile = process.env.AGENTDOCK_TEST_HTTP_DURABLE_PG_CONFIG_FILE;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T>, check: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15000;
  do {
    const value = await read();
    if (check(value)) return value;
    await sleep(100);
  } while (Date.now() < deadline);
  throw Error('Timed out awaiting PG HTTP result');
}
test(
  'existing thread HTTP contracts use PG, admit before model response, scope access and resume queued work',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-http-'));
    const userDataPath = join(root, 'core'),
      workDir = join(root, 'workspace');
    mkdirSync(workDir);
    let calls = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = createServer(async (req, res) => {
      const index = ++calls;
      req.resume();
      if (index === 1) await gate;
      const base = {
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'mock',
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: index === 4 ? {} : { content: 'answer ' + index }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const config: DurableConfig = {
      workspaceId: 'http-' + randomUUID(),
      agentType: 'pi-durable',
      command: 'unused',
      args: [],
      workDir,
      model: 'mock',
      env: {
        OPENAI_API_KEY: 'fixture',
        OPENAI_BASE_URL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
      },
    };
    const token = randomUUID() + randomUUID(),
      options = {
        coreFile: coreFile!,
        durableFile: durableFile!,
        userDataPath,
        config,
        token,
        port: 0,
      };
    let api: PgCoreHttpPilot | undefined,
      pilot: PgPiExecutionPilot | undefined,
      base = '';
    const request = (path: string, body?: object, auth = true) =>
      fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          'content-type': 'application/json',
          ...(auth ? { authorization: 'Bearer ' + token } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const data = async (path: string, body?: object) => {
      const r = await request(path, body);
      assert.equal(r.status, 200);
      return (await r.json()).data;
    };
    try {
      api = await PgCoreHttpPilot.start(options);
      base = api.baseUrl;
      assert.equal((await request('/threads', undefined, false)).status, 401);
      assert.equal((await request('/threads', { workspaceId: 'other' })).status, 404);
      assert.equal((await request('/scheduler/jobs')).status, 404);
      const thread = await data('/threads', {
        workspaceId: config.workspaceId,
        title: 'HTTP',
      });
      const path = '/threads/' + encodeURIComponent(thread.id);
      assert.equal((await data('/threads?workspace_id=' + config.workspaceId)).threads[0].id, thread.id);
      assert.equal((await request(path + '/messages', { content: 'no stable ID' })).status, 400);
      const body = { content: 'first', requestId: randomUUID() };
      const duplicate = await Promise.all(Array.from({ length: 10 }, () => data(path + '/messages', body)));
      assert.equal(new Set(duplicate.map((x) => x.runId)).size, 1);
      assert.equal(new Set(duplicate.map((x) => x.submissionId)).size, 1);
      assert.equal(duplicate.filter((x) => !x.deduplicated).length, 1);
      assert.equal((await request(path + '/messages', { ...body, content: 'changed' })).status, 409);
      await until(
        async () => calls,
        (x) => x === 1,
      );
      const first = await data(path + '/runtime-snapshot');
      assert.ok(first.thread.live);
      assert.equal(first.thread.messages.length, 1);
      assert.equal(first.runs[0].status, 'running');
      const second = await data(path + '/messages', {
        content: 'second',
        requestId: randomUUID(),
      });
      assert.equal(second.status, 'pending');
      const stream = await request(path + '/runtime-watch');
      assert.equal(stream.status, 200);
      const reader = stream.body!.getReader(),
        frame = new TextDecoder().decode((await reader.read()).value);
      assert.match(frame, /thread.runtime.snapshot/);
      release();
      const nextFrame = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(Error('Next SSE frame missing')), 10000).unref(),
        ),
      ]);
      assert.match(new TextDecoder().decode(nextFrame.value), /thread.runtime.snapshot/);
      await reader.cancel();
      const done = await until(
        () => data(path + '/runtime-snapshot'),
        (x) => x.submissions.length === 2 && x.submissions.every((s: any) => s.status === 'completed'),
      );
      assert.equal(calls, 2);
      assert.ok(done.revision > first.revision);
      assert.equal(done.thread.messages.length, 4);
      const page = await data(path + '?limit=2');
      assert.equal(page.messages.length, 2);
      assert.equal(page.hasMore, true);
      assert.equal((await data(path + '?limit=2&before_seq=' + page.firstSeq)).messages.length, 2);
      assert.equal((await request('/threads/' + encodeURIComponent('other::unknown'))).status, 404);
      await api.close();
      api = undefined;
      // Simulate crash after HTTP admission, before any worker claim: pending intent is PG-owned.
      pilot = await PgPiExecutionPilot.open(options);
      const pending = await pilot.store.admit({
        threadId: thread.id,
        requestId: randomUUID(),
        prompt: 'queued across restart',
        boundaryFingerprint: pilotBoundary(config),
      });
      await pilot.close();
      pilot = undefined;
      api = await PgCoreHttpPilot.start(options);
      base = api.baseUrl;
      const resumed = await until(
        () => data(path + '/runtime-snapshot'),
        (x) =>
          x.submissions.some(
            (s: any) => s.submissionId === pending.submission.id && s.status === 'completed',
          ),
      );
      assert.equal(resumed.thread.messages.length, 6);
      assert.equal(calls, 3);
      assert.equal((await data(path + '/messages', body)).runId, duplicate[0].runId);
      assert.equal(calls, 3);
      const bad = await data(path + '/messages', {
        content: 'no answer',
        requestId: randomUUID(),
      });
      await until(
        () => data(path + '/runtime-snapshot'),
        (x) => x.submissions.some((s: any) => s.submissionId === bad.submissionId && s.status === 'unknown'),
      );
      const quarantined = await data(path + '/messages', {
        content: 'held behind unknown',
        requestId: randomUUID(),
      });
      const other = await data('/threads', {
        workspaceId: config.workspaceId,
        title: 'independent',
      });
      const otherPath = '/threads/' + encodeURIComponent(other.id);
      await data(otherPath + '/messages', {
        content: 'other thread',
        requestId: randomUUID(),
      });
      await until(
        () => data(otherPath + '/runtime-snapshot'),
        (x) => x.submissions.some((s: any) => s.status === 'completed'),
      );
      assert.equal(
        (await data(path + '/runtime-snapshot')).submissions.find(
          (s: any) => s.submissionId === quarantined.submissionId,
        ).status,
        'pending',
      );
      assert.equal(calls, 5);
      // Facts from the same PG transaction appear in the HTTP runtime snapshot, but the pilot never dispatches effects.
      await api.close();
      api = undefined;
      pilot = await PgPiExecutionPilot.open(options);
      const effectThread = await pilot.createThread(config.workspaceId, 'synthetic effects projection');
      const admitted = await pilot.store.admit({
        threadId: effectThread.id,
        requestId: randomUUID(),
        prompt: 'fixture effect',
        boundaryFingerprint: pilotBoundary(config),
      });
      const claim = await pilot.store.claim(admitted.submission.id);
      assert.ok(claim);
      const approvals = new PgApprovalStore(pilot.store),
        deliveries = new PgDeliveryOutboxStore(pilot.store);
      const approval = await approvals.request(claim, 'effect-key', {
        workspaceId: config.workspaceId,
        threadId: effectThread.id,
        runId: claim.submission.runId,
        taskId: claim.submission.taskId,
        kind: 'file_change',
        riskLevel: 'medium',
        title: 'fixture',
        description: 'fixture approval',
        requestedAction: 'fixture only',
        expiresAt: new Date(Date.now() + 10000).toISOString(),
      });
      const intent = {
        ownerKind: 'automation' as const,
        ownerRunId: randomUUID(),
        workspaceId: config.workspaceId,
        platform: 'local',
        route: { type: 'local', channelId: 'fixture' },
        threadId: effectThread.id,
        acpRunId: claim.submission.runId,
        content: 'synthetic terminal',
      };
      await deliveries.rememberDestination(intent.acpRunId, intent);
      await pilot.store.complete(claim, intent.content, intent);
      await pilot.close();
      pilot = undefined;
      api = await PgCoreHttpPilot.start(options);
      base = api.baseUrl;
      const effectSnapshot = await data(
        '/threads/' + encodeURIComponent(effectThread.id) + '/runtime-snapshot',
      );
      assert.deepEqual(effectSnapshot.permissions, [
        {
          approvalId: approval.approvalId,
          runId: claim.submission.runId,
          title: 'fixture',
          status: 'expired',
          actionable: false,
        },
      ]);
      assert.equal(effectSnapshot.deliveries[0].status, 'pending');
      assert.equal(calls, 5);

      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      release();
      await api?.close();
      await pilot?.close();
      model.closeAllConnections();
      await new Promise<void>((resolve) => model.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('PG HTTP history keeps legacy tool, bridge, sequence and pagination projections identical to SQLite', { skip: !coreFile || !durableFile }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pg-http-legacy-history-'));
  const workDir = join(root, 'workspace');
  mkdirSync(workDir);
  const workspaceId = 'history-' + randomUUID(), token = randomUUID() + randomUUID();
  const options = {
    coreFile: coreFile!, durableFile: durableFile!, userDataPath: join(root, 'core'), port: 0, token,
    config: { workspaceId, agentType: 'pi-durable', command: 'unused', args: [], workDir, model: 'mock', env: { OPENAI_API_KEY: 'fixture', OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' } },
  };
  let api: PgCoreHttpPilot | undefined;
  let pg: PgExecutionStore | undefined;
  let sqlite: LocalCoreAcpStore | undefined;
  let sqliteDb: DatabaseSync | undefined;
  try {
    api = await PgCoreHttpPilot.start(options);
    const read = async (path: string, body?: object) => {
      const response = await fetch(api!.baseUrl + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      assert.equal(response.status, 200);
      return (await response.json()).data;
    };
    const thread = await read('/threads', { workspaceId, title: 'History fixture' });
    pg = await PgExecutionStore.open(coreFile!);
    const sqlitePath = join(root, 'sqlite');
    sqlite = new LocalCoreAcpStore(sqlitePath);
    const legacy = sqlite.createThread(workspaceId, 'Legacy history fixture', 'hermes');
    sqliteDb = new DatabaseSync(join(sqlitePath, 'runtime', 'local-core.db'));
    const now = new Date().toISOString();
    const rows = [
      [randomUUID(), 'user', 'original request', null, null, null, now, 'final', 0],
      [randomUUID(), 'assistant', 'tool event', JSON.stringify({ name: 'Terminal', status: 'completed', output: 'x'.repeat(70000) }), 'tool', null, now, 'progress', 1],
      [randomUUID(), 'assistant', 'permission event', '{broken-json', 'permission', 'awaiting_input', now, 'progress', 2],
      [randomUUID(), 'assistant', 'legacy null output', JSON.stringify({name: 'Terminal', status: 'completed', output: null}), 'tool', null, now, 'progress', 3],
      [randomUUID(), 'assistant', 'legacy nested output', JSON.stringify({name: 'Terminal', status: 'completed', output: {nested:'fixture'}}), 'tool', null, now, 'progress', 4],
      [randomUUID(), 'assistant', 'legacy scalar metadata', '"legacy-string"', 'tool', null, now, 'progress', 5],
    ];
    await pg.transaction(async (c) => {
      for (const row of rows) await c.query('INSERT INTO messages(id,thread_id,role,content,tool_call_json,bridge_kind,bridge_status,timestamp,kind,seq) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [row[0], thread.id, ...row.slice(1)]);
    });
    for (const row of rows) sqliteDb.prepare('INSERT INTO messages(id,thread_id,role,content,tool_call_json,bridge_kind,bridge_status,timestamp,kind,seq) VALUES(?,?,?,?,?,?,?,?,?,?)').run(row[0], legacy.id, ...row.slice(1));
    const path = '/threads/' + encodeURIComponent(thread.id);
    const actual = await read(path + '?limit=5');
    const expected = sqlite.getThread(legacy.id, [], { limit: 5 });
    assert.deepEqual(actual.messages, JSON.parse(JSON.stringify(expected.messages)));
    assert.equal(actual.hasMore, expected.hasMore);
    assert.equal(actual.firstSeq, 1);
    assert.equal(actual.lastSeq, 5);
    assert.match(actual.messages[0].toolCall.output, /output truncated/);
    assert.equal(actual.messages[1].bridgeStatus, 'awaiting_input');
    assert.equal(actual.messages[2].toolCall.output, '');
    assert.equal(actual.messages[3].toolCall.output, '');
    assert.equal(actual.messages[4].toolCall, undefined);
    assert.deepEqual((await read(path + '?limit=2&before_seq=1')).messages, JSON.parse(JSON.stringify(sqlite.getThread(legacy.id, [], { limit: 2, beforeSeq: 1 }).messages)));
  } finally {
    sqliteDb?.close(); sqlite?.close(); await pg?.close(); await api?.close(); rmSync(root, { recursive: true, force: true });
  }
});
