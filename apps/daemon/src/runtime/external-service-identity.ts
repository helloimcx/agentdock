import type {
  ExternalProject,
  ExternalProjectEnsureInput,
  ExternalThread,
} from '@cc/superai-contracts';

export interface ExternalRequestContext {
  readonly principalId: string;
}

export class ExternalPrincipalError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(
    message: string,
    status = 403,
    code = 'external_principal_forbidden',
  ) {
    super(message);
    this.name = 'ExternalPrincipalError';
    this.status = status;
    this.code = code;
  }
}

export class ExternalExecutionModeError extends Error {
  readonly code: string;
  readonly status = 409;

  constructor(message: string, code = 'execution_mode_conflict') {
    super(message);
    this.name = 'ExternalExecutionModeError';
    this.code = code;
  }
}

export function externalLegacyUserIdCompatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(?:1|true|yes)$/i.test(String(env.AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT || '').trim());
}

export function requireExternalPrincipal(context: ExternalRequestContext | undefined): string {
  const principalId = String(context?.principalId || '').trim();
  if (!principalId) {
    throw new ExternalPrincipalError(
      'Authenticated external principal is required.',
      401,
      'external_principal_required',
    );
  }
  return principalId;
}

export function resolveExternalUserKey(input: ExternalProjectEnsureInput, principalId: string): string {
  const requested = String(input.user_id || '').trim();
  if (externalLegacyUserIdCompatEnabled()) {
    return requested || principalId;
  }
  if (requested && requested !== principalId) {
    throw new ExternalPrincipalError(
      'Request user_id is not trusted; omit it, use the authenticated principal, or enable AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT.',
      403,
      'external_user_id_not_trusted',
    );
  }
  return principalId;
}

export function assertExternalProjectAccess(project: ExternalProject, principalId: string): void {
  if (project.principalId === principalId) return;
  if (!project.principalId && externalLegacyUserIdCompatEnabled()) return;
  throw new ExternalPrincipalError(
    'External project belongs to a different authenticated principal.',
    403,
    'external_project_forbidden',
  );
}

export function assertExternalThreadAccess(thread: ExternalThread, principalId: string): void {
  if (thread.principalId === principalId) return;
  if (!thread.principalId && externalLegacyUserIdCompatEnabled()) return;
  throw new ExternalPrincipalError(
    'External run belongs to a different authenticated principal.',
    403,
    'external_run_forbidden',
  );
}
