import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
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
import { CORE_CHANNEL_DDL } from '../../apps/daemon/src/storage/postgres/channel-schema.js';
import { PgDeliveryOutboxStore } from '../../apps/daemon/src/storage/postgres/delivery-store.js';
import { PgChannelDeliveryWorker } from '../../apps/daemon/src/runtime/pg-channel-delivery-worker.js';
import { LarkOutboundTransport } from '../../apps/daemon/src/channel/lark/outbound-transport.js';
import type { DeliveryRuntime } from '../../apps/daemon/src/automation/delivery-outbox-service.js';
import { CORE_IDENTITY_DDL } from '../../apps/daemon/src/storage/postgres/identity-schema.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgChannelStore } from '../../apps/daemon/src/storage/postgres/channel-store.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
import { admitTrustedLarkText } from '../../apps/daemon/src/runtime/pg-lark-ingress.js';

const coreFile = process.env.AGENTDOCK_TEST_CHANNEL_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_CHANNEL_DURABLE_PG_CONFIG_FILE;
test(
  'PG v5 upgrades transactionally to channel v6, old facts preserved',
  { skip: !coreFile, timeout: 60000 },
  async (t) => {
    // A legacy workspace must represent a dedicated directory, never the OS-wide temp root.
    // Linux tmpdir() is /tmp; using /tmp here accidentally covers the next fixture's private key.
    const legacyWorkDir = realpathSync(mkdtempSync(join(tmpdir(), 'pg-channel-legacy-')));
    t.after(() => rmSync(legacyWorkDir, { recursive: true, force: true }));
    const db = new Pool((await readCorePgConfig(coreFile!)).pool);
    const id = randomUUID();
    try {
      assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS m")).rows[0].m, null);
      for (const ddl of [
        CORE_EXECUTION_DDL,
        CORE_EFFECTS_DDL,
        CORE_SCHEDULE_DDL,
        CORE_IDENTITY_DDL,
        CORE_CHANNEL_DDL,
      ])
        await db.query(ddl);
      await db.query('UPDATE core_execution_meta SET version=5');
      await db.query(
        "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,'legacy',$1,$1,'old','pi-durable','2027-01-01','2027-01-01')",
        [id],
      );
      const ts = '2027-01-01',
        legacyId = 'old-channel-' + randomUUID(),
        run = 'run-' + randomUUID(),
        task = 'task-' + randomUUID(),
        msg = 'msg-' + randomUUID(),
        sub = 'sub-' + randomUUID(),
        code = 'pair-' + randomUUID();
      await db.query("INSERT INTO workspace_registry(id,display_name,path) VALUES('legacy','legacy',$1)", [
        legacyWorkDir,
      ]);
      await db.query(
        "INSERT INTO platform_pairings(code,workspace_id,instance_id,chat_id,platform_user_id,status,expires_at) VALUES($1,'legacy','legacy-bot','legacy-chat','legacy-user','approved',clock_timestamp())",
        [code],
      );
      await db.query(
        "INSERT INTO platform_users(workspace_id,instance_id,chat_id,platform_user_id,pairing_code) VALUES('legacy','legacy-bot','legacy-chat','legacy-user',$1)",
        [code],
      );
      await db.query(
        "INSERT INTO platform_thread_bindings(workspace_id,instance_id,chat_id,platform_user_id,thread_id) VALUES('legacy','legacy-bot','legacy-chat','legacy-user',$1)",
        [id],
      );
      await db.query(
        "INSERT INTO messages(id,thread_id,role,content,timestamp,kind,seq) VALUES($1,$2,'user','old user',$3,'final',0)",
        [msg, id, ts],
      );
      await db.query("INSERT INTO runs VALUES($1,$2,'queued',$3,$3)", [run, id, ts]);
      await db.query(
        "INSERT INTO agent_tasks(id,workspace_id,device_id,runtime_id,thread_id,run_id,title,prompt,status,created_at,updated_at,queued_at) VALUES($1,'legacy','local','pi-durable',$2,$3,'old','old','queued',$4,$4,$4)",
        [task, id, run, ts],
      );
      await db.query(
        "INSERT INTO thread_submissions(id,thread_id,request_id,operation_kind,runtime_type,run_id,message_id,task_id,digest,payload_json,status,created_at,updated_at) VALUES($1,$2,$3,'message','pi-durable',$4,$5,$6,'digest',$7,'pending',$8,$8)",
        [
          sub,
          id,
          legacyId,
          run,
          msg,
          task,
          JSON.stringify({ input: 'old user', boundaryFingerprint: 'a'.repeat(64) }),
          ts,
        ],
      );
      await db.query(
        "INSERT INTO channel_message_admissions(request_key,workspace_id,instance_id,chat_id,platform_user_id,message_id,digest,submission_id) VALUES($1,'legacy','legacy-bot','legacy-chat','legacy-user','legacy-event','digest',$2)",
        [legacyId, sub],
      );
      const store = await PgExecutionStore.open(coreFile!);
      try {
        assert.equal((await store.listThreads('legacy'))[0].id, id);
        const inside = join(legacyWorkDir, 'inside.key');
        writeFileSync(inside, randomBytes(32), { mode: 0o600 });
        await assert.rejects(
          () => PgIdentityStore.open(store, inside),
          /Identity key must be outside workspace/,
        );

        assert.equal(
          (
            await db.query('SELECT deliver_final FROM channel_message_admissions WHERE request_key=$1', [
              legacyId,
            ])
          ).rows[0].deliver_final,
          false,
        );
        const claim = await store.claim(sub);
        assert.ok(claim);
        await store.complete(claim, 'legacy final');
        assert.equal((await store.snapshot(id)).deliveries.length, 0);
        assert.equal(
          (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
          CORE_EXECUTION_SCHEMA_VERSION,
        );
      } finally {
        await store.close();
      }
    } finally {
      await db.end();
    }
  },
);
function event(id: string, text: string, chat = 'oc_chat', user = 'ou_user') {
  return {
    event: {
      message: {
        message_id: id,
        chat_id: chat,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
      sender: { sender_type: 'user', sender_id: { open_id: user } },
    },
  };
}
function fixtureTransport(
  workspaceId: string,
  instanceId: string,
  onSend: (chat: string, body: unknown) => Promise<string>,
): DeliveryRuntime {
  const transport = new LarkOutboundTransport();
  const state = {
    client: {
      im: {
        message: {
          create: async (input: any) => ({
            data: { message_id: await onSend(input.data.receive_id, JSON.parse(input.data.content)) },
          }),
        },
      },
    },
  } as any;
  return {
    platform: 'lark',
    getStatus: async (ws, inst) => ({
      workspaceId: ws,
      instanceId: inst,
      platform: 'lark',
      enabled: true,
      connected: ws === workspaceId && inst === instanceId,
      status: 'running',
      pendingPairings: 0,
      authorizedUsers: 1,
    }),
    sendOutboundMessage: async (ws, input) => {
      assert.equal(ws, workspaceId);
      assert.equal(input.route.instanceId, instanceId);
      assert.equal(input.parts.length, 1);
      const part = input.parts[0];
      if (part.type !== 'text') throw Error('Final text only');
      const receipt = await transport.sendTextAsMessage(state, input.route.channelId, part.text);
      return {
        platform: 'lark',
        workspaceId: ws,
        channelId: input.route.channelId,
        participantId: input.route.participantId,
        deliveryAcknowledgement: receipt.messageId ? 'confirmed' : 'unknown',
        messageIds: receipt.messageId ? [receipt.messageId] : [],
      };
    },
  };
}
async function waitFor(check: () => Promise<boolean>) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('Channel delivery timed out.');
}
test(
  'trusted Lark text: scoped pairing, atomic concurrent receipt, command quarantine, opt-in native restart',
  { skip: !coreFile || !durableFile, timeout: 60000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pg-channel-')),
      workDir = join(root, 'workspace'),
      keyFile = join(root, 'key'),
      userDataPath = join(root, 'core');
    let api: PgCoreHttpPilot | undefined,
      openedStore: PgExecutionStore | undefined,
      openedIdentity: PgIdentityStore | undefined;
    mkdirSync(workDir);
    writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    let calls = 0;
    const model = createServer((req, res) => {
      calls++;
      req.resume();
      const b = { id: 'channel', object: 'chat.completion.chunk', created: 1, model: 'mock' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({
            ...b,
            choices: [{ index: 0, delta: { content: 'channel answer' }, finish_reason: null }],
          }) +
          '\n\ndata: ' +
          JSON.stringify({ ...b, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
    // Register teardown before any fallible setup (including opening the identity store).
    // Otherwise a setup error can leave the mock HTTP server / PG pool alive indefinitely.
    t.after(async () => {
      try {
        await api?.close();
      } finally {
        try {
          openedIdentity?.close();
          await openedStore?.close();
        } finally {
          try {
            model.closeAllConnections();
            if (model.listening) await new Promise<void>((r) => model.close(() => r()));
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }
      }
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const store = (openedStore = await PgExecutionStore.open(coreFile!)),
      workspaceId = 'ws-' + randomUUID(),
      otherId = 'other-' + randomUUID(),
      providerId = 'provider-' + randomUUID();
    const identity = (openedIdentity = await PgIdentityStore.open(store, keyFile));
    const token = randomUUID() + randomUUID(),
      options = {
        coreFile: coreFile!,
        durableFile: durableFile!,
        userDataPath,
        token,
        port: 0,
        identity: { workspaceId, keyFile },
      };
    {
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
      const channels = new PgChannelStore(store, workspaceId),
        other = new PgChannelStore(store, otherId);
      const route = { instanceId: 'bot-a', chatId: 'oc_chat', userId: 'ou_user' },
        thread = await store.createThread(workspaceId, 'channel'),
        outside = await store.createThread(otherId, 'other');
      const pending = await channels.requestPairing(route);
      await assert.rejects(() => other.approvePairing(pending));
      await assert.rejects(() => channels.bind(route, thread.id));
      const expired = await channels.requestPairing({ ...route, userId: 'expired' }, 1);
      await store.transaction(async (c) => {
        await c.query(
          "UPDATE platform_pairings SET expires_at=clock_timestamp()-interval '1 second' WHERE code=$1",
          [expired],
        );
      });
      await assert.rejects(() => channels.approvePairing(expired));
      assert.equal(
        await store.transaction(
          async (c) =>
            (await c.query('SELECT status FROM platform_pairings WHERE code=$1', [expired])).rows[0].status,
          'snapshot',
        ),
        'expired',
      );
      await channels.approvePairing(pending);
      await assert.rejects(() => channels.approvePairing(pending));
      await assert.rejects(() => channels.bind(route, outside.id));
      const otherRoute = { ...route, chatId: 'oc_other', userId: 'ou_other' };
      await channels.approvePairing(await channels.requestPairing(otherRoute));
      const oldThread = await store.createThread(workspaceId, 'history');
      await store.transaction(async (c) => {
        await c.query(
          "INSERT INTO messages(id,thread_id,role,content,timestamp,kind,seq) VALUES($1,$2,'system','prior','2027-01-01','system',0)",
          [randomUUID(), oldThread.id],
        );
      });
      await assert.rejects(() => channels.bind(otherRoute, oldThread.id));
      const otherThread = await store.createThread(workspaceId, 'other route');
      await channels.bind(otherRoute, otherThread.id);
      await channels.bind(route, thread.id);
      const ambiguous = { ...route, userId: 'ou_ambiguous' };
      await channels.approvePairing(await channels.requestPairing(ambiguous));
      const ambiguousThread = await store.createThread(workspaceId, 'ambiguous');
      await assert.rejects(() => channels.bind(ambiguous, ambiguousThread.id));
      await assert.rejects(() =>
        store.admit({
          threadId: thread.id,
          requestId: 'channel:fake',
          prompt: 'fake',
          boundaryFingerprint: 'a'.repeat(64),
        }),
      );
      await assert.rejects(() =>
        store.admit({
          threadId: thread.id,
          requestId: 'web-other',
          prompt: 'not channel',
          boundaryFingerprint: 'a'.repeat(64),
        }),
      );
      await store.transaction(async (c) => {
        await c.query(
          "CREATE FUNCTION fixture_channel_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.message_id='om_fail' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$",
        );
        await c.query(
          'CREATE TRIGGER fixture_channel_reject BEFORE INSERT ON channel_message_admissions FOR EACH ROW EXECUTE FUNCTION fixture_channel_reject()',
        );
      });
      await assert.rejects(() => admitTrustedLarkText(channels, 'bot-a', event('om_fail', 'rollback')));
      assert.equal((await store.snapshot(thread.id)).submissions.length, 0);
      await store.transaction(async (c) => {
        await c.query(
          'DROP TRIGGER fixture_channel_reject ON channel_message_admissions; DROP FUNCTION fixture_channel_reject()',
        );
      });

      const message = event('om_one', 'hello channel');
      await assert.rejects(() => admitTrustedLarkText(channels, 'bot-b', message));
      await assert.rejects(() =>
        admitTrustedLarkText(channels, 'bot-a', event('om_one', 'hello channel', 'wrong')),
      );
      await assert.rejects(() =>
        admitTrustedLarkText(channels, 'bot-a', event('om_one', 'hello channel', 'oc_chat', 'wrong')),
      );
      await assert.rejects(() => admitTrustedLarkText(other, 'bot-a', message));
      assert.throws(() => admitTrustedLarkText(channels, 'bot-a', event('', 'hello')));
      const group = event('om_group', 'hello');
      group.event.message.chat_type = 'group';
      assert.throws(() => admitTrustedLarkText(channels, 'bot-a', group));
      api = await PgCoreHttpPilot.start(options);
      await assert.rejects(() => api!.admitLarkText('bot-a', message));
      const all = await Promise.all(
        Array.from({ length: 8 }, () => admitTrustedLarkText(channels, 'bot-a', message)),
      );
      const first = all[0];
      assert.equal(first.kind, 'message');
      if (first.kind !== 'message') throw Error('message required');
      assert.equal(all.filter((x) => !x.deduplicated).length, 1);
      assert.equal(new Set(all.map((x) => (x.kind === 'message' ? x.runId : ''))).size, 1);
      await assert.rejects(() => admitTrustedLarkText(channels, 'bot-a', event('om_one', 'changed')));
      await assert.rejects(() =>
        admitTrustedLarkText(channels, 'bot-a', event('om_one', 'hello channel', 'oc_other', 'ou_other')),
      );
      const blocked = await admitTrustedLarkText(channels, 'bot-a', event('om_cmd', '/new'));
      assert.deepEqual(blocked, { kind: 'blocked-command', deduplicated: false });
      assert.deepEqual(await admitTrustedLarkText(channels, 'bot-a', event('om_cmd', '/new')), {
        kind: 'blocked-command',
        deduplicated: true,
      });
      await assert.rejects(() => admitTrustedLarkText(channels, 'bot-a', event('om_cmd', 'normal text')));
      const path = '/threads/' + encodeURIComponent(thread.id);
      const reserved = await fetch(api.baseUrl + path + '/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'fake', requestId: 'channel:spoof' }),
      });
      assert.equal(reserved.status, 400);
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(calls, 0);
      assert.equal((await store.snapshot(thread.id)).submissions.length, 1);
      await api.close();
      api = undefined;
      api = await PgCoreHttpPilot.start({ ...options, enableChannelPilot: true });
      const replay = await api.admitLarkText('bot-a', message);
      assert.equal(replay.kind, 'message');
      if (replay.kind === 'message') assert.equal(replay.runId, first.runId);
      const deadline = Date.now() + 15000;
      while (!(await store.finalByRun(first.runId)) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 150));
      assert.equal((await store.finalByRun(first.runId))?.content, 'channel answer');
      assert.equal(calls, 1);
      await api.close();
      api = undefined;
      const outbox = new PgDeliveryOutboxStore(store);
      const record = (await store.snapshot(thread.id)).deliveries[0];
      assert.ok(record);
      assert.equal(record.status, 'pending');
      assert.equal(record.ownerKind, 'channel');
      assert.equal(record.route.channelId, route.chatId);
      assert.equal(record.route.instanceId, route.instanceId);
      assert.equal(record.content, 'channel answer');
      assert.ok(record.sourceMessageId);
      let sends = 0;
      const runtime = fixtureTransport(workspaceId, 'bot-a', async (chat, body) => {
        assert.equal(chat, 'oc_chat');
        assert.match(JSON.stringify(body), /channel answer/);
        sends++;
        return 'om_confirmed';
      });
      // Worker remains shut off when no transport was injected. Restart with test-only SDK adapter.
      await assert.rejects(() => PgCoreHttpPilot.start(options, { instanceId: 'bot-a', runtime }));
      api = await PgCoreHttpPilot.start(
        { ...options, enableChannelPilot: true },
        { instanceId: 'bot-a', runtime },
      );
      const concurrent = new PgChannelDeliveryWorker(store, workspaceId, { instanceId: 'bot-a', runtime });
      await concurrent.poll();
      await waitFor(async () => (await outbox.get(record.id))?.status === 'delivered');
      assert.equal(sends, 1);
      assert.deepEqual((await outbox.get(record.id))?.messageIds, ['om_confirmed']);
      assert.equal((await api.admitLarkText('bot-a', message)).deduplicated, true);
      const snap = await store.snapshot(thread.id);
      assert.equal(snap.messages.length, 2);
      assert.equal(snap.submissions.length, 1);
      assert.equal(calls, 1);
      await api.close();
      api = undefined;
      api = await PgCoreHttpPilot.start(
        { ...options, enableChannelPilot: true },
        { instanceId: 'bot-a', runtime },
      );
      await concurrent.poll();
      assert.equal(sends, 1);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
      await api.close();
      api = undefined;
      async function terminal(
        id: string,
        chat = route.chatId,
        user = route.userId,
        instance = route.instanceId,
      ) {
        const eventReceipt = await admitTrustedLarkText(
          channels,
          instance,
          event(id, 'synthetic', chat, user),
        );
        assert.equal(eventReceipt.kind, 'message');
        if (eventReceipt.kind !== 'message') throw Error('text required');
        const claim = await store.claim(eventReceipt.submissionId);
        assert.ok(claim);
        await store.complete(claim, 'final ' + id);
        const delivery = (await outbox.list(workspaceId)).find((x) => x.acpRunId === eventReceipt.runId)!;
        assert.ok(delivery);
        return delivery;
      }
      const bad = await admitTrustedLarkText(channels, 'bot-a', event('om_atomic', 'atomic'));
      if (bad.kind !== 'message') throw Error('message required');
      const atomicClaim = await store.claim(bad.submissionId);
      assert.ok(atomicClaim);
      const dest = await store.transaction(
        async (c) =>
          (
            await c.query('SELECT destination_json FROM execution_delivery_destinations WHERE run_id=$1', [
              bad.runId,
            ])
          ).rows[0].destination_json,
        'snapshot',
      );
      await store.transaction(async (c) => {
        await c.query(
          "UPDATE execution_delivery_destinations SET destination_json=jsonb_set(destination_json,'{route,channelId}', $2::jsonb) WHERE run_id=$1",
          [bad.runId, JSON.stringify('wrong')],
        );
      });
      await assert.rejects(() => store.complete(atomicClaim, 'must rollback'));
      assert.equal(await store.finalByRun(bad.runId), undefined);
      assert.equal(
        (await outbox.list(workspaceId)).some((r) => r.acpRunId === bad.runId),
        false,
      );
      await store.transaction(async (c) => {
        await c.query('UPDATE execution_delivery_destinations SET destination_json=$2 WHERE run_id=$1', [
          bad.runId,
          JSON.stringify(dest),
        ]);
      });
      await store.complete(atomicClaim, 'atomic final');
      const atomicRecord = (await outbox.list(workspaceId)).find((r) => r.acpRunId === bad.runId)!;
      await new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-a',
        runtime: fixtureTransport(workspaceId, 'bot-a', async () => 'om_atomic_ack'),
      }).poll();
      assert.equal((await outbox.get(atomicRecord.id))?.status, 'delivered');
      const lost = await terminal('om_lost');
      const following = await terminal('om_follow');
      const isolated = await terminal('om_isolated', 'oc_other', 'ou_other');
      let attempts = 0;
      const lostRuntime = fixtureTransport(workspaceId, 'bot-a', async (_chat, body) => {
        attempts++;
        if (JSON.stringify(body).includes('om_lost'))
          throw Error('simulated remote accept then lost acknowledgement');
        return 'om_next';
      });
      const worker = new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-a',
        runtime: lostRuntime,
      });
      await worker.poll();
      assert.equal((await outbox.get(lost.id))?.status, 'unknown');
      assert.equal((await outbox.get(following.id))?.status, 'pending');
      assert.equal((await outbox.get(isolated.id))?.status, 'delivered');
      const before = attempts;
      await worker.poll();
      assert.equal(attempts, before);
      const wrongWorker = new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-b',
        runtime: fixtureTransport(workspaceId, 'bot-b', async () => {
          throw Error('wrong bot sent');
        }),
      });
      await wrongWorker.poll();
      await assert.rejects(() =>
        wrongWorker.reconcile(
          lost.id,
          1,
          { action: 'confirm-delivered', reason: 'wrong scope' },
          'operator',
          ['om_remote'],
        ),
      );
      await assert.rejects(() =>
        worker.reconcile(lost.id, 1, { action: 'confirm-delivered', reason: 'missing receipt' }, 'operator'),
      );
      await assert.rejects(() =>
        worker.reconcile(lost.id, 1, { action: 'retry', reason: 'uncertain' }, 'operator'),
      );
      await worker.reconcile(
        lost.id,
        1,
        { action: 'confirm-delivered', reason: 'verified fixture remote receipt' },
        'operator',
        ['om_remote'],
      );
      await worker.poll();
      assert.equal((await outbox.get(following.id))?.status, 'delivered');
      assert.equal((await outbox.audits(lost.id)).length, 1);
      const botRoute = { instanceId: 'bot-b', chatId: 'oc_chat', userId: 'ou_user' };
      await channels.approvePairing(await channels.requestPairing(botRoute));
      const botThread = await store.createThread(workspaceId, 'bot b');
      await channels.bind(botRoute, botThread.id);
      const botDelivery = await terminal('om_bot_b', botRoute.chatId, botRoute.userId, botRoute.instanceId);
      await worker.poll();
      assert.equal((await outbox.get(botDelivery.id))?.status, 'pending');
      const botB = new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-b',
        runtime: fixtureTransport(workspaceId, 'bot-b', async () => 'om_bot_b_ack'),
      });
      await botB.poll();
      assert.equal((await outbox.get(botDelivery.id))?.status, 'delivered');
      const crashed = await terminal('om_crashed');
      const claim = await outbox.claim(crashed.id, 20);
      assert.ok(claim);
      await new Promise((r) => setTimeout(r, 50));
      await wrongWorker.poll();
      assert.equal((await outbox.get(crashed.id))?.status, 'sending');
      await worker.poll();
      assert.equal((await outbox.get(crashed.id))?.status, 'unknown');
      await assert.rejects(() => outbox.settle(crashed.id, claim.attempt, 'delivered', ['late']));
      await worker.reconcile(
        crashed.id,
        claim.attempt,
        { action: 'retry', reason: 'fixture checked', acknowledgeDuplicateRisk: true },
        'operator',
      );
      await worker.poll();
      assert.equal((await outbox.get(crashed.id))?.attempt, 2);
      assert.equal((await outbox.get(crashed.id))?.status, 'delivered');
      const mismatch = await terminal('om_mismatch');
      const badRuntime = {
        ...lostRuntime,
        sendOutboundMessage: async () => ({
          platform: 'lark',
          workspaceId,
          channelId: 'wrong',
          participantId: route.userId,
          messageIds: ['om_wrong'],
          deliveryAcknowledgement: 'confirmed' as const,
        }),
      };
      await new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-a',
        runtime: badRuntime,
      }).poll();
      assert.equal((await outbox.get(mismatch.id))?.status, 'unknown');
      await worker.reconcile(mismatch.id, 1, { action: 'cancel', reason: 'fixture mismatch' }, 'operator');
      const hung = await terminal('om_hung');
      const hungRuntime = { ...lostRuntime, sendOutboundMessage: () => new Promise<never>(() => {}) };
      const bounded = new PgChannelDeliveryWorker(store, workspaceId, {
        instanceId: 'bot-a',
        runtime: hungRuntime,
        effectTimeoutMs: 100,
      });
      await bounded.poll();
      assert.equal((await outbox.get(hung.id))?.status, 'unknown');
      await bounded.poll();
      assert.equal((await outbox.get(hung.id))?.attempt, 1);
    }
  },
);
