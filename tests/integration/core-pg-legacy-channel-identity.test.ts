import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgChannelIdentityAuthority } from '../../apps/daemon/src/storage/postgres/channel-identity-authority.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgAcpMessageAdmissionPort } from '../../apps/daemon/src/storage/postgres/acp-message-admission-port.js';
import { LocalCoreLarkGateway } from '../../apps/daemon/src/channel/lark/local-core-lark-gateway.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { canonicalSubmissionJson } from '../../apps/daemon/src/acp/store/submission-store.js';
const file=process.env.AGENTDOCK_TEST_LEGACY_CHANNEL_IDENTITY_PG_CONFIG_FILE;
function digest(value:unknown){return createHash('sha256').update(String(value)).digest('hex');}
function historySha(source:Record<string,unknown[]>){
 const h=createHash('sha256');for(const [name,rows] of Object.entries(source).sort(([a],[b])=>a.localeCompare(b))){h.update(name+'\n');for(const v of rows.map(row=>canonicalSubmissionJson(row)).sort())h.update(v+'\n');}return h.digest('hex');
}
test('real legacy channel history, normal Feishu authorization/binding and receipts use scoped PG authority without native replay',{skip:!file},async()=>{
 const root=mkdtempSync(join(tmpdir(),'channel-pg-')),sqlite=new LocalCoreAcpStore(root),store=await PgExecutionStore.open(file!),auth=await PgChannelIdentityAuthority.open(file!);
 const compat=await PgAcpMessageAdmissionPort.open(file!);
 const w='workspace-fixture',platform='lark:fixture',ts='2025-01-01T00:00:00.000Z',snapshot='a'.repeat(64),fingerprint='b'.repeat(64);
 try{
  await store.transaction(async c=>{
   await c.query("INSERT INTO workspace_registry(id,display_name,path) VALUES($1,'Workspace','/synthetic'),('other-w','Other','/other')",[w]);
   await c.query('CREATE TABLE legacy_execution_import_manifest(id integer PRIMARY KEY,snapshot_sha256 text NOT NULL)');
   await c.query('INSERT INTO legacy_execution_import_manifest VALUES(1,$1)',[snapshot]);
  });
  const old=(await store.createThread(w,'old')).id;
  const other=(await store.createThread('other-w','other')).id;
  const historicKey=JSON.stringify([w,platform,'old-chat','old-user','old-message']);
  const historical={
   pairings:[{code:'old-expired',workspace_id:w,platform,platform_user_id:'old-user',chat_id:'old-chat',display_name:'Old user',requested_at:ts,expires_at:ts,status:'expired' as const}],
   users:[{id:'original-user-id',workspace_id:w,platform,platform_user_id:'old-user',chat_id:'old-chat',display_name:'Old user',thread_id:old,authorized_at:ts}],
   bindings:[{workspace_id:w,platform,chat_id:'old-chat',platform_user_id:'old-user',thread_id:old,last_platform_message_id:'original-msg',preferred_agent_type:'hermes',preferred_provider_id:null,created_at:ts,updated_at:ts}],
   messages:[{request_key:historicKey,digest:digest('old text'),created_at:ts}],
   commands:[{request_key:historicKey,digest:digest('old command'),status:'completed' as const,created_at:ts,updated_at:ts}],
  };
  const active=(await store.createThread(w,'active-native')).id;
  const pendingNative=await store.admit({threadId:active,requestId:'active-native',prompt:'synthetic',boundaryFingerprint:fingerprint});
  assert.ok(await store.claim(pendingNative.submission.id,300000));
  const nativeOverlap={...historical,users:[{...historical.users[0],thread_id:active}],bindings:[{...historical.bindings[0],thread_id:active}]};
  await assert.rejects(auth.importHistorical(nativeOverlap,snapshot,historySha(nativeOverlap)),/unresolved execution/);
  const activeCompat=(await store.createThread(w,'active-compat')).id;
  await store.transaction(c=>c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[activeCompat]));
  const compatReceipt=await compat.admitMessage({submission:{threadId:activeCompat,runtimeType:'hermes',operationKind:'message',requestId:'active-compat',payload:{input:'synthetic'}},content:'synthetic',task:{workspaceId:w,deviceId:'local',runtimeId:'hermes',title:'synthetic',prompt:'synthetic'}});
  assert.ok(await compat.claimPending(compatReceipt.submission.id,300000));
  const compatOverlap={...historical,users:[{...historical.users[0],thread_id:activeCompat}],bindings:[{...historical.bindings[0],thread_id:activeCompat}]};
  await assert.rejects(auth.importHistorical(compatOverlap,snapshot,historySha(compatOverlap)),/unresolved compatibility/i);
  const malformed={...historical,messages:[{...historical.messages[0],request_key:'[ "workspace-fixture","lark:fixture","old-chat","old-user","old-message"]'}]};
  await assert.rejects(auth.importHistorical(malformed,snapshot,historySha(malformed)),/noncanonical/i);
  const malformedPlatform={...historical,pairings:[{...historical.pairings[0],platform:'lark:invalid:instance'}]};
  await assert.rejects(auth.importHistorical(malformedPlatform,snapshot,historySha(malformedPlatform)),/invalid legacy channel platform/i);
  const orphanReceipt={...historical,messages:[{...historical.messages[0],request_key:JSON.stringify([w,platform,'old-chat','missing-user','old-message'])}]};
  await assert.rejects(auth.importHistorical(orphanReceipt,snapshot,historySha(orphanReceipt)),/receipt user scope is missing/i);
  await assert.rejects(auth.authorizeInbound({identity:{workspaceId:w,platformKey:'lark:invalid:instance',platformUserId:'old-user',chatId:'old-chat',displayName:'Old'},autoApprove:true,authorizedUserIdPrefix:'fixture',generatePairingCode:()=> 'unused'}),/invalid legacy channel platform/i);
  await store.transaction(async c=>{
    assert.equal((await c.query("SELECT count(*)::int n FROM legacy_channel_users")).rows[0].n,0);
    assert.equal((await c.query("SELECT status FROM thread_submissions WHERE id=$1",[pendingNative.submission.id])).rows[0].status,'running');
    assert.equal((await c.query("SELECT status FROM compat_submissions WHERE id=$1",[compatReceipt.submission.id])).rows[0].status,'running');
  });
  await assert.rejects(auth.importHistorical(historical,snapshot,'b'.repeat(64)),/digest mismatch/);
  assert.equal((await auth.importHistorical(historical,snapshot,historySha(historical))).targetDigest,historySha(historical));
  assert.equal((await auth.getAuthorizedUser(w,'old-user',platform))?.id,'original-user-id');
  assert.equal(await auth.getAuthorizedUser(w,'old-user','lark:other'),undefined);
  assert.equal((await auth.getPlatformThreadBinding(w,'old-chat','old-user',platform))?.preferred_agent_type,'hermes');
  assert.equal(await auth.claimMessage(historicKey,'old text'),false);
  await assert.rejects(auth.claimMessage(historicKey,'changed'),/identity conflict/);
  assert.equal(await auth.claimCommand(historicKey,'old command'),false);
  await assert.rejects(auth.approvePairing('lark','old-expired'),/not pending/);
  await assert.rejects(store.admit({threadId:old,requestId:'plain',prompt:'must not run',boundaryFingerprint:fingerprint}),/Legacy channel thread/);
  await store.transaction(c=>c.query("UPDATE threads SET agent_type='hermes' WHERE id=$1",[old]));
  await assert.rejects(compat.admitMessage({submission:{threadId:old,runtimeType:'hermes',operationKind:'message',requestId:'plain',payload:{input:'must not run'}},content:'must not run',task:{workspaceId:w,deviceId:'local',runtimeId:'hermes',title:'must not run',prompt:'must not run'}}),/channel ingress/);
  let sends=0,pendingCards=0;
  const gateway=new LocalCoreLarkGateway({store:sqlite,channelIdentity:auth,readConfig:async()=>null,getWorkspaceRouter:()=>({
    createThread:(workspace:string,title:string)=>store.createThread(workspace,title),
    getThreadSessionKey:(threadId:string)=>threadId,
    getWorkspaceDefaultAgentType:async()=> 'hermes',
    sendThreadMessage:async()=>{sends++;return {runId:'synthetic-no-execution'};},
   } as any),eventBus:{emit:()=>{},on:()=>()=>{}} as any});
  (gateway as any).getBinding=async()=>({autoApprove:false,workspaceId:w,instanceId:'fixture',platformKey:platform,enabled:true});
  (gateway as any).sendImmediateCard=async()=>{pendingCards++;};
  (gateway as any).addAcknowledgementReaction=async()=>{};
  const msg={workspaceId:w,instanceId:'fixture',platformKey:platform,platformUserId:'new-user',chatId:'new-chat',displayName:'New user',text:'hello',messageId:'new-message'};
  await Promise.all([gateway.handleInboundMessage(msg),gateway.handleInboundMessage(msg)]);
  assert.equal(pendingCards,2);
  const pending=await gateway.listPendingPairings(w);assert.equal(pending.length,1);
  await assert.rejects(auth.approvePairing('weixin',pending[0].code),/not found/);
  const granted=await gateway.approvePairing(pending[0].code);
  assert.equal(granted.platformUserId,'new-user');
  await assert.rejects(gateway.approvePairing(pending[0].code),/not pending/);
  await gateway.handleInboundMessage(msg);await gateway.handleInboundMessage(msg);
  assert.equal(sends,1);
  const bound=await auth.getPlatformThreadBinding(w,'new-chat','new-user',platform);assert.ok(bound);
  assert.equal((await auth.getAuthorizedUser(w,'new-user',platform))?.thread_id,bound.thread_id);
  assert.deepEqual(sqlite.listAuthorizedUsers(w),[]);assert.deepEqual(sqlite.listPendingPairings(w),[]);
  await assert.rejects(auth.bindThread({workspace_id:w,platform,chat_id:'new-chat',platform_user_id:'new-user',thread_id:other,last_platform_message_id:null,created_at:ts,updated_at:ts},'activate'),/scope mismatch/);
  // Existing user-wide legacy scope is preserved; no new authorization is invented.
  const existing=await auth.authorizeInbound({identity:{workspaceId:w,platformKey:platform,platformUserId:'old-user',chatId:'second-chat',displayName:'Old user'},autoApprove:false,authorizedUserIdPrefix:'fixture',generatePairingCode:()=> 'unused'});
  assert.equal(existing.status,'authorized');
  // Native queued execution cannot acquire a new legacy binding.
  const queued=(await store.createThread(w,'queued')).id;
  await store.admit({threadId:queued,requestId:'queued-native',prompt:'reserved',boundaryFingerprint:fingerprint});
  await assert.rejects(auth.bindThread({...historical.bindings[0],chat_id:'bad-chat',thread_id:queued},'activate'),/unresolved/);
 }finally{await compat.close();await auth.close();await store.close();sqlite.close();rmSync(root,{recursive:true,force:true});}
});
