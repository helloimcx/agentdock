import { createHash } from 'node:crypto';
import { delimiter, win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { DesktopBridgeEvent } from '@cc/superai-contracts';
import { LocalCoreAcpStore } from './local-core-acp-store.js';
import { LocalCoreAcpTransport } from './local-core-acp-transport.js';
import type { AcpSessionState, LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import { getChannelPlatformBase, getChannelPlatformInstanceId, routeTypeForPlatform } from '../scheduler/scheduled-job-route.js';
import { getPathEnv } from '../runtime/env-utils.js';
import type { AgentMcpServerConfig } from '@cc/plugin-sdk';
import { buildRunCapabilityEnv, stripDaemonPrivateEnv } from '../runtime/auth/agent-env.js';

type AcpWireNameValue = { name: string; value: string };

type AcpWireMcpServer = {
  name: string;
  type: AgentMcpServerConfig['type'];
  command?: string;
  args?: string[];
  env?: AcpWireNameValue[];
  url?: string;
  headers?: AcpWireNameValue[];
};

function toAcpNameValuePairs(record: Record<string, string> | undefined): AcpWireNameValue[] {
  return Object.entries(record || {}).map(([name, value]) => ({ name, value }));
}

// The ACP session/new|load `mcpServers` field takes the wire shape only — the
// local `enabled` flag is filtered out before the list leaves Local AI Core.
// The ACP schema makes stdio entries require args/env arrays and http/sse
// entries require a headers array; omitting them makes runtimes reject the
// whole session request with "Invalid params".
function toAcpMcpServers(config: LocalCoreProjectConfig): AcpWireMcpServer[] {
  return (config.mcpServers || [])
    .filter((server) => server.enabled !== false)
    .map((server) => {
      const wire: AcpWireMcpServer = { name: server.name, type: server.type };
      if (server.type === 'http' || server.type === 'sse') {
        if (server.url) wire.url = server.url;
        wire.headers = toAcpNameValuePairs(server.headers);
        return wire;
      }
      if (server.command) wire.command = server.command;
      wire.args = server.args && server.args.length > 0 ? [...server.args] : [];
      wire.env = toAcpNameValuePairs(server.env);
      return wire;
    });
}

type LocalCoreAcpSessionCoordinatorOptions = {
  store: LocalCoreAcpStore;
  transport: LocalCoreAcpTransport;
  runThreadMap: Map<string, string>;
  cliBinDir?: string;
  localCoreBase?: string;
  emitBridge: (event: DesktopBridgeEvent) => void;
  log?: (message: string) => void;
  onRunStopped?: (runId: string) => void;
  onBeforeInterrupt?: (runId: string, reason: string) => Promise<{ blocked: boolean; parked: number }>;
  onSessionClosed?: (runId: string, reason: string) => Promise<{ blocked: boolean; parked: number }>;
};

type EnsureSessionOptions = {
  permissionMode?: string;
  runtimeEnv?: Record<string, string>;
  runId?: string;
};

const RUNTIME_RESERVED_ENV = new Set([
  'LOCAL_AI_CORE_BASE', 'LOCAL_AI_WORKSPACE_ID', 'LOCAL_AI_THREAD_ID', 'LOCAL_AI_WORKSPACE_PATH',
  'LOCAL_AI_PLATFORM', 'LOCAL_AI_PLATFORM_INSTANCE_ID', 'LOCAL_AI_CHAT_ID', 'LOCAL_AI_PLATFORM_USER_ID', 'LOCAL_AI_ROUTE_TYPE',
  'AGENTDOCK_SANDBOX_RUN_ID', 'AGENTDOCK_BUTLER_CONTEXT_TOKEN', 'AGENTDOCK_LOCAL_CORE_URL', 'AGENTDOCK_MESH_NODE_ID', 'AGENTDOCK_MESH_SHELL_TOKEN',
  'AGENTDOCK_MESH_ADMIN_TOKEN', 'AGENTDOCK_MESH_TIMEOUT_MS', 'AGENTDOCK_MESH_NODE_PLATFORM', 'AGENTDOCK_MESH_NODE_LABEL',
  'AGENTDOCK_MESH_CWD_DIR', 'AGENTDOCK_RUN_TOKEN', 'AGENTDOCK_RUN_CAPABILITY_RUN_ID', 'AGENTDOCK_API_TOKEN', 'AGENTDOCK_API_TOKEN_FILE',
  'AGENTDOCK_EXTERNAL_API_TOKEN', 'AGENTDOCK_EXTERNAL_API_TOKEN_FILE', 'AGENTDOCK_RUN_TOKEN_SECRET',
  'AGENTDOCK_RUN_TOKEN_SECRET_FILE', 'AGENTDOCK_SECRETS_KEY', 'AGENTDOCK_SECRETS_KEY_FILE',
  'AGENTDOCK_API_AUTH_MODE', 'AGENTDOCK_ALLOWED_ORIGINS', 'AGENTDOCK_COOKIE_SECURE',
  'TMPDIR', 'TMP', 'TEMP', 'PATH', 'SHELL', 'CLAUDE_CODE_SHELL',
  'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB', 'ELECTRON_RUN_AS_NODE',
]);

function buildMeshLaunchEnv(config?: LocalCoreProjectConfig): Record<string, string> {
  if (config?.execution?.mode !== 'mesh') return {};
  const launchKeys = ['AGENTDOCK_LOCAL_CORE_URL', 'AGENTDOCK_MESH_NODE_ID', 'AGENTDOCK_MESH_SHELL_TOKEN',
    'AGENTDOCK_MESH_TIMEOUT_MS', 'AGENTDOCK_MESH_NODE_PLATFORM', 'AGENTDOCK_MESH_NODE_LABEL',
    'AGENTDOCK_MESH_CWD_DIR', 'TMPDIR', 'TMP', 'TEMP'];
  return Object.fromEntries(launchKeys.flatMap((key) => config.env?.[key] === undefined ? [] : [[key, config.env[key]]]));
}

function buildTrustedAgentEnv(store: LocalCoreAcpStore, threadId: string, existingPath: string, runId: string,
  localCoreBase: string | undefined, cliBinDir: string | undefined): Record<string, string> | undefined {
  const row = store.getThreadRow(threadId);
  if (!row) return undefined;
  const env: Record<string, string> = { LOCAL_AI_CORE_BASE: localCoreBase || 'http://127.0.0.1:9831/api/local/v1',
    LOCAL_AI_WORKSPACE_ID: row.workspace_id, LOCAL_AI_THREAD_ID: threadId,
    ...(runId ? { AGENTDOCK_SANDBOX_RUN_ID: runId } : {}) };
  const workspace = store.getWorkspaceRegistryEntry(row.workspace_id);
  if (workspace?.path) env.LOCAL_AI_WORKSPACE_PATH = workspace.path;
  const binding = store.getPlatformThreadBindingByThreadId(threadId);
  if (binding) applyPlatformBindingEnv(env, binding);
  env.PATH = buildAgentPath(existingPath, cliBinDir);
  return env;
}

function applyPlatformBindingEnv(env: Record<string, string>, binding: NonNullable<ReturnType<LocalCoreAcpStore['getPlatformThreadBindingByThreadId']>>) {
  env.LOCAL_AI_PLATFORM = getChannelPlatformBase(binding.platform);
  env.LOCAL_AI_ROUTE_TYPE = routeTypeForPlatform(binding.platform);
  const instanceId = getChannelPlatformInstanceId(binding.platform);
  if (instanceId) env.LOCAL_AI_PLATFORM_INSTANCE_ID = instanceId;
  env.LOCAL_AI_CHAT_ID = binding.chat_id;
  env.LOCAL_AI_PLATFORM_USER_ID = binding.platform_user_id;
}

function filterRuntimeOverrides(runtimeEnv: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(stripDaemonPrivateEnv(runtimeEnv))
      .filter(([key]) => !isReservedRuntimeEnvKey(key)),
  );
}

function isReservedRuntimeEnvKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return normalized.startsWith('LD_')
    || normalized.startsWith('DYLD_')
    || RUNTIME_RESERVED_ENV.has(normalized);
}

function bindMeshLacMcpContext(config: LocalCoreProjectConfig, runtimeEnv: Record<string, string>): LocalCoreProjectConfig {
  if (config.execution?.mode !== 'mesh') return config;
  const contextKeys = [
    'LOCAL_AI_CORE_BASE', 'LOCAL_AI_WORKSPACE_ID', 'LOCAL_AI_THREAD_ID', 'LOCAL_AI_PLATFORM',
    'LOCAL_AI_PLATFORM_INSTANCE_ID', 'LOCAL_AI_CHAT_ID', 'LOCAL_AI_PLATFORM_USER_ID', 'LOCAL_AI_ROUTE_TYPE', 'AGENTDOCK_SANDBOX_RUN_ID',
    'AGENTDOCK_BUTLER_CONTEXT_TOKEN', 'AGENTDOCK_RUN_TOKEN',
  ];
  const contextEnv = Object.fromEntries(contextKeys.flatMap((key) => runtimeEnv[key] === undefined ? [] : [[key, runtimeEnv[key]]])) as Record<string, string>;
  return {
    ...config,
    mcpServers: (config.mcpServers || []).map((server) => server.name === 'agentdock-lac-control'
      ? { ...server, env: { ELECTRON_RUN_AS_NODE: '1', ...contextEnv } }
      : server),
  };
}

type ResolvedSessionLaunch = {
  permissionMode: string;
  runtimeEnv: Record<string, string>;
  sessionConfig: LocalCoreProjectConfig;
  configKey: string;
  runtimeEnvKey: string;
};

function resolveLaunchPermissionMode(store: LocalCoreAcpStore, threadId: string, permissionModeOverride = '') {
  const row = store.getThreadRow(threadId);
  const mode = String(permissionModeOverride || row?.agent_mode || '').trim();
  return !mode || mode === 'default' ? '' : mode;
}

function buildRuntimeEnvKey(runtimeEnv: Record<string, string> = {}, butlerCapability = '', runId = '') {
  return Object.keys(runtimeEnv)
    .sort()
    .map((key) => `${key}=${runtimeEnv[key]}`)
    .concat(butlerCapability ? [`AGENTDOCK_BUTLER_CONTEXT_TOKEN=${butlerCapability}`] : [])
    .concat(runId ? [`AGENTDOCK_RUN_CAPABILITY_RUN_ID=${runId}`] : [])
    .join('\n');
}

function buildAgentRuntimeEnv(store: LocalCoreAcpStore, threadId: string, existingPath: string,
  runtimeEnv: Record<string, string>, runId: string, config: LocalCoreProjectConfig | undefined,
  localCoreBase: string | undefined, cliBinDir: string | undefined): Record<string, string> {
  const capability = runId && store.submissions.byRun(runId)?.threadId === threadId
    ? store.butler?.issueAgentCapability(threadId, runId)
    : undefined;
  const trustedEnv = buildTrustedAgentEnv(store, threadId, existingPath, runId, localCoreBase, cliBinDir);
  if (!trustedEnv) return {};
  return {
    ...trustedEnv,
    ...buildMeshLaunchEnv(config),
    ...filterRuntimeOverrides(runtimeEnv),
    ...trustedEnv,
    ...buildRunCapabilityEnv({ runId, threadId, workspaceId: config?.workspaceId }),
    ...(runId ? { AGENTDOCK_SANDBOX_RUN_ID: runId } : {}),
    LOCAL_AI_THREAD_ID: threadId,
    ...(capability ? { AGENTDOCK_BUTLER_CONTEXT_TOKEN: capability } : {}),
  };
}

function resolveSessionLaunch(
  options: LocalCoreAcpSessionCoordinatorOptions,
  threadId: string,
  config: LocalCoreProjectConfig,
  launchOptions: EnsureSessionOptions,
): ResolvedSessionLaunch {
  const permissionMode = resolveLaunchPermissionMode(options.store, threadId, launchOptions.permissionMode);
  const baseEnv = {
    ...process.env,
    ...config.env,
  };
  const runtimeEnv = buildAgentRuntimeEnv(options.store, threadId, getPathEnv(baseEnv), launchOptions.runtimeEnv || {},
    launchOptions.runId || '', config, options.localCoreBase, options.cliBinDir);
  const sessionConfig = bindMeshLacMcpContext(config, runtimeEnv);
  return {
    permissionMode,
    runtimeEnv,
    sessionConfig,
    configKey: buildLaunchConfigKey(sessionConfig),
    runtimeEnvKey: buildRuntimeEnvKey(
      launchOptions.runtimeEnv,
      runtimeEnv.AGENTDOCK_BUTLER_CONTEXT_TOKEN,
      launchOptions.runId || '',
    ),
  };
}

function buildLaunchConfigKey(config: LocalCoreProjectConfig) {
  return JSON.stringify({
    agentType: config.agentType,
    workDir: config.workDir,
    command: config.command,
    args: config.args || [],
    env: config.env || {},
    model: config.model || '',
    execution: config.execution || null,
    sandbox: config.sandbox || null,
    mcpServers: toAcpMcpServers(config),
  });
}

function buildSessionProviderKey(config: LocalCoreProjectConfig) {
  const env = config.env || {};
  const rawApiKey = env.OPENAI_API_KEY || env.HERMES_API_KEY || env.ANTHROPIC_API_KEY || '';
  const keyHash = rawApiKey ? createHash('sha256').update(rawApiKey).digest('hex').slice(0, 16) : '';
  return JSON.stringify({
    agentType: config.agentType,
    model: config.model || '',
    baseUrl: env.OPENAI_BASE_URL || env.HERMES_BASE_URL || env.ANTHROPIC_BASE_URL || '',
    keyHash,
    executionMode: config.execution?.mode || 'local',
    executionNodeId: config.execution?.nodeId || '',
  });
}

// A warm session may only be reused when the permission mode, launch config,
// and runtime env are all unchanged — any drift would silently run the next
// turn on stale provider/model/env state.
function canReuseSession(existing: AcpSessionState | undefined, launch: ResolvedSessionLaunch): existing is AcpSessionState {
  return Boolean(
    existing
    && !existing.closed
    && existing.sessionId
    && existing.launchPermissionMode === launch.permissionMode
    && existing.launchConfigKey === launch.configKey
    && existing.launchRuntimeEnvKey === launch.runtimeEnvKey,
  );
}

function resolveStoredSessionIdentity(row: ReturnType<LocalCoreAcpStore['getThreadRow']>, providerKey: string) {
  const storedSessionId = row?.acp_session_id;
  const hasProviderMismatch = Boolean(row?.acp_launch_config_key && row.acp_launch_config_key !== providerKey);
  const canLoad = Boolean(storedSessionId && row?.acp_supports_load && !hasProviderMismatch);
  return { storedSessionId, hasProviderMismatch, canLoad };
}

function sanitizeProviderKeyForLog(key?: string | null) {
  if (!key) return 'none';
  try {
    const parsed = JSON.parse(key);
    if (parsed && typeof parsed === 'object') {
      const { apiKey: _removed, ...rest } = parsed as Record<string, unknown>;
      return JSON.stringify(rest);
    }
  } catch {
    // ignore
  }
  return 'fingerprint';
}

export class LocalCoreAcpSessionCoordinator {
  private readonly sessions = new Map<string, AcpSessionState>();

  constructor(private readonly options: LocalCoreAcpSessionCoordinatorOptions) {}

  getSession(threadId: string) {
    return this.sessions.get(threadId);
  }

  closeAll() {
    for (const session of this.sessions.values()) {
      const runId = session.currentRunId;
      if (runId) this.options.onRunStopped?.(runId);
      this.clearIdleClose(session);
      this.options.transport.closeSession(session);
      this.sweepClosedSession(session, runId, 'session_closed_all');
    }
    this.sessions.clear();
  }

  closeThreadSession(threadId: string) {
    const session = this.sessions.get(threadId);
    if (!session) {
      return;
    }
    const runId = session.currentRunId;
    if (runId) this.options.onRunStopped?.(runId);
    this.clearIdleClose(session);
    this.options.transport.closeSession(session);
    this.sessions.delete(threadId);
    this.sweepClosedSession(session, runId, 'session_closed');
  }

  private sweepClosedSession(session: AcpSessionState, runId: string | null, reason: string) {
    if (!runId) return;
    session.pendingPermissionByRun?.delete(runId);
    const callback = this.options.onSessionClosed;
    if (!callback) return;
    void Promise.resolve(callback(runId, reason)).catch((error) => {
      this.options.log?.(`ACP session close operation sweep failed for ${runId}: ${String(error)}`);
    });
  }

  releaseThreadSession(threadId: string, config: LocalCoreProjectConfig) {
    if (config.sandbox?.enabled && (config.sandbox.lifecycle === 'per_run' || config.sandbox.stateScope === 'run')) {
      this.closeThreadSession(threadId);
      return;
    }
    const session = this.sessions.get(threadId);
    if (!session || session.closed) {
      return;
    }
    if (config.sandbox?.enabled) {
      this.scheduleIdleClose(session, config.sandbox.idleSeconds, 'sandbox');
      return;
    }
    const envIdle = process.env.AGENTDOCK_ACP_IDLE_SECONDS ? Number(process.env.AGENTDOCK_ACP_IDLE_SECONDS) : NaN;
    const idleSeconds = Number.isFinite(envIdle) && envIdle > 0 ? envIdle : 900;
    this.scheduleIdleClose(session, idleSeconds, 'local');
  }

  async ensureSession(
    threadId: string,
    bridgeSessionKey: string,
    config: LocalCoreProjectConfig,
    options: EnsureSessionOptions = {},
  ) {
    const existing = this.sessions.get(threadId);
    const launch = resolveSessionLaunch(this.options, threadId, config, options);
    if (canReuseSession(existing, launch)) {
      this.clearIdleClose(existing);
      this.options.log?.(`[acp.session:${threadId}] reuse existing session mode=${config.sandbox?.enabled ? 'sandbox' : 'local'}`);
      return existing;
    }
    if (existing) {
      this.closeThreadSession(threadId);
    }
    const startedAt = Date.now();
    const session = this.spawnSessionForLaunch(threadId, bridgeSessionKey, config, launch);
    // launch.sessionConfig (not the raw config) must flow into session/load
    // and session/new: in mesh mode bindMeshLacMcpContext injects the LAC
    // context env into the agentdock-lac-control MCP server payload.
    await this.attachSessionIdentity(threadId, session, launch.sessionConfig, launch.permissionMode, startedAt);
    this.options.log?.(`[acp.session:${threadId}] ready in ${Date.now() - startedAt}ms`);
    return session;
  }

  private spawnSessionForLaunch(
    threadId: string,
    bridgeSessionKey: string,
    config: LocalCoreProjectConfig,
    launch: ResolvedSessionLaunch,
  ) {
    this.options.log?.(`[acp.session:${threadId}] spawn mode=${config.sandbox?.enabled ? 'sandbox' : 'local'} transport=${config.execution?.transport || 'stdio'}`);
    const session = this.options.transport.spawnSession({
      threadId,
      bridgeSessionKey,
      config: launch.sessionConfig,
      runtimeEnv: launch.runtimeEnv,
    });
    session.launchPermissionMode = launch.permissionMode;
    session.launchConfigKey = launch.configKey;
    session.launchRuntimeEnvKey = launch.runtimeEnvKey;
    this.sessions.set(threadId, session);
    return session;
  }

  private async attachSessionIdentity(
    threadId: string,
    session: AcpSessionState,
    config: LocalCoreProjectConfig,
    permissionMode: string,
    startedAt: number,
  ) {
    await this.options.transport.initializeSession(session);
    this.options.log?.(`[acp.session:${threadId}] initialize done in ${Date.now() - startedAt}ms`);
    const row = this.options.store.getThreadRow(threadId);
    const providerKey = buildSessionProviderKey(config);
    const identity = resolveStoredSessionIdentity(row, providerKey);
    if (identity.hasProviderMismatch && identity.storedSessionId) {
      this.options.log?.(
        `[acp.session:${threadId}] provider configuration mismatch (stored=${sanitizeProviderKeyForLog(row?.acp_launch_config_key)} current=${sanitizeProviderKeyForLog(providerKey)}); ` +
        `discarding stale session ${identity.storedSessionId} to prevent provider/model pollution`,
      );
    }
    if (identity.canLoad && session.supportsLoad && identity.storedSessionId) {
      await this.tryLoadStoredSession(threadId, session, identity.storedSessionId, config);
    }
    if (!session.sessionId) {
      await this.createFreshSession(threadId, session, config, permissionMode, providerKey, startedAt);
    } else if (!row?.acp_launch_config_key) {
      this.options.store.updateThreadSession(threadId, session.sessionId, session.supportsLoad, providerKey);
    }
  }

  private async tryLoadStoredSession(
    threadId: string,
    session: AcpSessionState,
    storedSessionId: string,
    config: LocalCoreProjectConfig,
  ) {
    try {
      session.loadReplayMode = true;
      await this.options.transport.request(session, 'session/load', {
        sessionId: storedSessionId,
        cwd: acpSessionCwd(config),
        mcpServers: toAcpMcpServers(config),
      }, 30000);
      session.sessionId = storedSessionId;
    } catch (error) {
      this.options.log?.(`ACP loadSession failed for ${threadId}; creating a fresh session instead: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      session.loadReplayMode = false;
    }
  }

  private async createFreshSession(
    threadId: string,
    session: AcpSessionState,
    config: LocalCoreProjectConfig,
    permissionMode: string,
    providerKey: string,
    startedAt: number,
  ) {
    try {
      const created = await this.options.transport.request(session, 'session/new', {
        cwd: acpSessionCwd(config),
        mcpServers: toAcpMcpServers(config),
        _meta: this.buildSessionMeta(threadId, permissionMode, config),
      }, 30000) as { id?: string; sessionId?: string; session_id?: string; session?: { id?: string; sessionId?: string; session_id?: string } };
      session.sessionId = String(created.sessionId || created.session_id || created.id || created.session?.sessionId || created.session?.session_id || created.session?.id || '').trim();
      if (!session.sessionId) {
        throw new Error('ACP session/new did not return a sessionId');
      }
      this.options.store.updateThreadSession(threadId, session.sessionId, session.supportsLoad, providerKey);
      this.options.log?.(`[acp.session:${threadId}] session/new done in ${Date.now() - startedAt}ms`);
    } catch (error) {
      this.closeThreadSession(threadId);
      throw error;
    }
  }

  async setThreadMode(threadId: string, mode: string) {
    const session = this.sessions.get(threadId);
    if (!session || session.closed || !session.sessionId) {
      return;
    }
    await this.options.transport.request(session, 'session/set_mode', {
      sessionId: session.sessionId,
      modeId: mode,
    }, 30000);
  }

  async interruptRun(runId: string): Promise<{ interrupted: boolean }> {
    const threadId = this.options.runThreadMap.get(runId);
    if (!threadId) {
      return { interrupted: false };
    }
    const parked = await this.beginInterrupt(runId);
    const run = this.options.store.getRun(runId);
    if (run && ['completed', 'failed', 'interrupted'].includes(run.status)) {
      return { interrupted: false };
    }
    const target = this.resolveInterruptSession(runId, threadId);
    if (!target) return { interrupted: false };
    const { session, sessionId } = target;
    const pendingPermission = session.pendingPermissionByRun.get(runId);
    if (pendingPermission) {
      this.options.transport.sendRaw(session, {
        jsonrpc: '2.0',
        id: pendingPermission.requestId,
        result: {
          outcome: {
            outcome: 'cancelled',
          },
        },
      });
      session.pendingPermissionByRun.delete(runId);
    }
    const cancelled = this.options.transport.sendRaw(session, {
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: {
        sessionId,
      },
    });
    this.markRunInterrupted(runId, threadId);
    return { interrupted: cancelled && !parked };
  }

  private async beginInterrupt(runId: string): Promise<boolean> {
    const managedRuns = this.options.store.managedRuns;
    if (managedRuns && await managedRuns.isManagedRun(runId)) {
      await managedRuns.requestCancellation(runId, 'cancelled_by_user');
    }
    try {
      const swept = await this.options.onBeforeInterrupt?.(runId, 'cancelled_by_user');
      return Boolean(swept?.blocked);
    } catch (error) {
      this.options.log?.(`ACP interrupt operation sweep failed for ${runId}: ${String(error)}`);
      return true;
    }
  }

  private resolveInterruptSession(
    runId: string,
    threadId: string,
  ): { session: AcpSessionState; sessionId: string } | undefined {
    const session = this.sessions.get(threadId);
    if (!session) {
      this.markRunInterrupted(runId, threadId);
      return undefined;
    }
    if (session.currentRunId && session.currentRunId !== runId) {
      this.markRunInterrupted(runId, threadId);
      return undefined;
    }
    if (!session.sessionId) {
      this.markRunInterrupted(runId, threadId);
      this.closeThreadSession(threadId);
      return undefined;
    }
    if (!session.currentRunId) {
      this.markRunInterrupted(runId, threadId);
      return undefined;
    }
    return { session, sessionId: session.sessionId };
  }

  private markRunInterrupted(runId: string, threadId: string) {
    this.options.onRunStopped?.(runId);
    this.options.store.updateRun(runId, threadId, 'interrupted');
    const task = this.options.store.getAgentTaskByRunId(runId);
    if (task) {
      this.options.store.updateAgentTask(task.taskId, {
        status: 'cancelled',
        summary: 'Request cancelled.',
      });
    }
  }

  async handleTransportSessionClosed(session: AcpSessionState, error: Error): Promise<void> {
    if (session.closed) {
      return;
    }
    const activeRunId = session.currentRunId;
    if (activeRunId) this.options.onRunStopped?.(activeRunId);
    this.clearIdleClose(session);
    this.options.transport.closeSessionWithError(session, error);
    if (this.sessions.get(session.threadId) === session) {
      this.sessions.delete(session.threadId);
    }
    if (activeRunId) {
      session.pendingPermissionByRun.delete(activeRunId);
      if (!this.options.store.managedRuns.isKnownManagedRun(activeRunId)) {
        this.options.store.updateRun(activeRunId, session.threadId, 'failed');
        this.options.emitBridge({
          type: 'typing_stop',
          sessionKey: session.bridgeSessionKey,
          replyCtx: activeRunId,
        });
        return;
      }
      let parked = false;
      try {
        const swept = await this.options.onSessionClosed?.(activeRunId, 'acp_session_closed');
        parked = Boolean(swept?.blocked);
      } catch (sweepError) {
        parked = true;
        this.options.log?.(`ACP session close operation sweep failed for ${activeRunId}: ${String(sweepError)}`);
      }
      if (!parked) {
        this.options.store.updateRun(activeRunId, session.threadId, 'failed');
      }
      this.options.emitBridge({
        type: 'typing_stop',
        sessionKey: session.bridgeSessionKey,
        replyCtx: activeRunId,
      });
      session.pendingPermissionByRun.delete(activeRunId);
    }
  }

  private scheduleIdleClose(session: AcpSessionState, idleSeconds: number, mode = 'session') {
    this.clearIdleClose(session);
    const seconds = Number.isFinite(idleSeconds) && idleSeconds > 0 ? idleSeconds : 900;
    this.options.log?.(`[acp.session:${session.threadId}] keep ${mode} session warm for ${seconds}s`);
    session.idleCloseTimer = setTimeout(() => {
      if (this.sessions.get(session.threadId) === session && !session.closed && !session.currentRunId) {
        this.options.log?.(`[acp.session:${session.threadId}] idle timeout reached; closing ${mode} session`);
        this.closeThreadSession(session.threadId);
      }
    }, seconds * 1000);
    session.idleCloseTimer.unref?.();
  }

  private clearIdleClose(session: AcpSessionState) {
    if (session.idleCloseTimer) {
      clearTimeout(session.idleCloseTimer);
      session.idleCloseTimer = undefined;
    }
  }

  private buildSessionMeta(threadId: string, permissionModeOverride = '', config?: LocalCoreProjectConfig) {
    const mode = resolveLaunchPermissionMode(this.options.store, threadId, permissionModeOverride);
    const isMesh = config?.execution?.mode === 'mesh';
    const systemPromptAppend = isMesh ? config?.execution?.systemPromptAppend : undefined;
    const disallowedTools = isMesh ? ['FileEdit', 'GlobTool', 'Write', 'Edit'] : [];

    return {
      ...(systemPromptAppend ? { systemPrompt: { append: systemPromptAppend } } : {}),
      claudeCode: {
        emitRawSDKMessages: [
          { type: 'system', subtype: 'local_command_output' },
        ],
        ...(mode || disallowedTools.length > 0
          ? {
              options: {
                ...(mode ? { permissionMode: mode } : {}),
                ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
              },
            }
          : {}),
      },
    };
  }
}

function acpSessionCwd(config: LocalCoreProjectConfig) {
  return config.sandbox?.enabled ? config.sandbox.workspaceMountPath : config.workDir;
}

type BuildAgentPathOptions = {
  platform?: NodeJS.Platform;
  pathExists?: (path: string) => boolean;
};

export function buildAgentPath(existingPath: string, cliBinDir?: string, options: BuildAgentPathOptions = {}) {
  const platform = options.platform || process.platform;
  const pathDelimiter = platform === 'win32' ? ';' : delimiter;
  const entries = [
    cliBinDir,
    ...userBinDirs(platform),
    ...windowsGitBashDirs(existingPath, platform, options.pathExists || existsSync),
    ...String(existingPath || '').split(pathDelimiter),
  ];
  const seen = new Set<string>();
  return entries
    .map((entry) => String(entry || '').trim())
    .filter((entry) => {
      if (!entry || seen.has(entry)) {
        return false;
      }
      seen.add(entry);
      return true;
    })
    .join(pathDelimiter);
}

function userBinDirs(platform: NodeJS.Platform) {
  if (platform === 'win32') {
    return [];
  }
  const home = process.env.HOME || homedir();
  return home ? [`${home}/.local/bin`, `${home}/bin`] : [];
}

function windowsGitBashDirs(existingPath: string, platform: NodeJS.Platform, pathExists: (path: string) => boolean) {
  if (platform !== 'win32') {
    return [];
  }
  const pathEntries = String(existingPath || '')
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const gitRoots = new Set<string>();
  for (const entry of pathEntries) {
    const normalized = win32.normalize(entry).replace(/[\\/]+$/, '');
    const base = win32.basename(normalized).toLowerCase();
    const parent = win32.dirname(normalized);
    const parentBase = win32.basename(parent).toLowerCase();
    const grandParent = win32.dirname(parent);
    if (base === 'cmd' && parentBase === 'git') {
      gitRoots.add(parent);
    } else if (base === 'bin' && parentBase === 'git') {
      gitRoots.add(parent);
    } else if (base === 'bin' && parentBase === 'usr' && win32.basename(grandParent).toLowerCase() === 'git') {
      gitRoots.add(grandParent);
    }
  }
  for (const root of ['C:\\Program Files\\Git', 'C:\\Program Files (x86)\\Git', 'D:\\Program Files\\Git']) {
    gitRoots.add(root);
  }
  const dirs: string[] = [];
  for (const root of gitRoots) {
    const binDir = win32.join(root, 'bin');
    if (pathExists(win32.join(binDir, 'bash.exe'))) {
      dirs.push(binDir);
    }
    const usrBinDir = win32.join(root, 'usr', 'bin');
    if (pathExists(win32.join(usrBinDir, 'bash.exe'))) {
      dirs.push(usrBinDir);
    }
  }
  return dirs;
}
