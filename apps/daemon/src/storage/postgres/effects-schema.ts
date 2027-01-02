/** Additive Core v2 effect facts. Never initialize other business domains here. */
export const CORE_EFFECTS_DDL = `
CREATE TABLE execution_delivery_destinations (
  run_id text PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  destination_json jsonb NOT NULL
);
CREATE TABLE delivery_outbox (
  id text PRIMARY KEY, owner_kind text NOT NULL CHECK(owner_kind IN ('automation','scheduler')),
  owner_run_id text NOT NULL, workspace_id text NOT NULL, thread_id text NOT NULL, acp_run_id text NOT NULL UNIQUE,
  intent_json jsonb NOT NULL, status text NOT NULL CHECK(status IN ('pending','sending','delivered','failed','unknown','cancelled')),
  attempt integer NOT NULL DEFAULT 0, lease_until timestamptz, receipt_json jsonb NOT NULL DEFAULT '[]',
  error text, created_at text NOT NULL, updated_at text NOT NULL,
  UNIQUE(owner_kind,owner_run_id), FOREIGN KEY(acp_run_id,thread_id) REFERENCES runs(id,thread_id) ON DELETE CASCADE
);
CREATE INDEX delivery_status_created ON delivery_outbox(status,created_at,id);
CREATE TABLE delivery_attempts (
  delivery_id text NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE, attempt integer NOT NULL,
  status text NOT NULL CHECK(status IN ('sending','delivered','failed','unknown')), receipt_json jsonb NOT NULL DEFAULT '[]',
  error text, created_at text NOT NULL, updated_at text NOT NULL, PRIMARY KEY(delivery_id,attempt)
);
CREATE TABLE delivery_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, delivery_id text NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE,
  attempt integer NOT NULL, action text NOT NULL CHECK(action IN ('confirm-delivered','retry','cancel')),
  actor text NOT NULL, reason text NOT NULL, created_at text NOT NULL
);
CREATE TABLE approval_requests (
  id text PRIMARY KEY, workspace_id text NOT NULL, thread_id text NOT NULL, run_id text NOT NULL, task_id text NOT NULL,
  submission_id text NOT NULL REFERENCES thread_submissions(id) ON DELETE CASCADE, claim_epoch bigint NOT NULL,
  request_key text NOT NULL, digest text NOT NULL, request_json jsonb NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','approved','rejected','cancelled','expired')), expires_at timestamptz NOT NULL,
  created_at text NOT NULL, updated_at text NOT NULL, resolved_by text, resolution text, resolved_at text,
  UNIQUE(submission_id,claim_epoch,request_key),
  FOREIGN KEY(run_id,thread_id) REFERENCES runs(id,thread_id) ON DELETE CASCADE,
  FOREIGN KEY(task_id,thread_id,run_id) REFERENCES agent_tasks(id,thread_id,run_id) ON DELETE CASCADE
);
CREATE INDEX approval_thread_updated ON approval_requests(thread_id,updated_at,id);
CREATE TABLE audit_events (
  id text PRIMARY KEY, approval_id text NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  action text NOT NULL CHECK(action IN ('requested','approved','rejected','cancelled','expired')),
  actor text NOT NULL, reason text NOT NULL, created_at text NOT NULL,
  UNIQUE(approval_id,action)
);
`;
