import type { RunId, WorkspaceVersionId } from '@cc/superai-contracts';
import type { WorkspaceEvidenceService } from './workspace-evidence-service.js';

export interface ManagedRunWorkspaceCapture {
  readonly state: 'captured' | 'skipped' | 'failed';
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly manifestDigest?: string;
  readonly reason?: string;
}

export async function captureManagedRunWorkspace(input: {
  readonly evidence: WorkspaceEvidenceService;
  readonly workspaceId: string;
  readonly rootPath?: string;
  readonly runId: RunId;
  readonly threadId: string;
}): Promise<ManagedRunWorkspaceCapture> {
  if (!input.rootPath) {
    return { state: 'skipped', reason: 'workspace_root_unavailable' };
  }
  try {
    const version = await input.evidence.captureWorkspaceVersion({
      workspaceId: input.workspaceId,
      rootPath: input.rootPath,
      source: 'managed-run-completion',
      runId: input.runId,
      threadId: input.threadId,
    });
    return {
      state: 'captured',
      workspaceVersionId: version.id,
      manifestDigest: version.manifestDigest,
    };
  } catch (error) {
    return { state: 'failed', reason: boundedError(error) };
  }
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}
