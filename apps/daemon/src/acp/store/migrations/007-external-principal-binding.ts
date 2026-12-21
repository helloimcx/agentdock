import type { DatabaseSync } from 'node:sqlite';
import {
  sqliteColumnExists,
  sqliteTableExists,
} from '../../../kernel/sqlite-schema-inspection.js';
import { defineRuntimeSqlMigration, type SqliteMigration } from './runner.js';

const EXTERNAL_PRINCIPAL_BINDING_SQL = `
  -- Runtime transformation: add explicit authenticated principal ownership to external projects and threads.
`;

export const externalPrincipalBindingMigration: SqliteMigration = defineRuntimeSqlMigration({
  version: 7,
  name: 'external-principal-binding',
  sql: EXTERNAL_PRINCIPAL_BINDING_SQL,
  implementation: [sqliteColumnExists, sqliteTableExists],
  apply(db: DatabaseSync): void {
    for (const table of ['external_projects', 'external_threads']) {
      if (!sqliteTableExists(db, table)) continue;
      if (!sqliteColumnExists(db, table, 'principal_id')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN principal_id TEXT`);
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_${table}_principal ON ${table}(principal_id)`,
      );
    }
  },
});
