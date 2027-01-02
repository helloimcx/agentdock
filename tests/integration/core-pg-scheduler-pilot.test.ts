import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { readCorePgConfig } from '../../apps/daemon/src/storage/postgres/core-config.js';
import {
  CORE_EXECUTION_DDL,
  CORE_EXECUTION_SCHEMA_VERSION,
} from '../../apps/daemon/src/storage/postgres/execution-schema.js';
import { CORE_EFFECTS_DDL } from '../../apps/daemon/src/storage/postgres/effects-schema.js';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AutomationCreateInput, AutomationActivation } from '@cc/superai-contracts';
import type { DurableConfig } from '../../apps/daemon/src/agents/pi-durable/protocol.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgChannelStore } from '../../apps/daemon/src/storage/postgres/channel-store.js';
import { PgScheduleStore } from '../../apps/daemon/src/storage/postgres/schedule-store.js';
import {
  PgPiExecutionPilot,
  pilotBoundary,
} from '../../apps/daemon/src/storage/postgres/pi-execution-pilot.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
import { extractFieldsInTimezone } from '../../apps/daemon/src/scheduler/cron.js';
import { PgScheduleWorker } from '../../apps/daemon/src/runtime/pg-schedule-worker.js';
const coreFile = process.env.AGENTDOCK_TEST_SCHEDULE_PG_CONFIG_FILE;
const durableFile = process.env.AGENTDOCK_TEST_SCHEDULE_DURABLE_PG_CONFIG_FILE;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function definition(workspaceId: string, activation: AutomationActivation): AutomationCreateInput {
  return {
    workspaceId,
    title: 'Synthetic schedule',
    enabled: true,
    activation,
    condition: { kind: 'always' },
    action: {
      kind: 'agent-prompt',
      promptTemplate: 'synthetic scheduled prompt',
      executionMode: 'same-thread',
    },
    delivery: { platform: 'local', route: { type: 'local', channelId: 'fixture' } },
    policies: { concurrency: 'skip-if-running', cooldownMs: 0 },
  };
}
const due = () => ({ kind: 'once' as const, runAt: new Date(Date.now() - 1000).toISOString() });
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean) {
  const deadline = Date.now() + 15000;
  do {
    const value = await read();
    if (check(value)) return value;
    await sleep(150);
  } while (Date.now() < deadline);
  throw Error('Schedule pilot timed out');
}
test(
  'v2 fixture upgrades transactionally to current schema with old execution row preserved',
  { skip: !coreFile },
  async () => {
    const cfg = await readCorePgConfig(coreFile!);
    const db = new Pool(cfg.pool);
    const old = 'v2-' + randomUUID();
    try {
      assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS m")).rows[0].m, null);
      await db.query(CORE_EXECUTION_DDL);
      await db.query(CORE_EFFECTS_DDL);
      await db.query('UPDATE core_execution_meta SET version=2');
      const ts = new Date().toISOString();
      await db.query(
        "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,'old',$1,$1,'prior','pi-durable',$2,$2)",
        [old, ts],
      );
      await db.query('INSERT INTO thread_runtime_revisions VALUES($1,1)', [old]);
      const [a, b] = await Promise.all([PgExecutionStore.open(coreFile!), PgExecutionStore.open(coreFile!)]);
      try {
        assert.equal((await a.snapshot(old)).thread.title, 'prior');
        assert.equal(
          (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
          CORE_EXECUTION_SCHEMA_VERSION,
        );
        assert.equal((await new PgScheduleStore(b).list('old')).length, 0);
      } finally {
        await a.close();
        await b.close();
      }
    } finally {
      await db.end();
    }
  },
);
test(
  'real PG scheduler owner slot and Core admission atomically commit; competing pollers, coalescing and unknown quarantine',
  { skip: !coreFile },
  async () => {
    const a = await PgExecutionStore.open(coreFile!),
      b = await PgExecutionStore.open(coreFile!);
    const sa = new PgScheduleStore(a),
      sb = new PgScheduleStore(b);
    try {
      const workspaceId = 'schedule-' + randomUUID(),
        thread = await a.createThread(workspaceId, 'scheduled'),
        boundary = '1'.repeat(64),
        id = 'test-' + randomUUID();
      const input = {
        id,
        threadId: thread.id,
        ownerKind: 'scheduler' as const,
        boundary,
        definition: definition(workspaceId, due()),
      };
      await Promise.all([sa.create(input), sb.create(input)]);
      await assert.rejects(() =>
        sb.create({ ...input, definition: { ...input.definition, title: 'changed' } }),
      );
      await assert.rejects(() =>
        sa.create({
          ...input,
          id: randomUUID(),
          definition: definition(workspaceId, {
            kind: 'provider-event',
            sourceType: 'fixture',
            sourceConfig: {},
          }),
        }),
      );
      const result = await Promise.all([
        sa.activateDue(workspaceId, boundary),
        sb.activateDue(workspaceId, boundary),
      ]);
      const slot = result.find(Boolean)!;
      assert.equal(result.filter(Boolean).length, 1);
      assert.equal(slot.decision, 'triggered');
      assert.equal((await a.snapshot(thread.id)).submissions.length, 1);
      assert.equal(await sa.activateDue(workspaceId, boundary), undefined);
      const claim = await b.claim(slot.submission_id!);
      assert.ok(claim);
      await a.complete(claim, 'scheduled final');
      await a.complete(claim, 'scheduled final');
      assert.equal((await sa.runs(workspaceId, id))[0].status, 'succeeded');
      const owners = await sa.runs(workspaceId, id),
        evaluations = await sa.evaluations(workspaceId, id),
        outbox = await sb.deliveries(workspaceId, id);
      assert.notEqual(owners[0].id, evaluations[0].id);
      assert.equal(owners[0].evaluationId, evaluations[0].id);
      assert.equal(outbox[0].ownerRunId, owners[0].id);
      assert.equal(outbox.length, 1);
      const worker = new PgScheduleWorker(a, workspaceId, boundary);
      await worker.poll();
      assert.equal((await sa.runs(workspaceId, id))[0].deliveryStatus, 'delivered');
      // Inject an unexpected slot write failure after admission; prove transaction/cursor rollback.
      const conflictId = 'collision-' + randomUUID(),
        badTime = due();
      await sa.create({ ...input, id: conflictId, definition: definition(workspaceId, badTime) });
      const before = (await a.snapshot(thread.id)).submissions.length;
      await a.transaction(async (c) => {
        await c.query(`CREATE FUNCTION fixture_slot_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.definition_id='${conflictId}' THEN RAISE EXCEPTION 'synthetic slot failure'; END IF; RETURN NEW; END $$`);
        await c.query('CREATE TRIGGER fixture_slot_failure BEFORE INSERT ON pg_schedule_slots FOR EACH ROW EXECUTE FUNCTION fixture_slot_failure()');
      });
      try {
        await assert.rejects(() => sa.activateDue(workspaceId, boundary), /synthetic slot failure/);
      } finally {
        await a.transaction(async (c) => {
          await c.query('DROP TRIGGER fixture_slot_failure ON pg_schedule_slots');
          await c.query('DROP FUNCTION fixture_slot_failure()');
        });
      }
      assert.equal((await a.snapshot(thread.id)).submissions.length, before);
      assert.equal((await sa.evaluations(workspaceId, conflictId)).length, 0);
      assert.equal(
        (await sa.list(workspaceId)).find((x) => x.id === conflictId)?.lastEvaluationAt,
        undefined,
      );
      const other = 'interval-' + randomUUID(),
        second = await a.createThread(other, 'interval'),
        intervalId = 'interval-' + randomUUID();
      await sa.create({
        id: intervalId,
        threadId: second.id,
        ownerKind: 'automation',
        boundary,
        definition: definition(other, { kind: 'interval', intervalMs: 1000 }),
      });
      await sleep(2200);
      const first = await sa.activateDue(other, boundary);
      assert.ok(first);
      assert.ok(first.evaluated_at.getTime() - first.slot_at.getTime() < 1000);
      assert.equal((await sa.evaluations(other, intervalId)).length, 1);
      const adjacent = await sb.activateDue(other, boundary);
      if (adjacent) assert.equal(adjacent.decision, 'skipped_action_running');
      assert.equal((await sa.runs(other, intervalId)).length, 1);
      await sleep(1100);
      const skipped = await sb.activateDue(other, boundary);
      assert.equal(skipped?.decision, 'skipped_action_running');
      const active = await a.claim(first.submission_id!);
      assert.ok(active);
      await a.markUncertain(active);
      await sleep(1100);
      assert.equal((await sb.activateDue(other, boundary))?.decision, 'skipped_action_running');
      assert.equal((await sa.runs(other, intervalId)).length, 1);
      const cooldownWorkspace = 'cooldown-' + randomUUID(),
        cooldownThread = await a.createThread(cooldownWorkspace, 'cooldown'),
        cooldownId = 'cooldown-' + randomUUID();
      const d = definition(cooldownWorkspace, { kind: 'interval', intervalMs: 1000 });
      d.policies.cooldownMs = 60000;
      await sa.create({
        id: cooldownId,
        threadId: cooldownThread.id,
        ownerKind: 'automation',
        boundary,
        definition: d,
      });
      await sleep(1100);
      const activation = await sa.activateDue(cooldownWorkspace, boundary);
      assert.ok(activation);
      const c = await a.claim(activation.submission_id!);
      assert.ok(c);
      await a.complete(c, 'cooldown final');
      await sleep(1100);
      assert.equal((await sb.activateDue(cooldownWorkspace, boundary))?.decision, 'skipped_cooldown');
      const cronId = 'cron-' + randomUUID();
      await sa.create({
        id: cronId,
        threadId: cooldownThread.id,
        ownerKind: 'scheduler',
        boundary,
        definition: definition(cooldownWorkspace, {
          kind: 'cron',
          expression: '0 9 * * *',
          timezone: 'Asia/Shanghai',
        }),
      });
      const cron = await a.transaction(
        async (db) =>
          (await db.query('SELECT next_at FROM pg_schedule_definitions WHERE id=$1', [cronId])).rows[0]
            .next_at,
        'snapshot',
      );
      assert.equal(extractFieldsInTimezone(cron, 'Asia/Shanghai').hour, 9);
    } finally {
      await a.close();
      await b.close();
    }
  },
);
test(
  'opt-in PG HTTP scheduler uses native Pi once, persists local receipt, survives restart with no SQLite',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-schedule-')),
      userDataPath = join(root, 'core'),
      workDir = join(root, 'ws');
    mkdirSync(workDir);
    let calls = 0;
    const model = createServer((req, res) => {
      calls++;
      req.resume();
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'mock' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'scheduled model result' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const config: DurableConfig = {
      workspaceId: 'http-schedule-' + randomUUID(),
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
    const options = {
      coreFile: coreFile!,
      durableFile: durableFile!,
      userDataPath,
      config,
      token: randomUUID() + randomUUID(),
      port: 0,
      enableSchedulePilot: true,
    };
    let pilot: PgPiExecutionPilot | undefined, api: PgCoreHttpPilot | undefined;
    const data = async (path: string) => {
      const r = await fetch(api!.baseUrl + path, { headers: { authorization: 'Bearer ' + options.token } });
      assert.equal(r.status, 200);
      return (await r.json()).data;
    };
    try {
      pilot = await PgPiExecutionPilot.open(options);
      const thread = await pilot.createThread(config.workspaceId, 'scheduled HTTP'),
        id = 'http-' + randomUUID();
      await new PgScheduleStore(pilot.store).create({
        id,
        threadId: thread.id,
        ownerKind: 'automation',
        boundary: pilotBoundary(config),
        definition: definition(config.workspaceId, due()),
      });
      const preId = 'pre-' + randomUUID();
      const schedule = new PgScheduleStore(pilot.store);
      await schedule.activateDue(config.workspaceId, pilotBoundary(config));
      await schedule.create({
        id: preId,
        threadId: thread.id,
        ownerKind: 'automation',
        boundary: pilotBoundary(config),
        definition: definition(config.workspaceId, due()),
      });
      await pilot.close();
      pilot = undefined;
      api = await PgCoreHttpPilot.start({ ...options, enableSchedulePilot: false });
      await sleep(650);
      assert.equal(calls, 0);
      await api.close();
      api = undefined;
      api = await PgCoreHttpPilot.start(options);
      const p = '/automations/' + encodeURIComponent(id),
        query = '?workspace_id=' + encodeURIComponent(config.workspaceId);
      const result = await until(
        () => data(p + '/runs' + query),
        (x) => x.runs.some((r: any) => r.status === 'succeeded' && r.deliveryStatus === 'delivered'),
      );
      assert.equal(result.runs.length, 1);
      await until(
        () => data('/automations/' + encodeURIComponent(preId) + '/runs' + query),
        (x) => x.runs.some((r: any) => r.deliveryStatus === 'delivered'),
      );
      assert.equal(calls, 2);
      assert.equal((await data(p + '/evaluations' + query)).evaluations.length, 1);
      assert.equal((await data(p + '/deliveries' + query)).deliveries.length, 1);
      assert.equal(
        (await data('/threads/' + encodeURIComponent(thread.id) + '/runtime-snapshot')).thread.messages
          .length,
        4,
      );
      await api.close();
      api = undefined;
      api = await PgCoreHttpPilot.start(options);
      await sleep(650);
      assert.equal(calls, 2);
      assert.equal((await data(p + '/runs' + query)).runs[0].id, result.runs[0].id);
      assert.equal(
        (
          await fetch(api.baseUrl + p + '/runs?workspace_id=wrong', {
            headers: { authorization: 'Bearer ' + options.token },
          })
        ).status,
        404,
      );
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      await api?.close();
      await pilot?.close();
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// The channel binding and schedule definitions share one thread ownership boundary.
async function scheduleChannelFixture(store: PgExecutionStore, workspaceId: string) {
  const path = mkdtempSync(join(tmpdir(), 'pg-schedule-channel-'));
  await store.transaction(async (c) => {
    await c.query('INSERT INTO workspace_registry(id,display_name,path) VALUES($1,$1,$2)', [workspaceId, path]);
  });
  const channels = new PgChannelStore(store, workspaceId);
  const pair = async () => {
    const route = { instanceId: 'bot', chatId: randomUUID(), userId: 'user' };
    await channels.approvePairing(await channels.requestPairing(route));
    return route;
  };
  return { path, channels, pair };
}

test('channel binding and time schedule creation exclude each other under concurrent thread ownership', { skip: !coreFile, timeout: 60000 }, async (t) => {
  const first = await PgExecutionStore.open(coreFile!);
  t.after(() => first.close());
  const second = await PgExecutionStore.open(coreFile!);
  t.after(() => second.close());
  const workspaceId = 'schedule-channel-' + randomUUID();
  const fixture = await scheduleChannelFixture(first, workspaceId);
  t.after(() => rmSync(fixture.path, { recursive: true, force: true }));
  const schedules = new PgScheduleStore(second), boundary = 'a'.repeat(64);
  const input = (threadId: string) => ({ id: randomUUID(), threadId, ownerKind: 'scheduler' as const, boundary, definition: definition(workspaceId, due()) });
  const scheduled = await first.createThread(workspaceId, 'scheduled');
  const disabled = input(scheduled.id); disabled.definition.enabled = false;
  await schedules.create(disabled);
  await assert.rejects(fixture.channels.bind(await fixture.pair(), scheduled.id), /schedule/i);
  const channel = await first.createThread(workspaceId, 'channel');
  await fixture.channels.bind(await fixture.pair(), channel.id);
  await assert.rejects(schedules.create(input(channel.id)), /channel/i);
  for (let i = 0; i < 8; i++) {
    const thread = await first.createThread(workspaceId, 'race');
    const route = await fixture.pair();
    const result = await Promise.allSettled([fixture.channels.bind(route, thread.id), schedules.create(input(thread.id))]);
    assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
    const states = await first.transaction(async (c) => (await c.query('SELECT EXISTS(SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1) AS channel, EXISTS(SELECT 1 FROM pg_schedule_definitions WHERE thread_id=$1) AS schedule', [thread.id])).rows[0], 'snapshot');
    assert.notEqual(states.channel, states.schedule);
  }
});

test('legacy conflicting schedule is durably blocked without starving later due work or committed local receipts', { skip: !coreFile, timeout: 60000 }, async (t) => {
  const store = await PgExecutionStore.open(coreFile!);
  t.after(() => store.close());
  const workspaceId = 'schedule-poison-' + randomUUID();
  const fixture = await scheduleChannelFixture(store, workspaceId);
  t.after(() => rmSync(fixture.path, { recursive: true, force: true }));
  const schedules = new PgScheduleStore(store), boundary = 'b'.repeat(64);
  const create = async (threadId: string, at: Date) => {
    const id = randomUUID();
    await schedules.create({ id, threadId, ownerKind: 'scheduler', boundary, definition: definition(workspaceId, { kind: 'once', runAt: at.toISOString() }) });
    return id;
  };
  const old = await store.createThread(workspaceId, 'old completed');
  const completed = await create(old.id, new Date(Date.now() - 60000));
  const slot = await schedules.activateDue(workspaceId, boundary);
  const claim = await store.claim(slot!.submission_id!);
  await store.complete(claim!, 'old receipt');
  assert.equal((await schedules.deliveries(workspaceId, completed))[0].status, 'pending');
  const poison = await store.createThread(workspaceId, 'legacy conflicting');
  const poisoned = await create(poison.id, new Date(Date.now() - 30000));
  const route = await fixture.pair();
  // Recreate an already-persisted v8 conflict without relying on the now-rejected public bind API.
  await store.transaction(async (c) => {
    await c.query('INSERT INTO platform_thread_bindings(workspace_id,instance_id,chat_id,platform_user_id,thread_id) VALUES($1,$2,$3,$4,$5)', [workspaceId, route.instanceId, route.chatId, route.userId, poison.id]);
  });
  const healthy = await store.createThread(workspaceId, 'healthy due');
  const next = await create(healthy.id, new Date(Date.now() - 10000));
  const worker = new PgScheduleWorker(store, workspaceId, boundary);
  await worker.poll();
  const blocked = (await schedules.list(workspaceId)).find((d) => d.id === poisoned)!;
  assert.equal(blocked.health, 'blocked');
  assert.match(blocked.blockedReason!, /channel/i);
  assert.equal((await store.snapshot(poison.id)).submissions.length, 0);
  assert.equal((await schedules.deliveries(workspaceId, completed))[0].status, 'delivered');
  await worker.poll();
  assert.equal((await schedules.runs(workspaceId, next)).length, 1);
  const cursor = await store.transaction(async (c) => (await c.query('SELECT next_at FROM pg_schedule_definitions WHERE id=$1', [poisoned])).rows[0].next_at, 'snapshot');
  assert.equal(cursor, null);
  const restarted = await PgExecutionStore.open(coreFile!);
  t.after(() => restarted.close());
  assert.equal((await new PgScheduleStore(restarted).list(workspaceId)).find((d) => d.id === poisoned)?.health, 'blocked');
  const nextOwner = (await schedules.runs(workspaceId, next))[0];
  const submission = (await store.snapshot(healthy.id)).submissions.find((sub) => sub.runId === nextOwner.acpRunId)!;
  await store.complete((await store.claim(submission.id))!, 'new receipt');
  const collisionAt = new Date(Date.now() - 1000);
  const conflict = await create(healthy.id, collisionAt);
  await store.transaction(async (c) => {
    await c.query(`CREATE FUNCTION fixture_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.definition_id='${conflict}' THEN RAISE EXCEPTION 'synthetic slot failure'; END IF; RETURN NEW; END $$`);
    await c.query('CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON pg_schedule_slots FOR EACH ROW EXECUTE FUNCTION fixture_receipt_failure()');
  });
  try {
    await assert.rejects(worker.poll(), /synthetic slot failure/);
    assert.equal((await schedules.deliveries(workspaceId, next))[0].status, 'delivered');
    assert.equal((await schedules.evaluations(workspaceId, conflict)).length, 0);
  } finally {
    await store.transaction(async (c) => {
      await c.query('DROP TRIGGER fixture_receipt_failure ON pg_schedule_slots');
      await c.query('DROP FUNCTION fixture_receipt_failure()');
    });
  }
});

test('historical reserved slot collision is quarantined while public schedule IDs require a committed receipt', { skip: !coreFile, timeout: 60000 }, async (t) => {
  const store = await PgExecutionStore.open(coreFile!);
  t.after(() => store.close());
  const workspaceId = 'reserved-schedule-' + randomUUID(), boundary = 'c'.repeat(64);
  const schedules = new PgScheduleStore(store);
  const thread = await store.createThread(workspaceId, 'conflict'), next = await store.createThread(workspaceId, 'normal');
  const badId = randomUUID(), nextId = randomUUID(), at = new Date(Date.now() - 60000).toISOString();
  const reserved = { threadId: thread.id, requestId: `schedule:${badId}:${at}`, prompt: 'unrelated', boundaryFingerprint: boundary };
  await schedules.create({ id: badId, threadId: thread.id, ownerKind: 'scheduler', boundary, definition: definition(workspaceId, { kind: 'once', runAt: at }) });
  await assert.rejects(store.admit(reserved), /committed receipt/i);
  // Seed a v8-style forged request without going through the public admission guard.
  const prior = await store.transaction((c) => store.admitIn(c, reserved));
  assert.equal(await store.claim(prior.submission.id), undefined);
  for (const kind of ['channel', 'monitor']) {
    const orphanThread = await store.createThread(workspaceId, kind + ' orphan');
    const orphan = await store.transaction((c) => store.admitIn(c, { ...reserved, threadId: orphanThread.id, requestId: kind + ':orphan' }));
    assert.equal(await store.claim(orphan.submission.id), undefined);
  }
  assert.equal(await store.nextPending(workspaceId, boundary, true, true, true), undefined);
  await schedules.create({ id: nextId, threadId: next.id, ownerKind: 'scheduler', boundary, definition: definition(workspaceId, due()) });
  const worker = new PgScheduleWorker(store, workspaceId, boundary);
  await worker.poll();
  const blocked = (await schedules.list(workspaceId)).find((d) => d.id === badId)!;
  assert.equal(blocked.health, 'blocked');
  assert.match(blocked.blockedReason!, /request identity/i);
  assert.deepEqual((await store.snapshot(thread.id)).submissions.map((s) => s.id), [prior.submission.id]);
  await worker.poll();
  const owner = (await schedules.runs(workspaceId, nextId))[0];
  assert.ok(owner.acpRunId);
  const legitimate = (await store.snapshot(next.id)).submissions[0];
  const replay = await store.admit({ threadId: next.id, requestId: legitimate.requestId, prompt: 'synthetic scheduled prompt', boundaryFingerprint: boundary });
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.submission.id, legitimate.id);
  assert.equal((await store.nextPending(workspaceId, boundary, true))?.id, legitimate.id);
  assert.equal(await store.nextPending(workspaceId, boundary, false), undefined);
});
