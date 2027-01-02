import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Pool, type PoolConfig } from 'pg';
import type { ThreadSummary, ThreadDetail, ThreadGetOptions, ThreadMessage } from '@cc/superai-contracts';
import { projectPersistedMessage } from '../../thread/persisted-message.js';
import type { ThreadHistoryReadPort } from '../thread-history-port.js';

interface ShadowConfig {
  schema: string;
  pool: PoolConfig;
}
const allowed = new Set(['host','port','database','user','password','schema']);
async function privateShadowFile(file:string):Promise<Record<string,unknown>> {
  const stat=await lstat(file);
  if (!isAbsolute(file) || process.platform==='win32' || !stat.isFile() || stat.nlink!==1 || stat.size>8192 || stat.uid!==process.getuid?.() || (stat.mode&0o077)!==0) throw Error();
  const d:unknown=JSON.parse(await readFile(file,'utf8'));
  if (!d || typeof d!=='object' || Array.isArray(d) || Object.keys(d).some(key=>!allowed.has(key))) throw Error();
  return d as Record<string,unknown>;
}
function shadowIdentity(d:Record<string,unknown>) {
  const {database,schema,user}=d;
  if(typeof database!=='string'||!/^agentdock_[a-z0-9_]{1,40}_stage$/.test(database)||typeof schema!=='string'||!/^shadow_history_[a-z0-9_]{1,40}$/.test(schema)||typeof user!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(user)) throw Error();
  return {database,schema,user};
}
async function readShadowConfig(file:string):Promise<ShadowConfig> {
  try {
    const d=await privateShadowFile(file),{database,schema,user}=shadowIdentity(d);
    const {host,port,password}=d;
    if((host!=='127.0.0.1'&&host!=='::1')||typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535||typeof password!=='string'||!password) throw Error();
    return {schema,pool:{host,port,database,user,password,max:2,connectionTimeoutMillis:5000,statement_timeout:30000,options:`-c search_path=${schema} -c default_transaction_read_only=on`}};
  } catch { throw Error('Shadow history configuration requires a private file, a local staging database and dedicated shadow schema.'); }
}

interface ShadowThreadRow {
  id: Buffer; workspace_id: Buffer; title: Buffer; agent_type: Buffer; bridge_session_key: Buffer;
  created_at: Buffer; updated_at: Buffer; history_count: string; excerpt: Buffer; agent_mode: Buffer;
}
interface ShadowMessageRow {
  id: Buffer; role: Buffer; content: Buffer; tool_call_json: Buffer|null; bridge_kind: Buffer|null;
  bridge_status: Buffer|null; timestamp: Buffer; kind: Buffer; seq: string;
}
const THREAD_FIELDS = 'id,workspace_id,title,agent_type,bridge_session_key,created_at,updated_at,history_count,excerpt,agent_mode';
const MESSAGE_FIELDS = 'id,role,content,tool_call_json,bridge_kind,bridge_status,timestamp,kind,seq';
const text = (value: Buffer): string => value.toString('utf8');
const nullableText = (value: Buffer|null): string|null => value === null ? null : text(value);
function identity(value: Buffer): string {
  const decoded = text(value);
  if (!Buffer.from(decoded, 'utf8').equals(value)) throw Error('Shadow history contains a non-UTF8 identity requiring reconciliation.');
  return decoded;
}
function safeInteger(value: string): number {
  const n=Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Shadow history integer requires reconciliation.');
  return n;
}
function threadSummary(row: ShadowThreadRow): ThreadSummary {
  return {
    id:identity(row.id),workspaceId:identity(row.workspace_id),title:text(row.title),agentType:text(row.agent_type),
    bridgeSessionKey:identity(row.bridge_session_key),createdAt:text(row.created_at),updatedAt:text(row.updated_at),
    historyCount:safeInteger(row.history_count),excerpt:text(row.excerpt),agentMode:text(row.agent_mode),live:false,
  };
}
function messageProjection(row: ShadowMessageRow): ThreadMessage {
  const role=text(row.role), kind=text(row.kind);
  if (role !== 'user' && role !== 'assistant' && role !== 'system') throw Error('Shadow history role requires reconciliation.');
  if (kind !== 'final' && kind !== 'progress' && kind !== 'system') throw Error('Shadow history kind requires reconciliation.');
  // Bytea retains exact source bytes; the JSON read contract can represent embedded NUL directly.
  return projectPersistedMessage({ id:identity(row.id),role,kind,content:text(row.content),tool_call_json:nullableText(row.tool_call_json),bridge_kind:nullableText(row.bridge_kind),bridge_status:nullableText(row.bridge_status),timestamp:text(row.timestamp),seq:safeInteger(row.seq) });
}
async function assertReadOnlyRole(pool: Pool, schema: string) {
  const result=await pool.query(`SELECT current_schema() AS schema, current_setting('default_transaction_read_only')='on' AS read_only,
    NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS least_privilege,
    has_schema_privilege(current_user,$1,'USAGE') AND NOT has_schema_privilege(current_user,$1,'CREATE') AS schema_ro,
    has_table_privilege(current_user,$2,'SELECT') AND NOT has_table_privilege(current_user,$2,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS threads_ro,
    has_table_privilege(current_user,$3,'SELECT') AND NOT has_table_privilege(current_user,$3,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS messages_ro
    FROM pg_roles WHERE rolname=current_user`,[schema,`${schema}.threads`,`${schema}.messages`]);
  const row=result.rows[0];
  if (!row || row.schema!==schema || !row.read_only || !row.least_privilege || !row.schema_ro || !row.threads_ro || !row.messages_ro) throw Error('Shadow history role is not read-only.');
}
function historyWindow(options?:ThreadGetOptions) {
  const limit=options?.limit ?? 200,before=options?.beforeSeq;
  if (!Number.isInteger(limit)||limit<1||limit>200||(before!==undefined&&(!Number.isSafeInteger(before)||before<0))) throw Error('Invalid shadow history window.');
  return {limit,before};
}
async function assertStableHistorySchema(pool:Pool,schema:string) {
  const result=await pool.query(`SELECT
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname IN ('threads','messages') AND c.relkind='r')=2 AS ordinary_tables,
    EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname='messages' AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=2
      AND (SELECT array_agg(a.attname ORDER BY k.ord) FROM unnest(i.indkey::smallint[]) WITH ORDINALITY k(attnum,ord) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE k.ord<=i.indnkeyatts)=ARRAY['thread_id','seq']::name[]) AS stable_sequence`,[schema]);
  if (!result.rows[0]?.ordinary_tables || !result.rows[0]?.stable_sequence) throw Error('Shadow history requires stable unique message sequences.');
}
/** Read-only, workspace-scoped historical shadow. It has no run admission, mutation, gateway or replay methods. */
export class PgShadowHistoryReadPort implements ThreadHistoryReadPort {
  private constructor(private readonly pool:Pool,private readonly schema:string,private readonly workspaceId:string) {}
  static async open(file:string,workspaceId:string):Promise<PgShadowHistoryReadPort> {
    if (!workspaceId.trim() || Buffer.byteLength(workspaceId)>512) throw Error('Shadow history workspace not found.');
    const config=await readShadowConfig(file);
    const pool=new Pool(config.pool);pool.on('error',()=>{});
    try { await assertReadOnlyRole(pool,config.schema); await assertStableHistorySchema(pool,config.schema); return new PgShadowHistoryReadPort(pool,config.schema,workspaceId); }
    catch { await pool.end(); throw Error('Shadow history requires an isolated read-only role and verified shadow tables.'); }
  }
  close() { return this.pool.end(); }
  async listThreads(workspaceId:string):Promise<ThreadSummary[]> {
    if(workspaceId!==this.workspaceId) throw Error('Shadow history workspace not found.');
    const rows=await this.pool.query<ShadowThreadRow>(`SELECT ${THREAD_FIELDS} FROM ${this.schema}.threads WHERE workspace_id=$1 ORDER BY updated_at DESC,id DESC`,[Buffer.from(workspaceId)]);
    return rows.rows.map(threadSummary);
  }
  async getThread(threadId:string,options?:ThreadGetOptions):Promise<ThreadDetail> {
    if (!threadId || Buffer.byteLength(threadId)>4096) throw Error('Shadow history thread not found.');
    const {limit,before}=historyWindow(options);
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const thread=await client.query<ShadowThreadRow>(`SELECT ${THREAD_FIELDS} FROM ${this.schema}.threads WHERE id=$1 AND workspace_id=$2`,[Buffer.from(threadId),Buffer.from(this.workspaceId)]);
      if (!thread.rows[0]) throw Error('Shadow history thread not found.');
      const result=await client.query<ShadowMessageRow>(`SELECT ${MESSAGE_FIELDS} FROM ${this.schema}.messages WHERE thread_id=$1 AND ($2::bigint IS NULL OR seq<$2) ORDER BY seq DESC LIMIT $3`,[Buffer.from(threadId),before??null,limit+1]);
      const hasMore=result.rows.length>limit;
      if(hasMore)result.rows.pop();
      const messages=result.rows.reverse().map(messageProjection);
      await client.query('COMMIT');
      return {...threadSummary(thread.rows[0]),messages,selectedKnowledgeBaseIds:[],pendingPermissionRequest:null,hasMore,firstSeq:messages[0]?.seq,lastSeq:messages.at(-1)?.seq};
    } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; } finally { client.release(); }
  }
}
