import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { LocalSubmissionStore } from '../../apps/daemon/src/acp/store/submission-store.js';
import {
  externalPrincipalBindingMigration,
  contextOrchestrationMigration,
  localCoreMigrations,
  operationLedgerMigration,
  operationSandboxBindingMigration,
  runLocalCoreMigrations,
  sandboxResourcesMigration,
  webhookTokenHashMigration,
  workspaceEvidenceMigration,
  workspaceMetadataScrubMigration,
} from '../../apps/daemon/src/acp/store/migrations/index.js';
import { executionAuthorityMigration } from '../../apps/daemon/src/acp/store/migrations/002-execution-authority.js';
import {
  asPrincipalId,
  asRunId,
  asSubmissionId,
  DefaultRunCoordinator,
  IdempotencyConflictError,
  SqliteRunStore,
} from '../../apps/daemon/src/execution/index.js';

const NOW = '2026-12-20T09:00:00.000Z';
const WORKSPACE_ID = 'legacy-workspace';
const THREAD_ID = 'thread:legacy-workspace::00000000-0000-4000-8000-000000000010';
const SESSION_ID = '00000000-0000-4000-8000-000000000010';
const APPROVAL_ID = 'approval:00000000-0000-4000-8000-000000000030';

type SqlRow = Record<string, unknown>;

function runId(sequence: number): string {
  const suffix = String(sequence).padStart(12, '0');
  return `run:agentdock::00000000-0000-4000-8000-${suffix}:1734685200000`;
}

function withMemoryDb(run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:');
  try {
    run(db);
  } finally {
    db.close();
  }
}

function pragmaNumber(db: DatabaseSync, pragma: 'foreign_keys' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number | bigint> | undefined;
  return Number(row?.[pragma] ?? 0);
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function indexColumns(db: DatabaseSync, indexName: string): string[] {
  return (db.prepare(`PRAGMA index_info(${indexName})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function hasUniqueIndex(db: DatabaseSync, table: string, columns: readonly string[]): boolean {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string; unique: number }>;
  return indexes.some((index) => index.unique === 1 && indexColumns(db, index.name).join(',') === columns.join(','));
}

function hasIndex(db: DatabaseSync, table: string, indexName: string): boolean {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>;
  return indexes.some((index) => index.name === indexName);
}

function indexSql(db: DatabaseSync, indexName: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName) as {
    sql: string;
  } | undefined;
  assert.ok(row);
  return row.sql;
}

function insertLegacyThread(
  db: DatabaseSync,
  threadId = THREAD_ID,
  workspaceId = WORKSPACE_ID,
  sessionId = SESSION_ID,
): void {
  db.prepare(`
    INSERT INTO threads (
      id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    threadId,
    workspaceId,
    sessionId,
    `pi:${workspaceId}:${sessionId}`,
    'Legacy thread',
    'pi',
    NOW,
    NOW,
  );
}

function insertLegacyRun(db: DatabaseSync, id: string, threadId: string, status: string): void {
  db.prepare(`
    INSERT INTO runs (id, thread_id, status, started_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, threadId, status, NOW, NOW);
}

function insertLegacyApproval(db: DatabaseSync, id: string, threadId: string, runIdValue: string): void {
  db.prepare(`
    INSERT INTO approval_requests (
      id, workspace_id, task_id, thread_id, run_id, device_id, kind, status, risk_level, title, description,
      requested_action, command, scopes_json, options_json, requested_by, created_at, updated_at, expires_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    WORKSPACE_ID,
    null,
    threadId,
    runIdValue,
    'local',
    'command',
    'high',
    'Legacy approval',
    'Existing approval row',
    'Run legacy command',
    'echo legacy',
    '["command.execute"]',
    '[]',
    'agent',
    NOW,
    NOW,
    null,
    '{}',
  );
}

function insertAttempt(
  db: DatabaseSync,
  input: {
    id: string;
    runId: string;
    epoch: number;
    state: string;
    workerId?: string;
    bootId?: string;
    runtimeType?: string;
  },
): void {
  db.prepare(`
    INSERT INTO run_attempts (
      id, run_id, epoch, worker_id, boot_id, runtime_type, state, lease_expires_at, heartbeat_at,
      config_digest, boundary_digest, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.runId,
    input.epoch,
    input.workerId ?? 'worker:local-1',
    input.bootId ?? 'boot:00000000-0000-4000-8000-000000000040',
    input.runtimeType ?? 'pi',
    input.state,
    '2026-12-20T09:05:00.000Z',
    NOW,
    'config:sha256:1111',
    'boundary:sha256:2222',
    NOW,
    NOW,
  );
}

function insertEvent(db: DatabaseSync, id: string, runIdValue: string, seq: number, payload = '{}'): void {
  db.prepare(`
    INSERT INTO run_events (
      id, run_id, seq, schema_version, type, attempt_epoch, payload_json, created_at
    ) VALUES (?, ?, ?, 1, 'run.admitted', 1, ?, ?)
  `).run(id, runIdValue, seq, payload, NOW);
}

function insertManagedOperation(
  db: DatabaseSync,
  input: {
    id: string;
    runId: string;
    attemptId: string;
    operationKey: string;
    executionId: string;
    capabilityId?: string | null;
  },
): void {
  db.prepare(`
    INSERT INTO tool_operations (
      id, run_id, attempt_id, attempt_epoch, operation_key, canonical_input_digest,
      capability_id, schema_digest, policy_digest, effect_class, execution_id, provider_identity,
      state, approval_id, result_ref, observation_mode, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'non_idempotent_write', ?, ?, 'proposed', ?, ?, 'managed', ?, ?)
  `).run(
    input.id,
    input.runId,
    input.attemptId,
    input.operationKey,
    'input:sha256:3333',
    input.capabilityId === undefined ? 'tool.bash' : input.capabilityId,
    'schema:sha256:4444',
    'policy:sha256:5555',
    input.executionId,
    'provider:opensandbox:local',
    APPROVAL_ID,
    'artifact:sha256:6666',
    NOW,
    NOW,
  );
}

function migratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date(NOW) });
  insertLegacyThread(db);
  return db;
}

test('fresh database applies 001 through 010 with execution, sandbox, operation, evidence, orchestration and sandbox-binding tables', () => {
  withMemoryDb((db) => {
    ensureLocalCoreAcpSchema(db);
    const result = runLocalCoreMigrations(db, { now: () => new Date(NOW) });

    assert.deepEqual(result, {
      previousVersion: 0,
      currentVersion: 10,
      appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    });
    assert.equal(localCoreMigrations.length, 10);
    assert.equal(localCoreMigrations[1], executionAuthorityMigration);
    assert.equal(localCoreMigrations[2], sandboxResourcesMigration);
    assert.equal(localCoreMigrations[3], operationLedgerMigration);
    assert.equal(localCoreMigrations[4], webhookTokenHashMigration);
    assert.equal(localCoreMigrations[5], workspaceMetadataScrubMigration);
    assert.equal(localCoreMigrations[6], externalPrincipalBindingMigration);
    assert.equal(localCoreMigrations[7], workspaceEvidenceMigration);
    assert.equal(localCoreMigrations[8], contextOrchestrationMigration);
    assert.equal(localCoreMigrations[9], operationSandboxBindingMigration);
    assert.equal(pragmaNumber(db, 'user_version'), 10);
    assert.equal(pragmaNumber(db, 'foreign_keys'), 1);

    for (const table of [
      'schema_migrations',
      'secrets',
      'run_attempts',
      'run_events',
      'tool_operations',
      'reconciliation_cases',
      'usage_reservations',
      'sandbox_resources',
      'operation_batches',
      'operation_intents',
      'operation_batch_members',
      'operation_dispatches',
      'workspace_versions',
      'workspace_version_entries',
      'artifacts',
      'artifact_registrations',
      'workspace_verifications',
      'context_projections',
      'run_relationships',
    ]) {
      assert.equal(tableExists(db, table), true, table);
    }

    const ledger = (db.prepare(`
      SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC
    `).all() as Array<{ version: number; name: string; checksum: string }>).map((row) => ({ ...row }));
    assert.deepEqual(ledger.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(ledger.map((row) => row.name), [
      'security-foundation',
      'execution-authority',
      'sandbox-resources',
      'operation-ledger',
      'webhook-token-hash',
      'workspace-metadata-scrub',
      'external-principal-binding',
      'workspace-evidence',
      'context-orchestration',
      'operation-sandbox-binding',
    ]);
    assert.equal(ledger[1].checksum, executionAuthorityMigration.checksum);
    assert.match(ledger[1].checksum, /^[a-f0-9]{64}$/);
    assert.equal(ledger[2].checksum, sandboxResourcesMigration.checksum);
    assert.match(ledger[2].checksum, /^[a-f0-9]{64}$/);
    assert.equal(ledger[3].checksum, operationLedgerMigration.checksum);
    assert.match(ledger[3].checksum, /^[a-f0-9]{64}$/);
    assert.equal(ledger[4].checksum, webhookTokenHashMigration.checksum);
    assert.equal(ledger[5].checksum, workspaceMetadataScrubMigration.checksum);
    assert.equal(ledger[6].checksum, externalPrincipalBindingMigration.checksum);
    assert.equal(ledger[7].checksum, workspaceEvidenceMigration.checksum);
    assert.equal(ledger[8].checksum, contextOrchestrationMigration.checksum);
    assert.equal(ledger[9].checksum, operationSandboxBindingMigration.checksum);

    const runColumns = columnNames(db, 'runs');
    for (const column of [
      'lifecycle_state',
      'workspace_id',
      'principal_id',
      'kind',
      'current_attempt_epoch',
      'lease_owner',
      'lease_expires_at',
      'available_at',
      'cancel_requested_at',
      'terminal_reason',
      'legacy_baseline',
    ]) {
      assert.ok(runColumns.includes(column), column);
    }
    const approvalColumns = columnNames(db, 'approval_requests');
    for (const column of [
      'operation_id',
      'attempt_id',
      'attempt_epoch',
      'input_digest',
      'policy_digest',
      'approval_digest',
    ]) {
      assert.ok(approvalColumns.includes(column), column);
    }

    assert.deepEqual(columnNames(db, 'run_attempts'), [
      'id', 'run_id', 'epoch', 'worker_id', 'boot_id', 'runtime_type', 'state',
      'lease_expires_at', 'heartbeat_at', 'config_digest', 'boundary_digest', 'created_at', 'updated_at',
    ]);
    assert.deepEqual(columnNames(db, 'run_events'), [
      'id', 'run_id', 'seq', 'schema_version', 'type', 'attempt_epoch', 'operation_id',
      'sandbox_resource_id', 'approval_id', 'payload_json', 'created_at', 'causation_id',
    ]);
    assert.deepEqual(columnNames(db, 'tool_operations'), [
      'id', 'run_id', 'attempt_id', 'attempt_epoch', 'operation_key', 'canonical_input_digest',
      'capability_id', 'schema_digest', 'policy_digest', 'effect_class', 'execution_id',
      'provider_identity', 'state', 'approval_id', 'result_ref', 'observation_mode',
      'created_at', 'updated_at', 'sandbox_resource_id',
    ]);
    assert.deepEqual(columnNames(db, 'reconciliation_cases'), [
      'id', 'run_id', 'operation_id', 'state', 'version', 'evidence_json', 'resolved_by',
      'resolution', 'created_at', 'updated_at', 'resolved_at',
    ]);
    assert.deepEqual(columnNames(db, 'usage_reservations'), [
      'id', 'run_id', 'operation_id', 'request_key', 'state', 'unit', 'units', 'amount',
      'reserved_units', 'reserved_amount', 'unknown_reason', 'created_at', 'updated_at',
    ]);

    assert.equal(hasUniqueIndex(db, 'run_attempts', ['run_id', 'epoch']), true);
    assert.equal(hasUniqueIndex(db, 'run_attempts', ['run_id']), true);
    assert.match(indexSql(db, 'idx_run_attempts_one_active'), /WHERE state IN \('claiming', 'active', 'running'\)/);
    assert.equal(hasUniqueIndex(db, 'run_events', ['run_id', 'seq']), true);
    assert.equal(hasUniqueIndex(db, 'tool_operations', ['run_id', 'operation_key']), true);
    assert.equal(hasUniqueIndex(db, 'tool_operations', ['execution_id']), true);
    assert.equal(hasUniqueIndex(db, 'reconciliation_cases', ['operation_id']), true);
    assert.equal(hasUniqueIndex(db, 'usage_reservations', ['request_key']), true);
    for (const [table, index] of [
      ['runs', 'idx_runs_lifecycle_available'],
      ['runs', 'idx_runs_workspace_updated'],
      ['runs', 'idx_runs_lease_expires'],
      ['approval_requests', 'idx_approval_requests_operation_id'],
      ['run_attempts', 'idx_run_attempts_run_state'],
      ['run_attempts', 'idx_run_attempts_lease'],
      ['run_events', 'idx_run_events_operation'],
      ['tool_operations', 'idx_tool_operations_run_state'],
      ['tool_operations', 'idx_tool_operations_attempt'],
      ['tool_operations', 'idx_tool_operations_sandbox_resource'],
      ['reconciliation_cases', 'idx_reconciliation_cases_run_state'],
      ['usage_reservations', 'idx_usage_reservations_run_state'],
      ['usage_reservations', 'idx_usage_reservations_operation'],
    ] as const) {
      assert.equal(hasIndex(db, table, index), true, index);
    }
    assert.equal(hasIndex(db, 'context_projections', 'idx_context_projections_run_created'), true);
    assert.equal(hasIndex(db, 'run_relationships', 'idx_run_relationships_parent_state'), true);
    assert.equal(hasIndex(db, 'run_relationships', 'idx_run_relationships_child'), true);
    assert.equal(
      hasIndex(db, 'run_relationships', 'idx_run_relationships_budget_reservation'),
      true,
    );
    assert.match(
      indexSql(db, 'idx_run_relationships_budget_reservation'),
      /WHERE budget_reservation_id IS NOT NULL/,
    );

    const attemptForeignKeys = db.prepare('PRAGMA foreign_key_list(run_attempts)').all() as Array<{ table: string }>;
    assert.ok(attemptForeignKeys.some((key) => key.table === 'runs'));
    const operationForeignKeys = db.prepare('PRAGMA foreign_key_list(tool_operations)').all() as Array<{ table: string }>;
    assert.ok(operationForeignKeys.some((key) => key.table === 'runs'));
    assert.ok(operationForeignKeys.some((key) => key.table === 'run_attempts'));
  });
});

test('legacy database backfills canonical run fields without fabricating execution evidence', () => {
  withMemoryDb((db) => {
    ensureLocalCoreAcpSchema(db);
    insertLegacyThread(db);
    const legacyStatuses: Array<[legacy: string, canonical: string]> = [
      ['queued', 'queued'],
      ['running', 'running'],
      ['awaiting_input', 'waiting_approval'],
      ['completed', 'completed'],
      ['failed', 'failed'],
      ['canceled', 'canceled'],
      ['cancelled', 'canceled'],
      ['interrupted', 'interrupted'],
      ['needs_reconciliation', 'needs_reconciliation'],
    ];
    const runs = legacyStatuses.map(([legacyStatus, canonical], index) => {
      const id = runId(index + 1);
      insertLegacyRun(db, id, THREAD_ID, legacyStatus);
      return { id, canonical };
    });
    const firstRunId = runs[0].id;
    insertLegacyApproval(db, APPROVAL_ID, THREAD_ID, firstRunId);

    const result = runLocalCoreMigrations(db, { now: () => new Date(NOW) });
    assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    for (const run of runs) {
      const row = db.prepare(`
        SELECT workspace_id, principal_id, kind, lifecycle_state, current_attempt_epoch,
               lease_owner, lease_expires_at, available_at, cancel_requested_at, terminal_reason,
               legacy_baseline
        FROM runs WHERE id = ?
      `).get(run.id) as SqlRow;
      assert.equal(row.workspace_id, WORKSPACE_ID, run.id);
      assert.equal(row.principal_id, 'principal:legacy', run.id);
      assert.equal(row.kind, 'legacy', run.id);
      assert.equal(row.lifecycle_state, run.canonical, run.id);
      assert.equal(row.current_attempt_epoch, 0, run.id);
      assert.equal(row.lease_owner, null, run.id);
      assert.equal(row.lease_expires_at, null, run.id);
      assert.equal(row.available_at, null, run.id);
      assert.equal(row.cancel_requested_at, null, run.id);
      assert.equal(row.terminal_reason, null, run.id);
      assert.equal(row.legacy_baseline, 1, run.id);
    }

    const approval = db.prepare(`
      SELECT run_id, title, operation_id, attempt_id, attempt_epoch, input_digest, policy_digest, approval_digest
      FROM approval_requests WHERE id = ?
    `).get(APPROVAL_ID) as SqlRow;
    assert.equal(approval.run_id, firstRunId);
    assert.equal(approval.title, 'Legacy approval');
    assert.equal(approval.operation_id, null);
    assert.equal(approval.attempt_id, null);
    assert.equal(approval.attempt_epoch, null);
    assert.equal(approval.input_digest, null);
    assert.equal(approval.policy_digest, null);
    assert.equal(approval.approval_digest, null);

    for (const table of ['run_attempts', 'run_events', 'tool_operations', 'reconciliation_cases', 'usage_reservations']) {
      const count = Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count);
      assert.equal(count, 0, table);
    }

    const newRunId = runId(99);
    insertLegacyRun(db, newRunId, THREAD_ID, 'running');
    const newRun = db.prepare(`
      SELECT lifecycle_state, workspace_id, principal_id, current_attempt_epoch, legacy_baseline
      FROM runs WHERE id = ?
    `).get(newRunId) as SqlRow;
    assert.equal(newRun.lifecycle_state, 'queued');
    assert.equal(newRun.workspace_id, null);
    assert.equal(newRun.principal_id, null);
    assert.equal(newRun.current_attempt_epoch, 0);
    assert.equal(newRun.legacy_baseline, 0);

    const newApprovalId = 'approval:00000000-0000-4000-8000-000000000031';
    insertLegacyApproval(db, newApprovalId, THREAD_ID, newRunId);
    const newApproval = db.prepare(`
      SELECT operation_id, attempt_epoch FROM approval_requests WHERE id = ?
    `).get(newApprovalId) as SqlRow;
    assert.equal(newApproval.operation_id, null);
    assert.equal(newApproval.attempt_epoch, null);
  });
});

test('reopening a file-backed database is an idempotent no-op', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-execution-migration-'));
  const databasePath = join(directory, 'local-core.db');
  const persistedRunId = runId(10);
  try {
    const initial = new DatabaseSync(databasePath);
    ensureLocalCoreAcpSchema(initial);
    insertLegacyThread(initial);
    insertLegacyRun(initial, persistedRunId, THREAD_ID, 'completed');
    initial.close();

    const first = new DatabaseSync(databasePath);
    try {
      const applied = runLocalCoreMigrations(first, { now: () => new Date(NOW) });
      assert.deepEqual(applied, {
        previousVersion: 0,
        currentVersion: 10,
        appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      });
    } finally {
      first.close();
    }

    const reopened = new DatabaseSync(databasePath);
    try {
      const ledgerBefore = (reopened.prepare(`
        SELECT version, name, checksum, applied_at, duration_ms
        FROM schema_migrations ORDER BY version ASC
      `).all() as SqlRow[]).map((row) => ({ ...row }));
      const columnsBefore = columnNames(reopened, 'runs');
      const noOp = runLocalCoreMigrations(reopened, { now: () => new Date('2030-01-01T00:00:00.000Z') });

      assert.deepEqual(noOp, { previousVersion: 10, currentVersion: 10, appliedVersions: [] });
      assert.deepEqual(
        (reopened.prepare(`
          SELECT version, name, checksum, applied_at, duration_ms
          FROM schema_migrations ORDER BY version ASC
        `).all() as SqlRow[]).map((row) => ({ ...row })),
        ledgerBefore,
      );
      assert.deepEqual(columnNames(reopened, 'runs'), columnsBefore);
      assert.equal(pragmaNumber(reopened, 'user_version'), 10);
      const run = reopened.prepare(`
        SELECT lifecycle_state, workspace_id, legacy_baseline FROM runs WHERE id = ?
      `).get(persistedRunId) as SqlRow;
      assert.equal(run.lifecycle_state, 'completed');
      assert.equal(run.workspace_id, WORKSPACE_ID);
      assert.equal(run.legacy_baseline, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('migrated legacy submissions retry with the legacy digest and isolate principals', async () => {
  const db = new DatabaseSync(':memory:');
  const legacyRequestId = 'request:00000000-0000-4000-8000-000000000401';
  const payload = { input: 'Recover the legacy submission', model: 'gpt-5' };
  const identity = { ...payload, permissionMode: 'safe' };
  try {
    ensureLocalCoreAcpSchema(db);
    insertLegacyThread(db);
    const legacyStore = new LocalSubmissionStore(db);
    const admitted = legacyStore.admit({
      threadId: THREAD_ID,
      requestId: legacyRequestId,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      payload,
      identity,
    }, (submission) => {
      insertLegacyRun(db, submission.runId, THREAD_ID, 'queued');
      return {};
    });

    runLocalCoreMigrations(db, { now: () => new Date(NOW) });
    const coordinator = new DefaultRunCoordinator(new SqliteRunStore(db));
    const migratedSubmission = db.prepare(`
      SELECT principal_id, scope, digest_version FROM thread_submissions WHERE id = ?
    `).get(admitted.submission.id) as SqlRow;
    assert.deepEqual({ ...migratedSubmission }, {
      principal_id: 'principal:legacy',
      scope: '',
      digest_version: 1,
    });
    assert.deepEqual(indexColumns(db, 'idx_thread_submissions_request_key'), [
      'thread_id',
      'operation_kind',
      'principal_id',
      'scope',
      'request_id',
    ]);
    const legacyPrincipal = asPrincipalId('principal:legacy');
    const retried = await coordinator.admitRun({
      runId: asRunId(runId(81)),
      submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000381'),
      threadId: THREAD_ID,
      requestId: legacyRequestId,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: legacyPrincipal,
      kind: 'legacy',
      payload,
      identity,
    });
    assert.equal(retried.deduplicated, true);
    assert.equal(retried.run.id, admitted.submission.runId);
    assert.equal(retried.submissionId, admitted.submission.id);
    assert.equal(retried.event, undefined);

    await assert.rejects(
      coordinator.admitRun({
        threadId: THREAD_ID,
        requestId: legacyRequestId,
        operationKind: 'message',
        runtimeType: 'pi-durable',
        principalId: legacyPrincipal,
        kind: 'legacy',
        payload: { ...payload, input: 'Conflicting legacy retry' },
        identity,
      }),
      (error: unknown) => {
        assert.ok(error instanceof IdempotencyConflictError);
        assert.equal(error.statusCode, 409);
        return true;
      },
    );

    const otherPrincipal = await coordinator.admitRun({
      runId: asRunId(runId(82)),
      submissionId: asSubmissionId('submission:00000000-0000-4000-8000-000000000382'),
      threadId: THREAD_ID,
      requestId: legacyRequestId,
      operationKind: 'message',
      runtimeType: 'pi-durable',
      principalId: asPrincipalId('principal:00000000-0000-4000-8000-000000000002'),
      kind: 'legacy',
      payload,
      identity,
    });
    assert.equal(otherPrincipal.deduplicated, false);
    assert.equal(otherPrincipal.run.id, runId(82));
    assert.equal(otherPrincipal.run.principalId, 'principal:00000000-0000-4000-8000-000000000002');
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number | bigint }).count),
      2,
    );
    assert.equal(
      Number((db.prepare('SELECT COUNT(*) AS count FROM thread_submissions').get() as { count: number | bigint }).count),
      2,
    );
  } finally {
    db.close();
  }
});

test('pre-existing same-name execution columns are preserved during migration', () => {
  withMemoryDb((db) => {
    ensureLocalCoreAcpSchema(db);
    insertLegacyThread(db);
    const existingRunId = runId(11);
    insertLegacyRun(db, existingRunId, THREAD_ID, 'completed');
    insertLegacyApproval(db, APPROVAL_ID, THREAD_ID, existingRunId);
    db.exec("ALTER TABLE runs ADD COLUMN workspace_id TEXT");
    db.exec("ALTER TABLE runs ADD COLUMN principal_id TEXT");
    db.exec("ALTER TABLE approval_requests ADD COLUMN operation_id TEXT");
    db.prepare('UPDATE runs SET workspace_id = ?, principal_id = ? WHERE id = ?').run(
      'custom-workspace',
      'principal:custom',
      existingRunId,
    );
    const operationId = 'operation:00000000-0000-4000-8000-000000000050';
    db.prepare('UPDATE approval_requests SET operation_id = ? WHERE id = ?').run(operationId, APPROVAL_ID);

    const result = runLocalCoreMigrations(db, { now: () => new Date(NOW) });
    assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const run = db.prepare(`
      SELECT workspace_id, principal_id, lifecycle_state, legacy_baseline FROM runs WHERE id = ?
    `).get(existingRunId) as SqlRow;
    assert.equal(run.workspace_id, 'custom-workspace');
    assert.equal(run.principal_id, 'principal:custom');
    assert.equal(run.lifecycle_state, 'completed');
    assert.equal(run.legacy_baseline, 1);
    const approval = db.prepare('SELECT operation_id FROM approval_requests WHERE id = ?').get(APPROVAL_ID) as SqlRow;
    assert.equal(approval.operation_id, operationId);
  });
});

test('reapplying executionAuthorityMigration directly does not reclassify new runs', () => {
  withMemoryDb((db) => {
    ensureLocalCoreAcpSchema(db);
    insertLegacyThread(db);
    const legacyRunId = runId(12);
    insertLegacyRun(db, legacyRunId, THREAD_ID, 'completed');
    runLocalCoreMigrations(db, { now: () => new Date(NOW) });

    const newRunId = runId(13);
    insertLegacyRun(db, newRunId, THREAD_ID, 'running');
    executionAuthorityMigration.apply(db);

    const legacyRun = db.prepare('SELECT lifecycle_state, legacy_baseline FROM runs WHERE id = ?').get(legacyRunId) as SqlRow;
    assert.equal(legacyRun.lifecycle_state, 'completed');
    assert.equal(legacyRun.legacy_baseline, 1);
    const newRun = db.prepare('SELECT lifecycle_state, legacy_baseline FROM runs WHERE id = ?').get(newRunId) as SqlRow;
    assert.equal(newRun.lifecycle_state, 'queued');
    assert.equal(newRun.legacy_baseline, 0);
  });
});

test('attempt and event constraints enforce ownership and contiguous sequences', () => {
  const db = migratedDb();
  try {
    const targetRunId = runId(20);
    const otherRunId = runId(21);
    insertLegacyRun(db, targetRunId, THREAD_ID, 'running');
    insertLegacyRun(db, otherRunId, THREAD_ID, 'running');

    const firstAttemptId = 'attempt:00000000-0000-4000-8000-000000000060';
    insertAttempt(db, { id: firstAttemptId, runId: targetRunId, epoch: 1, state: 'running' });
    assert.throws(
      () => insertAttempt(db, {
        id: 'attempt:00000000-0000-4000-8000-000000000061',
        runId: targetRunId,
        epoch: 2,
        state: 'claiming',
      }),
      /UNIQUE constraint failed/,
    );

    db.prepare("UPDATE run_attempts SET state = 'released' WHERE id = ?").run(firstAttemptId);
    const secondAttemptId = 'attempt:00000000-0000-4000-8000-000000000062';
    insertAttempt(db, { id: secondAttemptId, runId: targetRunId, epoch: 2, state: 'active' });
    assert.throws(
      () => insertAttempt(db, {
        id: 'attempt:00000000-0000-4000-8000-000000000063',
        runId: targetRunId,
        epoch: 2,
        state: 'released',
      }),
      /UNIQUE constraint failed/,
    );
    assert.throws(
      () => insertAttempt(db, {
        id: 'attempt:00000000-0000-4000-8000-000000000064',
        runId: targetRunId,
        epoch: 3,
        state: 'invalid_state',
      }),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => insertAttempt(db, {
        id: 'attempt:00000000-0000-4000-8000-000000000065',
        runId: 'run:agentdock::00000000-0000-4000-8000-999999999999:1734685200000',
        epoch: 1,
        state: 'claiming',
      }),
      /FOREIGN KEY constraint failed/,
    );

    insertEvent(db, 'event:00000000-0000-4000-8000-000000000070', targetRunId, 1);
    insertEvent(db, 'event:00000000-0000-4000-8000-000000000071', targetRunId, 2);
    assert.throws(
      () => insertEvent(db, 'event:00000000-0000-4000-8000-000000000072', targetRunId, 1),
      /UNIQUE constraint failed: run_events\.run_id, run_events\.seq/,
    );
    insertEvent(db, 'event:00000000-0000-4000-8000-000000000073', otherRunId, 1);
    assert.throws(
      () => insertEvent(db, 'event:00000000-0000-4000-8000-000000000074', targetRunId, 0),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => insertEvent(db, 'event:00000000-0000-4000-8000-000000000075', targetRunId, 3, 'x'.repeat(65_537)),
      /CHECK constraint failed/,
    );
    insertEvent(db, 'event:00000000-0000-4000-8000-000000000076', targetRunId, 3, 'x'.repeat(65_536));
  } finally {
    db.close();
  }
});

test('operation, reconciliation and usage constraints preserve execution evidence invariants', () => {
  const db = migratedDb();
  try {
    const targetRunId = runId(30);
    insertLegacyRun(db, targetRunId, THREAD_ID, 'running');
    const attemptId = 'attempt:00000000-0000-4000-8000-000000000080';
    insertAttempt(db, { id: attemptId, runId: targetRunId, epoch: 1, state: 'running' });

    const operationId = 'operation:00000000-0000-4000-8000-000000000090';
    const executionId = 'execution:00000000-0000-4000-8000-000000000091';
    insertManagedOperation(db, {
      id: operationId,
      runId: targetRunId,
      attemptId,
      operationKey: 'tool-call-1',
      executionId,
    });
    assert.throws(
      () => insertManagedOperation(db, {
        id: 'operation:00000000-0000-4000-8000-000000000092',
        runId: targetRunId,
        attemptId,
        operationKey: 'tool-call-1',
        executionId: 'execution:00000000-0000-4000-8000-000000000093',
      }),
      /UNIQUE constraint failed: tool_operations\.run_id, tool_operations\.operation_key/,
    );
    assert.throws(
      () => insertManagedOperation(db, {
        id: 'operation:00000000-0000-4000-8000-000000000094',
        runId: targetRunId,
        attemptId,
        operationKey: 'tool-call-2',
        executionId,
      }),
      /UNIQUE constraint failed: tool_operations\.execution_id/,
    );
    assert.throws(
      () => insertManagedOperation(db, {
        id: 'operation:00000000-0000-4000-8000-000000000095',
        runId: targetRunId,
        attemptId,
        operationKey: 'tool-call-3',
        executionId: 'execution:00000000-0000-4000-8000-000000000096',
        capabilityId: null,
      }),
      /CHECK constraint failed/,
    );

    const observedOperationId = 'operation:00000000-0000-4000-8000-000000000097';
    db.prepare(`
      INSERT INTO tool_operations (
        id, run_id, attempt_epoch, operation_key, canonical_input_digest, state, observation_mode, created_at, updated_at
      ) VALUES (?, ?, 0, 'observed-tool-call', 'input:sha256:observed', 'completed', 'observed', ?, ?)
    `).run(observedOperationId, targetRunId, NOW, NOW);
    assert.throws(
      () => db.prepare(`
        INSERT INTO tool_operations (
          id, run_id, attempt_epoch, operation_key, canonical_input_digest, state, observation_mode, created_at, updated_at
        ) VALUES (?, ?, 0, 'invalid-mode', 'input:sha256:bad', 'proposed', 'shadow', ?, ?)
      `).run('operation:00000000-0000-4000-8000-000000000098', targetRunId, NOW, NOW),
      /CHECK constraint failed/,
    );

    const caseId = 'reconciliation:00000000-0000-4000-8000-000000000100';
    db.prepare(`
      INSERT INTO reconciliation_cases (id, run_id, operation_id, state, version, evidence_json, created_at, updated_at)
      VALUES (?, ?, ?, 'open', 1, '{}', ?, ?)
    `).run(caseId, targetRunId, operationId, NOW, NOW);
    assert.throws(
      () => db.prepare(`
        INSERT INTO reconciliation_cases (id, run_id, operation_id, state, version, evidence_json, created_at, updated_at)
        VALUES (?, ?, ?, 'in_progress', 1, '{}', ?, ?)
      `).run('reconciliation:00000000-0000-4000-8000-000000000101', targetRunId, operationId, NOW, NOW),
      /UNIQUE constraint failed/,
    );
    db.prepare(`
      UPDATE reconciliation_cases SET state = 'resolved', version = 2, resolved_at = ?, updated_at = ? WHERE id = ?
    `).run(NOW, NOW, caseId);
    db.prepare(`
      INSERT INTO reconciliation_cases (id, run_id, operation_id, state, version, evidence_json, created_at, updated_at)
      VALUES (?, ?, ?, 'open', 1, '{}', ?, ?)
    `).run('reconciliation:00000000-0000-4000-8000-000000000102', targetRunId, operationId, NOW, NOW);
    assert.throws(
      () => db.prepare(`
        INSERT INTO reconciliation_cases (id, run_id, operation_id, state, version, evidence_json, created_at, updated_at)
        VALUES (?, ?, ?, 'open', 0, '{}', ?, ?)
      `).run('reconciliation:00000000-0000-4000-8000-000000000103', targetRunId, null, NOW, NOW),
      /CHECK constraint failed/,
    );

    db.prepare(`
      INSERT INTO usage_reservations (
        id, run_id, operation_id, request_key, state, unit, reserved_units, reserved_amount,
        unknown_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'unknown', 'token', 1000, 0.05, 'provider timeout', ?, ?)
    `).run('usage:00000000-0000-4000-8000-000000000110', targetRunId, operationId, 'request:00000000-0000-4000-8000-000000000120', NOW, NOW);
    assert.throws(
      () => db.prepare(`
        INSERT INTO usage_reservations (
          id, run_id, operation_id, request_key, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        'usage:00000000-0000-4000-8000-000000000111',
        targetRunId,
        operationId,
        'request:00000000-0000-4000-8000-000000000120',
        NOW,
        NOW,
      ),
      /UNIQUE constraint failed: usage_reservations\.request_key/,
    );
    assert.throws(
      () => db.prepare(`
        INSERT INTO usage_reservations (
          id, run_id, operation_id, request_key, state, units, amount, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'unknown', 0, 0, ?, ?)
      `).run(
        'usage:00000000-0000-4000-8000-000000000112',
        targetRunId,
        operationId,
        'request:00000000-0000-4000-8000-000000000121',
        NOW,
        NOW,
      ),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => db.prepare(`
        INSERT INTO usage_reservations (
          id, run_id, operation_id, request_key, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'invalid', ?, ?)
      `).run(
        'usage:00000000-0000-4000-8000-000000000113',
        targetRunId,
        operationId,
        'request:00000000-0000-4000-8000-000000000122',
        NOW,
        NOW,
      ),
      /CHECK constraint failed/,
    );
  } finally {
    db.close();
  }
});
