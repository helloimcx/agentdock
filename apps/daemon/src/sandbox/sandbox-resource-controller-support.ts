import type {
  ObservedSandbox,
  SandboxBlockers,
  SandboxIntent,
  SandboxProviderCapabilities,
  SandboxProviderIdentity,
  SandboxResource,
} from '@cc/superai-contracts';
import { formatSafeError } from '../kernel/local-core-errors.js';
import { SandboxResourceValidationError } from './sandbox-resource-errors.js';

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const MAX_LEASE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_CLAIM_POLL_INTERVAL_MS = 25;
export const MAX_CLAIM_WAIT_MS = 24 * 60 * 60 * 1000;

const PARKED_MISMATCH_CODES = new Set([
  'SANDBOX_PROVIDER_ID_MISMATCH',
  'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
  'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
  'SANDBOX_PROFILE_MISMATCH',
  'SANDBOX_PROFILE_UNVERIFIED',
]);

export type ProviderContext =
  | {
    readonly available: true;
    readonly identity: SandboxProviderIdentity;
    readonly capabilities: SandboxProviderCapabilities;
  }
  | {
    readonly available: false;
    readonly resource: SandboxResource;
  };

export interface ObservationMismatch {
  readonly code: string;
  readonly message: string;
}

export function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SandboxResourceValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function validateIntent(intent: SandboxIntent): SandboxIntent {
  if (!intent || typeof intent !== 'object') {
    throw new SandboxResourceValidationError('intent must be an object.');
  }
  requireText(intent.resourceId, 'intent.resourceId');
  requireText(intent.providerId, 'intent.providerId');
  if (!/^[a-f0-9]{64}$/.test(intent.provisionProfileDigest)) {
    throw new SandboxResourceValidationError(
      'intent.provisionProfileDigest must be a lowercase SHA-256 hex digest.',
    );
  }
  if (!intent.binding || typeof intent.binding !== 'object') {
    throw new SandboxResourceValidationError('intent.binding must be an object.');
  }
  return intent;
}

export function requireLeaseTtl(value: number | undefined, fallback: number): number {
  const ttl = value ?? fallback;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_LEASE_TTL_MS) {
    throw new SandboxResourceValidationError(
      `leaseTtlMs must be an integer between 1 and ${MAX_LEASE_TTL_MS}.`,
    );
  }
  return ttl;
}

export function requireClaimWait(value: number | undefined): number {
  const wait = value ?? 0;
  if (!Number.isSafeInteger(wait) || wait < 0 || wait > MAX_CLAIM_WAIT_MS) {
    throw new SandboxResourceValidationError(
      `waitTimeoutMs must be an integer between 0 and ${MAX_CLAIM_WAIT_MS}.`,
    );
  }
  return wait;
}

export function requireClaimPollInterval(value: number | undefined): number {
  const interval = value ?? DEFAULT_CLAIM_POLL_INTERVAL_MS;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 10_000) {
    throw new SandboxResourceValidationError(
      'claimPollIntervalMs must be an integer between 1 and 10000.',
    );
  }
  return interval;
}

export function errorMessage(error: unknown): string {
  return formatSafeError(error).slice(0, 1000);
}

export function blockerMessage(blockers: SandboxBlockers): string {
  const operations = blockers.activeOperationIds.length > 0
    ? `active or unknown operations: ${blockers.activeOperationIds.join(', ')}`
    : '';
  const cancellation = blockers.cancellationUnconfirmed ? 'cancellation is unconfirmed' : '';
  return `Destroy is blocked because ${[operations, cancellation].filter(Boolean).join('; ')}.`;
}

export function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function isParkedMismatch(resource: SandboxResource): boolean {
  return Boolean(resource.lastErrorCode && PARKED_MISMATCH_CODES.has(resource.lastErrorCode));
}

export function observationMismatch(
  resource: SandboxResource,
  context: ProviderContext & { available: true },
  observed: ObservedSandbox,
): ObservationMismatch | null {
  if (!observed.providerResourceId || typeof observed.providerResourceId !== 'string') {
    return {
      code: 'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
      message: 'Provider observation did not include a provider resource id.',
    };
  }
  const identityMismatch = observationIdentityMismatch(
    resource,
    context,
    observed,
    'Observed provider',
  );
  if (identityMismatch) return identityMismatch;
  if (resource.providerResourceId
    && observed.providerResourceId !== resource.providerResourceId) {
    return {
      code: 'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
      message: `Observed provider resource ${observed.providerResourceId} does not match durable binding ${resource.providerResourceId}.`,
    };
  }
  if (!observed.provisionProfileDigest) {
    return {
      code: 'SANDBOX_PROFILE_UNVERIFIED',
      message: 'Provider observation did not include a provision profile digest.',
    };
  }
  if (observed.provisionProfileDigest !== resource.provisionProfileDigest) {
    return {
      code: 'SANDBOX_PROFILE_MISMATCH',
      message: 'Observed provision profile digest does not match the durable intent.',
    };
  }
  return null;
}

export function createResponseMismatch(
  resource: SandboxResource,
  context: ProviderContext & { available: true },
  observed: ObservedSandbox,
): ObservationMismatch | null {
  const identityMismatch = observationIdentityMismatch(
    resource,
    context,
    observed,
    'Provider create response',
  );
  if (identityMismatch) return identityMismatch;
  if (observed.provisionProfileDigest
    && observed.provisionProfileDigest !== resource.provisionProfileDigest) {
    return {
      code: 'SANDBOX_PROFILE_MISMATCH',
      message: 'Provider create response profile digest does not match the durable intent.',
    };
  }
  return null;
}

function observationIdentityMismatch(
  resource: SandboxResource,
  context: ProviderContext & { available: true },
  observed: ObservedSandbox,
  source: string,
): ObservationMismatch | null {
  if (observed.identityMarkerPresent === false) {
    return {
      code: 'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
      message: `${source} did not include the managed provider instance marker; refusing to adopt or delete it.`,
    };
  }
  if (!observed.identity || typeof observed.identity.instanceIdentity !== 'string'
    || !observed.identity.instanceIdentity.trim()) {
    return {
      code: 'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
      message: `${source} did not include a provider instance identity.`,
    };
  }
  if (observed.identity.providerId !== resource.providerId) {
    return {
      code: 'SANDBOX_PROVIDER_ID_MISMATCH',
      message: `${source} provider ${observed.identity.providerId} does not match durable provider ${resource.providerId}.`,
    };
  }
  if (observed.identity.instanceIdentity !== context.identity.instanceIdentity) {
    return {
      code: 'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
      message: `${source} instance ${observed.identity.instanceIdentity} does not match the controller provider context.`,
    };
  }
  if (resource.providerIdentity
    && observed.identity.instanceIdentity !== resource.providerIdentity) {
    return {
      code: 'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
      message: `${source} instance ${observed.identity.instanceIdentity} does not match durable identity ${resource.providerIdentity}.`,
    };
  }
  return null;
}
