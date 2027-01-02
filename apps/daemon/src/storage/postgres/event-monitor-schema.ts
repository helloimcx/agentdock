/** v8 event monitor: local-trusted ingress, immutable receipt and evaluation, no script/webhook. */
export const CORE_EVENT_MONITOR_DDL = `
CREATE TABLE automation_monitors(
 id text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspace_registry(id),thread_id text NOT NULL REFERENCES threads(id),
 source_id text NOT NULL,expected_kind text NOT NULL,title text NOT NULL,prompt_template text NOT NULL,boundary text NOT NULL,
 enabled boolean NOT NULL,cooldown_ms integer NOT NULL CHECK(cooldown_ms>=0),max_age_ms integer NOT NULL CHECK(max_age_ms>0),
 digest text NOT NULL,last_triggered_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(workspace_id,source_id)
);
CREATE INDEX pg_monitor_workspace ON automation_monitors(workspace_id,id);
CREATE TABLE automation_monitor_runs(
 id text PRIMARY KEY,monitor_id text NOT NULL REFERENCES automation_monitors(id),event_id text NOT NULL,event_kind text NOT NULL,
 occurred_at timestamptz NOT NULL,received_at timestamptz NOT NULL DEFAULT clock_timestamp(),next_check_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,digest text NOT NULL,request_key text UNIQUE NOT NULL,
 decision text NOT NULL CHECK(decision IN ('pending','triggered','disabled','not_matched','stale')),deferred_reason text,
 evaluated_at timestamptz,owner_run_id text UNIQUE,submission_id text UNIQUE REFERENCES thread_submissions(id),acp_run_id text UNIQUE REFERENCES runs(id),
 CHECK ((decision='triggered')=(owner_run_id IS NOT NULL AND submission_id IS NOT NULL AND acp_run_id IS NOT NULL)),
 CHECK (decision='triggered' OR (owner_run_id IS NULL AND submission_id IS NULL AND acp_run_id IS NULL)),
 UNIQUE(monitor_id,event_id)
);
CREATE INDEX pg_monitor_pending ON automation_monitor_runs(monitor_id,next_check_at,received_at,id) WHERE decision='pending';
`;
