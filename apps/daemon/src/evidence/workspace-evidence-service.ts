import { basename } from 'node:path';
import type { Readable } from 'node:stream';
import type {
  ArtifactDescriptor,
  ArtifactId,
  ArtifactRegistration,
  RunId,
  WorkspaceDeliveryEvidenceResult,
  WorkspaceEvidencePreview,
  WorkspaceEvidencePolicy,
  WorkspaceArtifactEvidenceRecord,
  WorkspaceRunEvidenceSnapshot,
  WorkspaceVerificationEvidence,
  WorkspaceVerificationStatus,
  WorkspaceVersionId,
  WorkspaceVersionRecord,
} from '@cc/superai-contracts';
import { FileSystemArtifactStore, type ArtifactPreview } from './artifact-store.js';
import {
  buildWorkspaceManifest,
  resolveWorkspaceEvidencePolicy,
  verifyWorkspaceManifest,
} from './workspace-manifest.js';
import {
  WorkspaceEvidenceConflictError,
  WorkspaceEvidenceIntegrityError,
  WorkspaceEvidenceLimitError,
  WorkspaceEvidenceValidationError,
  WorkspaceVerificationRequiredError,
} from './workspace-evidence-errors.js';
import { SqliteWorkspaceEvidenceStore } from './workspace-evidence-store.js';
import {
  optionalNonEmptyText,
  optionalSha256Digest,
  requireNonEmptyText,
  requireNonNegativeSafeInteger,
  requireSafeOriginalName,
  requireSha256Digest,
  requireVerificationStatus,
} from './workspace-evidence-validation.js';
import { redactSecretsInText } from '../security/secret-redaction.js';

const MAX_PINNED_ARTIFACT_LOOKUP = 1000;
const MAX_DELIVERY_ARTIFACTS = 1000;
const MAX_RUN_EVIDENCE_ARTIFACTS = 20;
const MAX_RUN_EVIDENCE_PREVIEW_BYTES = 8192;
const MAX_SINGLE_PREVIEW_BYTES = 2048;

interface WorkspaceEvidenceServiceOptions {
  readonly store: SqliteWorkspaceEvidenceStore;
  readonly artifactStore: FileSystemArtifactStore;
  readonly policy?: Partial<WorkspaceEvidencePolicy>;
  readonly now?: () => Date;
  readonly getWorkspaceRootPath?: (workspaceId: string) => Promise<string | undefined> | string | undefined;
}

interface CaptureWorkspaceVersionInput {
  readonly workspaceId: string;
  readonly rootPath: string;
  readonly source: string;
  readonly runId?: RunId;
  readonly threadId?: string;
}

interface RegisterArtifactInput {
  readonly filePath?: string;
  readonly buffer?: string | Uint8Array;
  readonly stream?: Readable;
  readonly source: string;
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly originalName?: string;
  readonly mediaType?: string;
}

interface RegisterVerificationInput {
  readonly workspaceId: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly rootPath?: string;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly kind: string;
  readonly toolName: string;
  readonly specDigest?: string;
  readonly status: WorkspaceVerificationStatus;
  readonly artifactId?: ArtifactId;
  readonly source?: string;
}

interface CheckDeliveryEvidenceInput {
  readonly workspaceId: string;
  readonly verificationId: string;
  readonly rootPath?: string;
  readonly currentDigest?: string;
  readonly deliveryArtifactIds?: readonly ArtifactId[];
}

interface RegisteredArtifact {
  readonly artifact: ArtifactDescriptor;
  readonly registration: ArtifactRegistration;
  readonly deduplicated: boolean;
}

export class WorkspaceEvidenceService {
  readonly policy: WorkspaceEvidencePolicy;
  private readonly store: SqliteWorkspaceEvidenceStore;
  private readonly artifactStore: FileSystemArtifactStore;
  private readonly now: () => Date;
  private readonly getWorkspaceRootPath?: WorkspaceEvidenceServiceOptions['getWorkspaceRootPath'];

  constructor(options: WorkspaceEvidenceServiceOptions) {
    this.store = options.store;
    this.artifactStore = options.artifactStore;
    this.policy = resolveWorkspaceEvidencePolicy(options.policy);
    this.now = options.now ?? (() => new Date());
    this.getWorkspaceRootPath = options.getWorkspaceRootPath;
    if (this.artifactStore.maxArtifactBytes > this.policy.maxArtifactBytes) {
      throw new WorkspaceEvidenceValidationError(
        'Artifact store maxArtifactBytes must not exceed the evidence policy.',
      );
    }
  }

  async captureWorkspaceVersion(
    input: CaptureWorkspaceVersionInput,
  ): Promise<WorkspaceVersionRecord> {
    const manifest = await buildWorkspaceManifest({
      rootPath: input.rootPath,
      workspaceId: input.workspaceId,
      policy: this.policy,
      source: input.source,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      now: () => this.now(),
    });
    return this.store.insertWorkspaceVersion(manifest);
  }

  async registerArtifact(input: RegisterArtifactInput): Promise<RegisteredArtifact> {
    const normalized = validateRegisterArtifactInput(input);
    const version = normalized.workspaceVersionId
      ? this.requireMatchingVersion(normalized.workspaceVersionId, normalized.workspaceId)
      : undefined;
    const workspaceId = normalized.workspaceId ?? version?.workspaceId;
    this.assertRunArtifactCapacity(normalized.runId);
    const originalName = normalized.originalName
      ?? (normalized.filePath !== undefined ? requireSafeOriginalName(basename(normalized.filePath)) : undefined);
    const blob = await this.captureArtifactBlob(normalized);
    const createdAt = this.now().toISOString();
    const storedDescriptor = this.store.registerArtifact({
      id: blob.artifactId,
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
      ...(normalized.mediaType !== undefined ? { mediaType: normalized.mediaType } : {}),
      ...(originalName !== undefined ? { originalName } : {}),
      createdAt,
    });
    const artifact = withOriginalName(storedDescriptor, originalName);
    const registration = this.store.addArtifactRegistration(
      {
        artifactId: artifact.id,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(version !== undefined ? { workspaceVersionId: version.id } : {}),
        ...(normalized.runId !== undefined ? { runId: normalized.runId } : {}),
        ...(normalized.threadId !== undefined ? { threadId: normalized.threadId } : {}),
        source: normalized.source,
        ...(originalName !== undefined ? { originalName } : {}),
        createdAt,
      },
      { maxRegistrationsPerRun: this.policy.maxArtifactsPerRun },
    );
    return { artifact, registration, deduplicated: blob.deduplicated };
  }

  async registerVerification(
    input: RegisterVerificationInput,
  ): Promise<WorkspaceVerificationEvidence> {
    const normalized = validateRegisterVerificationInput(input);
    const version = normalized.workspaceVersionId
      ? this.requireMatchingVersion(normalized.workspaceVersionId, normalized.workspaceId)
      : await this.captureVerificationInputVersion(normalized);
    await this.assertVerificationArtifactBound(normalized.artifactId, version);
    return this.store.recordVerification({
      workspaceVersionId: version.id,
      workspaceId: normalized.workspaceId,
      manifestDigest: version.manifestDigest,
      runId: normalized.runId ?? version.runId,
      ...(normalized.threadId !== undefined
        ? { threadId: normalized.threadId }
        : version.threadId !== undefined ? { threadId: version.threadId } : {}),
      kind: normalized.kind,
      toolName: normalized.toolName,
      ...(normalized.specDigest !== undefined ? { specDigest: normalized.specDigest } : {}),
      status: normalized.status,
      ...(normalized.artifactId !== undefined ? { artifactId: normalized.artifactId } : {}),
    });
  }

  async checkDeliveryEvidence(
    input: CheckDeliveryEvidenceInput,
  ): Promise<WorkspaceDeliveryEvidenceResult> {
    const workspaceId = requireNonEmptyText(input.workspaceId, 'workspaceId');
    const verificationId = requireNonEmptyText(input.verificationId, 'verificationId');
    const deliveryArtifactIds = normalizeDeliveryArtifactIds(input.deliveryArtifactIds);
    const currentDigestOverride = input.currentDigest === undefined
      ? undefined
      : requireSha256Digest(input.currentDigest, 'currentDigest');
    const verification = this.store.getVerification(verificationId);
    if (!verification) {
      return missingDeliveryResult(workspaceId, verificationId, 'verification_missing');
    }
    if (verification.workspaceId !== workspaceId) {
      return missingDeliveryResult(workspaceId, verificationId, 'workspace_mismatch');
    }
    if (!this.hasConsistentVersionBinding(verification)) {
      return missingDeliveryResult(workspaceId, verificationId, 'workspace_version_mismatch');
    }
    const pinnedArtifactIds = this.listPinnedArtifactIds(verification);
    const requiredArtifactIds = new Set<ArtifactId>();
    if (verification.artifactId) requiredArtifactIds.add(verification.artifactId);
    for (const artifactId of deliveryArtifactIds ?? []) requiredArtifactIds.add(artifactId);
    await this.assertArtifactBlobsIntact(requiredArtifactIds);
    const digestResult = await this.resolveCurrentDigest(
      input,
      verification,
      currentDigestOverride,
    );
    return evaluateDeliveryResult(
      verification,
      pinnedArtifactIds,
      digestResult,
      deliveryArtifactIds,
    );
  }

  async requireCurrentVerification(
    input: CheckDeliveryEvidenceInput,
  ): Promise<WorkspaceDeliveryEvidenceResult> {
    const result = await this.checkDeliveryEvidence(input);
    if (result.state !== 'valid' || !result.deliveryAllowed) {
      throw new WorkspaceVerificationRequiredError(result);
    }
    return result;
  }

  async assertCurrentVerification(
    input: CheckDeliveryEvidenceInput,
  ): Promise<WorkspaceDeliveryEvidenceResult> {
    return await this.requireCurrentVerification(input);
  }

  getWorkspaceVersion(id: WorkspaceVersionId): WorkspaceVersionRecord | undefined {
    return this.store.getWorkspaceVersion(id);
  }

  getLatestWorkspaceVersion(workspaceId: string): WorkspaceVersionRecord | undefined {
    return this.store.getLatestWorkspaceVersion(workspaceId);
  }

  listWorkspaceVersions(workspaceId: string, limit?: number): WorkspaceVersionRecord[] {
    return this.store.listWorkspaceVersions(workspaceId, limit);
  }

  getVerification(id: string): WorkspaceVerificationEvidence | undefined {
    return this.store.getVerification(id);
  }

  getLatestVerification(
    query: { readonly workspaceId: string; readonly status?: WorkspaceVerificationStatus },
  ): WorkspaceVerificationEvidence | undefined {
    return this.store.findLatestVerification(query);
  }

  listVerifications(
    query: Parameters<SqliteWorkspaceEvidenceStore['listVerifications']>[0] = {},
  ): WorkspaceVerificationEvidence[] {
    return this.store.listVerifications(query);
  }

  getArtifact(idOrSha256: string): ArtifactDescriptor | undefined {
    return this.store.getArtifact(idOrSha256);
  }

  listArtifactRegistrations(
    query: Parameters<SqliteWorkspaceEvidenceStore['listArtifactRegistrations']>[0] = {},
  ): ArtifactRegistration[] {
    return this.store.listArtifactRegistrations(query);
  }

  async readArtifactPreview(
    artifactIdOrDigest: ArtifactId | string,
    maxBytes = this.policy.maxPreviewBytes,
  ): Promise<ArtifactPreview | undefined> {
    const limit = Math.min(
      requireNonNegativeSafeInteger(maxBytes, 'maxBytes'),
      this.policy.maxPreviewBytes,
    );
    const descriptor = this.store.getArtifact(artifactIdOrDigest);
    if (!descriptor) return undefined;
    const preview = await this.artifactStore.readPreview(descriptor.sha256, limit);
    if (!preview) {
      throw new WorkspaceEvidenceIntegrityError(
        `Stored artifact ${descriptor.id} blob is missing.`,
      );
    }
    const registration = this.store.listArtifactRegistrations({
      artifactId: descriptor.id,
      limit: 1,
    })[0];
    const mediaType = descriptor.mediaType;
    const originalName = registration?.originalName ?? descriptor.originalName;
    return {
      ...preview,
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(originalName !== undefined ? { originalName } : {}),
    };
  }

  async getRunEvidenceSnapshot(runId: RunId): Promise<WorkspaceRunEvidenceSnapshot> {
    const registrations = this.store.listArtifactRegistrations({
      runId,
      limit: MAX_RUN_EVIDENCE_ARTIFACTS,
    });
    const grouped = new Map<string, ArtifactRegistration[]>();
    for (const registration of registrations) {
      const group = grouped.get(registration.artifactId) ?? [];
      group.push(registration);
      grouped.set(registration.artifactId, group);
    }
    const artifacts: WorkspaceArtifactEvidenceRecord[] = [];
    let remainingPreviewBytes = Math.min(
      MAX_RUN_EVIDENCE_PREVIEW_BYTES,
      this.policy.maxPreviewBytes * MAX_RUN_EVIDENCE_ARTIFACTS,
    );
    for (const [artifactId, artifactRegistrations] of grouped) {
      const artifact = this.store.getArtifact(artifactId);
      if (!artifact) continue;
      const preview = remainingPreviewBytes > 0
        ? await this.buildPreview(artifact, Math.min(MAX_SINGLE_PREVIEW_BYTES, remainingPreviewBytes))
        : undefined;
      if (!preview) await this.assertArtifactBlobsIntact([artifact.id]);
      if (preview) {
        remainingPreviewBytes -= preview.encoding === 'utf8'
          ? Buffer.byteLength(preview.data, 'utf8')
          : Buffer.from(preview.data, 'base64').byteLength;
      }
      artifacts.push({
        artifact,
        registrations: artifactRegistrations,
        ...(preview ? { preview } : {}),
      });
    }
    return {
      runId,
      workspaceVersions: this.store.listWorkspaceVersionsForRun(runId, MAX_RUN_EVIDENCE_ARTIFACTS),
      artifacts,
      verifications: this.store.listVerifications({
        runId,
        limit: MAX_RUN_EVIDENCE_ARTIFACTS,
      }),
      generatedAt: this.now().toISOString(),
    };
  }

  async getArtifactEvidence(
    artifactIdOrDigest: string,
    maxBytes = this.policy.maxPreviewBytes,
  ): Promise<WorkspaceArtifactEvidenceRecord | undefined> {
    const descriptor = this.store.getArtifact(artifactIdOrDigest);
    if (!descriptor) return undefined;
    const previewLimit = Math.min(
      requireNonNegativeSafeInteger(maxBytes, 'maxBytes'),
      this.policy.maxPreviewBytes,
    );
    const preview = previewLimit > 0
      ? await this.buildPreview(descriptor, previewLimit)
      : undefined;
    if (!preview) await this.assertArtifactBlobsIntact([descriptor.id]);
    return {
      artifact: descriptor,
      registrations: this.store.listArtifactRegistrations({
        artifactId: descriptor.id,
        limit: MAX_RUN_EVIDENCE_ARTIFACTS,
      }),
      ...(preview ? { preview } : {}),
    };
  }

  private async buildPreview(
    artifact: ArtifactDescriptor,
    maxBytes: number,
  ): Promise<WorkspaceEvidencePreview | undefined> {
    const preview = await this.artifactStore.readPreview(artifact.sha256, maxBytes);
    if (!preview) {
      throw new WorkspaceEvidenceIntegrityError(
        `Stored artifact ${artifact.id} blob is missing.`,
      );
    }
    const text = preview.preview.toString('utf8');
    const isUtf8 = !preview.preview.includes(0)
      && Buffer.from(text, 'utf8').equals(preview.preview);
    if (isUtf8) {
      return {
        encoding: 'utf8',
        data: redactSecretsInText(text),
        truncated: preview.truncated,
      };
    }
    return {
      encoding: 'base64',
      data: preview.preview.toString('base64'),
      truncated: preview.truncated,
    };
  }

  private requireMatchingVersion(
    workspaceVersionId: WorkspaceVersionId,
    workspaceId: string | undefined,
  ): WorkspaceVersionRecord {
    const version = this.store.getWorkspaceVersion(workspaceVersionId);
    if (!version) {
      throw new WorkspaceEvidenceConflictError('Workspace version does not exist.');
    }
    if (workspaceId !== undefined && workspaceId !== version.workspaceId) {
      throw new WorkspaceEvidenceConflictError(
        'Workspace does not match the referenced workspace version.',
      );
    }
    return version;
  }

  private hasConsistentVersionBinding(verification: WorkspaceVerificationEvidence): boolean {
    const version = this.store.getWorkspaceVersion(verification.workspaceVersionId);
    return version !== undefined
      && version.workspaceId === verification.workspaceId
      && version.manifestDigest === verification.manifestDigest;
  }

  private assertRunArtifactCapacity(runId: RunId | undefined): void {
    if (!runId) return;
    const current = this.store.countArtifactRegistrationsByRun(runId);
    if (current >= this.policy.maxArtifactsPerRun) {
      throw new WorkspaceEvidenceLimitError(
        'maxArtifactsPerRun',
        this.policy.maxArtifactsPerRun,
        current + 1,
      );
    }
  }

  private async captureArtifactBlob(normalized: ValidatedRegisterArtifactInput) {
    if (normalized.buffer !== undefined) return await this.artifactStore.captureBuffer(normalized.buffer);
    if (normalized.filePath !== undefined) return await this.artifactStore.captureFile(normalized.filePath);
    return await this.artifactStore.captureStream(normalized.stream as Readable);
  }

  private async captureVerificationInputVersion(
    input: ValidatedRegisterVerificationInput,
  ): Promise<WorkspaceVersionRecord> {
    const rootPath = input.rootPath ?? await this.getWorkspaceRootPath?.(input.workspaceId);
    if (!rootPath) {
      throw new WorkspaceEvidenceValidationError(
        'registerVerification requires workspaceVersionId or a resolvable workspace rootPath.',
      );
    }
    return await this.captureWorkspaceVersion({
      workspaceId: input.workspaceId,
      rootPath,
      source: input.source ?? 'verification',
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    });
  }

  private listPinnedArtifactIds(verification: WorkspaceVerificationEvidence): ArtifactId[] {
    const pinned = new Set<ArtifactId>();
    const registrations = this.store.listArtifactRegistrations({
      workspaceId: verification.workspaceId,
      workspaceVersionId: verification.workspaceVersionId,
      limit: MAX_PINNED_ARTIFACT_LOOKUP,
    });
    for (const registration of registrations) {
      pinned.add(registration.artifactId);
    }
    return [...pinned];
  }

  private async assertVerificationArtifactBound(
    artifactId: ArtifactId | undefined,
    version: WorkspaceVersionRecord,
  ): Promise<void> {
    if (!artifactId) return;
    const artifact = this.store.getArtifact(artifactId);
    if (!artifact) {
      throw new WorkspaceEvidenceConflictError(
        'Workspace verification references a missing artifact.',
      );
    }
    const registration = this.store.listArtifactRegistrations({
      artifactId,
      workspaceId: version.workspaceId,
      workspaceVersionId: version.id,
      limit: 1,
    })[0];
    if (!registration) {
      throw new WorkspaceEvidenceConflictError(
        'Workspace verification artifact must be registered to the same workspace version.',
      );
    }
    await this.assertArtifactBlobsIntact([artifactId]);
  }

  private async assertArtifactBlobsIntact(
    artifactIds: Iterable<ArtifactId>,
  ): Promise<void> {
    for (const artifactId of new Set(artifactIds)) {
      const artifact = this.store.getArtifact(artifactId);
      if (!artifact) {
        throw new WorkspaceEvidenceIntegrityError(
          `Workspace evidence references unregistered artifact ${artifactId}.`,
        );
      }
      let valid: boolean;
      try {
        valid = await this.artifactStore.verify(artifact.sha256);
      } catch (error) {
        if (error instanceof WorkspaceEvidenceIntegrityError) {
          throw new WorkspaceEvidenceIntegrityError(
            `Stored artifact ${artifact.id} failed integrity verification: ${error.message}`,
          );
        }
        throw error;
      }
      if (!valid) {
        throw new WorkspaceEvidenceIntegrityError(
          `Stored artifact ${artifact.id} blob is missing or failed integrity verification.`,
        );
      }
    }
  }

  private async resolveCurrentDigest(
    input: CheckDeliveryEvidenceInput,
    verification: WorkspaceVerificationEvidence,
    currentDigestOverride: string | undefined,
  ): Promise<CurrentDigestResult> {
    if (currentDigestOverride !== undefined) {
      return { state: 'available', digest: currentDigestOverride };
    }
    let rootPath = input.rootPath;
    if (!rootPath && this.getWorkspaceRootPath) {
      try {
        rootPath = await this.getWorkspaceRootPath(verification.workspaceId);
      } catch {
        return { state: 'unavailable' };
      }
    }
    if (!rootPath) return { state: 'unavailable' };
    try {
      const verified = await verifyWorkspaceManifest({
        rootPath,
        workspaceId: verification.workspaceId,
        policy: this.policy,
        expectedDigest: verification.manifestDigest,
        source: 'delivery-check',
        now: () => this.now(),
      });
      return { state: 'available', digest: verified.currentDigest };
    } catch {
      return { state: 'unavailable' };
    }
  }
}

type ValidatedRegisterArtifactInput = ReturnType<typeof validateRegisterArtifactInput>;
type ValidatedRegisterVerificationInput = ReturnType<typeof validateRegisterVerificationInput>;
type CurrentDigestResult =
  | { readonly state: 'available'; readonly digest: string }
  | { readonly state: 'unavailable' };

function validateRegisterArtifactInput(input: RegisterArtifactInput): RegisterArtifactInput {
  if (!input || typeof input !== 'object') {
    throw new WorkspaceEvidenceValidationError('Artifact registration input is required.');
  }
  const sources = [
    input.filePath !== undefined,
    input.buffer !== undefined,
    input.stream !== undefined,
  ].filter(Boolean).length;
  if (sources !== 1) {
    throw new WorkspaceEvidenceValidationError(
      'registerArtifact requires exactly one of filePath, buffer, or stream.',
    );
  }
  const source = requireNonEmptyText(input.source, 'source');
  const workspaceId = optionalNonEmptyText(input.workspaceId, 'workspaceId');
  const workspaceVersionId = optionalNonEmptyText(
    input.workspaceVersionId,
    'workspaceVersionId',
  ) as WorkspaceVersionId | undefined;
  const runId = optionalNonEmptyText(input.runId, 'runId') as RunId | undefined;
  const threadId = optionalNonEmptyText(input.threadId, 'threadId');
  const originalName = input.originalName === undefined
    ? undefined
    : requireSafeOriginalName(input.originalName);
  const mediaType = optionalNonEmptyText(input.mediaType, 'mediaType');
  const filePath = optionalNonEmptyText(input.filePath, 'filePath');
  return {
    ...(filePath !== undefined ? { filePath } : {}),
    ...(input.buffer !== undefined ? { buffer: input.buffer } : {}),
    ...(input.stream !== undefined ? { stream: input.stream } : {}),
    source,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspaceVersionId !== undefined ? { workspaceVersionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(originalName !== undefined ? { originalName } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
  };
}

function validateRegisterVerificationInput(
  input: RegisterVerificationInput,
): RegisterVerificationInput {
  if (!input || typeof input !== 'object') {
    throw new WorkspaceEvidenceValidationError('Workspace verification input is required.');
  }
  const workspaceId = requireNonEmptyText(input.workspaceId, 'workspaceId');
  const workspaceVersionId = optionalNonEmptyText(
    input.workspaceVersionId,
    'workspaceVersionId',
  ) as WorkspaceVersionId | undefined;
  const rootPath = optionalNonEmptyText(input.rootPath, 'rootPath');
  const runId = optionalNonEmptyText(input.runId, 'runId') as RunId | undefined;
  const threadId = optionalNonEmptyText(input.threadId, 'threadId');
  const kind = requireNonEmptyText(input.kind, 'kind');
  const toolName = requireNonEmptyText(input.toolName, 'toolName');
  const specDigest = optionalSha256Digest(input.specDigest, 'specDigest');
  const status = requireVerificationStatus(input.status);
  const artifactId = optionalNonEmptyText(input.artifactId, 'artifactId') as ArtifactId | undefined;
  const source = optionalNonEmptyText(input.source, 'source');
  return {
    workspaceId,
    ...(workspaceVersionId !== undefined ? { workspaceVersionId } : {}),
    ...(rootPath !== undefined ? { rootPath } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    kind,
    toolName,
    ...(specDigest !== undefined ? { specDigest } : {}),
    status,
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

function withOriginalName(
  descriptor: ArtifactDescriptor,
  originalName: string | undefined,
): ArtifactDescriptor {
  if (!originalName || descriptor.originalName) return descriptor;
  return { ...descriptor, originalName };
}

function missingDeliveryResult(
  workspaceId: string,
  verificationId: string,
  reason: 'verification_missing' | 'workspace_mismatch' | 'workspace_version_mismatch',
): WorkspaceDeliveryEvidenceResult {
  return {
    state: 'missing',
    workspaceId,
    verificationId,
    pinnedArtifactIds: [],
    deliveryAllowed: false,
    renewedVerificationRequired: true,
    reason,
  };
}

function evaluateDeliveryResult(
  verification: WorkspaceVerificationEvidence,
  pinnedArtifactIds: readonly ArtifactId[],
  digestResult: CurrentDigestResult,
  deliveryArtifactIds: readonly ArtifactId[] | undefined,
): WorkspaceDeliveryEvidenceResult {
  const base = {
    workspaceId: verification.workspaceId,
    verificationId: verification.id,
    verification,
    expectedManifestDigest: verification.manifestDigest,
    pinnedArtifactIds,
  };
  if (digestResult.state === 'unavailable') {
    return {
      ...base,
      state: 'stale',
      deliveryAllowed: false,
      renewedVerificationRequired: true,
      reason: 'current_manifest_unavailable',
    };
  }
  const state = digestResult.digest === verification.manifestDigest ? 'valid' : 'stale';
  const decision = decideDelivery(
    verification.status,
    state,
    pinnedArtifactIds,
    deliveryArtifactIds,
  );
  return {
    ...base,
    state,
    currentManifestDigest: digestResult.digest,
    deliveryAllowed: decision.deliveryAllowed,
    renewedVerificationRequired: !decision.deliveryAllowed,
    reason: decision.reason,
  };
}

function decideDelivery(
  status: WorkspaceVerificationStatus,
  state: 'valid' | 'stale',
  pinnedArtifactIds: readonly ArtifactId[],
  deliveryArtifactIds: readonly ArtifactId[] | undefined,
): {
  readonly deliveryAllowed: boolean;
  readonly reason: WorkspaceDeliveryEvidenceResult['reason'];
} {
  if (status !== 'passed') {
    return { deliveryAllowed: false, reason: 'verification_not_passed' };
  }
  if (state === 'valid') {
    return { deliveryAllowed: true, reason: 'verified' };
  }
  if (hasExplicitPinnedArtifacts(pinnedArtifactIds, deliveryArtifactIds)) {
    return { deliveryAllowed: true, reason: 'pinned_artifacts' };
  }
  return { deliveryAllowed: false, reason: 'workspace_changed' };
}

function hasExplicitPinnedArtifacts(
  pinnedArtifactIds: readonly ArtifactId[],
  deliveryArtifactIds: readonly ArtifactId[] | undefined,
): boolean {
  if (!deliveryArtifactIds || deliveryArtifactIds.length === 0) return false;
  const pinned = new Set(pinnedArtifactIds);
  return deliveryArtifactIds.every((artifactId) => pinned.has(artifactId));
}

function normalizeDeliveryArtifactIds(value: unknown): ArtifactId[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_DELIVERY_ARTIFACTS) {
    throw new WorkspaceEvidenceValidationError(
      `deliveryArtifactIds must be an array of at most ${MAX_DELIVERY_ARTIFACTS} artifact IDs.`,
    );
  }
  const normalized = new Set<ArtifactId>();
  for (const artifactId of value) {
    normalized.add(
      requireNonEmptyText(artifactId, 'deliveryArtifactIds[]').trim() as ArtifactId,
    );
  }
  return [...normalized];
}
