import type { RunId, WorkspaceVersionId } from './execution.js';

type BrandedString<TBrand extends string> = string & { readonly __brand: TBrand };

export type ArtifactId = BrandedString<'ArtifactId'>;

export interface WorkspaceManifestEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mode?: number;
  readonly kind?: 'symlink';
}

export interface WorkspaceManifest {
  readonly workspaceId: string;
  readonly digest: string;
  readonly entries: readonly WorkspaceManifestEntry[];
  readonly totalBytes: number;
  readonly createdAt: string;
  readonly source: string;
  readonly runId?: RunId;
  readonly threadId?: string;
}

export interface WorkspaceVersionRecord {
  readonly id: WorkspaceVersionId;
  readonly workspaceId: string;
  readonly manifestDigest: string;
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly source: string;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly createdAt: string;
}

export interface ArtifactDescriptor {
  readonly id: ArtifactId;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mediaType?: string;
  readonly originalName?: string;
  readonly createdAt: string;
}

export interface ArtifactRegistration {
  readonly id: string;
  readonly artifactId: ArtifactId;
  readonly workspaceId?: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly source: string;
  readonly originalName?: string;
  readonly createdAt: string;
}

export type WorkspaceVerificationStatus = 'passed' | 'failed' | 'inconclusive' | 'unknown';

export interface WorkspaceVerificationEvidence {
  readonly id: string;
  readonly workspaceVersionId: WorkspaceVersionId;
  readonly workspaceId: string;
  readonly manifestDigest: string;
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly kind: string;
  readonly toolName: string;
  readonly specDigest?: string;
  readonly status: WorkspaceVerificationStatus;
  readonly artifactId?: ArtifactId;
  readonly createdAt: string;
}

export interface WorkspaceEvidencePolicy {
  readonly maxManifestEntries: number;
  readonly maxWorkspaceBytes: number;
  readonly maxArtifactBytes: number;
  readonly maxArtifactsPerRun: number;
  readonly maxPreviewBytes: number;
}

export type WorkspaceEvidenceState = 'valid' | 'stale' | 'missing';

export type WorkspaceEvidenceCheckReason =
  | 'verified'
  | 'pinned_artifacts'
  | 'workspace_changed'
  | 'current_manifest_unavailable'
  | 'verification_missing'
  | 'workspace_mismatch'
  | 'workspace_version_mismatch'
  | 'verification_not_passed';

export interface WorkspaceDeliveryEvidenceResult {
  readonly state: WorkspaceEvidenceState;
  readonly workspaceId: string;
  readonly verificationId: string;
  readonly verification?: WorkspaceVerificationEvidence;
  readonly expectedManifestDigest?: string;
  readonly currentManifestDigest?: string;
  readonly pinnedArtifactIds: readonly ArtifactId[];
  readonly deliveryAllowed: boolean;
  readonly renewedVerificationRequired: boolean;
  readonly reason: WorkspaceEvidenceCheckReason;
}

export interface WorkspaceEvidencePreview {
  readonly encoding: 'utf8' | 'base64';
  readonly data: string;
  readonly truncated: boolean;
}

export interface WorkspaceArtifactEvidenceRecord {
  readonly artifact: ArtifactDescriptor;
  readonly registrations: readonly ArtifactRegistration[];
  readonly preview?: WorkspaceEvidencePreview;
}

export interface WorkspaceRunEvidenceSnapshot {
  readonly runId: RunId;
  readonly workspaceVersions: readonly WorkspaceVersionRecord[];
  readonly artifacts: readonly WorkspaceArtifactEvidenceRecord[];
  readonly verifications: readonly WorkspaceVerificationEvidence[];
  readonly generatedAt: string;
}
