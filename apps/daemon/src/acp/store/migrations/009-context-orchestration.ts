import { defineSqlMigration } from './runner.js';

const CONTEXT_ORCHESTRATION_SQL = `
  CREATE TABLE IF NOT EXISTS context_projections (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    attempt_id TEXT,
    source_start_seq INTEGER NOT NULL CHECK (source_start_seq >= 0),
    source_end_seq INTEGER NOT NULL CHECK (source_end_seq >= source_start_seq),
    head_event_id TEXT,
    head_seq INTEGER NOT NULL CHECK (head_seq >= 0),
    active_branch_id TEXT,
    model_adapter_version TEXT NOT NULL,
    workspace_version_id TEXT,
    capability_generation TEXT NOT NULL,
    policy_generation TEXT NOT NULL,
    token_budget INTEGER NOT NULL CHECK (token_budget > 0),
    used_tokens INTEGER NOT NULL CHECK (used_tokens >= 0 AND used_tokens <= token_budget),
    budget_exhausted INTEGER NOT NULL CHECK (budget_exhausted IN (0, 1)),
    projection_digest TEXT NOT NULL,
    segments_json TEXT NOT NULL,
    omissions_json TEXT NOT NULL,
    constraints_json TEXT NOT NULL,
    approvals_json TEXT NOT NULL,
    open_operations_json TEXT NOT NULL,
    tool_pairs_json TEXT NOT NULL,
    allowed_capabilities_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_context_projections_run_created
    ON context_projections (run_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS run_relationships (
    id TEXT PRIMARY KEY,
    parent_run_id TEXT NOT NULL,
    child_run_id TEXT NOT NULL UNIQUE,
    request_key TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth > 0),
    fanout_index INTEGER NOT NULL CHECK (fanout_index >= 0),
    state TEXT NOT NULL CHECK (state IN (
      'pending', 'waiting', 'running', 'cancel_requested',
      'completed', 'failed', 'canceled', 'blocked'
    )),
    allowed_capabilities_json TEXT NOT NULL,
    parent_capabilities_digest TEXT NOT NULL,
    input_contract_digest TEXT NOT NULL,
    output_contract_digest TEXT,
    acceptance_rule TEXT NOT NULL,
    write_access INTEGER NOT NULL CHECK (write_access IN (0, 1)),
    serialization TEXT NOT NULL CHECK (serialization IN ('parallel', 'serial')),
    workspace_branch TEXT,
    merge_policy TEXT NOT NULL CHECK (merge_policy IN ('none', 'validated_merge')),
    budget_reservation_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE (parent_run_id, request_key),
    UNIQUE (parent_run_id, fanout_index),
    FOREIGN KEY (parent_run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (child_run_id) REFERENCES runs(id) ON DELETE CASCADE,
    FOREIGN KEY (budget_reservation_id) REFERENCES usage_reservations(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_run_relationships_parent_state
    ON run_relationships (parent_run_id, state);
  CREATE INDEX IF NOT EXISTS idx_run_relationships_child
    ON run_relationships (child_run_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_run_relationships_budget_reservation
    ON run_relationships (budget_reservation_id)
    WHERE budget_reservation_id IS NOT NULL;
`;

export const contextOrchestrationMigration = defineSqlMigration({
  version: 9,
  name: 'context-orchestration',
  sql: CONTEXT_ORCHESTRATION_SQL,
});
