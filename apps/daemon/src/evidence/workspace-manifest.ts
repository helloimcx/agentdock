import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  WorkspaceEvidencePolicy,
  WorkspaceManifest,
  WorkspaceManifestEntry,
} from '@cc/superai-contracts';
import {
  WorkspaceEvidenceIntegrityError,
  WorkspaceEvidenceValidationError,
  WorkspaceManifestLimitError,
} from './workspace-evidence-errors.js';
import {
  optionalNonEmptyText,
  requireNonEmptyText,
  requireNonNegativeSafeInteger,
  requireSha256Digest,
} from './workspace-evidence-validation.js';

const MANIFEST_HASH_CHUNK_BYTES = 1024 * 1024;
const WORKSPACE_MANIFEST_DIGEST_DOMAIN = 'agentdock:workspace-manifest:v1';
const SYMLINK_TARGET_DIGEST_DOMAIN = Buffer.from(
  'agentdock:workspace-symlink-target:v1\n',
  'utf8',
);
const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_SYMLINK_FILE_TYPE = 0o120000;

const DEFAULT_WORKSPACE_EVIDENCE_POLICY: WorkspaceEvidencePolicy = Object.freeze({
  maxManifestEntries: 5000,
  maxWorkspaceBytes: 512 * 1024 * 1024,
  maxArtifactBytes: 64 * 1024 * 1024,
  maxArtifactsPerRun: 100,
  maxPreviewBytes: 4096,
});

export interface BuildWorkspaceManifestInput {
  readonly rootPath: string;
  readonly workspaceId: string;
  readonly policy: WorkspaceEvidencePolicy;
  readonly source: string;
  readonly runId?: WorkspaceManifest['runId'];
  readonly threadId?: string;
  readonly now?: Date | (() => Date);
}

export interface WorkspaceManifestVerificationResult {
  readonly manifest: WorkspaceManifest;
  readonly expectedDigest: string;
  readonly currentDigest: string;
  readonly matches: boolean;
}

interface CollectedFile {
  readonly absolutePath: string;
  readonly relativePath: string;
}

interface CollectedSymlink {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly mode: number;
  readonly targetBytes: Buffer;
}

interface CollectedEntries {
  readonly files: readonly CollectedFile[];
  readonly symlinks: readonly CollectedSymlink[];
}

interface DirectoryFrame {
  readonly absolutePath: string;
  readonly relativePath: string;
}

interface FileHashResult {
  readonly entry: WorkspaceManifestEntry;
  readonly totalBytes: number;
}

export function resolveWorkspaceEvidencePolicy(
  overrides: Partial<WorkspaceEvidencePolicy> = {},
): WorkspaceEvidencePolicy {
  const policy: WorkspaceEvidencePolicy = {
    maxManifestEntries: overrides.maxManifestEntries ?? DEFAULT_WORKSPACE_EVIDENCE_POLICY.maxManifestEntries,
    maxWorkspaceBytes: overrides.maxWorkspaceBytes ?? DEFAULT_WORKSPACE_EVIDENCE_POLICY.maxWorkspaceBytes,
    maxArtifactBytes: overrides.maxArtifactBytes ?? DEFAULT_WORKSPACE_EVIDENCE_POLICY.maxArtifactBytes,
    maxArtifactsPerRun: overrides.maxArtifactsPerRun ?? DEFAULT_WORKSPACE_EVIDENCE_POLICY.maxArtifactsPerRun,
    maxPreviewBytes: overrides.maxPreviewBytes ?? DEFAULT_WORKSPACE_EVIDENCE_POLICY.maxPreviewBytes,
  };
  for (const [name, value] of Object.entries(policy)) {
    requireNonNegativeSafeInteger(value, name);
  }
  return Object.freeze(policy);
}

export async function buildWorkspaceManifest(
  input: BuildWorkspaceManifestInput,
): Promise<WorkspaceManifest> {
  const rootPath = resolve(requireNonEmptyText(input.rootPath, 'rootPath'));
  const workspaceId = requireNonEmptyText(input.workspaceId, 'workspaceId');
  const source = requireNonEmptyText(input.source, 'source');
  const runId = optionalNonEmptyText(input.runId, 'runId') as WorkspaceManifest['runId'];
  const threadId = optionalNonEmptyText(input.threadId, 'threadId');
  const policy = resolveWorkspaceEvidencePolicy(input.policy);
  const rootRealPath = await readWorkspaceRoot(rootPath);
  const collected = await collectWorkspaceEntries(rootPath, rootRealPath, policy);
  const entries = await hashWorkspaceEntries(collected, policy);
  const totalBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0);
  const canonicalEntries = canonicalizeEntries(entries);
  return {
    workspaceId,
    digest: computeManifestDigest(canonicalEntries),
    entries: canonicalEntries,
    totalBytes,
    createdAt: resolveTimestamp(input.now),
    source,
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

export async function verifyWorkspaceManifest(input: {
  readonly rootPath: string;
  readonly workspaceId: string;
  readonly policy: WorkspaceEvidencePolicy;
  readonly expectedDigest: string;
  readonly source?: string;
  readonly runId?: WorkspaceManifest['runId'];
  readonly threadId?: string;
  readonly now?: Date | (() => Date);
}): Promise<WorkspaceManifestVerificationResult> {
  const expectedDigest = requireSha256Digest(input.expectedDigest, 'expectedDigest');
  const manifest = await buildWorkspaceManifest({
    rootPath: input.rootPath,
    workspaceId: input.workspaceId,
    policy: input.policy,
    source: input.source ?? 'workspace-verification',
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  return {
    manifest,
    expectedDigest,
    currentDigest: manifest.digest,
    matches: manifest.digest === expectedDigest,
  };
}

async function readWorkspaceRoot(rootPath: string): Promise<string> {
  let stats;
  try {
    stats = await lstat(rootPath);
  } catch {
    throw new WorkspaceEvidenceValidationError('Workspace root is not accessible.');
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new WorkspaceEvidenceValidationError('Workspace root must be a real directory.');
  }
  return await realpath(rootPath);
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === ''
    || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== '..' && !isAbsolute(pathFromRoot));
}

async function collectWorkspaceEntries(
  rootPath: string,
  rootRealPath: string,
  policy: WorkspaceEvidencePolicy,
): Promise<CollectedEntries> {
  const files: CollectedFile[] = [];
  const symlinks: CollectedSymlink[] = [];
  let entryCount = 0;
  let totalBytes = 0;
  const pending: DirectoryFrame[] = [{ absolutePath: rootPath, relativePath: '' }];
  while (pending.length > 0) {
    const directory = pending.pop() as DirectoryFrame;
    const directoryRealPath = await realpath(directory.absolutePath);
    if (!isWithinRoot(directoryRealPath, rootRealPath)) {
      throw new WorkspaceEvidenceValidationError('Workspace directory resolves outside the root.');
    }
    const names = (await readdir(directory.absolutePath)).sort(comparePaths);
    for (const name of names) {
      const collected = await collectEntry(
        directory,
        name,
        rootRealPath,
        files,
        symlinks,
        pending,
      );
      if (!collected) continue;
      entryCount += 1;
      totalBytes += collected.sizeBytes;
      if (entryCount > policy.maxManifestEntries) {
        throw new WorkspaceManifestLimitError(
          'entries',
          policy.maxManifestEntries,
          entryCount,
        );
      }
      if (totalBytes > policy.maxWorkspaceBytes) {
        throw new WorkspaceManifestLimitError(
          'bytes',
          policy.maxWorkspaceBytes,
          totalBytes,
        );
      }
    }
  }
  return { files, symlinks };
}

type CollectedEntrySize = { readonly sizeBytes: number };

async function collectEntry(
  directory: DirectoryFrame,
  name: string,
  rootRealPath: string,
  files: CollectedFile[],
  symlinks: CollectedSymlink[],
  pending: DirectoryFrame[],
): Promise<CollectedEntrySize | undefined> {
  const absolutePath = join(directory.absolutePath, name);
  const relativePath = directory.relativePath ? `${directory.relativePath}/${name}` : name;
  const stats = await lstat(absolutePath);
  if (stats.isSymbolicLink()) {
    const targetBytes = await readStableSymlinkTarget(absolutePath, relativePath, stats);
    symlinks.push({
      absolutePath,
      relativePath,
      mode: POSIX_SYMLINK_FILE_TYPE | (stats.mode & 0o777),
      targetBytes,
    });
    return { sizeBytes: targetBytes.byteLength };
  }
  if (stats.isDirectory()) {
    if (!isWithinRoot(await realpath(absolutePath), rootRealPath)) {
      throw new WorkspaceEvidenceValidationError('Workspace directory resolves outside the root.');
    }
    pending.push({ absolutePath, relativePath });
    return undefined;
  }
  if (!stats.isFile()) return undefined;
  files.push({ absolutePath, relativePath });
  return { sizeBytes: stats.size };
}

async function readStableSymlinkTarget(
  absolutePath: string,
  relativePath: string,
  before: Stats,
): Promise<Buffer> {
  const target = await readlink(absolutePath, { encoding: 'buffer' });
  const after = await lstat(absolutePath);
  if (
    !after.isSymbolicLink()
    || before.dev !== after.dev
    || before.ino !== after.ino
    || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs
    || before.mode !== after.mode
  ) {
    throw new WorkspaceEvidenceIntegrityError(
      `Workspace entry changed during manifest capture: ${relativePath}.`,
    );
  }
  return target;
}

async function hashWorkspaceEntries(
  collected: CollectedEntries,
  policy: WorkspaceEvidencePolicy,
): Promise<readonly WorkspaceManifestEntry[]> {
  const entries: WorkspaceManifestEntry[] = [];
  let totalBytes = 0;
  for (const file of collected.files) {
    const remainingBytes = policy.maxWorkspaceBytes - totalBytes;
    const result = await hashWorkspaceFile(file, remainingBytes, policy.maxWorkspaceBytes, totalBytes);
    entries.push(result.entry);
    totalBytes = result.totalBytes;
  }
  for (const symlink of collected.symlinks) {
    const sizeBytes = symlink.targetBytes.byteLength;
    if (totalBytes + sizeBytes > policy.maxWorkspaceBytes) {
      throw new WorkspaceManifestLimitError(
        'bytes',
        policy.maxWorkspaceBytes,
        totalBytes + sizeBytes,
      );
    }
    const targetDigest = createHash('sha256')
      .update(SYMLINK_TARGET_DIGEST_DOMAIN)
      .update(symlink.targetBytes)
      .digest('hex');
    entries.push({
      path: symlink.relativePath,
      sizeBytes,
      sha256: targetDigest,
      mode: symlink.mode,
      kind: 'symlink',
    });
    totalBytes += sizeBytes;
  }
  return entries;
}

async function hashWorkspaceFile(
  file: CollectedFile,
  remainingBytes: number,
  maxWorkspaceBytes: number,
  priorBytes: number,
): Promise<FileHashResult> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(file.absolutePath, flags);
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new WorkspaceEvidenceIntegrityError(
        `Workspace entry changed type during manifest capture: ${file.relativePath}.`,
      );
    }
    if (before.size > remainingBytes) {
      throw new WorkspaceManifestLimitError(
        'bytes',
        maxWorkspaceBytes,
        priorBytes + before.size,
      );
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(MANIFEST_HASH_CHUNK_BYTES, Math.max(1, remainingBytes)));
    let fileBytes = 0;
    while (fileBytes < before.size) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, fileBytes);
      if (bytesRead === 0) break;
      fileBytes += bytesRead;
      if (fileBytes > remainingBytes) {
        throw new WorkspaceManifestLimitError('bytes', maxWorkspaceBytes, priorBytes + fileBytes);
      }
      hash.update(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    assertStableFile(before, after, fileBytes, file.relativePath);
    return {
      entry: {
        path: file.relativePath,
        sizeBytes: fileBytes,
        sha256: hash.digest('hex'),
        mode: after.mode & 0o777,
      },
      totalBytes: priorBytes + fileBytes,
    };
  } finally {
    await handle.close();
  }
}

function assertStableFile(
  before: Stats,
  after: Stats,
  bytesRead: number,
  relativePath: string,
): void {
  if (
    before.dev !== after.dev
    || before.ino !== after.ino
    || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs
    || before.mode !== after.mode
    || bytesRead !== after.size
  ) {
    throw new WorkspaceEvidenceIntegrityError(
      `Workspace entry changed during manifest capture: ${relativePath}.`,
    );
  }
}

function canonicalizeEntries(
  entries: readonly WorkspaceManifestEntry[],
): readonly WorkspaceManifestEntry[] {
  return entries
    .map((entry) => ({
      path: entry.path,
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
      ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
      ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
    }))
    .sort((left, right) => comparePaths(left.path, right.path));
}

function computeManifestDigest(entries: readonly WorkspaceManifestEntry[]): string {
  const canonicalJson = JSON.stringify(entries);
  return createHash('sha256')
    .update(`${WORKSPACE_MANIFEST_DIGEST_DOMAIN}\n${canonicalJson}`)
    .digest('hex');
}

function resolveTimestamp(now: Date | (() => Date) | undefined): string {
  const value = typeof now === 'function' ? now() : now ?? new Date();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new WorkspaceEvidenceValidationError('now must produce a valid Date.');
  }
  return value.toISOString();
}
