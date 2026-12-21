import type { DatabaseSync } from 'node:sqlite';
import { defineSqlMigration, type SqliteMigration } from './runner.js';

const SANDBOX_RESOURCES_SQL = `
  CREATE TABLE IF NOT EXISTS sandbox_resources (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    provider_identity TEXT,
    provision_profile_digest TEXT NOT NULL,
    binding_run_id TEXT,
    binding_thread_id TEXT,
    binding_workspace_id TEXT,
    binding_principal_id TEXT,
    provider_resource_id TEXT,
    desired_state TEXT NOT NULL CHECK (desired_state IN (
      'requested', 'provisioning', 'ready', 'draining', 'stopped',
      'deleted', 'failed', 'unknown'
    )),
    observed_state TEXT NOT NULL CHECK (observed_state IN (
      'requested', 'provisioning', 'ready', 'draining', 'stopped',
      'deleted', 'failed', 'unknown'
    )),
    lifecycle_epoch INTEGER NOT NULL DEFAULT 1 CHECK (lifecycle_epoch > 0),
    claim_owner TEXT,
    lease_expires_at TEXT,
    health_observed_at TEXT,
    capacity_reserved INTEGER NOT NULL DEFAULT 1 CHECK (capacity_reserved IN (0, 1)),
    tombstone INTEGER NOT NULL DEFAULT 0 CHECK (tombstone IN (0, 1)),
    create_attempted_at TEXT,
    destroy_requested_at TEXT,
    destroy_attempted_at TEXT,
    destroy_confirmed_at TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    CHECK (tombstone = 0 OR desired_state = 'deleted'),
    CHECK (tombstone = 0 OR observed_state = 'deleted'),
    CHECK (tombstone = 0 OR capacity_reserved = 0),
    CHECK (tombstone = 0 OR deleted_at IS NOT NULL)
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_resources_provider_resource
    ON sandbox_resources (provider_id, provider_resource_id)
    WHERE provider_resource_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_sandbox_resources_binding_run
    ON sandbox_resources (binding_run_id)
    WHERE binding_run_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_sandbox_resources_binding_thread
    ON sandbox_resources (binding_thread_id, binding_workspace_id)
    WHERE binding_thread_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_sandbox_resources_states
    ON sandbox_resources (desired_state, observed_state, updated_at);

  CREATE INDEX IF NOT EXISTS idx_sandbox_resources_lease
    ON sandbox_resources (lease_expires_at)
    WHERE claim_owner IS NOT NULL;
`;

const sandboxResourcesDefinition = defineSqlMigration({
  version: 3,
  name: 'sandbox-resources',
  sql: SANDBOX_RESOURCES_SQL,
});

function requireTable(db: DatabaseSync, table: string): void {
  const row = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table);
  if (!row) {
    throw new Error(`sandbox-resources migration requires existing ${table} table.`);
  }
}

export const sandboxResourcesMigration: SqliteMigration = Object.freeze({
  version: sandboxResourcesDefinition.version,
  name: sandboxResourcesDefinition.name,
  checksum: sandboxResourcesDefinition.checksum,
  apply(db: DatabaseSync): void {
    requireTable(db, 'runs');
    requireTable(db, 'tool_operations');
    db.exec(SANDBOX_RESOURCES_SQL);
  },
});
