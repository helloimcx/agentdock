/** v5: isolated channel identities and ingress; no live channel credentials or outbound transport. */
export const CORE_CHANNEL_DDL = `
CREATE TABLE platform_pairings(
  code text PRIMARY KEY, workspace_id text NOT NULL REFERENCES workspace_registry(id),
  instance_id text NOT NULL, chat_id text NOT NULL, platform_user_id text NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','approved','expired')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE platform_users(
  workspace_id text NOT NULL REFERENCES workspace_registry(id), instance_id text NOT NULL,
  chat_id text NOT NULL, platform_user_id text NOT NULL, pairing_code text UNIQUE NOT NULL REFERENCES platform_pairings(code),
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,instance_id,chat_id,platform_user_id)
);
CREATE TABLE platform_thread_bindings(
  workspace_id text NOT NULL, instance_id text NOT NULL, chat_id text NOT NULL, platform_user_id text NOT NULL,
  thread_id text UNIQUE NOT NULL REFERENCES threads(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,instance_id,chat_id,platform_user_id),
  FOREIGN KEY(workspace_id,instance_id,chat_id,platform_user_id)
    REFERENCES platform_users(workspace_id,instance_id,chat_id,platform_user_id)
);
CREATE TABLE channel_message_admissions(
  request_key text PRIMARY KEY, workspace_id text NOT NULL, instance_id text NOT NULL,
  chat_id text NOT NULL, platform_user_id text NOT NULL, message_id text NOT NULL,
  digest text NOT NULL, submission_id text UNIQUE NOT NULL REFERENCES thread_submissions(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(workspace_id,instance_id,chat_id,platform_user_id)
    REFERENCES platform_thread_bindings(workspace_id,instance_id,chat_id,platform_user_id)
);
CREATE TABLE channel_command_admissions(
  request_key text PRIMARY KEY, workspace_id text NOT NULL, instance_id text NOT NULL,
  chat_id text NOT NULL, platform_user_id text NOT NULL, message_id text NOT NULL, digest text NOT NULL,
  status text NOT NULL CHECK(status='blocked'), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(workspace_id,instance_id,chat_id,platform_user_id)
    REFERENCES platform_thread_bindings(workspace_id,instance_id,chat_id,platform_user_id)
);
`;
