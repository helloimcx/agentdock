import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { AgentSandboxLaunchConfig } from '@cc/plugin-sdk';
import {
  DEFAULT_SANDBOX_PROVIDER_ID,
  type SandboxBinding,
  type SandboxIntent,
  type SandboxProvider,
  type SandboxResourceId,
} from '@cc/superai-contracts';
import type { OpenSandboxClient, OpenSandboxCreateInput } from './opensandbox-client.js';
import {
  sqliteColumnExists,
  sqliteTableExists,
} from '../kernel/sqlite-schema-inspection.js';
import {
  OpenSandboxProvider,
  resolveOpenSandboxInstanceIdentity,
} from './opensandbox-provider.js';
import { buildOpenSandboxCreateInput } from './sandbox-config.js';
import { stripModelProviderCredentialsFromSandboxConfig } from './sandbox-credential-isolation.js';
import { SandboxResourceController } from './sandbox-resource-controller.js';
import { SandboxResourceSchemaError } from './sandbox-resource-errors.js';
import type { SandboxBindingExclusiveScope } from './sandbox-resource-store-support.js';
import { SqliteSandboxResourceStore } from './sandbox-resource-store.js';

const SANDBOX_DB_PATH_ENV = 'AGENTDOCK_SANDBOX_DB_PATH';
const MIN_SANDBOX_SCHEMA_VERSION = 3;

export interface DurableSandboxLifecycleOptions {
  readonly config: AgentSandboxLaunchConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly client: OpenSandboxClient;
  readonly log?: (message: string) => void;
  readonly controller?: SandboxResourceController;
  readonly provider?: SandboxProvider;
  readonly resourceId?: SandboxResourceId;
  readonly owner?: string;
  readonly principalId?: SandboxBinding['principalId'];
  readonly leaseTtlMs?: number;
  readonly now?: () => Date;
  readonly allowMissingDatabase?: boolean;
}

export interface DurableSandboxLifecycle {
  readonly controller: SandboxResourceController;
  readonly resourceId: SandboxResourceId;
  readonly owner: string;
  readonly providerId: string;
  readonly intent: SandboxIntent;
  readonly reuse: 'per_thread' | 'per_run';
  readonly leaseTtlMs?: number;
  readonly exclusiveBindingScope?: SandboxBindingExclusiveScope;
  close(): void;
}

interface OpenedDurableController {
  readonly controller: SandboxResourceController;
  readonly resolvePrincipalId?: (binding: SandboxBinding) => string | undefined;
  close(): void;
}

export function createDurableSandboxLifecycle(
  options: DurableSandboxLifecycleOptions,
): DurableSandboxLifecycle | undefined {
  const dbPath = String(options.env[SANDBOX_DB_PATH_ENV] || '').trim();
  if (!dbPath && !(options.allowMissingDatabase && options.controller)) {
    return undefined;
  }
  const config = stripModelProviderCredentialsFromSandboxConfig(options.config);
  const providerId = resolveSandboxProviderId(config);
  const initialBinding = resolveSandboxBinding(config, options.env, options.principalId);
  const reuse = resolveDurableReusePolicy(config);
  const createRequest = buildDurableCreateRequest(config, options.env, reuse);
  const provisionProfileDigest = buildProvisionProfileDigest(
    config,
    createRequest,
    providerId,
  );
  const owner = String(options.owner || '').trim()
    || `agentdock-sandbox:${process.pid}:${randomUUID()}`;
  const opened = options.controller
    ? { controller: options.controller, close: () => undefined }
    : openDurableController(options, dbPath, providerId);
  const resolvedBinding = applyResolvedPrincipal(initialBinding, opened);
  const binding = reuse === 'per_thread' ? withoutRunBinding(resolvedBinding) : resolvedBinding;
  const suppliedResourceId = options.resourceId?.trim();
  const resourceId = suppliedResourceId
    ? suppliedResourceId as SandboxResourceId
    : buildSandboxResourceId(config, binding, providerId, provisionProfileDigest);
  const exclusiveBindingScope = resolveExclusiveBindingScope(config, binding);
  return {
    controller: opened.controller,
    resourceId,
    owner,
    providerId,
    intent: {
      resourceId,
      providerId,
      provisionProfileDigest,
      binding,
      createRequest,
    },
    reuse,
    ...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
    ...(exclusiveBindingScope ? { exclusiveBindingScope } : {}),
    close: opened.close,
  };
}

function resolveDurableReusePolicy(
  config: AgentSandboxLaunchConfig,
): DurableSandboxLifecycle['reuse'] {
  return config.lifecycle === 'per_thread' && config.stateScope !== 'run'
    ? 'per_thread'
    : 'per_run';
}

function withoutRunBinding(binding: SandboxBinding): SandboxBinding {
  const { runId: _runId, ...threadBinding } = binding;
  return threadBinding;
}

function resolveExclusiveBindingScope(
  config: AgentSandboxLaunchConfig,
  binding: SandboxBinding,
): SandboxBindingExclusiveScope | undefined {
  if (config.stateScope === 'run' && config.lifecycle !== 'per_thread') {
    return undefined;
  }
  if (config.lifecycle === 'per_thread' || config.stateScope === 'thread') {
    return binding.threadId ? 'thread' : undefined;
  }
  if (config.stateScope === 'project' || config.stateScope === 'user') {
    return binding.workspaceId ? 'workspace' : undefined;
  }
  return undefined;
}

function resolveSandboxProviderId(config: AgentSandboxLaunchConfig): string {
  return String(config.providerId || DEFAULT_SANDBOX_PROVIDER_ID).trim()
    || DEFAULT_SANDBOX_PROVIDER_ID;
}

function resolveSandboxBinding(
  config: AgentSandboxLaunchConfig,
  env: NodeJS.ProcessEnv,
  principalId?: SandboxBinding['principalId'],
): SandboxBinding {
  const runId = String(env.AGENTDOCK_SANDBOX_RUN_ID || '').trim();
  const threadId = String(env.LOCAL_AI_THREAD_ID || '').trim();
  const workspaceId = String(env.LOCAL_AI_WORKSPACE_ID || config.projectId || '').trim();
  const normalizedPrincipalId = normalizeOptionalText(principalId);
  return {
    ...(runId ? { runId: runId as NonNullable<SandboxBinding['runId']> } : {}),
    ...(threadId ? { threadId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(normalizedPrincipalId
      ? { principalId: normalizedPrincipalId as NonNullable<SandboxBinding['principalId']> }
      : {}),
  };
}

function applyResolvedPrincipal(
  binding: SandboxBinding,
  opened: OpenedDurableController,
): SandboxBinding {
  if (binding.principalId || !opened.resolvePrincipalId) return binding;
  const principalId = normalizeOptionalText(opened.resolvePrincipalId(binding));
  if (!principalId) return binding;
  return {
    ...binding,
    principalId: principalId as NonNullable<SandboxBinding['principalId']>,
  };
}

function normalizeOptionalText(value: unknown): string | undefined {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized || undefined;
}

function buildDurableCreateRequest(
  config: AgentSandboxLaunchConfig,
  env: NodeJS.ProcessEnv,
  reuse: DurableSandboxLifecycle['reuse'],
): OpenSandboxCreateInput {
  const request = buildOpenSandboxCreateInput(config, env);
  if (reuse !== 'per_thread') return request;
  const normalizedEnv = { ...request.env };
  const normalizedMetadata = { ...request.metadata };
  delete normalizedEnv.AGENTDOCK_SANDBOX_RUN_ID;
  delete normalizedMetadata.runId;
  return {
    ...request,
    env: normalizedEnv,
    metadata: normalizedMetadata,
  };
}

function buildProvisionProfileDigest(
  config: AgentSandboxLaunchConfig,
  createRequest: OpenSandboxCreateInput,
  providerId: string,
): string {
  const profile = {
    image: createRequest.image,
    entrypoint: createRequest.entrypoint,
    runtimeEnv: createRequest.env,
    volumes: createRequest.volumes,
    ports: createRequest.ports,
    cpu: createRequest.cpu,
    memory: createRequest.memory,
    timeoutSeconds: createRequest.timeoutSeconds,
    workspaceHostPath: config.workspaceHostPath,
    workspaceMountPath: config.workspaceMountPath,
    stateHostPath: config.stateHostPath || '',
    stateMountPath: config.stateMountPath,
    stateScope: config.stateScope,
    agentType: createRequest.env.AGENTDOCK_SANDBOX_AGENT_TYPE || '',
    providerIdentity: {
      providerId,
      instanceIdentity: resolveOpenSandboxInstanceIdentity(providerId, config.serverUrl),
      providerType: config.provider,
      serverUrl: config.serverUrl,
    },
  };
  return createHash('sha256').update(canonicalJson(profile)).digest('hex');
}

function buildSandboxResourceId(
  config: AgentSandboxLaunchConfig,
  binding: SandboxBinding,
  providerId: string,
  provisionProfileDigest: string,
): SandboxResourceId {
  const digest = createHash('sha256').update(canonicalJson({
    providerId,
    providerInstanceIdentity: resolveOpenSandboxInstanceIdentity(providerId, config.serverUrl),
    lifecycle: config.lifecycle,
    runId: binding.runId ?? null,
    threadId: binding.threadId ?? null,
    workspaceId: binding.workspaceId ?? null,
    provisionProfileDigest,
  })).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `sandbox:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as SandboxResourceId;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => [key, canonicalizeValue(entry)]);
  return Object.fromEntries(entries);
}

function openDurableController(
  options: DurableSandboxLifecycleOptions,
  dbPath: string,
  providerId: string,
): OpenedDurableController {
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(dbPath)) {
      throw new SandboxResourceSchemaError(
        `Durable sandbox lifecycle database does not exist at ${dbPath}; start local core migrations first.`,
      );
    }
    const openedDb = new DatabaseSync(dbPath);
    db = openedDb;
    openedDb.exec('PRAGMA busy_timeout = 5000');
    assertSandboxSchemaReady(openedDb, dbPath);
    const store = new SqliteSandboxResourceStore(
      openedDb,
      options.now ? { now: options.now } : {},
    );
    const provider = options.provider
      ?? new OpenSandboxProvider({
        providerId,
        instanceIdentity: resolveOpenSandboxInstanceIdentity(providerId, options.config.serverUrl),
        client: options.client,
      });
    const controller = new SandboxResourceController({ store, provider });
    let closed = false;
    return {
      controller,
      resolvePrincipalId: (binding) => resolvePersistedPrincipalId(openedDb, binding),
      close() {
        if (closed) {
          return;
        }
        closed = true;
        try {
          db?.close();
        } catch (error) {
          options.log?.(`Durable sandbox database close failed: ${sandboxErrorCode(error)}`);
        }
      },
    };
  } catch (error) {
    try {
      db?.close();
    } catch {}
    if (error instanceof SandboxResourceSchemaError) {
      throw error;
    }
    throw new SandboxResourceSchemaError(
      `Durable sandbox lifecycle could not open ${dbPath}: ${sandboxErrorCode(error)}.`,
    );
  }
}

function assertSandboxSchemaReady(db: DatabaseSync, dbPath: string): void {
  if (!sqliteTableExists(db, 'sandbox_resources')) {
    throw new SandboxResourceSchemaError(
      `Durable sandbox lifecycle requires table sandbox_resources in ${dbPath}; run local core migrations first.`,
    );
  }
  if (!sqliteTableExists(db, 'schema_migrations')) {
    throw new SandboxResourceSchemaError(
      `Durable sandbox lifecycle requires schema_migrations version >= ${MIN_SANDBOX_SCHEMA_VERSION} in ${dbPath}.`,
    );
  }
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations')
    .get() as { version?: number | bigint } | undefined;
  if (Number(row?.version ?? 0) < MIN_SANDBOX_SCHEMA_VERSION) {
    throw new SandboxResourceSchemaError(
      `Durable sandbox lifecycle requires schema_migrations version >= ${MIN_SANDBOX_SCHEMA_VERSION} in ${dbPath}.`,
    );
  }
}

function resolvePersistedPrincipalId(
  db: DatabaseSync,
  binding: SandboxBinding,
): string | undefined {
  try {
    if (binding.runId) {
      const run = db.prepare('SELECT principal_id FROM runs WHERE id = ?')
        .get(binding.runId) as { principal_id?: string | null } | undefined;
      const principalId = normalizeOptionalText(run?.principal_id);
      if (principalId) return principalId;
    }
    if (binding.threadId
      && sqliteTableExists(db, 'external_threads')
      && sqliteColumnExists(db, 'external_threads', 'principal_id')) {
      const thread = db.prepare(`
        SELECT principal_id FROM external_threads
        WHERE thread_id = ?
        ORDER BY updated_at DESC
        LIMIT 1
      `).get(binding.threadId) as { principal_id?: string | null } | undefined;
      return normalizeOptionalText(thread?.principal_id);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function sandboxErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; info?: { code?: unknown } };
    const code = typeof candidate.code === 'string'
      ? candidate.code
      : typeof candidate.info?.code === 'string'
        ? candidate.info.code
        : '';
    if (code.trim()) {
      return code.trim().toUpperCase().slice(0, 128);
    }
    if (error instanceof Error && error.name) {
      return error.name.toUpperCase().slice(0, 128);
    }
  }
  return 'UNKNOWN_ERROR';
}
