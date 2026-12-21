import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import type { ArtifactId } from '@cc/superai-contracts';
import {
  ArtifactLimitError,
  WorkspaceEvidenceIntegrityError,
  WorkspaceEvidenceValidationError,
} from './workspace-evidence-errors.js';
import {
  requireNonEmptyText,
  requireNonNegativeSafeInteger,
  requireSha256Digest,
} from './workspace-evidence-validation.js';

const ARTIFACT_READ_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_PREVIEW_BYTES = 4096;
const SHA256_DIRECTORY = 'sha256';
const SHA256_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

export interface FileSystemArtifactStoreOptions {
  readonly rootDir: string;
  readonly maxArtifactBytes?: number;
  readonly maxPreviewBytes?: number;
}

export type ArtifactCaptureSource =
  | { readonly kind: 'buffer'; readonly data: string | Uint8Array }
  | { readonly kind: 'file'; readonly filePath: string }
  | { readonly kind: 'stream'; readonly stream: Readable };

export interface StoredArtifactBlob {
  readonly artifactId: ArtifactId;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly path: string;
  readonly deduplicated: boolean;
}

export interface ArtifactPreview {
  readonly artifactId: ArtifactId;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly preview: Buffer;
  readonly truncated: boolean;
  readonly mediaType?: string;
  readonly originalName?: string;
}

export function artifactIdentifierForDigest(digest: string): ArtifactId {
  return `artifact:sha256:${requireSha256Digest(digest, 'sha256')}` as ArtifactId;
}

export class FileSystemArtifactStore {
  readonly rootDir: string;
  readonly maxArtifactBytes: number;
  readonly maxPreviewBytes: number;

  constructor(options: FileSystemArtifactStoreOptions | string) {
    const normalized = typeof options === 'string' ? { rootDir: options } : options;
    this.rootDir = resolve(requireNonEmptyText(normalized.rootDir, 'rootDir'));
    this.maxArtifactBytes = requireNonNegativeSafeInteger(
      normalized.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
      'maxArtifactBytes',
    );
    this.maxPreviewBytes = requireNonNegativeSafeInteger(
      normalized.maxPreviewBytes ?? DEFAULT_MAX_PREVIEW_BYTES,
      'maxPreviewBytes',
    );
    this.initializeRootDirectory();
  }

  async capture(source: ArtifactCaptureSource): Promise<StoredArtifactBlob> {
    if (source.kind === 'buffer') return await this.captureBuffer(source.data);
    if (source.kind === 'file') return await this.captureFile(source.filePath);
    return await this.captureStream(source.stream);
  }

  async captureBuffer(data: string | Uint8Array): Promise<StoredArtifactBlob> {
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
      throw new WorkspaceEvidenceValidationError('Artifact buffer must be a string or Uint8Array.');
    }
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.assertWithinArtifactLimit(buffer.byteLength);
    return await this.captureChunks((async function* () {
      yield buffer;
    })());
  }

  async captureFile(filePath: string): Promise<StoredArtifactBlob> {
    const sourcePath = requireNonEmptyText(filePath, 'filePath');
    const sourceHandle = await openSourceFile(sourcePath);
    try {
      const before = await sourceHandle.stat();
      if (!before.isFile()) {
        throw new WorkspaceEvidenceValidationError('Artifact source must be a regular file.');
      }
      this.assertWithinArtifactLimit(before.size);
      return await this.captureChunks(readFileHandleChunks(sourceHandle, before));
    } finally {
      await closeQuietly(sourceHandle);
    }
  }

  async captureStream(stream: Readable): Promise<StoredArtifactBlob> {
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      throw new WorkspaceEvidenceValidationError('Artifact stream must be an async iterable Readable.');
    }
    return await this.captureChunks(readStreamChunks(stream));
  }

  async readPreview(
    artifactIdOrDigest: ArtifactId | string,
    maxBytes = this.maxPreviewBytes,
  ): Promise<ArtifactPreview | undefined> {
    const digest = normalizeArtifactDigest(artifactIdOrDigest);
    const previewLimit = resolvePreviewLimit(maxBytes, this.maxPreviewBytes);
    const targetPath = this.blobPath(digest);
    const targetStats = await lstatIfExists(targetPath);
    if (!targetStats) return undefined;
    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new WorkspaceEvidenceIntegrityError('Stored artifact path is not a regular file.');
    }
    const handle = await openReadOnlyNoFollow(targetPath);
    try {
      const verified = await readVerifiedPreview(
        handle,
        digest,
        previewLimit,
        this.maxArtifactBytes,
      );
      return {
        artifactId: artifactIdentifierForDigest(digest),
        sha256: digest,
        sizeBytes: verified.sizeBytes,
        preview: verified.preview,
        truncated: verified.truncated,
      };
    } finally {
      await closeQuietly(handle);
    }
  }

  async verify(artifactIdOrDigest: ArtifactId | string): Promise<boolean> {
    const digest = normalizeArtifactDigest(artifactIdOrDigest);
    const targetPath = this.blobPath(digest);
    const targetStats = await lstatIfExists(targetPath);
    if (!targetStats) return false;
    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new WorkspaceEvidenceIntegrityError('Stored artifact path is not a regular file.');
    }
    if (targetStats.size > this.maxArtifactBytes) return false;
    try {
      const actual = await hashRegularFile(targetPath, targetStats.size);
      return actual.sha256 === digest && actual.sizeBytes === targetStats.size;
    } catch (error) {
      if (error instanceof WorkspaceEvidenceIntegrityError) return false;
      throw error;
    }
  }

  verifySync(artifactIdOrDigest: ArtifactId | string): boolean {
    const digest = normalizeArtifactDigest(artifactIdOrDigest);
    const targetPath = this.blobPath(digest);
    const targetStats = lstatSyncIfExists(targetPath);
    if (!targetStats) return false;
    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new WorkspaceEvidenceIntegrityError('Stored artifact path is not a regular file.');
    }
    if (targetStats.size > this.maxArtifactBytes) return false;
    const actual = hashRegularFileSync(targetPath, targetStats.size);
    return actual !== undefined && actual.sha256 === digest && actual.sizeBytes === targetStats.size;
  }

  private initializeRootDirectory(): void {
    try {
      const existing = lstatSync(this.rootDir, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
        throw new WorkspaceEvidenceIntegrityError('Artifact root directory is not safe.');
      }
      mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
      const created = lstatSync(this.rootDir);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new WorkspaceEvidenceIntegrityError('Artifact root directory is not safe.');
      }
      chmodOwnerOnly(this.rootDir, 0o700);
    } catch (error) {
      if (error instanceof WorkspaceEvidenceIntegrityError) throw error;
      throw new WorkspaceEvidenceIntegrityError('Artifact root directory could not be secured.');
    }
  }

  private assertWithinArtifactLimit(sizeBytes: number): void {
    if (sizeBytes > this.maxArtifactBytes) {
      throw new ArtifactLimitError(this.maxArtifactBytes, sizeBytes);
    }
  }

  private async captureChunks(chunks: AsyncIterable<Buffer>): Promise<StoredArtifactBlob> {
    const tempPath = join(this.rootDir, `.tmp-${process.pid}-${randomUUID()}`);
    let activeTempPath: string | undefined;
    let handle: FileHandle | undefined;
    try {
      handle = await open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      activeTempPath = tempPath;
      if (process.platform !== 'win32') await handle.chmod(0o600);
      const captured = await writeChunksToHandle(handle, chunks, this.maxArtifactBytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await verifyWrittenTemp(tempPath, captured.sha256, captured.sizeBytes);
      const finalized = await this.finalizeArtifact(
        tempPath,
        captured.sha256,
        captured.sizeBytes,
      );
      activeTempPath = undefined;
      return finalized;
    } finally {
      if (handle) await closeQuietly(handle);
      if (activeTempPath) await unlinkQuietly(activeTempPath);
    }
  }

  private async finalizeArtifact(
    tempPath: string,
    digest: string,
    sizeBytes: number,
  ): Promise<StoredArtifactBlob> {
    const shardPath = join(this.rootDir, SHA256_DIRECTORY, digest.slice(0, 2));
    await ensureOwnerOnlyDirectory(shardPath);
    const targetPath = join(shardPath, digest);
    const existingPath = await this.inspectExistingTarget(targetPath, digest, sizeBytes);
    const artifactId = artifactIdentifierForDigest(digest);
    if (existingPath) {
      await unlinkQuietly(tempPath);
      chmodOwnerOnly(targetPath, 0o600);
      return { artifactId, sha256: digest, sizeBytes, path: targetPath, deduplicated: true };
    }
    await rename(tempPath, targetPath);
    chmodOwnerOnly(targetPath, 0o600);
    return { artifactId, sha256: digest, sizeBytes, path: targetPath, deduplicated: false };
  }

  private async inspectExistingTarget(
    targetPath: string,
    digest: string,
    sizeBytes: number,
  ): Promise<boolean> {
    const existing = await lstatIfExists(targetPath);
    if (!existing) return false;
    if (existing.isSymbolicLink() || !existing.isFile() || existing.size !== sizeBytes) {
      throw new WorkspaceEvidenceIntegrityError('Existing stored artifact failed integrity checks.');
    }
    const actual = await hashRegularFile(targetPath, existing.size);
    if (actual.sha256 !== digest || actual.sizeBytes !== sizeBytes) {
      throw new WorkspaceEvidenceIntegrityError('Existing stored artifact failed digest verification.');
    }
    return true;
  }

  private blobPath(digest: string): string {
    return join(this.rootDir, SHA256_DIRECTORY, digest.slice(0, 2), digest);
  }
}

function normalizeArtifactDigest(value: string): string {
  if (typeof value === 'string' && SHA256_DIGEST_PATTERN.test(value)) return value;
  const match = typeof value === 'string'
    ? /^artifact:sha256:([a-f0-9]{64})$/.exec(value)
    : null;
  if (match) return match[1];
  throw new WorkspaceEvidenceValidationError(
    'Artifact identifier must be a SHA-256 digest or content-addressed artifact ID.',
  );
}

function resolvePreviewLimit(requested: number, configuredMaximum: number): number {
  const limit = requireNonNegativeSafeInteger(requested, 'maxBytes');
  return Math.min(limit, configuredMaximum);
}

function chmodOwnerOnly(path: string, mode: number): void {
  if (process.platform !== 'win32') chmodSync(path, mode);
}

async function ensureOwnerOnlyDirectory(directoryPath: string): Promise<void> {
  const existing = await lstatIfExists(directoryPath);
  if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
    throw new WorkspaceEvidenceIntegrityError('Artifact storage directory is not safe.');
  }
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  const created = await lstat(directoryPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new WorkspaceEvidenceIntegrityError('Artifact storage directory is not safe.');
  }
  if (process.platform !== 'win32') await chmod(directoryPath, 0o700);
}

async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function lstatSyncIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function hashRegularFileSync(
  path: string,
  expectedSizeBytes: number,
): { readonly sha256: string; readonly sizeBytes: number } | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size !== expectedSizeBytes) return undefined;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(ARTIFACT_READ_CHUNK_BYTES);
    let offset = 0;
    while (offset < before.size) {
      const bytesRead = readSync(
        descriptor,
        buffer,
        0,
        Math.min(buffer.byteLength, before.size - offset),
        offset,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = fstatSync(descriptor);
    assertSourceFileStable(before, after, offset);
    if (offset !== before.size) return undefined;
    return { sha256: hash.digest('hex'), sizeBytes: offset };
  } catch (error) {
    if (error instanceof WorkspaceEvidenceIntegrityError) throw error;
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
  }
}

async function openReadOnlyNoFollow(path: string): Promise<FileHandle> {
  try {
    return await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new WorkspaceEvidenceIntegrityError('Stored artifact could not be opened safely.');
  }
}

async function openSourceFile(path: string): Promise<FileHandle> {
  try {
    return await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new WorkspaceEvidenceValidationError('Artifact source must not be a symbolic link.');
    }
    throw new WorkspaceEvidenceValidationError('Artifact source file is not accessible.');
  }
}

async function readVerifiedPreview(
  handle: FileHandle,
  expectedSha256: string,
  maxPreviewBytes: number,
  maxArtifactBytes: number,
): Promise<{
  readonly preview: Buffer;
  readonly sizeBytes: number;
  readonly truncated: boolean;
}> {
  const before = await handle.stat();
  if (!before.isFile() || before.size > maxArtifactBytes) {
    throw new WorkspaceEvidenceIntegrityError('Stored artifact metadata is invalid.');
  }
  const preview = Buffer.allocUnsafe(maxPreviewBytes);
  let previewBytes = 0;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(ARTIFACT_READ_CHUNK_BYTES);
  let offset = 0;
  while (offset < before.size) {
    const limit = Math.min(buffer.byteLength, before.size - offset);
    const { bytesRead } = await handle.read(buffer, 0, limit, offset);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (previewBytes < maxPreviewBytes) {
      const copyBytes = Math.min(maxPreviewBytes - previewBytes, bytesRead);
      chunk.copy(preview, previewBytes, 0, copyBytes);
      previewBytes += copyBytes;
    }
    offset += bytesRead;
  }
  const after = await handle.stat();
  assertSourceFileStable(before, after, offset);
  if (offset !== before.size || hash.digest('hex') !== expectedSha256) {
    throw new WorkspaceEvidenceIntegrityError(
      'Stored artifact failed digest verification.',
    );
  }
  return {
    preview: Buffer.from(preview.subarray(0, previewBytes)),
    sizeBytes: offset,
    truncated: offset > previewBytes,
  };
}

async function writeChunksToHandle(
  target: FileHandle,
  chunks: AsyncIterable<Buffer>,
  maxArtifactBytes: number,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of chunks) {
    const nextSize = sizeBytes + chunk.byteLength;
    if (nextSize > maxArtifactBytes) {
      throw new ArtifactLimitError(maxArtifactBytes, nextSize);
    }
    hash.update(chunk);
    await writeAll(target, chunk);
    sizeBytes = nextSize;
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, null);
    if (bytesWritten <= 0) {
      throw new WorkspaceEvidenceIntegrityError('Artifact bytes could not be persisted.');
    }
    offset += bytesWritten;
  }
}

function readFileHandleChunks(
  handle: FileHandle,
  before: Stats,
): AsyncGenerator<Buffer> {
  return (async function* () {
    const buffer = Buffer.allocUnsafe(ARTIFACT_READ_CHUNK_BYTES);
    let offset = 0;
    let completed = false;
    try {
      while (offset < before.size) {
        const size = Math.min(buffer.byteLength, before.size - offset);
        const { bytesRead } = await handle.read(buffer, 0, size, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        yield Buffer.from(buffer.subarray(0, bytesRead));
      }
      completed = true;
    } finally {
      if (completed) {
        const after = await handle.stat();
        assertSourceFileStable(before, after, offset);
      }
    }
  })();
}

async function* readStreamChunks(stream: Readable): AsyncGenerator<Buffer> {
  for await (const chunk of stream) {
    yield normalizeStreamChunk(chunk);
  }
}

function normalizeStreamChunk(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new WorkspaceEvidenceValidationError(
    'Artifact stream chunks must be strings, Uint8Arrays, or Buffers.',
  );
}

function assertSourceFileStable(before: Stats, after: Stats, bytesRead: number): void {
  if (
    before.dev !== after.dev
    || before.ino !== after.ino
    || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs
    || bytesRead !== after.size
  ) {
    throw new WorkspaceEvidenceIntegrityError('Artifact source changed while it was captured.');
  }
}

async function verifyWrittenTemp(
  tempPath: string,
  expectedSha256: string,
  expectedSizeBytes: number,
): Promise<void> {
  const actual = await hashRegularFile(tempPath, expectedSizeBytes);
  if (actual.sha256 !== expectedSha256 || actual.sizeBytes !== expectedSizeBytes) {
    throw new WorkspaceEvidenceIntegrityError('Artifact digest verification failed after write.');
  }
}

async function hashRegularFile(
  path: string,
  expectedSizeBytes: number,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const handle = await openReadOnlyNoFollow(path);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== expectedSizeBytes) {
      throw new WorkspaceEvidenceIntegrityError('Artifact file metadata does not match its manifest.');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(ARTIFACT_READ_CHUNK_BYTES);
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await handle.stat();
    assertSourceFileStable(before, after, offset);
    return { sha256: hash.digest('hex'), sizeBytes: offset };
  } finally {
    await closeQuietly(handle);
  }
}

async function closeQuietly(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch {}
}

async function unlinkQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {}
}
