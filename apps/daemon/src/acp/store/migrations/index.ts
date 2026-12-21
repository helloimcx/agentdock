import type { DatabaseSync } from 'node:sqlite';
import { securityFoundationMigration } from './001-security-foundation.js';
import { executionAuthorityMigration } from './002-execution-authority.js';
import { sandboxResourcesMigration } from './003-sandbox-resources.js';
import { operationLedgerMigration } from './004-operation-ledger.js';
import { webhookTokenHashMigration } from './005-webhook-token-hash.js';
import { workspaceMetadataScrubMigration } from './006-workspace-metadata-scrub.js';
import { externalPrincipalBindingMigration } from './007-external-principal-binding.js';
import { workspaceEvidenceMigration } from './008-workspace-evidence.js';
import { contextOrchestrationMigration } from './009-context-orchestration.js';
import { operationSandboxBindingMigration } from './010-operation-sandbox-binding.js';
import {
  runSqliteMigrations,
  type RunSqliteMigrationsOptions,
  type SqliteMigration,
  type SqliteMigrationRunResult,
} from './runner.js';

export const localCoreMigrations: readonly SqliteMigration[] = Object.freeze([
  securityFoundationMigration,
  executionAuthorityMigration,
  sandboxResourcesMigration,
  operationLedgerMigration,
  webhookTokenHashMigration,
  workspaceMetadataScrubMigration,
  externalPrincipalBindingMigration,
  workspaceEvidenceMigration,
  contextOrchestrationMigration,
  operationSandboxBindingMigration,
]);

export function runLocalCoreMigrations(
  db: DatabaseSync,
  options?: RunSqliteMigrationsOptions,
): SqliteMigrationRunResult {
  return runSqliteMigrations(db, localCoreMigrations, options);
}

export { securityFoundationMigration } from './001-security-foundation.js';
export { sandboxResourcesMigration } from './003-sandbox-resources.js';
export { operationLedgerMigration } from './004-operation-ledger.js';
export { webhookTokenHashMigration } from './005-webhook-token-hash.js';
export { workspaceMetadataScrubMigration } from './006-workspace-metadata-scrub.js';
export { externalPrincipalBindingMigration } from './007-external-principal-binding.js';
export { workspaceEvidenceMigration } from './008-workspace-evidence.js';
export { contextOrchestrationMigration } from './009-context-orchestration.js';
export { operationSandboxBindingMigration } from './010-operation-sandbox-binding.js';
export type {
  RunSqliteMigrationsOptions,
  SqliteMigration,
  SqliteMigrationRunResult,
} from './runner.js';
