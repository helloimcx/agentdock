import { createHash } from 'node:crypto';
import {
  DEFAULT_SANDBOX_PROVIDER_ID,
  type ObservedSandbox,
  type SandboxDestroyObservation,
  type SandboxIntent,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type SandboxProviderIdentity,
  type SandboxResourceId,
  type SandboxResourceState,
} from '@cc/superai-contracts';
import { LocalCoreError } from '../kernel/local-core-errors.js';
import {
  OpenSandboxClient,
  type OpenSandboxCreateInput,
  type OpenSandboxRecord,
} from './opensandbox-client.js';
import { SandboxResourceValidationError } from './sandbox-resource-errors.js';

export const OPENSANDBOX_RESOURCE_ID_METADATA_KEY = 'agentdockResourceId';
export const OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY = 'agentdockProvisionProfileDigest';
export const OPENSANDBOX_PROVIDER_ID_METADATA_KEY = 'agentdockProviderId';
export const OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY = 'agentdockProviderInstance';

const MAX_LIST_PAGES = 1000;
const LIST_PAGE_SIZE = 200;

export interface OpenSandboxProviderOptions {
  readonly providerId?: string;
  readonly serverUrl?: string;
  readonly apiKey?: string;
  readonly instanceIdentity?: string;
  readonly fetchImpl?: typeof fetch;
  readonly client?: OpenSandboxClient;
  readonly destroyPollIntervalMs?: number;
  readonly destroyPollTimeoutMs?: number;
}

const DEFAULT_DESTROY_POLL_INTERVAL_MS = 100;
const DEFAULT_DESTROY_POLL_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    output[key] = String(entry);
  }
  return output;
}

function normalizeServerUrl(value: string | undefined): string {
  return String(value || '').trim().replace(/\/+$/, '');
}

export function resolveOpenSandboxInstanceIdentity(providerId: string, serverUrl?: string): string {
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  if (!normalizedServerUrl) return `${providerId}:injected-client`;
  const digest = createHash('sha256').update(normalizedServerUrl).digest('hex').slice(0, 16);
  return `opensandbox:${digest}`;
}

function asCreateInput(value: unknown): OpenSandboxCreateInput {
  if (!isRecord(value) || typeof value.image !== 'string' || !value.image.trim()) {
    throw new LocalCoreError(
      'sandbox_request_failed',
      'OpenSandbox create request must be a buildOpenSandboxCreateInput-compatible object.',
    );
  }
  const entrypoint = Array.isArray(value.entrypoint)
    ? value.entrypoint.map((entry) => String(entry)).filter(Boolean)
    : [];
  return {
    image: value.image,
    entrypoint: entrypoint.length > 0 ? entrypoint : ['tail', '-f', '/dev/null'],
    env: stringRecord(value.env),
    metadata: stringRecord(value.metadata),
    volumes: Array.isArray(value.volumes)
      ? value.volumes.filter(isRecord).map((volume) => ({
        host: String(volume.host || ''),
        container: String(volume.container || ''),
        ...(volume.mode !== undefined ? { mode: String(volume.mode) } : {}),
      }))
      : [],
    ports: Array.isArray(value.ports)
      ? value.ports.map(Number).filter((port) => Number.isInteger(port) && port > 0)
      : [],
    timeoutSeconds: Number.isFinite(Number(value.timeoutSeconds))
      ? Number(value.timeoutSeconds)
      : 7200,
    cpu: typeof value.cpu === 'string' && value.cpu.trim() ? value.cpu : '1000m',
    memory: typeof value.memory === 'string' && value.memory.trim() ? value.memory : '2Gi',
  };
}

function sandboxId(record: OpenSandboxRecord): string {
  return String(record?.id || record?.sandboxId || '').trim();
}

function sandboxMetadata(record: OpenSandboxRecord): Record<string, unknown> {
  return isRecord(record?.metadata) ? record.metadata : {};
}

function metadataString(record: OpenSandboxRecord, key: string): string | undefined {
  const value = sandboxMetadata(record)[key];
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.trim();
}

function statusValue(record: OpenSandboxRecord): string {
  const status = record?.status;
  if (isRecord(status) && status.state !== undefined) {
    return String(status.state).trim().toLowerCase();
  }
  return String(status || record?.state || '').trim().toLowerCase();
}

function mapOpenSandboxState(record: OpenSandboxRecord): SandboxResourceState {
  const status = statusValue(record);
  if (status === 'pending') return 'provisioning';
  if (status === 'running') return 'ready';
  if (status === 'pausing' || status === 'paused' || status === 'resuming') return 'stopped';
  if (status === 'stopping') return 'draining';
  if (status === 'terminated' || status === 'deleted') return 'deleted';
  if (status === 'failed' || status === 'error') return 'failed';
  return 'unknown';
}

function isNotFound(error: unknown): boolean {
  return error instanceof LocalCoreError && Number(error.info.details?.status) === 404;
}

export class OpenSandboxProvider implements SandboxProvider {
  private readonly client: OpenSandboxClient;
  private readonly providerId: string;
  private readonly instanceIdentity: string;
  private readonly destroyPollIntervalMs: number;
  private readonly destroyPollTimeoutMs: number;

  constructor(options: OpenSandboxProviderOptions) {
    const providerId = String(options?.providerId || DEFAULT_SANDBOX_PROVIDER_ID).trim()
      || DEFAULT_SANDBOX_PROVIDER_ID;
    const serverUrl = normalizeServerUrl(options?.serverUrl);
    if (!options?.client && !serverUrl) {
      throw new SandboxResourceValidationError(
        'OpenSandboxProvider requires serverUrl or an injected OpenSandboxClient.',
      );
    }
    this.providerId = providerId;
    this.instanceIdentity = String(options.instanceIdentity || '').trim()
      || resolveOpenSandboxInstanceIdentity(providerId, serverUrl);
    this.client = options.client || new OpenSandboxClient({
      serverUrl,
      apiKey: options.apiKey,
      fetchImpl: options.fetchImpl,
    });
    this.destroyPollIntervalMs = positiveInteger(
      options.destroyPollIntervalMs,
      DEFAULT_DESTROY_POLL_INTERVAL_MS,
    );
    this.destroyPollTimeoutMs = positiveInteger(
      options.destroyPollTimeoutMs,
      DEFAULT_DESTROY_POLL_TIMEOUT_MS,
    );
  }

  async identity(): Promise<SandboxProviderIdentity> {
    return {
      providerId: this.providerId,
      instanceIdentity: this.instanceIdentity,
      displayName: 'OpenSandbox',
    };
  }

  async capabilities(): Promise<SandboxProviderCapabilities> {
    return {
      lookupByResourceId: true,
      strongLookupConsistency: false,
      confirmedDestroy: true,
      detectsProviderReplacement: false,
    };
  }

  async findByResourceId(resourceId: SandboxResourceId): Promise<ObservedSandbox | null> {
    let page = 1;
    while (page <= MAX_LIST_PAGES) {
      const response = await this.client.listSandboxes({
        metadata: { [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: resourceId },
        page,
        pageSize: LIST_PAGE_SIZE,
      });
      const matches = (response.items || []).filter((item) => (
        metadataString(item, OPENSANDBOX_RESOURCE_ID_METADATA_KEY) === resourceId
      ));
      if (matches.length > 1) {
        throw new LocalCoreError(
          'sandbox_request_failed',
          `OpenSandbox returned multiple sandboxes for durable resource ${resourceId}.`,
        );
      }
      if (matches.length === 1) return this.toObserved(matches[0]);
      if (response.pagination?.hasNextPage !== true) return null;
      page += 1;
    }
    throw new LocalCoreError(
      'sandbox_request_failed',
      `OpenSandbox listing for resource ${resourceId} exceeded ${MAX_LIST_PAGES} pages.`,
    );
  }

  async create(intent: SandboxIntent): Promise<ObservedSandbox> {
    const request = asCreateInput(intent.createRequest);
    const metadata = {
      ...request.metadata,
      [OPENSANDBOX_RESOURCE_ID_METADATA_KEY]: intent.resourceId,
      [OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY]: intent.provisionProfileDigest,
      [OPENSANDBOX_PROVIDER_ID_METADATA_KEY]: intent.providerId,
      [OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY]: this.instanceIdentity,
    };
    const record = await this.client.createSandbox({ ...request, metadata });
    return this.toObserved(record);
  }

  async observe(providerResourceId: string): Promise<ObservedSandbox | null> {
    try {
      return this.toObserved(await this.client.getSandbox(providerResourceId));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async destroy(providerResourceId: string): Promise<SandboxDestroyObservation> {
    const result = await this.client.deleteSandboxObservation(providerResourceId);
    if (result.status === 204) {
      return await this.awaitTermination(providerResourceId, true);
    }
    return {
      outcome: 'already_absent_unconfirmed',
      acknowledged: false,
      confirmed: false,
      observedState: 'unknown',
      providerResourceId,
      reason: 'OpenSandbox returned 404 for deletion, which does not prove runtime termination.',
    };
  }

  async confirmDestroyed(providerResourceId: string): Promise<SandboxDestroyObservation> {
    return await this.awaitTermination(providerResourceId, false);
  }

  private async awaitTermination(
    providerResourceId: string,
    deletionAccepted: boolean,
  ): Promise<SandboxDestroyObservation> {
    const deadline = Date.now() + this.destroyPollTimeoutMs;
    let observedState: SandboxResourceState = deletionAccepted ? 'draining' : 'unknown';
    let lastError: unknown;
    while (Date.now() <= deadline) {
      try {
        const observed = await this.observe(providerResourceId);
        if (!observed) {
          return {
            outcome: deletionAccepted ? 'accepted_unconfirmed' : 'already_absent_unconfirmed',
            acknowledged: deletionAccepted,
            confirmed: false,
            observedState: deletionAccepted ? 'draining' : 'unknown',
            providerResourceId,
            reason: 'OpenSandbox reported 404, which is not durable proof of runtime termination under weak lookup consistency.',
          };
        }
        if (!this.observationMatchesProvider(observed)) {
          return {
            outcome: deletionAccepted ? 'accepted_unconfirmed' : 'unknown',
            acknowledged: deletionAccepted,
            confirmed: false,
            observedState: 'unknown',
            providerResourceId,
            reason: observed.identityMarkerPresent === false
              ? 'OpenSandbox observation did not include the managed provider instance marker; deletion cannot be confirmed.'
              : 'OpenSandbox observation identity does not match the deleting provider instance; deletion cannot be confirmed.',
          };
        }
        observedState = observed.state;
        if (observed.state === 'deleted') {
          return {
            outcome: 'confirmed_deleted',
            acknowledged: deletionAccepted,
            confirmed: true,
            observedState: 'deleted',
            providerResourceId,
            reason: 'OpenSandbox reports the provider resource as terminated.',
          };
        }
      } catch (error) {
        lastError = error;
      }
      await delay(Math.min(this.destroyPollIntervalMs, Math.max(0, deadline - Date.now())));
    }
    return {
      outcome: deletionAccepted ? 'accepted_unconfirmed' : 'unknown',
      acknowledged: deletionAccepted,
      confirmed: false,
      observedState: observedState === 'deleted' ? 'unknown' : observedState,
      providerResourceId,
      reason: lastError
        ? `OpenSandbox deletion confirmation failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : 'OpenSandbox accepted sandbox deletion, but runtime cleanup was not observed before the confirmation deadline.',
    };
  }

  private observationMatchesProvider(observed: ObservedSandbox): boolean {
    return observed.identityMarkerPresent !== false
      && observed.identity.providerId === this.providerId
      && observed.identity.instanceIdentity === this.instanceIdentity;
  }

  private toObserved(record: OpenSandboxRecord): ObservedSandbox {
    const id = sandboxId(record);
    if (!id) {
      throw new LocalCoreError(
        'sandbox_request_failed',
        'OpenSandbox returned a sandbox without an id.',
      );
    }
    const digest = metadataString(record, OPENSANDBOX_PROFILE_DIGEST_METADATA_KEY);
    const recordedProviderId = metadataString(
      record,
      OPENSANDBOX_PROVIDER_ID_METADATA_KEY,
    );
    const recordedInstanceIdentity = metadataString(
      record,
      OPENSANDBOX_PROVIDER_INSTANCE_METADATA_KEY,
    );
    return {
      providerResourceId: id,
      identity: {
        providerId: recordedProviderId ?? this.providerId,
        instanceIdentity: recordedInstanceIdentity ?? '',
        displayName: 'OpenSandbox',
      },
      identityMarkerPresent: recordedInstanceIdentity !== undefined,
      state: mapOpenSandboxState(record),
      ...(digest ? { provisionProfileDigest: digest } : {}),
      raw: record,
    };
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
