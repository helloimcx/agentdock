import type { DatabaseSync } from 'node:sqlite';
import { redactSecretsInValue } from '../../../security/secret-redaction.js';
import { defineRuntimeSqlMigration, type SqliteMigration } from './runner.js';

const WORKSPACE_METADATA_SCRUB_SQL = `
  -- Runtime transformation: redact credential-shaped values from workspace_registry.metadata_json.
`;

export const workspaceMetadataScrubMigration: SqliteMigration = defineRuntimeSqlMigration({
  version: 6,
  name: 'workspace-metadata-scrub',
  sql: WORKSPACE_METADATA_SCRUB_SQL,
  implementation: [redactSecretsInValue],
  apply(db: DatabaseSync): void {
    if (!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_registry'",
    ).get()) return;
    const rows = db.prepare(
      'SELECT id, metadata_json FROM workspace_registry',
    ).all() as Array<{ id: string; metadata_json: string }>;
    const update = db.prepare('UPDATE workspace_registry SET metadata_json = ? WHERE id = ?');
    for (const row of rows) {
      let metadata: unknown;
      try {
        metadata = JSON.parse(row.metadata_json);
      } catch {
        metadata = {};
      }
      const scrubbed = redactSecretsInValue(metadata);
      const serialized = JSON.stringify(scrubbed ?? {});
      if (serialized !== row.metadata_json) {
        update.run(serialized, row.id);
      }
    }
  },
});
