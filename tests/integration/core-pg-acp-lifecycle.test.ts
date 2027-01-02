import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { COMPAT_ADMISSION_V1_DDL, PgAcpMessageAdmissionPort } from '../../apps/daemon/src/storage/postgres/acp-message-admission-port.js';
const file=process.env.AGENTDOCK_TEST_ACP_LIFECYCLE_PG_CONFIG_FILE;
async function fixture(store:PgExecutionStore) {
 const workspaceId='acp-lifecycle-'+randomUUID(),threadId='legacy-'+randomUUID(),now=new Date().toISOString();
 await store.transaction(async c=>{await c.query('INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',[threadId,workspaceId,randomUUID(),'fixture-bridge','Legacy task','hermes',now]);});
 return {threadId,workspaceId,input:(requestId:string)=>({submission:{threadId,requestId,operationKind:'message' as const,runtimeType:'hermes',payload:{input:requestId}},content:requestId,task:{workspaceId,deviceId:'local',runtimeId:'hermes',title:'fixture task',prompt:requestId}})};
}
test('real PG compatibility v1 upgrades atomically and preserves the exact pending historical receipt',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);let port:PgAcpMessageAdmissionPort|undefined;
 try{const {threadId,workspaceId,input}=await fixture(store),ts=new Date().toISOString(),id='receipt-'+randomUUID(),runId='run-'+randomUUID(),taskId='task-'+randomUUID(),messageId='msg-'+randomUUID();
  await store.transaction(async c=>{assert.equal((await c.query("SELECT to_regclass('compat_admission_meta') AS table_name")).rows[0].table_name,null);await c.query(COMPAT_ADMISSION_V1_DDL);await c.query("INSERT INTO messages(id,thread_id,role,content,timestamp,kind,seq) VALUES($1,$2,'user','original',$3,'final',0)",[messageId,threadId,ts]);await c.query("INSERT INTO runs(id,thread_id,status,started_at,updated_at) VALUES($1,$2,'queued',$3,$3)",[runId,threadId,ts]);await c.query("INSERT INTO agent_tasks(id,workspace_id,device_id,runtime_id,thread_id,run_id,title,status,created_at,updated_at,queued_at) VALUES($1,$2,'local','hermes',$3,$4,'old task','queued',$5,$5,$5)",[taskId,workspaceId,threadId,runId,ts]);await c.query("INSERT INTO compat_submissions(id,thread_id,request_id,operation_kind,runtime_type,run_id,message_id,task_id,digest,payload_json,status,created_at,updated_at) VALUES($1,$2,'historical-request','message','hermes',$3,$4,$5,'fixture-digest',$6,'pending',$7,$7)",[id,threadId,runId,messageId,taskId,JSON.stringify({input:'original'}),ts]);});
  port=await PgAcpMessageAdmissionPort.open(file!);const row=await port.getReceipt(id);assert.equal(row.id,id);assert.equal(row.runId,runId);assert.equal(row.messageId,messageId);assert.equal(row.taskId,taskId);assert.equal(row.status,'pending');assert.deepEqual(row.payload,{input:'original'});
  const actionId='action-'+randomUUID(),actionRun='action-run-'+randomUUID();
  await store.transaction(async c=>{
   assert.equal((await c.query('SELECT version FROM compat_admission_meta WHERE id=1')).rows[0].version,3);
   await c.query("INSERT INTO compat_submissions(id,thread_id,request_id,operation_kind,runtime_type,run_id,message_id,digest,payload_json,status,created_at,updated_at) VALUES($1,$2,'old-action','action','hermes',$3,NULL,'fixture-action-digest',$4,'completed',$5,$5)",[actionId,threadId,actionRun,JSON.stringify({targetRunId:runId}),ts]);
  });
  const action=await port.getReceipt(actionId);assert.equal(action.messageId,undefined);assert.equal(action.runId,actionRun);assert.equal(action.status,'completed');assert.equal(await port.claimPending(actionId),undefined);
  await assert.rejects(store.transaction(async c=>{await c.query("UPDATE compat_submissions SET operation_kind='message' WHERE id=$1",[actionId]);}),/constraint/);
  await assert.rejects(store.transaction(async c=>{await c.query("UPDATE compat_submissions SET status='pending' WHERE id=$1",[actionId]);}),/constraint/);
  const claim=await port.claimPending(id);assert.ok(claim);assert.equal(claim.epoch,'1');await port.finishSuccessful(claim,'fixture migrated final');assert.equal((await port.getReceipt(id)).status,'completed');
  await store.transaction(async c=>{
   await c.query("UPDATE compat_submissions SET status='unknown' WHERE id=$1",[actionId]);
  });
  assert.equal(await port.claimPending(actionId),undefined);
  const next=(await port.admitMessage(input('later-message'))).submission;
  assert.equal(await port.claimPending(next.id),undefined);

 }finally{await port?.close();await store.close();}
});

test('real PG compatibility lifecycle serializes owner, persists exact final once, and unknown outcome blocks later work',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const a=await PgAcpMessageAdmissionPort.open(file!),b=await PgAcpMessageAdmissionPort.open(file!);
 try{const {threadId,input}=await fixture(store);const s1=(await a.admitMessage(input('one'))).submission;const s2=(await a.admitMessage(input('two'))).submission;
  assert.equal(await b.claimPending(s2.id),undefined);const claims=await Promise.all([a.claimPending(s1.id),b.claimPending(s1.id)]);assert.equal(claims.filter(Boolean).length,1);const claim=claims.find(Boolean)!;assert.equal(await a.claimPending(s2.id),undefined);
  await a.renewClaim(claim,30000);await assert.rejects(a.renewClaim({...claim,token:'stale-owner'}),/fenced/);const result=await a.finishSuccessful(claim,'fixture final');assert.equal(result.content,'fixture final');assert.deepEqual(await b.finishSuccessful(claim,'fixture final'),result);await assert.rejects(b.finishSuccessful(claim,'different final'),/different/);
  let snap=await store.snapshot(threadId);assert.equal(snap.finals.length,1);assert.equal(snap.messages.filter(x=>x.role==='assistant').length,1);assert.equal(snap.runs.find(x=>x.id===s1.runId)?.status,'completed');
  const second=await b.claimPending(s2.id,20);assert.ok(second);await delay(45);await assert.rejects(b.renewClaim(second),/lease|fenced/);await assert.rejects(b.finishSuccessful(second,'late final'),/lease|fenced/);
  assert.equal(await a.reconcileExpiredUnknown(s2.id,second.epoch,'fixture unknown external outcome'),true);assert.equal(await a.reconcileExpiredUnknown(s2.id,second.epoch,'repeat'),false);
  const s3=(await a.admitMessage(input('three'))).submission;assert.equal(await b.claimPending(s3.id),undefined);assert.equal(await a.claimPending(s2.id),undefined);
  const left=await a.getReceipt(s2.id);assert.equal(left?.status,'unknown');snap=await store.snapshot(threadId);assert.equal(snap.finals.length,1);assert.equal(snap.messages.filter(x=>x.role==='assistant').length,1);
 }finally{await a.close();await b.close();await store.close();}
});
test('failure at final task-audit write rolls back the message, receipt and final; exact retry succeeds',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const a=await PgAcpMessageAdmissionPort.open(file!);const name='fixture_final_'+randomUUID().replaceAll('-','');
 try{const {threadId,input}=await fixture(store);const s=(await a.admitMessage(input('message'))).submission;const claim=await a.claimPending(s.id);assert.ok(claim);
  await store.transaction(async c=>{await c.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='task.updated' AND NEW.metadata_json::jsonb->>'status'='completed' THEN RAISE EXCEPTION 'fixture final audit failure'; END IF; RETURN NEW; END $$`);await c.query(`CREATE TRIGGER ${name} BEFORE INSERT ON compat_task_audit FOR EACH ROW EXECUTE FUNCTION ${name}()`);});
  await assert.rejects(a.finishSuccessful(claim,'fixture final'),/fixture final audit failure/);const before=await store.snapshot(threadId);assert.equal(before.finals.length,0);assert.equal(before.messages.length,1);assert.equal((await a.getReceipt(s.id))?.status,'running');
  await store.transaction(async c=>{await c.query(`DROP TRIGGER ${name} ON compat_task_audit`);await c.query(`DROP FUNCTION ${name}()`);});
  await a.finishSuccessful(claim,'fixture final');const after=await store.snapshot(threadId);assert.equal(after.finals.length,1);assert.equal(after.messages.length,2);
 }finally{await store.transaction(async c=>{await c.query(`DROP TRIGGER IF EXISTS ${name} ON compat_task_audit`);await c.query(`DROP FUNCTION IF EXISTS ${name}()`);}).catch(()=>{});await a.close();await store.close();}
});
test('expired old runtime can be reconciled without authorizing another execution or reviving its receipt',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);
 try {
  const {threadId,input}=await fixture(store);
  const complete=(await port.admitMessage(input('finished before switch'))).submission;
  const done=await port.claimPending(complete.id);assert.ok(done);
  const final=await port.finishSuccessful(done,'original final');
  const active=(await port.admitMessage(input('in flight during switch'))).submission;
  const claim=await port.claimPending(active.id,20);assert.ok(claim);
  const pending=(await port.admitMessage(input('queued before switch'))).submission;
  // Simulate the stored owner changing while an external operation is unresolved.
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='pi-durable' WHERE id=$1",[threadId]);});
  await delay(45);
  await assert.rejects(port.renewClaim(claim),/fenced/);
  await assert.rejects(port.finishSuccessful(claim,'late final'),/fenced/);
  await assert.rejects(port.claimPending(pending.id),/fenced/);
  assert.equal(await port.reconcileExpiredUnknown(active.id,'999','wrong epoch'),false);
  assert.equal(await port.reconcileExpiredUnknown(active.id,claim.epoch,'explicit old runtime reconciliation'),true);
  assert.equal(await port.reconcileExpiredUnknown(active.id,claim.epoch,'repeat'),false);
  assert.equal((await port.getReceipt(active.id)).status,'unknown');
  assert.equal((await port.getReceipt(pending.id)).status,'pending');
  assert.deepEqual(await port.finishSuccessful(done,'original final'),final);
  await assert.rejects(port.finishSuccessful({...done,token:'incorrect-token'},'original final'),/fenced/);
  await assert.rejects(port.finishSuccessful(done,'different final'),/different/);
  const snapshot=await store.snapshot(threadId);
  assert.equal(snapshot.runs.find(x=>x.id===active.runId)?.status,'interrupted');
  assert.equal(snapshot.finals.length,1);
  const task=await store.transaction(async c=>(await c.query('SELECT status FROM agent_tasks WHERE id=$1',[active.taskId])).rows[0]);
  assert.equal(task.status,'failed');
  await assert.rejects(port.claimPending(pending.id),/fenced/);
  // Even after reverting owner, unknown external outcome continues to block later work.
  await store.transaction(async c=>{await c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[threadId]);});
  assert.equal(await port.claimPending(pending.id),undefined);
 }finally{await port.close();await store.close();}
});
test('inert local command receipt cannot be claimed and preserves the FIFO fence for later compatibility work',{skip:!file},async()=>{
 const store=await PgExecutionStore.open(file!);const port=await PgAcpMessageAdmissionPort.open(file!);
 try{const {input}=await fixture(store);
  const command=(await port.admitMessage({...input('inert command'),task:undefined})).submission;
  const message=(await port.admitMessage(input('later ordinary message'))).submission;
  assert.equal(await port.claimPending(command.id),undefined);
  assert.equal(await port.claimPending(message.id),undefined);
  assert.equal((await port.getReceipt(command.id)).status,'pending');
  assert.equal((await port.getReceipt(message.id)).status,'pending');
 }finally{await port.close();await store.close();}
});
