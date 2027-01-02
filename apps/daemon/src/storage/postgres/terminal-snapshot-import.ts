import { DatabaseSync } from 'node:sqlite';
import { lstatSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import type { PgExecutionStore } from './execution-store.js';
const RELATIONS = {
  threads:
    'id workspace_id session_id bridge_session_key title agent_type created_at updated_at history_count excerpt acp_session_id acp_supports_load agent_mode acp_launch_config_key',
  messages: 'id thread_id role content tool_call_json bridge_kind bridge_status timestamp kind seq',
  runs: 'id thread_id status started_at updated_at',
  agent_tasks:
    'id workspace_id device_id runtime_id thread_id run_id title prompt status created_at updated_at queued_at started_at completed_at summary error timeline_json logs_json artifacts_json approval_ids_json metadata_json',
  thread_submissions:
    'id thread_id request_id operation_kind runtime_type run_id message_id task_id digest payload_json status result_json error created_at updated_at admission_seq',
  run_final_results: 'run_id thread_id content message_id updated_at',
  thread_runtime_revisions: 'thread_id revision',
} as const;
type Table = keyof typeof RELATIONS;
type Row = Record<string, string | number | null>;
type Snapshot = Record<Table, Row[]>;
const tables = Object.keys(RELATIONS) as Table[];
const orderKey = (table: Table) =>
  table === 'run_final_results' ? 'run_id' : table === 'thread_runtime_revisions' ? 'thread_id' : 'id';
function columns(table: Table) {
  return RELATIONS[table].split(' ');
}
function asRow(x: Record<string, unknown>, table: Table): Row {
  const row: Row = {};
  for (const k of columns(table)) {
    let v = x[k];
    if (['seq', 'revision', 'admission_seq'].includes(k) && typeof v === 'string' && /^\d+$/.test(v))
      v = Number(v);
    if (v !== null && typeof v !== 'string' && (typeof v !== 'number' || !Number.isSafeInteger(v)))
      throw Error(`Unsupported snapshot value ${table}.${k}`);
    row[k] = v;
  }
  return row;
}
function hash(table: Table, rows: Row[]) {
  const key = orderKey(table);
  return createHash('sha256')
    .update(
      canonicalSubmissionJson(
        [...rows].sort((a, b) =>
          String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0,
        ),
      ),
    )
    .digest('hex');
}
function readSource(path: string): Snapshot {
  const stat = lstatSync(path);
  if (
    !path.endsWith('.snapshot.sqlite') ||
    !stat.isFile() ||
    stat.size > 16 * 1024 * 1024 ||
    ['-wal', '-shm', '-journal'].some((s) => existsSync(path + s))
  )
    throw Error('Use a small quiesced synthetic .snapshot.sqlite backup, not a running Core database.');
  const db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const partial = db.prepare('SELECT COUNT(*) AS n FROM thread_runtime_partials').get();
    if (Number(partial?.n) !== 0) throw Error('Snapshot contains in-flight partials.');
    for (const table of [
      'approval_requests',
      'delivery_outbox',
      'execution_delivery_destinations',
      'channel_command_admissions',
      'channel_message_admissions',
      'session_handoffs',
    ]) {
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
        db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
      )
        throw Error('Snapshot includes an unmigrated side-effect domain.');
    }
    const result = {} as Snapshot;
    for (const t of tables) {
      const fields = columns(t)
        .map((k) => (k === 'admission_seq' ? 'rowid AS admission_seq' : k))
        .join(',');
      const rows = db.prepare(`SELECT ${fields} FROM ${t} LIMIT 10001`).all();
      if (rows.length > 10000) throw Error('Synthetic snapshot row cap exceeded.');
      result[t] = rows.map((r) => asRow(r, t));
    }
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
function validateIntent(sub: Row) {
  const payload = JSON.parse(String(sub.payload_json)) as {
    input: unknown;
    requiresRuntimeEnv?: boolean;
    permissionMode?: string;
    isCommand?: boolean;
    boundaryFingerprint?: string;
  };
  const terminal = ['completed', 'failed', 'interrupted'].includes(String(sub.status));
  if (
    !terminal ||
    sub.operation_kind !== 'message' ||
    sub.runtime_type !== 'pi-durable' ||
    typeof payload.input !== 'string' ||
    payload.requiresRuntimeEnv ||
    payload.permissionMode ||
    payload.isCommand ||
    !/^[a-f0-9]{64}$/.test(payload.boundaryFingerprint || '')
  )
    throw Error('Snapshot contains unsupported or non-terminal submission.');
  if (
    createHash('sha256')
      .update(canonicalSubmissionJson({ input: payload.input }))
      .digest('hex') !== sub.digest
  )
    throw Error('Snapshot intent digest cannot be reconstructed by pilot.');
}
function validateReferences(
  sub: Row,
  run: Row | undefined,
  task: Row | undefined,
  message: Row | undefined,
): asserts task is Row {
  if (
    !run ||
    run.thread_id !== sub.thread_id ||
    run.status !== sub.status ||
    !task ||
    task.thread_id !== sub.thread_id ||
    task.run_id !== sub.run_id ||
    !message ||
    message.thread_id !== sub.thread_id ||
    message.role !== 'user'
  )
    throw Error('Snapshot submission identity mismatch.');
}
function validateFinal(sub: Row, task: Row, final: Row | undefined, fm: Row | undefined) {
  if (sub.status === 'completed') {
    if (
      !final ||
      final.thread_id !== sub.thread_id ||
      !fm ||
      fm.thread_id !== sub.thread_id ||
      fm.role !== 'assistant' ||
      fm.kind !== 'final' ||
      fm.content !== final.content ||
      task.status !== 'completed'
    )
      throw Error('Snapshot final/task mismatch.');
  } else if (final || !['failed', 'cancelled'].includes(String(task.status)))
    throw Error('Unexpected final or nonterminal task on non-completed run.');
}
function validateSource(s: Snapshot) {
  const threads = new Map(s.threads.map((r) => [r.id, r])),
    messages = new Map(s.messages.map((r) => [r.id, r])),
    runs = new Map(s.runs.map((r) => [r.id, r])),
    tasks = new Map(s.agent_tasks.map((r) => [r.id, r])),
    finals = new Map(s.run_final_results.map((r) => [r.run_id, r]));
  if (s.runs.length !== s.thread_submissions.length || s.agent_tasks.length !== s.thread_submissions.length)
    throw Error('Unsupported legacy run/task without one message submission.');
  const counts = new Map<Row['id'], number>();
  for (const msg of s.messages) {
    if (!threads.has(msg.thread_id)) throw Error('Orphan message.');
    counts.set(msg.thread_id, (counts.get(msg.thread_id) || 0) + 1);
  }
  for (const th of s.threads) {
    if (th.agent_type !== 'pi-durable' || (counts.get(th.id) || 0) !== th.history_count)
      throw Error('Unsupported thread or history metadata mismatch.');
  }
  for (const sub of s.thread_submissions) {
    const run = runs.get(sub.run_id),
      task = tasks.get(sub.task_id),
      message = messages.get(sub.message_id),
      final = finals.get(sub.run_id);
    validateIntent(sub);
    validateReferences(sub, run, task, message);
    validateFinal(sub, task, final, final ? messages.get(final.message_id) : undefined);
  }
  if (s.run_final_results.length !== s.thread_submissions.filter((r) => r.status === 'completed').length)
    throw Error('Unmapped final result.');
}
/** Offline-only synthetic terminal relation import. Source is never mutated; destination must be empty. */
export async function importTerminalSnapshot(store: PgExecutionStore, path: string) {
  const source = readSource(path);
  validateSource(source);
  return store.transaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_database() || current_schema(),0))');
    await c.query(
      'LOCK TABLE threads,messages,runs,agent_tasks,thread_submissions,run_final_results,thread_runtime_revisions,thread_runtime_partials IN ACCESS EXCLUSIVE MODE',
    );
    for (const t of [...tables, 'thread_runtime_partials']) {
      const r = await c.query(`SELECT EXISTS(SELECT 1 FROM ${t}) AS occupied`);
      if (r.rows[0].occupied) throw Error('Import requires an empty dedicated Core PG schema.');
    }
    const evidence = {} as Record<
      Table,
      {
        rows: number;
        sha256: string;
      }
    >;
    for (const table of tables) {
      const cols = columns(table);
      const values = cols.map((_, i) => `$${i + 1}`).join(',');
      for (const row of source[table])
        await c.query(
          `INSERT INTO ${table}(${cols.join(',')}) VALUES(${values})`,
          cols.map((k) => row[k]),
        );
      const back = (await c.query(`SELECT ${cols.join(',')} FROM ${table}`)).rows.map((r) => asRow(r, table));
      const expected = hash(table, source[table]);
      if (back.length !== source[table].length || hash(table, back) !== expected)
        throw Error(`Import reconciliation failed: ${table}`);
      evidence[table] = { rows: back.length, sha256: expected };
    }
    if (source.thread_submissions.length)
      await c.query(
        "SELECT setval(pg_get_serial_sequence('thread_submissions','admission_seq'),(SELECT MAX(admission_seq) FROM thread_submissions))",
      );
    return evidence;
  });
}
