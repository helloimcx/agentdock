import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import { LocalCoreTraceStore } from '../../apps/daemon/src/acp/store/trace-store.js';

const NOW = '2026-12-20T09:00:00.000Z';
const THREAD_ID = 'thread:telemetry-isolation::00000000-0000-4000-8000-000000000010';
const RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000';

function createSeededDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db);
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    'workspace-telemetry',
    '00000000-0000-4000-8000-000000000010',
    `pi:workspace-telemetry:00000000-0000-4000-8000-000000000010`,
    'Telemetry isolation',
    'pi',
    NOW,
    NOW,
  );
  db.prepare(`
    INSERT INTO runs (
      id, thread_id, status, started_at, updated_at, lifecycle_state, workspace_id,
      principal_id, kind, current_attempt_epoch
    ) VALUES (?, ?, 'completed', ?, ?, 'completed', 'workspace-telemetry', 'principal:local', 'external', 1)
  `).run(RUN_ID, THREAD_ID, NOW, NOW);
  db.prepare(`
    INSERT INTO run_events (
      id, run_id, seq, schema_version, type, attempt_epoch, payload_json, created_at
    ) VALUES (?, ?, 1, 1, 'run.started', 1, '{"source":"test"}', ?)
  `).run('event:telemetry-isolation-1', RUN_ID, NOW);
  db.prepare(`
    INSERT INTO run_spans (
      id, run_id, kind, name, status, started_at
    ) VALUES (?, ?, 'agent', 'expired-diagnostic-span', 'completed', '2000-01-01T00:00:00.000Z')
  `).run('span:telemetry-isolation-expired', RUN_ID);
  db.exec(`
    CREATE TRIGGER block_span_retention_prune
    BEFORE DELETE ON run_spans
    BEGIN
      SELECT RAISE(ABORT, 'diagnostic storage unavailable');
    END;
  `);
  return db;
}

test('diagnostic span pruning failure cannot mutate authoritative Run state or events', () => {
  const db = createSeededDatabase();
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const beforeRun = db.prepare('SELECT * FROM runs WHERE id = ?').get(RUN_ID);
    const beforeEvents = db.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq').all(RUN_ID);
    const traceStore = new LocalCoreTraceStore(db);

    const inserted = traceStore.insertSpan({
      id: 'span:telemetry-isolation-active',
      runId: RUN_ID,
      kind: 'model_call',
      name: 'retained diagnostic span after failed prune',
    });

    assert.equal(inserted.id, 'span:telemetry-isolation-active');
    assert.deepEqual(db.prepare('SELECT * FROM runs WHERE id = ?').get(RUN_ID), beforeRun);
    assert.deepEqual(
      db.prepare('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq').all(RUN_ID),
      beforeEvents,
    );
    assert.ok(
      db.prepare('SELECT 1 FROM run_spans WHERE id = ?').get('span:telemetry-isolation-expired'),
      'the blocked prune must not silently delete diagnostic rows through another path',
    );
    assert.ok(warnings.some((message) => message.includes('Span retention prune failed')));
  } finally {
    console.warn = originalWarn;
    db.close();
  }
});
