import { createHash, type Hash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { readCorePgConfig } from './core-config.js';
import { decodeLegacyUtf8, PgExecutionStore } from './execution-store.js';
import { CORE_EXECUTION_SCHEMA_VERSION } from './execution-schema.js';
import { openVerifiedShadowHistory } from './shadow-history-read.js';

const THREAD_FIELDS='id workspace_id session_id bridge_session_key title agent_type created_at updated_at history_count excerpt acp_session_id acp_supports_load agent_mode acp_launch_config_key'.split(' ');
const MESSAGE_FIELDS='id thread_id role content tool_call_json bridge_kind bridge_status timestamp kind seq'.split(' ');
const INT_FIELDS=new Set(['history_count','acp_supports_load','seq']);
const BATCH=100;
type Value=string|number|null;
type RawRow=Record<string,unknown>;
class HistoryImportValidationError extends Error {}
function numberValue(value:unknown):number {
 const n=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;
 if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw new HistoryImportValidationError('Unsupported legacy history integer.');
 return n;
}
function rawValues(row:RawRow,fields:string[]):Value[] {
 return fields.map(field=>{
  const value=row[field];
  if(value===null)return null;
  if(INT_FIELDS.has(field))return numberValue(value);
  if(!Buffer.isBuffer(value))throw new HistoryImportValidationError('Unsupported legacy history column type.');
  const text=decodeLegacyUtf8(value);
  if(field!=='content'&&text.includes('\0'))throw new HistoryImportValidationError('Unsupported NUL outside legacy message content.');
  return text;
 });
}
function normalizedValues(row:RawRow,fields:string[]):Value[] {
 return fields.map(field=>{
  if(field==='content'&&row.content_bytes!==null&&row.content_bytes!==undefined) {
   if(!Buffer.isBuffer(row.content_bytes)||row.content!=='')throw new HistoryImportValidationError('Invalid encoded legacy message content.');
   return decodeLegacyUtf8(row.content_bytes);
  }
  const value=row[field];
  if(value===null)return null;
  if(INT_FIELDS.has(field))return numberValue(value);
  if(typeof value!=='string')throw new HistoryImportValidationError('Unexpected normalized history column type.');
  return value;
 });
}
function compareRow(source:Value[],target:Value[],table:string,a:Hash,b:Hash) {
 const actual=JSON.stringify([table,source]),expected=JSON.stringify([table,target]);
 if(actual!==expected)throw new HistoryImportValidationError('Normalized history row checksum mismatch.');
 a.update(actual+'\n');b.update(expected+'\n');
}
async function count(c:PoolClient,sql:string,params:unknown[]=[]):Promise<number> {
 return numberValue((await c.query(sql,params)).rows[0].n);
}
export const LEGACY_HISTORY_STAGE_TABLES=['agent_tasks','approval_requests','audit_events','automation_monitor_runs','automation_monitors','budgets','channel_command_admissions','channel_message_admissions','core_execution_meta','cost_events','delivery_attempts','delivery_audit','delivery_outbox','execution_delivery_destinations','messages','model_providers','pg_identity_meta','pg_metering_tariffs','pg_run_metering','pg_schedule_definitions','pg_schedule_slots','platform_pairings','platform_thread_bindings','platform_users','run_final_results','run_spans','runs','runtime_config','thread_runtime_partials','thread_runtime_revisions','thread_submissions','threads','workspace_registry','workspace_security_settings'];
async function assertTargetFacts(c:PoolClient,allowHistory:boolean) {
 const meta=await c.query('SELECT id,version FROM core_execution_meta');
 if(meta.rows.length!==1||meta.rows[0].id!==1||meta.rows[0].version!==CORE_EXECUTION_SCHEMA_VERSION)
  throw new HistoryImportValidationError('Normalized history destination requires its exact schema version.');
 const allowed=new Set(allowHistory?['core_execution_meta','threads','messages']:['core_execution_meta']);
 for(const name of LEGACY_HISTORY_STAGE_TABLES.filter(name=>!allowed.has(name))) {
  if(await count(c,'SELECT count(*) AS n FROM '+name))throw new HistoryImportValidationError('Normalized history destination non-history business tables must be empty.');
 }
}
async function assertDestinationEmpty(c:PoolClient) {
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_history_import',0))");
 const tables=LEGACY_HISTORY_STAGE_TABLES;
 // Include every v10 relation, not only thread-bound tables: standalone
 // identity, scheduling, budgeting and configuration records also mean nonempty.
 const relations=await c.query<{relname:string;relkind:string}>("SELECT relname,relkind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p','f') ORDER BY relname");
 if(relations.rows.length!==tables.length||relations.rows.some((row,i)=>row.relkind!=='r'||row.relname!==tables[i]))
  throw new HistoryImportValidationError('Normalized history destination must be a dedicated known execution schema.');
 await c.query('SET LOCAL row_security=off');
 // Block ordinary application writes too, not merely another importer. Target
 // is a dedicated offline stage; these locks are held until the final reread.
 await c.query('LOCK TABLE '+tables.join(',')+' IN ACCESS EXCLUSIVE MODE');
 await assertTargetFacts(c,false);
}
function valueSlots(rows:number,fields:number) {
 return Array.from({length:rows},(_,r)=>'('+Array.from({length:fields},(_,c)=>'$'+(r*fields+c+1)).join(',')+')').join(',');
}
async function insertThread(c:PoolClient,raw:RawRow,a:Hash,b:Hash) {
 const values=rawValues(raw,THREAD_FIELDS),id=values[0];
 await c.query('INSERT INTO threads('+THREAD_FIELDS.join(',')+') VALUES '+valueSlots(1,THREAD_FIELDS.length),values);
 const found=await c.query('SELECT '+THREAD_FIELDS.join(',')+' FROM threads WHERE id=$1',[id]);
 if(found.rowCount!==1)throw new HistoryImportValidationError('Normalized history thread missing.');
 compareRow(values,normalizedValues(found.rows[0],THREAD_FIELDS),'threads',a,b);
 return {id,historyCount:numberValue(raw.history_count)};
}
async function insertMessages(c:PoolClient,raw:RawRow[],threadId:Value,a:Hash,b:Hash) {
 const rows=raw.map(row=>rawValues(row,MESSAGE_FIELDS));
 let nulMessages=0;
 const contentIndex=MESSAGE_FIELDS.indexOf('content');
 const data=rows.flatMap(row=>{
  const values=[...row];
  const content=values[contentIndex];
  if(typeof content!=='string')throw new HistoryImportValidationError('Missing legacy message content.');
  const bytes=content.includes('\0')?Buffer.from(content,'utf8'):null;
  if(bytes){values[contentIndex]='';nulMessages++;}
  return [...values,bytes];
 });
 await c.query('INSERT INTO messages('+MESSAGE_FIELDS.join(',')+',content_bytes) VALUES '+valueSlots(rows.length,MESSAGE_FIELDS.length+1),data);
 const first=rows[0][MESSAGE_FIELDS.indexOf('seq')],last=rows[rows.length-1][MESSAGE_FIELDS.indexOf('seq')];
 const found=await c.query('SELECT '+MESSAGE_FIELDS.join(',')+',content_bytes FROM messages WHERE thread_id=$1 AND seq BETWEEN $2 AND $3 ORDER BY seq',[threadId,first,last]);
 if(found.rowCount!==rows.length)throw new HistoryImportValidationError('Normalized history message count mismatch.');
 for(let i=0;i<rows.length;i++)compareRow(rows[i],normalizedValues(found.rows[i],MESSAGE_FIELDS),'messages',a,b);
 return nulMessages;
}
async function importThreadMessages(source:PoolClient,destination:PoolClient,schema:string,rawThread:RawRow,threadId:Value,a:Hash,b:Hash) {
 let cursor=-1,total=0,nulMessages=0;
 for(;;){
  const batch=(await source.query<RawRow>(
   'SELECT '+MESSAGE_FIELDS.join(',')+' FROM ONLY '+schema+'.messages WHERE thread_id=$1 AND seq>$2 ORDER BY seq LIMIT '+BATCH,[rawThread.id,cursor])).rows;
  if(!batch.length)break;
  nulMessages+=await insertMessages(destination,batch,threadId,a,b);
  total+=batch.length;cursor=numberValue(batch[batch.length-1].seq);
 }
 return {total,nulMessages};
}
function hashNormalizedRow(hash:Hash,table:string,row:RawRow,fields:string[]){
 hash.update(JSON.stringify([table,normalizedValues(row,fields)])+'\n');
}
async function digestThreadMessages(c:PoolClient,threadId:unknown,hash:Hash) {
 let cursor=-1,messages=0,nulMessages=0;
 for(;;){
  const batch=(await c.query<RawRow>(
   'SELECT '+MESSAGE_FIELDS.join(',')+',content_bytes FROM messages WHERE thread_id=$1 AND seq>$2 ORDER BY seq LIMIT '+BATCH,[threadId,cursor])).rows;
  if(!batch.length)break;
  for(const row of batch){hashNormalizedRow(hash,'messages',row,MESSAGE_FIELDS);if(row.content_bytes!==null)nulMessages++;}
  messages+=batch.length;cursor=numberValue(batch[batch.length-1].seq);
 }
 return {messages,nulMessages};
}
/** Full final normalized read in the caller's snapshot/locked transaction. */
export async function normalizedHistoryDigestIn(c:PoolClient) {
 const hash=createHash('sha256');
 let cursor:Buffer|null=null,threads=0,messages=0,nulMessages=0;
 for(;;){
  const batch:RawRow[]=(await c.query<RawRow>(
   "SELECT "+THREAD_FIELDS.join(',')+" FROM threads WHERE ($1::bytea IS NULL OR convert_to(id,'UTF8')>$1) ORDER BY convert_to(id,'UTF8') LIMIT "+BATCH,[cursor])).rows;
  if(!batch.length)break;
  for(const row of batch){
   hashNormalizedRow(hash,'threads',row,THREAD_FIELDS);
   const read=await digestThreadMessages(c,row.id,hash);
   if(read.messages!==numberValue(row.history_count))throw new HistoryImportValidationError('Normalized final history count mismatch.');
   threads++;messages+=read.messages;nulMessages+=read.nulMessages;
  }
  cursor=Buffer.from(String(batch[batch.length-1].id),'utf8');
 }
 return {threads,messages,nulMessages,digest:hash.digest('hex')};
}
async function transfer(source:PoolClient,destination:PoolClient,schema:string) {
 await assertDestinationEmpty(destination);
 const sourceHash=createHash('sha256'),targetHash=createHash('sha256');
 const expected=await count(source,'SELECT count(*) AS n FROM ONLY '+schema+'.threads');
 const totalMessages=await count(source,'SELECT count(*) AS n FROM ONLY '+schema+'.messages');
 const orphans=await count(source,'SELECT count(*) AS n FROM ONLY '+schema+'.messages m WHERE NOT EXISTS (SELECT 1 FROM ONLY '+schema+'.threads t WHERE t.id=m.thread_id)');
 let cursor:unknown=null,threads=0,messages=0,nulMessages=0;
 for(;;){
  const batch=(await source.query<RawRow>('SELECT '+THREAD_FIELDS.join(',')+' FROM ONLY '+schema+'.threads WHERE ($1::bytea IS NULL OR id>$1) ORDER BY id LIMIT '+BATCH,[cursor])).rows;
  if(!batch.length)break;
  for(const row of batch){
   const target=await insertThread(destination,row,sourceHash,targetHash);
   const imported=await importThreadMessages(source,destination,schema,row,target.id,sourceHash,targetHash);
   if(imported.total!==target.historyCount)throw new HistoryImportValidationError('Legacy history count does not match attached messages.');
   threads++;messages+=imported.total;nulMessages+=imported.nulMessages;
  }
  cursor=batch[batch.length-1].id;
 }
 if(threads!==expected||messages+orphans!==totalMessages||threads!==await count(destination,'SELECT count(*) AS n FROM threads')||messages!==await count(destination,'SELECT count(*) AS n FROM messages'))
  throw new HistoryImportValidationError('Normalized history total count mismatch.');
 // Flush deferred constraint triggers before the final verification: they
 // may otherwise change history or create unrelated facts at COMMIT.
 await destination.query('SET CONSTRAINTS ALL IMMEDIATE');
 await assertTargetFacts(destination,true);
 const sourceDigest=sourceHash.digest('hex');
 const immediateDigest=targetHash.digest('hex');
 // A later trigger may have changed an already verified row. Independently
 // reread the final tables while their locks are held, and compare the full digest.
 const final=await normalizedHistoryDigestIn(destination);
 if(sourceDigest!==immediateDigest||sourceDigest!==final.digest||threads!==final.threads||messages!==final.messages||nulMessages!==final.nulMessages)
  throw new HistoryImportValidationError('Normalized history final digest mismatch.');
 return {threads,messages,orphans,nulMessages,sourceDigest,targetDigest:final.digest};
}
/**
 * Offline stage-only normalized data copy. The read-verified source remains
 * untouched including orphan rows. No runs, pending intents, effects, runtime
 * sessions or production routing are started. All destination rows/hashes are
 * verified in one transaction before committing.
 */
async function performNormalizedLegacyHistoryImport(sourceFile:string,targetFile:string) {
 const cfg=await readCorePgConfig(targetFile);
 const db=cfg.pool.database;
 if(!cfg.schema.startsWith('core_legacy_history_')||typeof db!=='string'||(db!=='agentdock_lab'&&!/^agentdock_[a-z0-9_]{1,40}_stage$/.test(db)))
  throw new HistoryImportValidationError('Normalized history import requires an isolated lab or staging destination.');
 const {pool,schema}=await openVerifiedShadowHistory(sourceFile).catch(()=>{throw new HistoryImportValidationError('Source archive must have a verified read-only role.');});
 try {
  const source=await pool.connect();
  try {
   await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   // With a least-privileged reader, row_security=off causes PostgreSQL to
   // error rather than silently omit rows affected by a policy.
   await source.query('SET LOCAL row_security=off');
   await source.query('LOCK TABLE ONLY '+schema+'.threads, ONLY '+schema+'.messages IN ACCESS SHARE MODE');
   const target=await PgExecutionStore.open(targetFile,{identity:cfg.identity,user:cfg.user});
   try {return await target.transaction(c=>transfer(source,c,schema));}
   finally {await target.close();}
  }finally{
   try{await source.query('ROLLBACK');}finally{source.release();}
  }
 }finally{await pool.end();}
}

export async function importNormalizedLegacyHistory(sourceFile:string,targetFile:string) {
 try{return await performNormalizedLegacyHistoryImport(sourceFile,targetFile);}
 catch(error){
  // Do not pass through PG constraint DETAIL, query parameters or arbitrary
  // trigger messages; they can contain archived user data.
  if(error instanceof HistoryImportValidationError)throw new Error(error.message);
  if(error&&typeof error==='object'&&'code' in error&&error.code==='42501')
   throw Error('Normalized history row-level security or database authorization refused.');
  throw Error('Normalized history database operation failed; verify the isolated destination before retry.');
 }
}
