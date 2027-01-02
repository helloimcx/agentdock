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

-- Independent base history for execution import, including one exact final message.
CREATE SCHEMA shadow_history_execution_fixture;
REVOKE ALL ON SCHEMA shadow_history_execution_fixture FROM PUBLIC;
CREATE TABLE shadow_history_execution_fixture.threads (LIKE shadow_history_fixture.threads INCLUDING ALL);
CREATE TABLE shadow_history_execution_fixture.messages (LIKE shadow_history_fixture.messages INCLUDING ALL);
INSERT INTO shadow_history_execution_fixture.threads SELECT * FROM shadow_history_fixture.threads;
INSERT INTO shadow_history_execution_fixture.messages SELECT * FROM shadow_history_fixture.messages;
INSERT INTO shadow_history_execution_fixture.messages VALUES
('final-b','thread-b','assistant','exact final','2027-01-02T00:00:00Z','final',0,NULL,NULL,NULL);
UPDATE shadow_history_execution_fixture.threads SET history_count=1 WHERE id=convert_to('thread-b','UTF8');
GRANT USAGE ON SCHEMA shadow_history_execution_fixture TO fixture_shadow_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA shadow_history_execution_fixture TO fixture_shadow_reader;

-- Separate read-only execution archive for normalized terminal facts.
CREATE SCHEMA shadow_execution_fixture;
REVOKE ALL ON SCHEMA shadow_execution_fixture FROM PUBLIC;
CREATE TABLE shadow_execution_fixture.runs(id bytea PRIMARY KEY,thread_id bytea,status bytea,started_at bytea,updated_at bytea);
CREATE TABLE shadow_execution_fixture.agent_tasks(id bytea PRIMARY KEY,workspace_id bytea,device_id bytea,runtime_id bytea,thread_id bytea,run_id bytea,title bytea,prompt bytea,status bytea,created_at bytea,updated_at bytea,queued_at bytea,started_at bytea,completed_at bytea,summary bytea,error bytea,timeline_json bytea,logs_json bytea,artifacts_json bytea,approval_ids_json bytea,metadata_json bytea);
CREATE TABLE shadow_execution_fixture.run_final_results(run_id bytea PRIMARY KEY,thread_id bytea,content bytea,message_id bytea,updated_at bytea);
CREATE TABLE shadow_execution_fixture.thread_runtime_revisions(thread_id bytea PRIMARY KEY,revision bigint);
INSERT INTO shadow_execution_fixture.runs VALUES
('completed','thread-a','completed','2027-01-01','2027-01-02'),
('failed','thread-b','failed','2027-01-01','2027-01-02'),
('completed-b','thread-b','completed','2027-01-01','2027-01-02'),
('active','thread-a','running','2027-01-01','2027-01-02'),
('orphan','deleted-thread','completed','2027-01-01','2027-01-02'),
('uncertain','thread-a','interrupted','2027-01-01','2027-01-02');
INSERT INTO shadow_execution_fixture.agent_tasks VALUES
('task-completed','workspace-a','local','claudecode','thread-a','completed','done',NULL,'completed','2027-01-01','2027-01-02',NULL,NULL,'2027-01-02','Done',NULL,'[]','[]','[]','[]','{}'),
('task-completed-b','workspace-b','local','claudecode','thread-b','completed-b','done',NULL,'completed','2027-01-01','2027-01-02',NULL,NULL,'2027-01-02','Done',NULL,'[]','[]','[]','[]','{}'),
('task-failed','workspace-b','local','claudecode','thread-b','failed','failed',NULL,'completed','2027-01-01','2027-01-02',NULL,NULL,'2027-01-02',NULL,NULL,'[]','[]','[]','[]','{}'),
('task-active','workspace-a','local','hermes','thread-a','active','active',NULL,'running','2027-01-01','2027-01-02',NULL,NULL,NULL,NULL,NULL,'[]','[]','[]','[]','{}'),
('task-orphan','workspace-a','local','hermes','thread-a','absent','orphan',NULL,'completed','2027-01-01','2027-01-02',NULL,NULL,NULL,NULL,NULL,'[]','[]','[]','[]','{}'),
('task-uncertain','workspace-a','local','hermes','thread-a','uncertain','uncertain',NULL,'cancelled','2027-01-01','2027-01-02',NULL,NULL,NULL,NULL,NULL,'[]','[]','[]','[]','{}');
INSERT INTO shadow_execution_fixture.run_final_results VALUES
('completed','thread-a','not the original final','m0','2027-01-02'),
('completed-b','thread-b','exact final','final-b','2027-01-02');
INSERT INTO shadow_execution_fixture.thread_runtime_revisions VALUES ('thread-a',99),('thread-b',3),('deleted-thread',7);
GRANT USAGE ON SCHEMA shadow_execution_fixture TO fixture_shadow_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA shadow_execution_fixture TO fixture_shadow_reader;

CREATE TABLE shadow_execution_fixture.thread_submissions(id bytea PRIMARY KEY,thread_id bytea,request_id bytea,operation_kind bytea,runtime_type bytea,run_id bytea,message_id bytea,task_id bytea,digest bytea,payload_json bytea,status bytea,result_json bytea,error bytea,created_at bytea,updated_at bytea);
INSERT INTO shadow_execution_fixture.thread_submissions VALUES
('receipt-complete','thread-a','request-complete','message','claudecode','completed','m0','task-completed','fixture-digest','{"input":"original"}','completed','{"ok":true}',NULL,'2027-01-01','2027-01-02'),
('receipt-unknown','thread-a','request-unknown','message','hermes','uncertain','m0','task-uncertain','fixture-unknown','{"input":"original"}','unknown',NULL,'unresolved','2027-01-01','2027-01-02'),
('receipt-action','thread-a','request-action','action','claudecode','synthetic-action-run',NULL,NULL,'fixture-action','{"targetRunId":"completed"}','completed','{"ok":true}',NULL,'2027-01-01','2027-01-02');
GRANT SELECT ON shadow_execution_fixture.thread_submissions TO fixture_shadow_reader;
CREATE SCHEMA shadow_execution_bad_receipt_fixture;
REVOKE ALL ON SCHEMA shadow_execution_bad_receipt_fixture FROM PUBLIC;
CREATE TABLE shadow_execution_bad_receipt_fixture.thread_submissions (LIKE shadow_execution_fixture.thread_submissions INCLUDING ALL);
INSERT INTO shadow_execution_bad_receipt_fixture.thread_submissions SELECT * FROM shadow_execution_fixture.thread_submissions;
UPDATE shadow_execution_bad_receipt_fixture.thread_submissions SET runtime_type=convert_to('hermes','UTF8') WHERE id=convert_to('receipt-complete','UTF8');
GRANT USAGE ON SCHEMA shadow_execution_bad_receipt_fixture TO fixture_shadow_reader;
GRANT SELECT ON shadow_execution_bad_receipt_fixture.thread_submissions TO fixture_shadow_reader;
