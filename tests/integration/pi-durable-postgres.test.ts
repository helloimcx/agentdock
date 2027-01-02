import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { Pool } from 'pg';
import { PiDurableHost } from '../../apps/daemon/src/agents/pi-durable/host.js';

test('explicit PG mode refuses an existing durable SQLite state before opening a worker', async () => {
  const dir=mkdtempSync(join(tmpdir(),'ad-pg-existing-'));
  mkdirSync(join(dir,'runtime'));writeFileSync(join(dir,'runtime','pi-durable.sqlite'),'preserve');
  const host=new PiDurableHost({userDataPath:dir,postgresConfigFile:join(dir,'missing.json')});
  try{await assert.rejects(host.start(),/existing.*sqlite|migration/i);}finally{await host.close();rmSync(dir,{recursive:true,force:true});}
});

test('explicit PG mode fails closed without creating SQLite on invalid configuration', async () => {
  const dir=mkdtempSync(join(tmpdir(),'ad-pg-invalid-'));
  const file=join(dir,'invalid.json');writeFileSync(file,'{}',{mode:0o600});
  const host=new PiDurableHost({userDataPath:dir,postgresConfigFile:file});
  try{await assert.rejects(host.start(),/postgres.*config/i);assert.equal(existsSync(host.databasePath),false);}finally{await host.close();rmSync(dir,{recursive:true,force:true});}
});

test('first-start connection failure pins target before the worker attempts opening storage', {timeout:15000}, async(t)=>{
  const dir=mkdtempSync(join(tmpdir(),'ad-pg-failed-start-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const server=createTcpServer(socket=>socket.destroy());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const target={host:'127.0.0.1',port:(server.address() as {port:number}).port,database:'fixture',schema:'durable_first_start'};
  const configFile=join(dir,'private.json'), marker=join(dir,'runtime','pi-durable-postgres.identity');
  writeFileSync(configFile,JSON.stringify({...target,user:'fixture',password:'fixture'}),{mode:0o600});
  const host=new PiDurableHost({userDataPath:dir,postgresConfigFile:configFile});
  try {
    await assert.rejects(host.start(),/PostgreSQL Durable storage unavailable/i);
    const fingerprint=createHash('sha256').update(JSON.stringify(target)).digest('hex');
    assert.equal(readFileSync(marker,'utf8'),fingerprint+'\n');
    writeFileSync(configFile,JSON.stringify({...target,schema:'durable_other',user:'fixture',password:'fixture'}));
    await assert.rejects(host.start(),/storage identity changed/i);
    assert.equal(readFileSync(marker,'utf8'),fingerprint+'\n');
  } finally {await host.close();}
});
const pgFile=process.env.AGENTDOCK_TEST_PG_CONFIG_FILE;
test('Durable identity mismatch rejects before initializing the target PostgreSQL schema', {skip:!pgFile,timeout:60000}, async (t)=>{
  const dir=mkdtempSync(join(tmpdir(),'ad-pg-wrong-target-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cfg=JSON.parse(readFileSync(pgFile!,'utf8'));
  const pg=new Pool({host:cfg.host,port:cfg.port,database:cfg.database,user:cfg.user,password:cfg.password});
  t.after(()=>pg.end());
  const runtime=join(dir,'runtime'),marker=join(runtime,'pi-durable-postgres.identity');
  mkdirSync(runtime);
  const tables=async()=> (await pg.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename',[cfg.schema])).rows;
  // The dedicated CI fixture has not opened a Harness yet.
  assert.deepEqual(await tables(),[]);
  for(const identity of ['a'.repeat(64),'invalid-marker']) {
    writeFileSync(marker,identity+'\n',{mode:0o600});
    const host=new PiDurableHost({userDataPath:dir,postgresConfigFile:pgFile});
    try {
      await assert.rejects(host.start(),/storage identity|identity marker/i);
      assert.deepEqual(await tables(),[]);
      assert.equal(readFileSync(marker,'utf8'),identity+'\n');
      assert.equal(existsSync(host.databasePath),false);
    } finally {await host.close();}
  }
  // Simulate the config changing between host validation and worker startup.
  const child=spawn(process.execPath,[join(__dirname,'../../apps/daemon/src/agents/pi-durable/worker/worker.mjs')],{stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill());
  const closed=once(child,'exit');
  const lines=createInterface({input:child.stdout});
  try {
    const response=once(lines,'line');
    child.stdin.write(JSON.stringify({id:1,method:'open',params:{storage:{type:'postgres',configFile:pgFile,expectedIdentity:'b'.repeat(64),expectedUser:cfg.user}}})+'\n');
    const reply=JSON.parse(String((await response)[0]));
    assert.equal(reply.ok,false);
    assert.match(reply.error,/storage identity changed/i);
    assert.deepEqual(await tables(),[]);
  } finally {
    lines.close();child.stdin.end();
    await closed;
  }
});

test('real PostgreSQL preserves independent thread identity and rejects a second schema owner', {skip:!pgFile}, async()=>{
  const a=mkdtempSync(join(tmpdir(),'ad-pg-a-'));const b=mkdtempSync(join(tmpdir(),'ad-pg-b-'));let calls=0;
  const server=createServer((req,res)=>{calls++;req.resume();res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'mock',choices:[{index:0,delta:{content:'PG ok'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'mock',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;
  const host=new PiDurableHost({userDataPath:a,postgresConfigFile:pgFile});
  const other=new PiDurableHost({userDataPath:b,postgresConfigFile:pgFile});
  const input={threadId:randomUUID(),coreSubmissionId:randomUUID(),coreRunId:randomUUID(),prompt:'fixture',config:{agentType:'pi-durable',workspaceId:'fixture',command:process.execPath,args:[],workDir:a,model:'mock',env:{OPENAI_API_KEY:'fixture',OPENAI_BASE_URL:`http://127.0.0.1:${port}/v1`}}};
  try{await assert.rejects(host.configure(randomUUID(),{...input.config,workDir:dirname(pgFile!)}),/outside the agent workspace/i);const first=await host.submit(input);assert.equal(first.answer,'PG ok');await assert.rejects(other.start(),/owner|lock/i);await host.close();const unconfigured=new PiDurableHost({userDataPath:a});await assert.rejects(unconfigured.start(),/refusing SQLite fallback/i);await unconfigured.close();const again=await other.submit(input);assert.equal(again.durableSubmissionId,first.durableSubmissionId);assert.equal(again.conversationId,first.conversationId);assert.equal(calls,1);assert.equal(existsSync(host.databasePath),false);assert.equal(existsSync(other.databasePath),false);}finally{await host.close();await other.close();await new Promise<void>(r=>server.close(()=>r()));rmSync(a,{recursive:true,force:true});rmSync(b,{recursive:true,force:true});}
});
