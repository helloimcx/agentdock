CREATE DATABASE agentdock_history_stage;
CREATE ROLE fixture_shadow_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD 'fixture-only-shadow-password';
REVOKE CONNECT ON DATABASE agentdock_history_stage FROM PUBLIC;
GRANT CONNECT ON DATABASE agentdock_history_stage TO fixture_shadow_reader;
\connect agentdock_history_stage
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA shadow_history_fixture;
REVOKE ALL ON SCHEMA shadow_history_fixture FROM PUBLIC;
CREATE TABLE shadow_history_fixture.threads (id bytea PRIMARY KEY, workspace_id bytea NOT NULL, session_id bytea NOT NULL, bridge_session_key bytea NOT NULL, title bytea NOT NULL, agent_type bytea NOT NULL, created_at bytea NOT NULL, updated_at bytea NOT NULL, history_count bigint NOT NULL, excerpt bytea NOT NULL, acp_session_id bytea, acp_supports_load bigint NOT NULL, agent_mode bytea NOT NULL, acp_launch_config_key bytea);
CREATE TABLE shadow_history_fixture.messages (id bytea PRIMARY KEY, thread_id bytea NOT NULL, role bytea NOT NULL, content bytea NOT NULL, timestamp bytea NOT NULL, kind bytea NOT NULL, seq bigint NOT NULL, tool_call_json bytea, bridge_kind bytea, bridge_status bytea);
INSERT INTO shadow_history_fixture.threads VALUES
('thread-a','workspace-a','session-a','acp:session-a','Legacy A','hermes','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z',3,'excerpt','old-session',1,'default',NULL),
('thread-b','workspace-b','session-b','acp:session-b','Legacy B','claudecode','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z',0,'','old-b',1,'default',NULL);
INSERT INTO shadow_history_fixture.messages VALUES
('m0','thread-a','user','original','2027-01-01T00:00:00Z','final',0,NULL,NULL,NULL),
('m1','thread-a','assistant',convert_to('binary','UTF8')||decode('00','hex')||convert_to('message','UTF8'),'2027-01-01T00:00:01Z','progress',1,'{"name":"Terminal","status":"completed","output":"fixture output"}','tool',NULL),
('m2','thread-a','assistant','permission','2027-01-01T00:00:02Z','progress',2,'"malformed"','permission','awaiting_input'),
('orphan','deleted-thread','assistant','orphan raw','2027-01-01T00:00:00Z','final',0,NULL,NULL,NULL);
CREATE UNIQUE INDEX shadow_history_fixture_seq ON shadow_history_fixture.messages(thread_id,seq);
GRANT USAGE ON SCHEMA shadow_history_fixture TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_fixture.threads, shadow_history_fixture.messages TO fixture_shadow_reader;

CREATE ROLE fixture_shadow_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD 'fixture-only-shadow-writer-password';
GRANT CONNECT ON DATABASE agentdock_history_stage TO fixture_shadow_writer;
GRANT USAGE ON SCHEMA shadow_history_fixture TO fixture_shadow_writer;
GRANT SELECT ON shadow_history_fixture.threads, shadow_history_fixture.messages TO fixture_shadow_writer;
GRANT UPDATE(content) ON shadow_history_fixture.messages TO fixture_shadow_writer;

CREATE SCHEMA shadow_history_unstable;
REVOKE ALL ON SCHEMA shadow_history_unstable FROM PUBLIC;
CREATE TABLE shadow_history_unstable.threads (LIKE shadow_history_fixture.threads INCLUDING DEFAULTS);
CREATE TABLE shadow_history_unstable.messages (LIKE shadow_history_fixture.messages INCLUDING DEFAULTS);
GRANT USAGE ON SCHEMA shadow_history_unstable TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_unstable.threads, shadow_history_unstable.messages TO fixture_shadow_reader;

CREATE SCHEMA shadow_history_ambiguous;
REVOKE ALL ON SCHEMA shadow_history_ambiguous FROM PUBLIC;
CREATE TABLE shadow_history_ambiguous.threads (LIKE shadow_history_fixture.threads INCLUDING DEFAULTS);
CREATE TABLE shadow_history_ambiguous.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
INSERT INTO shadow_history_ambiguous.threads SELECT * FROM shadow_history_fixture.threads WHERE id=convert_to('thread-a','UTF8');
INSERT INTO shadow_history_ambiguous.threads SELECT * FROM shadow_history_fixture.threads WHERE id=convert_to('thread-a','UTF8');
UPDATE shadow_history_ambiguous.threads SET workspace_id=convert_to('workspace-b','UTF8') WHERE ctid=(SELECT min(ctid) FROM shadow_history_ambiguous.threads);
INSERT INTO shadow_history_ambiguous.messages SELECT * FROM shadow_history_fixture.messages WHERE thread_id=convert_to('thread-a','UTF8');
GRANT USAGE ON SCHEMA shadow_history_ambiguous TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_ambiguous.threads, shadow_history_ambiguous.messages TO fixture_shadow_reader;

CREATE SCHEMA shadow_history_inherited;
REVOKE ALL ON SCHEMA shadow_history_inherited FROM PUBLIC;
CREATE TABLE shadow_history_inherited.threads (LIKE shadow_history_fixture.threads INCLUDING ALL);
CREATE TABLE shadow_history_inherited.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
CREATE TABLE shadow_history_inherited.invisible_child () INHERITS (shadow_history_inherited.threads);
INSERT INTO shadow_history_inherited.invisible_child SELECT * FROM shadow_history_fixture.threads WHERE id=convert_to('thread-b','UTF8');
GRANT USAGE ON SCHEMA shadow_history_inherited TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_inherited.threads, shadow_history_inherited.messages TO fixture_shadow_reader;

CREATE SCHEMA shadow_history_wrong_type;
REVOKE ALL ON SCHEMA shadow_history_wrong_type FROM PUBLIC;
CREATE TABLE shadow_history_wrong_type.threads (LIKE shadow_history_fixture.threads INCLUDING ALL);
CREATE TABLE shadow_history_wrong_type.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
ALTER TABLE shadow_history_wrong_type.messages ALTER COLUMN seq TYPE text USING seq::text;
GRANT USAGE ON SCHEMA shadow_history_wrong_type TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_wrong_type.threads, shadow_history_wrong_type.messages TO fixture_shadow_reader;

CREATE SCHEMA shadow_history_wrong_thread_type;
REVOKE ALL ON SCHEMA shadow_history_wrong_thread_type FROM PUBLIC;
CREATE TABLE shadow_history_wrong_thread_type.threads (LIKE shadow_history_fixture.threads INCLUDING ALL);
CREATE TABLE shadow_history_wrong_thread_type.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
ALTER TABLE shadow_history_wrong_thread_type.messages ALTER COLUMN thread_id TYPE text USING convert_from(thread_id,'UTF8');
GRANT USAGE ON SCHEMA shadow_history_wrong_thread_type TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_wrong_thread_type.threads, shadow_history_wrong_thread_type.messages TO fixture_shadow_reader;

CREATE SCHEMA shadow_history_rls;
REVOKE ALL ON SCHEMA shadow_history_rls FROM PUBLIC;
CREATE TABLE shadow_history_rls.threads (LIKE shadow_history_fixture.threads INCLUDING ALL);
CREATE TABLE shadow_history_rls.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
INSERT INTO shadow_history_rls.threads SELECT * FROM shadow_history_fixture.threads;
INSERT INTO shadow_history_rls.messages SELECT * FROM shadow_history_fixture.messages;
ALTER TABLE shadow_history_rls.threads ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_hide_thread ON shadow_history_rls.threads FOR SELECT TO fixture_shadow_reader USING (id<>convert_to('thread-b','UTF8'));
GRANT USAGE ON SCHEMA shadow_history_rls TO fixture_shadow_reader;
GRANT SELECT ON shadow_history_rls.threads,shadow_history_rls.messages TO fixture_shadow_reader;
