import { createHash } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { readCorePgConfig } from './core-config.js';
import { decodeLegacyUtf8, PgExecutionStore } from './execution-store.js';
import { CORE_EXECUTION_SCHEMA_VERSION } from './execution-schema.js';
import { LEGACY_HISTORY_STAGE_TABLES, normalizedHistoryDigestIn } from './normalized-legacy-history-import.js';
import { privateShadowFile } from './shadow-history-read.js';

const DEFINITIONS={
 runs:{ key:'id', fields:'id thread_id status started_at updated_at'},
 agent_tasks:{key:'id',fields:'id workspace_id device_id runtime_id thread_id run_id title prompt status created_at updated_at queued_at started_at completed_at summary error timeline_json logs_json artifacts_json approval_ids_json metadata_json'},
 run_final_results:{key:'run_id',fields:'run_id thread_id content message_id updated_at'},
 thread_runtime_revisions:{key:'thread_id',fields:'thread_id revision'},
} as const;
type Table=keyof typeof DEFINITIONS;
type Value=string|number|null;
type Fact=Record<string,Value>;
type Counts=Record<Table,number>;
/** Trusted offline checkpoint of the same frozen source snapshot, computed
 * independently before import. Never construct this from the live destination. */
export type ExecutionArchiveLineage={
 snapshotSha256:string;normalizedHistorySha256:string;archiveFactsSha256:string;
};
function validateLineage(lineage:ExecutionArchiveLineage){
 if(!lineage||![lineage.snapshotSha256,lineage.normalizedHistorySha256,lineage.archiveFactsSha256].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)))
  throw new ExecutionImportError('Execution import requires a trusted snapshot lineage checkpoint.');
}
type Exclusion={relation:Table;sourceKey:string;reason:string};
const tables=Object.keys(DEFINITIONS) as Table[];
const terminalRun=new Set(['completed','failed','interrupted']);
const terminalTask:Record<string,string>={completed:'completed',failed:'failed',interrupted:'cancelled'};
const limit=10000;
class ExecutionImportError extends Error {}
function identifier(value:unknown):value is string{return typeof value==='string'&&/^[a-z_][a-z0-9_]{0,62}$/.test(value);}
function stageDatabase(value:unknown):value is string{return typeof value==='string'&&/^agentdock_[a-z0-9_]{1,40}_stage$/.test(value);}
export async function openExecutionArchive(file:string) {
 const d=await privateShadowFile(file);
 if(!stageDatabase(d.database)||!identifier(d.user)||typeof d.schema!=='string'||!/^shadow_execution_[a-z0-9_]{1,40}$/.test(d.schema))
  throw new ExecutionImportError('Requires a private execution staging archive.');
 if((d.host!=='127.0.0.1'&&d.host!=='::1')||typeof d.port!=='number'||!Number.isInteger(d.port)||d.port<1||d.port>65535||typeof d.password!=='string'||!d.password)
  throw new ExecutionImportError('Requires a local execution archive configuration.');
 const schema=d.schema;
 const pool=new Pool({host:d.host,port:d.port,database:d.database,user:d.user,password:d.password,
  max:2,connectionTimeoutMillis:5000,statement_timeout:30000,options:'-c search_path='+schema+' -c default_transaction_read_only=on'});
 pool.on('error',()=>{});
 return {pool,schema};
}
export async function assertExecutionArchiveReader(c:PoolClient,schema:string,relations:readonly string[]=tables) {
 const who=(await c.query(`SELECT current_schema() AS schema,
 current_setting('default_transaction_read_only')='on' AS ro,
 NOT(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=pg_roles.oid) AS least,
 has_schema_privilege(current_user,$1,'USAGE') AND NOT has_schema_privilege(current_user,$1,'CREATE') AS schema_ro
 FROM pg_roles WHERE rolname=current_user`,[schema])).rows[0];
 if(!who||who.schema!==schema||!who.ro||!who.least||!who.schema_ro)throw new ExecutionImportError('Execution archive requires a read-only least-privilege role.');
 for(const table of relations){
  const row=(await c.query(`SELECT c.relkind,
   NOT EXISTS(SELECT 1 FROM pg_inherits h WHERE c.oid=h.inhrelid OR c.oid=h.inhparent) AS ordinary,
   has_table_privilege(current_user,c.oid,'SELECT') AND NOT has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   AND NOT has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE,REFERENCES') AS ro
   FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname=$1 AND c.relname=$2`,[schema,table])).rows[0];
  if(!row||row.relkind!=='r'||!row.ordinary||!row.ro)throw new ExecutionImportError('Execution archive requires ordinary read-only tables.');
 }
}
function fields(table:Table){return DEFINITIONS[table].fields.split(' ');}
function valueNumber(value:unknown):number{
 const n=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;
 if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw new ExecutionImportError('Invalid execution archive revision.');
 return n;
}
function value(field:string,raw:unknown,source:boolean):Value{
 if(raw===null)return null;
 if(field==='revision')return valueNumber(raw);
 if(source&&!Buffer.isBuffer(raw))throw new ExecutionImportError('Invalid raw archive column type.');
 const decoded=source?decodeLegacyUtf8(raw as Buffer):raw;
 if(typeof decoded!=='string'||decoded.includes('\0'))throw new ExecutionImportError('Invalid legacy execution text column.');
 return decoded;
}
function normalized(table:Table,row:Record<string,unknown>,source:boolean):Fact{
 return Object.fromEntries(fields(table).map(field=>[field,value(field,row[field],source)]));
}
function key(table:Table,row:Fact):string{
 const id=row[DEFINITIONS[table].key];
 if(typeof id!=='string'||!id)throw new ExecutionImportError('Invalid execution archive identity.');
 return id;
}
async function readSource(c:PoolClient,schema:string,table:Table) {
 const rows=(await c.query('SELECT '+DEFINITIONS[table].fields.replaceAll(' ',',')+' FROM ONLY '+schema+'.'+table+' ORDER BY '+DEFINITIONS[table].key+' LIMIT '+(limit+1))).rows;
 if(rows.length>limit)throw new ExecutionImportError('Execution archive exceeds bounded stage import limits.');
 const facts=rows.map(row=>normalized(table,row,true));
 const keys=new Set(facts.map(row=>key(table,row)));
 if(keys.size!==facts.length)throw new ExecutionImportError('Duplicate execution archive identity.');
 return facts;
}
async function assertTarget(c:PoolClient) {
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_history_import',0))");
 await c.query('SET LOCAL row_security=off');
 const found=(await c.query<{relname:string;relkind:string}>("SELECT relname,relkind FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p','f') ORDER BY relname")).rows;
 if(found.length!==LEGACY_HISTORY_STAGE_TABLES.length||found.some((row,i)=>row.relkind!=='r'||row.relname!==LEGACY_HISTORY_STAGE_TABLES[i]))
  throw new ExecutionImportError('Execution stage already imported or not an exact isolated history schema.');
 await c.query('LOCK TABLE '+LEGACY_HISTORY_STAGE_TABLES.join(',')+' IN ACCESS EXCLUSIVE MODE');
 const meta=(await c.query('SELECT id,version FROM core_execution_meta')).rows;
 if(meta.length!==1||meta[0].id!==1||meta[0].version!==CORE_EXECUTION_SCHEMA_VERSION)throw new ExecutionImportError('Execution stage schema version mismatch.');
 await assertEmptyOthers(c,['threads','messages','core_execution_meta']);
}
async function assertEmptyOthers(c:PoolClient,allowed:string[]) {
 for(const table of LEGACY_HISTORY_STAGE_TABLES.filter(t=>!allowed.includes(t))){
  if((await c.query('SELECT EXISTS(SELECT 1 FROM '+table+' LIMIT 1) AS exists')).rows[0].exists)
   throw new ExecutionImportError('Execution stage must contain no executable or unrelated business facts.');
 }
}
async function insert(c:PoolClient,table:Table,row:Fact) {
 const f=fields(table);
 await c.query('INSERT INTO '+table+'('+f.join(',')+') VALUES ('+f.map((_,i)=>'$'+(i+1)).join(',')+')',f.map(k=>row[k]));
}
type ThreadInfo={workspace_id:string;agent_type:string};
type DecisionContext={threads:Map<string,ThreadInfo>;runs:Map<string,Fact>;messages:Map<string,Fact>};
function rejectRun(row:Fact,ctx:DecisionContext) {
 if(!ctx.threads.has(String(row.thread_id)))return 'unmatched_thread';
 if(!terminalRun.has(String(row.status)))return 'nonterminal_run';
 return undefined;
}
function rejectTask(row:Fact,ctx:DecisionContext) {
 const run=ctx.runs.get(String(row.run_id)),thread=ctx.threads.get(String(row.thread_id));
 if(!run||!thread||run.thread_id!==row.thread_id)return 'unmapped_run_or_thread';
 if(thread.workspace_id!==row.workspace_id)return 'workspace_scope_mismatch';
 if(terminalTask[String(run.status)]!==row.status)return 'terminal_status_mismatch';
 return undefined;
}
function rejectFinal(row:Fact,ctx:DecisionContext) {
 const run=ctx.runs.get(String(row.run_id)),message=ctx.messages.get(String(row.message_id));
 if(!run||run.thread_id!==row.thread_id||run.status!=='completed')return 'unmapped_completed_run';
 if(!message||message.thread_id!==row.thread_id||message.role!=='assistant'||message.kind!=='final'||message.content!==row.content)return 'final_message_mismatch';
 return undefined;
}
function reason(table:Table,row:Fact,ctx:DecisionContext){
 switch(table){
 case 'runs':return rejectRun(row,ctx);
 case 'agent_tasks':return rejectTask(row,ctx);
 case 'run_final_results':return rejectFinal(row,ctx);
 default:return ctx.threads.has(String(row.thread_id))?undefined:'unmatched_thread';
 }
}
function digestRows(rows:Record<Table,Fact[]>) {
 const hash=createHash('sha256');
 for(const table of tables)for(const row of rows[table])hash.update(JSON.stringify([table,fields(table).map(k=>row[k])])+'\n');
 return hash.digest('hex');
}
function blankCounts():Counts{return {runs:0,agent_tasks:0,run_final_results:0,thread_runtime_revisions:0};}
function blankFacts():Record<Table,Fact[]>{return {runs:[],agent_tasks:[],run_final_results:[],thread_runtime_revisions:[]};}
async function finalMessages(c:PoolClient,ids:string[]) {
 const rows=(await c.query("SELECT id,thread_id,role,kind,content,content_bytes FROM messages WHERE id=ANY($1::text[])",[ids])).rows;
 return new Map<string,Fact>(rows.map(row=>[row.id,{id:row.id,thread_id:row.thread_id,role:row.role,kind:row.kind,content:row.content_bytes===null?row.content:decodeLegacyUtf8(row.content_bytes)}]));
}
async function insertedFacts(c:PoolClient) {
 const facts=blankFacts();
 for(const table of tables){
  const rows=(await c.query('SELECT '+fields(table).join(',')+' FROM '+table+" ORDER BY convert_to("+DEFINITIONS[table].key+",'UTF8')")).rows;
  facts[table]=rows.map(row=>normalized(table,row,false));
 }
 return facts;
}
export async function normalizedExecutionDigestIn(c:PoolClient){return digestRows(await insertedFacts(c));}
async function applyFacts(source:Record<Table,Fact[]>,c:PoolClient) {
 const imported=blankCounts(),excluded=blankCounts(),accepted=blankFacts(),exclusions:Exclusion[]=[];
 const threads=new Map<string,ThreadInfo>((await c.query('SELECT id,workspace_id,agent_type FROM threads')).rows.map(row=>[row.id,row]));
 const ctx:DecisionContext={threads,runs:new Map(),messages:await finalMessages(c,source.run_final_results.map(row=>String(row.message_id)))};
 for(const table of tables)for(const row of source[table]){
  const why=reason(table,row,ctx);
  if(why){excluded[table]++;exclusions.push({relation:table,sourceKey:key(table,row),reason:why});continue;}
  await insert(c,table,row);accepted[table].push(row);imported[table]++;
  if(table==='runs')ctx.runs.set(key(table,row),row);
 }
 return {imported,excluded,accepted,exclusions};
}
async function verifyManifest(c:PoolClient,lineage:ExecutionArchiveLineage,archiveFactsDigest:string,sourceDigest:string,sourceCounts:Record<string,number>,imported:Counts,excluded:Counts) {
 const manifest=(await c.query('SELECT imported,excluded,source_digest,history_digest,snapshot_sha256,archive_facts_digest,source_counts FROM legacy_execution_import_manifest WHERE id=1')).rows[0];
 if(!manifest||manifest.source_digest!==sourceDigest||manifest.history_digest!==lineage.normalizedHistorySha256||manifest.snapshot_sha256!==lineage.snapshotSha256||manifest.archive_facts_digest!==archiveFactsDigest||tables.some(t=>manifest.imported?.[t]!==imported[t]||manifest.excluded?.[t]!==excluded[t]||manifest.source_counts?.[t]!==sourceCounts[t]||imported[t]+excluded[t]!==sourceCounts[t]))throw new ExecutionImportError('Execution import manifest mismatch.');
}
async function copyExecution(c:PoolClient,source:Record<Table,Fact[]>,lineage:ExecutionArchiveLineage,archiveFactsDigest:string) {
 await assertTarget(c);
 const baseline=await normalizedHistoryDigestIn(c);
 if(!baseline.threads)throw new ExecutionImportError('Execution import requires previously normalized history.');
 if(baseline.digest!==lineage.normalizedHistorySha256)throw new ExecutionImportError('Execution import history digest mismatch against trusted snapshot.');
 const sourceCounts=Object.fromEntries(tables.map(table=>[table,source[table].length]));
 const {imported,excluded,accepted,exclusions}=await applyFacts(source,c);
 const sourceDigest=digestRows(accepted);
 await c.query(`CREATE TABLE legacy_execution_import_exclusions(relation text NOT NULL,source_key text NOT NULL,reason text NOT NULL,PRIMARY KEY(relation,source_key));
 CREATE TABLE legacy_execution_import_manifest(id integer PRIMARY KEY CHECK(id=1),imported jsonb NOT NULL,excluded jsonb NOT NULL,source_digest text NOT NULL,history_digest text NOT NULL,snapshot_sha256 text NOT NULL,archive_facts_digest text NOT NULL,source_counts jsonb NOT NULL)`);
 for(const e of exclusions)await c.query('INSERT INTO legacy_execution_import_exclusions VALUES($1,$2,$3)',[e.relation,e.sourceKey,e.reason]);
 await c.query('INSERT INTO legacy_execution_import_manifest VALUES(1,$1,$2,$3,$4,$5,$6,$7)',[JSON.stringify(imported),JSON.stringify(excluded),sourceDigest,baseline.digest,lineage.snapshotSha256,archiveFactsDigest,JSON.stringify(sourceCounts)]);
 await c.query('SET CONSTRAINTS ALL IMMEDIATE');
 await assertEmptyOthers(c,['threads','messages','core_execution_meta',...tables]);
 const finalHistory=await normalizedHistoryDigestIn(c),targetFacts=await insertedFacts(c),targetDigest=digestRows(targetFacts);
 if(finalHistory.digest!==baseline.digest||targetDigest!==sourceDigest)throw new ExecutionImportError('Normalized execution or unchanged-history final digest mismatch.');
 await verifyManifest(c,lineage,archiveFactsDigest,sourceDigest,sourceCounts,imported,excluded);
 const meta=(await c.query('SELECT id,version FROM core_execution_meta')).rows;
 if(meta.length!==1||meta[0].id!==1||meta[0].version!==CORE_EXECUTION_SCHEMA_VERSION)throw new ExecutionImportError('Execution import metadata changed.');
 const found=(await c.query('SELECT relation,source_key,reason FROM legacy_execution_import_exclusions ORDER BY relation,source_key')).rows;
 const expected=exclusions.map(e=>[e.relation,e.sourceKey,e.reason].join('\0')).sort();
 const actual=found.map(e=>[e.relation,e.source_key,e.reason].join('\0')).sort();
 if(JSON.stringify(actual)!==JSON.stringify(expected))throw new ExecutionImportError('Execution import exclusions mismatch.');
 return {imported,excluded,sourceDigest,targetDigest,historyDigest:baseline.digest,archiveFactsDigest,snapshotSha256:lineage.snapshotSha256};
}
async function performImport(sourceFile:string,targetFile:string,lineage:ExecutionArchiveLineage) {
 validateLineage(lineage);
 const cfg=await readCorePgConfig(targetFile),db=cfg.pool.database;
 if(!cfg.schema.startsWith('core_legacy_history_')||(!stageDatabase(db)&&db!=='agentdock_lab'))
  throw new ExecutionImportError('Execution import requires isolated normalized history destination.');
 const {pool,schema}=await openExecutionArchive(sourceFile);
 try{
  const source=await pool.connect();
  try{
   await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   await source.query('SET LOCAL row_security=off');
   await assertExecutionArchiveReader(source,schema);
   await source.query('LOCK TABLE '+tables.map(t=>'ONLY '+schema+'.'+t).join(',')+' IN ACCESS SHARE MODE');
   const facts=blankFacts();
   for(const table of tables)facts[table]=await readSource(source,schema,table);
   const archiveFactsDigest=digestRows(facts);
   if(archiveFactsDigest!==lineage.archiveFactsSha256)throw new ExecutionImportError('Execution archive digest mismatch against trusted snapshot.');
   const target=await PgExecutionStore.open(targetFile,{identity:cfg.identity,user:cfg.user});
   try{return await target.transaction(c=>copyExecution(c,facts,lineage,archiveFactsDigest));}finally{await target.close();}
  }finally{try{await source.query('ROLLBACK');}finally{source.release();}}
 }finally{await pool.end();}
}
/** Stage terminal historical facts only; active and unmatched facts remain in raw archive with explicit exclusions. */
export async function importNormalizedLegacyExecution(sourceFile:string,targetFile:string,lineage:ExecutionArchiveLineage) {
 try{return await performImport(sourceFile,targetFile,lineage);}
 catch(error){
  if(error instanceof ExecutionImportError)throw Error(error.message);
  throw Error('Normalized execution database operation failed; verify the isolated destination before retry.');
 }
}
