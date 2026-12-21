import { LocalCoreError } from '../kernel/local-core-errors.js';
import type { AgentSandboxLaunchConfig } from '@cc/plugin-sdk';
import type {
  LocalCoreErrorCode,
  SandboxBinding,
  SandboxResource,
  SandboxResourceId,
} from '@cc/superai-contracts';
import {
  buildOpenSandboxCreateInput,
  cleanupRunScopedState,
  materializeSandboxLaunchConfig,
} from './sandbox-config.js';
import {
  createDurableSandboxLifecycle,
  sandboxErrorCode,
  type DurableSandboxLifecycle,
} from './durable-sandbox-lifecycle.js';
import { OpenSandboxClient, type OpenSandboxCreateInput } from './opensandbox-client.js';
import { stripModelProviderCredentialsFromSandboxConfig } from './sandbox-credential-isolation.js';
import type {
  ProvisionedSandboxResourceLease,
  SandboxResourceController,
  SandboxResourceLease,
} from './sandbox-resource-controller.js';
import {
  SandboxResourceConflictError,
  SandboxResourceLeaseLostError,
  SandboxResourceNotFoundError,
  SandboxResourceValidationError,
} from './sandbox-resource-errors.js';

export { buildOpenSandboxCreateInput } from './sandbox-config.js';

export const SANDBOX_ENDPOINT_HOST_ENV = 'AGENTDOCK_SANDBOX_ENDPOINT_HOST';

const DEFAULT_RECONCILE_POLL_INTERVAL_MS = 500;
const MAX_STARTUP_TIMEOUT_MS = 120000;

export type SandboxRun = {
  sandboxId: string;
  endpoint: string;
  config: AgentSandboxLaunchConfig;
  stateHostPath: string;
  resourceId?: SandboxResourceId;
};

interface DurableManagerOptions {
  controller: SandboxResourceController;
  resourceId?: SandboxResourceId;
  owner: string;
  leaseTtlMs?: number;
  reconcilePollIntervalMs?: number;
}

interface SandboxManagerOptions {
  config: AgentSandboxLaunchConfig;
  env: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  client?: OpenSandboxClient;
  durable?: DurableManagerOptions;
  principalId?: SandboxBinding['principalId'];
}

export class SandboxManager {
  private activeSandboxId = '';
  private durableResourceId?: SandboxResourceId;
  private durableLifecycle?: DurableSandboxLifecycle;
  private durableLease?: SandboxResourceLease;
  private effectiveConfig?: AgentSandboxLaunchConfig;
  private cleaned = false;
  private closed = false;

  constructor(private readonly options: SandboxManagerOptions) {}

  async start(): Promise<SandboxRun> {
    const startedAt = Date.now();
    const config = materializeSandboxLaunchConfig(this.options.config, this.options.env);
    this.effectiveConfig = config;
    const apiKey = resolveOpenSandboxApiKey(config, this.options.env);
    const client = this.options.client || new OpenSandboxClient({
      serverUrl: config.serverUrl,
      apiKey,
    });
    await client.health();
    this.options.log?.(`OpenSandbox health ready in ${Date.now() - startedAt}ms`);
    const lifecycle = this.createDurableLifecycle(config, client);
    if (lifecycle) {
      this.durableLifecycle = lifecycle;
      this.durableResourceId = lifecycle.resourceId;
      const isolatedConfig = stripModelProviderCredentialsFromSandboxConfig(config);
      this.effectiveConfig = isolatedConfig;
      return this.startDurable(isolatedConfig, client, lifecycle);
    }
    const createInput = buildOpenSandboxCreateInput(config, this.options.env);
    return this.startLegacy(config, client, createInput);
  }

  async cleanup(run?: SandboxRun) {
    if (this.cleaned) {
      return;
    }
    this.cleaned = true;
    const config = run?.config
      || this.effectiveConfig
      || materializeSandboxLaunchConfig(this.options.config, this.options.env);
    if (this.durableLifecycle) {
      await this.cleanupDurable(config, run, this.durableLifecycle);
      return;
    }
    if (this.isDurableRequested()) {
      this.options.log?.('Durable sandbox lifecycle was not initialized; preserving run state.');
      return;
    }
    await this.cleanupLegacy(config, run);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.releaseDurableLease();
    this.durableLifecycle?.close();
  }

  private isDurableRequested(): boolean {
    return Boolean(this.options.durable)
      || Boolean(String(this.options.env.AGENTDOCK_SANDBOX_DB_PATH || '').trim());
  }

  private createDurableLifecycle(
    config: AgentSandboxLaunchConfig,
    client: OpenSandboxClient,
  ): DurableSandboxLifecycle | undefined {
    const durable = this.options.durable;
    if (!durable) {
      return createDurableSandboxLifecycle({
        config,
        env: this.options.env,
        client,
        log: this.options.log,
        ...(this.options.principalId ? { principalId: this.options.principalId } : {}),
      });
    }
    const lifecycle = createDurableSandboxLifecycle({
      config,
      env: this.options.env,
      client,
      log: this.options.log,
      controller: durable.controller,
      resourceId: durable.resourceId,
      owner: durable.owner,
      leaseTtlMs: durable.leaseTtlMs,
      ...(this.options.principalId ? { principalId: this.options.principalId } : {}),
      allowMissingDatabase: true,
    });
    if (!lifecycle) {
      throw new LocalCoreError(
        'sandbox_start_failed',
        'Injected durable sandbox lifecycle could not be initialized.',
        { details: { lastErrorCode: 'SANDBOX_DURABLE_LIFECYCLE_UNAVAILABLE' } },
      );
    }
    return lifecycle;
  }

  private async startLegacy(
    config: AgentSandboxLaunchConfig,
    client: OpenSandboxClient,
    createInput: OpenSandboxCreateInput,
  ): Promise<SandboxRun> {
    const createStartedAt = Date.now();
    const sandbox = await client.createSandbox(createInput);
    this.options.log?.(`OpenSandbox sandbox created in ${Date.now() - createStartedAt}ms id=${sandbox.id}`);
    this.activeSandboxId = sandbox.id;
    const runningStartedAt = Date.now();
    const ready = await this.waitForRunning(client, sandbox.id, config.timeoutSeconds);
    if (!ready) {
      throw new LocalCoreError('sandbox_start_timeout', `OpenSandbox sandbox ${sandbox.id} did not reach Running state.`, {
        details: { sandboxId: sandbox.id, timeoutSeconds: config.timeoutSeconds },
      });
    }
    this.options.log?.(`OpenSandbox sandbox running in ${Date.now() - runningStartedAt}ms id=${sandbox.id}`);
    const endpointStartedAt = Date.now();
    const endpoint = await client.getEndpoint(sandbox.id, config.acpPort);
    this.options.log?.(`OpenSandbox endpoint ready in ${Date.now() - endpointStartedAt}ms id=${sandbox.id}`);
    return {
      sandboxId: sandbox.id,
      endpoint: normalizeEndpoint(endpoint.endpoint, this.options.env[SANDBOX_ENDPOINT_HOST_ENV], config.transport),
      config,
      stateHostPath: config.stateHostPath || '',
    };
  }

  private async startDurable(
    config: AgentSandboxLaunchConfig,
    client: OpenSandboxClient,
    lifecycle: DurableSandboxLifecycle,
  ): Promise<SandboxRun> {
    const startedAt = Date.now();
    const timeoutMs = Math.min(config.timeoutSeconds * 1000, MAX_STARTUP_TIMEOUT_MS);
    const deadline = startedAt + timeoutMs;
    this.options.log?.(
      `Durable sandbox provisioning started resourceId=${lifecycle.resourceId} providerId=${lifecycle.providerId}`,
    );
    const provisioned = await this.provisionDurableResource(
      lifecycle,
      deadline,
    );
    this.durableLease = provisioned.lease;
    try {
      const resource = await this.waitForDurableReady(
        lifecycle,
        provisioned.lease,
        provisioned.resource,
        deadline,
        config.timeoutSeconds,
        timeoutMs,
      );
      if (!resource.providerResourceId) {
        throw missingProviderResourceError(resource);
      }
      this.options.log?.(
        `Durable sandbox resource ready in ${Date.now() - startedAt}ms resourceId=${resource.id} providerId=${lifecycle.providerId} reuse=${lifecycle.reuse}`,
      );
      const endpoint = await this.getDurableEndpoint(
        client,
        resource.providerResourceId,
        config.acpPort,
        resource.id,
      );
      return {
        sandboxId: resource.providerResourceId,
        endpoint: normalizeEndpoint(endpoint, this.options.env[SANDBOX_ENDPOINT_HOST_ENV], config.transport),
        config,
        stateHostPath: config.stateHostPath || '',
        resourceId: resource.id,
      };
    } catch (error) {
      await this.releaseDurableLease();
      throw error;
    }
  }

  private async getDurableEndpoint(
    client: OpenSandboxClient,
    providerResourceId: string,
    acpPort: number,
    resourceId: SandboxResourceId,
  ): Promise<string> {
    try {
      return (await client.getEndpoint(providerResourceId, acpPort)).endpoint;
    } catch (error) {
      throw durableEndpointError(resourceId, error);
    }
  }

  private async provisionDurableResource(
    lifecycle: DurableSandboxLifecycle,
    deadline: number,
  ): Promise<ProvisionedSandboxResourceLease> {
    try {
      return await lifecycle.controller.provisionWithLease({
        intent: lifecycle.intent,
        owner: lifecycle.owner,
        ...(lifecycle.leaseTtlMs !== undefined ? { leaseTtlMs: lifecycle.leaseTtlMs } : {}),
        ...(lifecycle.exclusiveBindingScope
          ? { exclusiveBindingScope: lifecycle.exclusiveBindingScope }
          : {}),
        waitTimeoutMs: Math.max(0, deadline - Date.now()),
      });
    } catch (error) {
      throw durableControllerError(lifecycle.resourceId, error);
    }
  }

  private async waitForDurableReady(
    lifecycle: DurableSandboxLifecycle,
    lease: SandboxResourceLease,
    initial: SandboxResource,
    deadline: number,
    timeoutSeconds: number,
    timeoutMs: number,
  ): Promise<SandboxResource> {
    let resource = initial;
    if (resource.observedState === 'ready') {
      return resource;
    }
    if (resource.observedState !== 'provisioning') {
      throw durableStateError(resource);
    }
    const pollIntervalMs = Math.max(
      1,
      this.options.durable?.reconcilePollIntervalMs ?? DEFAULT_RECONCILE_POLL_INTERVAL_MS,
    );
    while (Date.now() < deadline) {
      await delay(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
      try {
        resource = await lease.reconcile();
      } catch (error) {
        throw durableControllerError(lifecycle.resourceId, error);
      }
      if (resource.observedState === 'ready') {
        return resource;
      }
      if (resource.observedState !== 'provisioning') {
        throw durableStateError(resource);
      }
    }
    throw durableTimeoutError(resource, timeoutSeconds, timeoutMs);
  }

  private async cleanupDurable(
    config: AgentSandboxLaunchConfig,
    run: SandboxRun | undefined,
    lifecycle: DurableSandboxLifecycle,
  ) {
    const resourceId = run?.resourceId ?? this.durableResourceId ?? lifecycle.resourceId;
    if (lifecycle.reuse === 'per_thread') {
      await this.preserveDurableThreadResource(resourceId, lifecycle);
      return;
    }
    const resource = await this.destroyDurableResource(resourceId, lifecycle);
    if (!resource) {
      return;
    }
    if (resource.tombstone) {
      this.cleanupConfirmedDurableState(config, run, resourceId, lifecycle);
      return;
    }
    this.options.log?.(
      `Durable sandbox cleanup preserved run state resourceId=${resourceId} state=${resource.observedState} lastErrorCode=${resource.lastErrorCode || 'SANDBOX_DESTROY_UNCONFIRMED'} tombstone=${String(resource.tombstone)}.`,
    );
  }

  private async destroyDurableResource(
    resourceId: SandboxResourceId,
    lifecycle: DurableSandboxLifecycle,
  ): Promise<SandboxResource | undefined> {
    const lease = this.durableLease?.resourceId === resourceId ? this.durableLease : undefined;
    try {
      return lease
        ? await lease.destroy()
        : await lifecycle.controller.destroy({
          resourceId,
          owner: lifecycle.owner,
          ...(lifecycle.leaseTtlMs !== undefined ? { leaseTtlMs: lifecycle.leaseTtlMs } : {}),
        });
    } catch (error) {
      this.options.log?.(
        `Durable sandbox cleanup failed resourceId=${resourceId} code=${sandboxErrorCode(error)}; preserving run state.`,
      );
      return undefined;
    } finally {
      await this.releaseDurableLease();
    }
  }

  private async preserveDurableThreadResource(
    resourceId: SandboxResourceId,
    lifecycle: DurableSandboxLifecycle,
  ) {
    const lease = this.durableLease?.resourceId === resourceId ? this.durableLease : undefined;
    let resource: SandboxResource | undefined;
    try {
      resource = lease
        ? await lease.reconcile()
        : await lifecycle.controller.reconcile({
          resourceId,
          owner: lifecycle.owner,
          ...(lifecycle.leaseTtlMs !== undefined ? { leaseTtlMs: lifecycle.leaseTtlMs } : {}),
        });
    } catch (error) {
      this.options.log?.(
        `Durable sandbox release failed resourceId=${resourceId} code=${sandboxErrorCode(error)}; preserving resource and state.`,
      );
      resource = await lifecycle.controller.getResource(resourceId).catch(() => undefined);
    } finally {
      await this.releaseDurableLease();
    }
    if (!resource) return;
    if (resource.tombstone) {
      this.options.log?.(
        `Durable sandbox resource already tombstoned resourceId=${resourceId} providerId=${lifecycle.providerId}.`,
      );
      return;
    }
    this.options.log?.(
      `Durable per-thread sandbox released for reuse resourceId=${resourceId} providerId=${lifecycle.providerId} state=${resource.observedState} lastErrorCode=${resource.lastErrorCode || 'none'}.`,
    );
  }

  private async releaseDurableLease() {
    const lease = this.durableLease;
    if (!lease) return;
    this.durableLease = undefined;
    try {
      await lease.release();
    } catch (error) {
      if (!(error instanceof SandboxResourceLeaseLostError)
        && !(error instanceof SandboxResourceNotFoundError)) {
        this.options.log?.(
          `Durable sandbox lease release failed resourceId=${lease.resourceId} code=${sandboxErrorCode(error)}.`,
        );
      }
    }
  }

  private cleanupConfirmedDurableState(
    config: AgentSandboxLaunchConfig,
    run: SandboxRun | undefined,
    resourceId: SandboxResourceId,
    lifecycle: DurableSandboxLifecycle,
  ) {
    this.options.log?.(
      `Durable sandbox cleanup confirmed resourceId=${resourceId} providerId=${lifecycle.providerId}`,
    );
    this.cleanupRunState(config, run);
  }

  private async cleanupLegacy(
    config: AgentSandboxLaunchConfig,
    run: SandboxRun | undefined,
  ) {
    const sandboxId = run?.sandboxId || this.activeSandboxId;
    if (sandboxId) {
      try {
        const client = this.options.client || new OpenSandboxClient({
          serverUrl: config.serverUrl,
          apiKey: resolveOpenSandboxApiKey(config, this.options.env),
        });
        await client.deleteSandbox(sandboxId);
      } catch (error) {
        this.options.log?.(`OpenSandbox cleanup failed for ${sandboxId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.cleanupRunState(config, run);
  }

  private cleanupRunState(
    config: AgentSandboxLaunchConfig,
    run: SandboxRun | undefined,
  ) {
    try {
      cleanupRunScopedState(config, run?.stateHostPath || config.stateHostPath || '');
    } catch (error) {
      this.options.log?.(`Sandbox run state cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async waitForRunning(client: OpenSandboxClient, sandboxId: string, timeoutSeconds: number) {
    const deadline = Date.now() + Math.min(timeoutSeconds * 1000, MAX_STARTUP_TIMEOUT_MS);
    let lastStatus = '';
    while (Date.now() < deadline) {
      const sandbox = await client.getSandbox(sandboxId);
      lastStatus = sandboxStatus(sandbox);
      if (lastStatus === 'running' || lastStatus === 'ready') {
        return true;
      }
      if (lastStatus === 'failed' || lastStatus === 'error' || lastStatus === 'stopped') {
        throw new LocalCoreError('sandbox_start_failed', `OpenSandbox sandbox ${sandboxId} entered ${lastStatus} state.`, {
          details: { sandboxId, status: lastStatus, sandbox },
        });
      }
      await delay(500);
    }
    this.options.log?.(`OpenSandbox sandbox ${sandboxId} last status before timeout: ${lastStatus || 'unknown'}`);
    return false;
  }
}

export function resolveOpenSandboxApiKey(config: AgentSandboxLaunchConfig, env: NodeJS.ProcessEnv) {
  const configured = String(env[config.apiKeyEnv] || '').trim();
  if (configured) {
    return configured;
  }
  return isLocalOpenSandboxServer(config.serverUrl) ? 'agentdock-local' : '';
}

function isLocalOpenSandboxServer(serverUrl: string) {
  try {
    const url = new URL(serverUrl);
    return (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1') && url.port === '8080';
  } catch {
    return false;
  }
}

function durableControllerError(resourceId: SandboxResourceId, error: unknown): LocalCoreError {
  const lastErrorCode = sandboxErrorCode(error);
  const reason = controllerFailureReason(error);
  const action = reason === 'lease_lost'
    ? 'lost its lifecycle lease'
    : reason === 'conflict'
      ? 'encountered a lifecycle conflict'
      : reason === 'not_found'
        ? 'was not found in durable storage'
        : reason === 'validation'
          ? 'has an invalid durable intent'
          : 'failed during lifecycle coordination';
  return new LocalCoreError(
    'sandbox_start_failed',
    `Durable sandbox resource ${resourceId} ${action} (${lastErrorCode}).`,
    { details: { resourceId, lastErrorCode, reason } },
  );
}

function controllerFailureReason(error: unknown): string {
  if (error instanceof SandboxResourceLeaseLostError) {
    return 'lease_lost';
  }
  if (error instanceof SandboxResourceConflictError) {
    return 'conflict';
  }
  if (error instanceof SandboxResourceNotFoundError) {
    return 'not_found';
  }
  if (error instanceof SandboxResourceValidationError) {
    return 'validation';
  }
  return 'controller_error';
}

function durableStateError(resource: SandboxResource): LocalCoreError {
  const lastErrorCode = resource.lastErrorCode
    || `SANDBOX_STATE_${resource.observedState.toUpperCase()}`;
  const reason = stateFailureReason(resource.observedState, lastErrorCode);
  const action = resource.observedState === 'failed'
    ? 'entered failed state'
    : resource.observedState === 'unknown'
      ? 'is parked in unknown state; refusing to repeat create'
      : `is parked in ${resource.observedState} state`;
  return new LocalCoreError(
    'sandbox_start_failed',
    `Durable sandbox resource ${resource.id} ${action} (${lastErrorCode}).`,
    {
      details: {
        resourceId: resource.id,
        lastErrorCode,
        observedState: resource.observedState,
        desiredState: resource.desiredState,
        reason,
      },
    },
  );
}

function stateFailureReason(state: SandboxResource['observedState'], lastErrorCode: string): string {
  if (state === 'failed') {
    return 'failed';
  }
  if (state === 'unknown') {
    return /MISMATCH|PROFILE_UNVERIFIED/.test(lastErrorCode)
      ? 'provider_mismatch'
      : 'parked_unknown';
  }
  return 'unexpected_state';
}

function durableTimeoutError(
  resource: SandboxResource,
  timeoutSeconds: number,
  timeoutMs: number,
): LocalCoreError {
  const lastErrorCode = resource.lastErrorCode || 'SANDBOX_START_TIMEOUT';
  return new LocalCoreError(
    'sandbox_start_timeout',
    `Durable sandbox resource ${resource.id} did not reach ready state within ${timeoutMs}ms (${lastErrorCode}).`,
    {
      details: {
        resourceId: resource.id,
        lastErrorCode,
        observedState: resource.observedState,
        desiredState: resource.desiredState,
        timeoutSeconds,
        timeoutMs,
        reason: 'timeout',
      },
    },
  );
}

function missingProviderResourceError(resource: SandboxResource): LocalCoreError {
  const lastErrorCode = resource.lastErrorCode || 'SANDBOX_PROVIDER_RESOURCE_MISSING';
  return new LocalCoreError(
    'sandbox_start_failed',
    `Durable sandbox resource ${resource.id} is ready without a provider resource id (${lastErrorCode}).`,
    {
      details: {
        resourceId: resource.id,
        lastErrorCode,
        observedState: resource.observedState,
        desiredState: resource.desiredState,
        reason: 'missing_provider_resource',
      },
    },
  );
}

function durableEndpointError(resourceId: SandboxResourceId, error: unknown): LocalCoreError {
  const lastErrorCode = sandboxErrorCode(error);
  const originalCode = error instanceof LocalCoreError ? error.info.code : '';
  const code: LocalCoreErrorCode = originalCode === 'sandbox_endpoint_missing'
    || originalCode === 'sandbox_unavailable'
    || originalCode === 'sandbox_unauthorized'
    || originalCode === 'sandbox_request_failed'
    ? originalCode
    : 'sandbox_start_failed';
  return new LocalCoreError(
    code,
    `Durable sandbox resource ${resourceId} endpoint lookup failed (${lastErrorCode}).`,
    { details: { resourceId, lastErrorCode, reason: 'endpoint_failed' } },
  );
}

function sandboxStatus(sandbox: Record<string, unknown>) {
  const status = sandbox.status;
  if (status && typeof status === 'object') {
    const state = (status as { state?: unknown }).state;
    if (state) {
      return String(state).toLowerCase();
    }
  }
  return String(status || sandbox.state || '').toLowerCase();
}

export function normalizeEndpoint(endpoint: string, endpointHostOverride?: string, _transport: 'http-ndjson' = 'http-ndjson') {
  const trimmed = endpoint.trim();
  const normalized = (() => {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    return `http://${trimmed}`;
  })();
  const override = String(endpointHostOverride || '').trim();
  if (!override) {
    return normalized;
  }
  try {
    const url = new URL(normalized);
    url.hostname = override;
    return url.toString();
  } catch {
    return normalized;
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
