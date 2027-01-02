import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const mapping = JSON.parse(readFileSync(new URL('../docs/migration/core-pg-table-map.json', import.meta.url), 'utf8'));
const classifications = ['terminal_fixture_import', 'pilot_contract_only', 'not_implemented', 'derived_rebuild'];
const snapshotError = 'Use a private offline snapshot (.snapshot.sqlite), without SQLite sidecars or links.';
const knownTables = new Set(mapping.tables.map((t) => t.source));
const identifier = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw Error('Invalid migration matrix identifier.');
  return `"${name}"`;
};
function snapshotStat(file) {
  if (!isAbsolute(file) || !file.endsWith('.snapshot.sqlite') || process.platform === 'win32') throw Error(snapshotError);
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n ||
      ['-wal', '-shm', '-journal'].some((suffix) => lstatSync(file + suffix, { throwIfNoEntry: false }))) throw Error(snapshotError);
  return stat;
}
function columnsMatch(db, entry) {
  const actual = db.prepare(`PRAGMA table_info(${identifier(entry.source)})`).all();
  return actual.length === entry.sourceColumns.length && entry.sourceColumns.every((expected) => {
    const c = actual.find((value) => value.name === expected.name);
    return c && c.type === expected.type && Boolean(c.notnull) === expected.notNull && Number(c.pk) === expected.pkOrdinal;
  });
}
const count = (db, table, where = '') => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${identifier(table)} ${where}`).get().n);
function inspectTables(db) {
  const actual = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND substr(name,1,7)<>'sqlite_'").all().map((r) => r.name));
  const missingTables = [], driftedTables = [];
  const tables = mapping.tables.map((entry) => {
    const table = entry.source;
    let rows = null;
    if (!actual.has(table)) missingTables.push(table);
    else if (!columnsMatch(db, entry)) driftedTables.push(table);
    else if (entry.classification !== 'derived_rebuild') rows = count(db, table);
    return { table, domain: entry.domain, classification: entry.classification, rows };
  });
  return { tables, schema: { missingTables, driftedTables, unexpectedTables: [...actual].filter((t) => !knownTables.has(t)).length } };
}
function coverageOf(tables) {
  return Object.fromEntries(classifications.map((classification) => {
    const selected = tables.filter((t) => t.classification === classification);
    return [classification, { tables: selected.length, nonemptyTables: selected.filter((t) => t.rows > 0).length, rows: selected.reduce((n, t) => n + (t.rows ?? 0), 0) }];
  }));
}
function recoveryOf(db, tables) {
  const safeCount = (table, where) => tables.some((t) => t.table === table && t.rows !== null) ? count(db, table, where) : null;
  return {
    activeRuns: safeCount('runs', "WHERE status NOT IN ('completed','failed','interrupted') OR status IS NULL"),
    unknownSubmissions: safeCount('thread_submissions', "WHERE status='unknown'"),
    activeSubmissions: safeCount('thread_submissions', "WHERE status NOT IN ('completed','failed','interrupted','unknown') OR status IS NULL"),
    nonNativeSubmissions: safeCount('thread_submissions', "WHERE runtime_type<>'pi-durable' OR runtime_type IS NULL"),
    unresolvedDeliveries: safeCount('delivery_outbox', "WHERE status NOT IN ('delivered','failed','cancelled') OR status IS NULL"),
    partials: safeCount('thread_runtime_partials', ''),
  };
}
const referenceChecks = [
  ['messagesWithoutThread', 'messages', 'threads', ['thread_id'], 'ref.id=src.thread_id'],
  ['runsWithoutThread', 'runs', 'threads', ['thread_id'], 'ref.id=src.thread_id'],
  ['tasksWithoutRun', 'agent_tasks', 'runs', ['run_id', 'thread_id'], 'ref.id=src.run_id AND ref.thread_id=src.thread_id'],
  ['submissionsWithoutRun', 'thread_submissions', 'runs', ['run_id', 'thread_id'], 'ref.id=src.run_id AND ref.thread_id=src.thread_id'],
  ['submissionsWithoutMessage', 'thread_submissions', 'messages', ['message_id', 'thread_id'], 'ref.id=src.message_id AND ref.thread_id=src.thread_id'],
  ['submissionsWithoutTask', 'thread_submissions', 'agent_tasks', ['task_id', 'thread_id', 'run_id'], 'ref.id=src.task_id AND ref.thread_id=src.thread_id AND ref.run_id=src.run_id'],
  ['finalsWithoutMessage', 'run_final_results', 'messages', ['message_id', 'thread_id'], 'ref.id=src.message_id AND ref.thread_id=src.thread_id'],
  ['finalsWithoutRun', 'run_final_results', 'runs', ['run_id', 'thread_id'], 'ref.id=src.run_id AND ref.thread_id=src.thread_id'],
  ['revisionsWithoutThread', 'thread_runtime_revisions', 'threads', ['thread_id'], 'ref.id=src.thread_id'],
  ['partialsWithoutRun', 'thread_runtime_partials', 'runs', ['run_id', 'thread_id'], 'ref.id=src.run_id AND ref.thread_id=src.thread_id'],
];
function integrityOf(db, tables) {
  const available = (name) => tables.some((t) => t.table === name && t.rows !== null);
  const unmatched = {}, absent = {};
  for (const [key, child, parent, keys, condition] of referenceChecks) {
    if (!available(child) || !available(parent)) { unmatched[key] = absent[key] = null; continue; }
    const nullCondition = keys.map((column) => `src.${identifier(column)} IS NULL`).join(' OR ');
    const source = `SELECT COUNT(*) AS n FROM ${identifier(child)} src WHERE`;
    absent[key] = Number(db.prepare(`${source} ${nullCondition}`).get().n);
    unmatched[key] = Number(db.prepare(`${source} NOT (${nullCondition}) AND NOT EXISTS (SELECT 1 FROM ${identifier(parent)} ref WHERE ${condition})`).get().n);
  }
  return { unmatched, absent };
}
function textEncodingOf(db, tables) {
  // PostgreSQL text rejects NUL. Count only; a future migration must preserve the exact bytes explicitly.
  const nulRows = Object.fromEntries(mapping.tables.filter((t) => t.classification !== 'derived_rebuild').map((entry) => {
    const available = tables.some((t) => t.table === entry.source && t.rows !== null);
    const textCols = entry.sourceColumns.filter((c) => c.type.toUpperCase() === 'TEXT');
    const where = textCols.map((c) => `instr(${identifier(c.name)},char(0))>0`).join(' OR ');
    return [entry.source, available ? (where ? count(db, entry.source, 'WHERE ' + where) : 0) : null];
  }));
  return { nulRows };
}
/** Read-only production-shape inventory. No row values, raw keys, or unknown identifiers leave this function. */
export function inspectProductionSnapshot(file) {
  const before = snapshotStat(file);
  const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const { tables, schema } = inspectTables(db);
    const recovery = recoveryOf(db, tables);
    const { unmatched: integrity, absent: absentReferences } = integrityOf(db, tables);
    const textEncoding = textEncodingOf(db, tables);
    // The normal server has no production PG Core repository yet, even if the source is empty.
    const blockers = ['production_repository_unavailable'];
    if (schema.missingTables.length || schema.driftedTables.length || schema.unexpectedTables) blockers.push('source_schema_drift');
    if (tables.some((t) => t.classification === 'not_implemented' || t.classification === 'pilot_contract_only' || t.classification === 'terminal_fixture_import')) blockers.push('incomplete_relational_migration');
    if ([recovery.activeRuns, recovery.unknownSubmissions, recovery.activeSubmissions, recovery.unresolvedDeliveries, recovery.partials].some((n) => n === null || n > 0)) blockers.push('unreconciled_execution');
    if (recovery.nonNativeSubmissions !== 0) blockers.push('legacy_runtime_migration_required');
    if (Object.values(integrity).some((n) => n === null || n > 0)) blockers.push('unmatched_legacy_references');
    if (Object.values(absentReferences).some((n) => n === null || n > 0)) blockers.push('nullable_legacy_references_require_mapping');
    if (Object.values(textEncoding.nulRows).some((n) => n === null || n > 0)) blockers.push('postgres_text_encoding_required');
    db.exec('COMMIT');
    const after = snapshotStat(file);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw Error(snapshotError);
    return { ready: false, sourceBytes: Number(before.size), schema, tables, coverage: coverageOf(tables), recovery, integrity, absentReferences, textEncoding, blockers };
  } finally { db.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = inspectProductionSnapshot(process.argv[2] || '');
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.ready ? 0 : 2;
  } catch {
    process.stderr.write('Production migration preflight refused the source; verify a private quiesced snapshot and matching table matrix.\n');
    process.exitCode = 1;
  }
}
