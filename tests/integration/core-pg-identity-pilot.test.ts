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
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore, PgIdentityReads } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgCoreHttpPilot } from '../../apps/daemon/src/runtime/pg-core-http-pilot.js';
const coreFile = process.env.AGENTDOCK_TEST_IDENTITY_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_IDENTITY_DURABLE_PG_CONFIG_FILE;
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean) {
  const end = Date.now() + 15000;
  do {
    const v = await read();
    if (check(v)) return v;
    await new Promise((r) => setTimeout(r, 150));
  } while (Date.now() < end);
  throw Error('Identity test timed out');
}
test('real PG v3 fixture advances to v4 without losing earlier thread', { skip: !coreFile }, async () => {
  const cfg = await readCorePgConfig(coreFile!);
  const db = new Pool(cfg.pool);
  const id = 'identity-upgrade-' + randomUUID();
  try {
    assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS m")).rows[0].m, null);
    await db.query(CORE_EXECUTION_DDL);
    await db.query(CORE_EFFECTS_DDL);
    await db.query(CORE_SCHEDULE_DDL);
    await db.query('UPDATE core_execution_meta SET version=3');
    const ts = new Date().toISOString();
    await db.query(
      "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,'legacy',$1,$1,'old thread','pi-durable',$2,$2)",
      [id, ts],
    );
    await db.query('INSERT INTO thread_runtime_revisions VALUES($1,1)', [id]);
    const [a, b] = await Promise.all([PgExecutionStore.open(coreFile!), PgExecutionStore.open(coreFile!)]);
    try {
      assert.equal((await a.snapshot(id)).thread.title, 'old thread');
      assert.equal(
        (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
        CORE_EXECUTION_SCHEMA_VERSION,
      );
    } finally {
      await a.close();
      await b.close();
    }
  } finally {
    await db.end();
  }
});
test(
  'PG managed identity encrypts provider secret, pins revision, enforces scope and native runtime across restart',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'pg-identity-')),
      workDir = join(root, 'workspace'),
      userDataPath = join(root, 'core'),
      keyFile = join(root, 'master.key'),
      wrongKey = join(root, 'wrong.key'),
      inside = join(workDir, 'inside.key');
    mkdirSync(workDir);
    const key = randomBytes(32);
    writeFileSync(keyFile, key, { mode: 0o600 });
    writeFileSync(wrongKey, randomBytes(32), { mode: 0o600 });
    writeFileSync(inside, key, { mode: 0o600 });
    const secret = 'synthetic-' + randomUUID(),
      secret2 = 'synthetic-' + randomUUID();
    let calls = 0,
      used = '';
    const model = createServer((req, res) => {
      calls++;
      used = req.headers.authorization ?? '';
      req.resume();
      const b = { id: 'identity', object: 'chat.completion.chunk', created: 1, model: 'mock' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ ...b, choices: [{ index: 0, delta: { content: 'identity answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...b, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    const store = await PgExecutionStore.open(coreFile!),
      providerId = 'provider-' + randomUUID(),
      workspaceId = 'workspace-' + randomUUID(),
      deniedId = 'deny-' + randomUUID(),
      baseUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
    let identity: PgIdentityStore | undefined, api: PgCoreHttpPilot | undefined;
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
      identity = await PgIdentityStore.open(store, keyFile);
      const legacyWorkspace = 'legacy-' + randomUUID();
      await store.createThread(legacyWorkspace, 'existing');
      assert.equal(
        (
          await identity.putProvider(
            { id: providerId, name: 'fixture', baseUrl, model: 'mock', apiKey: secret },
            0,
          )
        ).revision,
        1,
      );
      await identity.createWorkspace({
        workspaceId,
        displayName: 'fixture',
        workDir,
        providerId,
        providerRevision: 1,
        allowRead: true,
      });
      await identity.createWorkspace({
        workspaceId: deniedId,
        displayName: 'denied',
        workDir,
        providerId,
        providerRevision: 1,
        allowRead: false,
      });
      assert.equal(
        (
          await identity.putProvider(
            { id: providerId, name: 'new', baseUrl, model: 'mock', apiKey: secret2 },
            1,
          )
        ).revision,
        2,
      );
      await assert.rejects(() =>
        identity!.putProvider({ id: providerId, name: 'stale', baseUrl, model: 'mock', apiKey: secret2 }, 1),
      );
      await assert.rejects(() =>
        identity!.createWorkspace({
          workspaceId,
          displayName: 'changed',
          workDir,
          providerId,
          providerRevision: 2,
          allowRead: true,
        }),
      );
      const read = new PgIdentityReads(store, workspaceId);
      assert.equal((await read.provider()).revision, 1);
      assert.doesNotMatch(
        JSON.stringify(
          await store.transaction(
            async (c) => (await c.query('SELECT * FROM model_providers WHERE id=$1', [providerId])).rows,
            'snapshot',
          ),
        ),
        new RegExp(secret + '|' + secret2),
      );
      assert.equal((await identity.resolve(workspaceId)).env.OPENAI_API_KEY, secret);
      await assert.rejects(() => identity!.resolve(deniedId));
      await assert.rejects(() => PgIdentityStore.open(store, wrongKey));
      await assert.rejects(() => PgIdentityStore.open(store, inside));
      await assert.rejects(() =>
        identity!.createWorkspace({
          workspaceId: legacyWorkspace,
          displayName: 'legacy',
          workDir,
          providerId,
          providerRevision: 1,
          allowRead: true,
        }),
      );
      const config = await identity.resolve(workspaceId);
      // Authenticated metadata prevents redirecting a stored token to an altered address.
      await store.transaction(async (c) => {
        await c.query("UPDATE model_providers SET name='tampered' WHERE id=$1 AND revision=1", [providerId]);
      });
      await assert.rejects(() => identity!.resolve(workspaceId));
      await store.transaction(async (c) => {
        await c.query("UPDATE model_providers SET name='fixture' WHERE id=$1 AND revision=1", [providerId]);
      });
      identity.close();
      identity = undefined;
      await assert.rejects(() =>
        PgCoreHttpPilot.start({ ...options, identity: { workspaceId: deniedId, keyFile } }),
      );
      await assert.rejects(() => PgCoreHttpPilot.start({ ...options, identity: undefined, config }));
      api = await PgCoreHttpPilot.start(options);
      const providers = await data('/providers');
      assert.equal(providers.providers.length, 1);
      assert.equal(providers.providers[0].revision, 1);
      assert.equal(providers.providers[0].api_key, undefined);
      assert.equal(providers.providers[0].env, undefined);
      const runtime = await data('/runtime/runtime-config');
      assert.equal(runtime.storage, 'postgres');
      assert.doesNotMatch(JSON.stringify(runtime), new RegExp(secret + '|' + secret2));
      const workspaces = await data('/workspaces');
      assert.equal(workspaces.workspaces[0].id, workspaceId);
      const security = await data('/workspace-security/' + encodeURIComponent(workspaceId));
      assert.equal(security.permissions['workspace.write'], 'deny');
      const thread = await data('/threads', { workspaceId, title: 'managed' });
      const p = '/threads/' + encodeURIComponent(thread.id),
        body = { content: 'fixture', requestId: randomUUID() };
      const admitted = await data(p + '/messages', body);
      await until(
        () => data(p + '/runtime-snapshot'),
        (x) =>
          x.submissions.some(
            (s: any) => s.submissionId === admitted.submissionId && s.status === 'completed',
          ),
      );
      assert.equal(calls, 1);
      assert.equal(used, 'Bearer ' + secret);
      await api.close();
      api = undefined;
      api = await PgCoreHttpPilot.start(options);
      assert.equal((await data(p + '/messages', body)).runId, admitted.runId);
      assert.equal(calls, 1);
      const r = await fetch(api.baseUrl + '/workspace-registry/' + encodeURIComponent(deniedId), {
        headers: { authorization: 'Bearer ' + token },
      });
      assert.equal(r.status, 404);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      identity?.close();
      await api?.close();
      await store.close();
      model.closeAllConnections();
      await new Promise<void>((r) => model.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
