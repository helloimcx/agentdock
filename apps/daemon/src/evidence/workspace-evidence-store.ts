import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ArtifactDescriptor,
  ArtifactId,
  ArtifactRegistration,
  RunId,
  WorkspaceManifest,
  WorkspaceManifestEntry,
  WorkspaceVerificationEvidence,
  WorkspaceVerificationStatus,
  WorkspaceVersionId,
  WorkspaceVersionRecord,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  WorkspaceEvidenceConflictError,
  WorkspaceEvidenceLimitError,
  WorkspaceEvidenceSchemaError,
  WorkspaceEvidenceValidationError,
} from './workspace-evidence-errors.js';
import {
  optionalNonEmptyText,
  optionalSha256Digest,
  requireNonEmptyText,
  requireNonNegativeSafeInteger,
  requireSafeOriginalName,
  requireSha256Digest,
  requireTimestamp,
  requireVerificationStatus,
} from './workspace-evidence-validation.js';

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;
const REQUIRED_TABLES = [
  'workspace_versions',
  'workspace_version_entries',
  'artifacts',
  'artifact_registrations',
  'workspace_verifications',
] as const;
const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_SYMLINK_FILE_TYPE = 0o120000;

type WorkspaceVersionRow = {
  id: string;
  workspace_id: string;
  manifest_digest: string;
  entry_count: number | bigint;
  total_bytes: number | bigint;
  source: string;
  run_id: string | null;
  thread_id: string | null;
  created_at: string;
};

type WorkspaceManifestEntryRow = {
  path: string;
  size_bytes: number | bigint;
  digest: string;
  mode: number | bigint | null;
};

type ArtifactRow = {
  id: string;
  sha256: string;
  size_bytes: number | bigint;
  media_type: string | null;
  created_at: string;
};

type ArtifactRegistrationRow = {
  id: string;
  artifact_id: string;
  workspace_id: string | null;
  workspace_version_id: string | null;
  run_id: string | null;
  thread_id: string | null;
  source: string;
  original_name: string | null;
  created_at: string;
};

type WorkspaceVerificationRow = {
  id: string;
  workspace_version_id: string;
  workspace_id: string;
  manifest_digest: string;
  run_id: string | null;
  thread_id: string | null;
  kind: string;
  tool_name: string;
  spec_digest: string | null;
  status: string;
  artifact_id: string | null;
  created_at: string;
};

interface SqliteWorkspaceEvidenceStoreOptions {
  readonly now?: () => Date;
}

interface AddArtifactRegistrationInput {
  readonly id?: string;
  readonly artifactId: ArtifactId;
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly source: string;
  readonly originalName?: string;
  readonly createdAt?: string;
}

interface AddArtifactRegistrationOptions {
  readonly maxRegistrationsPerRun?: number;
}

interface ListArtifactRegistrationsQuery {
  readonly artifactId?: ArtifactId;
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly limit?: number;
}

interface EvidenceScopeFilters {
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
}

interface RecordVerificationInput {
  readonly id?: string;
  readonly workspaceVersionId: WorkspaceVersionId;
  readonly workspaceId?: string;
  readonly manifestDigest?: string;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly kind: string;
  readonly toolName: string;
  readonly specDigest?: string;
  readonly status: WorkspaceVerificationStatus;
  readonly artifactId?: ArtifactId;
  readonly createdAt?: string;
}

interface FindLatestVerificationQuery {
  readonly workspaceId: string;
  readonly status?: WorkspaceVerificationStatus;
}

interface ListVerificationsQuery {
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly status?: WorkspaceVerificationStatus;
  readonly limit?: number;
}

export class SqliteWorkspaceEvidenceStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: SqliteWorkspaceEvidenceStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.db.exec('PRAGMA foreign_keys = ON');
    this.requireSchema();
  }

  insertWorkspaceVersion(manifest: WorkspaceManifest): WorkspaceVersionRecord {
    const normalized = validateManifestForInsert(manifest);
    return runInImmediateTransaction(this.db, () => {
      const id = `workspace-version:${randomUUID()}` as WorkspaceVersionId;
      this.db.prepare(`
        INSERT INTO workspace_versions (
          id, workspace_id, manifest_digest, entry_count, total_bytes,
          source, run_id, thread_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        normalized.workspaceId,
        normalized.digest,
        normalized.entries.length,
        normalized.totalBytes,
        normalized.source,
        normalized.runId ?? null,
        normalized.threadId ?? null,
        normalized.createdAt,
      );
      const insertEntry = this.db.prepare(`
        INSERT INTO workspace_version_entries (version_id, path, size_bytes, digest, mode)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const entry of normalized.entries) {
        insertEntry.run(
          id,
          entry.path,
          entry.sizeBytes,
          entry.sha256,
          entry.mode ?? null,
        );
      }
      return this.requireWorkspaceVersion(id);
    });
  }

  getWorkspaceVersion(id: WorkspaceVersionId): WorkspaceVersionRecord | undefined {
    const versionId = requireNonEmptyText(id, 'workspaceVersionId') as WorkspaceVersionId;
    const row = this.loadWorkspaceVersionRow(versionId);
    return row ? mapWorkspaceVersionRow(row) : undefined;
  }

  getLatestWorkspaceVersion(workspaceId: string): WorkspaceVersionRecord | undefined {
    const normalizedWorkspaceId = requireNonEmptyText(workspaceId, 'workspaceId');
    const row = this.db.prepare(`
      SELECT id, workspace_id, manifest_digest, entry_count, total_bytes,
             source, run_id, thread_id, created_at
      FROM workspace_versions
      WHERE workspace_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(normalizedWorkspaceId) as WorkspaceVersionRow | undefined;
    return row ? mapWorkspaceVersionRow(row) : undefined;
  }

  listWorkspaceVersions(workspaceId: string, limit = DEFAULT_LIST_LIMIT): WorkspaceVersionRecord[] {
    const normalizedWorkspaceId = requireNonEmptyText(workspaceId, 'workspaceId');
    const normalizedLimit = resolveListLimit(limit);
    const rows = this.db.prepare(`
      SELECT id, workspace_id, manifest_digest, entry_count, total_bytes,
             source, run_id, thread_id, created_at
      FROM workspace_versions
      WHERE workspace_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(normalizedWorkspaceId, normalizedLimit) as unknown as WorkspaceVersionRow[];
    return rows.map(mapWorkspaceVersionRow);
  }

  listWorkspaceVersionsForRun(runId: RunId, limit = DEFAULT_LIST_LIMIT): WorkspaceVersionRecord[] {
    const normalizedRunId = requireNonEmptyText(runId, 'runId');
    const normalizedLimit = resolveListLimit(limit);
    const rows = this.db.prepare(`
      SELECT id, workspace_id, manifest_digest, entry_count, total_bytes,
             source, run_id, thread_id, created_at
      FROM workspace_versions
      WHERE run_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(normalizedRunId, normalizedLimit) as unknown as WorkspaceVersionRow[];
    return rows.map(mapWorkspaceVersionRow);
  }

  listWorkspaceVersionEntries(versionId: WorkspaceVersionId): WorkspaceManifestEntry[] {
    const normalizedVersionId = requireNonEmptyText(versionId, 'workspaceVersionId');
    const rows = this.db.prepare(`
      SELECT path, size_bytes, digest, mode
      FROM workspace_version_entries
      WHERE version_id = ?
      ORDER BY path ASC
    `).all(normalizedVersionId) as unknown as WorkspaceManifestEntryRow[];
    return rows.map(mapWorkspaceManifestEntryRow);
  }

  registerArtifact(descriptor: ArtifactDescriptor): ArtifactDescriptor {
    if (!descriptor || typeof descriptor !== 'object') {
      throw new WorkspaceEvidenceValidationError('Artifact descriptor is required.');
    }
    const id = requireNonEmptyText(descriptor.id, 'artifact.id') as ArtifactId;
    const sha256 = requireSha256Digest(descriptor.sha256, 'artifact.sha256');
    const sizeBytes = requireNonNegativeSafeInteger(descriptor.sizeBytes, 'artifact.sizeBytes');
    const mediaType = optionalNonEmptyText(descriptor.mediaType, 'artifact.mediaType');
    const originalName = descriptor.originalName === undefined
      ? undefined
      : requireSafeOriginalName(descriptor.originalName, 'artifact.originalName');
    const createdAt = requireTimestamp(descriptor.createdAt, 'artifact.createdAt');

    return runInImmediateTransaction(this.db, () => {
      const existingBySha = this.loadArtifactRowBySha(sha256);
      const existingById = this.loadArtifactRowById(id);
      if (existingById && existingById.sha256 !== sha256) {
        throw new WorkspaceEvidenceConflictError('Artifact ID is already bound to another digest.');
      }
      if (existingBySha) {
        if (Number(existingBySha.size_bytes) !== sizeBytes) {
          throw new WorkspaceEvidenceConflictError(
            'Artifact digest is already registered with a different size.',
          );
        }
        return mapArtifactRow(existingBySha, originalName);
      }
      this.db.prepare(`
        INSERT INTO artifacts (id, sha256, size_bytes, media_type, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, sha256, sizeBytes, mediaType ?? null, createdAt);
      return {
        id,
        sha256,
        sizeBytes,
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
        createdAt,
      };
    });
  }

  getArtifact(idOrSha256: string): ArtifactDescriptor | undefined {
    const locator = requireNonEmptyText(idOrSha256, 'artifact identifier');
    const row = /^[a-f0-9]{64}$/.test(locator)
      ? this.loadArtifactRowBySha(locator)
      : this.loadArtifactRowById(locator);
    return row ? mapArtifactRow(row) : undefined;
  }

  addArtifactRegistration(
    input: AddArtifactRegistrationInput,
    options: AddArtifactRegistrationOptions = {},
  ): ArtifactRegistration {
    const normalized = validateArtifactRegistrationInput(input);
    const maxRegistrationsPerRun = options.maxRegistrationsPerRun === undefined
      ? undefined
      : requireNonNegativeSafeInteger(options.maxRegistrationsPerRun, 'maxRegistrationsPerRun');
    return runInImmediateTransaction(this.db, () => {
      if (!this.loadArtifactRowById(normalized.artifactId)) {
        throw new WorkspaceEvidenceConflictError('Artifact registration references a missing artifact.');
      }
      const versionRow = this.resolveRegistrationWorkspace(normalized);
      this.assertRegistrationRunCapacity(normalized.runId, maxRegistrationsPerRun);
      if (normalized.id && this.loadArtifactRegistrationRow(normalized.id)) {
        throw new WorkspaceEvidenceConflictError('Artifact registration ID already exists.');
      }
      const id = normalized.id ?? `artifact-registration:${randomUUID()}`;
      const createdAt = normalized.createdAt ?? this.now().toISOString();
      this.db.prepare(`
        INSERT INTO artifact_registrations (
          id, artifact_id, workspace_id, workspace_version_id, run_id,
          thread_id, source, original_name, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        normalized.artifactId,
        normalized.workspaceId ?? versionRow?.workspace_id ?? null,
        normalized.workspaceVersionId ?? null,
        normalized.runId ?? null,
        normalized.threadId ?? null,
        normalized.source,
        normalized.originalName ?? null,
        createdAt,
      );
      return this.requireArtifactRegistration(id);
    });
  }

  getArtifactRegistration(id: string): ArtifactRegistration | undefined {
    const registrationId = requireNonEmptyText(id, 'artifactRegistrationId');
    const row = this.loadArtifactRegistrationRow(registrationId);
    return row ? mapArtifactRegistrationRow(row) : undefined;
  }

  listArtifactRegistrations(query: ListArtifactRegistrationsQuery = {}): ArtifactRegistration[] {
    const conditions: string[] = [];
    const values: string[] = [];
    addOptionalFilter(conditions, values, 'artifact_id', query.artifactId, 'artifactId');
    addEvidenceScopeFilters(conditions, values, query);
    const limit = resolveListLimit(query.limit ?? DEFAULT_LIST_LIMIT);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT id, artifact_id, workspace_id, workspace_version_id, run_id,
             thread_id, source, original_name, created_at
      FROM artifact_registrations
      ${where}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(...values, limit) as unknown as ArtifactRegistrationRow[];
    return rows.map(mapArtifactRegistrationRow);
  }

  countArtifactRegistrationsByRun(runId: RunId): number {
    const normalizedRunId = requireNonEmptyText(runId, 'runId');
    return this.countRegistrationsForRun(normalizedRunId);
  }

  recordVerification(input: RecordVerificationInput): WorkspaceVerificationEvidence {
    const normalized = validateVerificationInput(input);
    return runInImmediateTransaction(this.db, () => {
      const versionRow = this.loadWorkspaceVersionRow(normalized.workspaceVersionId);
      if (!versionRow) {
        throw new WorkspaceEvidenceConflictError(
          'Workspace verification references a missing workspace version.',
        );
      }
      this.assertVerificationBinding(normalized, versionRow);
      if (normalized.artifactId && !this.loadArtifactRowById(normalized.artifactId)) {
        throw new WorkspaceEvidenceConflictError(
          'Workspace verification references a missing artifact.',
        );
      }
      if (normalized.id && this.loadVerificationRow(normalized.id)) {
        throw new WorkspaceEvidenceConflictError('Workspace verification ID already exists.');
      }
      const id = normalized.id ?? `verification:${randomUUID()}`;
      const createdAt = normalized.createdAt ?? this.now().toISOString();
      this.db.prepare(`
        INSERT INTO workspace_verifications (
          id, workspace_version_id, workspace_id, manifest_digest, run_id,
          thread_id, kind, tool_name, spec_digest, status, artifact_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        versionRow.id,
        versionRow.workspace_id,
        versionRow.manifest_digest,
        normalized.runId ?? null,
        normalized.threadId ?? null,
        normalized.kind,
        normalized.toolName,
        normalized.specDigest ?? null,
        normalized.status,
        normalized.artifactId ?? null,
        createdAt,
      );
      return this.requireVerification(id);
    });
  }

  getVerification(id: string): WorkspaceVerificationEvidence | undefined {
    const verificationId = requireNonEmptyText(id, 'verificationId');
    const row = this.loadVerificationRow(verificationId);
    return row ? mapVerificationRow(row) : undefined;
  }

  findLatestVerification(
    query: FindLatestVerificationQuery,
  ): WorkspaceVerificationEvidence | undefined {
    const workspaceId = requireNonEmptyText(query.workspaceId, 'workspaceId');
    const conditions = ['workspace_id = ?'];
    const values: string[] = [workspaceId];
    if (query.status !== undefined) {
      const status = requireVerificationStatus(query.status);
      conditions.push('status = ?');
      values.push(status);
    }
    const row = this.db.prepare(`
      SELECT id, workspace_version_id, workspace_id, manifest_digest, run_id,
             thread_id, kind, tool_name, spec_digest, status, artifact_id, created_at
      FROM workspace_verifications
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(...values) as WorkspaceVerificationRow | undefined;
    return row ? mapVerificationRow(row) : undefined;
  }

  listVerifications(query: ListVerificationsQuery = {}): WorkspaceVerificationEvidence[] {
    const conditions: string[] = [];
    const values: string[] = [];
    addEvidenceScopeFilters(conditions, values, query);
    if (query.status !== undefined) {
      conditions.push('status = ?');
      values.push(requireVerificationStatus(query.status));
    }
    const limit = resolveListLimit(query.limit ?? DEFAULT_LIST_LIMIT);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT id, workspace_version_id, workspace_id, manifest_digest, run_id,
             thread_id, kind, tool_name, spec_digest, status, artifact_id, created_at
      FROM workspace_verifications
      ${where}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(...values, limit) as unknown as WorkspaceVerificationRow[];
    return rows.map(mapVerificationRow);
  }

  private requireSchema(): void {
    for (const table of REQUIRED_TABLES) {
      const exists = this.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(table);
      if (!exists) {
        throw new WorkspaceEvidenceSchemaError(
          `Workspace evidence store requires table ${table}; run local core migrations first.`,
        );
      }
    }
  }

  private loadWorkspaceVersionRow(id: string): WorkspaceVersionRow | undefined {
    return this.db.prepare(`
      SELECT id, workspace_id, manifest_digest, entry_count, total_bytes,
             source, run_id, thread_id, created_at
      FROM workspace_versions
      WHERE id = ?
    `).get(id) as WorkspaceVersionRow | undefined;
  }

  private requireWorkspaceVersion(id: WorkspaceVersionId): WorkspaceVersionRecord {
    const row = this.loadWorkspaceVersionRow(id);
    if (!row) throw new WorkspaceEvidenceSchemaError('Inserted workspace version could not be read.');
    return mapWorkspaceVersionRow(row);
  }

  private loadArtifactRowById(id: string): ArtifactRow | undefined {
    return this.db.prepare(`
      SELECT id, sha256, size_bytes, media_type, created_at
      FROM artifacts
      WHERE id = ?
    `).get(id) as ArtifactRow | undefined;
  }

  private loadArtifactRowBySha(sha256: string): ArtifactRow | undefined {
    return this.db.prepare(`
      SELECT id, sha256, size_bytes, media_type, created_at
      FROM artifacts
      WHERE sha256 = ?
    `).get(sha256) as ArtifactRow | undefined;
  }

  private loadArtifactRegistrationRow(id: string): ArtifactRegistrationRow | undefined {
    return this.db.prepare(`
      SELECT id, artifact_id, workspace_id, workspace_version_id, run_id,
             thread_id, source, original_name, created_at
      FROM artifact_registrations
      WHERE id = ?
    `).get(id) as ArtifactRegistrationRow | undefined;
  }

  private requireArtifactRegistration(id: string): ArtifactRegistration {
    const row = this.loadArtifactRegistrationRow(id);
    if (!row) throw new WorkspaceEvidenceSchemaError('Inserted artifact registration could not be read.');
    return mapArtifactRegistrationRow(row);
  }

  private loadVerificationRow(id: string): WorkspaceVerificationRow | undefined {
    return this.db.prepare(`
      SELECT id, workspace_version_id, workspace_id, manifest_digest, run_id,
             thread_id, kind, tool_name, spec_digest, status, artifact_id, created_at
      FROM workspace_verifications
      WHERE id = ?
    `).get(id) as WorkspaceVerificationRow | undefined;
  }

  private requireVerification(id: string): WorkspaceVerificationEvidence {
    const row = this.loadVerificationRow(id);
    if (!row) throw new WorkspaceEvidenceSchemaError('Inserted verification could not be read.');
    return mapVerificationRow(row);
  }

  private resolveRegistrationWorkspace(
    input: ReturnType<typeof validateArtifactRegistrationInput>,
  ): WorkspaceVersionRow | undefined {
    if (!input.workspaceVersionId) return undefined;
    const versionRow = this.loadWorkspaceVersionRow(input.workspaceVersionId);
    if (!versionRow) {
      throw new WorkspaceEvidenceConflictError(
        'Artifact registration references a missing workspace version.',
      );
    }
    if (input.workspaceId && input.workspaceId !== versionRow.workspace_id) {
      throw new WorkspaceEvidenceConflictError(
        'Artifact registration workspace does not match its workspace version.',
      );
    }
    return versionRow;
  }

  private assertRegistrationRunCapacity(
    runId: RunId | undefined,
    maxRegistrationsPerRun: number | undefined,
  ): void {
    if (!runId || maxRegistrationsPerRun === undefined) return;
    const current = this.countRegistrationsForRun(runId);
    if (current >= maxRegistrationsPerRun) {
      throw new WorkspaceEvidenceLimitError(
        'maxArtifactsPerRun',
        maxRegistrationsPerRun,
        current + 1,
      );
    }
  }

  private countRegistrationsForRun(runId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total
      FROM artifact_registrations
      WHERE run_id = ?
    `).get(runId) as { total: number | bigint };
    return Number(row.total);
  }

  private assertVerificationBinding(
    input: ReturnType<typeof validateVerificationInput>,
    versionRow: WorkspaceVersionRow,
  ): void {
    if (input.workspaceId && input.workspaceId !== versionRow.workspace_id) {
      throw new WorkspaceEvidenceConflictError(
        'Workspace verification workspace does not match its workspace version.',
      );
    }
    if (input.manifestDigest && input.manifestDigest !== versionRow.manifest_digest) {
      throw new WorkspaceEvidenceConflictError(
        'Workspace verification digest does not match its workspace version.',
      );
    }
  }
}

function validateManifestForInsert(manifest: WorkspaceManifest): WorkspaceManifest {
  if (!manifest || typeof manifest !== 'object') {
    throw new WorkspaceEvidenceValidationError('Workspace manifest is required.');
  }
  const workspaceId = requireNonEmptyText(manifest.workspaceId, 'manifest.workspaceId');
  const digest = requireSha256Digest(manifest.digest, 'manifest.digest');
  const source = requireNonEmptyText(manifest.source, 'manifest.source');
  const createdAt = requireTimestamp(manifest.createdAt, 'manifest.createdAt');
  const totalBytes = requireNonNegativeSafeInteger(manifest.totalBytes, 'manifest.totalBytes');
  const runId = optionalNonEmptyText(manifest.runId, 'manifest.runId') as RunId | undefined;
  const threadId = optionalNonEmptyText(manifest.threadId, 'manifest.threadId');
  if (!Array.isArray(manifest.entries)) {
    throw new WorkspaceEvidenceValidationError('manifest.entries must be an array.');
  }
  const paths = new Set<string>();
  const entries = manifest.entries.map((entry, index) => validateManifestEntry(entry, index, paths));
  const summedBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0);
  if (summedBytes !== totalBytes) {
    throw new WorkspaceEvidenceValidationError(
      'manifest.totalBytes must equal the sum of entry sizes.',
    );
  }
  return {
    workspaceId,
    digest,
    entries,
    totalBytes,
    createdAt,
    source,
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

function validateManifestEntry(
  entry: WorkspaceManifestEntry,
  index: number,
  paths: Set<string>,
): WorkspaceManifestEntry {
  if (!entry || typeof entry !== 'object') {
    throw new WorkspaceEvidenceValidationError(`manifest.entries[${index}] must be an object.`);
  }
  const path = requireManifestPath(entry.path, `manifest.entries[${index}].path`);
  if (paths.has(path)) {
    throw new WorkspaceEvidenceValidationError(`manifest.entries contains duplicate path: ${path}.`);
  }
  paths.add(path);
  const sizeBytes = requireNonNegativeSafeInteger(
    entry.sizeBytes,
    `manifest.entries[${index}].sizeBytes`,
  );
  const sha256 = requireSha256Digest(entry.sha256, `manifest.entries[${index}].sha256`);
  if (entry.kind !== undefined && entry.kind !== 'symlink') {
    throw new WorkspaceEvidenceValidationError(
      `manifest.entries[${index}].kind must be omitted or "symlink".`,
    );
  }
  const isSymlink = entry.kind === 'symlink';
  validateManifestEntryMode(entry, index, isSymlink);
  return {
    path,
    sizeBytes,
    sha256,
    ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
    ...(isSymlink ? { kind: 'symlink' as const } : {}),
  };
}

function validateManifestEntryMode(
  entry: WorkspaceManifestEntry,
  index: number,
  isSymlink: boolean,
): void {
  if (isSymlink) {
    if (
      entry.mode === undefined
      || !Number.isInteger(entry.mode)
      || (entry.mode & POSIX_FILE_TYPE_MASK) !== POSIX_SYMLINK_FILE_TYPE
    ) {
      throw new WorkspaceEvidenceValidationError(
        `manifest.entries[${index}] symlink mode must encode POSIX symlink type bits.`,
      );
    }
    return;
  }
  if (
    entry.mode !== undefined
    && (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)
  ) {
    throw new WorkspaceEvidenceValidationError(
      `manifest.entries[${index}].mode must be an integer between 0 and 511 for regular files.`,
    );
  }
}

function requireManifestPath(value: unknown, label: string): string {
  const path = requireNonEmptyText(value, label);
  const segments = path.split('/');
  if (
    path.startsWith('/')
    || path.endsWith('/')
    || /^[A-Za-z]:/.test(path)
    || segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new WorkspaceEvidenceValidationError(`${label} must be a relative POSIX path.`);
  }
  return path;
}

function validateArtifactRegistrationInput(
  input: AddArtifactRegistrationInput,
): AddArtifactRegistrationInput {
  if (!input || typeof input !== 'object') {
    throw new WorkspaceEvidenceValidationError('Artifact registration input is required.');
  }
  const id = optionalNonEmptyText(input.id, 'artifactRegistration.id');
  const artifactId = requireNonEmptyText(input.artifactId, 'artifactRegistration.artifactId') as ArtifactId;
  const workspaceId = optionalNonEmptyText(input.workspaceId, 'artifactRegistration.workspaceId');
  const workspaceVersionId = optionalNonEmptyText(
    input.workspaceVersionId,
    'artifactRegistration.workspaceVersionId',
  ) as WorkspaceVersionId | undefined;
  const runId = optionalNonEmptyText(input.runId, 'artifactRegistration.runId') as RunId | undefined;
  const threadId = optionalNonEmptyText(input.threadId, 'artifactRegistration.threadId');
  const source = requireNonEmptyText(input.source, 'artifactRegistration.source');
  const originalName = input.originalName === undefined
    ? undefined
    : requireSafeOriginalName(input.originalName, 'artifactRegistration.originalName');
  const createdAt = input.createdAt === undefined
    ? undefined
    : requireTimestamp(input.createdAt, 'artifactRegistration.createdAt');
  return {
    ...(id !== undefined ? { id } : {}),
    artifactId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspaceVersionId !== undefined ? { workspaceVersionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    source,
    ...(originalName !== undefined ? { originalName } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function validateVerificationInput(input: RecordVerificationInput): RecordVerificationInput {
  if (!input || typeof input !== 'object') {
    throw new WorkspaceEvidenceValidationError('Workspace verification input is required.');
  }
  const id = optionalNonEmptyText(input.id, 'verification.id');
  const workspaceVersionId = requireNonEmptyText(
    input.workspaceVersionId,
    'verification.workspaceVersionId',
  ) as WorkspaceVersionId;
  const workspaceId = optionalNonEmptyText(input.workspaceId, 'verification.workspaceId');
  const manifestDigest = optionalSha256Digest(
    input.manifestDigest,
    'verification.manifestDigest',
  );
  const runId = optionalNonEmptyText(input.runId, 'verification.runId') as RunId | undefined;
  const threadId = optionalNonEmptyText(input.threadId, 'verification.threadId');
  const kind = requireNonEmptyText(input.kind, 'verification.kind');
  const toolName = requireNonEmptyText(input.toolName, 'verification.toolName');
  const specDigest = optionalSha256Digest(input.specDigest, 'verification.specDigest');
  const status = requireVerificationStatus(input.status, 'verification.status');
  const artifactId = optionalNonEmptyText(
    input.artifactId,
    'verification.artifactId',
  ) as ArtifactId | undefined;
  const createdAt = input.createdAt === undefined
    ? undefined
    : requireTimestamp(input.createdAt, 'verification.createdAt');
  return {
    ...(id !== undefined ? { id } : {}),
    workspaceVersionId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(manifestDigest !== undefined ? { manifestDigest } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    kind,
    toolName,
    ...(specDigest !== undefined ? { specDigest } : {}),
    status,
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function addOptionalFilter(
  conditions: string[],
  values: string[],
  column: string,
  value: unknown,
  label: string,
): void {
  if (value === undefined) return;
  conditions.push(`${column} = ?`);
  values.push(requireNonEmptyText(value, label));
}

function addEvidenceScopeFilters(
  conditions: string[],
  values: string[],
  query: EvidenceScopeFilters,
): void {
  addOptionalFilter(conditions, values, 'workspace_id', query.workspaceId, 'workspaceId');
  addOptionalFilter(
    conditions,
    values,
    'workspace_version_id',
    query.workspaceVersionId,
    'workspaceVersionId',
  );
  addOptionalFilter(conditions, values, 'run_id', query.runId, 'runId');
  addOptionalFilter(conditions, values, 'thread_id', query.threadId, 'threadId');
}

function resolveListLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new WorkspaceEvidenceValidationError(
      `limit must be an integer between 1 and ${MAX_LIST_LIMIT}.`,
    );
  }
  return limit;
}

function mapWorkspaceVersionRow(row: WorkspaceVersionRow): WorkspaceVersionRecord {
  return {
    id: row.id as WorkspaceVersionId,
    workspaceId: row.workspace_id,
    manifestDigest: row.manifest_digest,
    entryCount: Number(row.entry_count),
    totalBytes: Number(row.total_bytes),
    source: row.source,
    ...(row.run_id ? { runId: row.run_id as RunId } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    createdAt: row.created_at,
  };
}

function mapWorkspaceManifestEntryRow(row: WorkspaceManifestEntryRow): WorkspaceManifestEntry {
  const mode = row.mode !== null ? Number(row.mode) : undefined;
  const isSymlink = mode !== undefined
    && (mode & POSIX_FILE_TYPE_MASK) === POSIX_SYMLINK_FILE_TYPE;
  return {
    path: row.path,
    sizeBytes: Number(row.size_bytes),
    sha256: row.digest,
    ...(mode !== undefined ? { mode } : {}),
    ...(isSymlink ? { kind: 'symlink' as const } : {}),
  };
}

function mapArtifactRow(row: ArtifactRow, originalName?: string): ArtifactDescriptor {
  return {
    id: row.id as ArtifactId,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    ...(row.media_type ? { mediaType: row.media_type } : {}),
    ...(originalName ? { originalName } : {}),
    createdAt: row.created_at,
  };
}

function mapArtifactRegistrationRow(row: ArtifactRegistrationRow): ArtifactRegistration {
  return {
    id: row.id,
    artifactId: row.artifact_id as ArtifactId,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
    ...(row.workspace_version_id
      ? { workspaceVersionId: row.workspace_version_id as WorkspaceVersionId }
      : {}),
    ...(row.run_id ? { runId: row.run_id as RunId } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    source: row.source,
    ...(row.original_name ? { originalName: row.original_name } : {}),
    createdAt: row.created_at,
  };
}

function mapVerificationRow(row: WorkspaceVerificationRow): WorkspaceVerificationEvidence {
  return {
    id: row.id,
    workspaceVersionId: row.workspace_version_id as WorkspaceVersionId,
    workspaceId: row.workspace_id,
    manifestDigest: row.manifest_digest,
    ...(row.run_id ? { runId: row.run_id as RunId } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    kind: row.kind,
    toolName: row.tool_name,
    ...(row.spec_digest ? { specDigest: row.spec_digest } : {}),
    status: row.status as WorkspaceVerificationStatus,
    ...(row.artifact_id ? { artifactId: row.artifact_id as ArtifactId } : {}),
    createdAt: row.created_at,
  };
}
