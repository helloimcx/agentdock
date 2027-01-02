import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
