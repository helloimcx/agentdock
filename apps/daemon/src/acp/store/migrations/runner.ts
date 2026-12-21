import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { runInImmediateTransaction } from '../sqlite-transaction.js';

const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
const MAX_SQLITE_USER_VERSION = 0x7fffffff;

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  apply(db: DatabaseSync): void;
}

export interface SqlMigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface RuntimeSqlMigrationDefinition extends SqlMigrationDefinition {
  readonly implementation: ReadonlyArray<(...args: any[]) => unknown>;
  apply(db: DatabaseSync): void;
}

export interface RunSqliteMigrationsOptions {
  readonly now?: () => Date;
}

export interface SqliteMigrationRunResult {
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly appliedVersions: readonly number[];
}

export type SqliteMigrationErrorCode =
  | 'INVALID_DEFINITIONS'
  | 'CHECKSUM_MISMATCH'
  | 'DATABASE_VERSION_NEWER'
  | 'LEDGER_INCONSISTENT';

export class SqliteMigrationError extends Error {
  readonly code: SqliteMigrationErrorCode;

  constructor(code: SqliteMigrationErrorCode, message: string) {
    super(message);
    this.name = 'SqliteMigrationError';
    this.code = code;
  }
}

type LedgerRow = {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
  duration_ms: number;
  outcome: string;
};

function invalidDefinitions(message: string): SqliteMigrationError {
  return new SqliteMigrationError('INVALID_DEFINITIONS', message);
}

function isValidMigrationName(name: unknown): name is string {
  return typeof name === 'string'
    && name.length > 0
    && name.trim() === name
    && !/[\u0000-\u001f\u007f]/.test(name);
}

function validateVersion(version: unknown, label: string): asserts version is number {
  if (
    typeof version !== 'number'
    || !Number.isInteger(version)
    || version < 1
    || version > MAX_SQLITE_USER_VERSION
  ) {
    throw invalidDefinitions(`${label} must be a positive SQLite user_version integer.`);
  }
}

function validateMigrationDefinitions(migrations: readonly SqliteMigration[]): void {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw invalidDefinitions('At least one SQLite migration definition is required.');
  }
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index] as unknown;
    if (!migration || typeof migration !== 'object') {
      throw invalidDefinitions(`Migration at index ${index} must be an object.`);
    }
    const candidate = migration as Partial<SqliteMigration>;
    validateVersion(candidate.version, `Migration at index ${index} version`);
    const expectedVersion = index + 1;
    if (candidate.version !== expectedVersion) {
      throw invalidDefinitions(
        `Migration at index ${index} must have version ${expectedVersion}; received ${candidate.version}.`,
      );
    }
    if (!isValidMigrationName(candidate.name)) {
      throw invalidDefinitions(`Migration ${candidate.version} has an invalid name.`);
    }
    if (typeof candidate.checksum !== 'string' || !CHECKSUM_PATTERN.test(candidate.checksum)) {
      throw invalidDefinitions(`Migration ${candidate.version} has an invalid checksum.`);
    }
    if (typeof candidate.apply !== 'function') {
      throw invalidDefinitions(`Migration ${candidate.version} must provide an apply function.`);
    }
  }
}

export function defineSqlMigration(definition: SqlMigrationDefinition): SqliteMigration {
  if (!definition || typeof definition !== 'object') {
    throw invalidDefinitions('SQL migration definition must be an object.');
  }
  validateVersion(definition.version, 'SQL migration version');
  if (!isValidMigrationName(definition.name)) {
    throw invalidDefinitions('SQL migration name is invalid.');
  }
  if (typeof definition.sql !== 'string') {
    throw invalidDefinitions('SQL migration sql must be a string.');
  }
  const checksum = createHash('sha256')
    .update(JSON.stringify([
      definition.version,
      definition.name,
      definition.sql.replace(/\r\n?/g, '\n'),
    ]))
    .digest('hex');
  return Object.freeze({
    version: definition.version,
    name: definition.name,
    checksum,
    apply(db: DatabaseSync): void {
      db.exec(definition.sql);
    },
  });
}

export function defineRuntimeSqlMigration(
  definition: RuntimeSqlMigrationDefinition,
): SqliteMigration {
  if (!definition || typeof definition !== 'object') {
    throw invalidDefinitions('Runtime migration definition must be an object.');
  }
  validateVersion(definition.version, 'Runtime migration version');
  if (!isValidMigrationName(definition.name)) {
    throw invalidDefinitions('Runtime migration name is invalid.');
  }
  if (typeof definition.sql !== 'string') {
    throw invalidDefinitions('Runtime migration sql must be a string.');
  }
  if (typeof definition.apply !== 'function') {
    throw invalidDefinitions('Runtime migration must provide an apply function.');
  }
  if (!Array.isArray(definition.implementation) || definition.implementation.length === 0) {
    throw invalidDefinitions('Runtime migration implementation must list executable functions.');
  }
  const implementation = definition.implementation.map((entry, index) => {
    if (typeof entry !== 'function') {
      throw invalidDefinitions(
        `Runtime migration implementation[${index}] must be a function.`,
      );
    }
    return Function.prototype.toString.call(entry).replace(/\r\n?/g, '\n');
  });
  const applySource = Function.prototype.toString.call(definition.apply).replace(/\r\n?/g, '\n');
  const checksum = createHash('sha256')
    .update(JSON.stringify([
      definition.version,
      definition.name,
      definition.sql.replace(/\r\n?/g, '\n'),
      applySource,
      implementation,
    ]))
    .digest('hex');
  return Object.freeze({
    version: definition.version,
    name: definition.name,
    checksum,
    apply: definition.apply,
  });
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number | bigint } | undefined;
  const version = Number(row?.user_version ?? 0);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new SqliteMigrationError(
      'LEDGER_INCONSISTENT',
      `SQLite PRAGMA user_version is invalid: ${String(row?.user_version)}.`,
    );
  }
  return version;
}

function validateLedger(
  userVersion: number,
  rows: readonly LedgerRow[],
  migrations: readonly SqliteMigration[],
): void {
  const codeVersion = migrations[migrations.length - 1].version;
  if (userVersion > codeVersion || rows.length > codeVersion) {
    const databaseVersion = Math.max(userVersion, rows.length);
    throw new SqliteMigrationError(
      'DATABASE_VERSION_NEWER',
      `Database schema version ${databaseVersion} is newer than code migration version ${codeVersion}.`,
    );
  }
  for (let index = 0; index < rows.length; index += 1) {
    const rowVersion = Number(rows[index].version);
    const expectedVersion = index + 1;
    if (!Number.isSafeInteger(rowVersion) || rowVersion !== expectedVersion) {
      throw new SqliteMigrationError(
        'LEDGER_INCONSISTENT',
        `schema_migrations contains version ${String(rows[index].version)} where version ${expectedVersion} was expected.`,
      );
    }
  }
  if (userVersion !== rows.length) {
    throw new SqliteMigrationError(
      'LEDGER_INCONSISTENT',
      `PRAGMA user_version is ${userVersion}, but schema_migrations contains ${rows.length} applied migration(s).`,
    );
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const expected = migrations[index];
    if (row.outcome !== 'applied') {
      throw new SqliteMigrationError(
        'LEDGER_INCONSISTENT',
        `Migration ${expected.version} has unsupported ledger outcome ${String(row.outcome)}.`,
      );
    }
    if (row.name !== expected.name || row.checksum !== expected.checksum) {
      throw new SqliteMigrationError(
        'CHECKSUM_MISMATCH',
        `Migration ${expected.version} checksum or name mismatch: recorded ${row.checksum} (${row.name}), expected ${expected.checksum} (${expected.name}).`,
      );
    }
  }
}

function durationMilliseconds(startedAt: bigint): number {
  const elapsedMilliseconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  return Math.max(0, Math.round(elapsedMilliseconds));
}

export function runSqliteMigrations(
  db: DatabaseSync,
  migrations: readonly SqliteMigration[],
  options: RunSqliteMigrationsOptions = {},
): SqliteMigrationRunResult {
  validateMigrationDefinitions(migrations);
  const now = options.now ?? (() => new Date());
  db.exec('PRAGMA foreign_keys = ON');

  return runInImmediateTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
        outcome TEXT NOT NULL DEFAULT 'applied' CHECK (outcome IN ('applied'))
      )
    `);
    const ledgerColumns = new Set(
      (db.prepare('PRAGMA table_info(schema_migrations)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    if (!ledgerColumns.has('outcome')) {
      db.exec(`
        ALTER TABLE schema_migrations
        ADD COLUMN outcome TEXT NOT NULL DEFAULT 'applied' CHECK (outcome IN ('applied'))
      `);
    }
    const userVersion = readUserVersion(db);
    const rows = (db.prepare(`
      SELECT version, name, checksum, applied_at, duration_ms, outcome
      FROM schema_migrations
      ORDER BY version ASC
    `).all() as unknown as LedgerRow[]);
    validateLedger(userVersion, rows, migrations);

    const insertLedger = db.prepare(`
      INSERT INTO schema_migrations (version, name, checksum, applied_at, duration_ms, outcome)
      VALUES (?, ?, ?, ?, ?, 'applied')
    `);
    const appliedVersions: number[] = [];
    for (let index = rows.length; index < migrations.length; index += 1) {
      const migration = migrations[index];
      const startedAt = process.hrtime.bigint();
      migration.apply(db);
      const durationMs = durationMilliseconds(startedAt);
      const appliedAt = now().toISOString();
      insertLedger.run(
        migration.version,
        migration.name,
        migration.checksum,
        appliedAt,
        durationMs,
      );
      db.exec(`PRAGMA user_version = ${migration.version}`);
      appliedVersions.push(migration.version);
    }

    return {
      previousVersion: userVersion,
      currentVersion: migrations[migrations.length - 1].version,
      appliedVersions,
    };
  });
}
