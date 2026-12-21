import type {
  ObservedSandbox,
  SandboxBlockers,
  SandboxDestroyObservation,
  SandboxIntent,
  SandboxProvider,
  SandboxProviderCapabilities,
  SandboxProviderIdentity,
  SandboxResource,
  SandboxResourceFence,
  SandboxResourceId,
  SandboxResourceState,
} from '@cc/superai-contracts';
import {
  SandboxResourceConflictError,
  SandboxResourceLeaseLostError,
  SandboxResourceNotFoundError,
  SandboxResourceTombstoneError,
  SandboxResourceValidationError,
} from './sandbox-resource-errors.js';
import type {
  ClaimSandboxResourceResult,
  SandboxBindingExclusiveScope,
  SandboxResourceStore,
} from './sandbox-resource-store.js';
import {
  DEFAULT_LEASE_TTL_MS,
  blockerMessage,
  createResponseMismatch,
  delay,
  errorMessage,
  isParkedMismatch,
  observationMismatch,
  requireClaimPollInterval,
  requireClaimWait,
  requireLeaseTtl,
  requireText,
  validateIntent,
  type ProviderContext,
} from './sandbox-resource-controller-support.js';

const PROVIDER_OBSERVABLE_STATES = new Set<SandboxResourceState>([
  'ready', 'provisioning', 'draining', 'stopped', 'failed',
]);
const PREFLIGHT_EXISTING_STATES = new Set<SandboxResourceState>([
  'ready', 'provisioning', 'draining', 'stopped', 'failed',
]);

export interface SandboxResourceControllerOptions {
  readonly store: SandboxResourceStore;
  readonly provider: SandboxProvider;
  readonly defaultLeaseTtlMs?: number;
  readonly claimPollIntervalMs?: number;
}

export interface ProvisionSandboxResourceInput {
  readonly intent: SandboxIntent;
  readonly owner: string;
  readonly leaseTtlMs?: number;
  readonly exclusiveBindingScope?: SandboxBindingExclusiveScope;
}

export interface ClaimSandboxResourceInput {
  readonly resourceId: SandboxResourceId;
  readonly owner: string;
  readonly leaseTtlMs?: number;
}

export interface ProvisionSandboxResourceLeaseInput extends ProvisionSandboxResourceInput {
  readonly waitTimeoutMs?: number;
}

export interface SandboxResourceLease {
  readonly fence: SandboxResourceFence;
  readonly resourceId: SandboxResourceId;
  readonly owner: string;
  reconcile(): Promise<SandboxResource>;
  destroy(): Promise<SandboxResource>;
  release(): Promise<SandboxResource>;
}

export interface ProvisionedSandboxResourceLease {
  readonly resource: SandboxResource;
  readonly lease: SandboxResourceLease;
}

export interface GarbageCollectSandboxesInput {
  readonly owner: string;
  readonly leaseTtlMs?: number;
  readonly apply?: boolean;
}

interface GarbageCollectionSkip {
  readonly resourceId: SandboxResourceId;
  readonly reason: string;
}

export interface GarbageCollectionResult {
  readonly scanned: number;
  readonly candidates: readonly SandboxResourceId[];
  readonly collected: readonly SandboxResource[];
  readonly skipped: readonly GarbageCollectionSkip[];
}

type PreflightResult =
  | { readonly proceed: true }
  | { readonly proceed: false; readonly resource: SandboxResource };

type DestroyAttemptResult =
  | {
    readonly proceed: true;
    readonly resource: SandboxResource;
    readonly providerResourceId: string;
  }
  | { readonly proceed: false; readonly resource: SandboxResource };

export class SandboxResourceController {
  private readonly store: SandboxResourceStore;
  private readonly provider: SandboxProvider;
  private readonly defaultLeaseTtlMs: number;
  private readonly claimPollIntervalMs: number;

  constructor(options: SandboxResourceControllerOptions) {
    if (!options?.store) throw new SandboxResourceValidationError('store is required.');
    if (!options?.provider) throw new SandboxResourceValidationError('provider is required.');
    this.store = options.store;
    this.provider = options.provider;
    this.defaultLeaseTtlMs = requireLeaseTtl(options.defaultLeaseTtlMs, DEFAULT_LEASE_TTL_MS);
    this.claimPollIntervalMs = requireClaimPollInterval(options.claimPollIntervalMs);
  }

  async provision(input: ProvisionSandboxResourceInput): Promise<SandboxResource> {
    const intent = validateIntent(input.intent);
    const owner = requireText(input.owner, 'owner');
    const leaseTtlMs = requireLeaseTtl(input.leaseTtlMs, this.defaultLeaseTtlMs);
    await this.store.createIntent({
      resourceId: intent.resourceId,
      providerId: intent.providerId,
      provisionProfileDigest: intent.provisionProfileDigest,
      binding: intent.binding,
      ...(input.exclusiveBindingScope !== undefined
        ? { exclusiveBindingScope: input.exclusiveBindingScope }
        : {}),
    });
    return this.withClaim(intent.resourceId, owner, leaseTtlMs, (claim) =>
      this.provisionClaimed(claim.fence, claim.resource, intent, true));
  }

  async provisionWithLease(
    input: ProvisionSandboxResourceLeaseInput,
  ): Promise<ProvisionedSandboxResourceLease> {
    const intent = validateIntent(input.intent);
    const owner = requireText(input.owner, 'owner');
    const leaseTtlMs = requireLeaseTtl(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const waitTimeoutMs = requireClaimWait(input.waitTimeoutMs);
    await this.store.createIntent({
      resourceId: intent.resourceId,
      providerId: intent.providerId,
      provisionProfileDigest: intent.provisionProfileDigest,
      binding: intent.binding,
      ...(input.exclusiveBindingScope !== undefined
        ? { exclusiveBindingScope: input.exclusiveBindingScope }
        : {}),
    });
    const claim = await this.claimWithWait(
      intent.resourceId,
      owner,
      leaseTtlMs,
      waitTimeoutMs,
    );
    const stopRenewal = this.startClaimRenewal(claim.fence, leaseTtlMs);
    let resource: SandboxResource;
    try {
      resource = await this.provisionClaimed(claim.fence, claim.resource, intent, true);
    } catch (error) {
      await this.releaseClaimAfterFailure(claim.fence, stopRenewal);
      throw error;
    }
    return {
      resource,
      lease: this.createLease(claim.fence, stopRenewal),
    };
  }

  async reconcile(input: ClaimSandboxResourceInput): Promise<SandboxResource> {
    const resourceId = requireText(input.resourceId, 'resourceId') as SandboxResourceId;
    const owner = requireText(input.owner, 'owner');
    const leaseTtlMs = requireLeaseTtl(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const existing = await this.store.getResource(resourceId);
    if (!existing) throw new SandboxResourceNotFoundError(resourceId);
    if (existing.tombstone) return existing;
    return this.withClaim(resourceId, owner, leaseTtlMs, (claim) =>
      this.reconcileClaimed(claim.fence, claim.resource));
  }

  async destroy(input: ClaimSandboxResourceInput): Promise<SandboxResource> {
    const resourceId = requireText(input.resourceId, 'resourceId') as SandboxResourceId;
    const owner = requireText(input.owner, 'owner');
    const leaseTtlMs = requireLeaseTtl(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const existing = await this.store.getResource(resourceId);
    if (!existing) throw new SandboxResourceNotFoundError(resourceId);
    if (existing.tombstone) return existing;
    return this.withClaim(resourceId, owner, leaseTtlMs, (claim) =>
      this.destroyClaimed(claim.fence, claim.resource));
  }

  async garbageCollect(input: GarbageCollectSandboxesInput): Promise<GarbageCollectionResult> {
    const owner = requireText(input.owner, 'owner');
    const leaseTtlMs = requireLeaseTtl(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const resources = await this.store.listResources({ includeTombstones: true });
    const candidates: SandboxResourceId[] = [];
    const skipped: GarbageCollectionSkip[] = [];
    for (const resource of resources) {
      const reason = await this.gcSkipReason(resource);
      if (reason) skipped.push({ resourceId: resource.id, reason });
      else candidates.push(resource.id);
    }
    const collected: SandboxResource[] = [];
    if (input.apply) {
      for (const candidate of candidates) {
        try {
          const result = await this.destroy({ resourceId: candidate, owner, leaseTtlMs });
          if (result.tombstone) {
            collected.push(result);
          } else {
            skipped.push({
              resourceId: candidate,
              reason: result.lastErrorCode || 'destroy_unconfirmed',
            });
          }
        } catch (error) {
          if (error instanceof SandboxResourceLeaseLostError
            || error instanceof SandboxResourceConflictError) {
            skipped.push({ resourceId: candidate, reason: `gc_race:${error.code}` });
            continue;
          }
          throw error;
        }
      }
    }
    return { scanned: resources.length, candidates, collected, skipped };
  }

  async getResource(resourceId: SandboxResourceId): Promise<SandboxResource | undefined> {
    return this.store.getResource(resourceId);
  }

  private async withClaim(
    resourceId: SandboxResourceId,
    owner: string,
    leaseTtlMs: number,
    work: (claim: ClaimSandboxResourceResult) => Promise<SandboxResource>,
  ): Promise<SandboxResource> {
    const claim = await this.claimWithWait(resourceId, owner, leaseTtlMs, 0);
    const stopRenewal = this.startClaimRenewal(claim.fence, leaseTtlMs);
    let workFailed = false;
    let workError: unknown;
    let result: SandboxResource | undefined;
    try {
      result = await work(claim);
    } catch (error) {
      workFailed = true;
      workError = error;
    }
    try {
      await stopRenewal();
      await this.store.releaseClaim(claim.fence);
    } catch (error) {
      const ignorable = error instanceof SandboxResourceLeaseLostError
        || error instanceof SandboxResourceTombstoneError
        || error instanceof SandboxResourceNotFoundError;
      if (!workFailed && !ignorable) throw error;
    }
    if (workFailed) throw workError;
    return result ? this.requireResource(result.id) : this.requireResource(resourceId);
  }

  private async claimWithWait(
    resourceId: SandboxResourceId,
    owner: string,
    leaseTtlMs: number,
    waitTimeoutMs: number,
  ): Promise<ClaimSandboxResourceResult> {
    const deadline = Date.now() + waitTimeoutMs;
    for (;;) {
      try {
        return await this.store.claimResource({ resourceId, owner, leaseTtlMs });
      } catch (error) {
        if (!(error instanceof SandboxResourceConflictError)
          || error.code !== 'SANDBOX_RESOURCE_CLAIMED') {
          throw error;
        }
        const remainingMs = deadline - Date.now();
        if (waitTimeoutMs <= 0 || remainingMs <= 0) {
          if (waitTimeoutMs > 0) {
            throw new SandboxResourceConflictError(
              'SANDBOX_RESOURCE_CLAIM_TIMEOUT',
              `Timed out waiting ${waitTimeoutMs}ms for sandbox resource ${resourceId} ownership.`,
            );
          }
          throw error;
        }
        await delay(Math.min(this.claimPollIntervalMs, remainingMs));
      }
    }
  }

  private createLease(
    fence: SandboxResourceFence,
    stopRenewal: () => Promise<void>,
  ): SandboxResourceLease {
    let released = false;
    let releasePromise: Promise<SandboxResource> | undefined;
    const assertActive = () => {
      if (released) throw new SandboxResourceLeaseLostError('lease_released');
    };
    return {
      fence,
      resourceId: fence.resourceId,
      owner: fence.owner,
      reconcile: async () => {
        assertActive();
        return this.reconcileClaimed(
          fence,
          await this.requireResource(fence.resourceId),
        );
      },
      destroy: async () => {
        assertActive();
        return this.destroyClaimed(
          fence,
          await this.requireResource(fence.resourceId),
        );
      },
      release: () => {
        if (releasePromise) return releasePromise;
        released = true;
        releasePromise = (async () => {
          await stopRenewal();
          return this.store.releaseClaim(fence);
        })();
        return releasePromise;
      },
    };
  }

  private async releaseClaimAfterFailure(
    fence: SandboxResourceFence,
    stopRenewal: () => Promise<void>,
  ): Promise<void> {
    try {
      await stopRenewal();
      await this.store.releaseClaim(fence);
    } catch {
      // Preserve the original provisioning error; lease expiry remains the backstop.
    }
  }

  private startClaimRenewal(
    fence: SandboxResourceFence,
    leaseTtlMs: number,
  ): () => Promise<void> {
    const intervalMs = Math.max(10, Math.min(Math.floor(leaseTtlMs / 3), 30_000));
    let stopped = false;
    let renewal: Promise<void> | undefined;
    const renew = () => {
      if (stopped || renewal) return;
      renewal = this.store.renewClaim(fence, leaseTtlMs)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          renewal = undefined;
        });
    };
    const timer = setInterval(renew, intervalMs);
    timer.unref?.();
    return async () => {
      stopped = true;
      clearInterval(timer);
      await renewal;
    };
  }

  private async provisionClaimed(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    intent: SandboxIntent,
    allowCreate: boolean,
  ): Promise<SandboxResource> {
    if (resource.destroyConfirmedAt) {
      return this.store.finalizeConfirmedDestroy(fence);
    }
    if (resource.desiredState === 'deleted' || resource.destroyRequestedAt) {
      return resource;
    }
    const context = await this.loadProviderContext(fence, resource);
    if (!context.available) return context.resource;
    if (this.isParkedMismatch(resource)) return resource;
    if (resource.providerResourceId) {
      return this.observeProviderResource(fence, resource, context, resource.providerResourceId);
    }
    if (resource.createAttemptedAt) {
      return this.recoverAmbiguousCreate(fence, resource, context, allowCreate, intent);
    }
    if (!allowCreate) return resource;
    return this.createProviderResource(fence, resource, context, intent);
  }

  private async reconcileClaimed(
    fence: SandboxResourceFence,
    resource: SandboxResource,
  ): Promise<SandboxResource> {
    if (resource.destroyConfirmedAt) {
      return this.store.finalizeConfirmedDestroy(fence);
    }
    const context = await this.loadProviderContext(fence, resource);
    if (!context.available) return context.resource;
    if (this.isParkedMismatch(resource)) return resource;
    if (resource.destroyAttemptedAt) {
      return this.reconcileDestroyAttempt(fence, resource, context);
    }
    if (resource.providerResourceId) {
      return this.observeProviderResource(fence, resource, context, resource.providerResourceId);
    }
    if (resource.createAttemptedAt) {
      return this.recoverAmbiguousCreate(fence, resource, context, false);
    }
    return resource;
  }

  private async createProviderResource(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    intent: SandboxIntent,
  ): Promise<SandboxResource> {
    await this.store.beginCreate(fence);
    let created: ObservedSandbox;
    try {
      created = await this.provider.create({
        resourceId: resource.id,
        providerId: resource.providerId,
        provisionProfileDigest: resource.provisionProfileDigest,
        binding: resource.binding,
        createRequest: intent.createRequest,
      });
    } catch (error) {
      const failed = await this.store.markUnknown(
        fence,
        'SANDBOX_CREATE_OUTCOME_UNKNOWN',
        errorMessage(error),
      );
      return this.recoverAmbiguousCreate(fence, failed, context, false, intent);
    }
    return this.recordCreatedProviderResource(fence, resource, context, created);
  }

  private async recordCreatedProviderResource(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    created: ObservedSandbox,
  ): Promise<SandboxResource> {
    const providerResourceId = String(created?.providerResourceId || '').trim();
    if (!providerResourceId) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_CREATE_RESPONSE_INVALID',
        'Provider create response did not include a provider resource id.',
      );
    }
    try {
      await this.store.recordCreateAccepted(fence, providerResourceId);
    } catch (error) {
      if (error instanceof SandboxResourceLeaseLostError) throw error;
      return this.store.markUnknown(
        fence,
        'SANDBOX_CREATE_RESPONSE_INVALID',
        errorMessage(error),
      );
    }
    const latest = await this.requireResource(resource.id);
    const responseMismatch = createResponseMismatch(latest, context, created);
    if (responseMismatch) {
      return this.store.markProviderMismatch(
        fence,
        responseMismatch.code,
        responseMismatch.message,
      );
    }
    return this.observeProviderResource(fence, latest, context, providerResourceId);
  }

  private async recoverAmbiguousCreate(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    allowCreate: boolean,
    intent?: SandboxIntent,
  ): Promise<SandboxResource> {
    if (!context.capabilities.lookupByResourceId) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_LOOKUP_UNSUPPORTED',
        'Provider cannot resolve a sandbox by durable resource id; refusing to repeat create.',
      );
    }
    let found: ObservedSandbox | null;
    try {
      found = await this.provider.findByResourceId(resource.id);
    } catch (error) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_CREATE_LOOKUP_FAILED',
        errorMessage(error),
      );
    }
    if (found) return this.adoptLookupObservation(fence, resource, context, found);
    if (allowCreate && intent
      && context.capabilities.strongLookupConsistency
      && resource.observedState === 'unknown') {
      return this.createProviderResource(fence, resource, context, intent);
    }
    return this.store.markUnknown(
      fence,
      'SANDBOX_CREATE_OUTCOME_UNKNOWN',
      'Provider lookup did not find the sandbox, but a prior create may still have been accepted.',
    );
  }

  private async adoptLookupObservation(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    observed: ObservedSandbox,
  ): Promise<SandboxResource> {
    const mismatch = observationMismatch(resource, context, observed);
    if (mismatch) {
      return this.store.markProviderMismatch(fence, mismatch.code, mismatch.message);
    }
    try {
      await this.store.recordCreateAccepted(fence, observed.providerResourceId);
    } catch (error) {
      if (error instanceof SandboxResourceLeaseLostError) throw error;
      return this.store.markProviderMismatch(
        fence,
        'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
        errorMessage(error),
      );
    }
    const latest = await this.requireResource(resource.id);
    return this.observeProviderResource(fence, latest, context, observed.providerResourceId);
  }

  private async observeProviderResource(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    providerResourceId: string,
  ): Promise<SandboxResource> {
    let observed: ObservedSandbox | null;
    try {
      observed = await this.provider.observe(providerResourceId);
    } catch (error) {
      return this.store.markUnknown(fence, 'SANDBOX_OBSERVATION_FAILED', errorMessage(error));
    }
    if (!observed) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_OBSERVATION_MISSING',
        'Provider observation did not find the bound sandbox; deletion is not treated as confirmed.',
      );
    }
    const latest = await this.requireResource(resource.id);
    const mismatch = observationMismatch(latest, context, observed);
    if (mismatch) {
      return this.store.markProviderMismatch(fence, mismatch.code, mismatch.message);
    }
    if (observed.state === 'deleted') {
      if (resource.desiredState === 'deleted'
        && resource.destroyAttemptedAt
        && context.capabilities.confirmedDestroy) {
        return this.store.markDestroyConfirmed(fence, observed.providerResourceId);
      }
      return this.store.markUnknown(
        fence,
        'SANDBOX_DELETION_UNCONFIRMED',
        'Observation reported deleted, but generic observation is not confirmation of termination.',
      );
    }
    if (!PROVIDER_OBSERVABLE_STATES.has(observed.state)) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_OBSERVATION_UNKNOWN',
        `Provider observation returned ${observed.state}; treating health as unknown.`,
      );
    }
    return this.store.recordObservation(fence, {
      providerResourceId: observed.providerResourceId,
      providerIdentity: observed.identity.instanceIdentity,
      provisionProfileDigest: observed.provisionProfileDigest ?? '',
      observedState: observed.state as 'ready' | 'provisioning' | 'draining' | 'stopped' | 'failed',
    });
  }

  private async destroyClaimed(
    fence: SandboxResourceFence,
    resource: SandboxResource,
  ): Promise<SandboxResource> {
    if (resource.tombstone) return resource;
    if (resource.destroyConfirmedAt) return this.store.finalizeConfirmedDestroy(fence);
    if (!resource.providerResourceId && !resource.createAttemptedAt) {
      return this.destroyUnattemptedResource(fence, resource);
    }
    const context = await this.loadProviderContext(fence, resource);
    if (!context.available) return context.resource;
    if (this.isParkedMismatch(resource)) return resource;
    let current = await this.requireResource(resource.id);
    if (current.destroyAttemptedAt) {
      return this.reconcileDestroyAttempt(fence, current, context);
    }
    const blocked = await this.recordDestroyBlocker(fence, current);
    if (blocked) return blocked;
    current = await this.prepareProviderResourceForDestroy(fence, current, context);
    const attempt = await this.prepareDestroyAttempt(fence, current, context);
    if (!attempt.proceed) return attempt.resource;
    await this.store.markDestroyAttempted(fence);
    let observation: SandboxDestroyObservation;
    try {
      observation = await this.provider.destroy(attempt.providerResourceId);
    } catch (error) {
      return this.store.markDestroyUnknown(
        fence,
        'SANDBOX_DESTROY_OUTCOME_UNKNOWN',
        errorMessage(error),
      );
    }
    return this.applyDestroyObservation(fence, attempt.resource, context, observation);
  }

  private async reconcileDestroyAttempt(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
  ): Promise<SandboxResource> {
    if (resource.destroyConfirmedAt) {
      return this.store.finalizeConfirmedDestroy(fence);
    }
    if (!this.provider.confirmDestroyed || !resource.providerResourceId) {
      return resource;
    }
    let observation: SandboxDestroyObservation;
    try {
      observation = await this.provider.confirmDestroyed(resource.providerResourceId);
    } catch (error) {
      return this.store.markDestroyUnknown(
        fence,
        'SANDBOX_DESTROY_CONFIRMATION_FAILED',
        errorMessage(error),
      );
    }
    if (observation.providerResourceId
      && observation.providerResourceId !== resource.providerResourceId) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
        `Destroy confirmation referenced ${observation.providerResourceId}, not ${resource.providerResourceId}.`,
      );
    }
    if (context.capabilities.confirmedDestroy
      && observation.confirmed
      && observation.outcome === 'confirmed_deleted'
      && observation.observedState === 'deleted') {
      return this.store.markDestroyConfirmed(fence, resource.providerResourceId);
    }
    return this.store.recordError(
      fence,
      'SANDBOX_DESTROY_UNCONFIRMED',
      observation.reason
        ?? 'Provider did not confirm termination of the previously attempted sandbox deletion.',
    );
  }

  private async destroyUnattemptedResource(
    fence: SandboxResourceFence,
    resource: SandboxResource,
  ): Promise<SandboxResource> {
    const blocked = await this.recordDestroyBlocker(fence, resource);
    if (blocked) return blocked;
    await this.store.markDestroyRequested(fence);
    return this.store.confirmUnattemptedDestroy(fence);
  }

  private async prepareDestroyAttempt(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
  ): Promise<DestroyAttemptResult> {
    if (!resource.providerResourceId || resource.desiredState !== 'deleted') {
      return { proceed: false, resource };
    }
    const providerResourceId = resource.providerResourceId;
    const current = await this.requireResource(resource.id);
    if (current.destroyAttemptedAt) return { proceed: false, resource: current };
    const preflight = await this.preflightDestroy(fence, current, context);
    if (!preflight.proceed) return { proceed: false, resource: preflight.resource };
    const blockedAfterPreflight = await this.recordDestroyBlocker(
      fence,
      await this.requireResource(resource.id),
    );
    if (blockedAfterPreflight) return { proceed: false, resource: blockedAfterPreflight };
    return { proceed: true, resource: current, providerResourceId };
  }

  private async prepareProviderResourceForDestroy(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
  ): Promise<SandboxResource> {
    await this.store.markDestroyRequested(fence);
    if (resource.providerResourceId) return this.requireResource(resource.id);
    if (!resource.createAttemptedAt) {
      return this.store.confirmUnattemptedDestroy(fence);
    }
    if (!context.capabilities.lookupByResourceId) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_DESTROY_RESOURCE_UNRESOLVED',
        'Provider cannot resolve a possibly-created sandbox by durable resource id.',
      );
    }
    let found: ObservedSandbox | null;
    try {
      found = await this.provider.findByResourceId(resource.id);
    } catch (error) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_DESTROY_RESOURCE_UNRESOLVED',
        errorMessage(error),
      );
    }
    if (!found) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_DESTROY_RESOURCE_UNRESOLVED',
        'Provider lookup found no sandbox, but prior create outcome is not proven.',
      );
    }
    const latest = await this.requireResource(resource.id);
    const mismatch = observationMismatch(latest, context, found);
    if (mismatch) {
      return this.store.markProviderMismatch(fence, mismatch.code, mismatch.message);
    }
    try {
      await this.store.recordCreateAccepted(fence, found.providerResourceId);
    } catch (error) {
      if (error instanceof SandboxResourceLeaseLostError) throw error;
      return this.store.markUnknown(
        fence,
        'SANDBOX_DESTROY_RESOURCE_UNRESOLVED',
        errorMessage(error),
      );
    }
    return this.requireResource(resource.id);
  }

  private async preflightDestroy(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
  ): Promise<PreflightResult> {
    if (!resource.providerResourceId) {
      return { proceed: false, resource };
    }
    let observed: ObservedSandbox | null;
    try {
      observed = await this.provider.observe(resource.providerResourceId);
    } catch (error) {
      return {
        proceed: false,
        resource: await this.store.markUnknown(
          fence,
          'SANDBOX_DESTROY_PREFLIGHT_FAILED',
          errorMessage(error),
        ),
      };
    }
    if (!observed) {
      return {
        proceed: false,
        resource: await this.store.markUnknown(
          fence,
          'SANDBOX_DESTROY_PREFLIGHT_MISSING',
          'Sandbox was not observed before deletion; deletion remains unresolved.',
        ),
      };
    }
    const mismatch = observationMismatch(resource, context, observed);
    if (mismatch) {
      return {
        proceed: false,
        resource: await this.store.markProviderMismatch(fence, mismatch.code, mismatch.message),
      };
    }
    if (!PREFLIGHT_EXISTING_STATES.has(observed.state)) {
      const code = observed.state === 'deleted'
        ? 'SANDBOX_DELETION_UNCONFIRMED'
        : 'SANDBOX_OBSERVATION_UNKNOWN';
      return {
        proceed: false,
        resource: await this.store.markUnknown(
          fence,
          code,
          `Pre-delete observation returned ${observed.state}; refusing to delete blindly.`,
        ),
      };
    }
    return { proceed: true };
  }

  private async applyDestroyObservation(
    fence: SandboxResourceFence,
    resource: SandboxResource,
    context: ProviderContext & { available: true },
    observation: SandboxDestroyObservation,
  ): Promise<SandboxResource> {
    if (observation.providerResourceId
      && observation.providerResourceId !== resource.providerResourceId) {
      return this.store.markUnknown(
        fence,
        'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
        `Destroy observation referenced ${observation.providerResourceId}, not ${resource.providerResourceId}.`,
      );
    }
    const confirmed = context.capabilities.confirmedDestroy
      && observation.confirmed
      && observation.outcome === 'confirmed_deleted'
      && observation.observedState === 'deleted';
    if (confirmed && resource.providerResourceId) {
      return this.store.markDestroyConfirmed(fence, resource.providerResourceId);
    }
    const observedState = this.unconfirmedDestroyState(observation);
    const reason = this.unconfirmedDestroyReason(observation, context.capabilities);
    return this.store.markDestroyAcceptedUnconfirmed(fence, { observedState, reason });
  }

  private unconfirmedDestroyState(
    observation: SandboxDestroyObservation,
  ): 'draining' | 'stopped' | 'unknown' {
    if (observation.outcome === 'accepted_unconfirmed') {
      if (observation.observedState === 'stopped') return 'stopped';
      if (observation.observedState === 'unknown') return 'unknown';
      return 'draining';
    }
    if (observation.outcome === 'confirmed_deleted' && observation.acknowledged) {
      return 'draining';
    }
    return 'unknown';
  }

  private unconfirmedDestroyReason(
    observation: SandboxDestroyObservation,
    capabilities: SandboxProviderCapabilities,
  ): string {
    if (observation.confirmed && !capabilities.confirmedDestroy) {
      return 'Provider returned a deletion claim, but its declared capabilities do not support confirmed destroy.';
    }
    return observation.reason
      ?? 'Provider destroy response does not prove runtime termination; capacity remains reserved.';
  }

  private async loadProviderContext(
    fence: SandboxResourceFence,
    resource: SandboxResource,
  ): Promise<ProviderContext> {
    let identity: SandboxProviderIdentity;
    try {
      identity = await this.provider.identity();
    } catch (error) {
      return {
        available: false,
        resource: await this.store.markUnknown(
          fence,
          'SANDBOX_PROVIDER_IDENTITY_UNAVAILABLE',
          errorMessage(error),
        ),
      };
    }
    if (!identity || typeof identity.instanceIdentity !== 'string'
      || !identity.instanceIdentity.trim()) {
      return {
        available: false,
        resource: await this.store.markProviderMismatch(
          fence,
          'SANDBOX_PROVIDER_IDENTITY_INVALID',
          'Provider returned an empty provider identity.',
        ),
      };
    }
    if (identity.providerId !== resource.providerId) {
      return {
        available: false,
        resource: await this.store.markProviderMismatch(
          fence,
          'SANDBOX_PROVIDER_ID_MISMATCH',
          `Provider identity ${identity.providerId} does not match durable provider ${resource.providerId}.`,
        ),
      };
    }
    if (resource.providerIdentity && resource.providerIdentity !== identity.instanceIdentity) {
      return {
        available: false,
        resource: await this.store.markProviderMismatch(
          fence,
          'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
          `Provider instance identity changed from ${resource.providerIdentity} to ${identity.instanceIdentity}.`,
        ),
      };
    }
    let capabilities: SandboxProviderCapabilities;
    try {
      capabilities = await this.provider.capabilities();
    } catch (error) {
      return {
        available: false,
        resource: await this.store.markUnknown(
          fence,
          'SANDBOX_PROVIDER_CAPABILITIES_UNAVAILABLE',
          errorMessage(error),
        ),
      };
    }
    return { available: true, identity, capabilities };
  }

  private async recordDestroyBlocker(
    fence: SandboxResourceFence,
    resource: SandboxResource,
  ): Promise<SandboxResource | null> {
    const blockers = await this.store.getBlockers(resource.id);
    if (!this.hasBlockers(blockers)) return null;
    return this.store.recordError(
      fence,
      'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS',
      blockerMessage(blockers),
    );
  }

  private async gcSkipReason(resource: SandboxResource): Promise<string | null> {
    if (resource.tombstone) return 'tombstoned';
    if (resource.desiredState === 'unknown' || resource.observedState === 'unknown') {
      return 'unknown_state';
    }
    if (resource.destroyConfirmedAt) {
      const blockers = await this.store.getBlockers(resource.id);
      return this.hasBlockers(blockers) ? 'active_or_unknown_operations' : null;
    }
    if (resource.destroyAttemptedAt) {
      return this.provider.confirmDestroyed ? null : 'destroy_unconfirmed';
    }
    const blockers = await this.store.getBlockers(resource.id);
    if (this.hasBlockers(blockers)) return 'active_or_unknown_operations';
    const activity = await this.store.getBindingActivity(resource.id);
    if (activity.active) return `active_binding:${activity.reason}`;
    if (resource.createAttemptedAt && !resource.providerResourceId) {
      return 'unresolved_create_outcome';
    }
    return null;
  }

  private hasBlockers(blockers: SandboxBlockers): boolean {
    return blockers.activeOperationIds.length > 0 || blockers.cancellationUnconfirmed;
  }

  private isParkedMismatch(resource: SandboxResource): boolean {
    return isParkedMismatch(resource);
  }

  private async requireResource(resourceId: SandboxResourceId): Promise<SandboxResource> {
    const resource = await this.store.getResource(resourceId);
    if (!resource) throw new SandboxResourceNotFoundError(resourceId);
    return resource;
  }
}
