import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { decodeLegacyUtf8, PgExecutionStore } from './execution-store.js';
import { readCorePgConfig } from './core-config.js';
import { CORE_EXECUTION_SCHEMA_VERSION } from './execution-schema.js';
import { initializeCompatibilityLedgerIn } from './acp-message-admission-port.js';
import { LEGACY_HISTORY_STAGE_TABLES, normalizedHistoryDigestIn } from './normalized-legacy-history-import.js';
import { assertExecutionArchiveReader, normalizedExecutionDigestIn, openExecutionArchive, type ExecutionArchiveLineage } from './normalized-legacy-execution-import.js';

const fields='id thread_id request_id operation_kind runtime_type run_id message_id task_id digest payload_json status result_json error created_at updated_at'.split(' ');
const optional=new Set(['message_id','task_id','result_json','error']);
const inert=new Set(['completed','failed','interrupted','unknown']);
const tables=['runs','agent_tasks','run_final_results','thread_runtime_revisions'];
const executionManifest=['legacy_execution_import_exclusions','legacy_execution_import_manifest'];
interface ReceiptLineage extends ExecutionArchiveLineage {acceptedExecutionSha256:string;receiptFactsSha256:string}
type Fact=Record<string,string|null>;
class ReceiptError extends Error {}
function assertLineage(v:ReceiptLineage){
 if(!v||![v.snapshotSha256,v.normalizedHistorySha256,v.archiveFactsSha256,v.acceptedExecutionSha256,v.receiptFactsSha256].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)))throw new ReceiptError('Trusted receipt snapshot lineage is required.');
}
function normalized(row:Record<string,unknown>,source:boolean):Fact {
 return Object.fromEntries(fields.map(f=>{
  const v=row[f];if(v===null&&optional.has(f))return [f,null];
  if(source&&!Buffer.isBuffer(v))throw new ReceiptError('Malformed raw receipt column.');
  const t=source?decodeLegacyUtf8(v as Buffer):v;
  if(typeof t!=='string'||t.includes('\0')||(!optional.has(f)&&!t))throw new ReceiptError('Malformed historical receipt column.');
  return [f,t];
 }));
}
function digest(rows:Fact[]){
 const hash=createHash('sha256');for(const row of rows)hash.update(JSON.stringify(['thread_submissions',fields.map(f=>row[f])])+'\n');
 return hash.digest('hex');
}
async function assertEmptyOthers(c:PoolClient){
 const allowed=new Set(['threads','messages','core_execution_meta',...tables]);
 for(const t of LEGACY_HISTORY_STAGE_TABLES.filter(t=>!allowed.has(t)))if((await c.query('SELECT EXISTS(SELECT 1 FROM '+t+' LIMIT 1) AS present')).rows[0].present)throw new ReceiptError('Unrelated business facts in receipt stage.');
}
async function manifest(c:PoolClient){
 return JSON.stringify({execution:(await c.query('SELECT * FROM legacy_execution_import_manifest ORDER BY id')).rows,exclusions:(await c.query('SELECT * FROM legacy_execution_import_exclusions ORDER BY relation,source_key')).rows});
}
async function assertStage(c:PoolClient,lineage:ReceiptLineage){
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_history_import',0))");
 await c.query('SET LOCAL row_security=off');
 const expected=[...LEGACY_HISTORY_STAGE_TABLES,...executionManifest].sort();
 const actual=(await c.query("SELECT relname,relkind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p','f') ORDER BY relname")).rows;
 if(actual.length!==expected.length||actual.some((r,i)=>r.relname!==expected[i]||r.relkind!=='r'))throw new ReceiptError('Receipt stage already imported or not isolated.');
 await c.query('LOCK TABLE '+expected.join(',')+' IN ACCESS EXCLUSIVE MODE');
 const meta=(await c.query('SELECT id,version FROM core_execution_meta')).rows;
 if(meta.length!==1||meta[0].id!==1||meta[0].version!==CORE_EXECUTION_SCHEMA_VERSION)throw new ReceiptError('Receipt stage schema version mismatch.');
 const rows=(await c.query('SELECT * FROM legacy_execution_import_manifest')).rows;
 if(rows.length!==1||rows[0].snapshot_sha256!==lineage.snapshotSha256||rows[0].archive_facts_digest!==lineage.archiveFactsSha256||rows[0].history_digest!==lineage.normalizedHistorySha256||rows[0].source_digest!==lineage.acceptedExecutionSha256)throw new ReceiptError('Receipt stage lineage mismatch.');
 await verifyFacts(c,lineage);await assertEmptyOthers(c);
}
async function verifyFacts(c:PoolClient,lineage:ReceiptLineage){
 if((await normalizedHistoryDigestIn(c)).digest!==lineage.normalizedHistorySha256||await normalizedExecutionDigestIn(c)!==lineage.acceptedExecutionSha256)throw new ReceiptError('Receipt stage history or execution digest mismatch.');
}
function parseJson(v:string|null){
 if(v===null)return null;
 try{return JSON.parse(v);}catch{throw new ReceiptError('Malformed historical receipt JSON.');}
}
async function verifyMessageTask(c:PoolClient,row:Fact,action:boolean){
 if(!action&&(!row.message_id||!row.task_id))throw new ReceiptError('Historical message receipt missing references.');
 if(row.message_id){
  const message=(await c.query('SELECT role FROM messages WHERE id=$1 AND thread_id=$2',[row.message_id,row.thread_id])).rows[0];
  if(!message||message.role!=='user')throw new ReceiptError('Historical receipt user message mismatch.');
 }
 if(row.task_id){
  const task=(await c.query('SELECT runtime_id FROM agent_tasks WHERE id=$1 AND thread_id=$2 AND run_id=$3',[row.task_id,row.thread_id,row.run_id])).rows[0];
  if(!task||(!action&&task.runtime_id!==row.runtime_type))throw new ReceiptError('Historical receipt Task reference or runtime mismatch.');
 }
}
async function verifyReference(c:PoolClient,row:Fact){
 if(!inert.has(String(row.status))||!['message','action'].includes(String(row.operation_kind))||row.runtime_type==='pi-durable')throw new ReceiptError('Nonhistorical compatibility receipt cannot be imported.');
 const payload=parseJson(row.payload_json);parseJson(row.result_json);
 const action=row.operation_kind==='action';
 const runId=action&&typeof payload?.targetRunId==='string'?payload.targetRunId:row.run_id;
 const run=(await c.query('SELECT status FROM runs WHERE id=$1 AND thread_id=$2',[runId,row.thread_id])).rows[0];
 if(!run||(!action&&run.status!==(row.status==='unknown'?'interrupted':row.status)))throw new ReceiptError('Historical receipt Run scope or outcome mismatch.');
 await verifyMessageTask(c,row,action);
}
async function verifyReceiptManifest(c:PoolClient,lineage:ReceiptLineage,sourceDigest:string,count:number,unknown:number,actions:number){
 const ledgerMeta=(await c.query('SELECT id,version FROM compat_admission_meta')).rows;
 const receiptManifest=(await c.query('SELECT * FROM legacy_receipt_import_manifest')).rows;
 if(ledgerMeta.length!==1||ledgerMeta[0].id!==1||ledgerMeta[0].version!==3||receiptManifest.length!==1)throw new ReceiptError('Receipt ledger metadata mismatch.');
 const m=receiptManifest[0];
 if(m.snapshot_sha256!==lineage.snapshotSha256||m.receipt_digest!==sourceDigest||m.receipt_count!==count||m.unknown_count!==unknown||m.action_count!==actions)throw new ReceiptError('Receipt import manifest mismatch.');
}
/** Under exclusive staging locks, prove the full compatibility ledger is the
 * original inert import, not a newly claimed or mutated execution receipt. */
export async function verifyInertHistoricalCompatibilityIn(c:PoolClient,snapshot:string){
 const exists=(await c.query("SELECT to_regclass('legacy_receipt_import_manifest') AS manifest")).rows[0]?.manifest;
 if(!exists)throw new ReceiptError('Unresolved compatibility receipts lack historical import provenance.');
 const m=(await c.query('SELECT * FROM legacy_receipt_import_manifest WHERE id=1')).rows[0];
 const result=(await c.query("SELECT "+fields.join(',')+",claim_epoch,claim_token,lease_until FROM compat_submissions ORDER BY convert_to(id,'UTF8') LIMIT 10001")).rows;
 if(!m||m.snapshot_sha256!==snapshot||result.length>10000||result.length!==m.receipt_count||result.some(r=>!inert.has(r.status)||r.claim_epoch!=='0'||r.claim_token!==null||r.lease_until!==null)||Number((await c.query('SELECT count(*) AS n FROM compat_task_audit')).rows[0].n)!==0)throw new ReceiptError('Unresolved compatibility receipts are not an inert historical ledger.');
 const facts=result.map(row=>normalized(row,false)),unknown=facts.filter(r=>r.status==='unknown').length,actions=facts.filter(r=>r.operation_kind==='action').length;
 if(unknown!==m.unknown_count||actions!==m.action_count||digest(facts)!==m.receipt_digest)throw new ReceiptError('Historical compatibility ledger digest mismatch.');
}
async function copyReceipts(c:PoolClient,rows:Fact[],lineage:ReceiptLineage,sourceDigest:string){
 await assertStage(c,lineage);const baseline=await manifest(c);
 await initializeCompatibilityLedgerIn(c);
 for(const row of rows){
  await verifyReference(c,row);
  await c.query('INSERT INTO compat_submissions('+fields.join(',')+') VALUES('+fields.map((_,i)=>'$'+(i+1)).join(',')+')',fields.map(k=>row[k]));
 }
 const unknown=rows.filter(r=>r.status==='unknown').length,actions=rows.filter(r=>r.operation_kind==='action').length;
 await c.query('CREATE TABLE legacy_receipt_import_manifest(id integer PRIMARY KEY CHECK(id=1),snapshot_sha256 text NOT NULL,receipt_digest text NOT NULL,receipt_count integer NOT NULL,unknown_count integer NOT NULL,action_count integer NOT NULL)');
 await c.query('INSERT INTO legacy_receipt_import_manifest VALUES(1,$1,$2,$3,$4,$5)',[lineage.snapshotSha256,sourceDigest,rows.length,unknown,actions]);
 await c.query('SET CONSTRAINTS ALL IMMEDIATE');
 await verifyFacts(c,lineage);await assertEmptyOthers(c);
 if(await manifest(c)!==baseline)throw new ReceiptError('Execution manifest changed during receipt import.');
 const result=(await c.query("SELECT "+fields.join(',')+",claim_epoch,claim_token,lease_until FROM compat_submissions ORDER BY convert_to(id,'UTF8')")).rows;
 if(result.some(r=>r.claim_epoch!=='0'||r.claim_token!==null||r.lease_until!==null)||Number((await c.query('SELECT count(*) AS n FROM compat_task_audit')).rows[0].n)!==0)throw new ReceiptError('Historical receipt triggered an execution effect.');
 const targetDigest=digest(result.map(row=>normalized(row,false)));
 if(targetDigest!==sourceDigest||result.length!==rows.length)throw new ReceiptError('Historical receipt final digest mismatch.');
 await verifyReceiptManifest(c,lineage,sourceDigest,rows.length,unknown,actions);
 return {count:rows.length,unknown,actions,sourceDigest,targetDigest};
}
async function perform(sourceFile:string,targetFile:string,lineage:ReceiptLineage){
 assertLineage(lineage);const cfg=await readCorePgConfig(targetFile),db=cfg.pool.database;
 if(!cfg.schema.startsWith('core_legacy_history_')||(db!=='agentdock_lab'&&!/^agentdock_[a-z0-9_]{1,40}_stage$/.test(String(db))))throw new ReceiptError('Receipt import requires isolated staging database.');
 const {pool,schema}=await openExecutionArchive(sourceFile);
 try{
  const reader=await pool.connect();
  try{
   await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await reader.query('SET LOCAL row_security=off');
   await assertExecutionArchiveReader(reader,schema,['thread_submissions']);
   await reader.query('LOCK TABLE ONLY '+schema+'.thread_submissions IN ACCESS SHARE MODE');
   const raw=(await reader.query('SELECT '+fields.join(',')+' FROM ONLY '+schema+'.thread_submissions ORDER BY id LIMIT 10001')).rows;
   if(raw.length>10000)throw new ReceiptError('Receipt archive above bounded import size.');
   const rows=raw.map(row=>normalized(row,true)),sourceDigest=digest(rows);
   if(sourceDigest!==lineage.receiptFactsSha256)throw new ReceiptError('Receipt archive digest mismatch against trusted snapshot.');
   const target=await PgExecutionStore.open(targetFile,{identity:cfg.identity,user:cfg.user});
   try{return await target.transaction(c=>copyReceipts(c,rows,lineage,sourceDigest));}finally{await target.close();}
  }finally{try{await reader.query('ROLLBACK');}finally{reader.release();}}
 }finally{await pool.end();}
}
export async function importNormalizedLegacyReceipts(sourceFile:string,targetFile:string,lineage:ReceiptLineage){
 try{return await perform(sourceFile,targetFile,lineage);}catch(e){if(e instanceof ReceiptError)throw Error(e.message);throw Error('Normalized legacy receipt database operation failed; verify isolated stage before retry.');}
}
