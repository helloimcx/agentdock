import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { DeliveryOutboxStore } from '../../apps/daemon/src/acp/store/delivery-outbox-store.js';
import { ButlerStore } from '../../apps/daemon/src/acp/store/butler-store.js';
import {
  defineSqlMigration,
  runSqliteMigrations,
  type SqliteMigration,
} from '../../apps/daemon/src/acp/store/migrations/runner.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import { MeshStore } from '../../apps/daemon/src/mesh/mesh-store.js';

const NOW = '2026-12-20T09:00:00.000Z';
const THREAD_ID = 'thread:legacy-history::00000000-0000-4000-8000-000000000010';
const RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000101:1734685200000';

function legacyCoreDatabase(db: DatabaseSync): void {
  ensureLocalCoreAcpSchema(db);
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    THREAD_ID,
    'workspace-history',
    '00000000-0000-4000-8000-000000000010',
    'pi:workspace-history:00000000-0000-4000-8000-000000000010',
    'History thread',
    'pi',
    NOW,
    NOW,
  );
  db.prepare(`
    INSERT INTO messages (id, thread_id, role, content, timestamp, kind, seq)
    VALUES (?, ?, 'assistant', 'Legacy snapshot message', ?, 'final', 1)
  `).run('message:legacy-history-1', THREAD_ID, NOW);
  db.prepare(`
    INSERT INTO runs (id, thread_id, status, started_at, updated_at)
    VALUES (?, ?, 'completed', ?, ?)
  `).run(RUN_ID, THREAD_ID, NOW, NOW);
  db.exec(`
    CREATE TABLE thread_runtime_revisions (
      thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE thread_runtime_partials (
      thread_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, message_id TEXT NOT NULL,
      content TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO thread_runtime_revisions VALUES (?, 7)').run(THREAD_ID);
  db.prepare('INSERT INTO thread_runtime_partials VALUES (?, ?, ?, ?, ?)')
    .run(THREAD_ID, RUN_ID, 'message:legacy-history-1', 'partial history', NOW);

  const deliveries = new DeliveryOutboxStore(db);
  deliveries.enqueue({
    ownerRunId: 'automation-run:11111111-1111-4111-8111-111111111111',
    ownerKind: 'automation',
    workspaceId: 'workspace-history',
    platform: 'local',
    route: { type: 'thread', channelId: 'channel:local:history', threadId: THREAD_ID },
    threadId: THREAD_ID,
    acpRunId: RUN_ID,
    content: 'Legacy outbox report',
  });

  new MeshStore(db);
  db.prepare('INSERT INTO mesh_executions VALUES (?, ?, ?)').run(
    'mesh-request:22222222-2222-4222-8222-222222222222',
    'node:33333333-3333-4333-8333-333333333333',
    JSON.stringify({ id: 'mesh-request:22222222-2222-4222-8222-222222222222', status: 'completed' }),
  );
  db.prepare('INSERT INTO mesh_operations VALUES (?, ?, ?, ?)').run(
    'mesh-operation:44444444-4444-4444-8444-444444444444',
    'node:33333333-3333-4333-8333-333333333333',
    'mesh-request:22222222-2222-4222-8222-222222222222',
    'a'.repeat(64),
  );

  const automationId = 'automation:55555555-5555-4555-8555-555555555555';
  const evaluationId = 'automation-evaluation:66666666-6666-4666-8666-666666666666';
  db.prepare(`
    INSERT INTO automations (
      id, workspace_id, title, enabled, health, activation_json, condition_json,
      action_json, delivery_json, policies_json, created_at, updated_at
    ) VALUES (?, ?, ?, 1, 'healthy', '{}', '{}', '{}', '{}', '{}', ?, ?)
  `).run(automationId, 'workspace-history', 'Preserved automation', NOW, NOW);
  db.prepare(`
    INSERT INTO automation_evaluations (
      id, automation_id, status, activation_kind, started_at, evaluation_json
    ) VALUES (?, ?, 'matched', 'schedule', ?, '{}')
  `).run(evaluationId, automationId, NOW);
  db.prepare(`
    INSERT INTO automation_runs (
      id, automation_id, evaluation_id, status, created_at, run_json
    ) VALUES (?, ?, ?, 'completed', ?, ?)
  `).run(
    'automation-run:77777777-7777-4777-8777-777777777777',
    automationId,
    evaluationId,
    NOW,
    JSON.stringify({ id: 'automation-run:77777777-7777-4777-8777-777777777777', acpRunId: RUN_ID }),
  );

  const jobId = 'scheduled-job:88888888-8888-4888-8888-888888888888';
  db.prepare(`
    INSERT INTO scheduled_jobs (
      id, workspace_id, platform, route_type, route_config, trigger_type,
      cron_expr, prompt_template, created_at, updated_at
    ) VALUES (?, ?, 'local', 'thread', '{}', 'cron', '0 * * * *', 'Run schedule', ?, ?)
  `).run(jobId, 'workspace-history', NOW, NOW);
  db.prepare(`
    INSERT INTO scheduled_job_runs (
      id, job_id, status, triggered_at, thread_id, run_id
    ) VALUES (?, ?, 'completed', ?, ?, ?)
  `).run(
    'jobrun:99999999-9999-4999-8999-999999999999',
    jobId,
    NOW,
    THREAD_ID,
    RUN_ID,
  );

  const butler = new ButlerStore(db);
  assert.ok(butler);
  db.prepare(`
    INSERT INTO butler_tasks (id, owner_thread_id, request_id, digest, data)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    'butler-task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    THREAD_ID,
    'request:butler-history',
    'b'.repeat(64),
    JSON.stringify({ id: 'butler-task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
  );
  db.prepare(`
    INSERT INTO butler_delegations (id, task_id, data)
    VALUES (?, ?, ?)
  `).run(
    'butler-delegation:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'butler-task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    JSON.stringify({
      id: 'butler-delegation:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      runId: RUN_ID,
    }),
  );
  db.prepare(`
    INSERT INTO butler_operations (id, delegation_id, request_id, data)
    VALUES (?, ?, ?, ?)
  `).run(
    'butler-operation:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'butler-delegation:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'request:butler-operation-history',
    JSON.stringify({
      id: 'butler-operation:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      runId: RUN_ID,
    }),
  );
}

test('interrupted backfill rolls back cleanly and restart applies it once without duplicates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const base: SqliteMigration = defineSqlMigration({
      version: 1,
      name: 'legacy-base',
      sql: `
        CREATE TABLE legacy_items (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO legacy_items VALUES ('item-1', 'original');
      `,
    });
    runSqliteMigrations(db, [base], { now: () => new Date(NOW) });

    const interrupted: SqliteMigration = {
      version: 2,
      name: 'backfill-canonical-fields',
      checksum: 'b'.repeat(64),
      apply(database) {
        database.exec(`
          CREATE TABLE backfilled_items (id TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO backfilled_items SELECT id, value FROM legacy_items;
        `);
        throw new Error('simulated process interruption during backfill');
      },
    };
    assert.throws(
      () => runSqliteMigrations(db, [base, interrupted], { now: () => new Date(NOW) }),
      /simulated process interruption/,
    );
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 1);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as { count: number }).count,
      1,
    );
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backfilled_items'").get(),
      undefined,
    );

    const resumed: SqliteMigration = defineSqlMigration({
      version: 2,
      name: 'backfill-canonical-fields',
      sql: `
        CREATE TABLE backfilled_items (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT OR IGNORE INTO backfilled_items SELECT id, value FROM legacy_items;
      `,
    });
    const first = runSqliteMigrations(db, [base, resumed], { now: () => new Date(NOW) });
    const second = runSqliteMigrations(db, [base, resumed], { now: () => new Date(NOW) });
    assert.deepEqual(first.appliedVersions, [2]);
    assert.deepEqual(second.appliedVersions, []);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM backfilled_items').get() as { count: number }).count,
      1,
    );
  } finally {
    db.close();
  }
});

test('repeated upgrade preserves legacy snapshots, outbox, Pi Durable and Mesh histories', () => {
  const db = new DatabaseSync(':memory:');
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-migration-history-'));
  const durablePath = join(directory, 'pi-durable.sqlite');
  try {
    legacyCoreDatabase(db);
    const durable = new DatabaseSync(durablePath);
    durable.exec('CREATE TABLE durable_submissions (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    durable.prepare('INSERT INTO durable_submissions VALUES (?, ?)')
      .run('durable-submission:55555555-5555-4555-8555-555555555555', 'completed');
    durable.close();

    const snapshot = () => ({
      revisions: db.prepare('SELECT * FROM thread_runtime_revisions ORDER BY thread_id').all(),
      partials: db.prepare('SELECT * FROM thread_runtime_partials ORDER BY thread_id').all(),
      deliveries: db.prepare('SELECT * FROM delivery_outbox ORDER BY id').all(),
      meshExecutions: db.prepare('SELECT * FROM mesh_executions ORDER BY id').all(),
      meshOperations: db.prepare('SELECT * FROM mesh_operations ORDER BY operation_id').all(),
      runs: db.prepare('SELECT id, thread_id, status, started_at, updated_at FROM runs ORDER BY id').all(),
      automationRuns: db.prepare('SELECT * FROM automation_runs ORDER BY id').all(),
      scheduledRuns: db.prepare('SELECT * FROM scheduled_job_runs ORDER BY id').all(),
      butlerTasks: db.prepare('SELECT * FROM butler_tasks ORDER BY id').all(),
      butlerDelegations: db.prepare('SELECT * FROM butler_delegations ORDER BY id').all(),
      butlerOperations: db.prepare('SELECT * FROM butler_operations ORDER BY id').all(),
    });
    const before = snapshot();

    const first = runLocalCoreMigrations(db);
    const afterFirst = snapshot();
    const second = runLocalCoreMigrations(db);
    const afterSecond = snapshot();

    assert.equal(first.currentVersion, 10);
    assert.deepEqual(first.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(second.appliedVersions, []);
    assert.deepEqual(afterFirst, before);
    assert.deepEqual(afterSecond, before);
    assert.equal(
      (afterFirst.automationRuns[0] as { id: string }).id,
      'automation-run:77777777-7777-4777-8777-777777777777',
    );
    assert.equal(
      (afterFirst.scheduledRuns[0] as { id: string }).id,
      'jobrun:99999999-9999-4999-8999-999999999999',
    );
    assert.equal(
      (afterFirst.butlerTasks[0] as { id: string }).id,
      'butler-task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    assert.equal(
      (afterFirst.butlerDelegations[0] as { id: string }).id,
      'butler-delegation:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    );
    assert.equal(
      (afterFirst.butlerOperations[0] as { id: string }).id,
      'butler-operation:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM run_events').get() as { count: number }).count,
      0,
    );

    const reopenedDurable = new DatabaseSync(durablePath);
    try {
      assert.deepEqual(
        reopenedDurable.prepare('SELECT * FROM durable_submissions').all().map((row) => ({ ...row })),
        [{ id: 'durable-submission:55555555-5555-4555-8555-555555555555', status: 'completed' }],
      );
    } finally {
      reopenedDurable.close();
    }
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
