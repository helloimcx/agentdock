/** v7 observation facts. Historical v6 runs are not fabricated as metered. */
export const CORE_OBSERVABILITY_DDL = `
CREATE TABLE pg_metering_tariffs(
  id text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspace_registry(id),provider_id text NOT NULL,provider_revision integer NOT NULL,
  input_rate numeric(18,6) NOT NULL CHECK(input_rate>=0),output_rate numeric(18,6) NOT NULL CHECK(output_rate>=0),
  cache_read_rate numeric(18,6) NOT NULL CHECK(cache_read_rate>=0),cache_write_rate numeric(18,6) NOT NULL CHECK(cache_write_rate>=0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(workspace_id,provider_id,provider_revision),
  FOREIGN KEY(provider_id,provider_revision) REFERENCES model_providers(id,revision)
);
CREATE TABLE pg_run_metering(
  run_id text PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,workspace_id text NOT NULL,
  tariff_id text REFERENCES pg_metering_tariffs(id),provider_id text,model_id text,durable_submission_id text,digest text,
  status text NOT NULL CHECK(status IN ('pending','known','partial','unknown')),created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE run_spans(
  id text PRIMARY KEY,run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,parent_span_id text,
  kind text NOT NULL CHECK(kind IN ('plan','model_call')),name text NOT NULL,status text NOT NULL CHECK(status IN ('running','completed','failed')),
  started_at timestamptz NOT NULL,ended_at timestamptz,duration_ms bigint,usage_json jsonb,output_json jsonb,
  UNIQUE(id,run_id),FOREIGN KEY(parent_span_id,run_id) REFERENCES run_spans(id,run_id)
);
CREATE INDEX pg_span_run_time ON run_spans(run_id,started_at,id);
CREATE TABLE cost_events(
  id text PRIMARY KEY,workspace_id text NOT NULL,thread_id text NOT NULL,run_id text UNIQUE NOT NULL,
  agent_type text NOT NULL,provider_id text,model_id text,channel_id text,source_kind text NOT NULL,source_id text,
  tokens_in bigint NOT NULL,tokens_out bigint NOT NULL,tokens_cache bigint NOT NULL,tokens_total bigint NOT NULL,
  usage_status text NOT NULL CHECK(usage_status IN ('known','partial','unknown')),cost_usd numeric(30,12),recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(run_id,thread_id) REFERENCES runs(id,thread_id),CHECK(cost_usd IS NULL OR cost_usd>=0)
);
CREATE INDEX pg_cost_workspace_recorded ON cost_events(workspace_id,recorded_at,id);
CREATE TABLE budgets(
  id text PRIMARY KEY,workspace_id text NOT NULL REFERENCES workspace_registry(id),name text NOT NULL,
  scope_kind text NOT NULL CHECK(scope_kind='workspace'),period_kind text NOT NULL CHECK(period_kind IN ('daily','weekly','monthly')),
  limit_usd numeric(18,6) NOT NULL CHECK(limit_usd>0),soft_threshold numeric(6,4) NOT NULL CHECK(soft_threshold>0 AND soft_threshold<=1),
  hard_threshold numeric(6,4) NOT NULL CHECK(hard_threshold>=soft_threshold AND hard_threshold<=1),action text NOT NULL CHECK(action='alert'),
  enabled boolean NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
`;
