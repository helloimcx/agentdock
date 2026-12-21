import type { ArtifactId, RunId, WorkspaceVersionId } from '@cc/superai-contracts';
import type { WorkspaceEvidenceService } from '../../evidence/workspace-evidence-service.js';
import type { RouteHandler } from '../server-helpers.js';
import { json, readJsonBody } from '../server-helpers.js';
import { RequestValidationError, validateBody } from '../request-validation.js';

const MAX_EVIDENCE_RESULTS = 100;

export interface EvidenceHandlerDependencies {
  readonly evidence: WorkspaceEvidenceService;
  readonly getWorkspaceRoot: (workspaceId: string) => string | undefined;
  readonly assertRunBinding?: (input: {
    readonly runId: RunId;
    readonly workspaceId: string;
    readonly threadId?: string;
  }) => void | Promise<void>;
}

export function registerEvidenceHandlers(
  map: Map<string, RouteHandler>,
  deps: EvidenceHandlerDependencies,
) {
  registerWorkspaceVersionHandlers(map, deps);
  registerEvidenceArtifactHandlers(map, deps);
  registerVerificationHandlers(map, deps);
}

function registerWorkspaceVersionHandlers(
  map: Map<string, RouteHandler>,
  deps: EvidenceHandlerDependencies,
) {
  map.set('evidence.workspace-versions.list', async (route, _req, res, url) => {
    const workspaceId = requireWorkspaceId(
      (route as { workspaceId?: string }).workspaceId
        || url.searchParams.get('workspace_id')
        || '',
      deps,
    );
    const limit = parseLimit(url.searchParams.get('limit'));
    json(res, 200, deps.evidence.listWorkspaceVersions(workspaceId, limit));
  });

  map.set('evidence.workspace-version.create', async (_route, req, res) => {
    const body = validateBody<{
      workspace_id: string;
      source?: string;
      run_id?: string;
      thread_id?: string;
    }>(await readJsonBody(req, 64 * 1024), {
      workspace_id: { kind: 'string', required: true },
      source: 'string',
      run_id: 'string',
      thread_id: 'string',
    });
    requireWorkspaceId(body.workspace_id, deps);
    const rootPath = requireWorkspaceRoot(body.workspace_id, deps);
    await assertRunBinding(body.run_id, body.workspace_id, body.thread_id, deps);
    const version = await deps.evidence.captureWorkspaceVersion({
      workspaceId: body.workspace_id,
      rootPath,
      source: body.source?.trim() || 'evidence-api',
      ...(body.run_id ? { runId: body.run_id as RunId } : {}),
      ...(body.thread_id ? { threadId: body.thread_id } : {}),
    });
    json(res, 200, version);
  });
}

function registerEvidenceArtifactHandlers(
  map: Map<string, RouteHandler>,
  deps: EvidenceHandlerDependencies,
) {
  map.set('evidence.artifacts.create', async (_route, req, res) => {
    const maxArtifactBytes = deps.evidence.policy.maxArtifactBytes;
    const maxRequestBytes = Math.ceil((maxArtifactBytes * 4) / 3) + 64 * 1024;
    const body = validateBody<{
      workspace_id?: string;
      workspace_version_id?: string;
      run_id?: string;
      thread_id?: string;
      source: string;
      original_name?: string;
      media_type?: string;
      content_base64: string;
    }>(await readJsonBody(req, maxRequestBytes), {
      workspace_id: 'string',
      workspace_version_id: 'string',
      run_id: 'string',
      thread_id: 'string',
      source: { kind: 'string', required: true },
      original_name: 'string',
      media_type: 'string',
      content_base64: { kind: 'string', required: true },
    });
    if (body.workspace_id) requireWorkspaceId(body.workspace_id, deps);
    await assertRunBinding(body.run_id, body.workspace_id, body.thread_id, deps);
    const buffer = decodeBase64(body.content_base64);
    if (buffer.byteLength > maxArtifactBytes) {
      throw new RequestValidationError(
        `Artifact exceeds the configured maximum of ${maxArtifactBytes} bytes.`,
      );
    }
    const registered = await deps.evidence.registerArtifact({
      buffer,
      source: body.source,
      ...(body.workspace_id ? { workspaceId: body.workspace_id } : {}),
      ...(body.workspace_version_id
        ? { workspaceVersionId: body.workspace_version_id as WorkspaceVersionId }
        : {}),
      ...(body.run_id ? { runId: body.run_id as RunId } : {}),
      ...(body.thread_id ? { threadId: body.thread_id } : {}),
      ...(body.original_name ? { originalName: body.original_name } : {}),
      ...(body.media_type ? { mediaType: body.media_type } : {}),
    });
    json(res, 200, registered);
  });

  map.set('evidence.artifact.get', async (route, _req, res, url) => {
    const artifactId = decodeURIComponent((route as { artifactId: string }).artifactId);
    const previewLimit = url.searchParams.get('preview_bytes');
    const result = await deps.evidence.getArtifactEvidence(
      artifactId,
      previewLimit === null ? undefined : parseNonNegativeInteger(previewLimit, 'preview_bytes'),
    );
    if (!result) {
      json(res, 404, null, false, 'Artifact not found.');
      return;
    }
    json(res, 200, result);
  });
}

function registerVerificationHandlers(
  map: Map<string, RouteHandler>,
  deps: EvidenceHandlerDependencies,
) {
  map.set('evidence.verifications.create', async (_route, req, res) => {
    const body = validateBody<{
      workspace_id: string;
      workspace_version_id?: string;
      run_id?: string;
      thread_id?: string;
      kind: string;
      tool_name: string;
      spec_digest?: string;
      status: string;
      artifact_id?: string;
      source?: string;
    }>(await readJsonBody(req, 64 * 1024), {
      workspace_id: { kind: 'string', required: true },
      workspace_version_id: 'string',
      run_id: 'string',
      thread_id: 'string',
      kind: { kind: 'string', required: true },
      tool_name: { kind: 'string', required: true },
      spec_digest: 'string',
      status: {
        kind: 'string',
        required: true,
        allowedValues: ['passed', 'failed', 'inconclusive', 'unknown'],
      },
      artifact_id: 'string',
      source: 'string',
    });
    requireWorkspaceId(body.workspace_id, deps);
    await assertRunBinding(body.run_id, body.workspace_id, body.thread_id, deps);
    const evidence = await deps.evidence.registerVerification({
      workspaceId: body.workspace_id,
      ...(body.workspace_version_id
        ? { workspaceVersionId: body.workspace_version_id as WorkspaceVersionId }
        : {}),
      ...(body.run_id ? { runId: body.run_id as RunId } : {}),
      ...(body.thread_id ? { threadId: body.thread_id } : {}),
      kind: body.kind,
      toolName: body.tool_name,
      ...(body.spec_digest ? { specDigest: body.spec_digest } : {}),
      status: body.status as 'passed' | 'failed' | 'inconclusive' | 'unknown',
      ...(body.artifact_id ? { artifactId: body.artifact_id as ArtifactId } : {}),
      ...(body.source ? { source: body.source } : {}),
    });
    json(res, 200, evidence);
  });

  map.set('evidence.verification.delivery-check', async (route, _req, res, url) => {
    const verificationId = decodeURIComponent((route as { verificationId: string }).verificationId);
    const workspaceId = requireWorkspaceId(url.searchParams.get('workspace_id') || '', deps);
    const rootPath = requireWorkspaceRoot(workspaceId, deps);
    const deliveryArtifactIds = parseDeliveryArtifactIds(url.searchParams);
    const result = await deps.evidence.checkDeliveryEvidence({
      workspaceId,
      verificationId,
      rootPath,
      ...(deliveryArtifactIds !== undefined ? { deliveryArtifactIds } : {}),
    });
    json(res, 200, result);
  });

  map.set('runs.evidence.get', async (route, _req, res) => {
    const runId = decodeURIComponent((route as { runId: string }).runId) as RunId;
    json(res, 200, await deps.evidence.getRunEvidenceSnapshot(runId));
  });
}

function requireWorkspaceId(workspaceId: string, deps: EvidenceHandlerDependencies): string {
  const normalized = String(workspaceId || '').trim();
  if (!normalized) throw new RequestValidationError('workspace_id is required.');
  if (!deps.getWorkspaceRoot(normalized)) {
    throw new RequestValidationError('Workspace does not exist.');
  }
  return normalized;
}

function requireWorkspaceRoot(
  workspaceId: string,
  deps: EvidenceHandlerDependencies,
): string {
  const rootPath = deps.getWorkspaceRoot(workspaceId);
  if (!rootPath) throw new RequestValidationError('Workspace root is unavailable.');
  return rootPath;
}

function parseLimit(raw: string | null): number {
  if (!raw) return 50;
  const value = parseNonNegativeInteger(raw, 'limit');
  if (value < 1 || value > MAX_EVIDENCE_RESULTS) {
    throw new RequestValidationError(`limit must be between 1 and ${MAX_EVIDENCE_RESULTS}.`);
  }
  return value;
}

function parseDeliveryArtifactIds(
  searchParams: URLSearchParams,
): readonly ArtifactId[] | undefined {
  const rawValues = searchParams.getAll('artifact_ids');
  if (rawValues.length === 0) return undefined;
  const artifactIds: ArtifactId[] = [];
  for (const rawValue of rawValues) {
    const values = rawValue.split(',');
    for (const value of values) {
      const normalized = value.trim();
      if (!normalized) {
        throw new RequestValidationError('artifact_ids must contain non-empty artifact IDs.');
      }
      artifactIds.push(normalized as ArtifactId);
    }
  }
  return artifactIds;
}

function parseNonNegativeInteger(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RequestValidationError(`${label} must be a non-negative integer.`);
  }
  return value;
}

function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new RequestValidationError('content_base64 must contain canonical base64.');
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) {
    throw new RequestValidationError('content_base64 must contain canonical base64.');
  }
  return buffer;
}

async function assertRunBinding(
  runId: string | undefined,
  workspaceId: string | undefined,
  threadId: string | undefined,
  deps: EvidenceHandlerDependencies,
): Promise<void> {
  if (!runId) return;
  if (!workspaceId) {
    throw new RequestValidationError('workspace_id is required when run_id is supplied.');
  }
  await deps.assertRunBinding?.({
    runId: runId as RunId,
    workspaceId,
    ...(threadId ? { threadId } : {}),
  });
}
