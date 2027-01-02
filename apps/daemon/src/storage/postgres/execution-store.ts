import { createHash, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { canonicalSubmissionJson, SubmissionConflictError } from '../../acp/store/submission-store.js';
import { encodeThreadId } from '../../thread/workspace-thread-id.js';
import { normalizeMessageContent } from '../../thread/workspace-thread-mappers.js';
import { readCorePgConfig } from './core-config.js';
import { CORE_EXECUTION_DDL, CORE_EXECUTION_SCHEMA_VERSION, CORE_LEGACY_MESSAGE_BYTES_DDL } from './execution-schema.js';
import { CORE_EFFECTS_DDL } from './effects-schema.js';
import { CORE_SCHEDULE_DDL, CORE_SCHEDULE_QUARANTINE_DDL } from './schedule-schema.js';
import { usageSummaryIn } from './observability-store.js';
import { CORE_EVENT_MONITOR_DDL } from './event-monitor-schema.js';
import { monitorDeliveryForRun } from './event-monitor-intent.js';
import { CORE_OBSERVABILITY_DDL } from './observability-schema.js';
import { beginMetering, endAttempt, finalizeMetering, markMeteringUnknown } from './observability-facts.js';
import type { DurableMetering } from '../../agents/pi-durable/protocol.js';
import { CORE_CHANNEL_DELIVERY_DDL } from './channel-delivery-schema.js';
import { channelDeliveryForRun } from './channel-delivery-intent.js';
import { CORE_CHANNEL_DDL } from './channel-schema.js';
import { CORE_IDENTITY_DDL } from './identity-schema.js';
import { scheduleDeliveryForRun } from './schedule-store.js';
import { enqueueDelivery, projectDelivery } from './delivery-store.js';
import { expireRunApprovals, projectApproval } from './approval-store.js';
import type { DeliveryIntent, ThreadMessage } from '@cc/superai-contracts';
import { compatibilityLedgerExists, compatibilityRequestExists, hasUnresolvedCompatibility,hasLegacyChannelBinding,legacyChannelLedgerExists } from './native-admission-boundary.js';
export interface PgAdmissionInput {
  threadId: string;
  requestId: string;
  prompt: string;
  boundaryFingerprint: string;
}
export interface PgSubmission {
  id: string;
  threadId: string;
  requestId: string;
  runId: string;
  messageId: string;
  taskId: string;
  status: string;
  prompt: string;
  boundaryFingerprint: string;
  error?: string;
}
export interface PgClaim {
  submission: PgSubmission;
  token: string;
  epoch: string;
}
export interface PgThreadRow {
  id: string;
  workspace_id: string;
  title: string;
  bridge_session_key: string;
  agent_type: string;
  agent_mode: string;
  created_at: string;
  updated_at: string;
  history_count: number;
  excerpt: string;
  run_id?: string;
}
export interface PgMessage {
  id: string;
  thread_id: string;
  role: ThreadMessage['role'];
  content: string;
  kind: NonNullable<ThreadMessage['kind']>;
  timestamp: string;
  seq: string;
  tool_call_json: string | null;
  bridge_kind: string | null;
  bridge_status: string | null;
}
type PersistedPgMessage=PgMessage & {content_bytes:Buffer|null};
/** Preserve raw historical UTF-8 exactly, never silently replace invalid bytes. */
export function decodeLegacyUtf8(bytes:Buffer):string {
 if(!Buffer.isBuffer(bytes))throw Error('Invalid historical UTF-8 bytes.');
 const value=bytes.toString('utf8');
 if(!Buffer.from(value,'utf8').equals(bytes))throw Error('Invalid historical UTF-8 bytes.');
 return value;
}
function hydratePgMessage(row:PersistedPgMessage):PgMessage {
 const {content_bytes,...message}=row;
 return content_bytes===null?message:{...message,content:decodeLegacyUtf8(content_bytes)};
}
interface SubmissionRow {
  id: string;
  thread_id: string;
  request_id: string;
  run_id: string;
  message_id: string;
  task_id: string;
  status: string;
  digest: string;
  payload_json: string;
  claim_epoch: string;
  claim_token: string | null;
  error: string | null;
  valid?: boolean;
  expired?: boolean;
}
function submission(row: SubmissionRow): PgSubmission {
  const p = JSON.parse(row.payload_json) as {
    input: string;
    boundaryFingerprint: string;
  };
  return {
    id: row.id,
    threadId: row.thread_id,
    requestId: row.request_id,
    runId: row.run_id,
    messageId: row.message_id,
    taskId: row.task_id,
    status: row.status,
    prompt: p.input,
    boundaryFingerprint: p.boundaryFingerprint,
    error: row.error ?? undefined,
  };
}
function fingerprintValid(x: string) {
  return /^[a-f0-9]{64}$/.test(x);
}
function validateAdmission(input: PgAdmissionInput) {
  if (
    !input.requestId.trim() ||
    input.requestId.length > 512 ||
    !input.prompt.trim() ||
    input.prompt.length > 1000000 ||
    !fingerprintValid(input.boundaryFingerprint)
  )
    throw Error('Invalid PG execution admission.');
}
function conflict(): never {
  throw new SubmissionConflictError();
}
function now() {
  return new Date().toISOString();
}
/** Reserved IDs are executable only with their corresponding committed source receipt.
 * Legacy orphaned submissions remain intact for explicit reconciliation, but cannot poison dispatch.
 */
const RESERVED_RECEIPTS_SQL = `
 (s.request_id NOT LIKE 'schedule:%' OR EXISTS(SELECT 1 FROM pg_schedule_slots p WHERE p.submission_id=s.id AND p.decision='triggered'))
 AND (s.request_id NOT LIKE 'channel:%' OR EXISTS(SELECT 1 FROM channel_message_admissions m WHERE m.submission_id=s.id AND m.request_key=s.request_id))
 AND (s.request_id NOT LIKE 'monitor:%' OR EXISTS(SELECT 1 FROM automation_monitor_runs e WHERE e.submission_id=s.id AND e.request_key=s.request_id AND e.decision='triggered'))`;
/** Async, transaction-scoped Core authority for the isolated native execution pilot. */
export class PgExecutionStore {
  private constructor(
    private readonly pool: Pool,
    readonly schema: string,
  ) {}
  static async open(configFile: string, expected?: {identity:string;user:string}) {
    const cfg = await readCorePgConfig(configFile);
    if(expected && (cfg.identity!==expected.identity || cfg.user!==expected.user))
      throw Error('Core PostgreSQL storage identity changed; explicit migration is required.');
    const pool = new Pool(cfg.pool);
    const store = new PgExecutionStore(pool, cfg.schema);
    pool.on('error', () => {});
    try {
      await store.initialize();
      return store;
    } catch (error) {
      await pool.end();
      throw error;
    }
  }
  close() {
    return this.pool.end();
  }
  async transaction<T>(work: (c: PoolClient) => Promise<T>, mode: 'write' | 'snapshot' = 'write') {
    const c = await this.pool.connect();
    let discard = false;
    try {
      await c.query(mode === 'snapshot' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await work(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await c.query('ROLLBACK');
      } catch {
        discard = true; // Never return an indeterminate connection to the pool.
      }
      throw error;
    } finally {
      c.release(discard);
    }
  }
  private async initialize() {
    await this.transaction(async (c) => {
      const actual = await c.query('SELECT current_schema() AS schema');
      if (actual.rows[0]?.schema !== this.schema) throw Error('Dedicated Core schema unavailable.');
      await c.query(
        'SELECT pg_advisory_xact_lock(hashtextextended(current_database() || current_schema(),0))',
      );
      const known = await c.query("SELECT to_regclass('core_execution_meta') AS name");
      if (!known.rows[0]?.name) {
        const occupied = await c.query(
          'SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname=current_schema()',
        );
        if (occupied.rows[0]?.n !== 0)
          throw Error('Refusing to initialize a nonempty unknown Core PG schema.');
        await c.query(CORE_EXECUTION_DDL);
      }
      const version = (await c.query('SELECT version FROM core_execution_meta WHERE id=1')).rows[0]?.version;
      if (version === CORE_EXECUTION_SCHEMA_VERSION) return;
      if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(version)) throw Error('Unsupported Core PG schema version.');
      const migrations = [
        CORE_EFFECTS_DDL,
        CORE_SCHEDULE_DDL,
        CORE_IDENTITY_DDL,
        CORE_CHANNEL_DDL,
        CORE_CHANNEL_DELIVERY_DDL,
        CORE_OBSERVABILITY_DDL,
        CORE_EVENT_MONITOR_DDL,
        CORE_SCHEDULE_QUARANTINE_DDL,
        CORE_LEGACY_MESSAGE_BYTES_DDL,
      ];
      for (let target = version + 1; target <= CORE_EXECUTION_SCHEMA_VERSION; target++)
        await c.query(migrations[target - 2]);
      await c.query('UPDATE core_execution_meta SET version=$1 WHERE id=1', [CORE_EXECUTION_SCHEMA_VERSION]);
    });
  }
  private async lockThread(c: PoolClient, threadId: string) {
    const r = await c.query<{
      workspace_id: string;
      title: string;
      agent_type: string;
    }>('SELECT workspace_id,title,agent_type FROM threads WHERE id=$1 FOR UPDATE', [threadId]);
    if (!r.rows[0]) throw Error('Thread not found.');
    return r.rows[0];
  }
  private async lockNativeThread(c: PoolClient, threadId: string) {
    const thread = await this.lockThread(c, threadId);
    if (thread.agent_type !== 'pi-durable') throw Error('Thread is not owned by the native Pi execution adapter.');
    return thread;
  }
  private async bump(c: PoolClient, threadId: string) {
    await c.query(
      'INSERT INTO thread_runtime_revisions(thread_id,revision) VALUES($1,1) ON CONFLICT(thread_id) DO UPDATE SET revision=thread_runtime_revisions.revision+1',
      [threadId],
    );
  }
  async createThread(workspaceId: string, title: string) {
    if (!workspaceId || !title) throw Error('Workspace and title are required.');
    const session = randomUUID(),
      id = encodeThreadId(workspaceId, session),
      ts = now();
    return this.transaction(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,1))', [
        'workspace:' + workspaceId,
      ]);
      await c.query(
        'INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)',
        [id, workspaceId, session, `acp:${workspaceId}:${session}`, title, 'pi-durable', ts],
      );
      await this.bump(c, id);
      return { id, workspaceId, title };
    });
  }
  private async append(c: PoolClient, threadId: string, role: 'user' | 'assistant', content: string) {
    const seq = await c.query<{
      n: string;
    }>('SELECT COALESCE(MAX(seq),-1)+1 AS n FROM messages WHERE thread_id=$1', [threadId]);
    const n = seq.rows[0].n,
      ts = now(),
      id = `${ts}-${role}-${n}-${randomUUID()}`;
    const r = await c.query<PersistedPgMessage>(
      "INSERT INTO messages(id,thread_id,role,content,timestamp,kind,seq) VALUES($1,$2,$3,$4,$5,'final',$6) RETURNING *",
      [id, threadId, role, content, ts, n],
    );
    await c.query('UPDATE threads SET updated_at=$2,history_count=history_count+1,excerpt=$3 WHERE id=$1', [
      threadId,
      ts,
      normalizeMessageContent(content),
    ]);
    return hydratePgMessage(r.rows[0]);
  }
  async admit(input: PgAdmissionInput) {
    return this.transaction(async (c) => {
      if (input.requestId.startsWith('channel:')) {
        const receipt = await c.query(
          'SELECT 1 FROM channel_message_admissions m JOIN thread_submissions s ON s.id=m.submission_id WHERE m.request_key=$1 AND s.thread_id=$2',
          [input.requestId, input.threadId],
        );
        if (!receipt.rowCount) throw Error('Channel request requires committed receipt.');
      }
      if (input.requestId.startsWith('schedule:')) {
        const receipt = await c.query(
          "SELECT 1 FROM pg_schedule_slots p JOIN thread_submissions s ON s.id=p.submission_id WHERE s.request_id=$1 AND s.thread_id=$2 AND p.decision='triggered'",
          [input.requestId, input.threadId],
        );
        if (!receipt.rowCount) throw Error('Schedule request requires committed receipt.');
      }
      if (input.requestId.startsWith('monitor:')) {
        const receipt = await c.query(
          "SELECT 1 FROM automation_monitor_runs e JOIN thread_submissions s ON s.id=e.submission_id WHERE e.request_key=$1 AND s.thread_id=$2 AND e.decision='triggered'",
          [input.requestId, input.threadId],
        );
        if (!receipt.rowCount) throw Error('Monitor request requires committed receipt.');
      }
      return this.admitIn(c, input);
    });
  }
  /** Caller supplies an existing Core transaction, allowing scheduler slot + admission atomicity. */
  async admitIn(c: PoolClient, input: PgAdmissionInput) {
    validateAdmission(input);
    const th = await this.lockNativeThread(c, input.threadId);
    if (await hasUnresolvedCompatibility(c,input.threadId)) throw Error('Unresolved compatibility receipt blocks native execution.');
    if(await hasLegacyChannelBinding(c,input.threadId))throw Error('Legacy channel thread requires scoped legacy channel ingress.');
    if(await compatibilityRequestExists(c,input.threadId,'message',input.requestId))throw Error('Request identity is reserved by other runtime receipt; explicit reconciliation required.');
    const digest = createHash('sha256')
      .update(canonicalSubmissionJson({ input: input.prompt }))
      .digest('hex');
    const prior = await c.query<SubmissionRow>(
      "SELECT * FROM thread_submissions WHERE thread_id=$1 AND operation_kind='message' AND request_id=$2",
      [input.threadId, input.requestId],
    );
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.digest !== digest || submission(row).boundaryFingerprint !== input.boundaryFingerprint)
        conflict();
      return { submission: submission(row), deduplicated: true };
    }
    if (!input.requestId.startsWith('channel:')) {
      const bound = await c.query('SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1', [
        input.threadId,
      ]);
      if (bound.rowCount) throw Error('Dedicated channel thread requires channel ingress.');
    }
    const msg = await this.append(c, input.threadId, 'user', input.prompt),
      runId = `run:${input.threadId}:${randomUUID()}:${Date.now()}`,
      taskId = `task:${randomUUID()}`,
      id = `submission:${randomUUID()}`,
      ts = now();
    await c.query("INSERT INTO runs VALUES($1,$2,'queued',$3,$3)", [runId, input.threadId, ts]);
    await c.query(
      "INSERT INTO agent_tasks(id,workspace_id,device_id,runtime_id,thread_id,run_id,title,prompt,status,created_at,updated_at,queued_at) VALUES($1,$2,'local','pi-durable',$3,$4,$5,$6,'queued',$7,$7,$7)",
      [
        taskId,
        th.workspace_id,
        input.threadId,
        runId,
        input.prompt.trim().slice(0, 80) || th.title,
        input.prompt,
        ts,
      ],
    );
    const row = await c.query<SubmissionRow>(
      "INSERT INTO thread_submissions(id,thread_id,request_id,operation_kind,runtime_type,run_id,message_id,task_id,digest,payload_json,status,created_at,updated_at) VALUES($1,$2,$3,'message','pi-durable',$4,$5,$6,$7,$8,'pending',$9,$9) RETURNING *",
      [
        id,
        input.threadId,
        input.requestId,
        runId,
        msg.id,
        taskId,
        digest,
        JSON.stringify({
          input: input.prompt,
          boundaryFingerprint: input.boundaryFingerprint,
        }),
        ts,
      ],
    );
    await this.bump(c, input.threadId);
    return { submission: submission(row.rows[0]), deduplicated: false };
  }
  private async byId(c: PoolClient, id: string) {
    const r = await c.query<SubmissionRow>(
      'SELECT *,lease_until>clock_timestamp() AS valid,lease_until<=clock_timestamp() AS expired FROM thread_submissions WHERE id=$1',
      [id],
    );
    if (!r.rows[0]) throw Error('Submission not found.');
    return r.rows[0];
  }
  async claim(id: string, leaseMs = 30000): Promise<PgClaim | undefined> {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300000) throw Error('Invalid lease duration.');
    return this.transaction(async (c) => {
      const initial = await this.byId(c, id);
      if ((await this.lockThread(c, initial.thread_id)).agent_type !== 'pi-durable' || await hasUnresolvedCompatibility(c,initial.thread_id)) return undefined;
      const current = await this.byId(c, id);
      if (current.status !== 'pending') return undefined;
      if(await compatibilityRequestExists(c,current.thread_id,'message',current.request_id)||await hasLegacyChannelBinding(c,current.thread_id))return undefined;
      if (['schedule:', 'channel:', 'monitor:'].some((prefix) => current.request_id.startsWith(prefix))) {
        const authorized = await c.query(`SELECT 1 FROM thread_submissions s WHERE s.id=$1 AND ${RESERVED_RECEIPTS_SQL}`, [id]);
        if (!authorized.rowCount) return undefined;
      }
      const blocker = await c.query(
        "SELECT 1 FROM thread_submissions WHERE thread_id=$1 AND (status IN ('dispatching','running','unknown') OR (status='pending' AND admission_seq < (SELECT admission_seq FROM thread_submissions WHERE id=$2))) LIMIT 1",
        [current.thread_id, id],
      );
      if (blocker.rowCount) return undefined;
      const token = randomUUID(),
        ts = now();
      const r = await c.query<SubmissionRow>(
        "UPDATE thread_submissions SET status='running',claim_token=$2,claim_epoch=claim_epoch+1,lease_until=clock_timestamp()+($3::int * interval '1 millisecond'),updated_at=$4 WHERE id=$1 AND status='pending' RETURNING *",
        [id, token, leaseMs, ts],
      );
      if (!r.rows[0]) return undefined;
      await c.query("UPDATE runs SET status='running',updated_at=$2 WHERE id=$1", [current.run_id, ts]);
      await c.query(
        "UPDATE agent_tasks SET status='running',updated_at=$2,started_at=COALESCE(started_at,$2) WHERE id=$1",
        [current.task_id, ts],
      );
      await beginMetering(c, current.run_id, current.thread_id, r.rows[0].claim_epoch);
      await this.bump(c, current.thread_id);
      return {
        submission: submission(r.rows[0]),
        token,
        epoch: r.rows[0].claim_epoch,
      };
    });
  }
  private checkClaim(row: SubmissionRow, claim: PgClaim) {
    if (
      row.thread_id !== claim.submission.threadId ||
      row.run_id !== claim.submission.runId ||
      row.status !== 'running' ||
      !row.valid ||
      row.claim_token !== claim.token ||
      row.claim_epoch !== claim.epoch
    )
      throw Error('Execution lease fenced or expired.');
  }
  async renew(claim: PgClaim, leaseMs = 30000) {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300000) throw Error('Invalid lease duration.');
    return this.transaction(async (c) => {
      await this.lockNativeThread(c, claim.submission.threadId);
      const row = await this.byId(c, claim.submission.id);
      this.checkClaim(row, claim);
      await c.query(
        "UPDATE thread_submissions SET lease_until=clock_timestamp()+($2::int * interval '1 millisecond') WHERE id=$1",
        [row.id, leaseMs],
      );
    });
  }
  async savePartial(claim: PgClaim, content: string) {
    if (content.length > 65536) throw Error('Partial too large.');
    return this.transaction(async (c) => {
      await this.lockNativeThread(c, claim.submission.threadId);
      const row = await this.byId(c, claim.submission.id);
      this.checkClaim(row, claim);
      await c.query(
        'INSERT INTO thread_runtime_partials VALUES($1,$2,$3,$4,$5) ON CONFLICT(thread_id) DO UPDATE SET run_id=excluded.run_id,message_id=excluded.message_id,content=excluded.content,updated_at=excluded.updated_at',
        [row.thread_id, row.run_id, `partial:${row.run_id}`, content, now()],
      );
      await this.bump(c, row.thread_id);
    });
  }
  async complete(
    claim: PgClaim,
    content: string,
    delivery?: DeliveryIntent,
    metering?: DurableMetering,
  ): Promise<PgMessage> {
    if (!content.trim()) throw Error('Final result must not be empty.');
    return this.transaction(async (c) => {
      await this.lockNativeThread(c, claim.submission.threadId);
      const row = await this.byId(c, claim.submission.id);
      if (row.thread_id !== claim.submission.threadId || row.run_id !== claim.submission.runId)
        throw Error('Execution fenced.');
      const existing = await c.query<{
        content: string;
        message_id: string;
      }>('SELECT content,message_id FROM run_final_results WHERE run_id=$1', [row.run_id]);
      if (existing.rows[0]) {
        if (existing.rows[0].content !== content || row.status !== 'completed')
          throw Error('Run already has a different final result.');
        const message = await c.query<PersistedPgMessage>('SELECT * FROM messages WHERE id=$1', [
          existing.rows[0].message_id,
        ]);
        if (delivery) await enqueueDelivery(c, delivery, true, row.run_id);
        if (metering) await finalizeMetering(c, row.run_id, row.thread_id, row.claim_epoch, metering);
        return hydratePgMessage(message.rows[0]);
      }
      this.checkClaim(row, claim);
      const msg = await this.append(c, row.thread_id, 'assistant', content),
        ts = now();
      await c.query('INSERT INTO run_final_results VALUES($1,$2,$3,$4,$5)', [
        row.run_id,
        row.thread_id,
        content,
        msg.id,
        ts,
      ]);
      await c.query(
        "UPDATE thread_submissions SET status='completed',result_json=$2,lease_until=NULL,claim_token=NULL,updated_at=$3 WHERE id=$1",
        [row.id, JSON.stringify({ runId: row.run_id }), ts],
      );
      await c.query("UPDATE runs SET status='completed',updated_at=$2 WHERE id=$1", [row.run_id, ts]);
      await c.query(
        "UPDATE agent_tasks SET status='completed',summary=$2,updated_at=$3,completed_at=$3 WHERE id=$1",
        [row.task_id, content.slice(0, 500), ts],
      );
      await c.query('DELETE FROM thread_runtime_partials WHERE thread_id=$1 AND run_id=$2', [
        row.thread_id,
        row.run_id,
      ]);
      await expireRunApprovals(c, row.run_id);
      await finalizeMetering(c, row.run_id, row.thread_id, row.claim_epoch, metering);
      const scheduled = await scheduleDeliveryForRun(c, row.run_id, content);
      const channel = await channelDeliveryForRun(c, row.run_id, content, msg.id);
      const monitor = await monitorDeliveryForRun(c, row.run_id, content, msg.id);
      if ([scheduled, channel, monitor, delivery].filter(Boolean).length > 1)
        throw Error('Delivery is already bound.');
      const intent = scheduled || channel || monitor || delivery;
      if (intent) await enqueueDelivery(c, intent, false, row.run_id);
      await this.bump(c, row.thread_id);
      return msg;
    });
  }
  async markUncertain(claim: PgClaim) {
    return this.transaction(async (c) => {
      await this.lockNativeThread(c, claim.submission.threadId);
      const row = await this.byId(c, claim.submission.id);
      this.checkClaim(row, claim);
      const ts = now();
      await c.query(
        "UPDATE thread_submissions SET status='unknown',error='Execution outcome uncertain; reconcile before any retry.',claim_token=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1",
        [row.id, ts],
      );
      await c.query("UPDATE runs SET status='interrupted',updated_at=$2 WHERE id=$1", [row.run_id, ts]);
      await markMeteringUnknown(c, row.run_id, row.claim_epoch);
      await c.query("UPDATE agent_tasks SET status='cancelled',updated_at=$2,completed_at=$2 WHERE id=$1", [
        row.task_id,
        ts,
      ]);
      await c.query('DELETE FROM thread_runtime_partials WHERE thread_id=$1 AND run_id=$2', [
        row.thread_id,
        row.run_id,
      ]);
      await expireRunApprovals(c, row.run_id);
      await this.bump(c, row.thread_id);
    });
  }
  /** Caller must first acquire the original Pi Harness's storage owner lock. Never called by an automatic polling worker. */
  async requeueExpiredDurable(id: string, boundaryFingerprint: string, expectedThreadId?: string) {
    return this.transaction(async (c) => {
      const first = await this.byId(c, id);
      await this.lockNativeThread(c, first.thread_id);
      if (await hasUnresolvedCompatibility(c,first.thread_id)) throw Error('Unresolved compatibility receipt blocks native execution.');
      const row = await this.byId(c, id);
      if (expectedThreadId !== undefined && row.thread_id !== expectedThreadId)
        throw Error('Recovery thread binding mismatch.');
      if (submission(row).boundaryFingerprint !== boundaryFingerprint)
        throw Error('Recovery blocked: runtime boundary changed.');
      if (row.status !== 'running' || !row.expired) return false;
      if(await compatibilityRequestExists(c,row.thread_id,'message',row.request_id))throw Error('Recovery blocked: request identity reserved by other runtime receipt.');
      if(await hasLegacyChannelBinding(c,row.thread_id))throw Error('Recovery blocked: legacy channel boundary.');
      const ts = now();
      await c.query(
        "UPDATE thread_submissions SET status='pending',claim_token=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1",
        [id, ts],
      );
      await c.query("UPDATE runs SET status='queued',updated_at=$2 WHERE id=$1", [row.run_id, ts]);
      await endAttempt(c, row.run_id, row.claim_epoch, 'failed');
      await c.query("UPDATE agent_tasks SET status='queued',updated_at=$2 WHERE id=$1", [row.task_id, ts]);
      await c.query('DELETE FROM thread_runtime_partials WHERE thread_id=$1 AND run_id=$2', [
        row.thread_id,
        row.run_id,
      ]);
      await expireRunApprovals(c, row.run_id);
      await this.bump(c, row.thread_id);
      return true;
    });
  }
  async listThreads(workspaceId: string) {
    return (
      await this.pool.query<PgThreadRow>(
        `SELECT t.*, (SELECT r.id FROM runs r WHERE r.thread_id=t.id AND r.status IN ('queued','running','awaiting_input') ORDER BY r.updated_at DESC,r.id DESC LIMIT 1) AS run_id
       FROM threads t WHERE workspace_id=$1 ORDER BY updated_at DESC,id DESC`,
        [workspaceId],
      )
    ).rows;
  }
  async ownsThread(threadId: string, workspaceId: string) {
    return Boolean(
      (
        await this.pool.query('SELECT 1 FROM threads WHERE id=$1 AND workspace_id=$2', [
          threadId,
          workspaceId,
        ])
      ).rowCount,
    );
  }
  /** PG is the queue; never dispatch an intent behind an active, unknown or earlier queued predecessor. */
  async nextPending(
    workspaceId: string,
    boundaryFingerprint: string,
    includeScheduled = false,
    includeChannel = false,
    includeMonitor = false,
  ): Promise<PgSubmission | undefined> {
    const legacyChannelFilter=await legacyChannelLedgerExists(this.pool)?"AND NOT EXISTS(SELECT 1 FROM legacy_channel_bindings lb WHERE lb.thread_id=s.thread_id)":'';
    const compatFilter=await compatibilityLedgerExists(this.pool)?"AND NOT EXISTS (SELECT 1 FROM compat_submissions cp WHERE cp.thread_id=s.thread_id AND (cp.status IN ('pending','dispatching','running','unknown') OR (cp.operation_kind='message' AND cp.request_id=s.request_id)))":'';
    const result = await this.pool.query<SubmissionRow>(
      `SELECT s.* FROM thread_submissions s JOIN threads t ON t.id=s.thread_id
       WHERE t.workspace_id=$1 AND t.agent_type='pi-durable' AND s.status='pending' AND s.payload_json::jsonb->>'boundaryFingerprint'=$2
       ${compatFilter}
       ${legacyChannelFilter}
       AND ${RESERVED_RECEIPTS_SQL}
       AND ($3::boolean OR NOT EXISTS(SELECT 1 FROM pg_schedule_slots p WHERE p.submission_id=s.id))
       AND ($4::boolean OR NOT EXISTS(SELECT 1 FROM channel_message_admissions m WHERE m.submission_id=s.id))
       AND ($5::boolean OR NOT EXISTS(SELECT 1 FROM automation_monitor_runs e WHERE e.submission_id=s.id))
       AND NOT EXISTS (SELECT 1 FROM thread_submissions p WHERE p.thread_id=s.thread_id
        AND (p.status IN ('running','dispatching','unknown') OR (p.status='pending' AND p.admission_seq<s.admission_seq)))
       ORDER BY s.admission_seq LIMIT 1`,
      [workspaceId, boundaryFingerprint, includeScheduled, includeChannel, includeMonitor],
    );
    return result.rows[0] ? submission(result.rows[0]) : undefined;
  }
  async finalByRun(runId: string) {
    return (
      await this.pool.query<{
        content: string;
        message_id: string;
      }>('SELECT content,message_id FROM run_final_results WHERE run_id=$1', [runId])
    ).rows[0];
  }
  async snapshot(threadId: string, limit = 200, beforeSeq?: number) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0))
    )
      throw Error('Invalid history window.');
    return this.transaction(async (c) => {
      const t = await c.query<PgThreadRow>('SELECT * FROM threads WHERE id=$1', [threadId]);
      if (!t.rows[0]) throw Error('Thread not found.');
      const messages = (
        await c.query<PersistedPgMessage>(
          'SELECT * FROM messages WHERE thread_id=$1 AND ($3::bigint IS NULL OR seq<$3) ORDER BY seq DESC LIMIT $2',
          [threadId, limit + 1, beforeSeq ?? null],
        )
      ).rows;
      const hasMore = messages.length > limit;
      if (hasMore) messages.pop();
      const submissions = (
        await c.query<SubmissionRow>(
          'SELECT * FROM thread_submissions WHERE thread_id=$1 ORDER BY admission_seq DESC LIMIT 100',
          [threadId],
        )
      ).rows.map(submission);
      const runs = (
        await c.query('SELECT * FROM runs WHERE thread_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 100', [
          threadId,
        ])
      ).rows;
      const tasks = (
        await c.query(
          'SELECT * FROM agent_tasks WHERE thread_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100',
          [threadId],
        )
      ).rows;
      const finals = (
        await c.query(
          'SELECT * FROM run_final_results WHERE thread_id=$1 ORDER BY updated_at DESC,run_id DESC LIMIT 100',
          [threadId],
        )
      ).rows;
      const revision = (
        await c.query('SELECT revision FROM thread_runtime_revisions WHERE thread_id=$1', [threadId])
      ).rows[0]?.revision;
      const partial = (await c.query('SELECT * FROM thread_runtime_partials WHERE thread_id=$1', [threadId]))
        .rows[0];
      const deliveries = (
        await c.query(
          'SELECT * FROM delivery_outbox WHERE thread_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 100',
          [threadId],
        )
      ).rows.map(projectDelivery);
      const approvals = (
        await c.query(
          'SELECT * FROM approval_requests WHERE thread_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 100',
          [threadId],
        )
      ).rows.map(projectApproval);
      const usage = await usageSummaryIn(c, t.rows[0].workspace_id, threadId);
      return {
        usage,
        deliveries,
        approvals,
        thread: t.rows[0],
        messages: messages.reverse().map(hydratePgMessage),
        hasMore,
        submissions,
        runs,
        tasks,
        finals,
        revision,
        partial,
      };
    }, 'snapshot');
  }
}
