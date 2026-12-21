import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import {
  localCoreMigrations,
  runLocalCoreMigrations,
  securityFoundationMigration,
} from '../../apps/daemon/src/acp/store/migrations/index.js';
import {
  defineRuntimeSqlMigration,
  defineSqlMigration,
  runSqliteMigrations,
  SqliteMigrationError,
  type SqliteMigration,
} from '../../apps/daemon/src/acp/store/migrations/runner.js';
import { executionAuthorityMigration } from '../../apps/daemon/src/acp/store/migrations/002-execution-authority.js';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';

const FIXED_TIME = new Date('2026-12-20T08:00:00.000Z');
const SECRET_COLUMNS = [
  'id',
  'ref',
  'purpose',
  'owner_id',
  'version',
  'key_version',
  'nonce',
  'ciphertext',
  'tag',
  'metadata_json',
  'state',
  'created_at',
  'updated_at',
];

type ColumnInfo = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

type LedgerRow = {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
  duration_ms: number;
  outcome: string;
};

function withMemoryDb(run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:');
  try {
    run(db);
  } finally {
    db.close();
  }
}

function pragmaNumber(db: DatabaseSync, pragma: 'foreign_keys' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number | bigint> | undefined;
  return Number(row?.[pragma] ?? 0);
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function tableColumns(db: DatabaseSync, table: string): ColumnInfo[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]).map((row) => ({ ...row }));
}

function ledgerRows(db: DatabaseSync): LedgerRow[] {
  return (db.prepare(`
    SELECT version, name, checksum, applied_at, duration_ms, outcome
    FROM schema_migrations
    ORDER BY version ASC
  `).all() as LedgerRow[]).map((row) => ({ ...row }));
}

function customMigration(
  version: number,
  name: string,
  apply: (db: DatabaseSync) => void,
  checksum = createHash('sha256').update(`${version}:${name}:custom`).digest('hex'),
): SqliteMigration {
  return { version, name, checksum, apply };
}

function isMigrationError(code: string, pattern: RegExp) {
  return (error: unknown): boolean => {
    if (!(error instanceof SqliteMigrationError)) return false;
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  };
}

test('fresh database creates the security foundation schema and migration ledger', () => {
  withMemoryDb((db) => {
    db.exec('PRAGMA foreign_keys = OFF');
    const result = runSqliteMigrations(db, [securityFoundationMigration], { now: () => FIXED_TIME });

    assert.deepEqual(result, {
      previousVersion: 0,
      currentVersion: 1,
      appliedVersions: [1],
    });
    assert.equal(pragmaNumber(db, 'user_version'), 1);
    assert.equal(pragmaNumber(db, 'foreign_keys'), 1);
    assert.equal(db.isTransaction, false);
    assert.equal(localCoreMigrations[0], securityFoundationMigration);

    const migrationColumns = tableColumns(db, 'schema_migrations');
    assert.deepEqual(migrationColumns.map((column) => column.name), [
      'version',
      'name',
      'checksum',
      'applied_at',
      'duration_ms',
      'outcome',
    ]);
    assert.equal(migrationColumns.find((column) => column.name === 'version')?.pk, 1);

    const rows = ledgerRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].version, 1);
    assert.equal(rows[0].name, 'security-foundation');
    assert.equal(rows[0].checksum, securityFoundationMigration.checksum);
    assert.match(rows[0].checksum, /^[a-f0-9]{64}$/);
    assert.equal(rows[0].applied_at, FIXED_TIME.toISOString());
    assert.equal(Number.isInteger(rows[0].duration_ms), true);
    assert.ok(rows[0].duration_ms >= 0);
    assert.equal(rows[0].outcome, 'applied');

    const secretColumns = tableColumns(db, 'secrets');
    assert.deepEqual(secretColumns.map((column) => column.name), SECRET_COLUMNS);
    const secretColumnsByName = new Map(secretColumns.map((column) => [column.name, column]));
    assert.equal(secretColumnsByName.get('id')?.pk, 1);
    assert.equal(secretColumnsByName.get('ref')?.notnull, 1);
    assert.equal(secretColumnsByName.get('purpose')?.notnull, 1);
    assert.equal(secretColumnsByName.get('owner_id')?.notnull, 0);
    assert.equal(secretColumnsByName.get('version')?.notnull, 1);
    assert.equal(secretColumnsByName.get('key_version')?.notnull, 1);
    assert.equal(secretColumnsByName.get('nonce')?.notnull, 0);
    assert.equal(secretColumnsByName.get('ciphertext')?.notnull, 0);
    assert.equal(secretColumnsByName.get('tag')?.notnull, 0);
    assert.equal(secretColumnsByName.get('metadata_json')?.notnull, 1);
    assert.equal(secretColumnsByName.get('state')?.notnull, 1);
    assert.equal(secretColumnsByName.get('created_at')?.notnull, 1);
    assert.equal(secretColumnsByName.get('updated_at')?.notnull, 1);

    const indexes = db.prepare('PRAGMA index_list(secrets)').all() as Array<{ name: string; unique: number }>;
    const indexColumns = indexes.map((index) => ({
      name: index.name,
      unique: index.unique,
      columns: (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>).map((column) => column.name),
    }));
    assert.ok(indexColumns.some((index) => index.columns.join(',') === 'purpose,owner_id'));
    assert.ok(indexColumns.some((index) => index.unique === 1 && index.columns.join(',') === 'ref'));

    const insert = db.prepare(`
      INSERT INTO secrets (
        id, ref, purpose, owner_id, version, key_version, nonce, ciphertext, tag, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = FIXED_TIME.toISOString();
    insert.run(
      'secret:11111111-1111-4111-8111-111111111111',
      'provider:openai:api-key',
      'provider-credential',
      'principal:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      1,
      1,
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6]),
      new Uint8Array([7, 8, 9]),
      'active',
      now,
      now,
    );
    const stored = db.prepare('SELECT metadata_json FROM secrets WHERE id = ?').get(
      'secret:11111111-1111-4111-8111-111111111111',
    ) as { metadata_json: string };
    assert.equal(stored.metadata_json, '{}');

    insert.run(
      'secret:22222222-2222-4222-8222-222222222222',
      'provider:anthropic:api-key',
      'provider-credential',
      null,
      1,
      1,
      null,
      null,
      null,
      'deleted',
      now,
      now,
    );
    assert.throws(() => insert.run(
      'secret:33333333-3333-4333-8333-333333333333',
      'provider:openai:api-key',
      'provider-credential',
      null,
      1,
      1,
      null,
      null,
      null,
      'active',
      now,
      now,
    ), /UNIQUE constraint failed: secrets\.ref/);
  });
});

test('upgrade from the legacy schema preserves legacy tables and rows', () => {
  withMemoryDb((db) => {
    ensureLocalCoreAcpSchema(db);
    const threadId = 'thread:legacy-workspace::00000000-0000-4000-8000-000000000001';
    const createdAt = '2026-12-19T00:00:00.000Z';
    db.prepare(`
      INSERT INTO threads (
        id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      threadId,
      'legacy-workspace',
      '00000000-0000-4000-8000-000000000001',
      'pi:legacy-workspace:00000000-0000-4000-8000-000000000001',
      'Legacy thread',
      'pi',
      createdAt,
      createdAt,
    );

    const legacyObjects = (db.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%'
      ORDER BY type, name
    `).all() as Array<{ type: string; name: string; sql: string }>).map((row) => ({ ...row }));

    const result = runSqliteMigrations(db, [securityFoundationMigration], { now: () => FIXED_TIME });
    assert.equal(result.previousVersion, 0);
    assert.equal(result.currentVersion, 1);
    assert.deepEqual(result.appliedVersions, [1]);

    const objectsAfter = (db.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%'
      ORDER BY type, name
    `).all() as Array<{ type: string; name: string; sql: string }>).map((row) => ({ ...row }));
    for (const legacyObject of legacyObjects) {
      assert.deepEqual(
        objectsAfter.find((object) => object.type === legacyObject.type && object.name === legacyObject.name),
        legacyObject,
      );
    }

    const thread = db.prepare('SELECT workspace_id, title FROM threads WHERE id = ?').get(threadId) as {
      workspace_id: string;
      title: string;
    };
    assert.equal(thread.workspace_id, 'legacy-workspace');
    assert.equal(thread.title, 'Legacy thread');
    assert.equal(tableExists(db, 'schema_migrations'), true);
    assert.equal(tableExists(db, 'secrets'), true);
    assert.equal(pragmaNumber(db, 'user_version'), 1);
  });
});

test('LocalCoreAcpStore migrates legacy stores and reopening is an idempotent no-op', () => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'agentdock-migration-store-'));
  const dbPath = join(userDataPath, 'runtime', 'local-core.db');
  const threadId = 'thread:legacy-workspace::00000000-0000-4000-8000-000000000002';
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    const legacyDb = new DatabaseSync(dbPath);
    ensureLocalCoreAcpSchema(legacyDb);
    const createdAt = '2026-12-19T00:00:00.000Z';
    legacyDb.prepare(`
      INSERT INTO threads (
        id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      threadId,
      'legacy-workspace',
      '00000000-0000-4000-8000-000000000002',
      'pi:legacy-workspace:00000000-0000-4000-8000-000000000002',
      'Legacy store thread',
      'pi',
      createdAt,
      createdAt,
    );
    legacyDb.close();

    const store = new LocalCoreAcpStore(userDataPath);
    assert.equal(store.getThread(threadId, []).title, 'Legacy store thread');
    store.close();

    const db = new DatabaseSync(dbPath);
    try {
      assert.equal(tableExists(db, 'secrets'), true);
      assert.equal(tableExists(db, 'thread_runtime_revisions'), true);
      const beforeReopen = ledgerRows(db);
      assert.equal(beforeReopen.length, 10);
      assert.deepEqual(beforeReopen.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

      const reopened = runLocalCoreMigrations(db, { now: () => new Date('2030-01-01T00:00:00.000Z') });
      assert.deepEqual(reopened, {
        previousVersion: 10,
        currentVersion: 10,
        appliedVersions: [],
      });
      assert.deepEqual(ledgerRows(db), beforeReopen);
      assert.equal(pragmaNumber(db, 'user_version'), 10);
    } finally {
      db.close();
    }

    const restartedStore = new LocalCoreAcpStore(userDataPath);
    assert.equal(restartedStore.getThread(threadId, []).title, 'Legacy store thread');
    restartedStore.close();
  } finally {
    rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('a failed migration rolls back all pending DDL, ledger rows, and user_version', () => {
  withMemoryDb((db) => {
    const first = defineSqlMigration({
      version: 1,
      name: 'create-first',
      sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    });
    const second = customMigration(2, 'failing-second', (innerDb) => {
      innerDb.exec(`
        CREATE TABLE second_table (id TEXT PRIMARY KEY);
        INSERT INTO first_table (id) VALUES ('row:00000000-0000-4000-8000-000000000001');
      `);
      throw new Error('simulated migration failure');
    });

    assert.throws(
      () => runSqliteMigrations(db, [first, second]),
      /simulated migration failure/,
    );
    assert.equal(tableExists(db, 'schema_migrations'), false);
    assert.equal(tableExists(db, 'first_table'), false);
    assert.equal(tableExists(db, 'second_table'), false);
    assert.equal(pragmaNumber(db, 'user_version'), 0);
    assert.equal(pragmaNumber(db, 'foreign_keys'), 1);
    assert.equal(db.isTransaction, false);
  });
});

test('a failed upgrade preserves applied migrations and rolls back pending work', () => {
  withMemoryDb((db) => {
    const first = defineSqlMigration({
      version: 1,
      name: 'create-first',
      sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    });
    runSqliteMigrations(db, [first]);
    db.prepare('INSERT INTO first_table (id) VALUES (?)').run('row:00000000-0000-4000-8000-000000000002');
    const ledgerBefore = ledgerRows(db);

    const failingSecond = customMigration(2, 'failing-second', (innerDb) => {
      innerDb.exec('CREATE TABLE second_table (id TEXT PRIMARY KEY);');
      innerDb.prepare('INSERT INTO first_table (id) VALUES (?)').run('row:00000000-0000-4000-8000-000000000003');
      throw new Error('simulated upgrade failure');
    });

    assert.throws(
      () => runSqliteMigrations(db, [first, failingSecond]),
      /simulated upgrade failure/,
    );
    assert.deepEqual(ledgerRows(db), ledgerBefore);
    assert.equal(tableExists(db, 'second_table'), false);
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM first_table').get() as { count: number }).count, 1);
    assert.equal(pragmaNumber(db, 'user_version'), 1);
    assert.equal(db.isTransaction, false);
  });
});

test('changed historical migration checksum fails closed before pending migrations run', () => {
  withMemoryDb((db) => {
    const original = defineSqlMigration({
      version: 1,
      name: 'create-first',
      sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    });
    runSqliteMigrations(db, [original]);
    const ledgerBefore = ledgerRows(db);

    const drifted = defineSqlMigration({
      version: 1,
      name: 'create-first',
      sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY, extra TEXT);',
    });
    const pending = defineSqlMigration({
      version: 2,
      name: 'create-pending',
      sql: 'CREATE TABLE pending_table (id TEXT PRIMARY KEY);',
    });

    assert.throws(
      () => runSqliteMigrations(db, [drifted, pending]),
      isMigrationError('CHECKSUM_MISMATCH', /checksum/i),
    );
    assert.deepEqual(ledgerRows(db), ledgerBefore);
    assert.equal(tableExists(db, 'pending_table'), false);
    assert.equal(pragmaNumber(db, 'user_version'), 1);
  });
});

test('runtime migration checksums change when implementation functions change', () => {
  const originalHelper = (db: DatabaseSync) => {
    db.exec('CREATE TABLE first_table (id TEXT PRIMARY KEY);');
  };
  const original = defineRuntimeSqlMigration({
    version: 1,
    name: 'runtime-first',
    sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    implementation: [originalHelper],
    apply(db) {
      originalHelper(db);
    },
  });
  const changedHelper = (db: DatabaseSync) => {
    db.exec('CREATE TABLE first_table (id TEXT PRIMARY KEY, extra TEXT);');
  };
  const changed = defineRuntimeSqlMigration({
    version: 1,
    name: 'runtime-first',
    sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    implementation: [changedHelper],
    apply(db) {
      changedHelper(db);
    },
  });
  assert.notEqual(original.checksum, changed.checksum);

  withMemoryDb((db) => {
    runSqliteMigrations(db, [original]);
    assert.throws(
      () => runSqliteMigrations(db, [changed]),
      isMigrationError('CHECKSUM_MISMATCH', /checksum/i),
    );
  });
});

test('execution authority migration backfills rows when canonical columns already exist', () => {
  withMemoryDb((db) => {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL
      );
      CREATE TABLE approval_requests (
        id TEXT PRIMARY KEY
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT '2026-12-19T00:00:00.000Z',
        updated_at TEXT NOT NULL DEFAULT '2026-12-19T00:00:00.000Z',
        lifecycle_state TEXT NOT NULL DEFAULT 'queued',
        workspace_id TEXT,
        principal_id TEXT,
        kind TEXT NOT NULL DEFAULT 'legacy',
        legacy_baseline INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.prepare('INSERT INTO threads (id, workspace_id) VALUES (?, ?)').run(
      'thread:legacy-workspace::00000000-0000-4000-8000-000000000009',
      'legacy-workspace',
    );
    db.prepare(`
      INSERT INTO runs (id, thread_id, status, lifecycle_state, workspace_id, principal_id, kind, legacy_baseline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'run:legacy::00000000-0000-4000-8000-000000000010',
      'thread:legacy-workspace::00000000-0000-4000-8000-000000000009',
      'running',
      'queued',
      null,
      null,
      '',
      0,
    );
    db.prepare(`
      INSERT INTO runs (id, thread_id, status, lifecycle_state, workspace_id, principal_id, kind, legacy_baseline)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'run:legacy::00000000-0000-4000-8000-000000000011',
      'thread:legacy-workspace::00000000-0000-4000-8000-000000000009',
      'awaiting_input',
      'waiting_approval',
      null,
      'principal:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'managed',
      1,
    );

    const migration = {
      ...executionAuthorityMigration,
      version: 1,
      apply(db: DatabaseSync) {
        executionAuthorityMigration.apply(db);
      },
    };
    const result = runSqliteMigrations(db, [migration], { now: () => FIXED_TIME });
    assert.deepEqual(result.appliedVersions, [1]);

    const rows = db.prepare(`
      SELECT id, lifecycle_state, workspace_id, principal_id, kind, legacy_baseline
      FROM runs
      ORDER BY id ASC
    `).all() as Array<{
      id: string;
      lifecycle_state: string;
      workspace_id: string | null;
      principal_id: string | null;
      kind: string;
      legacy_baseline: number;
    }>;
    const normalizedRows = rows.map((row) => ({ ...row }));
    assert.deepEqual(normalizedRows, [
      {
        id: 'run:legacy::00000000-0000-4000-8000-000000000010',
        lifecycle_state: 'running',
        workspace_id: 'legacy-workspace',
        principal_id: 'principal:legacy',
        kind: 'legacy',
        legacy_baseline: 1,
      },
      {
        id: 'run:legacy::00000000-0000-4000-8000-000000000011',
        lifecycle_state: 'waiting_approval',
        workspace_id: 'legacy-workspace',
        principal_id: 'principal:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kind: 'managed',
        legacy_baseline: 1,
      },
    ]);
  });
});

test('a tampered ledger checksum fails closed', () => {
  withMemoryDb((db) => {
    const first = defineSqlMigration({
      version: 1,
      name: 'create-first',
      sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
    });
    runSqliteMigrations(db, [first]);
    db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 1').run('0'.repeat(64));
    const ledgerBefore = ledgerRows(db);

    assert.throws(
      () => runSqliteMigrations(db, [first]),
      isMigrationError('CHECKSUM_MISMATCH', /checksum/i),
    );
    assert.deepEqual(ledgerRows(db), ledgerBefore);
    assert.equal(pragmaNumber(db, 'user_version'), 1);
  });
});

test('a database newer than the code fails closed without mutation', () => {
  withMemoryDb((db) => {
    const first = defineSqlMigration({
      version: 1,
      name: 'one',
      sql: 'CREATE TABLE one_table (id TEXT PRIMARY KEY);',
    });
    const second = defineSqlMigration({
      version: 2,
      name: 'two',
      sql: 'CREATE TABLE two_table (id TEXT PRIMARY KEY);',
    });
    runSqliteMigrations(db, [first, second]);
    const ledgerBefore = ledgerRows(db);
    const objectsBefore = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();

    assert.throws(
      () => runSqliteMigrations(db, [first]),
      isMigrationError('DATABASE_VERSION_NEWER', /newer/i),
    );
    assert.equal(pragmaNumber(db, 'user_version'), 2);
    assert.deepEqual(ledgerRows(db), ledgerBefore);
    assert.deepEqual(
      db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      objectsBefore,
    );
  });

  withMemoryDb((db) => {
    db.exec('PRAGMA user_version = 4');
    const first = defineSqlMigration({
      version: 1,
      name: 'one',
      sql: 'CREATE TABLE one_table (id TEXT PRIMARY KEY);',
    });

    assert.throws(
      () => runSqliteMigrations(db, [first]),
      isMigrationError('DATABASE_VERSION_NEWER', /newer/i),
    );
    assert.equal(tableExists(db, 'schema_migrations'), false);
    assert.equal(tableExists(db, 'one_table'), false);
    assert.equal(pragmaNumber(db, 'user_version'), 4);
  });
});

test('migration definitions are validated before touching the database', () => {
  const valid = defineSqlMigration({
    version: 1,
    name: 'first',
    sql: 'CREATE TABLE first_table (id TEXT PRIMARY KEY);',
  });
  const validChecksum = 'a'.repeat(64);
  const cases: Array<{ label: string; migrations: readonly SqliteMigration[] }> = [
    { label: 'empty list', migrations: [] },
    { label: 'missing version one', migrations: [{ ...valid, version: 2 }] },
    { label: 'non-positive version', migrations: [{ ...valid, version: 0 }] },
    { label: 'fractional version', migrations: [{ ...valid, version: 1.5 }] },
    { label: 'duplicate version', migrations: [valid, { ...valid, checksum: validChecksum }] },
    {
      label: 'version gap',
      migrations: [valid, { ...valid, version: 3, name: 'third', checksum: validChecksum }],
    },
    {
      label: 'out of order',
      migrations: [
        { ...valid, version: 2, name: 'second', checksum: validChecksum },
        valid,
      ],
    },
    { label: 'empty name', migrations: [{ ...valid, name: '' }] },
    { label: 'untrimmed name', migrations: [{ ...valid, name: ' first ' }] },
    { label: 'invalid checksum', migrations: [{ ...valid, checksum: 'not-a-checksum' }] },
    { label: 'uppercase checksum', migrations: [{ ...valid, checksum: 'A'.repeat(64) }] },
    {
      label: 'missing apply',
      migrations: [{ ...valid, apply: null as unknown as SqliteMigration['apply'] }],
    },
    { label: 'null definition', migrations: [null as unknown as SqliteMigration] },
  ];

  withMemoryDb((db) => {
    for (const invalidCase of cases) {
      assert.throws(
        () => runSqliteMigrations(db, invalidCase.migrations),
        (error: unknown) => {
          if (!(error instanceof SqliteMigrationError)) return false;
          assert.equal(error.code, 'INVALID_DEFINITIONS', invalidCase.label);
          return true;
        },
        invalidCase.label,
      );
      assert.equal(tableExists(db, 'schema_migrations'), false, invalidCase.label);
      assert.equal(pragmaNumber(db, 'user_version'), 0, invalidCase.label);
    }
  });
});

test('live-connection migration lock contention waits or fails closed without corrupting the ledger', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-migration-lock-'));
  const lockHolder = `
    const { DatabaseSync } = require('node:sqlite');
    const { parentPort, workerData } = require('node:worker_threads');
    const db = new DatabaseSync(workerData.dbPath);
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE lock_holder_probe (id INTEGER PRIMARY KEY)');
    db.exec('INSERT INTO lock_holder_probe DEFAULT VALUES');
    parentPort.postMessage({ type: 'locked', at: Date.now() });
    setTimeout(() => {
      try {
        db.exec('COMMIT');
        db.close();
        parentPort.postMessage({ type: 'released', at: Date.now() });
      } catch (error) {
        parentPort.postMessage({ type: 'error', error: String(error) });
      }
    }, workerData.holdMs);
  `;
  const migrations = [
    defineSqlMigration({
      version: 1,
      name: 'contention-first',
      sql: 'CREATE TABLE contention_first (id TEXT PRIMARY KEY);',
    }),
    defineSqlMigration({
      version: 2,
      name: 'contention-second',
      sql: 'CREATE TABLE contention_second (id TEXT PRIMARY KEY);',
    }),
  ];
  try {
    const dbPath = join(directory, 'waits.db');
    const waitLock = startLockHolder(dbPath, lockHolder, 220);
    await waitLock.lockedAt;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const startedAt = Date.now();
      const result = runSqliteMigrations(db, migrations, { now: () => FIXED_TIME });
      const releasedAt = await waitLock.releasedAt;
      assert.deepEqual(result, {
        previousVersion: 0,
        currentVersion: 2,
        appliedVersions: [1, 2],
      });
      assert.ok(Date.now() >= releasedAt);
      assert.ok(releasedAt - startedAt >= 100);
      assert.deepEqual(ledgerRows(db).map((row) => row.version), [1, 2]);
      assert.equal(tableExists(db, 'contention_first'), true);
      assert.equal(tableExists(db, 'contention_second'), true);
      assert.equal(pragmaNumber(db, 'user_version'), 2);
      assert.equal(db.isTransaction, false);
      assert.deepEqual(
        runSqliteMigrations(db, migrations, { now: () => FIXED_TIME }),
        { previousVersion: 2, currentVersion: 2, appliedVersions: [] },
      );
      assert.deepEqual(ledgerRows(db).map((row) => row.version), [1, 2]);
    } finally {
      db.close();
      await waitLock.stop();
    }

    const timeoutPath = join(directory, 'timeout.db');
    const timeoutLock = startLockHolder(timeoutPath, lockHolder, 250);
    await timeoutLock.lockedAt;
    const timedOut = new DatabaseSync(timeoutPath);
    try {
      timedOut.exec('PRAGMA busy_timeout = 25');
      assert.throws(
        () => runSqliteMigrations(timedOut, migrations, { now: () => FIXED_TIME }),
        /database is locked/i,
      );
      assert.equal(tableExists(timedOut, 'schema_migrations'), false);
      assert.equal(tableExists(timedOut, 'contention_first'), false);
      assert.equal(tableExists(timedOut, 'contention_second'), false);
      assert.equal(pragmaNumber(timedOut, 'user_version'), 0);
      assert.equal(timedOut.isTransaction, false);
      await timeoutLock.releasedAt;
    } finally {
      timedOut.close();
      await timeoutLock.stop();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface WorkerLock {
  readonly lockedAt: Promise<number>;
  readonly releasedAt: Promise<number>;
  readonly stop: () => Promise<void>;
}

function startLockHolder(
  dbPath: string,
  script: string,
  holdMs: number,
): WorkerLock {
  const worker = new Worker(script, {
    eval: true,
    workerData: { dbPath, holdMs },
  });
  let resolveLocked!: (value: number) => void;
  let rejectLocked!: (reason: unknown) => void;
  let resolveReleased!: (value: number) => void;
  let rejectReleased!: (reason: unknown) => void;
  const lockedAt = new Promise<number>((resolve, reject) => {
    resolveLocked = resolve;
    rejectLocked = reject;
  });
  const releasedAt = new Promise<number>((resolve, reject) => {
    resolveReleased = resolve;
    rejectReleased = reject;
  });
  let settledReleased = false;
  const rejectBoth = (error: unknown) => {
    rejectLocked(error);
    if (!settledReleased) {
      settledReleased = true;
      rejectReleased(error);
    }
  };
  worker.on('message', (message: { type?: string; at?: number; error?: string }) => {
    if (message.type === 'locked' && typeof message.at === 'number') {
      resolveLocked(message.at);
    } else if (message.type === 'released' && typeof message.at === 'number') {
      settledReleased = true;
      resolveReleased(message.at);
    } else if (message.type === 'error') {
      rejectBoth(new Error(message.error || 'Lock holder failed.'));
    }
  });
  worker.once('error', rejectBoth);
  worker.once('exit', (code) => {
    if (code !== 0) {
      rejectBoth(new Error(`Lock holder exited with code ${code}.`));
    } else if (!settledReleased) {
      rejectBoth(new Error('Lock holder exited before releasing its transaction.'));
    }
  });
  const stop = async () => {
    const code = await worker.terminate();
    if (code !== 0 && !settledReleased) {
      rejectBoth(new Error(`Lock holder terminated with code ${code}.`));
    }
  };
  return { lockedAt, releasedAt, stop };
}

test('defineSqlMigration derives stable content checksums', () => {
  const input = {
    version: 1,
    name: 'stable-checksum',
    sql: 'CREATE TABLE stable_table (id TEXT PRIMARY KEY);',
  };
  const first = defineSqlMigration(input);
  const repeated = defineSqlMigration(input);
  const changed = defineSqlMigration({ ...input, sql: `${input.sql}\nCREATE INDEX idx_stable ON stable_table (id);` });

  assert.equal(first.checksum, repeated.checksum);
  assert.notEqual(first.checksum, changed.checksum);
  assert.match(first.checksum, /^[a-f0-9]{64}$/);
});
