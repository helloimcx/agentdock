import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
import { CORE_OBSERVABILITY_DDL } from '../../apps/daemon/src/storage/postgres/observability-schema.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgEventMonitorStore } from '../../apps/daemon/src/storage/postgres/event-monitor-store.js';
import { PgChannelStore } from '../../apps/daemon/src/storage/postgres/channel-store.js';
import { PgObservabilityStore } from '../../apps/daemon/src/storage/postgres/observability-store.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
const coreFile = process.env.AGENTDOCK_TEST_EVENT_MONITOR_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_EVENT_MONITOR_DURABLE_PG_CONFIG_FILE;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function signal(eventId: string, kind = 'build.completed', occurredAt = new Date().toISOString()) {
  return { eventId, kind, occurredAt };
}
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const v = await read();
    if (check(v)) return v;
    await sleep(100);
  }
  throw Error('Monitor fixture timeout');
}
test(
  'PG v7 migrates to current monitor schema preserving earlier Core facts without replay',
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
        CORE_OBSERVABILITY_DDL,
      ])
        await db.query(ddl);
      await db.query('UPDATE core_execution_meta SET version=7');
      await db.query(
        "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,'legacy',$1,$1,'old','pi-durable','2027-01-01','2027-01-01')",
        [id],
      );
      const store = await PgExecutionStore.open(coreFile!);
      try {
        assert.equal((await store.listThreads('legacy'))[0].id, id);
        assert.equal(
          (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
          CORE_EXECUTION_SCHEMA_VERSION,
        );
        assert.equal((await new PgEventMonitorStore(store, 'legacy').list()).length, 0);
      } finally {
        await store.close();
      }
    } finally {
      await db.end();
    }
  },
);
test(
  'trusted PG event signals wake native existing threads once, defer busy and cooldown, restart with local receipts',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-monitor-')),
      workDir = join(root, 'workspace'),
      keyFile = join(root, 'key'),
      userDataPath = join(root, 'core');
    mkdirSync(workDir);
    writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    let calls = 0,
      retained = false;
    const model = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        calls++;
        const body = JSON.parse(raw);
        assert.ok(!raw.includes('signal-one'));
        assert.ok(!raw.includes('signal-two'));
        if (
          body.messages.some(
            (x: any) => x.role === 'assistant' && JSON.stringify(x.content).includes('prior wake answer'),
          )
        )
          retained = true;
        const b = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'mock' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'data: ' +
            JSON.stringify({
              ...b,
              choices: [{ index: 0, delta: { content: 'prior wake answer' }, finish_reason: null }],
            }) +
            '\n\ndata: ' +
            JSON.stringify({
              ...b,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const store = await PgExecutionStore.open(coreFile!),
      peer = await PgExecutionStore.open(coreFile!),
      workspaceId = 'monitor-' + randomUUID(),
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
      const boundary = await store.transaction(
        async (c) =>
          (await c.query('SELECT boundary FROM runtime_config WHERE workspace_id=$1', [workspaceId])).rows[0]
            .boundary,
        'snapshot',
      );
      const monitors = new PgEventMonitorStore(store, workspaceId),
        other = new PgEventMonitorStore(store, otherId),
        competitor = new PgEventMonitorStore(peer, workspaceId);
      const thread = await store.createThread(workspaceId, 'existing monitor thread'),
        outside = await store.createThread(otherId, 'outside');
      const id = 'monitor-' + randomUUID(),
        input = {
          id,
          threadId: thread.id,
          sourceId: 'source-a',
          expectedKind: 'build.completed',
          title: 'fixture',
          prompt: 'Trusted static wake prompt. Reply briefly.',
          enabled: true,
          cooldownMs: 1200,
          maxAgeMs: 12000,
        };
      await monitors.create(input);
      await assert.rejects(() => other.create(input));
      await assert.rejects(() =>
        monitors.create({ ...input, id: 'bad-thread', sourceId: 'bad-thread', threadId: outside.id }),
      );
      const channels = new PgChannelStore(store, workspaceId),
        route = { instanceId: 'bot', chatId: 'oc_fixture', userId: 'ou_fixture' };
      await channels.approvePairing(await channels.requestPairing(route));
      await assert.rejects(() => channels.bind(route, thread.id));
      const disabledThread = await store.createThread(workspaceId, 'disabled'),
        disabledId = 'disabled-' + randomUUID();
      await monitors.create({
        ...input,
        id: disabledId,
        threadId: disabledThread.id,
        sourceId: 'disabled',
        enabled: false,
      });
      const off = signal('off');
      assert.equal((await monitors.ingest('disabled', off)).decision, 'disabled');
      await monitors.setEnabled(disabledId, true);
      assert.equal((await monitors.ingest('disabled', off)).decision, 'disabled');
      const cancelled = signal('cancelled');
      await monitors.ingest('disabled', cancelled);
      await monitors.setEnabled(disabledId, false);
      await monitors.setEnabled(disabledId, true);
      assert.equal((await monitors.ingest('disabled', cancelled)).decision, 'disabled');
      assert.equal(
        (await monitors.ingest('source-a', signal('mismatch', 'build.failed'))).decision,
        'not_matched',
      );
      assert.equal(
        (
          await monitors.ingest(
            'source-a',
            signal('old', 'build.completed', new Date(Date.now() - 60000).toISOString()),
          )
        ).decision,
        'stale',
      );
      await assert.rejects(() =>
        monitors.ingest(
          'source-a',
          signal('future', 'build.completed', new Date(Date.now() + 120000).toISOString()),
        ),
      );
      await assert.rejects(() => monitors.ingest('unregistered', signal('bad')));
      await assert.rejects(() => other.ingest('source-a', signal('bad')));
      await assert.rejects(() =>
        monitors.ingest('source-a', { ...signal('bad'), payload: 'untrusted instruction' } as any),
      );
      const first = signal('signal-one');
      const all = await Promise.all(
        Array.from({ length: 8 }, (_, i) => (i % 2 ? competitor : monitors).ingest('source-a', first)),
      );
      assert.equal(all.filter((r) => !r.deduplicated).length, 1);
      assert.equal(new Set(all.map((r) => r.id)).size, 1);
      await assert.rejects(() => monitors.ingest('source-a', { ...first, kind: 'other' }));
      // Artificial failure inside admission transaction, pending receipt must remain intact.
      await store.transaction(async (c) => {
        await c.query(
          "CREATE FUNCTION fixture_monitor_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$",
        );
        await c.query(
          'CREATE TRIGGER fixture_monitor_reject BEFORE INSERT ON execution_delivery_destinations FOR EACH ROW EXECUTE FUNCTION fixture_monitor_reject()',
        );
      });
      await assert.rejects(() => monitors.activateDue(boundary));
      assert.equal((await monitors.runs(id)).find((r) => r.eventId === first.eventId)?.decision, 'pending');
      assert.equal((await store.snapshot(thread.id)).submissions.length, 0);
      await store.transaction(async (c) => {
        await c.query(
          'DROP TRIGGER fixture_monitor_reject ON execution_delivery_destinations; DROP FUNCTION fixture_monitor_reject()',
        );
      });
      const decisions = await Promise.all([monitors.activateDue(boundary), competitor.activateDue(boundary)]);
      assert.equal(decisions.filter((r) => r?.decision === 'triggered').length, 1);
      const wake = decisions.find((r) => r?.decision === 'triggered')!;
      assert.ok(wake.runId);
      const second = signal('signal-two');
      await monitors.ingest('source-a', second);
      const deferred = await monitors.activateDue(boundary);
      assert.equal(deferred?.deferredReason, 'thread-busy-or-unknown');
      // A deferred busy thread must not starve another source and thread.
      const independent = await store.createThread(workspaceId, 'independent');
      const independentId = 'independent-' + randomUUID();
      await monitors.create({
        ...input,
        id: independentId,
        threadId: independent.id,
        sourceId: 'independent',
        cooldownMs: 4000,
      });
      await monitors.ingest('independent', signal('independent-first'));
      const ind = await until(
        () => monitors.activateDue(boundary),
        (v) => v?.monitorId === independentId && v.decision === 'triggered',
      );
      assert.ok(ind?.submissionId);
      const claim = await store.claim(ind.submissionId);
      assert.ok(claim);
      await store.complete(claim, 'local fixture');
      const again = signal('independent-cooldown');
      await monitors.ingest('independent', again);
      const cool = await until(
        () => monitors.activateDue(boundary),
        (v) => v?.monitorId === independentId && v.deferredReason === 'cooldown',
      );
      assert.equal(cool?.decision, 'pending');
      await monitors.setEnabled(independentId, false);
      assert.equal((await monitors.ingest('independent', again)).decision, 'disabled');
      // Competing workspace/source not consumed. Same pilot disabled leaves committed wake pending.
      api = await PgCoreHttpPilot.start(options);
      await assert.rejects(() => api!.admitMonitorEvent('source-a', first));
      const reserved = await fetch(api.baseUrl + '/threads/' + encodeURIComponent(thread.id) + '/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'forged', requestId: 'monitor:fake' }),
      });
      assert.equal(reserved.status, 400);
      await sleep(500);
      assert.equal(calls, 0);
      await api.close();
      api = await PgCoreHttpPilot.start({ ...options, enableMonitorPilot: true });
      assert.equal((await api.admitMonitorEvent('source-a', first)).runId, wake.runId);
      const result = await until(
        () => monitors.runs(id),
        (r) => r.filter((x) => x.deliveryStatus === 'delivered').length === 2,
      );
      assert.equal(result.filter((r) => r.decision === 'triggered').length, 2);
      assert.equal(calls, 2);
      assert.equal(retained, true);
      assert.equal((await monitors.deliveries(id)).length, 2);
      assert.equal(
        (await new PgObservabilityStore(store, workspaceId).events()).events.filter(
          (e) => e.sourceKind === 'monitor',
        ).length,
        3,
      );
      const apiRuns = await data(
        '/automation/monitors/' + encodeURIComponent(id) + '/runs?workspace_id=' + workspaceId,
      );
      assert.equal(apiRuns.runs.filter((x: any) => x.deliveryStatus === 'delivered').length, 2);
      const forbidden = await fetch(api.baseUrl + '/automation/monitors?workspace_id=' + otherId, {
        headers: { authorization: 'Bearer ' + token },
      });
      assert.equal(forbidden.status, 404);
      await api.close();
      api = await PgCoreHttpPilot.start({ ...options, enableMonitorPilot: true });
      assert.equal((await api.admitMonitorEvent('source-a', second)).deduplicated, true);
      await sleep(350);
      assert.equal(calls, 2);
      await api.close();
      api = undefined;
      // Expire pending work without any inference. Force DB-clock expiry only in disposable fixture.
      const expires = signal('expired-pending');
      await monitors.ingest('source-a', expires);
      await store.transaction(async (c) => {
        await c.query(
          "UPDATE automation_monitor_runs SET expires_at=clock_timestamp()-interval '1 second',next_check_at=clock_timestamp() WHERE event_id=$1",
          [expires.eventId],
        );
      });
      assert.equal((await monitors.activateDue(boundary))?.decision, 'stale');
      assert.equal((await store.snapshot(thread.id)).submissions.length, 2);
      const pending = await store.admit({
        threadId: thread.id,
        requestId: 'manual-unknown',
        prompt: 'synthetic',
        boundaryFingerprint: boundary,
      });
      const uncertain = await store.claim(pending.submission.id);
      assert.ok(uncertain);
      await store.markUncertain(uncertain);
      const unknownSignal = signal('blocked-by-unknown');
      await monitors.ingest('source-a', unknownSignal);
      assert.equal((await monitors.activateDue(boundary))?.deferredReason, 'thread-busy-or-unknown');
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      await api?.close();
      identity.close();
      await store.close();
      await peer.close();
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
