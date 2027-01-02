/** v4 isolated identity authority; credentials are encrypted, never inline runtime JSON. */
export const CORE_IDENTITY_DDL = `
CREATE TABLE pg_identity_meta(id integer PRIMARY KEY CHECK(id=1),key_id text NOT NULL);
CREATE TABLE model_providers(
  id text NOT NULL,revision integer NOT NULL CHECK(revision>0),name text NOT NULL,base_url text NOT NULL,model text NOT NULL,
  envelope jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(id,revision)
);
CREATE TABLE workspace_registry(
  id text PRIMARY KEY,display_name text NOT NULL,path text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE workspace_security_settings(
  workspace_id text PRIMARY KEY REFERENCES workspace_registry(id),permissions jsonb NOT NULL
);
CREATE TABLE runtime_config(
  workspace_id text PRIMARY KEY REFERENCES workspace_registry(id),provider_id text NOT NULL,provider_revision integer NOT NULL,
  boundary text NOT NULL,FOREIGN KEY(provider_id,provider_revision) REFERENCES model_providers(id,revision)
);
`;
