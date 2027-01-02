import { createHash, type Hash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { readCorePgConfig } from './core-config.js';
import { decodeLegacyUtf8, PgExecutionStore } from './execution-store.js';
import { openVerifiedShadowHistory } from './shadow-history-read.js';

const THREAD_FIELDS='id workspace_id session_id bridge_session_key title agent_type created_at updated_at history_count excerpt acp_session_id acp_supports_load agent_mode acp_launch_config_key'.split(' ');
const MESSAGE_FIELDS='id thread_id role content tool_call_json bridge_kind bridge_status timestamp kind seq'.split(' ');
const INT_FIELDS=new Set(['history_count','acp_supports_load','seq']);
const BATCH=100;
type Value=string|number|null;
type RawRow=Record<string,unknown>;
function numberValue(value:unknown):number {
 const n=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;
 if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw Error('Unsupported legacy history integer.');
 return n;
}
function rawValues(row:RawRow,fields:string[]):Value[] {
 return fields.map(field=>{
  const value=row[field];
  if(value===null)return null;
  if(INT_FIELDS.has(field))return numberValue(value);
  if(!Buffer.isBuffer(value))throw Error('Unsupported legacy history column type.');
  const text=decodeLegacyUtf8(value);
  if(field!=='content'&&text.includes('\0'))throw Error('Unsupported NUL outside legacy message content.');
  return text;
 });
}
function normalizedValues(row:RawRow,fields:string[]):Value[] {
 return fields.map(field=>{
  if(field==='content'&&row.content_bytes!==null&&row.content_bytes!==undefined) {
   if(!Buffer.isBuffer(row.content_bytes)||row.content!=='')throw Error('Invalid encoded legacy message content.');
   return decodeLegacyUtf8(row.content_bytes);
  }
  const value=row[field];
  if(value===null)return null;
  if(INT_FIELDS.has(field))return numberValue(value);
  if(typeof value!=='string')throw Error('Unexpected normalized history column type.');
  return value;
 });
}
function compareRow(source:Value[],target:Value[],table:string,a:Hash,b:Hash) {
 const actual=JSON.stringify([table,source]),expected=JSON.stringify([table,target]);
 if(actual!==expected)throw Error('Normalized history row checksum mismatch.');
 a.update(actual+'\n');b.update(expected+'\n');
}
async function count(c:PoolClient,sql:string,params:unknown[]=[]):Promise<number> {
 return numberValue((await c.query(sql,params)).rows[0].n);
}
async function assertDestinationEmpty(c:PoolClient) {
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_history_import',0))");
 for(const name of ['threads','messages','runs','agent_tasks','thread_submissions','run_final_results','thread_runtime_partials','thread_runtime_revisions','approval_requests','delivery_outbox','platform_thread_bindings']) {
  if(await count(c,'SELECT count(*) AS n FROM '+name))throw Error('Normalized history destination must be empty.');
 }
 if((await c.query("SELECT to_regclass('compat_submissions') AS name")).rows[0].name)throw Error('Normalized history target cannot contain a compatibility execution ledger.');
}
function valueSlots(rows:number,fields:number) {
 return Array.from({length:rows},(_,r)=>'('+Array.from({length:fields},(_,c)=>'$'+(r*fields+c+1)).join(',')+')').join(',');
}
async function insertThread(c:PoolClient,raw:RawRow,a:Hash,b:Hash) {
 const values=rawValues(raw,THREAD_FIELDS),id=values[0];
 await c.query('INSERT INTO threads('+THREAD_FIELDS.join(',')+') VALUES '+valueSlots(1,THREAD_FIELDS.length),values);
 const found=await c.query('SELECT '+THREAD_FIELDS.join(',')+' FROM threads WHERE id=$1',[id]);
 if(found.rowCount!==1)throw Error('Normalized history thread missing.');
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
  if(typeof content!=='string')throw Error('Missing legacy message content.');
  const bytes=content.includes('\0')?Buffer.from(content,'utf8'):null;
  if(bytes){values[contentIndex]='';nulMessages++;}
  return [...values,bytes];
 });
 await c.query('INSERT INTO messages('+MESSAGE_FIELDS.join(',')+',content_bytes) VALUES '+valueSlots(rows.length,MESSAGE_FIELDS.length+1),data);
 const first=rows[0][MESSAGE_FIELDS.indexOf('seq')],last=rows[rows.length-1][MESSAGE_FIELDS.indexOf('seq')];
 const found=await c.query('SELECT '+MESSAGE_FIELDS.join(',')+',content_bytes FROM messages WHERE thread_id=$1 AND seq BETWEEN $2 AND $3 ORDER BY seq',[threadId,first,last]);
 if(found.rowCount!==rows.length)throw Error('Normalized history message count mismatch.');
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
   if(imported.total!==target.historyCount)throw Error('Legacy history count does not match attached messages.');
   threads++;messages+=imported.total;nulMessages+=imported.nulMessages;
  }
  cursor=batch[batch.length-1].id;
 }
 if(threads!==expected||messages+orphans!==totalMessages||threads!==await count(destination,'SELECT count(*) AS n FROM threads')||messages!==await count(destination,'SELECT count(*) AS n FROM messages'))
  throw Error('Normalized history total count mismatch.');
 return {threads,messages,orphans,nulMessages,sourceDigest:sourceHash.digest('hex'),targetDigest:targetHash.digest('hex')};
}
/**
 * Offline stage-only normalized data copy. The read-verified source remains
 * untouched including orphan rows. No runs, pending intents, effects, runtime
 * sessions or production routing are started. All destination rows/hashes are
 * verified in one transaction before committing.
 */
export async function importNormalizedLegacyHistory(sourceFile:string,targetFile:string) {
 const cfg=await readCorePgConfig(targetFile);
 const db=cfg.pool.database;
 if(!cfg.schema.startsWith('core_legacy_history_')||typeof db!=='string'||(db!=='agentdock_lab'&&!/^agentdock_[a-z0-9_]{1,40}_stage$/.test(db)))
  throw Error('Normalized history import requires an isolated lab or staging destination.');
 const {pool,schema}=await openVerifiedShadowHistory(sourceFile);
 try {
  const source=await pool.connect();
  try {
   await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const target=await PgExecutionStore.open(targetFile,{identity:cfg.identity,user:cfg.user});
   try {return await target.transaction(c=>transfer(source,c,schema));}
   finally {await target.close();}
  }finally{
   try{await source.query('ROLLBACK');}finally{source.release();}
  }
 }finally{await pool.end();}
}
