import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { sqliteThreadMessageAdmissionPort } from '../../apps/daemon/src/storage/thread-message-admission-port.js';

function fixture(t:import('node:test').TestContext) {
 const root=mkdtempSync(join(tmpdir(),'core-admission-port-'));const store=new LocalCoreAcpStore(root);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})});
 const thread=store.createThread('workspace','Legacy','hermes');
 const input={submission:{threadId:thread.id,requestId:'request-1',operationKind:'message' as const,runtimeType:'hermes',payload:{input:'fixture'},identity:{input:'fixture'}},content:'fixture',task:{workspaceId:'workspace',deviceId:'local',runtimeId:'hermes',title:'fixture task',prompt:'fixture',metadata:{execution:{mode:'local',transport:'stdio'}}}};
 return {store,thread,input};
}
test('formal async SQLite admission port atomically persists user message, run, task and exact idempotent receipt',async(t)=>{
 const {store,thread,input}=fixture(t);const port=sqliteThreadMessageAdmissionPort(store);
 let observed=false;const receipt=port.admitMessage(input,(committed)=>{observed=true;assert.ok(store.submissions.get(committed.submission.id));assert.equal(store.getThread(thread.id,[]).messages.length,1)});assert.equal(observed,true,'SQLite post-commit registration must not cross an async dispatch gap');const a=await receipt;assert.equal(a.deduplicated,false);assert.ok(a.submission.messageId);assert.ok(a.submission.taskId);
 assert.equal(store.getThread(thread.id,[]).messages.length,1);assert.equal(store.getRun(a.submission.runId)?.status,'queued');assert.deepEqual(store.getAgentTaskByRunId(a.submission.runId)?.metadata?.execution,{mode:'local',transport:'stdio'});
 const duplicate=await port.admitMessage(input);assert.equal(duplicate.deduplicated,true);assert.equal(duplicate.submission.id,a.submission.id);assert.equal(store.getThread(thread.id,[]).messages.length,1);
 await assert.rejects(port.admitMessage({...input,submission:{...input.submission,identity:{input:'changed'}}}),/requestId/);
 const command=await port.admitMessage({...input,submission:{...input.submission,operationKind:'action',requestId:'cmd',identity:{input:'/status'},payload:{input:'/status',isCommand:true}},content:'/status',task:undefined});
 assert.ok(command.submission.messageId);assert.equal(command.submission.taskId,undefined);assert.equal(store.getRun(command.submission.runId),undefined);assert.equal(store.getThread(thread.id,[]).messages.length,2);
});
test('formal async SQLite admission rolls back all committed facts if task creation fails',async(t)=>{
 const {store,thread,input}=fixture(t);const port=sqliteThreadMessageAdmissionPort({submissions:store.submissions,appendMessageInTransaction:store.appendMessageInTransaction.bind(store),updateRun:store.updateRun.bind(store),createAgentTask(){throw Error('fixture failure')}});
 let observed=false;await assert.rejects(port.admitMessage(input,()=>{observed=true}),/fixture failure/);assert.equal(observed,false);assert.equal(store.getThread(thread.id,[]).messages.length,0);assert.equal(store.submissions.listPending(thread.id).length,0);assert.equal(store.submissions.lookup({threadId:thread.id,requestId:'request-1',identity:{input:'fixture'}}),undefined);
 const retry=await sqliteThreadMessageAdmissionPort(store).admitMessage(input);assert.equal(retry.deduplicated,false);assert.ok(retry.submission.taskId);
});
