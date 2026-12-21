import type { DeliveryRecord } from '@cc/superai-contracts';
import type { WorkspaceEvidenceService } from './workspace-evidence-service.js';

export interface DeliveryEvidenceCheckResult {
  readonly valid: boolean;
  readonly reason?: string;
  readonly renewedVerificationRequired?: boolean;
}

export type DeliveryEvidenceCheck = (
  record: DeliveryRecord,
) => Promise<DeliveryEvidenceCheckResult> | DeliveryEvidenceCheckResult;

export function createWorkspaceEvidenceDeliveryCheck(
  evidence: WorkspaceEvidenceService,
): DeliveryEvidenceCheck {
  return async (record) => {
    const binding = record.evidence;
    if (!binding) return { valid: true };
    try {
      const result = await evidence.checkDeliveryEvidence({
        workspaceId: record.workspaceId,
        verificationId: binding.verificationId,
        ...(binding.artifactIds !== undefined
          ? { deliveryArtifactIds: binding.artifactIds }
          : {}),
      });
      const bindingError = validateBinding(record, result);
      if (bindingError) return invalidBinding(bindingError);
      if (!result.deliveryAllowed) {
        return {
          valid: false,
          renewedVerificationRequired: result.renewedVerificationRequired,
          reason: `Workspace evidence is ${result.state} (${result.reason}); renewed verification is required before delivery.`,
        };
      }
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        renewedVerificationRequired: true,
        reason: `Workspace evidence validation failed: ${boundedError(error)}`,
      };
    }
  };
}

function validateBinding(
  record: DeliveryRecord,
  result: Awaited<ReturnType<WorkspaceEvidenceService['checkDeliveryEvidence']>>,
): string | undefined {
  const binding = record.evidence;
  if (!binding) return undefined;
  if (result.state === 'missing') return `Workspace evidence is missing (${result.reason}).`;
  if (binding.workspaceVersionId
    && result.verification?.workspaceVersionId !== binding.workspaceVersionId) {
    return 'Delivery workspace version does not match the cited verification.';
  }
  if (!binding.artifactIds || binding.artifactIds.length === 0) {
    return result.state === 'stale'
      ? 'Workspace evidence is stale; delivery must explicitly include pinned artifacts or renewed verification is required.'
      : undefined;
  }
  const pinned = new Set(result.pinnedArtifactIds);
  const missing = binding.artifactIds.find((artifact) => !pinned.has(artifact));
  return missing ? `Delivery cites an unpinned workspace artifact (${missing}).` : undefined;
}

function invalidBinding(reason: string): DeliveryEvidenceCheckResult {
  return { valid: false, renewedVerificationRequired: true, reason };
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}
