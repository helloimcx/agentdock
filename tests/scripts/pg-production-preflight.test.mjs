import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectProductionSnapshot } from '../../scripts/pg-production-preflight.mjs';
const map = JSON.parse(readFileSync(new URL('../../docs/migration/core-pg-table-map.json', import.meta.url), 'utf8'));
const quoted = (x) => `"${x}"`;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pg-production-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'core.snapshot.sqlite');
  const db = new DatabaseSync(path);
  for (const entry of map.tables) {
    const cols = entry.sourceColumns.map((c) => `${quoted(c.name)} ${c.type}${c.notNull ? ' NOT NULL' : ''}`);
    const pk = entry.sourceColumns.filter((c) => c.pkOrdinal).sort((a, b) => a.pkOrdinal - b.pkOrdinal);
    if (pk.length) cols.push(`PRIMARY KEY (${pk.map((c) => quoted(c.name)).join(',')})`);
    db.exec(`CREATE TABLE ${quoted(entry.source)} (${cols.join(',')})`);
  }
  chmodSync(path, 0o600);
  return { dir, path, db };
}
function addRow(db, table, values) {
  const cols = map.tables.find((t) => t.source === table).sourceColumns;
  const args = cols.map((c) => Object.hasOwn(values, c.name) ? values[c.name] : (c.type === 'INTEGER' ? 0 : 'fixture-secret-do-not-emit'));
  db.prepare(`INSERT INTO ${quoted(table)} (${cols.map((c) => quoted(c.name)).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...args);
}
test('preflight counts all mapped relations and blocks pilot-only production migration without exposing values', (t) => {
  const { path, db } = fixture(t);
  addRow(db, 'mesh_nodes', { id: 'node-1' });
  addRow(db, 'threads', { id: 'thread-1', agent_type: 'claudecode' });
  addRow(db, 'runs', { id: 'run-1', thread_id: 'thread-1', status: 'running' });
  addRow(db, 'messages', { id: 'message-orphan', thread_id: 'missing-thread', content: 'fixture-secret\0-do-not-emit', seq: 0 });
  addRow(db, 'thread_submissions', { id: 's1', runtime_type: 'hermes', status: 'unknown' });
  addRow(db, 'thread_submissions', { id: 's2', thread_id: 'thread-1', run_id: 'run-1', message_id: null, task_id: null, runtime_type: 'pi-durable', status: 'completed' });
  db.close();
  const before = readFileSync(path);
  const result = inspectProductionSnapshot(path);
  assert.equal(result.ready, false);
  assert.equal(result.tables.length, 60);
  assert.equal(result.coverage.not_implemented.nonemptyTables, 1);
  assert.equal(result.coverage.not_implemented.rows, 1);
  assert.equal(result.recovery.activeRuns, 1);
  assert.equal(result.recovery.unknownSubmissions, 1);
  assert.equal(result.recovery.nonNativeSubmissions, 1);
  assert.equal(result.integrity.messagesWithoutThread, 1);
  assert.equal(result.integrity.submissionsWithoutRun, 1);
  assert.equal(result.absentReferences.submissionsWithoutMessage, 1);
  assert.ok(result.blockers.includes('unmatched_legacy_references'));
  assert.equal(result.textEncoding.nulRows.messages, 1);
  assert.ok(result.blockers.includes('postgres_text_encoding_required'));
  assert.ok(result.blockers.includes('production_repository_unavailable'));
  assert.ok(result.blockers.includes('unreconciled_execution'));
  assert.equal(JSON.stringify(result).includes('fixture-secret-do-not-emit'), false);
  assert.deepEqual(readFileSync(path), before);
  const cli = spawnSync(process.execPath, ['scripts/pg-production-preflight.mjs', path], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.equal(JSON.parse(cli.stdout).ready, false);
});
test('preflight flags unexpected tables and column drift without echoing unmapped names or content', (t) => {
  const { path, db } = fixture(t);
  db.exec('CREATE TABLE secret_unmapped_name (value TEXT); ALTER TABLE threads ADD COLUMN unexpected_secret TEXT');
  db.close();
  const result = inspectProductionSnapshot(path);
  assert.equal(result.schema.unexpectedTables, 1);
  assert.ok(result.schema.driftedTables.includes('threads'));
  assert.ok(result.blockers.includes('source_schema_drift'));
  assert.equal(JSON.stringify(result).includes('unexpected_secret'), false);
  assert.equal(JSON.stringify(result).includes('secret_unmapped_name'), false);
});
test('preflight refuses live names, symlinks, SQLite sidecars and non-private snapshots', (t) => {
  const { path, dir, db } = fixture(t);
  db.close();
  const linked = join(dir, 'linked.snapshot.sqlite');
  symlinkSync(path, linked);
  assert.throws(() => inspectProductionSnapshot(linked), /private offline snapshot/);
  const sidecar = path + '-wal';
  writeFileSync(sidecar, '');
  assert.throws(() => inspectProductionSnapshot(path), /private offline snapshot/);
  rmSync(sidecar);
  chmodSync(path, 0o644);
  assert.throws(() => inspectProductionSnapshot(path), /private offline snapshot/);
});

test('preflight refuses hardlink aliases to an active WAL database even when the alias has no sidecar', (t) => {
  const { dir, path, db } = fixture(t);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    addRow(db, 'mesh_nodes', { id: 'fixture-node' });
    const alias = join(dir, 'alias.snapshot.sqlite');
    linkSync(path, alias);
    assert.throws(() => inspectProductionSnapshot(alias), /private offline snapshot/);
  } finally { db.close(); }
});
