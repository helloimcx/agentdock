import { defineSqlMigration } from './runner.js';

export const securityFoundationMigration = defineSqlMigration({
  version: 1,
  name: 'security-foundation',
  sql: `
    CREATE TABLE secrets (
      id TEXT PRIMARY KEY,
      ref TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL,
      owner_id TEXT,
      version INTEGER NOT NULL,
      key_version INTEGER NOT NULL,
      nonce BLOB,
      ciphertext BLOB,
      tag BLOB,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_secrets_purpose_owner
      ON secrets(purpose, owner_id);
  `,
});
