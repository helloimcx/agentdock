import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type {
  RunId,
  WorkspaceEvidencePolicy,
} from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import {
  localCoreMigrations,
  runLocalCoreMigrations,
} from '../../apps/daemon/src/acp/store/migrations/index.js';
import { runSqliteMigrations } from '../../apps/daemon/src/acp/store/migrations/runner.js';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import {
  artifactIdentifierForDigest,
  FileSystemArtifactStore,
} from '../../apps/daemon/src/evidence/artifact-store.js';
import {
  ArtifactLimitError,
  WorkspaceEvidenceConflictError,
  WorkspaceEvidenceIntegrityError,
  WorkspaceEvidenceLimitError,
  WorkspaceEvidenceValidationError,
  WorkspaceManifestLimitError,
  WorkspaceVerificationRequiredError,
} from '../../apps/daemon/src/evidence/workspace-evidence-errors.js';
import { WorkspaceEvidenceService } from '../../apps/daemon/src/evidence/workspace-evidence-service.js';
import { SqliteWorkspaceEvidenceStore } from '../../apps/daemon/src/evidence/workspace-evidence-store.js';
import {
  buildWorkspaceManifest,
  resolveWorkspaceEvidencePolicy,
  verifyWorkspaceManifest,
} from '../../apps/daemon/src/evidence/workspace-manifest.js';

const FIXED_NOW = new Date('2026-12-20T08:00:00.000Z');
const WORKSPACE_ID = 'workspace:agentdock::11111111-1111-4111-8111-111111111111';
const RUN_ID = `run:agentdock::22222222-2222-4222-8222-222222222222:${FIXED_NOW.getTime()}` as RunId;
const SECOND_RUN_ID = `run:agentdock::33333333-3333-4333-8333-333333333333:${FIXED_NOW.getTime()}` as RunId;
const THREAD_ID = 'thread:agentdock::44444444-4444-4444-8444-444444444444';
const SPEC_DIGEST = 'a'.repeat(64);

type RuntimeFixture = {
  readonly userDataPath: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly policy: WorkspaceEvidencePolicy;
  readonly artifactStore: FileSystemArtifactStore;
  readonly store: SqliteWorkspaceEvidenceStore;
  readonly service: WorkspaceEvidenceService;
};

function tempDirectory(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function openRuntime(
  userDataPath: string,
  policyOverrides: Partial<WorkspaceEvidencePolicy> = {},
): RuntimeFixture {
  const dbPath = join(userDataPath, 'runtime', 'local-core.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => FIXED_NOW });
  const policy = resolveWorkspaceEvidencePolicy(policyOverrides);
  const artifactStore = new FileSystemArtifactStore({
    rootDir: join(userDataPath, 'artifacts'),
    maxArtifactBytes: policy.maxArtifactBytes,
    maxPreviewBytes: policy.maxPreviewBytes,
  });
  const store = new SqliteWorkspaceEvidenceStore(db, { now: () => FIXED_NOW });
  const service = new WorkspaceEvidenceService({
    store,
    artifactStore,
    policy,
    now: () => FIXED_NOW,
  });
  return { userDataPath, dbPath, db, policy, artifactStore, store, service };
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function rowCount(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
    count: number | bigint;
  };
  return Number(row.count);
}

function indexColumns(db: DatabaseSync, index: string): string[] {
  return (db.prepare(`PRAGMA index_info(${index})`).all() as Array<{ name: string }>)
    .map((row) => row.name);
}

function walkFiles(root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...walkFiles(path));
    else result.push(path);
  }
  return result;
}

function assertNoTemporaryArtifacts(root: string): void {
  assert.deepEqual(
    walkFiles(root).filter((path) => path.includes('.tmp-')),
    [],
  );
}

test('migration 008 creates the evidence schema and upgrades a v7 database additively', () => {
  const fresh = new DatabaseSync(':memory:');
  try {
    ensureLocalCoreAcpSchema(fresh);
    const result = runLocalCoreMigrations(fresh, { now: () => FIXED_NOW });
    assert.deepEqual(result, {
      previousVersion: 0,
      currentVersion: 10,
      appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    });
    for (const table of [
      'workspace_versions',
      'workspace_version_entries',
      'artifacts',
      'artifact_registrations',
      'workspace_verifications',
    ]) {
      assert.equal(tableExists(fresh, table), true, table);
      assert.equal(rowCount(fresh, table), 0, `no backfill in ${table}`);
    }
    assert.deepEqual(indexColumns(fresh, 'idx_workspace_versions_workspace_created'), [
      'workspace_id',
      'created_at',
    ]);
    assert.deepEqual(indexColumns(fresh, 'idx_artifact_registrations_run_created'), [
      'run_id',
      'created_at',
    ]);
    assert.deepEqual(indexColumns(fresh, 'idx_artifact_registrations_workspace_created'), [
      'workspace_id',
      'created_at',
    ]);
    assert.deepEqual(indexColumns(fresh, 'idx_workspace_verifications_workspace_created'), [
      'workspace_id',
      'created_at',
    ]);
    assert.deepEqual(indexColumns(fresh, 'idx_workspace_verifications_run_created'), [
      'run_id',
      'created_at',
    ]);
    const artifactsIndexes = fresh.prepare('PRAGMA index_list(artifacts)').all() as Array<{
      name: string;
      unique: number;
    }>;
    assert.ok(artifactsIndexes.some((index) => (
      Number(index.unique) === 1
      && indexColumns(fresh, index.name).join(',') === 'sha256'
    )));
  } finally {
    fresh.close();
  }

  const upgraded = new DatabaseSync(':memory:');
  try {
    ensureLocalCoreAcpSchema(upgraded);
    const legacyThreadId = 'thread:legacy-workspace::55555555-5555-4555-8555-555555555555';
    upgraded.prepare(`
      INSERT INTO threads (
        id, workspace_id, session_id, bridge_session_key, title, agent_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      legacyThreadId,
      WORKSPACE_ID,
      '55555555-5555-4555-8555-555555555555',
      `pi:${WORKSPACE_ID}:55555555-5555-4555-8555-555555555555`,
      'Legacy thread',
      'pi',
      FIXED_NOW.toISOString(),
      FIXED_NOW.toISOString(),
    );
    const toV7 = runSqliteMigrations(upgraded, localCoreMigrations.slice(0, 7), {
      now: () => FIXED_NOW,
    });
    assert.equal(toV7.currentVersion, 7);
    assert.equal(tableExists(upgraded, 'workspace_versions'), false);

    const toV8 = runLocalCoreMigrations(upgraded, { now: () => FIXED_NOW });
    assert.deepEqual(toV8, {
      previousVersion: 7,
      currentVersion: 10,
      appliedVersions: [8, 9, 10],
    });
    assert.equal(tableExists(upgraded, 'workspace_verifications'), true);
    const preservedThread = upgraded.prepare(
      'SELECT title FROM threads WHERE id = ?',
    ).get(legacyThreadId) as { title: string } | undefined;
    assert.equal(preservedThread?.title, 'Legacy thread');
    assert.equal(rowCount(upgraded, 'workspace_versions'), 0);

    const repeated = runLocalCoreMigrations(upgraded, {
      now: () => new Date('2030-01-01T00:00:00.000Z'),
    });
    assert.deepEqual(repeated, {
      previousVersion: 10,
      currentVersion: 10,
      appliedVersions: [],
    });
  } finally {
    upgraded.close();
  }
});

test('workspace manifests are deterministic, mode-sensitive, and content-addressed', async () => {
  const leftRoot = tempDirectory('workspace-evidence-manifest-left-');
  const rightRoot = tempDirectory('workspace-evidence-manifest-right-');
  try {
    for (const root of [leftRoot, rightRoot]) {
      mkdirSync(join(root, 'nested'), { recursive: true });
    }
    writeFileSync(join(leftRoot, 'z.txt'), 'same-content');
    writeFileSync(join(leftRoot, 'nested', 'a.txt'), 'alpha');
    writeFileSync(join(leftRoot, 'nested', 'run.sh'), '#!/bin/sh\n');

    writeFileSync(join(rightRoot, 'nested', 'run.sh'), '#!/bin/sh\n');
    writeFileSync(join(rightRoot, 'nested', 'a.txt'), 'alpha');
    writeFileSync(join(rightRoot, 'z.txt'), 'same-content');
    if (process.platform !== 'win32') {
      for (const root of [leftRoot, rightRoot]) {
        chmodSync(join(root, 'z.txt'), 0o644);
        chmodSync(join(root, 'nested', 'a.txt'), 0o644);
        chmodSync(join(root, 'nested', 'run.sh'), 0o755);
      }
    }

    const policy = resolveWorkspaceEvidencePolicy({});
    const left = await buildWorkspaceManifest({
      rootPath: leftRoot,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'unit-test',
      runId: RUN_ID,
      threadId: THREAD_ID,
      now: () => FIXED_NOW,
    });
    const right = await buildWorkspaceManifest({
      rootPath: rightRoot,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'another-boundary',
      now: () => new Date('2026-12-21T00:00:00.000Z'),
    });

    assert.equal(left.digest, right.digest);
    assert.deepEqual(left.entries, right.entries);
    assert.deepEqual(left.entries.map((entry) => entry.path), [
      'nested/a.txt',
      'nested/run.sh',
      'z.txt',
    ]);
    assert.equal(left.totalBytes, left.entries.reduce((total, entry) => total + entry.sizeBytes, 0));
    assert.equal(left.entries[0]?.sha256, sha256('alpha'));
    assert.match(left.digest, /^[a-f0-9]{64}$/);

    const verified = await verifyWorkspaceManifest({
      rootPath: rightRoot,
      workspaceId: WORKSPACE_ID,
      policy,
      expectedDigest: left.digest,
      now: () => FIXED_NOW,
    });
    assert.equal(verified.matches, true);

    writeFileSync(join(leftRoot, 'nested', 'a.txt'), 'beta!');
    const modified = await buildWorkspaceManifest({
      rootPath: leftRoot,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'unit-test',
      now: () => FIXED_NOW,
    });
    assert.notEqual(modified.digest, left.digest);

    writeFileSync(join(leftRoot, 'nested', 'a.txt'), 'alpha');
    if (process.platform !== 'win32') {
      chmodSync(join(leftRoot, 'nested', 'run.sh'), 0o700);
      const modeChanged = await buildWorkspaceManifest({
        rootPath: leftRoot,
        workspaceId: WORKSPACE_ID,
        policy,
        source: 'unit-test',
        now: () => FIXED_NOW,
      });
      assert.notEqual(modeChanged.digest, left.digest);
      assert.equal(
        modeChanged.entries.find((entry) => entry.path === 'nested/run.sh')?.mode,
        0o700,
      );
    }

    writeFileSync(join(leftRoot, 'extra.txt'), 'new-file');
    const added = await buildWorkspaceManifest({
      rootPath: leftRoot,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'unit-test',
      now: () => FIXED_NOW,
    });
    assert.notEqual(added.digest, left.digest);
  } finally {
    removeDirectory(leftRoot);
    removeDirectory(rightRoot);
  }
});

test('workspace manifests capture symlink topology without following targets and enforce limits', async (t) => {
  const root = tempDirectory('workspace-evidence-root-');
  const outside = tempDirectory('workspace-evidence-outside-');
  let socketServer: ReturnType<typeof createServer> | undefined;
  try {
    writeFileSync(join(root, 'regular.txt'), 'safe');
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret');
    mkdirSync(join(outside, 'nested'));
    writeFileSync(join(outside, 'nested', 'escaped.txt'), 'escaped-content');
    try {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'linked-file.txt'));
      symlinkSync(join(outside, 'nested'), join(root, 'linked-dir'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EPRIV')) {
        t.skip('symbolic link creation is unavailable on this Windows host');
        return;
      }
      throw error;
    }
    if (process.platform !== 'win32') {
      const socketPath = join(root, 'socket-entry');
      socketServer = createServer();
      await new Promise<void>((resolve, reject) => {
        socketServer?.once('error', reject);
        socketServer?.listen(socketPath, resolve);
      });
    }

    const policy = resolveWorkspaceEvidencePolicy({});
    const manifest = await buildWorkspaceManifest({
      rootPath: root,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'symlink-test',
      now: () => FIXED_NOW,
    });
    assert.deepEqual(
      manifest.entries.map((entry) => entry.path),
      ['linked-dir', 'linked-file.txt', 'regular.txt'],
    );
    const entriesByPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    assert.equal(entriesByPath.get('regular.txt')?.sha256, sha256('safe'));
    for (const [path, target] of [
      ['linked-file.txt', join(outside, 'secret.txt')],
      ['linked-dir', join(outside, 'nested')],
    ] as const) {
      const entry = entriesByPath.get(path);
      assert.ok(entry, `${path} must be recorded as a manifest entry`);
      assert.equal(entry.kind, 'symlink');
      assert.equal(entry.sizeBytes, Buffer.byteLength(target));
      assert.equal((entry.mode ?? 0) & 0o170000, 0o120000);
      assert.notEqual(entry.sha256, sha256('outside-secret'));
      assert.notEqual(entry.sha256, sha256('escaped-content'));
    }

    writeFileSync(join(outside, 'secret.txt'), 'changed-outside-secret');
    writeFileSync(join(outside, 'nested', 'escaped.txt'), 'changed-escaped-content');
    const repeated = await buildWorkspaceManifest({
      rootPath: root,
      workspaceId: WORKSPACE_ID,
      policy,
      source: 'symlink-test',
      now: () => FIXED_NOW,
    });
    assert.equal(repeated.digest, manifest.digest);

    rmSync(join(root, 'linked-file.txt'));
    symlinkSync(join(outside, 'nested', 'escaped.txt'), join(root, 'linked-file.txt'));
    const retargeted = await buildWorkspaceManifest({
      rootPath: root,
      workspaceId: WORKSPACE_ID,
      policy: resolveWorkspaceEvidencePolicy({}),
      source: 'symlink-test',
      now: () => FIXED_NOW,
    });
    assert.notEqual(retargeted.digest, manifest.digest);
    assert.notEqual(
      retargeted.entries.find((entry) => entry.path === 'linked-file.txt')?.sha256,
      entriesByPath.get('linked-file.txt')?.sha256,
    );

    writeFileSync(join(root, 'second.txt'), 'two');
    await assert.rejects(
      () => buildWorkspaceManifest({
        rootPath: root,
        workspaceId: WORKSPACE_ID,
        policy: resolveWorkspaceEvidencePolicy({ maxManifestEntries: 1 }),
        source: 'entry-limit',
      }),
      (error: unknown) => {
        assert.ok(error instanceof WorkspaceManifestLimitError);
        assert.equal(error.limitType, 'entries');
        return true;
      },
    );
    await assert.rejects(
      () => buildWorkspaceManifest({
        rootPath: root,
        workspaceId: WORKSPACE_ID,
        policy: resolveWorkspaceEvidencePolicy({ maxWorkspaceBytes: 5 }),
        source: 'byte-limit',
      }),
      (error: unknown) => {
        assert.ok(error instanceof WorkspaceManifestLimitError);
        assert.equal(error.limitType, 'bytes');
        return true;
      },
    );
  } finally {
    if (socketServer) {
      await new Promise<void>((resolve) => socketServer?.close(() => resolve()));
    }
    removeDirectory(root);
    removeDirectory(outside);
  }
});

test('symlink topology changes invalidate stale workspace evidence', async (t) => {
  const userDataPath = tempDirectory('workspace-evidence-symlink-stale-');
  const workspaceRoot = tempDirectory('workspace-evidence-symlink-stale-workspace-');
  const outside = tempDirectory('workspace-evidence-symlink-stale-outside-');
  const runtime = openRuntime(userDataPath);
  try {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha');
    writeFileSync(join(outside, 'one.txt'), 'alpha');
    writeFileSync(join(outside, 'two.txt'), 'alpha');
    const initial = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    assert.equal(
      (await runtime.service.checkDeliveryEvidence({
        workspaceId: WORKSPACE_ID,
        rootPath: workspaceRoot,
        verificationId: initial.id,
      })).deliveryAllowed,
      true,
    );

    const filePath = join(workspaceRoot, 'a.txt');
    try {
      rmSync(filePath);
      symlinkSync(join(outside, 'one.txt'), filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EPRIV')) {
        t.skip('symbolic link creation is unavailable on this Windows host');
        return;
      }
      throw error;
    }
    const replaced = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: initial.id,
    });
    assert.equal(replaced.state, 'stale');
    assert.equal(replaced.deliveryAllowed, false);
    assert.equal(replaced.renewedVerificationRequired, true);

    const symlinkVersion = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const storedEntries = runtime.store.listWorkspaceVersionEntries(
      symlinkVersion.workspaceVersionId,
    );
    assert.equal(storedEntries.length, 1);
    assert.equal(storedEntries[0]?.path, 'a.txt');
    assert.equal(storedEntries[0]?.kind, 'symlink');
    assert.equal((storedEntries[0]?.mode ?? 0) & 0o170000, 0o120000);
    assert.equal(
      (await runtime.service.checkDeliveryEvidence({
        workspaceId: WORKSPACE_ID,
        rootPath: workspaceRoot,
        verificationId: symlinkVersion.id,
      })).deliveryAllowed,
      true,
    );

    const extraLink = join(workspaceRoot, 'extra-link');
    symlinkSync(join(outside, 'two.txt'), extraLink);
    const afterAdd = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: symlinkVersion.id,
    });
    assert.equal(afterAdd.state, 'stale');
    assert.equal(afterAdd.deliveryAllowed, false);
    const addedVersion = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });

    rmSync(extraLink);
    const afterRemove = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: addedVersion.id,
    });
    assert.equal(afterRemove.state, 'stale');
    assert.equal(afterRemove.deliveryAllowed, false);
    const removedVersion = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });

    rmSync(filePath);
    symlinkSync(join(outside, 'two.txt'), filePath);
    const afterRetarget = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: removedVersion.id,
    });
    assert.equal(afterRetarget.state, 'stale');
    assert.equal(afterRetarget.deliveryAllowed, false);
    assert.equal(afterRetarget.renewedVerificationRequired, true);
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
    removeDirectory(outside);
  }
});

test('artifact store deduplicates, bounds previews, secures permissions, and cleans failed writes', async () => {
  const root = tempDirectory('workspace-evidence-artifacts-');
  try {
    const store = new FileSystemArtifactStore({
      rootDir: root,
      maxArtifactBytes: 24,
      maxPreviewBytes: 5,
    });
    const payload = Buffer.from('artifact-body-012345');
    const first = await store.captureBuffer(payload);
    assert.equal(first.sha256, sha256(payload));
    assert.equal(first.sizeBytes, payload.byteLength);
    assert.equal(first.deduplicated, false);
    assert.equal(first.artifactId, artifactIdentifierForDigest(first.sha256));
    assert.equal(
      first.path,
      join(root, 'sha256', first.sha256.slice(0, 2), first.sha256),
    );
    assert.equal(readFileSync(first.path, 'utf8'), payload.toString());
    if (process.platform !== 'win32') {
      assert.equal(statSync(root).mode & 0o777, 0o700);
      assert.equal(statSync(dirname(first.path)).mode & 0o777, 0o700);
      assert.equal(statSync(first.path).mode & 0o777, 0o600);
    }

    const duplicate = await store.captureBuffer(payload);
    assert.equal(duplicate.sha256, first.sha256);
    assert.equal(duplicate.path, first.path);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(walkFiles(root).filter((path) => !path.includes('.tmp-')).length, 1);
    assert.equal(await store.verify(first.sha256), true);

    const previewByDigest = await store.readPreview(first.sha256, 4);
    assert.ok(previewByDigest);
    assert.equal(previewByDigest.preview.toString(), 'arti');
    assert.equal(previewByDigest.sizeBytes, payload.byteLength);
    assert.equal(previewByDigest.truncated, true);
    const previewById = await store.readPreview(first.artifactId, 100);
    assert.ok(previewById);
    assert.equal(previewById.preview.toString(), 'artif');

    const sourceFile = join(root, 'explicit-source.txt');
    writeFileSync(sourceFile, 'file-capture');
    const fromFile = await store.captureFile(sourceFile);
    assert.equal(fromFile.sha256, sha256('file-capture'));
    const fromStream = await store.captureStream(Readable.from([
      Buffer.from('stream-'),
      'capture',
    ]));
    assert.equal(fromStream.sha256, sha256('stream-capture'));

    await assert.rejects(
      () => store.captureBuffer(Buffer.alloc(25, 1)),
      (error: unknown) => {
        assert.ok(error instanceof ArtifactLimitError);
        assert.equal(error.limit, 24);
        return true;
      },
    );
    await assert.rejects(
      () => store.captureStream(Readable.from([Buffer.alloc(20), Buffer.alloc(20)])),
      ArtifactLimitError,
    );
    const oversizedFile = join(root, 'oversized-source.txt');
    writeFileSync(oversizedFile, 'x'.repeat(25));
    await assert.rejects(
      () => store.captureFile(oversizedFile),
      ArtifactLimitError,
    );
    await assert.rejects(
      () => store.readPreview('../outside'),
      WorkspaceEvidenceValidationError,
    );
    await assert.rejects(
      () => store.readPreview('artifact:sha256:../../etc/passwd'),
      WorkspaceEvidenceValidationError,
    );
    assertNoTemporaryArtifacts(root);
  } finally {
    removeDirectory(root);
  }
});

test('artifact store detects corrupted blobs and rejects overwriting them', async () => {
  const root = tempDirectory('workspace-evidence-corrupt-');
  try {
    const store = new FileSystemArtifactStore({
      rootDir: root,
      maxArtifactBytes: 32,
      maxPreviewBytes: 8,
    });
    const payload = Buffer.from('verified-payload');
    const stored = await store.captureBuffer(payload);
    writeFileSync(stored.path, 'tampered-payload');

    assert.equal(await store.verify(stored.sha256), false);
    await assert.rejects(
      () => store.captureBuffer(payload),
      WorkspaceEvidenceIntegrityError,
    );
    assertNoTemporaryArtifacts(root);

    await assert.rejects(
      () => store.captureStream(new Readable({
        read() {
          this.push(Buffer.from('chunk'));
          this.destroy(new Error('stream failed'));
        },
      })),
      /stream failed/,
    );
    assertNoTemporaryArtifacts(root);
  } finally {
    removeDirectory(root);
  }
});

test('delivery, verification and preview fail closed when stored artifact blobs are missing or corrupt', async () => {
  const userDataPath = tempDirectory('workspace-evidence-integrity-');
  const workspaceRoot = tempDirectory('workspace-evidence-integrity-workspace-');
  const runtime = openRuntime(userDataPath, {
    maxArtifactBytes: 1024,
    maxPreviewBytes: 128,
  });
  try {
    writeFileSync(join(workspaceRoot, 'source.txt'), 'version-one');
    const version = await runtime.service.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      source: 'integrity-test',
      runId: RUN_ID,
    });
    const payload = 'artifact-body';
    const artifact = await runtime.service.registerArtifact({
      buffer: payload,
      source: 'integrity-test',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
    });
    const verification = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });
    const check = () => runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: verification.id,
      deliveryArtifactIds: [artifact.artifact.id],
    });
    assert.equal((await check()).deliveryAllowed, true);

    const blobPath = join(
      runtime.artifactStore.rootDir,
      'sha256',
      artifact.artifact.sha256.slice(0, 2),
      artifact.artifact.sha256,
    );
    writeFileSync(blobPath, 'tampered-body');
    await assert.rejects(check, WorkspaceEvidenceIntegrityError);
    await assert.rejects(
      () => runtime.service.readArtifactPreview(artifact.artifact.id),
      WorkspaceEvidenceIntegrityError,
    );
    await assert.rejects(
      () => runtime.service.getArtifactEvidence(artifact.artifact.id, 0),
      WorkspaceEvidenceIntegrityError,
    );
    await assert.rejects(
      () => runtime.service.getRunEvidenceSnapshot(RUN_ID),
      WorkspaceEvidenceIntegrityError,
    );
    await assert.rejects(
      () => runtime.service.registerVerification({
        workspaceId: WORKSPACE_ID,
        workspaceVersionId: version.id,
        kind: 'test',
        toolName: 'node:test',
        status: 'passed',
        artifactId: artifact.artifact.id,
      }),
      WorkspaceEvidenceIntegrityError,
    );
    assert.equal(await runtime.artifactStore.verify(artifact.artifact.sha256), false);

    writeFileSync(blobPath, payload);
    assert.equal((await check()).deliveryAllowed, true);
    rmSync(blobPath);
    await assert.rejects(check, WorkspaceEvidenceIntegrityError);
    await assert.rejects(
      () => runtime.service.readArtifactPreview(artifact.artifact.id),
      WorkspaceEvidenceIntegrityError,
    );
    await assert.rejects(
      () => runtime.service.getArtifactEvidence(artifact.artifact.id, 0),
      WorkspaceEvidenceIntegrityError,
    );
    assert.equal(await runtime.artifactStore.verify(artifact.artifact.sha256), false);
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});

test('artifact registration binds workspace versions, bounds runs, and captures only explicit files', async () => {
  const userDataPath = tempDirectory('workspace-evidence-registration-');
  const workspaceRoot = tempDirectory('workspace-evidence-registration-workspace-');
  const runtime = openRuntime(userDataPath, {
    maxArtifactsPerRun: 1,
    maxArtifactBytes: 1024,
    maxPreviewBytes: 6,
  });
  try {
    writeFileSync(join(workspaceRoot, 'unregistered.txt'), 'workspace-only');
    const version = await runtime.service.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      source: 'run-boundary',
      runId: RUN_ID,
      threadId: THREAD_ID,
    });
    assert.equal(rowCount(runtime.db, 'artifacts'), 0);
    assert.equal(rowCount(runtime.db, 'artifact_registrations'), 0);

    await assert.rejects(
      () => runtime.service.registerArtifact({
        buffer: 'bad-name',
        source: 'tool-output',
        workspaceId: WORKSPACE_ID,
        workspaceVersionId: version.id,
        originalName: '../escape.txt',
      }),
      WorkspaceEvidenceValidationError,
    );
    await assert.rejects(
      () => runtime.service.registerArtifact({
        buffer: 'wrong-workspace',
        source: 'tool-output',
        workspaceId: 'workspace:agentdock::99999999-9999-4999-8999-999999999999',
        workspaceVersionId: version.id,
      }),
      WorkspaceEvidenceConflictError,
    );
    assert.equal(rowCount(runtime.db, 'artifacts'), 0);

    const registered = await runtime.service.registerArtifact({
      buffer: 'report-body',
      source: 'tool-output',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
      threadId: THREAD_ID,
      originalName: 'report.txt',
      mediaType: 'text/plain',
    });
    assert.equal(registered.deduplicated, false);
    assert.equal(registered.artifact.originalName, 'report.txt');
    assert.equal(registered.registration.workspaceVersionId, version.id);
    assert.equal(registered.registration.runId, RUN_ID);
    assert.equal(registered.registration.originalName, 'report.txt');
    assert.equal(rowCount(runtime.db, 'artifacts'), 1);
    assert.equal(rowCount(runtime.db, 'artifact_registrations'), 1);

    const duplicate = await runtime.service.registerArtifact({
      buffer: 'report-body',
      source: 'repeat-output',
      workspaceVersionId: version.id,
      originalName: 'report-copy.txt',
      mediaType: 'text/plain',
    });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.artifact.id, registered.artifact.id);
    assert.equal(duplicate.registration.workspaceId, WORKSPACE_ID);

    const preview = await runtime.service.readArtifactPreview(registered.artifact.id, 100);
    assert.ok(preview);
    assert.equal(preview.preview.toString(), 'report');
    assert.equal(preview.sizeBytes, 'report-body'.length);
    assert.equal(preview.mediaType, 'text/plain');
    assert.equal(preview.originalName, 'report-copy.txt');

    const rejectedPayload = 'second-distinct-artifact';
    await assert.rejects(
      () => runtime.service.registerArtifact({
        buffer: rejectedPayload,
        source: 'second-tool-output',
        workspaceVersionId: version.id,
        runId: RUN_ID,
      }),
      (error: unknown) => {
        assert.ok(error instanceof WorkspaceEvidenceLimitError);
        assert.equal(error.limitName, 'maxArtifactsPerRun');
        assert.equal(error.limit, 1);
        return true;
      },
    );
    assert.equal(
      runtime.store.getArtifact(artifactIdentifierForDigest(sha256(rejectedPayload))),
      undefined,
    );
    assert.equal(rowCount(runtime.db, 'artifacts'), 1);
    assert.equal(rowCount(runtime.db, 'artifact_registrations'), 2);

    const explicitFile = join(workspaceRoot, 'explicit-output.bin');
    writeFileSync(explicitFile, 'file-artifact');
    const fromFile = await runtime.service.registerArtifact({
      filePath: explicitFile,
      source: 'file-capture',
      runId: SECOND_RUN_ID,
    });
    assert.equal(fromFile.artifact.sha256, sha256('file-artifact'));
    assert.equal(fromFile.registration.originalName, 'explicit-output.bin');
    assert.equal(fromFile.registration.runId, SECOND_RUN_ID);

    const fromStream = await runtime.service.registerArtifact({
      stream: Readable.from(['stream-', 'artifact']),
      source: 'stream-capture',
    });
    assert.equal(fromStream.artifact.sha256, sha256('stream-artifact'));
    assert.equal(rowCount(runtime.db, 'artifacts'), 3);
    assert.equal(rowCount(runtime.db, 'artifact_registrations'), 4);
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});

test('verification evidence stays valid until the workspace changes and supports restart and renewal', async () => {
  const userDataPath = tempDirectory('workspace-evidence-lifecycle-');
  const workspaceRoot = tempDirectory('workspace-evidence-lifecycle-workspace-');
  let runtime = openRuntime(userDataPath);
  try {
    writeFileSync(join(workspaceRoot, 'source.txt'), 'version-one');
    const initial = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      runId: RUN_ID,
      threadId: THREAD_ID,
      kind: 'test',
      toolName: 'node:test',
      specDigest: SPEC_DIGEST,
      status: 'passed',
    });
    assert.equal(initial.status, 'passed');
    assert.equal(initial.kind, 'test');
    const initialVersion = runtime.store.getWorkspaceVersion(initial.workspaceVersionId);
    assert.ok(initialVersion);
    assert.equal(initial.manifestDigest, initialVersion.manifestDigest);
    const expectedManifest = await buildWorkspaceManifest({
      rootPath: workspaceRoot,
      workspaceId: WORKSPACE_ID,
      policy: runtime.policy,
      source: 'verification',
      now: () => FIXED_NOW,
    });
    assert.equal(initial.manifestDigest, expectedManifest.digest);
    assert.equal(
      runtime.store.listWorkspaceVersionEntries(initial.workspaceVersionId)[0]?.sha256,
      sha256(readFileSync(join(workspaceRoot, 'source.txt'))),
    );

    const valid = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: initial.id,
    });
    assert.equal(valid.state, 'valid');
    assert.equal(valid.deliveryAllowed, true);
    assert.equal(valid.renewedVerificationRequired, false);
    assert.equal(valid.reason, 'verified');
    await runtime.service.requireCurrentVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: initial.id,
    });

    runtime.db.close();
    runtime = openRuntime(userDataPath);
    const afterRestart = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      currentDigest: initial.manifestDigest,
      verificationId: initial.id,
    });
    assert.equal(afterRestart.state, 'valid');
    assert.equal(afterRestart.deliveryAllowed, true);
    assert.equal(runtime.service.getVerification(initial.id)?.manifestDigest, initial.manifestDigest);

    writeFileSync(join(workspaceRoot, 'source.txt'), 'version-two');
    const stale = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: initial.id,
    });
    assert.equal(stale.state, 'stale');
    assert.equal(stale.deliveryAllowed, false);
    assert.equal(stale.renewedVerificationRequired, true);
    await assert.rejects(
      () => runtime.service.requireCurrentVerification({
        workspaceId: WORKSPACE_ID,
        rootPath: workspaceRoot,
        verificationId: initial.id,
      }),
      (error: unknown) => {
        assert.ok(error instanceof WorkspaceVerificationRequiredError);
        assert.equal(error.result.state, 'stale');
        return true;
      },
    );

    const renewed = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      runId: SECOND_RUN_ID,
      threadId: THREAD_ID,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    assert.notEqual(renewed.workspaceVersionId, initial.workspaceVersionId);
    assert.notEqual(renewed.manifestDigest, initial.manifestDigest);
    const renewedCheck = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: renewed.id,
    });
    assert.equal(renewedCheck.state, 'valid');
    assert.equal(renewedCheck.deliveryAllowed, true);

    for (const status of ['failed', 'inconclusive', 'unknown'] as const) {
      const nonPassing = await runtime.service.registerVerification({
        workspaceId: WORKSPACE_ID,
        workspaceVersionId: renewed.workspaceVersionId,
        kind: 'test',
        toolName: `node:${status}`,
        status,
      });
      const result = await runtime.service.checkDeliveryEvidence({
        workspaceId: WORKSPACE_ID,
        currentDigest: renewed.manifestDigest,
        verificationId: nonPassing.id,
      });
      assert.equal(result.state, 'valid');
      assert.equal(result.deliveryAllowed, false);
      assert.equal(result.renewedVerificationRequired, true);
      assert.equal(result.reason, 'verification_not_passed');
      await assert.rejects(
        () => runtime.service.requireCurrentVerification({
          workspaceId: WORKSPACE_ID,
          currentDigest: renewed.manifestDigest,
          verificationId: nonPassing.id,
        }),
        WorkspaceVerificationRequiredError,
      );
    }

    const missing = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      currentDigest: renewed.manifestDigest,
      verificationId: 'verification:missing',
    });
    assert.equal(missing.state, 'missing');
    assert.equal(missing.deliveryAllowed, false);
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});

test('stale evidence requires explicitly delivered pinned artifacts', async () => {
  const userDataPath = tempDirectory('workspace-evidence-pinned-');
  const workspaceRoot = tempDirectory('workspace-evidence-pinned-workspace-');
  const runtime = openRuntime(userDataPath);
  try {
    writeFileSync(join(workspaceRoot, 'source.txt'), 'first');
    const firstVersion = await runtime.service.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      source: 'pre-artifact-version',
    });
    const unpinned = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: firstVersion.id,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });

    writeFileSync(join(workspaceRoot, 'source.txt'), 'second');
    const pinnedVersion = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
    });
    const artifact = await runtime.service.registerArtifact({
      buffer: 'pinned-test-report',
      source: 'test-report',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: pinnedVersion.workspaceVersionId,
      originalName: 'report.txt',
    });
    const unboundArtifact = await runtime.service.registerArtifact({
      buffer: 'unbound-test-report',
      source: 'test-report',
      workspaceId: WORKSPACE_ID,
    });
    await assert.rejects(
      () => runtime.service.registerVerification({
        workspaceId: WORKSPACE_ID,
        workspaceVersionId: pinnedVersion.workspaceVersionId,
        kind: 'test',
        toolName: 'node:test',
        status: 'passed',
        artifactId: unboundArtifact.artifact.id,
      }),
      WorkspaceEvidenceConflictError,
    );
    const pinned = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: pinnedVersion.workspaceVersionId,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });

    writeFileSync(join(workspaceRoot, 'source.txt'), 'third');
    const omittedArtifacts = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: pinned.id,
    });
    assert.equal(omittedArtifacts.state, 'stale');
    assert.equal(omittedArtifacts.deliveryAllowed, false);
    assert.equal(omittedArtifacts.renewedVerificationRequired, true);
    assert.equal(omittedArtifacts.reason, 'workspace_changed');
    assert.deepEqual(omittedArtifacts.pinnedArtifactIds, [artifact.artifact.id]);

    const emptyDelivery = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: pinned.id,
      deliveryArtifactIds: [],
    });
    assert.equal(emptyDelivery.state, 'stale');
    assert.equal(emptyDelivery.deliveryAllowed, false);
    assert.equal(emptyDelivery.renewedVerificationRequired, true);

    const pinnedCheck = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: pinned.id,
      deliveryArtifactIds: [artifact.artifact.id],
    });
    assert.equal(pinnedCheck.state, 'stale');
    assert.equal(pinnedCheck.deliveryAllowed, true);
    assert.equal(pinnedCheck.renewedVerificationRequired, false);
    assert.equal(pinnedCheck.reason, 'pinned_artifacts');
    assert.deepEqual(pinnedCheck.pinnedArtifactIds, [artifact.artifact.id]);
    await assert.rejects(
      () => runtime.service.requireCurrentVerification({
        workspaceId: WORKSPACE_ID,
        rootPath: workspaceRoot,
        verificationId: pinned.id,
        deliveryArtifactIds: [artifact.artifact.id],
      }),
      (error: unknown) => {
        assert.ok(error instanceof WorkspaceVerificationRequiredError);
        assert.equal(error.result.state, 'stale');
        assert.equal(error.result.deliveryAllowed, true);
        return true;
      },
    );

    const unrelatedArtifact = await runtime.service.registerArtifact({
      buffer: 'unrelated-artifact',
      source: 'test-report',
    });
    const unpinnedDelivery = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: pinned.id,
      deliveryArtifactIds: [unrelatedArtifact.artifact.id],
    });
    assert.equal(unpinnedDelivery.state, 'stale');
    assert.equal(unpinnedDelivery.deliveryAllowed, false);
    assert.equal(unpinnedDelivery.renewedVerificationRequired, true);
    assert.equal(unpinnedDelivery.reason, 'workspace_changed');

    const unpinnedCheck = await runtime.service.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      verificationId: unpinned.id,
    });
    assert.equal(unpinnedCheck.state, 'stale');
    assert.equal(unpinnedCheck.deliveryAllowed, false);
    assert.equal(unpinnedCheck.renewedVerificationRequired, true);
    assert.deepEqual(unpinnedCheck.pinnedArtifactIds, []);
    await assert.rejects(
      () => runtime.service.assertCurrentVerification({
        workspaceId: WORKSPACE_ID,
        rootPath: workspaceRoot,
        verificationId: unpinned.id,
      }),
      WorkspaceVerificationRequiredError,
    );
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});

test('LocalCoreAcpStore exposes persistent workspace evidence across restarts', async () => {
  const userDataPath = tempDirectory('workspace-evidence-local-core-');
  const workspaceRoot = tempDirectory('workspace-evidence-local-core-workspace-');
  let facade: LocalCoreAcpStore | undefined;
  try {
    writeFileSync(join(workspaceRoot, 'app.txt'), 'local-core-evidence');
    facade = new LocalCoreAcpStore(userDataPath, {
      evidencePolicy: { maxArtifactBytes: 2048, maxPreviewBytes: 12 },
    });
    assert.equal(facade.artifactStore.rootDir, join(userDataPath, 'artifacts'));
    facade.upsertWorkspaceRegistryEntry({
      workspaceId: WORKSPACE_ID,
      displayName: 'Workspace Evidence',
      path: workspaceRoot,
      deviceId: 'device:agentdock::66666666-6666-4666-8666-666666666666',
    });
    const version = await facade.evidence.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      source: 'local-core-test',
    });
    const artifact = await facade.evidence.registerArtifact({
      buffer: 'local-core-artifact',
      source: 'explicit-test',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      originalName: 'artifact.txt',
    });
    const verification = await facade.evidence.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: artifact.artifact.id,
    });
    assert.equal(artifact.artifact.sha256, sha256('local-core-artifact'));
    assert.equal(facade.evidence.getVerification(verification.id)?.status, 'passed');
    facade.close();
    facade = undefined;

    facade = new LocalCoreAcpStore(userDataPath, {
      evidencePolicy: { maxArtifactBytes: 2048, maxPreviewBytes: 12 },
    });
    const reopened = facade.evidence.getVerification(verification.id);
    assert.ok(reopened);
    const check = await facade.evidence.checkDeliveryEvidence({
      workspaceId: WORKSPACE_ID,
      verificationId: verification.id,
    });
    assert.equal(check.state, 'valid');
    assert.equal(check.deliveryAllowed, true);
    const preview = await facade.evidence.readArtifactPreview(artifact.artifact.id);
    assert.equal(preview?.preview.toString(), 'local-core-a');
  } finally {
    facade?.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});

test('storage roots are initialized owner-only and existing artifact files remain readable', async () => {
  const root = tempDirectory('workspace-evidence-root-permissions-');
  try {
    const store = new FileSystemArtifactStore({ rootDir: root });
    assert.equal(existsSync(root), true);
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(root).mode & 0o777, 0o700);
    }
    const captured = await store.captureBuffer(new Uint8Array([1, 2, 3, 4]));
    assert.equal(captured.sizeBytes, 4);
    assert.equal((await store.readPreview(captured.artifactId, 2))?.preview.length, 2);
  } finally {
    removeDirectory(root);
  }
});

test('run evidence snapshot exposes bounded redacted previews and verified references', async () => {
  const userDataPath = tempDirectory('workspace-evidence-snapshot-');
  const workspaceRoot = tempDirectory('workspace-evidence-snapshot-workspace-');
  const runtime = openRuntime(userDataPath, {
    maxPreviewBytes: 128,
    maxArtifactBytes: 1024,
  });
  try {
    writeFileSync(join(workspaceRoot, 'app.txt'), 'snapshot workspace');
    const version = await runtime.service.captureWorkspaceVersion({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
      source: 'snapshot-test',
      runId: RUN_ID,
      threadId: THREAD_ID,
    });
    const secretPattern = `sk-${'b'.repeat(24)}`;
    const textArtifact = await runtime.service.registerArtifact({
      buffer: `check output ${secretPattern}`,
      source: 'trusted-test-tool',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
      threadId: THREAD_ID,
      originalName: 'test.log',
      mediaType: 'text/plain',
    });
    const binaryArtifact = await runtime.service.registerArtifact({
      buffer: new Uint8Array([0, 255, 1, 254]),
      source: 'trusted-test-tool',
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
      originalName: 'trace.bin',
      mediaType: 'application/octet-stream',
    });
    const verification = await runtime.service.registerVerification({
      workspaceId: WORKSPACE_ID,
      workspaceVersionId: version.id,
      runId: RUN_ID,
      threadId: THREAD_ID,
      kind: 'test',
      toolName: 'node:test',
      status: 'passed',
      artifactId: textArtifact.artifact.id,
      source: 'trusted-test-tool',
    });

    const snapshot = await runtime.service.getRunEvidenceSnapshot(RUN_ID);
    assert.deepEqual(snapshot.workspaceVersions.map((entry) => entry.id), [version.id]);
    assert.deepEqual(
      snapshot.artifacts.map((entry) => entry.artifact.id).sort(),
      [textArtifact.artifact.id, binaryArtifact.artifact.id].sort(),
    );
    assert.deepEqual(snapshot.verifications.map((entry) => entry.id), [verification.id]);
    const text = snapshot.artifacts.find(
      (entry) => entry.artifact.id === textArtifact.artifact.id,
    );
    assert.equal(text?.preview?.encoding, 'utf8');
    assert.equal(text?.preview?.data.includes(secretPattern), false);
    assert.match(text?.preview?.data || '', /check output/);
    const binary = snapshot.artifacts.find(
      (entry) => entry.artifact.id === binaryArtifact.artifact.id,
    );
    assert.equal(binary?.preview?.encoding, 'base64');
    assert.equal(
      Buffer.from(binary?.preview?.data || '', 'base64').equals(
        Buffer.from([0, 255, 1, 254]),
      ),
      true,
    );
    const totalPreviewBytes = snapshot.artifacts.reduce((total, entry) => {
      const preview = entry.preview;
      if (!preview) return total;
      return total + (preview.encoding === 'utf8'
        ? Buffer.byteLength(preview.data, 'utf8')
        : Buffer.from(preview.data, 'base64').byteLength);
    }, 0);
    assert.ok(totalPreviewBytes <= 8192);
    const single = await runtime.service.getArtifactEvidence(textArtifact.artifact.id, 8);
    assert.equal(single?.preview?.truncated, true);
  } finally {
    runtime.db.close();
    removeDirectory(userDataPath);
    removeDirectory(workspaceRoot);
  }
});
