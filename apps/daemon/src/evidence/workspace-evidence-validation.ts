import type { WorkspaceVerificationStatus } from '@cc/superai-contracts';
import { WorkspaceEvidenceValidationError } from './workspace-evidence-errors.js';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const VERIFICATION_STATUSES: readonly WorkspaceVerificationStatus[] = [
  'passed',
  'failed',
  'inconclusive',
  'unknown',
];

export function requireNonEmptyText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new WorkspaceEvidenceValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function optionalNonEmptyText(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireNonEmptyText(value, label);
}

export function requireSha256Digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new WorkspaceEvidenceValidationError(
      `${label} must be a lowercase 64-character SHA-256 hex digest.`,
    );
  }
  return value;
}

export function optionalSha256Digest(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireSha256Digest(value, label);
}

export function requireNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkspaceEvidenceValidationError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

export function requireTimestamp(value: unknown, label: string): string {
  const text = requireNonEmptyText(value, label);
  if (!Number.isFinite(Date.parse(text))) {
    throw new WorkspaceEvidenceValidationError(`${label} must be an ISO-8601 timestamp.`);
  }
  return text;
}

export function requireSafeOriginalName(value: unknown, label = 'originalName'): string {
  const text = requireNonEmptyText(value, label);
  if (
    text === '.'
    || text === '..'
    || text.includes('/')
    || text.includes('\\')
    || CONTROL_CHARACTER_PATTERN.test(text)
    || text.length > 255
  ) {
    throw new WorkspaceEvidenceValidationError(`${label} must be a single safe filename.`);
  }
  return text;
}

export function requireVerificationStatus(
  value: unknown,
  label = 'status',
): WorkspaceVerificationStatus {
  if (!VERIFICATION_STATUSES.includes(value as WorkspaceVerificationStatus)) {
    throw new WorkspaceEvidenceValidationError(
      `${label} must be one of: ${VERIFICATION_STATUSES.join(', ')}.`,
    );
  }
  return value as WorkspaceVerificationStatus;
}
