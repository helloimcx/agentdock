import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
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

const pgFile=process.env.AGENTDOCK_TEST_PG_CONFIG_FILE;
test('real PostgreSQL preserves independent thread identity and rejects a second schema owner', {skip:!pgFile}, async()=>{
  const a=mkdtempSync(join(tmpdir(),'ad-pg-a-'));const b=mkdtempSync(join(tmpdir(),'ad-pg-b-'));let calls=0;
  const server=createServer((req,res)=>{calls++;req.resume();res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'mock',choices:[{index:0,delta:{content:'PG ok'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'mock',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;
  const host=new PiDurableHost({userDataPath:a,postgresConfigFile:pgFile});
  const other=new PiDurableHost({userDataPath:b,postgresConfigFile:pgFile});
  const input={threadId:randomUUID(),coreSubmissionId:randomUUID(),coreRunId:randomUUID(),prompt:'fixture',config:{agentType:'pi-durable',workspaceId:'fixture',command:process.execPath,args:[],workDir:a,model:'mock',env:{OPENAI_API_KEY:'fixture',OPENAI_BASE_URL:`http://127.0.0.1:${port}/v1`}}};
  try{await assert.rejects(host.configure(randomUUID(),{...input.config,workDir:dirname(pgFile!)}),/outside the agent workspace/i);const first=await host.submit(input);assert.equal(first.answer,'PG ok');await assert.rejects(other.start(),/owner|lock/i);await host.close();const unconfigured=new PiDurableHost({userDataPath:a});await assert.rejects(unconfigured.start(),/refusing SQLite fallback/i);await unconfigured.close();const again=await other.submit(input);assert.equal(again.durableSubmissionId,first.durableSubmissionId);assert.equal(again.conversationId,first.conversationId);assert.equal(calls,1);assert.equal(existsSync(host.databasePath),false);assert.equal(existsSync(other.databasePath),false);}finally{await host.close();await other.close();await new Promise<void>(r=>server.close(()=>r()));rmSync(a,{recursive:true,force:true});rmSync(b,{recursive:true,force:true});}
});
