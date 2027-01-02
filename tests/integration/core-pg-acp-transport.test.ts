import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgAcpMessageAdmissionPort } from '../../apps/daemon/src/storage/postgres/acp-message-admission-port.js';
import { PgCompatibilityTransportDispatcher } from '../../apps/daemon/src/storage/postgres/compat-transport-dispatcher.js';
import { submissionBoundary } from '../../apps/daemon/src/acp/thread-submission-dispatcher.js';
const file=process.env.AGENTDOCK_TEST_ACP_TRANSPORT_PG_CONFIG_FILE;
const childSource=`
import { createInterface } from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';
if(process.env.FIXTURE_SHUTDOWN){
 writeFileSync(process.env.FIXTURE_PID,String(process.pid));
 process.on('SIGTERM',()=>{
  appendFileSync(process.env.FIXTURE_EVENTS,'term\\n');
  if(process.env.FIXTURE_SHUTDOWN==='slow')setTimeout(()=>{
   appendFileSync(process.env.FIXTURE_EVENTS,'exiting\\n');process.exit(0);
  },700);
 });
}
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
for await(const line of createInterface({input:process.stdin})){
 const input=JSON.parse(line);
 if(input.method==='initialize')send({jsonrpc:'2.0',id:input.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
 else if(input.method==='session/new'){
  appendFileSync(process.env.FIXTURE_EVENTS,'new\\n');send({jsonrpc:'2.0',id:input.id,result:{sessionId:'fixture-'+process.env.FIXTURE_ID}});
 }else if(input.method==='session/load'){
  appendFileSync(process.env.FIXTURE_EVENTS,'load\\n');
  if(input.params.sessionId!=='fixture-'+process.env.FIXTURE_ID)throw Error('wrong session identity');
  send({jsonrpc:'2.0',method:'session/update',params:{sessionId:input.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'history replay must not be appended'}}}});
  send({jsonrpc:'2.0',id:input.id,result:{}});
 }else if(input.method==='session/prompt'){
  appendFileSync(process.env.FIXTURE_EVENTS,'prompt\\n');
  if(input.params.prompt[0].text==='lose response')process.exit(12);
  if(input.params.prompt[0].text==='ask permission'){
   send({jsonrpc:'2.0',id:'fixture-permission',method:'session/request_permission',params:{sessionId:input.params.sessionId}});
   continue;
  }
  if(input.params.prompt[0].text==='slow')await new Promise(resolve=>setTimeout(resolve,900));
  if(input.params.prompt[0].text==='post-final permission'){
   const items=[
    {jsonrpc:'2.0',method:'session/update',params:{sessionId:input.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'untrusted final'}}}},
    {jsonrpc:'2.0',id:input.id,result:{stopReason:'end_turn'}},
    {jsonrpc:'2.0',id:'late-permission',method:'session/request_permission',params:{sessionId:input.params.sessionId}}
   ];
   process.stdout.write(items.map(value=>JSON.stringify(value)).join('\\n')+'\\n');continue;
  }
  send({jsonrpc:'2.0',method:'session/update',params:{sessionId:input.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'reply: '+input.params.prompt[0].text}}}});
  send({jsonrpc:'2.0',id:input.id,result:{stopReason:'end_turn'}});
 }
}
`;
async function fixture(store:PgExecutionStore,shutdown?:'slow'|'ignore') {
 const directory=mkdtempSync(join(tmpdir(),'agentdock-pg-acp-dispatch-'));const child=join(directory,'fixture.mjs'),events=join(directory,'events'),pidFile=join(directory,'pid');
 writeFileSync(child,childSource);writeFileSync(events,'');
 const workspaceId='transport-'+randomUUID(),threadId='legacy-'+randomUUID(),now=new Date().toISOString();
 const config={workspaceId,agentType:'hermes',command:process.execPath,args:[child],workDir:directory,model:'fixture-model',env:{FIXTURE_EVENTS:events,FIXTURE_ID:threadId,...(shutdown?{FIXTURE_SHUTDOWN:shutdown,FIXTURE_PID:pidFile}:{})}};
 await store.transaction(async c=>{await c.query('INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',[threadId,workspaceId,randomUUID(),'fixture-bridge','Legacy task','hermes',now]);});
 return {threadId,config,events:()=>readFileSync(events,'utf8'),pid:()=>Number(readFileSync(pidFile,'utf8')),cleanup:()=>rmSync(directory,{recursive:true,force:true}),input:(requestId:string,prompt=requestId)=>({submission:{threadId,requestId,operationKind:'message' as const,runtimeType:'hermes',payload:{input:prompt,isCommand:false,boundaryFingerprint:submissionBoundary(config),requiresRuntimeEnv:false}},content:prompt,task:{workspaceId,deviceId:'local',runtimeId:'hermes',title:'fixture task',prompt}})};
}
test('actual ACP child new/load across dispatcher restart with one prompt and final per admitted request',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const first=(await port.admitMessage(f.input('one'))).submission;
  const second=(await port.admitMessage(f.input('two'))).submission;
  const a=new PgCompatibilityTransportDispatcher(port),b=new PgCompatibilityTransportDispatcher(port);
  assert.equal(await b.dispatch(second.id,f.config),undefined);
  await assert.rejects(a.dispatch(first.id,{...f.config,model:'changed'}),/boundary/);
  assert.equal(f.events(),'');
  await assert.rejects(a.dispatch(first.id,{...f.config,workspaceId:'other-workspace'}),/boundary/);
  assert.equal(f.events(),'');
  const results=await Promise.all([a.dispatch(first.id,f.config),b.dispatch(first.id,f.config)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(results.find(Boolean)?.content,'reply: one');
  assert.equal(await b.dispatch(first.id,f.config),undefined);
  assert.equal((await b.dispatch(second.id,f.config))?.content,'reply: two');
  assert.equal(f.events(),'new\nprompt\nload\nprompt\n');
  const snap=await store.snapshot(f.threadId);
  assert.equal(snap.finals.length,2);
  assert.deepEqual(snap.messages.filter(m=>m.role==='assistant').map(m=>m.content),['reply: one','reply: two']);
  const row=await store.transaction(async c=>(await c.query('SELECT acp_session_id,acp_supports_load FROM threads WHERE id=$1',[f.threadId])).rows[0]);
  assert.equal(row.acp_session_id,'fixture-'+f.threadId);assert.equal(row.acp_supports_load,1);
 }finally{await port.close();await store.close();f.cleanup();}
});
test('actual ACP child lost response leaves fenced uncertain receipt without automatically resending',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const request=(await port.admitMessage(f.input('lost','lose response'))).submission;
  const later=(await port.admitMessage(f.input('later'))).submission;
  const dispatcher=new PgCompatibilityTransportDispatcher(port,{leaseMs:1000});
  await assert.rejects(dispatcher.dispatch(request.id,f.config),/unconfirmed/);
  assert.equal(await dispatcher.dispatch(request.id,f.config),undefined);
  assert.equal(await dispatcher.dispatch(later.id,f.config),undefined);
  assert.equal(f.events(),'new\nprompt\n');
  await delay(1100);
  assert.equal(await port.reconcileExpiredUnknown(request.id,'1','fixture loss recorded'),true);
  assert.equal((await port.getReceipt(request.id)).status,'unknown');
  assert.equal(await dispatcher.dispatch(later.id,f.config),undefined);
  assert.equal((await store.snapshot(f.threadId)).finals.length,0);
  assert.equal(f.events(),'new\nprompt\n');
 }finally{await port.close();await store.close();f.cleanup();}
});

test('lease heartbeat preserves a real slow prompt and unhandled permission requests fail closed',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const slow=(await port.admitMessage(f.input('slow'))).submission;
  const dispatcher=new PgCompatibilityTransportDispatcher(port,{leaseMs:500});
  assert.equal((await dispatcher.dispatch(slow.id,f.config))?.content,'reply: slow');
  const permission=(await port.admitMessage(f.input('permission','ask permission'))).submission;
  const later=(await port.admitMessage(f.input('after permission'))).submission;
  await assert.rejects(dispatcher.dispatch(permission.id,f.config),/unconfirmed/);
  assert.equal(await dispatcher.dispatch(permission.id,f.config),undefined);
  await delay(600);
  assert.equal(await port.reconcileExpiredUnknown(permission.id,'1','unsupported permission outcome'),true);
  assert.equal(await dispatcher.dispatch(later.id,f.config),undefined);
  assert.equal(f.events(),'new\nprompt\nload\nprompt\n');
  const snap=await store.snapshot(f.threadId);assert.equal(snap.finals.length,1);
 }finally{await port.close();await store.close();f.cleanup();}
});

test('rejects mismatched actual text, malformed parts, unsupported routing and permission mode before any claim',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const dispatcher=new PgCompatibilityTransportDispatcher(port);
  const cases=[
   {input:{displayText:'visible',contentParts:[{type:'text',text:'/actual-not-visible'}]}},
   {input:{displayText:'visible',contentParts:[{type:'text',text:'visible'},{type:'invalid',secret:'hidden'}]}},
   {input:'visible',permissionMode:'bypassPermissions'},
   {input:'visible',resumeOptions:{channelRoute:{channelId:'unexpected'}}},
  ];
  for(const [i,patch] of cases.entries()){
   const input=f.input('mismatch-'+i,'visible');
   const admitted=(await port.admitMessage({...input,submission:{...input.submission,payload:{...input.submission.payload,...patch}}})).submission;
   await assert.rejects(dispatcher.dispatch(admitted.id,f.config),/boundary|adapter/);
   assert.equal((await port.getReceipt(admitted.id)).status,'pending');
  }
  assert.equal(f.events(),'');
 }finally{await port.close();await store.close();f.cleanup();}
});
test('changed launch arguments cannot load a prior session even with the same provider key',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const dispatcher=new PgCompatibilityTransportDispatcher(port);
  const original=(await port.admitMessage(f.input('original'))).submission;
  await dispatcher.dispatch(original.id,f.config);
  const changed={...f.config,args:[...f.config.args,'changed-launch-argument']};
  const next=f.input('new launch');
  const admitted=(await port.admitMessage({...next,submission:{...next.submission,payload:{...next.submission.payload,boundaryFingerprint:submissionBoundary(changed)}}})).submission;
  await assert.rejects(dispatcher.dispatch(admitted.id,changed),/boundary/);
  assert.equal((await port.getReceipt(admitted.id)).status,'pending');
  assert.equal(f.events(),'new\nprompt\n');
 }finally{await port.close();await store.close();f.cleanup();}
});
test('unsupported request following terminal reply in the same transport chunk cannot commit a final',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store);
 try{
  const pending=(await port.admitMessage(f.input('same chunk','post-final permission'))).submission;
  const dispatcher=new PgCompatibilityTransportDispatcher(port,{leaseMs:1000});
  await assert.rejects(dispatcher.dispatch(pending.id,f.config),/unconfirmed/);
  assert.equal((await store.snapshot(f.threadId)).finals.length,0);
  assert.equal((await port.getReceipt(pending.id)).status,'running');
  assert.equal(f.events(),'new\nprompt\n');
 }finally{await port.close();await store.close();f.cleanup();}
});

test('delayed graceful ACP child exit is confirmed before final and release of the claim',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store,'slow');let exitConfirmed=false;
 try{
  const first=(await port.admitMessage(f.input('slow exit'))).submission;
  const next=(await port.admitMessage(f.input('next'))).submission;
  const dispatcher=new PgCompatibilityTransportDispatcher(port,{leaseMs:500});
  const start=Date.now();
  const result=await dispatcher.dispatch(first.id,f.config);
  assert.equal(result?.content,'reply: slow exit');
  assert.ok(Date.now()-start>=700,'final must wait for the owned process to exit');
  assert.equal(f.events(),'new\nprompt\nterm\nexiting\n');
  assert.throws(()=>process.kill(f.pid(),0),{code:'ESRCH'});exitConfirmed=true;
  assert.equal((await port.getReceipt(first.id)).status,'completed');
  const claim=await port.claimPending(next.id);assert.ok(claim,'only then can the next claim start');
 }finally{if(!exitConfirmed){try{process.kill(f.pid(),'SIGKILL');}catch{}} await port.close();await store.close();f.cleanup();}
});
test('owned ACP child ignoring graceful termination is stopped before final receipt',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const f=await fixture(store,'ignore');let exitConfirmed=false;
 try{
  const first=(await port.admitMessage(f.input('ignored term'))).submission;
  const dispatcher=new PgCompatibilityTransportDispatcher(port,{leaseMs:500});
  assert.equal((await dispatcher.dispatch(first.id,f.config))?.content,'reply: ignored term');
  assert.throws(()=>process.kill(f.pid(),0),{code:'ESRCH'});exitConfirmed=true;
  assert.equal(f.events(),'new\nprompt\nterm\n');
  assert.equal((await port.getReceipt(first.id)).status,'completed');
 }finally{
  // On a RED implementation, clean up only this test's own recorded child process.
  if(!exitConfirmed){try{process.kill(f.pid(),'SIGKILL');}catch{}}
  await port.close();await store.close();f.cleanup();
 }
});
