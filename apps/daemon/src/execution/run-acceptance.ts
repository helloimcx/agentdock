import type { DatabaseSync } from 'node:sqlite';
import type { RunId } from '@cc/superai-contracts';
import {
  ExecutionSchemaError,
  RunConflictError,
  RunValidationError,
  type RunEventPayload,
} from './run-contracts.js';

export interface RunAcceptanceVerificationRequirement {
  readonly kind: string;
  readonly requireArtifact: boolean;
}

export interface RunAcceptanceCondition {
  readonly requiredVerifications: readonly RunAcceptanceVerificationRequirement[];
}

export interface VerifiedRunAcceptance {
  readonly status: 'passed';
  readonly workspaceVersionId: string;
  readonly manifestDigest: string;
  readonly verifications: readonly {
    readonly id: string;
    readonly kind: string;
    readonly workspaceVersionId: string;
    readonly workspaceId: string;
    readonly manifestDigest: string;
    readonly artifactIds: readonly string[];
  }[];
}

export interface UndeclaredRunAcceptance {
  readonly status: 'not_declared';
}

export type RunAcceptanceEvidence = VerifiedRunAcceptance | UndeclaredRunAcceptance;

interface CapturedWorkspace {
  readonly id: string;
  readonly workspaceId: string;
  readonly manifestDigest: string;
}

interface VerificationRow {
  id: string;
  workspace_version_id: string;
  workspace_id: string;
  manifest_digest: string;
  run_id: string | null;
  kind: string;
  status: string;
  artifact_id: string | null;
}

const MAX_ACCEPTANCE_REQUIREMENTS = 32;
const MAX_KIND_LENGTH = 128;

export function normalizeRunAcceptanceCondition(
  input: unknown,
): RunAcceptanceCondition | undefined {
  if (input === undefined || input === null) return undefined;
  if (!isRecord(input)) {
    throw new RunValidationError('acceptance must be an object.', 'RUN_ACCEPTANCE_INVALID');
  }
  const rawRequirements = input.requiredVerifications ?? input.required_verifications;
  if (!Array.isArray(rawRequirements) || rawRequirements.length === 0) {
    throw new RunValidationError(
      'acceptance.required_verifications must be a non-empty array.',
      'RUN_ACCEPTANCE_INVALID',
    );
  }
  if (rawRequirements.length > MAX_ACCEPTANCE_REQUIREMENTS) {
    throw new RunValidationError(
      `acceptance.required_verifications must contain at most ${MAX_ACCEPTANCE_REQUIREMENTS} entries.`,
      'RUN_ACCEPTANCE_INVALID',
    );
  }
  const byKind = new Map<string, boolean>();
  for (const entry of rawRequirements) {
    const { kind, requireArtifact } = normalizeAcceptanceRequirement(entry);
    byKind.set(kind, (byKind.get(kind) ?? false) || requireArtifact);
  }
  return {
    requiredVerifications: [...byKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([kind, requireArtifact]) => ({ kind, requireArtifact })),
  };
}

function normalizeAcceptanceRequirement(
  entry: unknown,
): { readonly kind: string; readonly requireArtifact: boolean } {
  if (!isRecord(entry)) {
    throw new RunValidationError(
      'Each acceptance requirement must be an object.',
      'RUN_ACCEPTANCE_INVALID',
    );
  }
  const kind = typeof entry.kind === 'string' ? entry.kind.trim() : '';
  if (!kind || kind.length > MAX_KIND_LENGTH) {
    throw new RunValidationError(
      `acceptance requirement kind must contain 1 to ${MAX_KIND_LENGTH} characters.`,
      'RUN_ACCEPTANCE_INVALID',
    );
  }
  const rawRequireArtifact = entry.requireArtifact ?? entry.require_artifact;
  if (rawRequireArtifact !== undefined && typeof rawRequireArtifact !== 'boolean') {
    throw new RunValidationError(
      'acceptance requirement require_artifact must be a boolean.',
      'RUN_ACCEPTANCE_INVALID',
    );
  }
  return { kind, requireArtifact: rawRequireArtifact ?? true };
}

export function evaluateRunCompletionAcceptance(input: {
  readonly db: DatabaseSync;
  readonly runId: RunId;
  readonly workspaceId: string | null;
  readonly completionPayload: RunEventPayload | undefined;
  readonly verifyArtifactBlob?: (sha256: string) => boolean;
}): RunAcceptanceEvidence {
  const condition = loadDeclaredAcceptance(input.db, input.runId);
  if (!condition) return { status: 'not_declared' };
  if (!input.workspaceId) {
    throw acceptanceConflict(
      input.runId,
      'Acceptance requires a Workspace, but the Run has no Workspace binding.',
    );
  }
  const captured = resolveCapturedWorkspace(input);
  const verifications: VerifiedRunAcceptance['verifications'][number][] = [];
  for (const requirement of condition.requiredVerifications) {
    const verification = loadLatestVerification(
      input.db,
      input.runId,
      requirement.kind,
    );
    if (!verification || verification.status !== 'passed') {
      throw acceptanceConflict(
        input.runId,
        `Required verification kind "${requirement.kind}" has not passed for this Run.`,
      );
    }
    if (
      verification.workspace_id !== input.workspaceId
      || verification.manifest_digest !== captured.manifestDigest
    ) {
      throw acceptanceConflict(
        input.runId,
        `Workspace changed after verification "${requirement.kind}"; renewed verification is required.`,
      );
    }
    const artifactIds = listVerifiedArtifactIds(
      input.db,
      input.runId,
      verification,
      requirement.requireArtifact,
      input.verifyArtifactBlob,
    );
    if (requirement.requireArtifact && artifactIds.length === 0) {
      throw acceptanceConflict(
        input.runId,
        `Verification kind "${requirement.kind}" has no immutable artifact bound to its Workspace version.`,
      );
    }
    verifications.push({
      id: verification.id,
      kind: verification.kind,
      workspaceVersionId: verification.workspace_version_id,
      workspaceId: verification.workspace_id,
      manifestDigest: verification.manifest_digest,
      artifactIds,
    });
  }
  return {
    status: 'passed',
    workspaceVersionId: captured.id,
    manifestDigest: captured.manifestDigest,
    verifications,
  };
}

function loadDeclaredAcceptance(
  db: DatabaseSync,
  runId: RunId,
): RunAcceptanceCondition | undefined {
  const row = db.prepare(`
    SELECT payload_json
    FROM thread_submissions
    WHERE run_id = ?
    LIMIT 1
  `).get(runId) as { payload_json: string } | undefined;
  if (!row) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new ExecutionSchemaError('Run submission payload JSON is malformed.');
  }
  if (!isRecord(payload)) return undefined;
  const raw = payload.acceptance ?? payload.acceptanceCondition;
  if (raw === undefined || raw === null) return undefined;
  try {
    return normalizeRunAcceptanceCondition(raw);
  } catch (error) {
    throw new ExecutionSchemaError(
      error instanceof Error
        ? `Stored Run acceptance condition is invalid: ${error.message}`
        : 'Stored Run acceptance condition is invalid.',
    );
  }
}

function resolveCapturedWorkspace(input: {
  readonly db: DatabaseSync;
  readonly runId: RunId;
  readonly workspaceId: string | null;
  readonly completionPayload: RunEventPayload | undefined;
}): CapturedWorkspace {
  const evidence = input.completionPayload?.workspaceEvidence;
  if (!isRecord(evidence) || evidence.state !== 'captured') {
    throw acceptanceConflict(
      input.runId,
      'Acceptance requires a captured Workspace version at completion.',
    );
  }
  const versionId = typeof evidence.workspaceVersionId === 'string'
    ? evidence.workspaceVersionId.trim()
    : '';
  const manifestDigest = typeof evidence.manifestDigest === 'string'
    ? evidence.manifestDigest.trim()
    : '';
  if (!versionId || !manifestDigest) {
    throw acceptanceConflict(
      input.runId,
      'Completion Workspace evidence is missing its version or manifest digest.',
    );
  }
  const row = input.db.prepare(`
    SELECT id, workspace_id, manifest_digest, run_id
    FROM workspace_versions
    WHERE id = ?
  `).get(versionId) as {
    id: string;
    workspace_id: string;
    manifest_digest: string;
    run_id: string | null;
  } | undefined;
  if (
    !row
    || row.run_id !== input.runId
    || row.workspace_id !== input.workspaceId
    || row.manifest_digest !== manifestDigest
  ) {
    throw acceptanceConflict(
      input.runId,
      'Completion Workspace evidence is missing or does not belong to this Run.',
    );
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    manifestDigest: row.manifest_digest,
  };
}

function loadLatestVerification(
  db: DatabaseSync,
  runId: RunId,
  kind: string,
): VerificationRow | undefined {
  return db.prepare(`
    SELECT id, workspace_version_id, workspace_id, manifest_digest, run_id,
           kind, status, artifact_id
    FROM workspace_verifications
    WHERE run_id = ? AND kind = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(runId, kind) as VerificationRow | undefined;
}

function listVerifiedArtifactIds(
  db: DatabaseSync,
  runId: RunId,
  verification: VerificationRow,
  requireArtifact: boolean,
  verifyArtifactBlob: ((sha256: string) => boolean) | undefined,
): string[] {
  const ids = new Set<string>();
  const rows = db.prepare(`
    SELECT registration.artifact_id, artifact.sha256
    FROM artifact_registrations registration
    JOIN artifacts artifact ON artifact.id = registration.artifact_id
    WHERE registration.workspace_version_id = ?
      AND registration.workspace_id = ?
    ORDER BY registration.created_at ASC, registration.rowid ASC
  `).all(
    verification.workspace_version_id,
    verification.workspace_id,
  ) as Array<{ artifact_id: string; sha256: string }>;
  for (const row of rows) {
    if (!verifyArtifactBlob) {
      throw acceptanceConflict(
        runId,
        `Verification ${verification.id} artifact ${row.artifact_id} cannot be integrity-verified because no artifact store is available.`,
      );
    }
    let intact = false;
    try {
      intact = verifyArtifactBlob(row.sha256);
    } catch {
      intact = false;
    }
    if (!intact) {
      throw acceptanceConflict(
        runId,
        `Verification ${verification.id} artifact ${row.artifact_id} failed stored blob integrity verification.`,
      );
    }
    ids.add(row.artifact_id);
  }
  if (verification.artifact_id) {
    if (!ids.has(verification.artifact_id)) {
      throw acceptanceConflict(
        runId,
        `Verification ${verification.id} cites an artifact not bound to its immutable Workspace version.`,
      );
    }
    ids.add(verification.artifact_id);
  }
  if (!requireArtifact && ids.size === 0) return [];
  return [...ids];
}

function acceptanceConflict(runId: RunId, message: string): RunConflictError {
  return new RunConflictError(
    'RUN_ACCEPTANCE_NOT_SATISFIED',
    `Run ${runId} cannot complete: ${message}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
