import { normalizeAgentMode } from '../acp/local-core-slash-commands.js';
import { RequestValidationError } from './request-validation.js';

export type ExternalPermissionMode =
  | 'plan'
  | 'default'
  | 'acceptEdits'
  | 'auto'
  | 'dontAsk'
  | 'bypassPermissions';

const PERMISSION_RANK: Record<ExternalPermissionMode, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  dontAsk: 4,
  bypassPermissions: 5,
};

const DEFAULT_EXTERNAL_PERMISSION_POLICY: ExternalPermissionMode = 'default';

export class ExternalPermissionPolicyError extends Error {
  readonly status = 403;
  readonly code = 'permission_policy_denied';

  constructor(message: string) {
    super(message);
    this.name = 'ExternalPermissionPolicyError';
  }
}

function getExternalPermissionPolicy(env: NodeJS.ProcessEnv = process.env): ExternalPermissionMode {
  const raw = String(env.AGENTDOCK_EXTERNAL_PERMISSION_POLICY || '').trim();
  if (!raw) {
    return DEFAULT_EXTERNAL_PERMISSION_POLICY;
  }
  const normalized = normalizeAgentMode(raw);
  if (!normalized || !(normalized in PERMISSION_RANK)) {
    return DEFAULT_EXTERNAL_PERMISSION_POLICY;
  }
  return normalized as ExternalPermissionMode;
}

export function resolveExternalPermissionMode(
  requested: string | undefined,
  policy: ExternalPermissionMode = getExternalPermissionPolicy(),
): ExternalPermissionMode {
  const raw = String(requested || '').trim();
  if (!raw) {
    return policy;
  }
  const normalized = normalizeAgentMode(raw);
  if (!normalized || !(normalized in PERMISSION_RANK)) {
    throw new RequestValidationError(
      `Unknown permission_mode "${raw}". Allowed modes: plan, default, acceptEdits, auto, dontAsk, bypassPermissions.`,
    );
  }
  const mode = normalized as ExternalPermissionMode;
  if (PERMISSION_RANK[mode] > PERMISSION_RANK[policy]) {
    throw new ExternalPermissionPolicyError(
      `Requested permission_mode "${mode}" exceeds the server external permission policy "${policy}".`,
    );
  }
  return mode;
}
