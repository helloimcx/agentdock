import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentLaunchConfig, AgentSandboxLaunchConfig, AgentSandboxLifecycle, AgentSandboxStateScope } from '@cc/plugin-sdk';
import {
  DEFAULT_SANDBOX_PROVIDER_ID,
  defaultSandboxProviderForProfile,
  defaultSandboxRuntimeImage,
  getDesktopDeploymentProfile,
  type DesktopConnectConfig,
  type DesktopProjectConfig,
  type DesktopSandboxCapabilities,
  type DesktopSandboxOptions,
  type DesktopSandboxProviderConfig,
  type DesktopSandboxRuntimeImage,
  type RuntimeConfigState,
} from '@cc/superai-contracts';
import type { OpenSandboxCreateInput } from './opensandbox-client.js';
import {
  collectSandboxCredentialValues,
  sanitizeManagedSandboxProviderEnv,
  stripModelProviderCredentialEnv,
  validateSandboxRuntimeArguments,
} from './sandbox-credential-isolation.js';

const DEFAULT_OPENSANDBOX_SERVER_URL = 'http://127.0.0.1:8080';
const DEFAULT_OPENSANDBOX_SERVER_URL_ENV = 'AGENTDOCK_OPENSANDBOX_SERVER_URL';
const DEFAULT_OPENSANDBOX_API_KEY_ENV = 'OPEN_SANDBOX_API_KEY';
export const DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV = 'AGENTDOCK_SANDBOX_STATE_HOST_ROOT';
const DEFAULT_PI_SANDBOX_IMAGE = 'agentdock/pi-acp:local';
const DEFAULT_SANDBOX_ACP_PORT = 8080;
const DEFAULT_SANDBOX_TIMEOUT_SECONDS = 7200;
const DEFAULT_SANDBOX_IDLE_SECONDS = 900;
const DEFAULT_SANDBOX_WARM_POOL_SIZE = 0;
const DEFAULT_SANDBOX_CPU = '1000m';
const DEFAULT_SANDBOX_MEMORY = '2Gi';
const DEFAULT_WORKSPACE_MOUNT_PATH = '/workspace';
const DEFAULT_STATE_MOUNT_PATH = '/agent-state';
const LEGACY_SANDBOX_CREDENTIAL_ISOLATION = false;
const SANDBOX_WARM_POOL_SUPPORTED = false;

function getProjectSandboxOptions(project: DesktopProjectConfig): DesktopSandboxOptions | null {
  const sandbox = project.agent?.options?.sandbox;
  return sandbox && typeof sandbox === 'object' ? sandbox : null;
}

export function isProjectSandboxEnabled(project: DesktopProjectConfig) {
  return Boolean(getProjectSandboxOptions(project)?.enabled);
}

export function normalizeSandboxLaunchConfig(input: {
  configState: RuntimeConfigState;
  project: DesktopProjectConfig;
  launchConfig: AgentLaunchConfig;
}): AgentSandboxLaunchConfig | undefined {
  const raw = getProjectSandboxOptions(input.project);
  if (!raw?.enabled) {
    return undefined;
  }
  const configDir = input.configState.baseDir;
  const userDataRoot = resolve(configDir, '..');
  const agentType = input.launchConfig.agentType || String(input.project.agent?.type || '').trim().toLowerCase() || 'agent';
  const desktopConfig = input.configState.config || {};
  const deploymentProfileId = String(raw.deployment_profile || desktopConfig.deployment_profile || process.env.AGENTDOCK_DEPLOYMENT_PROFILE || '').trim();
  const profile = getDesktopDeploymentProfile(deploymentProfileId);
  const sandboxProvider = resolveSandboxProvider(desktopConfig.sandbox_providers, raw, profile.id);
  const runtimeImage = resolveSandboxRuntimeImage(desktopConfig.sandbox_runtime_images, raw, agentType);
  const stateScope = normalizeStateScope(raw.state_scope);
  const warmPoolSize = normalizeNonNegativeInteger(raw.warm_pool_size, DEFAULT_SANDBOX_WARM_POOL_SIZE);
  const stateMountPath = normalizeAbsoluteContainerPath(
    raw.state_mount_path || runtimeImage.state_mount_path || profile.stateMountPath,
    DEFAULT_STATE_MOUNT_PATH,
  );
  const projectId = sanitizePathSegment(input.project.name, 'project');
  const rawOptions = input.project.agent?.options || {};
  const userId = sanitizePathSegment(String(rawOptions.user_id || (rawOptions as Record<string, unknown>).tenant_id || 'local'), 'local');
  const agentId = sanitizePathSegment(agentType, 'agent');
  const proxyCwd = resolveSandboxProxyCwd(configDir);
  const controlPlaneEnvKey = String(
    sandboxProvider.api_key_env || raw.api_key_env || DEFAULT_OPENSANDBOX_API_KEY_ENV,
  ).trim() || DEFAULT_OPENSANDBOX_API_KEY_ENV;
  const runtimeEnv = resolveSandboxRuntimeEnv(input, controlPlaneEnvKey);
  const runtimeCommand = normalizeRuntimeCommandForSandbox(agentType, input.launchConfig.command, runtimeImage.runtime_command);
  const runtimeArgs = normalizeRuntimeArgsForSandbox(agentType, input.launchConfig.args || [], runtimeImage.runtime_args);
  const entrypoint = normalizeEntrypoint(runtimeImage.entrypoint || raw.entrypoint);
  const providers = Array.isArray(input.project.agent?.providers) ? input.project.agent.providers : [];
  const runtimeSecretValues = [
    input.launchConfig.env?.[controlPlaneEnvKey],
    process.env[controlPlaneEnvKey],
    ...collectSandboxCredentialValues(input.launchConfig.env || {}),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  validateSandboxRuntimeArguments({
    command: runtimeCommand,
    args: runtimeArgs,
    entrypoint,
    providers,
    runtimeSecretValues,
  });
  const stateHostPath = buildSandboxStateHostPath({
    userDataRoot,
    userId,
    projectId,
    agentId,
    stateScope,
  });
  return {
    enabled: true,
    provider: String(raw.provider || sandboxProvider.type || 'opensandbox').trim() || 'opensandbox',
    providerId: normalizeSandboxProviderId(sandboxProvider),
    transport: normalizeSandboxTransport(runtimeImage.transport || raw.transport),
    serverUrl: normalizeServerUrl(sandboxProvider.server_url || raw.server_url || profile.openSandboxServerUrl),
    apiKeyEnv: controlPlaneEnvKey,
    image: String(runtimeImage.image || raw.image || defaultSandboxImage(agentType)).trim() || defaultSandboxImage(agentType),
    acpPort: normalizePositiveInteger(runtimeImage.acp_port || raw.acp_port, DEFAULT_SANDBOX_ACP_PORT),
    entrypoint,
    timeoutSeconds: normalizePositiveInteger(raw.timeout_seconds, DEFAULT_SANDBOX_TIMEOUT_SECONDS),
    lifecycle: normalizeSandboxLifecycle(raw.sandbox_lifecycle),
    idleSeconds: normalizePositiveInteger(raw.idle_seconds, DEFAULT_SANDBOX_IDLE_SECONDS),
    warmPoolSize,
    sandboxCapabilities: {
      credentialIsolation: LEGACY_SANDBOX_CREDENTIAL_ISOLATION,
      warmPool: SANDBOX_WARM_POOL_SUPPORTED,
      configuredWarmPoolSize: warmPoolSize,
      effectiveWarmPoolSize: 0,
    },
    cpu: String(raw.cpu || DEFAULT_SANDBOX_CPU).trim() || DEFAULT_SANDBOX_CPU,
    memory: String(raw.memory || DEFAULT_SANDBOX_MEMORY).trim() || DEFAULT_SANDBOX_MEMORY,
    userId,
    projectId,
    stateScope,
    workspaceHostPath: input.launchConfig.workDir,
    workspaceMountPath: normalizeAbsoluteContainerPath(
      raw.workspace_mount_path || runtimeImage.workspace_mount_path || profile.workspaceMountPath,
      DEFAULT_WORKSPACE_MOUNT_PATH,
    ),
    proxyCwd,
    stateHostPath,
    stateMountPath,
    stateMount: {
      userId,
      projectId,
      agentType,
      scope: stateScope,
      hostPath: stateHostPath,
      containerPath: stateMountPath,
    },
    runtimeCommand,
    runtimeArgs,
    runtimeEnv: normalizeRuntimeEnvForSandbox(agentType, runtimeEnv, stateMountPath),
  };
}

function resolveSandboxRuntimeEnv(input: {
  configState: RuntimeConfigState;
  project: DesktopProjectConfig;
  launchConfig: AgentLaunchConfig;
}, controlPlaneEnvKey: string) {
  const launchEnv = { ...(input.launchConfig.env || {}) };
  delete launchEnv[controlPlaneEnvKey];
  delete launchEnv[DEFAULT_OPENSANDBOX_API_KEY_ENV];
  const managedCredentialBoundary = Boolean(String(input.configState.databasePath || '').trim());
  if (!managedCredentialBoundary) {
    return launchEnv;
  }
  const providers = Array.isArray(input.project.agent?.providers) ? input.project.agent.providers : [];
  return sanitizeManagedSandboxProviderEnv({
    env: launchEnv,
    providers,
    runtimeSecretEnvKeys: [controlPlaneEnvKey, DEFAULT_OPENSANDBOX_API_KEY_ENV],
  }).env;
}

function normalizeSandboxProviderId(provider: DesktopSandboxProviderConfig) {
  return String(provider.id || DEFAULT_SANDBOX_PROVIDER_ID).trim() || DEFAULT_SANDBOX_PROVIDER_ID;
}

export function describeSandboxCapabilities(
  config: DesktopConnectConfig | null | undefined,
): DesktopSandboxCapabilities {
  const projects = Array.isArray(config?.projects) ? config.projects : [];
  const sandboxProjects = projects.filter((project) => isProjectSandboxEnabled(project));
  const configuredWarmPoolSize = sandboxProjects.reduce((total, project) => {
    const raw = getProjectSandboxOptions(project)?.warm_pool_size;
    return total + normalizeNonNegativeInteger(raw, DEFAULT_SANDBOX_WARM_POOL_SIZE);
  }, 0);
  const warnings: string[] = [];
  if (sandboxProjects.length > 0 && !LEGACY_SANDBOX_CREDENTIAL_ISOLATION) {
    warnings.push(
      'Managed/durable OpenSandbox strips model-provider credentials fail-closed without an active model proxy; legacy OpenSandbox may materialize them. credentialIsolation=false.',
    );
  }
  if (configuredWarmPoolSize > 0) {
    warnings.push(
      `warm_pool_size=${configuredWarmPoolSize} is reserved and unsupported; effectiveWarmPoolSize=0.`,
    );
  }
  return {
    credentialIsolation: LEGACY_SANDBOX_CREDENTIAL_ISOLATION,
    warmPool: SANDBOX_WARM_POOL_SUPPORTED,
    configuredWarmPoolSize,
    effectiveWarmPoolSize: 0,
    warnings,
  };
}

function buildSandboxStateHostPath(input: {
  userDataRoot: string;
  userId: string;
  projectId: string;
  agentId: string;
  stateScope: string;
}): string {
  const stateHostRoot = String(process.env[DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV] || '').trim() || resolve(input.userDataRoot, 'sandbox-state');
  const stateHostPath = resolve(
    stateHostRoot,
    'users',
    input.userId,
    ...(input.stateScope === 'user'
      ? ['agents', input.agentId]
      : ['projects', input.projectId, 'agents', input.agentId]),
    ...(input.stateScope === 'thread'
      ? ['threads', '${LOCAL_AI_THREAD_ID}', 'state']
      : input.stateScope === 'run'
        ? ['runs', '${AGENTDOCK_SANDBOX_RUN_ID}', 'state']
        : ['state']),
  );
  if (stateHostPath && !stateHostPath.includes('${')) {
    mkdirSync(stateHostPath, { recursive: true, mode: 0o700 });
  }
  return stateHostPath;
}

function resolveSandboxProvider(
  providers: DesktopSandboxProviderConfig[] | undefined,
  raw: DesktopSandboxOptions,
  profileId: string,
): DesktopSandboxProviderConfig {
  const providerId = String(raw.provider_id || '').trim();
  const selected = Array.isArray(providers)
    ? providers.find((provider) => provider.id === providerId)
      || providers.find((provider) => provider.id === DEFAULT_SANDBOX_PROVIDER_ID)
    : undefined;
  if (selected) {
    return selected;
  }
  if (raw.server_url || raw.api_key_env || raw.provider) {
    return {
      id: providerId || DEFAULT_SANDBOX_PROVIDER_ID,
      type: raw.provider || 'opensandbox',
      name: 'OpenSandbox',
      server_url: raw.server_url || defaultOpenSandboxServerUrl(),
      api_key_env: raw.api_key_env || DEFAULT_OPENSANDBOX_API_KEY_ENV,
    };
  }
  return {
    ...defaultSandboxProviderForProfile(profileId),
    server_url: defaultOpenSandboxServerUrl(),
  };
}

function resolveSandboxRuntimeImage(
  images: DesktopSandboxRuntimeImage[] | undefined,
  raw: DesktopSandboxOptions,
  agentType: string,
): DesktopSandboxRuntimeImage {
  const runtimeImageId = String(raw.runtime_image_id || '').trim();
  const selected = Array.isArray(images)
    ? images.find((image) => image.id === runtimeImageId)
      || images.find((image) => image.agent_type === agentType)
    : undefined;
  if (selected) {
    const fallback = defaultSandboxRuntimeImage(agentType);
    return {
      ...selected,
      transport: normalizeSandboxTransport(selected.transport || fallback.transport),
    };
  }
  if (raw.image || raw.transport || raw.acp_port || raw.entrypoint || raw.workspace_mount_path || raw.state_mount_path) {
    const fallback = defaultSandboxRuntimeImage(agentType);
    return {
      id: runtimeImageId || fallback.id,
      agent_type: agentType,
      image: raw.image || fallback.image,
      transport: normalizeSandboxTransport(raw.transport || fallback.transport),
      acp_port: normalizePositiveInteger(raw.acp_port, fallback.acp_port),
      entrypoint: raw.entrypoint || fallback.entrypoint,
      workspace_mount_path: raw.workspace_mount_path || fallback.workspace_mount_path,
      state_mount_path: raw.state_mount_path || fallback.state_mount_path,
    };
  }
  return defaultSandboxRuntimeImage(agentType);
}

export function resolveSandboxStateHostPath(config: AgentSandboxLaunchConfig, threadId: string, runId: string) {
  if (!config.stateHostPath) {
    return '';
  }
  const resolved = config.stateHostPath
    .replaceAll('${LOCAL_AI_THREAD_ID}', sanitizePathSegment(threadId, 'thread'))
    .replaceAll('${AGENTDOCK_SANDBOX_RUN_ID}', sanitizePathSegment(runId, 'run'));
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

export function cleanupRunScopedState(config: AgentSandboxLaunchConfig, statePath: string) {
  if (config.stateScope !== 'run' || !statePath || !existsSync(statePath)) {
    return;
  }
  rmSync(statePath, { recursive: true, force: true });
}

export function materializeSandboxLaunchConfig(config: AgentSandboxLaunchConfig, env: NodeJS.ProcessEnv): AgentSandboxLaunchConfig {
  const threadId = String(env.LOCAL_AI_THREAD_ID || 'thread');
  const runId = String(env.AGENTDOCK_SANDBOX_RUN_ID || 'run');
  const stateHostPath = resolveSandboxStateHostPath(config, threadId, runId);
  return {
    ...config,
    stateHostPath,
  };
}

function defaultSandboxImage(agentType: string) {
  return agentType === 'pi' ? DEFAULT_PI_SANDBOX_IMAGE : `agentdock/${agentType}-acp:local`;
}

function normalizeServerUrl(value?: string) {
  const fallback = defaultOpenSandboxServerUrl();
  return String(value || fallback).trim().replace(/\/+$/, '') || fallback;
}

export function defaultOpenSandboxServerUrl(env: NodeJS.ProcessEnv = process.env) {
  return String(env[DEFAULT_OPENSANDBOX_SERVER_URL_ENV] || DEFAULT_OPENSANDBOX_SERVER_URL)
    .trim()
    .replace(/\/+$/, '') || DEFAULT_OPENSANDBOX_SERVER_URL;
}

function normalizeStateScope(value?: string): AgentSandboxStateScope {
  return value === 'user' || value === 'thread' || value === 'run' ? value : 'project';
}

function normalizeSandboxTransport(_value?: string): 'http-ndjson' {
  return 'http-ndjson';
}

function normalizeSandboxLifecycle(value?: string): AgentSandboxLifecycle {
  return value === 'per_run' ? 'per_run' : 'per_thread';
}

function normalizePositiveInteger(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function normalizeNonNegativeInteger(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function normalizeAbsoluteContainerPath(value: unknown, fallback: string) {
  const normalized = String(value || '').trim();
  return normalized.startsWith('/') ? normalized : fallback;
}

function normalizeEntrypoint(value: unknown) {
  if (Array.isArray(value)) {
    const entries = value.map((entry) => String(entry || '').trim()).filter(Boolean);
    if (entries.length > 0) {
      return entries;
    }
  }
  return ['node', '/opt/agentdock/acp-bridge.mjs'];
}

function normalizeRuntimeEnvForSandbox(agentType: string, env: Record<string, string>, stateMountPath: string) {
  const output: Record<string, string> = {
    ...env,
    AGENTDOCK_SANDBOX_AGENT_TYPE: agentType,
  };
  if (agentType === 'pi') {
    output.PI_CODING_AGENT_DIR = `${stateMountPath}/pi`;
    output.PI_ACP_PI_COMMAND = '/usr/local/bin/pi';
  }
  if (agentType === 'hermes') {
    output.HERMES_HOME = `${stateMountPath}/hermes`;
  }
  return output;
}

function normalizeRuntimeCommandForSandbox(agentType: string, command: string, override?: string) {
  const runtimeCommand = String(override || '').trim();
  if (runtimeCommand) {
    return runtimeCommand;
  }
  return agentType === 'pi' ? '/usr/local/bin/pi-acp' : command;
}

function normalizeRuntimeArgsForSandbox(agentType: string, args: string[], override?: string[]) {
  if (Array.isArray(override)) {
    return override.map((entry) => String(entry || '').trim()).filter(Boolean);
  }
  return agentType === 'pi' ? [] : args;
}

export function sandboxProxyScriptPath() {
  if (typeof __dirname === 'string' && __dirname) {
    return resolve(__dirname, 'sandbox-stdio-proxy.js');
  }
  return resolve(
    process.cwd(),
    'dist-electron',
    'apps',
    'daemon',
    'src',
    'sandbox',
    'sandbox-stdio-proxy.js',
  );
}

function resolveSandboxProxyCwd(configDir: string) {
  const candidates = [
    String(process.env.AI_WORKSTATION_USER_DATA_DIR || '').trim(),
    configDir,
    process.cwd(),
    '/tmp',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || process.cwd();
}

export function sandboxProxyLaunchEnv(config: AgentSandboxLaunchConfig) {
  return {
    AGENTDOCK_SANDBOX_CONFIG: JSON.stringify(config),
  };
}

export function buildOpenSandboxCreateInput(
  config: AgentSandboxLaunchConfig,
  env: NodeJS.ProcessEnv,
): OpenSandboxCreateInput {
  const runId = String(env.AGENTDOCK_SANDBOX_RUN_ID || '').trim();
  const threadId = String(env.LOCAL_AI_THREAD_ID || '').trim();
  const workspaceId = String(env.LOCAL_AI_WORKSPACE_ID || config.projectId).trim();
  const durableBoundary = Boolean(String(env.AGENTDOCK_SANDBOX_DB_PATH || '').trim());
  validateSandboxRuntimeArguments({
    command: config.runtimeCommand || '',
    args: config.runtimeArgs || [],
    entrypoint: config.entrypoint || [],
    runtimeSecretValues: [
      config.apiKeyEnv ? config.runtimeEnv[config.apiKeyEnv] : undefined,
      config.apiKeyEnv ? env[config.apiKeyEnv] : undefined,
      ...collectSandboxCredentialValues(config.runtimeEnv),
      ...collectSandboxCredentialValues(env),
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0),
  });
  const baseRuntimeEnv = durableBoundary
    ? stripModelProviderCredentialEnv(config.runtimeEnv).env
    : config.runtimeEnv;
  const runtimeEnv = buildOpenSandboxRuntimeEnv(config, baseRuntimeEnv, { workspaceId, threadId, runId });
  const volumes = buildOpenSandboxVolumes(config);
  return {
    image: config.image,
    entrypoint: config.entrypoint,
    env: runtimeEnv,
    metadata: {
      userId: metadataLabel(config.userId, 'local'),
      projectId: metadataLabel(config.projectId, 'project'),
      workspaceId: metadataLabel(workspaceId, 'workspace'),
      threadId: metadataLabel(threadId, 'thread'),
      runId: metadataLabel(runId, 'run'),
      agentType: metadataLabel(String(baseRuntimeEnv.AGENTDOCK_SANDBOX_AGENT_TYPE || ''), 'agent'),
      stateScope: metadataLabel(config.stateScope, 'project'),
    },
    volumes,
    ports: [config.acpPort],
    timeoutSeconds: config.timeoutSeconds,
    cpu: config.cpu,
    memory: config.memory,
  };
}

function buildOpenSandboxRuntimeEnv(
  config: AgentSandboxLaunchConfig,
  baseRuntimeEnv: NodeJS.ProcessEnv,
  ids: { workspaceId: string; threadId: string; runId: string },
) {
  const sanitizedBaseRuntimeEnv = { ...baseRuntimeEnv };
  const configuredApiKeyEnv = String(config.apiKeyEnv || '').trim();
  if (configuredApiKeyEnv) delete sanitizedBaseRuntimeEnv[configuredApiKeyEnv];
  return {
    ...sanitizedBaseRuntimeEnv,
    LOCAL_AI_WORKSPACE_ID: ids.workspaceId,
    LOCAL_AI_THREAD_ID: ids.threadId,
    LOCAL_AI_WORKSPACE_PATH: config.workspaceMountPath,
    AGENTDOCK_ACP_PORT: String(config.acpPort),
    AGENTDOCK_SANDBOX_RUN_ID: ids.runId,
    AGENTDOCK_SANDBOX_USER_ID: config.userId,
    AGENTDOCK_SANDBOX_PROJECT_ID: config.projectId,
    AGENTDOCK_SANDBOX_AGENT_TYPE: baseRuntimeEnv.AGENTDOCK_SANDBOX_AGENT_TYPE || '',
    AGENTDOCK_ACP_COMMAND: config.runtimeCommand,
    AGENTDOCK_ACP_ARGS: JSON.stringify(config.runtimeArgs || []),
    AGENTDOCK_ACP_CWD: config.workspaceMountPath,
    AGENTDOCK_ACP_STATE_DIRS: JSON.stringify([
      config.stateMountPath,
      ...Object.entries(baseRuntimeEnv)
        .filter(([key]) => key.endsWith('_DIR'))
        .map(([, value]) => value),
    ].filter(Boolean)),
  };
}

function buildOpenSandboxVolumes(config: AgentSandboxLaunchConfig) {
  const volumes = [
    {
      host: config.workspaceHostPath,
      container: config.workspaceMountPath,
      mode: 'rw',
    },
  ];
  if (config.stateHostPath) {
    volumes.push({
      host: config.stateHostPath,
      container: config.stateMountPath,
      mode: 'rw',
    });
  }
  return volumes;
}

function metadataLabel(value: string, fallback: string) {
  const sanitized = sanitizePathSegment(value, fallback).replaceAll('_', '-');
  const trimmed = sanitized.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '') || fallback;
  if (trimmed.length <= 63) {
    return trimmed;
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  return `${trimmed.slice(0, 54).replace(/[^a-zA-Z0-9]+$/g, '')}-${hash}`;
}

export function sanitizePathSegment(value: string, fallback: string) {
  const sanitized = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..') return fallback;
  return sanitized;
}
