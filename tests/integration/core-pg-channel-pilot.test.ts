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
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgChannelStore } from '../../apps/daemon/src/storage/postgres/channel-store.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
import { admitTrustedLarkText } from '../../apps/daemon/src/runtime/pg-lark-ingress.js';

const coreFile = process.env.AGENTDOCK_TEST_CHANNEL_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_CHANNEL_DURABLE_PG_CONFIG_FILE;
test('PG v4 upgrades transactionally to channel v5, old thread preserved', { skip: !coreFile }, async () => {
  const db = new Pool((await readCorePgConfig(coreFile!)).pool);
  const id = randomUUID();
  try {
    assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS m")).rows[0].m, null);
    for (const ddl of [CORE_EXECUTION_DDL, CORE_EFFECTS_DDL, CORE_SCHEDULE_DDL, CORE_IDENTITY_DDL])
      await db.query(ddl);
    await db.query('UPDATE core_execution_meta SET version=4');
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
    } finally {
      await store.close();
    }
  } finally {
    await db.end();
  }
});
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
test(
  'trusted Lark text: scoped pairing, atomic concurrent receipt, command quarantine, opt-in native restart',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-channel-')),
      workDir = join(root, 'workspace'),
      keyFile = join(root, 'key'),
      userDataPath = join(root, 'core');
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
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const store = await PgExecutionStore.open(coreFile!),
      workspaceId = 'ws-' + randomUUID(),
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
      const otherRoute = { ...route, userId: 'ou_other' };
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
        admitTrustedLarkText(channels, 'bot-a', event('om_one', 'hello channel', 'oc_chat', 'ou_other')),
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
      api = await PgCoreHttpPilot.start({ ...options, enableChannelPilot: true });
      assert.equal((await api.admitLarkText('bot-a', message)).deduplicated, true);
      const snap = await store.snapshot(thread.id);
      assert.equal(snap.messages.length, 2);
      assert.equal(snap.submissions.length, 1);
      assert.equal(calls, 1);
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
