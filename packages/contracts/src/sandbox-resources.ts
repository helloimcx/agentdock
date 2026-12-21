import type { PrincipalId, RunId, SandboxResourceId } from './execution.js';

export const SANDBOX_RESOURCE_STATES = [
  'requested',
  'provisioning',
  'ready',
  'draining',
  'stopped',
  'deleted',
  'failed',
  'unknown',
] as const;

export type SandboxResourceState = (typeof SANDBOX_RESOURCE_STATES)[number];

export interface SandboxBinding {
  readonly runId?: RunId;
  readonly threadId?: string;
  readonly workspaceId?: string;
  readonly principalId?: PrincipalId;
}

export interface SandboxProviderIdentity {
  readonly providerId: string;
  readonly instanceIdentity: string;
  readonly displayName?: string;
}

export interface SandboxProviderCapabilities {
  readonly lookupByResourceId: boolean;
  /**
   * True only when the provider guarantees a completed lookup observes every
   * prior accepted create. When false, a missing lookup result cannot justify
   * a second create after an ambiguous response.
   */
  readonly strongLookupConsistency: boolean;
  /**
   * True only when a destroy response itself proves runtime/resource deletion.
   * Async providers such as OpenSandbox return false and require observation.
   */
  readonly confirmedDestroy: boolean;
  readonly detectsProviderReplacement: boolean;
}

export interface SandboxResource {
  readonly id: SandboxResourceId;
  readonly providerId: string;
  readonly providerIdentity?: string;
  readonly provisionProfileDigest: string;
  readonly binding: SandboxBinding;
  readonly providerResourceId?: string;
  readonly desiredState: SandboxResourceState;
  readonly observedState: SandboxResourceState;
  readonly lifecycleEpoch: number;
  readonly claimOwner?: string;
  readonly leaseExpiresAt?: string;
  readonly healthObservedAt?: string;
  readonly capacityReserved: boolean;
  readonly tombstone: boolean;
  readonly createAttemptedAt?: string;
  readonly destroyRequestedAt?: string;
  readonly destroyAttemptedAt?: string;
  readonly destroyConfirmedAt?: string;
  readonly lastErrorCode?: string;
  readonly lastErrorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt?: string;
}

export interface SandboxResourceFence {
  readonly resourceId: SandboxResourceId;
  readonly owner: string;
  readonly epoch: number;
}

export interface SandboxIntent {
  readonly resourceId: SandboxResourceId;
  readonly providerId: string;
  readonly provisionProfileDigest: string;
  readonly binding: SandboxBinding;
  readonly createRequest: unknown;
}

export interface ObservedSandbox {
  readonly providerResourceId: string;
  readonly identity: SandboxProviderIdentity;
  /**
   * False when a provider that stamps a durable instance marker could not find
   * that marker on the observed resource. Controllers must fail closed instead
   * of treating the active provider configuration as proof of identity.
   */
  readonly identityMarkerPresent?: boolean;
  readonly state: SandboxResourceState;
  readonly provisionProfileDigest?: string;
  readonly observedAt?: string;
  readonly raw?: Record<string, unknown>;
}

export interface SandboxDestroyObservation {
  readonly outcome:
    | 'confirmed_deleted'
    | 'accepted_unconfirmed'
    | 'already_absent_unconfirmed'
    | 'rejected'
    | 'unknown';
  readonly acknowledged: boolean;
  readonly confirmed: boolean;
  readonly observedState: SandboxResourceState;
  readonly providerResourceId?: string;
  readonly reason?: string;
}

export interface SandboxProvider {
  identity(): Promise<SandboxProviderIdentity>;
  capabilities(): Promise<SandboxProviderCapabilities>;
  findByResourceId(resourceId: SandboxResourceId): Promise<ObservedSandbox | null>;
  create(intent: SandboxIntent): Promise<ObservedSandbox>;
  observe(providerResourceId: string): Promise<ObservedSandbox | null>;
  destroy(providerResourceId: string): Promise<SandboxDestroyObservation>;
  /**
   * Reconciles an already-persisted destroy attempt after a lost response or
   * restart. Providers must only return `confirmed_deleted` when observation
   * proves termination or absence for the exact provider resource.
   */
  confirmDestroyed?(providerResourceId: string): Promise<SandboxDestroyObservation>;
}

export interface SandboxBlockers {
  readonly activeOperationIds: readonly string[];
  readonly cancellationUnconfirmed: boolean;
}
