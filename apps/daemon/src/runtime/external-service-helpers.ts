import { createHash } from 'node:crypto';
import type { ExternalRunCreateInput } from '@cc/superai-contracts';
import { normalizeRunAcceptanceCondition } from '../execution/run-acceptance.js';
import { isLocalSubmissionCommand } from '../thread/thread-slash-command-dispatcher.js';
import type { resolveExternalPermissionMode } from './external-permission-policy.js';
import { RequestValidationError } from './request-validation.js';

export function assertExternalPromptPresent(prompt: string): void {
  if (!String(prompt || '').trim()) throw new Error('prompt is required.');
}

export function externalRequestCoordinates(
  input: ExternalRunCreateInput,
  userKey: string,
): { requestId: string | undefined; externalThreadId: string | undefined } {
  const requestId = input.request_id
    ? `external:${createHash('sha256').update(JSON.stringify([
        userKey,
        input.external_project_id,
        input.external_thread_id,
        input.request_id,
      ])).digest('hex')}`
    : undefined;
  const externalThreadId = input.external_thread_id
    || (input.request_id ? `request:${input.request_id}` : undefined);
  return { requestId, externalThreadId };
}

export function assertManagedExternalPromptAllowed(prompt: string): void {
  if (isLocalSubmissionCommand(prompt)) {
    throw new RequestValidationError(
      'Local slash commands are not supported by the managed external execution route.',
    );
  }
}

export function normalizeExternalId(value: string | undefined, label: string) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }
  return normalized;
}

export function normalizeExternalSegment(value: string | undefined, fallback: string) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || fallback;
}

export function externalWorkspaceId(userId: string, externalProjectId: string) {
  const base = [
    'external',
    normalizeExternalSegment(userId, 'user'),
    normalizeExternalSegment(externalProjectId, 'project'),
  ].join('-');
  const digest = createHash('sha256')
    .update(`${userId}\0${externalProjectId}`)
    .digest('hex')
    .slice(0, 8);
  return `${base}-${digest}`;
}

export function externalSubmissionIdentity(
  input: ExternalRunCreateInput,
  acceptance = normalizeRunAcceptanceCondition(input.acceptance),
) {
  return {
    prompt: input.prompt,
    provider_id: input.provider_id,
    model: input.model,
    agent_type: input.agent_type,
    permission_mode: input.permission_mode,
    runtime_env: input.runtime_env,
    ...(acceptance ? { acceptance } : {}),
  };
}

export function managedSubmissionPayload(
  input: ExternalRunCreateInput,
  permissionMode: ReturnType<typeof resolveExternalPermissionMode>,
) {
  const acceptance = normalizeRunAcceptanceCondition(input.acceptance);
  return {
    input: {
      displayText: input.prompt,
      contentParts: [{ type: 'text' as const, text: input.prompt }],
    },
    permissionMode,
    isCommand: false,
    resumeOptions: {
      permissionMode,
    },
    requiresRuntimeEnv: Boolean(input.runtime_env && Object.keys(input.runtime_env).length),
    ...(acceptance ? { acceptance } : {}),
  };
}
