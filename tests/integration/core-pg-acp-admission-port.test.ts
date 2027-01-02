import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AutomationCreateInput } from '@cc/superai-contracts';
import { PgScheduleStore } from '../../apps/daemon/src/storage/postgres/schedule-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgEventMonitorStore } from '../../apps/daemon/src/storage/postgres/event-monitor-store.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgAcpMessageAdmissionPort } from '../../apps/daemon/src/storage/postgres/acp-message-admission-port.js';
const file=process.env.AGENTDOCK_TEST_ACP_ADMISSION_PG_CONFIG_FILE;
async function fixture(store:PgExecutionStore) {
 const workspaceId='acp-fixture-'+randomUUID(),threadId='acp-thread-'+randomUUID(),now=new Date().toISOString();
 await store.transaction(async c=>{await c.query('INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',[threadId,workspaceId,randomUUID(),'fixture-bridge','Legacy task','hermes',now]);});
 const input={submission:{threadId,requestId:'request-1',operationKind:'message' as const,runtimeType:'hermes',payload:{input:'fixture'},identity:{input:'fixture',runtimeEnv:{TOKEN:'synthetic-transient-only'}}},content:'fixture',task:{workspaceId,deviceId:'local',runtimeId:'hermes',title:'fixture task',prompt:'fixture',metadata:{execution:{mode:'local'}}}};
 return {workspaceId,threadId,input};
}
test('real PG compatibility admission commits message/run/task/audit once and excludes native dispatch', {skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);
 try{
  const {input,threadId,workspaceId}=await fixture(store);
  const a=await Promise.all(Array.from({length:8},()=>port.admitMessage(input)));
  assert.equal(new Set(a.map(x=>x.submission.id)).size,1);assert.equal(a.filter(x=>!x.deduplicated).length,1);
  const first=a[0].submission; const facts=await store.snapshot(threadId);assert.equal(facts.messages.length,1);assert.equal(facts.runs.length,1);assert.equal(facts.tasks.length,1);assert.equal(facts.submissions.length,0);
  assert.equal(await store.nextPending(workspaceId,'a'.repeat(64)),undefined);
  await assert.rejects(store.admit({threadId,requestId:'native',prompt:'wrong native dispatcher',boundaryFingerprint:'a'.repeat(64)}),/native Pi/);
  await assert.rejects(port.admitMessage({...input,submission:{...input.submission,identity:{input:'changed'}}}),/requestId/);
  await assert.rejects(port.admitMessage({...input,submission:{...input.submission,requestId:'channel:forged'}}),/committed receipt/);
  await assert.rejects(port.admitMessage({...input,submission:{...input.submission,requestId:'cross'},task:{...input.task,workspaceId:'other'}}),/workspace/);
  const receipt=await store.transaction(async c=>(await c.query('SELECT count(*)::int AS n FROM compat_task_audit WHERE task_id=$1',[first.taskId])).rows[0].n,'snapshot');assert.equal(receipt,1);
    const persisted=await store.transaction(async c=>(await c.query('SELECT payload_json FROM compat_submissions WHERE id=$1',[first.id])).rows[0].payload_json,'snapshot');
    assert.equal(persisted.includes('synthetic-transient-only'),false);
  const command=await port.admitMessage({...input,submission:{...input.submission,requestId:'cmd',operationKind:'action',payload:{input:'/status',isCommand:true},identity:{input:'/status'}},task:undefined,content:'/status'});assert.ok(command.submission.messageId);assert.equal(command.submission.taskId,undefined);
  const final=await store.snapshot(threadId);assert.equal(final.messages.length,2);assert.equal(final.runs.length,1);assert.equal(final.tasks.length,1);
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[threadId]);});
  await assert.rejects(store.admit({threadId,requestId:'native-after-compat',prompt:'must remain fenced',boundaryFingerprint:'a'.repeat(64)}),/compatibility receipt/);
 }finally{await port.close();await store.close();}
});
test('actual PG failure of compatibility audit rolls back all admission writes and permits exact retry', {skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);const name='fixture_'+randomUUID().replaceAll('-','');
 try{const {input,threadId}=await fixture(store);
  await store.transaction(async c=>{await c.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture task audit failure'; END $$`);await c.query(`CREATE TRIGGER ${name} BEFORE INSERT ON compat_task_audit FOR EACH ROW EXECUTE FUNCTION ${name}()`);});
  await assert.rejects(port.admitMessage(input),/fixture task audit failure/);const snapshot=await store.snapshot(threadId);assert.equal(snapshot.messages.length,0);assert.equal(snapshot.tasks.length,0);assert.equal(snapshot.runs.length,0);
  const n=await store.transaction(async c=>(await c.query('SELECT count(*)::int AS n FROM compat_submissions WHERE thread_id=$1',[threadId])).rows[0].n,'snapshot');assert.equal(n,0);
  await store.transaction(async c=>{await c.query(`DROP TRIGGER ${name} ON compat_task_audit`);await c.query(`DROP FUNCTION ${name}()`);});
  assert.equal((await port.admitMessage(input)).deduplicated,false);
 }finally{await store.transaction(async c=>{await c.query(`DROP TRIGGER IF EXISTS ${name} ON compat_task_audit`);await c.query(`DROP FUNCTION IF EXISTS ${name}()`);}).catch(()=>{});await port.close();await store.close();}
});

test('native pending admission is not dispatchable after thread is fenced to a legacy runtime', {skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);
 try{const workspaceId='native-fence-'+randomUUID();const thread=await store.createThread(workspaceId,'native fixture');const boundary='a'.repeat(64);const result=await store.admit({threadId:thread.id,requestId:'native-original',prompt:'fixture',boundaryFingerprint:boundary});await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[thread.id]);});assert.equal(await store.nextPending(workspaceId,boundary),undefined);assert.equal(await store.claim(result.submission.id),undefined);assert.equal((await store.snapshot(thread.id)).submissions[0].status,'pending');await assert.rejects(port.admitMessage({submission:{threadId:thread.id,requestId:'compat-after-native',operationKind:'message',runtimeType:'hermes',payload:{input:'fixture'}},content:'fixture'}),/native receipt/);}finally{await port.close();await store.close();}
});

function scheduledDefinition(workspaceId:string,offset:number):AutomationCreateInput {
  return {workspaceId,title:'scheduler fixture',enabled:true,activation:{kind:'once',runAt:new Date(Date.now()-offset).toISOString()},condition:{kind:'always'},action:{kind:'agent-prompt',promptTemplate:'fixture prompt',executionMode:'same-thread'},delivery:{platform:'local',route:{type:'local',channelId:'fixture'}},policies:{concurrency:'skip-if-running',cooldownMs:0}};
}
test('runtime changed and compatibility-fenced due schedules quarantine without starving later work',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!),port=await PgAcpMessageAdmissionPort.open(file!);
 try{const workspaceId='compat-schedule-'+randomUUID(),boundary='a'.repeat(64),schedules=new PgScheduleStore(store);
  const mk=async(threadId:string,offset:number)=>{const id=randomUUID();await schedules.create({id,threadId,ownerKind:'scheduler',boundary,definition:scheduledDefinition(workspaceId,offset)});return id;};
  const old=await store.createThread(workspaceId,'old'),pending=await store.createThread(workspaceId,'compatibility'),collision=await store.createThread(workspaceId,'collision'),healthy=await store.createThread(workspaceId,'healthy');
  const bad1=await mk(old.id,30000),bad2=await mk(pending.id,20000),bad3=await mk(collision.id,15000),good=await mk(healthy.id,10000);
  await store.transaction(async c=>{const at=(await c.query('SELECT next_at FROM pg_schedule_definitions WHERE id=$1',[bad3])).rows[0].next_at;await seedHistoricalCompat(c,collision.id,'schedule:'+bad3+':'+at.toISOString());});
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id IN ($1,$2)",[old.id,pending.id]);});
  await assert.rejects(mk(old.id,5000),/native runtime/i);
  await port.admitMessage({submission:{threadId:pending.id,requestId:'compat-schedule-fixture',operationKind:'message',runtimeType:'hermes',payload:{input:'fixture'}},content:'fixture'});
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[pending.id]);});
  await assert.rejects(mk(pending.id,5000),/compatibility receipt/);
  assert.equal(await schedules.activateDue(workspaceId,boundary),undefined);assert.equal(await schedules.activateDue(workspaceId,boundary),undefined);assert.equal(await schedules.activateDue(workspaceId,boundary),undefined);
  const defs=await schedules.list(workspaceId);assert.match(defs.find(d=>d.id===bad1)!.blockedReason!,/native runtime/i);assert.match(defs.find(d=>d.id===bad2)!.blockedReason!,/compatibility receipt/i);assert.match(defs.find(d=>d.id===bad3)!.blockedReason!,/request identity/i);
  const fired=await schedules.activateDue(workspaceId,boundary);assert.equal(fired?.definition_id,good);assert.ok(fired?.submission_id);
 }finally{await port.close();await store.close();}
});
test('runtime ownership and compatibility-fenced monitor events defer without starving healthy signals',{skip:!file},async()=>{
 const root=mkdtempSync(join(tmpdir(),'compat-monitor-'));const workDir=join(root,'workspace'),keyFile=join(root,'key');mkdirSync(workDir);writeFileSync(keyFile,randomBytes(32),{mode:0o600});
 const store=await PgExecutionStore.open(file!),port=await PgAcpMessageAdmissionPort.open(file!);let identity:PgIdentityStore|undefined;
 try{identity=await PgIdentityStore.open(store,keyFile);const workspaceId='compat-monitor-'+randomUUID(),providerId='fixture-'+randomUUID();await identity.putProvider({id:providerId,name:'fixture',baseUrl:'http://127.0.0.1:9/v1',model:'mock',apiKey:'fixture'},0);await identity.createWorkspace({workspaceId,displayName:workspaceId,workDir,providerId,providerRevision:1,allowRead:true});
 const boundary=(await store.transaction(async c=>(await c.query('SELECT boundary FROM runtime_config WHERE workspace_id=$1',[workspaceId])).rows[0].boundary,'snapshot')) as string;
 const monitors=new PgEventMonitorStore(store,workspaceId);const old=await store.createThread(workspaceId,'old'),pending=await store.createThread(workspaceId,'compatibility'),collision=await store.createThread(workspaceId,'collision'),healthy=await store.createThread(workspaceId,'healthy');
 const mk=(threadId:string,sourceId:string)=>monitors.create({id:'monitor-'+randomUUID(),threadId,sourceId,expectedKind:'fixture',title:'fixture',prompt:'fixture',enabled:true,maxAgeMs:12000});
 const o=await mk(old.id,'old'),p=await mk(pending.id,'pending'),x=await mk(collision.id,'collision'),h=await mk(healthy.id,'healthy');const event=(eventId:string)=>({eventId,kind:'fixture',occurredAt:new Date().toISOString()});
 await monitors.ingest('old',event('old-event'));await monitors.ingest('pending',event('pending-event'));await monitors.ingest('collision',event('collision-event'));await monitors.ingest('healthy',event('healthy-event'));
 await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id IN ($1,$2)",[old.id,pending.id]);});
 await port.admitMessage({submission:{threadId:pending.id,requestId:'compat-monitor-fixture',operationKind:'message',runtimeType:'hermes',payload:{input:'fixture'}},content:'fixture'});
 await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[pending.id]);});await assert.rejects(mk(pending.id,'blocked'),/compatibility receipt/);
 await store.transaction(async c=>{const key=(await c.query('SELECT request_key FROM automation_monitor_runs WHERE monitor_id=$1',[x.id])).rows[0].request_key;await seedHistoricalCompat(c,collision.id,key);});
 const results=[];for(let i=0;i<4;i++)results.push(await monitors.activateDue(boundary));
 assert.match(results.find(r=>r?.monitorId===o.id)!.deferredReason!,/native-runtime/);assert.match(results.find(r=>r?.monitorId===p.id)!.deferredReason!,/compatibility-receipt/);assert.match(results.find(r=>r?.monitorId===x.id)!.deferredReason!,/request-identity/);assert.equal(results.find(r=>r?.monitorId===h.id)?.decision,'triggered');
 }finally{identity?.close();await port.close();await store.close();rmSync(root,{recursive:true,force:true});}
});

test('terminal request keys remain reserved across compatibility/native runtime ownership changes',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!),port=await PgAcpMessageAdmissionPort.open(file!);
 try{
  const {input,threadId}=await fixture(store),boundary='a'.repeat(64);
  const compat=(await port.admitMessage(input)).submission,cc=await port.claimPending(compat.id);assert.ok(cc);
  await port.finishSuccessful(cc,'old final');
  assert.equal((await port.admitMessage(input)).deduplicated,true);
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[threadId]);});
  await assert.rejects(store.admit({threadId,requestId:input.submission.requestId,prompt:'fixture',boundaryFingerprint:boundary}),/other runtime receipt|request identity/i);
  const native=(await store.admit({threadId,requestId:'native-new',prompt:'native',boundaryFingerprint:boundary})).submission,nc=await store.claim(native.id);assert.ok(nc);
  await store.complete(nc,'new final');
  assert.equal((await store.admit({threadId,requestId:'native-new',prompt:'native',boundaryFingerprint:boundary})).deduplicated,true);
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[threadId]);});
  await assert.rejects(port.admitMessage({...input,submission:{...input.submission,requestId:'native-new'}}),/other runtime receipt|request identity/i);
  assert.equal((await port.admitMessage({...input,submission:{...input.submission,requestId:'compat-new'}})).deduplicated,false);
 }finally{await port.close();await store.close();}
});
async function seedHistoricalCompat(c:import('pg').PoolClient,threadId:string,requestKey:string){
 const id=randomUUID(),ts=new Date().toISOString();
 await c.query("INSERT INTO messages(id,thread_id,role,content,timestamp,kind,seq) VALUES($1,$2,'user','fixture',$3,'final',0)",[id,threadId,ts]);
 await c.query("INSERT INTO compat_submissions(id,thread_id,request_id,operation_kind,runtime_type,run_id,message_id,digest,payload_json,status,created_at,updated_at) VALUES($1,$2,$3,'message','hermes',$4,$5,'fixture','{}','completed',$6,$6)",[randomUUID(),threadId,requestKey,randomUUID(),id,ts]);
}

test('pre-upgrade duplicate pending identities never claim and do not starve another thread',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!),port=await PgAcpMessageAdmissionPort.open(file!);
 try{
  const {input,threadId,workspaceId}=await fixture(store),boundary='a'.repeat(64);
  const old=(await port.admitMessage(input)).submission,cc=await port.claimPending(old.id);assert.ok(cc);await port.finishSuccessful(cc,'original');
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[threadId]);});
  const duplicate=(await store.admit({threadId,requestId:'before-upgrade-native',prompt:'fixture',boundaryFingerprint:boundary})).submission;
  // Simulate a duplicate request written by a previous ledger implementation.
  await store.transaction(async c=>{await c.query('UPDATE thread_submissions SET request_id=$2 WHERE id=$1',[duplicate.id,input.submission.requestId]);});
  const healthy=await store.createThread(workspaceId,'healthy');
  const good=(await store.admit({threadId:healthy.id,requestId:'healthy-request',prompt:'ok',boundaryFingerprint:boundary})).submission;
  assert.equal(await store.claim(duplicate.id),undefined);assert.equal((await store.nextPending(workspaceId,boundary))?.id,good.id);
  const nclaim=await store.claim(good.id);assert.ok(nclaim);await store.complete(nclaim,'healthy final');
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[healthy.id]);});
  const other=(await port.admitMessage({submission:{threadId:healthy.id,requestId:'before-upgrade-compat',operationKind:'message',runtimeType:'hermes',payload:{input:'ok'}},content:'ok',task:{workspaceId,deviceId:'local',runtimeId:'hermes',title:'old duplicate',prompt:'ok'}})).submission;
  await store.transaction(async c=>{await c.query('UPDATE compat_submissions SET request_id=$2 WHERE id=$1',[other.id,'healthy-request']);});
  assert.equal(await port.claimPending(other.id),undefined);
  const second=await fixture(store);
  const old2=(await port.admitMessage(second.input)).submission,cc2=await port.claimPending(old2.id);assert.ok(cc2);await port.finishSuccessful(cc2,'original');
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[second.threadId]);});
  const attempt=(await store.admit({threadId:second.threadId,requestId:'old-active-duplicate',prompt:'fixture',boundaryFingerprint:boundary})).submission;
  const active=await store.claim(attempt.id);assert.ok(active);
  await store.transaction(async c=>{await c.query("UPDATE thread_submissions SET request_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[attempt.id,second.input.submission.requestId]);});
  await assert.rejects(store.requeueExpiredDurable(attempt.id,boundary,second.threadId),/request identity/i);
  assert.equal((await store.snapshot(second.threadId)).submissions[0].status,'running');

 }finally{await port.close();await store.close();}
});
