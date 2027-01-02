import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { readCorePgConfig } from '../../apps/daemon/src/storage/postgres/core-config.js';
import {
  CORE_EXECUTION_DDL,
  CORE_EXECUTION_SCHEMA_VERSION,
} from '../../apps/daemon/src/storage/postgres/execution-schema.js';
import { CORE_EFFECTS_DDL } from '../../apps/daemon/src/storage/postgres/effects-schema.js';
import { CORE_SCHEDULE_DDL } from '../../apps/daemon/src/storage/postgres/schedule-schema.js';
import { CORE_IDENTITY_DDL } from '../../apps/daemon/src/storage/postgres/identity-schema.js';
import { CORE_CHANNEL_DDL } from '../../apps/daemon/src/storage/postgres/channel-schema.js';
import { CORE_CHANNEL_DELIVERY_DDL } from '../../apps/daemon/src/storage/postgres/channel-delivery-schema.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgObservabilityStore } from '../../apps/daemon/src/storage/postgres/observability-store.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
const coreFile = process.env.AGENTDOCK_TEST_OBSERVABILITY_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_OBSERVABILITY_DURABLE_PG_CONFIG_FILE;
test(
  'PG v6 observability migration preserves old facts without fabricating usage',
  { skip: !coreFile },
  async () => {
    const db = new Pool((await readCorePgConfig(coreFile!)).pool),
      id = randomUUID();
    try {
      assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS m")).rows[0].m, null);
      for (const ddl of [
        CORE_EXECUTION_DDL,
        CORE_EFFECTS_DDL,
        CORE_SCHEDULE_DDL,
        CORE_IDENTITY_DDL,
        CORE_CHANNEL_DDL,
        CORE_CHANNEL_DELIVERY_DDL,
      ])
        await db.query(ddl);
      await db.query('UPDATE core_execution_meta SET version=6');
      await db.query(
        "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,'legacy',$1,$1,'old','pi-durable','2027-01-01','2027-01-01')",
        [id],
      );
      await db.query("INSERT INTO runs VALUES($1,$2,'completed','2027-01-01','2027-01-01')", [
        'legacy-run',
        id,
      ]);
      const store = await PgExecutionStore.open(coreFile!);
      try {
        assert.equal((await store.listThreads('legacy'))[0].id, id);
        assert.equal(
          (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
          CORE_EXECUTION_SCHEMA_VERSION,
        );
        const view = new PgObservabilityStore(store, 'legacy');
        assert.equal((await view.summary()).unpricedRuns, 1);
        assert.equal((await view.trace('legacy-run'))?.totalSpans, 0);
        assert.equal((await view.events()).total, 0);
      } finally {
        await store.close();
      }
    } finally {
      await db.end();
    }
  },
);
async function eventually<T>(read: () => Promise<T>, condition: (v: T) => boolean) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const v = await read();
    if (condition(v)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('Metering fixture timeout');
}
test(
  'real PG native tool turn meters exact transcript entries, replay, cost and monitor-only budget',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-metering-')),
      workDir = join(root, 'workspace'),
      keyFile = join(root, 'key'),
      userDataPath = join(root, 'core');
    mkdirSync(workDir);
    writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    writeFileSync(join(workDir, 'fixture.txt'), 'synthetic');
    let calls = 0;
    const model = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        calls++;
        const body = JSON.parse(raw),
          last = body.messages.at(-1);
        const tool = last?.role === 'user' && String(last.content).includes('list files');
        const delta = tool
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-list',
                  type: 'function',
                  function: { name: 'list_files', arguments: '{"path":"."}' },
                },
              ],
            }
          : { content: 'observed answer' };
        const token = tool
          ? { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
          : { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 };
        const b = { id: 'meter', object: 'chat.completion.chunk', created: 1, model: 'mock' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'data: ' +
            JSON.stringify({ ...b, choices: [{ index: 0, delta, finish_reason: null }] }) +
            '\n\ndata: ' +
            JSON.stringify({
              ...b,
              choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
              ...(String(last.content).includes('missing usage') ? {} : { usage: token }),
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const store = await PgExecutionStore.open(coreFile!),
      workspaceId = 'meter-' + randomUUID(),
      otherId = 'other-' + randomUUID(),
      providerId = 'provider-' + randomUUID();
    const identity = await PgIdentityStore.open(store, keyFile);
    let api: PgCoreHttpPilot | undefined;
    const token = randomUUID() + randomUUID(),
      options = {
        coreFile: coreFile!,
        durableFile: durableFile!,
        userDataPath,
        token,
        port: 0,
        identity: { workspaceId, keyFile },
      };
    async function data(p: string, body?: object) {
      const r = await fetch(api!.baseUrl + p, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 200);
      return (await r.json()).data;
    }
    try {
      await identity.putProvider(
        {
          id: providerId,
          name: 'fixture',
          baseUrl: 'http://127.0.0.1:' + (model.address() as { port: number }).port + '/v1',
          model: 'mock',
          apiKey: 'synthetic',
        },
        0,
      );
      for (const ws of [workspaceId, otherId])
        await identity.createWorkspace({
          workspaceId: ws,
          displayName: ws,
          workDir,
          providerId,
          providerRevision: 1,
          allowRead: true,
        });
      const meters = new PgObservabilityStore(store, workspaceId),
        other = new PgObservabilityStore(store, otherId);
      await meters.provisionTariff({ input: 1000, output: 2000, cacheRead: 500, cacheWrite: 1000 });
      await assert.rejects(() =>
        meters.provisionTariff({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }),
      );
      const budget = await meters.createBudget({
        workspaceId,
        name: 'synthetic',
        scopeKind: 'workspace',
        periodKind: 'daily',
        limitUsd: 0.04,
        action: 'alert',
      });
      await assert.rejects(() =>
        meters.createBudget({
          workspaceId,
          name: 'not allowed',
          scopeKind: 'workspace',
          periodKind: 'daily',
          limitUsd: 1,
          action: 'alert_and_kill',
        }),
      );
      api = await PgCoreHttpPilot.start(options);
      const thread = await data('/threads', { workspaceId, title: 'observability' }),
        p = '/threads/' + encodeURIComponent(thread.id);
      const one = await data(p + '/messages', { requestId: 'one', content: 'list files' });
      const first = await eventually(
        () => meters.trace(one.runId),
        (v) => v?.status === 'completed',
      );
      assert.equal(calls, 2);
      assert.equal(first?.totalTokens, 25);
      assert.equal(first?.spans.filter((s) => s.kind === 'model_call').length, 2);
      assert.equal(first?.totalCostUsd, 0.032);
      assert.equal((await meters.budgets(budget))[0].status, 'soft_warning');
      const traceApi = await data('/runs/' + encodeURIComponent(one.runId) + '/trace');
      assert.equal(traceApi.totalTokens, 25);
      assert.equal((await data('/costs/events')).events[0].costUsd, 0.032);
      assert.equal((await data(p + '/runtime-snapshot')).usage.tokensTotal, 25);
      assert.equal(await other.trace(one.runId), undefined);
      const denied = await fetch(api.baseUrl + '/costs/summary?workspaceId=' + otherId, {
        headers: { authorization: 'Bearer ' + token },
      });
      assert.equal(denied.status, 404);
      await api.close();
      api = await PgCoreHttpPilot.start(options);
      assert.equal(
        (await data(p + '/messages', { requestId: 'one', content: 'list files' })).runId,
        one.runId,
      );
      assert.equal(calls, 2);
      const two = await data(p + '/messages', { requestId: 'two', content: 'next question' });
      await eventually(
        () => meters.trace(two.runId),
        (v) => v?.status === 'completed',
      );
      assert.equal(calls, 3);
      assert.equal((await meters.trace(two.runId))?.totalTokens, 15);
      assert.equal((await meters.summary()).tokensTotal, 40);
      assert.equal((await meters.events()).total, 2);
      assert.equal((await meters.budgets(budget))[0].status, 'hard_exceeded');
      const three = await data(p + '/messages', { requestId: 'three', content: 'missing usage' });
      await eventually(
        () => meters.trace(three.runId),
        (v) => v?.status === 'completed',
      );
      assert.equal((await meters.trace(three.runId))?.usageStatus, 'unknown');
      assert.equal((await meters.summary()).unpricedRuns, 1);
      // No retrofit: explicit tariff provisioning and budget coverage retain missing usage semantics.
      const high = await meters.createBudget({
        workspaceId,
        name: 'coverage',
        scopeKind: 'workspace',
        periodKind: 'daily',
        limitUsd: 1,
        action: 'alert',
      });
      assert.equal((await meters.budgets(high))[0].status, 'incomplete');
      assert.equal((await other.summary()).totalRuns, 0);
      assert.equal((await other.budgets()).length, 0);
      // First claim freezes no tariff. Later provisioning must not price an earlier run retroactively.
      const otherThread = await store.createThread(otherId, 'no tariff');
      const admission = await store.admit({
        threadId: otherThread.id,
        requestId: 'unpriced',
        prompt: 'synthetic',
        boundaryFingerprint: 'a'.repeat(64),
      });
      const claim = await store.claim(admission.submission.id);
      assert.ok(claim);
      await other.provisionTariff({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
      const metering = {
        submissionId: 'durable-fixture',
        complete: true,
        entries: [
          {
            entryId: 'stable-entry',
            modelId: 'mock',
            usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5 },
          },
        ],
      };
      // Fault after final and cost insertion; prove one transaction rolls everything back.
      await store.transaction(async (c) => {
        await c.query(
          "CREATE FUNCTION fixture_cost_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$",
        );
        await c.query(
          'CREATE TRIGGER fixture_cost_reject BEFORE INSERT ON cost_events FOR EACH ROW EXECUTE FUNCTION fixture_cost_reject()',
        );
      });
      await assert.rejects(() => store.complete(claim, 'final', undefined, metering));
      assert.equal(await store.finalByRun(claim.submission.runId), undefined);
      assert.equal((await other.events()).total, 0);
      await store.transaction(async (c) => {
        await c.query('DROP TRIGGER fixture_cost_reject ON cost_events; DROP FUNCTION fixture_cost_reject()');
      });
      await store.complete(claim, 'final', undefined, metering);
      await store.complete(claim, 'final', undefined, metering);
      assert.equal((await other.events()).total, 1);
      assert.equal((await other.events()).events[0].costUsd, null);
      assert.equal((await other.events()).events[0].tokensTotal, 5);
      await assert.rejects(() =>
        store.complete(claim, 'final', undefined, { ...metering, submissionId: 'different' }),
      );
      assert.equal((await other.summary()).unpricedRuns, 1);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      await api?.close();
      identity.close();
      await store.close();
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
