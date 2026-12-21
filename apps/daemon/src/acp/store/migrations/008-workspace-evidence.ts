import { defineSqlMigration } from './runner.js';

const WORKSPACE_EVIDENCE_SQL = `
  CREATE TABLE IF NOT EXISTS workspace_versions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    manifest_digest TEXT NOT NULL,
    entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
    total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
    source TEXT NOT NULL,
    run_id TEXT,
    thread_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_versions_workspace_created
    ON workspace_versions (workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS workspace_version_entries (
    version_id TEXT NOT NULL,
    path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    digest TEXT NOT NULL,
    mode INTEGER,
    PRIMARY KEY (version_id, path),
    FOREIGN KEY (version_id) REFERENCES workspace_versions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    media_type TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS artifact_registrations (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    workspace_id TEXT,
    workspace_version_id TEXT,
    run_id TEXT,
    thread_id TEXT,
    source TEXT NOT NULL,
    original_name TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (artifact_id) REFERENCES artifacts(id),
    FOREIGN KEY (workspace_version_id) REFERENCES workspace_versions(id)
  );
  CREATE INDEX IF NOT EXISTS idx_artifact_registrations_run_created
    ON artifact_registrations (run_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_artifact_registrations_workspace_created
    ON artifact_registrations (workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS workspace_verifications (
    id TEXT PRIMARY KEY,
    workspace_version_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    manifest_digest TEXT NOT NULL,
    run_id TEXT,
    thread_id TEXT,
    kind TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    spec_digest TEXT,
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'inconclusive', 'unknown')),
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (workspace_version_id) REFERENCES workspace_versions(id),
    FOREIGN KEY (artifact_id) REFERENCES artifacts(id)
  );
  CREATE INDEX IF NOT EXISTS idx_workspace_verifications_workspace_created
    ON workspace_verifications (workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_workspace_verifications_run_created
    ON workspace_verifications (run_id, created_at);
`;

export const workspaceEvidenceMigration = defineSqlMigration({
  version: 8,
  name: 'workspace-evidence',
  sql: WORKSPACE_EVIDENCE_SQL,
});
