import type { DatabaseSync } from 'node:sqlite';
import { defineRuntimeSqlMigration, type SqliteMigration } from './runner.js';

type ColumnDefinition = readonly [name: string, definition: string];

const RUN_COLUMN_DEFINITIONS: readonly ColumnDefinition[] = [
  [
    'lifecycle_state',
    `TEXT NOT NULL DEFAULT 'queued' CHECK (lifecycle_state IN (
      'queued', 'running', 'waiting_approval', 'waiting_dependency', 'waiting_external',
      'cancel_requested', 'completed', 'failed', 'canceled', 'interrupted', 'needs_reconciliation'
    ))`,
  ],
  ['workspace_id', 'TEXT'],
  ['principal_id', 'TEXT'],
  ['kind', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['current_attempt_epoch', 'INTEGER NOT NULL DEFAULT 0 CHECK (current_attempt_epoch >= 0)'],
  ['lease_owner', 'TEXT'],
  ['lease_expires_at', 'TEXT'],
  ['available_at', 'TEXT'],
  ['cancel_requested_at', 'TEXT'],
  ['terminal_reason', 'TEXT'],
  ['legacy_baseline', 'INTEGER NOT NULL DEFAULT 0 CHECK (legacy_baseline IN (0, 1))'],
];

const APPROVAL_COLUMN_DEFINITIONS: readonly ColumnDefinition[] = [
  ['operation_id', 'TEXT'],
  ['attempt_id', 'TEXT'],
  ['attempt_epoch', 'INTEGER CHECK (attempt_epoch IS NULL OR attempt_epoch > 0)'],
  ['input_digest', 'TEXT'],
  ['policy_digest', 'TEXT'],
  ['approval_digest', 'TEXT'],
];

const CREATE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS run_attempts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK (epoch > 0),
    worker_id TEXT NOT NULL,
    boot_id TEXT NOT NULL,
    runtime_type TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'claiming', 'active', 'running', 'released', 'lost', 'completed', 'failed', 'canceled'
    )),
    lease_expires_at TEXT,
    heartbeat_at TEXT,
    config_digest TEXT NOT NULL,
    boundary_digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (run_id, epoch),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_run_attempts_one_active
    ON run_attempts (run_id)
    WHERE state IN ('claiming', 'active', 'running');
  CREATE INDEX IF NOT EXISTS idx_run_attempts_run_state
    ON run_attempts (run_id, state);
  CREATE INDEX IF NOT EXISTS idx_run_attempts_lease
    ON run_attempts (state, lease_expires_at);

  CREATE TABLE IF NOT EXISTS run_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    type TEXT NOT NULL,
    attempt_epoch INTEGER CHECK (attempt_epoch IS NULL OR attempt_epoch > 0),
    operation_id TEXT,
    sandbox_resource_id TEXT,
    approval_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (length(payload_json) <= 65536),
    created_at TEXT NOT NULL,
    causation_id TEXT,
    UNIQUE (run_id, seq),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_run_events_operation
    ON run_events (operation_id)
    WHERE operation_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS tool_operations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    attempt_id TEXT,
    attempt_epoch INTEGER NOT NULL DEFAULT 0 CHECK (attempt_epoch >= 0),
    operation_key TEXT NOT NULL,
    canonical_input_digest TEXT NOT NULL,
    capability_id TEXT,
    schema_digest TEXT,
    policy_digest TEXT,
    effect_class TEXT CHECK (
      effect_class IS NULL OR effect_class IN ('read_only', 'idempotent_write', 'non_idempotent_write')
    ),
    execution_id TEXT,
    provider_identity TEXT,
    state TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN (
      'proposed', 'waiting_approval', 'rejected', 'accepted', 'dispatching', 'running',
      'completed', 'failed', 'canceled', 'unknown', 'needs_reconciliation'
    )),
    approval_id TEXT,
    result_ref TEXT,
    observation_mode TEXT NOT NULL CHECK (observation_mode IN ('managed', 'observed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (run_id, operation_key),
    UNIQUE (execution_id),
    CHECK (
      observation_mode = 'observed'
      OR (
        capability_id IS NOT NULL
        AND schema_digest IS NOT NULL
        AND policy_digest IS NOT NULL
        AND effect_class IS NOT NULL
      )
    ),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (attempt_id) REFERENCES run_attempts(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tool_operations_run_state
    ON tool_operations (run_id, state);
  CREATE INDEX IF NOT EXISTS idx_tool_operations_attempt
    ON tool_operations (attempt_id)
    WHERE attempt_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS reconciliation_cases (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    operation_id TEXT,
    state TEXT NOT NULL DEFAULT 'open' CHECK (
      state IN ('open', 'in_progress', 'resolved', 'abandoned')
    ),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    evidence_json TEXT NOT NULL DEFAULT '{}',
    resolved_by TEXT,
    resolution TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    resolved_at TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (operation_id) REFERENCES tool_operations(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reconciliation_cases_run_state
    ON reconciliation_cases (run_id, state);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_reconciliation_cases_active_operation
    ON reconciliation_cases (operation_id)
    WHERE operation_id IS NOT NULL AND state IN ('open', 'in_progress');

  CREATE TABLE IF NOT EXISTS usage_reservations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    operation_id TEXT,
    request_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (
      state IN ('pending', 'known', 'unknown', 'applied')
    ),
    unit TEXT,
    units REAL CHECK (units IS NULL OR units >= 0),
    amount REAL CHECK (amount IS NULL OR amount >= 0),
    reserved_units REAL CHECK (reserved_units IS NULL OR reserved_units >= 0),
    reserved_amount REAL CHECK (reserved_amount IS NULL OR reserved_amount >= 0),
    unknown_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (state <> 'unknown' OR (units IS NULL AND amount IS NULL)),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (operation_id) REFERENCES tool_operations(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_reservations_run_state
    ON usage_reservations (run_id, state);
  CREATE INDEX IF NOT EXISTS idx_usage_reservations_operation
    ON usage_reservations (operation_id)
    WHERE operation_id IS NOT NULL;
`;

const CREATE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_runs_lifecycle_available
    ON runs (lifecycle_state, available_at);
  CREATE INDEX IF NOT EXISTS idx_runs_workspace_updated
    ON runs (workspace_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_lease_expires
    ON runs (lease_expires_at)
    WHERE lease_expires_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_approval_requests_operation_id
    ON approval_requests (operation_id)
    WHERE operation_id IS NOT NULL;
`;

/**
 * Deterministic legacy runs.status -> runs.lifecycle_state backfill mapping:
 * queued->queued, running->running, awaiting_input->waiting_approval,
 * completed->completed, failed->failed, canceled/cancelled->canceled,
 * interrupted->interrupted, needs_reconciliation->needs_reconciliation;
 * already-canonical intermediate states are preserved and unknown values fail
 * safe to interrupted. Existing runs also receive workspace_id from threads,
 * principal_id='principal:legacy' when absent, and legacy_baseline=1.
 */
const BACKFILL_RUNS_SQL = `
  UPDATE runs
  SET
    workspace_id = COALESCE(
      workspace_id,
      (SELECT threads.workspace_id FROM threads WHERE threads.id = runs.thread_id)
    ),
    principal_id = COALESCE(principal_id, 'principal:legacy'),
    kind = CASE
      WHEN kind IS NULL OR TRIM(kind) = '' THEN 'legacy'
      ELSE kind
    END,
    lifecycle_state = CASE
      WHEN legacy_baseline = 1 AND TRIM(COALESCE(lifecycle_state, '')) <> ''
        THEN lifecycle_state
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'queued' THEN 'queued'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'running' THEN 'running'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'awaiting_input' THEN 'waiting_approval'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'waiting_approval' THEN 'waiting_approval'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'waiting_dependency' THEN 'waiting_dependency'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'waiting_external' THEN 'waiting_external'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'cancel_requested' THEN 'cancel_requested'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'completed' THEN 'completed'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'failed' THEN 'failed'
      WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('canceled', 'cancelled') THEN 'canceled'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'interrupted' THEN 'interrupted'
      WHEN LOWER(TRIM(COALESCE(status, ''))) = 'needs_reconciliation' THEN 'needs_reconciliation'
      ELSE 'interrupted'
    END,
    legacy_baseline = 1
  WHERE legacy_baseline = 0 OR workspace_id IS NULL;
`;

const CANONICAL_SQL = [
  ...RUN_COLUMN_DEFINITIONS.map(([name, definition]) => `ALTER TABLE runs ADD COLUMN ${name} ${definition};`),
  ...APPROVAL_COLUMN_DEFINITIONS.map(([name, definition]) => `ALTER TABLE approval_requests ADD COLUMN ${name} ${definition};`),
  CREATE_TABLES_SQL,
  CREATE_INDEXES_SQL,
  BACKFILL_RUNS_SQL,
].join('\n');

function requireTable(db: DatabaseSync, table: string): void {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!row) {
    throw new Error(`execution-authority migration requires existing ${table} table.`);
  }
}

function tableColumnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function addMissingColumns(
  db: DatabaseSync,
  table: string,
  definitions: readonly ColumnDefinition[],
  existing: ReadonlySet<string>,
): void {
  for (const [name, definition] of definitions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

export const executionAuthorityMigration: SqliteMigration = defineRuntimeSqlMigration({
  version: 2,
  name: 'execution-authority',
  sql: CANONICAL_SQL,
  implementation: [requireTable, tableColumnNames, addMissingColumns],
  apply(db: DatabaseSync): void {
    requireTable(db, 'runs');
    requireTable(db, 'threads');
    requireTable(db, 'approval_requests');

    const existingRunColumns = tableColumnNames(db, 'runs');
    const existingApprovalColumns = tableColumnNames(db, 'approval_requests');
    const executionTablesExist = tableExists(db, 'run_attempts') && tableExists(db, 'tool_operations');
    const shouldBackfillRuns = !existingRunColumns.has('lifecycle_state') || !executionTablesExist;

    addMissingColumns(db, 'runs', RUN_COLUMN_DEFINITIONS, existingRunColumns);
    addMissingColumns(db, 'approval_requests', APPROVAL_COLUMN_DEFINITIONS, existingApprovalColumns);
    db.exec(CREATE_TABLES_SQL);
    db.exec(CREATE_INDEXES_SQL);
    if (shouldBackfillRuns) {
      db.exec(BACKFILL_RUNS_SQL);
    }
  },
});
