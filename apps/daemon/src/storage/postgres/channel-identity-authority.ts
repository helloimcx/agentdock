import { createHash,randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { LocalPlatformPairingRow,LocalPlatformUserRow,LocalPlatformThreadBindingRow } from '../../acp/store/acp-store-types.js';
import type { InboundChannelAuthorizationResult } from '../../channel/shared/inbound-authorization.js';
import { isPlatformScope,type ChannelIdentityAuthority,type ChannelAuthorizationInput } from '../channel-identity-authority.js';
import { projectAuthorizedUser,projectPairing } from '../../acp/store/platform-projections.js';
import { PgExecutionStore } from './execution-store.js';
import { readCorePgConfig } from './core-config.js';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import { hasUnresolvedCompatibility } from './native-admission-boundary.js';
import { verifyInertHistoricalCompatibilityIn } from './normalized-legacy-receipts-import.js';

const DDL=`
ALTER TABLE threads ADD CONSTRAINT legacy_channel_thread_workspace_key UNIQUE(id,workspace_id);
CREATE TABLE legacy_channel_pairings(
 code text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspace_registry(id),
 platform text NOT NULL,platform_user_id text NOT NULL,chat_id text NOT NULL,display_name text NOT NULL,
 requested_at text NOT NULL,expires_at text NOT NULL,status text NOT NULL CHECK(status IN ('pending','approved','rejected','expired'))
);
CREATE TABLE legacy_channel_users(
 id text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspace_registry(id),platform text NOT NULL,
 platform_user_id text NOT NULL,chat_id text NOT NULL,display_name text NOT NULL,thread_id text,
 authorized_at text NOT NULL,authorization_source text NOT NULL CHECK(authorization_source IN ('legacy-import','configured-auto-approve','approved-pairing')),
 UNIQUE(workspace_id,platform,platform_user_id),FOREIGN KEY(thread_id,workspace_id) REFERENCES threads(id,workspace_id) ON DELETE SET NULL (thread_id)
);
CREATE TABLE legacy_channel_bindings(
 workspace_id text NOT NULL,platform text NOT NULL,chat_id text NOT NULL,platform_user_id text NOT NULL,
 thread_id text NOT NULL,last_platform_message_id text,preferred_agent_type text,preferred_provider_id text,
 created_at text NOT NULL,updated_at text NOT NULL,
 PRIMARY KEY(workspace_id,platform,chat_id,platform_user_id),
 FOREIGN KEY(workspace_id,platform,platform_user_id) REFERENCES legacy_channel_users(workspace_id,platform,platform_user_id),
 FOREIGN KEY(thread_id,workspace_id) REFERENCES threads(id,workspace_id) ON DELETE CASCADE
);
CREATE TABLE legacy_channel_message_admissions(request_key text PRIMARY KEY,digest text NOT NULL,created_at text NOT NULL);
CREATE TABLE legacy_channel_command_admissions(request_key text PRIMARY KEY,digest text NOT NULL,status text NOT NULL CHECK(status IN ('processing','completed','unknown')),created_at text NOT NULL,updated_at text NOT NULL);` ;
type Scope={workspaceId:string;platformKey:string;platformUserId:string;chatId:string;displayName:string};
const USER_FIELDS='id,workspace_id,platform,platform_user_id,chat_id,display_name,thread_id,authorized_at';
const PAIR_FIELDS='code,workspace_id,platform,platform_user_id,chat_id,display_name,requested_at,expires_at,status';
const BIND_FIELDS='workspace_id,platform,chat_id,platform_user_id,thread_id,last_platform_message_id,preferred_agent_type,preferred_provider_id,created_at,updated_at';
const LOCK="SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_channel_identity',0))";
function required(...fields:string[]){if(fields.some(x=>typeof x!=='string'||!x.trim()||x.length>4096))throw Error('Invalid legacy channel identity.');}
function requirePlatform(platform:string){if(!/^(lark|weixin)(:[a-zA-Z0-9._-]{1,80})?$/.test(platform)||platform.endsWith(':default'))throw Error('Invalid legacy channel platform.');}
function receiptScope(key:string){
 let arr:unknown;try{arr=JSON.parse(key);}catch{throw Error('Invalid channel receipt identity.');}
 if(!Array.isArray(arr)||arr.length!==5||arr.some(v=>typeof v!=='string'||!v.trim()||v.length>4096))throw Error('Invalid channel receipt identity.');
 const [workspace,platform,chat,user,message]=arr as string[];required(chat,message);requirePlatform(platform);if(JSON.stringify(arr)!==key)throw Error('Noncanonical channel receipt identity.');return {workspace,platform,user};
}
async function initialize(c:PoolClient){
 await c.query(LOCK);
 const r=(await c.query("SELECT to_regclass('legacy_channel_pairings') AS pairings,to_regclass('legacy_channel_users') AS users,to_regclass('legacy_channel_bindings') AS bindings,to_regclass('legacy_channel_message_admissions') AS messages,to_regclass('legacy_channel_command_admissions') AS commands")).rows[0];
 if(!r.pairings&&!r.users&&!r.bindings&&!r.messages&&!r.commands)await c.query(DDL);
 else if(!r.pairings||!r.users||!r.bindings||!r.messages||!r.commands)throw Error('Incomplete legacy channel identity schema.');
}
async function scopeLock(c:PoolClient,workspace:string,platform:string,user:string){
 required(workspace,platform,user);requirePlatform(platform);
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,1))",['legacy-channel:'+JSON.stringify([workspace,platform,user])]);
}
async function databaseNow(c:PoolClient){return ((await c.query('SELECT clock_timestamp() AS now')).rows[0].now as Date).toISOString();}
async function expire(c:PoolClient,workspace?:string,platform?:string,user?:string){
 await c.query("UPDATE legacy_channel_pairings SET status='expired' WHERE status='pending' AND expires_at::timestamptz<=clock_timestamp() AND ($1::text IS NULL OR workspace_id=$1) AND ($2::text IS NULL OR platform=$2) AND ($3::text IS NULL OR platform_user_id=$3)",[workspace??null,platform??null,user??null]);
}
async function assertLegacyWorkspace(c:PoolClient,id:string){
 const r=await c.query('SELECT 1 FROM workspace_registry w WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM runtime_config n WHERE n.workspace_id=w.id)',[id]);
 if(!r.rowCount)throw Error('Legacy channel workspace is not available.');
}
async function selectedUser(c:PoolClient,workspace:string,user:string,platform:string){
 return (await c.query<LocalPlatformUserRow>('SELECT '+USER_FIELDS+' FROM legacy_channel_users u WHERE workspace_id=$1 AND platform_user_id=$2 AND platform=$3 AND NOT EXISTS(SELECT 1 FROM runtime_config r WHERE r.workspace_id=u.workspace_id)',[workspace,user,platform])).rows[0];
}
async function selectedPair(c:PoolClient,code:string){
 return (await c.query<LocalPlatformPairingRow>('SELECT '+PAIR_FIELDS+' FROM legacy_channel_pairings WHERE code=$1',[code])).rows[0];
}
async function grant(c:PoolClient,identity:Scope,id:string,authorizedAt:string,source:'configured-auto-approve'|'approved-pairing'){
 const row=(await c.query<LocalPlatformUserRow>(`INSERT INTO legacy_channel_users(${USER_FIELDS},authorization_source) VALUES($1,$2,$3,$4,$5,$6,NULL,$7,$8)
 ON CONFLICT(workspace_id,platform,platform_user_id) DO UPDATE SET chat_id=excluded.chat_id,display_name=excluded.display_name,authorized_at=excluded.authorized_at RETURNING ${USER_FIELDS}`,
 [id,identity.workspaceId,identity.platformKey,identity.platformUserId,identity.chatId,identity.displayName,authorizedAt,source])).rows[0];
 if(!row)throw Error('Channel authorization grant failed.');return row;
}
async function requestPairing(c:PoolClient,input:ChannelAuthorizationInput,now:string){
 const i=input.identity;
 const old=(await c.query<{code:string}>("SELECT code FROM legacy_channel_pairings WHERE workspace_id=$1 AND platform=$2 AND platform_user_id=$3 AND chat_id=$4 AND status='pending' ORDER BY requested_at DESC,code LIMIT 1",[i.workspaceId,i.platformKey,i.platformUserId,i.chatId])).rows[0];
 if(old)return {code:old.code,changed:false};
 const expiry=input.pairingExpiryMs??600000;
 if(!Number.isInteger(expiry)||expiry<=0||expiry>86400000)throw Error("Invalid pairing lifetime.");
 const expires=new Date(Date.parse(now)+expiry).toISOString();
 for(let n=0;n<8;n++){
  const code=input.generatePairingCode();required(code);
  const inserted=await c.query(`INSERT INTO legacy_channel_pairings(${PAIR_FIELDS}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending') ON CONFLICT(code) DO NOTHING RETURNING code`,[code,i.workspaceId,i.platformKey,i.platformUserId,i.chatId,i.displayName,now,expires]);
  if(inserted.rowCount)return {code,changed:true};
 }
 throw Error('Unable to allocate unique pairing code.');
}
async function assertThreadScope(c:PoolClient,workspace:string,threadId:string,historicalSnapshot?:string){
 const row=(await c.query('SELECT workspace_id FROM threads WHERE id=$1 FOR UPDATE',[threadId])).rows[0];
 if(!row||row.workspace_id!==workspace)throw Error('Channel thread workspace scope mismatch.');
 if((await c.query('SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1',[threadId])).rowCount)throw Error('Native channel thread cannot be adopted by legacy channel.');
 if((await c.query("SELECT 1 FROM thread_submissions WHERE thread_id=$1 AND status IN ('pending','dispatching','running','unknown') LIMIT 1",[threadId])).rowCount)throw Error('Channel thread has unresolved execution receipts.');
 if(await hasUnresolvedCompatibility(c,threadId)){
  if(!historicalSnapshot)throw Error('Channel thread has unresolved execution receipts.');
  // A validated original unknown receipt is inert; keep it reserved and fenced.
  await verifyInertHistoricalCompatibilityIn(c,historicalSnapshot);
 }
}
async function binding(c:PoolClient,workspace:string,chat:string,user:string,platform:string){
 return (await c.query<LocalPlatformThreadBindingRow>('SELECT '+BIND_FIELDS+' FROM legacy_channel_bindings b WHERE workspace_id=$1 AND platform=$2 AND chat_id=$3 AND platform_user_id=$4 AND NOT EXISTS(SELECT 1 FROM runtime_config r WHERE r.workspace_id=b.workspace_id)',[workspace,platform,chat,user])).rows[0];
}
type MessageReceipt={request_key:string;digest:string;created_at:string};
type CommandReceipt=MessageReceipt&{status:'processing'|'completed'|'unknown';updated_at:string};
type History={pairings:LocalPlatformPairingRow[];users:LocalPlatformUserRow[];bindings:LocalPlatformThreadBindingRow[];messages:MessageReceipt[];commands:CommandReceipt[]};
function historyDigest(values:History){
 const h=createHash('sha256');for(const [name,rows] of Object.entries(values).sort(([a],[b])=>a.localeCompare(b))) {
  h.update(name+'\n');for(const value of rows.map(r=>canonicalSubmissionJson(r)).sort())h.update(value+'\n');
 }return h.digest('hex');
}
function normalizeHistory(input:History):History{
 return {...input,bindings:input.bindings.map(b=>({...b,preferred_agent_type:b.preferred_agent_type??null,preferred_provider_id:b.preferred_provider_id??null}))};
}
async function readHistory(c:PoolClient):Promise<History>{
 return {
  pairings:(await c.query<LocalPlatformPairingRow>('SELECT '+PAIR_FIELDS+' FROM legacy_channel_pairings')).rows,
  users:(await c.query<LocalPlatformUserRow>('SELECT '+USER_FIELDS+' FROM legacy_channel_users')).rows,
  bindings:(await c.query<LocalPlatformThreadBindingRow>('SELECT '+BIND_FIELDS+' FROM legacy_channel_bindings')).rows,
  messages:(await c.query<MessageReceipt>('SELECT request_key,digest,created_at FROM legacy_channel_message_admissions')).rows,
  commands:(await c.query<CommandReceipt>('SELECT request_key,digest,status,created_at,updated_at FROM legacy_channel_command_admissions')).rows,
 };
}
async function historicalGuard(c:PoolClient,snapshot:string){
 await c.query('SET LOCAL row_security=off');
 const rels=(await c.query<{relname:string;relkind:string;relrowsecurity:boolean}>("SELECT relname,relkind,relrowsecurity FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p','f') ORDER BY relname")).rows;
 if(rels.some(r=>r.relkind!=='r'||r.relrowsecurity||!/^[_a-z][_a-z0-9]*$/.test(r.relname)))throw Error('Legacy channel history requires ordinary isolated tables.');
 await c.query('LOCK TABLE '+rels.map(r=>r.relname).join(',')+' IN ACCESS EXCLUSIVE MODE');
 if((await c.query("SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal LIMIT 1")).rowCount||(await c.query("SELECT 1 FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' LIMIT 1")).rowCount)throw Error('Legacy channel history refuses user triggers or rules.');
 const seq=await c.query('SELECT snapshot_sha256 FROM legacy_execution_import_manifest WHERE id=1');
 if(seq.rows[0]?.snapshot_sha256!==snapshot)throw Error('Legacy channel history snapshot lineage mismatch.');
 const current=await readHistory(c);
 if(current.pairings.length||current.users.length||current.bindings.length||current.messages.length||current.commands.length)throw Error('Legacy channel history stage must be empty.');
}
function valuesBy(fields:string,row:Record<string,unknown>){return fields.split(',').map(f=>row[f]??null);}
async function validateHistoricalScopes(c:PoolClient,h:History,snapshot:string){
 const workspaces=new Set<string>();
 for(const row of [...h.pairings,...h.users,...h.bindings]){
  required(row.workspace_id,row.platform_user_id,row.chat_id);requirePlatform(row.platform);workspaces.add(row.workspace_id);
 }
 const grants=new Set(h.users.map(row=>JSON.stringify([row.workspace_id,row.platform,row.platform_user_id])));
 for(const r of [...h.messages,...h.commands]){
  const {workspace,platform,user}=receiptScope(r.request_key);workspaces.add(workspace);
  if(!grants.has(JSON.stringify([workspace,platform,user])))throw Error('Historical receipt user scope is missing; reconcile original grant before import.');
 }
 for(const w of workspaces)await assertLegacyWorkspace(c,w);
 const threads=new Map<string,string>();
 for(const row of [...h.users,...h.bindings])if(row.thread_id){
  if(threads.has(row.thread_id)&&threads.get(row.thread_id)!==row.workspace_id)throw Error('Channel thread workspace scope mismatch.');
  threads.set(row.thread_id,row.workspace_id);
 }
 for(const [thread,workspace] of threads)await assertThreadScope(c,workspace,thread,snapshot);
}
async function insertHistory(c:PoolClient,history:History){
 for(const p of history.pairings)await c.query('INSERT INTO legacy_channel_pairings('+PAIR_FIELDS+') VALUES('+PAIR_FIELDS.split(',').map((_,i)=>'$'+(i+1)).join(',')+')',valuesBy(PAIR_FIELDS,p));
 for(const u of history.users)await c.query('INSERT INTO legacy_channel_users('+USER_FIELDS+",authorization_source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'legacy-import')",valuesBy(USER_FIELDS,u));
 for(const b of history.bindings)await c.query('INSERT INTO legacy_channel_bindings('+BIND_FIELDS+') VALUES('+BIND_FIELDS.split(',').map((_,i)=>'$'+(i+1)).join(',')+')',valuesBy(BIND_FIELDS,b));
 for(const m of history.messages)await c.query('INSERT INTO legacy_channel_message_admissions(request_key,digest,created_at) VALUES($1,$2,$3)',[m.request_key,m.digest,m.created_at]);
 for(const cmd of history.commands)await c.query('INSERT INTO legacy_channel_command_admissions(request_key,digest,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5)',[cmd.request_key,cmd.digest,cmd.status,cmd.created_at,cmd.updated_at]);
}
function checkArchivedPairings(rows:LocalPlatformPairingRow[]){
 for(const row of rows){
  if(row.status==='pending')throw Error('Pending historical pairing must be reconciled or expired before import.');
  if(!Number.isFinite(Date.parse(row.requested_at))||!Number.isFinite(Date.parse(row.expires_at)))throw Error('Invalid historical pairing date.');
 }
}
export class PgChannelIdentityAuthority implements ChannelIdentityAuthority{
 readonly supportsAdmissions=true;
 private constructor(private readonly store:PgExecutionStore){}
 static async open(configFile:string){
  const cfg=await readCorePgConfig(configFile);
  const lab=cfg.pool.database==='agentdock_lab'&&(cfg.schema.startsWith('core_legacy_channel_')||cfg.schema.startsWith('core_legacy_admission_channel_'));
  const stage=/^agentdock_[a-z0-9_]{1,40}_stage$/.test(String(cfg.pool.database))&&cfg.schema.startsWith('core_legacy_history_');
  if(!lab&&!stage)throw Error('Legacy channel identity authority requires isolated staging schema.');
  const store=await PgExecutionStore.open(configFile,{identity:cfg.identity,user:cfg.user});
  try{await store.transaction(initialize);return new PgChannelIdentityAuthority(store);}catch(e){await store.close();throw e;}
 }
 close(){return this.store.close();}
 private async claimReceipt(key:string,text:string,command:boolean){
  const {workspace,platform,user}=receiptScope(key);
  const table=command?'legacy_channel_command_admissions':'legacy_channel_message_admissions';
  const digest=createHash('sha256').update(text).digest('hex');
  return this.store.transaction(async c=>{
   await scopeLock(c,workspace,platform,user);await assertLegacyWorkspace(c,workspace);
   if(!await selectedUser(c,workspace,user,platform))throw Error('Channel user not authorized.');
   const now=await databaseNow(c);
   const res=command
    ?await c.query(`INSERT INTO ${table}(request_key,digest,status,created_at,updated_at) VALUES($1,$2,'processing',$3,$3) ON CONFLICT(request_key) DO NOTHING RETURNING request_key`,[key,digest,now])
    :await c.query(`INSERT INTO ${table}(request_key,digest,created_at) VALUES($1,$2,$3) ON CONFLICT(request_key) DO NOTHING RETURNING request_key`,[key,digest,now]);
   if(res.rowCount)return true;
   const old=(await c.query(`SELECT digest FROM ${table} WHERE request_key=$1`,[key])).rows[0];
   if(old?.digest!==digest)throw Error('Channel receipt request identity conflict.');return false;
  });
 }
 claimMessage(key:string,text:string){return this.claimReceipt(key,text,false);}
 claimCommand(key:string,text:string){return this.claimReceipt(key,text,true);}
 async finishCommand(key:string,status:'completed'|'unknown'){
  if(!['completed','unknown'].includes(status))throw Error('Invalid terminal command receipt.');
  const {workspace,platform,user}=receiptScope(key);
  await this.store.transaction(async c=>{
   await scopeLock(c,workspace,platform,user);await assertLegacyWorkspace(c,workspace);
   if(!await selectedUser(c,workspace,user,platform))throw Error('Channel user not authorized.');
   await c.query("UPDATE legacy_channel_command_admissions SET status=$2,updated_at=$3 WHERE request_key=$1 AND status='processing'",[key,status,await databaseNow(c)]);
  });
 }

 async authorizeInbound(input:ChannelAuthorizationInput){
  const i=input.identity;required(i.workspaceId,i.platformKey,i.platformUserId,i.chatId);
  const result=await this.store.transaction(async c=>{
   await scopeLock(c,i.workspaceId,i.platformKey,i.platformUserId);await assertLegacyWorkspace(c,i.workspaceId);await expire(c,i.workspaceId,i.platformKey,i.platformUserId);
   const user=await selectedUser(c,i.workspaceId,i.platformUserId,i.platformKey);
   if(user)return {result:{status:'authorized',authorized:user,autoApproved:false} as InboundChannelAuthorizationResult,changed:false};
   const now=await databaseNow(c);
   if(input.autoApprove){
    const authorized=await grant(c,i,input.authorizedUserIdPrefix+'-'+randomUUID(),now,'configured-auto-approve');
    return {result:{status:'authorized',authorized,autoApproved:true} as InboundChannelAuthorizationResult,changed:true};
   }
   const p=await requestPairing(c,input,now);return {result:{status:'pending',pairingCode:p.code} as InboundChannelAuthorizationResult,changed:p.changed};
  });
  if(result.changed)input.onStateChanged?.();return result.result;
 }
 async getAuthorizedUser(workspace:string,user:string,platform='lark'){
  return this.store.transaction(c=>selectedUser(c,workspace,user,platform),'snapshot');
 }
 async listPendingPairingRows(workspace?:string){
  return this.store.transaction(async c=>{await expire(c,workspace);return (await c.query<LocalPlatformPairingRow>('SELECT '+PAIR_FIELDS+" FROM legacy_channel_pairings WHERE status='pending' AND ($1::text IS NULL OR workspace_id=$1) ORDER BY requested_at DESC,code",[workspace??null])).rows;});
 }
 async listPairingRequests(workspace?:string,platform?:string){
  return this.store.transaction(async c=>{await expire(c,workspace,platform);return (await c.query<LocalPlatformPairingRow>('SELECT '+PAIR_FIELDS+' FROM legacy_channel_pairings WHERE ($1::text IS NULL OR workspace_id=$1) AND ($2::text IS NULL OR platform=$2) ORDER BY requested_at DESC,code',[workspace??null,platform??null])).rows.map(projectPairing);});
 }
 async listAuthorizedUsers(workspace?:string,platform?:string){
  return this.store.transaction(async c=>(await c.query<LocalPlatformUserRow>('SELECT '+USER_FIELDS+' FROM legacy_channel_users u WHERE ($1::text IS NULL OR workspace_id=$1) AND ($2::text IS NULL OR platform=$2) AND NOT EXISTS(SELECT 1 FROM runtime_config r WHERE r.workspace_id=u.workspace_id) ORDER BY authorized_at DESC,id',[workspace??null,platform??null])).rows.map(projectAuthorizedUser),'snapshot');
 }
 private async decidePairing(platform:string,code:string,approve:boolean){
  required(platform,code);
  const decision=await this.store.transaction(async c=>{
   const first=await selectedPair(c,code);
   if(!first||!isPlatformScope(first.platform,platform))return {error:'Pairing code not found for this platform.'} as const;
   await scopeLock(c,first.workspace_id,first.platform,first.platform_user_id);await assertLegacyWorkspace(c,first.workspace_id);await expire(c,first.workspace_id,first.platform,first.platform_user_id);
   const row=await selectedPair(c,code);
   if(!row||row.status!=='pending')return {error:'Pairing code is not pending.'} as const;
   const update=await c.query("UPDATE legacy_channel_pairings SET status=$2 WHERE code=$1 AND status='pending' AND expires_at::timestamptz>clock_timestamp() RETURNING code",[code,approve?'approved':'rejected']);
   if(!update.rowCount){await expire(c,row.workspace_id,row.platform,row.platform_user_id);return {error:'Pairing code is not pending.'} as const;}
   if(!approve)return {rejected:true} as const;
   const now=await databaseNow(c),existing=await selectedUser(c,row.workspace_id,row.platform_user_id,row.platform);
   const u=await grant(c,{workspaceId:row.workspace_id,platformKey:row.platform,platformUserId:row.platform_user_id,chatId:row.chat_id,displayName:row.display_name},existing?.id||platform+'-user-'+randomUUID(),now,'approved-pairing');
   return {user:projectAuthorizedUser(u)} as const;
  });
  if('error' in decision)throw Error(decision.error);return decision;
 }
 async approvePairing(platform:string,code:string){
  const d=await this.decidePairing(platform,code,true);if(!('user' in d)||!d.user)throw Error('Pairing user not returned.');return d.user;
 }
 async rejectPairing(platform:string,code:string){await this.decidePairing(platform,code,false);return {rejected:true};}
 async getPlatformThreadBinding(workspace:string,chat:string,user:string,platform='lark'){
  return this.store.transaction(c=>binding(c,workspace,chat,user,platform),'snapshot');
 }
 async getPlatformThreadBindingByThreadId(threadId:string){
  return this.store.transaction(async c=>(await c.query<LocalPlatformThreadBindingRow>('SELECT '+BIND_FIELDS+' FROM legacy_channel_bindings b WHERE thread_id=$1 AND NOT EXISTS(SELECT 1 FROM runtime_config r WHERE r.workspace_id=b.workspace_id) ORDER BY updated_at DESC,workspace_id,platform,chat_id,platform_user_id LIMIT 1',[threadId])).rows[0],'snapshot');
 }
 async updateAuthorizedUserThread(workspace:string,user:string,threadId:string,platform='lark'){
  await this.store.transaction(async c=>{await scopeLock(c,workspace,platform,user);await assertLegacyWorkspace(c,workspace);await assertThreadScope(c,workspace,threadId);if(!(await c.query('UPDATE legacy_channel_users SET thread_id=$4 WHERE workspace_id=$1 AND platform=$2 AND platform_user_id=$3',[workspace,platform,user,threadId])).rowCount)throw Error('Channel user not authorized.');});
 }
 private async putBinding(c:PoolClient,row:LocalPlatformThreadBindingRow){
  await c.query(`INSERT INTO legacy_channel_bindings(${BIND_FIELDS}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
 ON CONFLICT(workspace_id,platform,chat_id,platform_user_id) DO UPDATE SET thread_id=excluded.thread_id,last_platform_message_id=COALESCE(excluded.last_platform_message_id,legacy_channel_bindings.last_platform_message_id),preferred_agent_type=COALESCE(excluded.preferred_agent_type,legacy_channel_bindings.preferred_agent_type),preferred_provider_id=COALESCE(excluded.preferred_provider_id,legacy_channel_bindings.preferred_provider_id),updated_at=excluded.updated_at`,valuesBy(BIND_FIELDS,row));
 }
 async upsertPlatformThreadBinding(input:Omit<LocalPlatformThreadBindingRow,'platform'> & {platform?:string}){
  const row={...input,platform:input.platform||'lark'};
  await this.store.transaction(async c=>{await scopeLock(c,row.workspace_id,row.platform,row.platform_user_id);await assertLegacyWorkspace(c,row.workspace_id);await assertThreadScope(c,row.workspace_id,row.thread_id);await this.putBinding(c,row);});
 }
 async bindThread(row:LocalPlatformThreadBindingRow,mode:'activate'|'ifAbsent'){
  return this.store.transaction(async c=>{
   await scopeLock(c,row.workspace_id,row.platform,row.platform_user_id);await assertLegacyWorkspace(c,row.workspace_id);
   const old=await binding(c,row.workspace_id,row.chat_id,row.platform_user_id,row.platform);
   if(mode==='ifAbsent'&&old)return {threadId:old.thread_id,createdBinding:false};
   await assertThreadScope(c,row.workspace_id,row.thread_id);
   if(!(await c.query('UPDATE legacy_channel_users SET thread_id=$4 WHERE workspace_id=$1 AND platform=$2 AND platform_user_id=$3',[row.workspace_id,row.platform,row.platform_user_id,row.thread_id])).rowCount)throw Error('Channel user not authorized.');
   await this.putBinding(c,row);return {threadId:row.thread_id,createdBinding:!old};
  });
 }
 private async updateBindingField(column:'preferred_agent_type'|'preferred_provider_id'|'last_platform_message_id',value:string|null,workspace:string,chat:string,user:string,platform:string){
  await this.store.transaction(async c=>{await scopeLock(c,workspace,platform,user);await assertLegacyWorkspace(c,workspace);await c.query('UPDATE legacy_channel_bindings SET '+column+'=$5,updated_at=$6 WHERE workspace_id=$1 AND platform=$2 AND chat_id=$3 AND platform_user_id=$4',[workspace,platform,chat,user,value,await databaseNow(c)]);});
 }
 updatePlatformThreadPreferredAgent(w:string,ch:string,u:string,v:string|null,p='lark'){return this.updateBindingField('preferred_agent_type',v,w,ch,u,p);}
 updatePlatformThreadPreferredProvider(w:string,ch:string,u:string,v:string|null,p='lark'){return this.updateBindingField('preferred_provider_id',v,w,ch,u,p);}
 updatePlatformThreadMessageId(w:string,ch:string,u:string,v:string,p='lark'){return this.updateBindingField('last_platform_message_id',v,w,ch,u,p);}
 clearPlatformThreadMessageId(w:string,ch:string,u:string,p='lark'){return this.updateBindingField('last_platform_message_id',null,w,ch,u,p);}
 async importHistorical(input:History,snapshot:string,digest:string){
  const history=normalizeHistory(input);checkArchivedPairings(history.pairings);
  if(history.commands.some(c=>c.status!=='completed'&&c.status!=='unknown'))throw Error('Unreconciled historical channel command.');
  if([...history.messages,...history.commands].some(x=>!x.request_key||!/^[a-f0-9]{64}$/.test(x.digest)))throw Error('Invalid legacy channel receipt.');
  if(!/^[a-f0-9]{64}$/.test(snapshot)||!/^[a-f0-9]{64}$/.test(digest)||historyDigest(history)!==digest)throw Error('Legacy channel history source digest mismatch.');
  return this.store.transaction(async c=>{
   await c.query(LOCK);await historicalGuard(c,snapshot);await validateHistoricalScopes(c,history,snapshot);await insertHistory(c,history);await c.query('SET CONSTRAINTS ALL IMMEDIATE');
   const actual=await readHistory(c),actualDigest=historyDigest(actual);
   if(actualDigest!==digest||actual.pairings.length!==history.pairings.length||actual.users.length!==history.users.length||actual.bindings.length!==history.bindings.length||actual.messages.length!==history.messages.length||actual.commands.length!==history.commands.length)throw Error('Legacy channel history reconciliation mismatch.');
   if((await c.query("SELECT 1 FROM legacy_channel_users WHERE authorization_source<>'legacy-import' LIMIT 1")).rowCount)throw Error('Legacy channel authorization provenance mismatch.');
   await c.query('CREATE TABLE legacy_channel_import_manifest(id integer PRIMARY KEY CHECK(id=1),snapshot_sha256 text NOT NULL,channel_digest text NOT NULL,pairings integer NOT NULL,users integer NOT NULL,bindings integer NOT NULL,messages integer NOT NULL,commands integer NOT NULL)');
   await c.query('INSERT INTO legacy_channel_import_manifest VALUES(1,$1,$2,$3,$4,$5,$6,$7)',[snapshot,digest,actual.pairings.length,actual.users.length,actual.bindings.length,actual.messages.length,actual.commands.length]);
   return {pairings:actual.pairings.length,users:actual.users.length,bindings:actual.bindings.length,messages:actual.messages.length,commands:actual.commands.length,sourceDigest:digest,targetDigest:actualDigest};
  });
 }
}
