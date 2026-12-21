import type { DatabaseSync } from 'node:sqlite';
import { defineSqlMigration, type SqliteMigration } from './runner.js';

const OPERATION_LEDGER_SQL = `
  CREATE TABLE IF NOT EXISTS operation_batches (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    attempt_epoch INTEGER NOT NULL CHECK (attempt_epoch > 0),
    batch_key TEXT NOT NULL,
    batch_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'intents_committed', 'dispatching', 'blocked', 'completed', 'abandoned'
    )),
    blocked_by_operation_id TEXT,
    barrier_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (run_id, batch_key),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (attempt_id) REFERENCES run_attempts(id) ON DELETE CASCADE,
    FOREIGN KEY (blocked_by_operation_id) REFERENCES tool_operations(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_operation_batches_run_state
    ON operation_batches (run_id, state);

  CREATE TABLE IF NOT EXISTS operation_intents (
    operation_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    attempt_epoch INTEGER NOT NULL CHECK (attempt_epoch > 0),
    operation_key TEXT NOT NULL,
    intent_digest TEXT NOT NULL,
    canonical_input_digest TEXT NOT NULL,
    input_ref TEXT,
    target_ref TEXT,
    resource_generation INTEGER CHECK (resource_generation IS NULL OR resource_generation >= 0),
    capability_id TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    schema_digest TEXT NOT NULL,
    policy_digest TEXT NOT NULL,
    effect_class TEXT NOT NULL CHECK (
      effect_class IN ('read_only', 'idempotent_write', 'non_idempotent_write')
    ),
    idempotency_scope TEXT,
    execution_target TEXT NOT NULL,
    supports_lookup INTEGER NOT NULL CHECK (supports_lookup IN (0, 1)),
    supports_cancel INTEGER NOT NULL CHECK (supports_cancel IN (0, 1)),
    approval_policy TEXT NOT NULL CHECK (approval_policy IN ('never', 'policy', 'always')),
    timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    approval_required INTEGER NOT NULL CHECK (approval_required IN (0, 1)),
    created_at TEXT NOT NULL,
    UNIQUE (run_id, operation_key),
    FOREIGN KEY (operation_id) REFERENCES tool_operations(id) ON DELETE CASCADE,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (attempt_id) REFERENCES run_attempts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_operation_intents_run
    ON operation_intents (run_id);

  CREATE TABLE IF NOT EXISTS operation_batch_members (
    batch_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    member_index INTEGER NOT NULL CHECK (member_index >= 0),
    PRIMARY KEY (batch_id, operation_id),
    UNIQUE (batch_id, member_index),
    UNIQUE (operation_id),
    FOREIGN KEY (batch_id) REFERENCES operation_batches(id) ON DELETE CASCADE,
    FOREIGN KEY (operation_id) REFERENCES tool_operations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_operation_batch_members_operation
    ON operation_batch_members (operation_id);

  CREATE TABLE IF NOT EXISTS operation_dispatches (
    execution_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    attempt_epoch INTEGER NOT NULL CHECK (attempt_epoch > 0),
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    state TEXT NOT NULL CHECK (state IN (
      'dispatching', 'running', 'completed', 'failed', 'canceled', 'unknown'
    )),
    provider_identity TEXT,
    result_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (operation_id, attempt_number),
    FOREIGN KEY (operation_id) REFERENCES tool_operations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_operation_dispatches_operation
    ON operation_dispatches (operation_id, attempt_number);

  CREATE INDEX IF NOT EXISTS idx_approval_requests_operation_binding
    ON approval_requests (operation_id, status, expires_at)
    WHERE operation_id IS NOT NULL;
`;

const operationLedgerDefinition = defineSqlMigration({
  version: 4,
  name: 'operation-ledger',
  sql: OPERATION_LEDGER_SQL,
});

export const operationLedgerMigration: SqliteMigration = Object.freeze({
  version: operationLedgerDefinition.version,
  name: operationLedgerDefinition.name,
  checksum: operationLedgerDefinition.checksum,
  apply(db: DatabaseSync): void {
    const required = [
      'runs',
      'run_attempts',
      'tool_operations',
      'approval_requests',
    ];
    for (const table of required) {
      const exists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(table);
      if (!exists) {
        throw new Error(`operation-ledger migration requires existing ${table} table.`);
      }
    }
    db.exec(OPERATION_LEDGER_SQL);
  },
});
