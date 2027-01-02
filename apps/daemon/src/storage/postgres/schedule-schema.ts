/** Additive v3: time-trigger definitions and immutable owner/evaluation slots. */
export const CORE_SCHEDULE_DDL = `
CREATE TABLE pg_schedule_definitions (
  id text PRIMARY KEY, workspace_id text NOT NULL, thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  owner_kind text NOT NULL CHECK(owner_kind IN ('scheduler','automation')),
  boundary text NOT NULL, definition_json jsonb NOT NULL, digest text NOT NULL,
  next_at timestamptz, last_evaluated_at timestamptz,last_triggered_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX pg_schedule_due ON pg_schedule_definitions(workspace_id,next_at,id) WHERE next_at IS NOT NULL;
CREATE TABLE pg_schedule_slots (
  id text PRIMARY KEY, definition_id text NOT NULL REFERENCES pg_schedule_definitions(id) ON DELETE CASCADE,
  slot_at timestamptz NOT NULL, evaluated_at timestamptz NOT NULL,
  decision text NOT NULL CHECK(decision IN ('triggered','skipped_action_running','skipped_cooldown')),
  owner_run_id text UNIQUE,
  submission_id text UNIQUE REFERENCES thread_submissions(id) ON DELETE CASCADE,
  acp_run_id text UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  CHECK ((decision='triggered')=(submission_id IS NOT NULL AND acp_run_id IS NOT NULL AND owner_run_id IS NOT NULL)),
  CHECK (decision='triggered' OR (submission_id IS NULL AND acp_run_id IS NULL AND owner_run_id IS NULL)),
  UNIQUE(definition_id,slot_at)
);
`;

/** v9: retain an invalid legacy definition, but remove it from the due queue with a durable reason. */
export const CORE_SCHEDULE_QUARANTINE_DDL = `
ALTER TABLE pg_schedule_definitions ADD COLUMN blocked_reason text;
ALTER TABLE pg_schedule_definitions ADD CONSTRAINT pg_schedule_blocked_not_due CHECK(blocked_reason IS NULL OR next_at IS NULL);
`;
