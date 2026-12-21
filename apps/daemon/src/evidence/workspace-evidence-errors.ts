import type { WorkspaceDeliveryEvidenceResult } from '@cc/superai-contracts';

export class WorkspaceEvidenceValidationError extends Error {
  readonly code = 'WORKSPACE_EVIDENCE_VALIDATION_ERROR';
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEvidenceValidationError';
  }
}

export class WorkspaceEvidenceConflictError extends Error {
  readonly code = 'WORKSPACE_EVIDENCE_CONFLICT';
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEvidenceConflictError';
  }
}

export class WorkspaceEvidenceIntegrityError extends Error {
  readonly code = 'WORKSPACE_EVIDENCE_INTEGRITY_ERROR';
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEvidenceIntegrityError';
  }
}

export class WorkspaceEvidenceSchemaError extends Error {
  readonly code = 'WORKSPACE_EVIDENCE_SCHEMA_ERROR';
  readonly statusCode = 500;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceEvidenceSchemaError';
  }
}

export class WorkspaceManifestLimitError extends Error {
  readonly code = 'WORKSPACE_MANIFEST_LIMIT_EXCEEDED';

  constructor(
    readonly limitType: 'entries' | 'bytes',
    readonly limit: number,
    readonly actual: number,
  ) {
    super(
      limitType === 'entries'
        ? `Workspace manifest exceeds the ${limit}-entry limit.`
        : `Workspace manifest exceeds the ${limit}-byte limit.`,
    );
    this.name = 'WorkspaceManifestLimitError';
  }
}

export class ArtifactLimitError extends Error {
  readonly code = 'ARTIFACT_LIMIT_EXCEEDED';

  constructor(readonly limit: number, readonly actual: number) {
    super(`Artifact exceeds the ${limit}-byte limit.`);
    this.name = 'ArtifactLimitError';
  }
}

export class WorkspaceEvidenceLimitError extends Error {
  readonly code = 'WORKSPACE_EVIDENCE_LIMIT_EXCEEDED';
  readonly statusCode = 429;

  constructor(
    readonly limitName: 'maxArtifactsPerRun',
    readonly limit: number,
    readonly actual: number,
  ) {
    super(`${limitName} limit of ${limit} exceeded for the run.`);
    this.name = 'WorkspaceEvidenceLimitError';
  }
}

export class WorkspaceVerificationRequiredError extends Error {
  readonly code = 'WORKSPACE_VERIFICATION_REQUIRED';
  readonly statusCode = 409;

  constructor(readonly result: WorkspaceDeliveryEvidenceResult) {
    super(
      `Workspace verification ${result.verificationId} does not satisfy the current-verification requirement (${result.state}/${result.reason}).`,
    );
    this.name = 'WorkspaceVerificationRequiredError';
  }
}
