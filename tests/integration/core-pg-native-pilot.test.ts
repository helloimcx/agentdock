import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import type { DurableConfig } from '../../apps/daemon/src/agents/pi-durable/protocol.js';
import {
  PgPiExecutionPilot,
  pilotBoundary,
} from '../../apps/daemon/src/storage/postgres/pi-execution-pilot.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PiDurableHost } from '../../apps/daemon/src/agents/pi-durable/host.js';
const coreFile = process.env.AGENTDOCK_TEST_BUSINESS_PG_CONFIG_FILE,
  durableFile = process.env.AGENTDOCK_TEST_BUSINESS_DURABLE_PG_CONFIG_FILE;
test('Paired PostgreSQL pilot rejects legacy Core and Durable SQLite artifacts before any initialization', {skip:!coreFile || !durableFile, timeout:60000}, async(t)=>{
  const root=mkdtempSync(join(tmpdir(),'ad-native-pg-existing-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const core=JSON.parse(readFileSync(coreFile!,'utf8')), durable=JSON.parse(readFileSync(durableFile!,'utf8'));
  const coreDb=new Pool({host:core.host,port:core.port,database:core.database,user:core.user,password:core.password});
  const durableDb=new Pool({host:durable.host,port:durable.port,database:durable.database,user:durable.user,password:durable.password});
  t.after(async()=>{await coreDb.end(); await durableDb.end();});
  const tables=async (db:Pool,schema:string)=> (await db.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename',[schema])).rows;
  const coreBefore=await tables(coreDb,core.schema),durableBefore=await tables(durableDb,durable.schema);
  // A Core config swapped after validating the pair must also reject before open.
  let wrongCore:PgExecutionStore|undefined;
  try {await assert.rejects(async()=>{wrongCore=await PgExecutionStore.open(coreFile!,{identity:'b'.repeat(64),user:core.user});},/storage identity changed/i);}
  finally {await wrongCore?.close();}
  assert.deepEqual(await tables(coreDb,core.schema),coreBefore);
  const mismatched=join(root,'wrong-durable-marker'),mismatchedRuntime=join(mismatched,'runtime');
  mkdirSync(mismatchedRuntime,{recursive:true});
  writeFileSync(join(mismatchedRuntime,'pi-durable-postgres.identity'),'a'.repeat(64)+'\n',{mode:0o600});
  let wrongPilot:PgPiExecutionPilot|undefined;
  try {await assert.rejects(async()=>{wrongPilot=await PgPiExecutionPilot.open({coreFile:coreFile!,durableFile:durableFile!,userDataPath:mismatched});},/storage identity changed/i);}
  finally {await wrongPilot?.close();}
  assert.deepEqual(readdirSync(mismatched),['runtime']);
  assert.deepEqual(await tables(coreDb,core.schema),coreBefore);
  assert.deepEqual(await tables(durableDb,durable.schema),durableBefore);
  for(const name of ['local-core.db','pi-durable.sqlite']){
    for(const suffix of ['','-wal','-shm','-journal']){
      const filename=name+suffix;
      const userDataPath=join(root,filename),runtime=join(userDataPath,'runtime');
      mkdirSync(runtime,{recursive:true});writeFileSync(join(runtime,filename),'preserve',{mode:0o600});
      let pilot:PgPiExecutionPilot|undefined;
      try {
        await assert.rejects(async()=>{pilot=await PgPiExecutionPilot.open({coreFile:coreFile!,durableFile:durableFile!,userDataPath});},/existing.*SQLite|explicit migration/i);
        assert.deepEqual(readdirSync(userDataPath),['runtime']);
        assert.deepEqual(readdirSync(runtime),[filename]);
        assert.equal(readFileSync(join(runtime,filename),'utf8'),'preserve');
        assert.deepEqual(await tables(coreDb,core.schema),coreBefore);
        assert.deepEqual(await tables(durableDb,durable.schema),durableBefore);
      } finally {await pilot?.close();}
    }
  }
});

test(
  'Native business execution uses both PG schemas only and reconciles lost reply after durable commit without duplicate assistant entry',
  { skip: !coreFile || !durableFile },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'ad-native-pg-pilot-'));
    const userDataPath = join(root, 'core'),
      workspace = join(root, 'ws');
    mkdirSync(workspace);
    const opts = { coreFile: coreFile!, durableFile: durableFile!, userDataPath };
    let calls = 0;
    const server = createServer((req, res) => {
      calls++;
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'mock' };
      res.end(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'PG pair answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (
      server.address() as {
        port: number;
      }
    ).port;
    const config: DurableConfig = {
      workspaceId: 'pilot-' + randomUUID(),
      agentType: 'pi-durable',
      command: 'unused',
      args: [],
      workDir: workspace,
      model: 'mock',
      env: { OPENAI_API_KEY: 'fixture', OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1` },
    };
    let pilot: PgPiExecutionPilot | undefined,
      store: PgExecutionStore | undefined,
      host: PiDurableHost | undefined;
    const durable = JSON.parse(readFileSync(durableFile!, 'utf8'));
    const db = new Pool({
      host: durable.host,
      port: durable.port,
      database: durable.database,
      user: durable.user,
      password: durable.password,
      options: `-c search_path=${durable.schema}`,
    });
    try {
      pilot = await PgPiExecutionPilot.open(opts);
      const thread = await pilot.createThread(config.workspaceId, 'paired');
      const req = randomUUID();
      const one = await pilot.run(thread.id, req, 'first', config);
      assert.equal(one.answer, 'PG pair answer');
      assert.equal(calls, 1);
      await pilot.close();
      pilot = undefined;
      pilot = await PgPiExecutionPilot.open(opts);
      const replay = await pilot.run(thread.id, req, 'first', config);
      assert.equal(replay.runId, one.runId);
      assert.equal(replay.deduplicated, true);
      assert.equal(calls, 1);
      await pilot.close();
      pilot = undefined;
      // Simulate the precise lost-reply window: durable model answer committed; no Core final transaction.
      store = await PgExecutionStore.open(coreFile!);
      const gap = await store.createThread(config.workspaceId, 'gap');
      const admitted = await store.admit({
        threadId: gap.id,
        requestId: randomUUID(),
        prompt: 'gap request',
        boundaryFingerprint: pilotBoundary(config),
      });
      const claim = await store.claim(admitted.submission.id, 500);
      assert.ok(claim);
      host = new PiDurableHost({ userDataPath, postgresConfigFile: durableFile! });
      const worker = await host.submit({
        threadId: gap.id,
        coreSubmissionId: admitted.submission.id,
        coreRunId: admitted.submission.runId,
        prompt: 'gap request',
        config,
      });
      assert.equal(worker.answer, 'PG pair answer');
      assert.equal(calls, 2);
      assert.equal((await store.snapshot(gap.id)).finals.length, 0);
      await host.close();
      host = undefined;
      await store.close();
      store = undefined;
      await new Promise((r) => setTimeout(r, 550));
      pilot = await PgPiExecutionPilot.open(opts);
      assert.equal(await pilot.recoverExpired(admitted.submission.id, gap.id, config), true);
      const recovered = await pilot.run(gap.id, admitted.submission.requestId, 'gap request', config);
      assert.equal(recovered.answer, worker.answer);
      assert.equal(recovered.submissionId, admitted.submission.id);
      assert.equal(calls, 2);
      const snapshot = await pilot.store.snapshot(gap.id);
      assert.equal(snapshot.finals.length, 1);
      assert.equal(snapshot.messages.filter((m) => m.role === 'assistant').length, 1);
      assert.equal(snapshot.submissions[0].status, 'completed');
      assert.equal(snapshot.runs[0].status, 'completed');
      assert.equal(snapshot.tasks[0].status, 'completed');
      const assistant = await db.query(
        "SELECT count(*)::int AS n FROM entries WHERE conversation_id=$1 AND record::jsonb->>'kind'='pi.assistant'",
        [worker.conversationId],
      );
      assert.equal(assistant.rows[0].n, 1);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'local-core.db')), false);
      assert.equal(existsSync(join(userDataPath, 'runtime', 'pi-durable.sqlite')), false);
    } finally {
      await host?.close();
      await store?.close();
      await pilot?.close();
      await db.end();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
