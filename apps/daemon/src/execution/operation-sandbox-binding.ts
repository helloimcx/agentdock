import type { DatabaseSync } from 'node:sqlite';
import type { SandboxResourceId } from '@cc/superai-contracts';
import { sqliteTableExists } from '../kernel/sqlite-schema-inspection.js';
import { OperationValidationError } from './operation-contracts.js';

interface SandboxBindingRow {
  readonly id: string;
  readonly binding_run_id: string | null;
  readonly binding_thread_id: string | null;
  readonly binding_workspace_id: string | null;
  readonly binding_principal_id: string | null;
}

interface RunBindingRow {
  readonly id: string;
  readonly thread_id: string;
  readonly workspace_id: string | null;
  readonly principal_id: string | null;
}

export function resolveOperationSandboxResourceId(
  db: DatabaseSync,
  runId: string,
  explicit?: SandboxResourceId,
): SandboxResourceId | null {
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || explicit.trim().length === 0) {
      throw new OperationValidationError('sandboxResourceId must be a non-empty string.');
    }
    return explicit;
  }
  if (!sqliteTableExists(db, 'sandbox_resources')) return null;
  const run = db.prepare(`
    SELECT id, thread_id, workspace_id, principal_id FROM runs WHERE id = ?
  `).get(runId) as RunBindingRow | undefined;
  if (!run) return null;
  const rows = db.prepare(`
    SELECT id, binding_run_id, binding_thread_id, binding_workspace_id, binding_principal_id
    FROM sandbox_resources
    WHERE tombstone = 0 AND desired_state <> 'deleted'
    ORDER BY updated_at DESC, id DESC
  `).all() as unknown as SandboxBindingRow[];
  const runBound = rows.find((row) => row.binding_run_id === run.id);
  if (runBound) return runBound.id as SandboxResourceId;
  const threadBound = rows.find((row) => rowMatchesRunBinding(row, run));
  return threadBound ? threadBound.id as SandboxResourceId : null;
}

function rowMatchesRunBinding(row: SandboxBindingRow, run: RunBindingRow): boolean {
  if (row.binding_run_id) return false;
  if (!row.binding_thread_id && !row.binding_workspace_id && !row.binding_principal_id) {
    return false;
  }
  if (row.binding_thread_id && row.binding_thread_id !== run.thread_id) return false;
  if (row.binding_workspace_id && row.binding_workspace_id !== run.workspace_id) return false;
  if (row.binding_principal_id && row.binding_principal_id !== run.principal_id) return false;
  return true;
}
