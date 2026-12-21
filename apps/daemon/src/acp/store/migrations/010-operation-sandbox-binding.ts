import type { DatabaseSync } from 'node:sqlite';
import {
  sqliteColumnExists,
  sqliteTableExists,
} from '../../../kernel/sqlite-schema-inspection.js';
import { defineRuntimeSqlMigration, type SqliteMigration } from './runner.js';

const OPERATION_SANDBOX_BINDING_SQL = `
  -- Runtime transformation: bind durable tool Operations to their Sandbox resource for GC protection.
`;

export const operationSandboxBindingMigration: SqliteMigration = defineRuntimeSqlMigration({
  version: 10,
  name: 'operation-sandbox-binding',
  sql: OPERATION_SANDBOX_BINDING_SQL,
  implementation: [sqliteColumnExists, sqliteTableExists],
  apply(db: DatabaseSync): void {
    if (sqliteTableExists(db, 'tool_operations')
      && !sqliteColumnExists(db, 'tool_operations', 'sandbox_resource_id')) {
      db.exec('ALTER TABLE tool_operations ADD COLUMN sandbox_resource_id TEXT');
    }
    if (sqliteTableExists(db, 'tool_operations')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tool_operations_sandbox_resource
          ON tool_operations (sandbox_resource_id)
          WHERE sandbox_resource_id IS NOT NULL
      `);
    }
  },
});
