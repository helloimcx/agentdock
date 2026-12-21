import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentLaunchConfig } from '../../packages/plugin-sdk/src/index.js';
import type { DesktopProjectConfig, RuntimeConfigState } from '../../packages/contracts/src/index.js';
import {
  DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV,
  defaultOpenSandboxServerUrl,
  describeSandboxCapabilities,
  normalizeSandboxLaunchConfig,
  resolveSandboxStateHostPath,
  sanitizePathSegment,
  sandboxProxyLaunchEnv,
} from '../../apps/daemon/src/sandbox/sandbox-config.js';
import { toLocalCoreProjectConfig } from '../../apps/daemon/src/router/workspace-route-config.js';
import { buildOpenSandboxCreateInput, normalizeEndpoint, resolveOpenSandboxApiKey } from '../../apps/daemon/src/sandbox/sandbox-manager.js';
import { SandboxManager } from '../../apps/daemon/src/sandbox/sandbox-manager.js';
import type { OpenSandboxClient } from '../../apps/daemon/src/sandbox/opensandbox-client.js';
import { migrateDesktopConnectConfig } from '../../apps/daemon/src/runtime/config-migration.js';
import { runDeploymentDiagnostics } from '../../apps/daemon/src/runtime/deployment-diagnostics.js';

function configState(path: string): RuntimeConfigState {
  return {
    storage: 'sqlite',
    databasePath: join(dirname(path), 'local-core.db'),
    baseDir: dirname(path),
    config: { projects: [] },
  };
}

function project(sandbox: NonNullable<DesktopProjectConfig['agent']['options']>['sandbox']): DesktopProjectConfig {
  return {
    name: 'my-project',
    agent: {
      type: 'pi',
      options: {
        work_dir: '/workspace/source',
        sandbox,
      },
      providers: [],
    },
    platforms: [],
  };
}

function launchConfig(): AgentLaunchConfig {
  return {
    workspaceId: 'my-project',
    agentType: 'pi',
    workDir: '/workspace/source',
    command: process.execPath,
    args: ['/host/node_modules/pi-acp/dist/index.js'],
    env: {
      PI_ACP_PI_COMMAND: '/host/node_modules/pi/dist/cli.js',
      OPENAI_API_KEY: 'secret',
    },
    model: 'gpt-5',
  };
}

test('sandbox config normalizes project scoped Pi defaults', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true }),
      launchConfig: launchConfig(),
    });

    assert.equal(sandbox?.enabled, true);
    assert.equal(sandbox?.providerId, 'opensandbox-default');
    assert.equal(sandbox?.serverUrl, 'http://127.0.0.1:8080');
    assert.equal(sandbox?.image, 'agentdock/pi-acp:local');
    assert.equal(sandbox?.transport, 'http-ndjson');
    assert.equal(sandbox?.stateScope, 'project');
    assert.equal(sandbox?.lifecycle, 'per_thread');
    assert.equal(sandbox?.idleSeconds, 900);
    assert.equal(sandbox?.warmPoolSize, 0);
    assert.deepEqual(sandbox?.sandboxCapabilities, {
      credentialIsolation: false,
      warmPool: false,
      configuredWarmPoolSize: 0,
      effectiveWarmPoolSize: 0,
    });
    assert.equal(sandbox?.workspaceMountPath, '/workspace');
    assert.equal(sandbox?.stateMountPath, '/agent-state');
    assert.deepEqual(sandbox?.stateMount, {
      userId: 'local',
      projectId: 'my-project',
      agentType: 'pi',
      scope: 'project',
      hostPath: sandbox?.stateHostPath,
      containerPath: '/agent-state',
    });
    assert.equal(sandbox?.acpPort, 8080);
    assert.match(sandbox?.stateHostPath || '', /sandbox-state[/\\]users[/\\]local[/\\]projects[/\\]my-project[/\\]agents[/\\]pi[/\\]state$/);
    assert.equal(sandbox?.runtimeCommand, '/usr/local/bin/pi-acp');
    assert.deepEqual(sandbox?.runtimeArgs, []);
    assert.equal(sandbox?.runtimeEnv.PI_CODING_AGENT_DIR, '/agent-state/pi');
    assert.equal(sandbox?.runtimeEnv.PI_ACP_PI_COMMAND, '/usr/local/bin/pi');
    assert.equal(sandbox?.runtimeEnv.OPENAI_API_KEY, undefined);
    assert.equal(JSON.stringify(sandbox).includes('"secret"'), false);
    assert.equal(JSON.stringify(sandboxProxyLaunchEnv(sandbox!)).includes('"secret"'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('legacy non-durable sandbox config keeps explicit provider credential exposure marked', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-legacy-'));
  try {
    const legacyState = {
      ...configState(join(root, 'runtime', 'config.toml')),
      databasePath: '',
    };
    const sandbox = normalizeSandboxLaunchConfig({
      configState: legacyState,
      project: project({ enabled: true }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    assert.equal(sandbox.runtimeEnv.OPENAI_API_KEY, 'secret');
    assert.equal(sandbox.sandboxCapabilities?.credentialIsolation, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox config carries the resolved provider identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-provider-'));
  try {
    const state = configState(join(root, 'runtime', 'config.toml'));
    state.config = {
      projects: [],
      sandbox_providers: [{
        id: 'team-opensandbox',
        type: 'opensandbox',
        name: 'Team OpenSandbox',
        server_url: 'https://sandbox.example.test',
        api_key_env: 'TEAM_OPEN_SANDBOX_KEY',
      }],
    };
    const sandbox = normalizeSandboxLaunchConfig({
      configState: state,
      project: project({ enabled: true, provider_id: 'team-opensandbox' }),
      launchConfig: launchConfig(),
    });

    assert.equal(sandbox?.providerId, 'team-opensandbox');
    assert.equal(sandbox?.provider, 'opensandbox');
    assert.equal(sandbox?.serverUrl, 'https://sandbox.example.test');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox capabilities report unsupported warm pool and explicit legacy credential exposure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-capabilities-'));
  const originalFetch = globalThis.fetch;
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true, warm_pool_size: 3 }),
      launchConfig: launchConfig(),
    });
    assert.equal(sandbox?.warmPoolSize, 3);
    assert.equal(sandbox?.sandboxCapabilities?.warmPool, false);
    assert.equal(sandbox?.sandboxCapabilities?.configuredWarmPoolSize, 3);
    assert.equal(sandbox?.sandboxCapabilities?.effectiveWarmPoolSize, 0);
    assert.equal(sandbox?.sandboxCapabilities?.credentialIsolation, false);

    const capabilities = describeSandboxCapabilities({
      projects: [{
        ...project({ enabled: true, warm_pool_size: 3 }),
        name: 'warm-project',
      }],
    });
    assert.equal(capabilities.warmPool, false);
    assert.equal(capabilities.configuredWarmPoolSize, 3);
    assert.equal(capabilities.effectiveWarmPoolSize, 0);
    assert.equal(capabilities.credentialIsolation, false);
    assert.match(capabilities.warnings.join('\n'), /warm_pool_size=3 is reserved and unsupported/);
    assert.match(capabilities.warnings.join('\n'), /credentialIsolation=false/);

    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const diagnostics = await runDeploymentDiagnostics({
      config: {
        deployment_profile: 'desktop',
        projects: [{
          ...project({ enabled: true, warm_pool_size: 3 }),
          name: 'warm-project',
        }],
      },
      env: {},
    });
    const warmPool = diagnostics.checks.find((check) => check.id === 'sandbox.warm-pool');
    const isolation = diagnostics.checks.find((check) => check.id === 'sandbox.credential-isolation');
    assert.equal(warmPool?.status, 'warn');
    assert.match(warmPool?.summary || '', /reserved and ignored/);
    assert.equal(isolation?.status, 'warn');
    assert.match(isolation?.summary || '', /credentialIsolation=false/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox config supports user scoped state shared across projects', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const first = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: {
        ...project({ enabled: true, state_scope: 'user' }),
        name: 'first-project',
        agent: {
          ...project({ enabled: true, state_scope: 'user' }).agent,
          options: {
            work_dir: '/workspace/source',
            user_id: 'alice@example.com',
            sandbox: { enabled: true, state_scope: 'user' },
          },
        },
      },
      launchConfig: { ...launchConfig(), workspaceId: 'first-project' },
    });
    const second = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: {
        ...project({ enabled: true, state_scope: 'user' }),
        name: 'second-project',
        agent: {
          ...project({ enabled: true, state_scope: 'user' }).agent,
          options: {
            work_dir: '/workspace/source',
            user_id: 'alice@example.com',
            sandbox: { enabled: true, state_scope: 'user' },
          },
        },
      },
      launchConfig: { ...launchConfig(), workspaceId: 'second-project' },
    });
    assert.ok(first);
    assert.ok(second);
    assert.equal(first.stateHostPath, second.stateHostPath);
    assert.match(first.stateHostPath || '', /sandbox-state[/\\]users[/\\]alice-example.com[/\\]agents[/\\]pi[/\\]state$/);
    assert.equal(first.stateMount?.scope, 'user');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox config supports thread scoped state materialization', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true, state_scope: 'thread' }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    assert.match(sandbox.stateHostPath || '', /\$\{LOCAL_AI_THREAD_ID\}/);
    const statePath = resolveSandboxStateHostPath(sandbox, 'thread:abc/def', 'run-1');
    assert.match(statePath, /threads[/\\]thread-abc-def[/\\]state$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox proxy env stores serialized launch config', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    const env = sandboxProxyLaunchEnv(sandbox);
    assert.equal(JSON.parse(env.AGENTDOCK_SANDBOX_CONFIG).image, 'agentdock/pi-acp:local');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace route launches sandbox proxy when sandbox is enabled', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  const previousUserDataDir = process.env.AI_WORKSTATION_USER_DATA_DIR;
  try {
    delete process.env.AI_WORKSTATION_USER_DATA_DIR;
    mkdirSync(join(root, 'runtime'), { recursive: true });
    const route = toLocalCoreProjectConfig(configState(join(root, 'runtime', 'config.toml')), project({
      enabled: true,
    }));

    assert.equal(route.command, process.execPath);
    assert.match(route.args[0], /sandbox-stdio-proxy\.js$/);
    assert.equal(route.workDir, '/workspace/source');
    assert.equal(route.execution?.mode, 'sandbox');
    assert.equal(route.execution?.transport, 'sandbox-http-ndjson-stdio-proxy');
    assert.equal(route.execution?.sandbox?.stateScope, 'project');
    assert.equal(route.execution?.sandbox?.transport, 'http-ndjson');
    assert.equal(route.sandbox?.workspaceHostPath, '/workspace/source');
    assert.equal(route.sandbox?.proxyCwd, join(root, 'runtime'));
    assert.equal(route.sandbox?.image, 'agentdock/pi-acp:local');
    assert.equal(JSON.parse(route.env.AGENTDOCK_SANDBOX_CONFIG).image, 'agentdock/pi-acp:local');
    assert.equal(JSON.parse(route.env.AGENTDOCK_SANDBOX_CONFIG).providerId, 'opensandbox-default');
    assert.equal(route.env.AGENTDOCK_SANDBOX_DB_PATH, join(root, 'runtime', 'local-core.db'));
    assert.equal(route.sandbox?.runtimeEnv.AGENTDOCK_SANDBOX_DB_PATH, undefined);
    assert.equal(route.sandbox?.runtimeEnv.OPENAI_API_KEY, undefined);
    assert.equal(route.env.AGENTDOCK_SANDBOX_CONFIG.includes('secret'), false);
    assert.equal(
      buildOpenSandboxCreateInput(route.sandbox!, {}).env.AGENTDOCK_SANDBOX_DB_PATH,
      undefined,
    );
  } finally {
    if (previousUserDataDir !== undefined) {
      process.env.AI_WORKSTATION_USER_DATA_DIR = previousUserDataDir;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox path sanitizer rejects dot segments that could collapse state namespaces', () => {
  assert.equal(sanitizePathSegment('.', 'project'), 'project');
  assert.equal(sanitizePathSegment('..', 'run'), 'run');
  assert.equal(sanitizePathSegment('...', 'fallback'), '...');
  assert.equal(sanitizePathSegment('../escape', 'fallback'), '..-escape');
});

test('legacy sandbox image overrides without transport use the generic HTTP bridge', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const route = toLocalCoreProjectConfig(configState(join(root, 'runtime', 'config.toml')), project({
      enabled: true,
      image: 'agentdock/pi-acp:legacy',
    }));

    assert.equal(route.execution?.transport, 'sandbox-http-ndjson-stdio-proxy');
    assert.equal(route.sandbox?.transport, 'http-ndjson');
    assert.equal(route.sandbox?.image, 'agentdock/pi-acp:legacy');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox runtime image can override the stdio runtime command behind the generic bridge', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const state = configState(join(root, 'runtime', 'config.toml'));
    state.config = {
      projects: [],
      sandbox_runtime_images: [{
        id: 'fake-acp',
        agent_type: 'pi',
        image: 'agentdock/fake-acp:local',
        transport: 'http-ndjson',
        acp_port: 8080,
        entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
        runtime_command: '/usr/local/bin/node',
        runtime_args: ['/opt/agentdock/fake-acp.mjs'],
      }],
    };
    const sandbox = normalizeSandboxLaunchConfig({
      configState: state,
      project: project({ enabled: true, runtime_image_id: 'fake-acp' }),
      launchConfig: launchConfig(),
    });

    assert.equal(sandbox?.runtimeCommand, '/usr/local/bin/node');
    assert.deepEqual(sandbox?.runtimeArgs, ['/opt/agentdock/fake-acp.mjs']);
    assert.equal(sandbox?.transport, 'http-ndjson');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sandbox proxy cwd is independent from host workspace path', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  const previous = process.env.AI_WORKSTATION_USER_DATA_DIR;
  try {
    process.env.AI_WORKSTATION_USER_DATA_DIR = root;
    const route = toLocalCoreProjectConfig(configState(join(root, 'runtime', 'config.toml')), {
      ...project({ enabled: true }),
      agent: {
        ...project({ enabled: true }).agent,
        options: {
          work_dir: '/Users/example/persistent-project',
          sandbox: { enabled: true },
        },
      },
    });

    assert.equal(route.workDir, '/Users/example/persistent-project');
    assert.equal(route.sandbox?.workspaceHostPath, '/Users/example/persistent-project');
    assert.equal(route.sandbox?.workspaceMountPath, '/workspace');
    assert.equal(route.sandbox?.proxyCwd, root);
    assert.notEqual(route.sandbox?.proxyCwd, route.workDir);
  } finally {
    if (previous === undefined) {
      delete process.env.AI_WORKSTATION_USER_DATA_DIR;
    } else {
      process.env.AI_WORKSTATION_USER_DATA_DIR = previous;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace route records local execution when sandbox is disabled', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const route = toLocalCoreProjectConfig(configState(join(root, 'runtime', 'config.toml')), project({
      enabled: false,
    }));

    assert.equal(route.execution?.mode, 'local');
    assert.equal(route.execution?.transport, 'stdio');
    assert.equal(route.sandbox, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('desktop config migration normalizes sandbox defaults and config version', () => {
  const migrated = migrateDesktopConnectConfig({
    projects: [{
      name: 'cloud-project',
      agent: {
        type: 'pi',
        options: {
          sandbox: { enabled: true },
        } as any,
      },
      platforms: [],
    }],
  });

  assert.equal(migrated.changed, true);
  assert.equal(migrated.config.config_version, 2);
  const projectConfig = migrated.config.projects?.[0];
  assert.equal(projectConfig?.agent.options?.sandbox?.provider_id, 'opensandbox-default');
  assert.equal(projectConfig?.agent.options?.sandbox?.runtime_image_id, 'pi-acp-local');
  assert.equal(projectConfig?.agent.options?.sandbox?.sandbox_lifecycle, 'per_thread');
  assert.equal(projectConfig?.agent.options?.sandbox?.idle_seconds, 900);
  assert.equal(migrated.config.sandbox_providers?.[0]?.server_url, 'http://127.0.0.1:8080');
  assert.equal(migrated.config.sandbox_runtime_images?.[0]?.image, 'agentdock/pi-acp:local');
  assert.equal(migrated.config.sandbox_runtime_images?.[0]?.transport, 'http-ndjson');
});

test('desktop config migration upgrades built-in Pi sandbox image to HTTP transport', () => {
  const migrated = migrateDesktopConnectConfig({
    config_version: 2,
    projects: [{
      name: 'cloud-project',
      agent: {
        type: 'pi',
        options: {
          sandbox: {
            enabled: true,
            provider_id: 'opensandbox-default',
            runtime_image_id: 'pi-acp-local',
          },
        },
      },
      platforms: [],
    }],
    sandbox_runtime_images: [{
      id: 'pi-acp-local',
      agent_type: 'pi',
      image: 'agentdock/pi-acp:local',
      acp_port: 8080,
      entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
      workspace_mount_path: '/workspace',
      state_mount_path: '/agent-state',
    }],
  });

  assert.equal(migrated.changed, true);
  assert.equal(migrated.config.sandbox_runtime_images?.[0]?.transport, 'http-ndjson');
});

test('OpenSandbox create input includes volumes, resources, env, and metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true, cpu: '2000m', memory: '4Gi' }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    const input = buildOpenSandboxCreateInput(sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'my-project',
      LOCAL_AI_THREAD_ID: 'thread-1',
      AGENTDOCK_SANDBOX_RUN_ID: 'run-1',
    });
    assert.equal(input.image, 'agentdock/pi-acp:local');
    assert.deepEqual(input.ports, [8080]);
    assert.equal(input.cpu, '2000m');
    assert.equal(input.memory, '4Gi');
    assert.deepEqual(input.volumes.map((volume) => volume.container), ['/workspace', '/agent-state']);
    assert.equal(input.volumes[0]?.host, '/workspace/source');
    assert.equal(input.env.AGENTDOCK_ACP_COMMAND, '/usr/local/bin/pi-acp');
    assert.equal(input.env.LOCAL_AI_WORKSPACE_PATH, '/workspace');
    assert.equal(input.env.AGENTDOCK_ACP_STATE_DIRS, '["/agent-state","/agent-state/pi"]');
    assert.equal(input.metadata.userId, 'local');
    assert.equal(input.metadata.runId, 'run-1');
    assert.equal(input.metadata.agentType, 'pi');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenSandbox metadata is Kubernetes label safe while env keeps raw ids', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    const rawThreadId = 'my-project::ca0ab5c3-8b05-4460-a66f-0bf2d1361968';
    const rawRunId = `run:${rawThreadId}:1778671476585`;
    const input = buildOpenSandboxCreateInput(sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'my-project',
      LOCAL_AI_THREAD_ID: rawThreadId,
      AGENTDOCK_SANDBOX_RUN_ID: rawRunId,
    });

    assert.equal(input.env.LOCAL_AI_THREAD_ID, rawThreadId);
    assert.equal(input.env.AGENTDOCK_SANDBOX_RUN_ID, rawRunId);
    assert.match(input.metadata.threadId, /^[a-zA-Z0-9]([-_.a-zA-Z0-9]{0,61}[a-zA-Z0-9])?$/);
    assert.match(input.metadata.runId, /^[a-zA-Z0-9]([-_.a-zA-Z0-9]{0,61}[a-zA-Z0-9])?$/);
    assert.ok(input.metadata.threadId.length <= 63);
    assert.ok(input.metadata.runId.length <= 63);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeEndpoint keeps HTTP endpoints for the sandbox ACP bridge', () => {
  assert.equal(normalizeEndpoint('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(normalizeEndpoint('https://example.test/acp'), 'https://example.test/acp');
  assert.equal(normalizeEndpoint('127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(normalizeEndpoint('127.0.0.1:3000', 'host.docker.internal'), 'http://host.docker.internal:3000/');
  assert.equal(normalizeEndpoint('http://127.0.0.1:3000', '', 'http-ndjson'), 'http://127.0.0.1:3000');
  assert.equal(normalizeEndpoint('https://example.test/acp', '', 'http-ndjson'), 'https://example.test/acp');
  assert.equal(normalizeEndpoint('127.0.0.1:3000', '', 'http-ndjson'), 'http://127.0.0.1:3000');
  assert.equal(normalizeEndpoint('127.0.0.1:3000', 'host.docker.internal', 'http-ndjson'), 'http://host.docker.internal:3000/');
});

test('OpenSandbox local compose auth falls back to the default local API key', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    assert.equal(resolveOpenSandboxApiKey(sandbox, {}), 'agentdock-local');
    assert.equal(resolveOpenSandboxApiKey({ ...sandbox, serverUrl: 'https://sandbox.example.com' }, {}), '');
    assert.equal(resolveOpenSandboxApiKey(sandbox, { OPEN_SANDBOX_API_KEY: 'custom-key' }), 'custom-key');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenSandbox default server URL can be overridden for compose networks', () => {
  assert.equal(defaultOpenSandboxServerUrl({}), 'http://127.0.0.1:8080');
  assert.equal(
    defaultOpenSandboxServerUrl({ AGENTDOCK_OPENSANDBOX_SERVER_URL: 'http://opensandbox-server:8080/' }),
    'http://opensandbox-server:8080',
  );
});

test('sandbox state host root can be overridden for compose host mounts', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  const previous = process.env[DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV];
  const stateRoot = join(root, 'host-state');
  try {
    process.env[DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV] = stateRoot;
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true, state_scope: 'project' }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    assert.ok(sandbox.stateHostPath?.startsWith(stateRoot));
  } finally {
    if (previous === undefined) {
      delete process.env[DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV];
    } else {
      process.env[DEFAULT_SANDBOX_STATE_HOST_ROOT_ENV] = previous;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('deployment diagnostics delegate compose sandbox workspace paths to OpenSandbox', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const result = await runDeploymentDiagnostics({
      config: {
        deployment_profile: 'docker-compose',
        sandbox_providers: [{
          id: 'opensandbox-default',
          type: 'opensandbox',
          name: 'OpenSandbox',
          server_url: 'http://opensandbox-server:8080',
          api_key_env: 'OPEN_SANDBOX_API_KEY',
        }],
        projects: [{
          name: 'remote-project',
          agent: {
            type: 'pi',
            options: {
              work_dir: '/Users/example/persistent-project',
              sandbox: { enabled: true },
            },
          },
          platforms: [],
        }],
      },
      env: {
        AI_WORKSTATION_HOST: '0.0.0.0',
        OPEN_SANDBOX_HOST_MOUNT_ALLOWLIST: '/Users,/tmp',
      },
    });
    const workspaceCheck = result.checks.find((check) => check.id === 'workspace.paths');
    assert.equal(workspaceCheck?.status, 'pass');
    assert.equal(workspaceCheck?.summary, 'Sandbox workspace host paths are delegated to OpenSandbox.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sandbox manager deletes sandbox and run scoped state on cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-'));
  try {
    const sandbox = normalizeSandboxLaunchConfig({
      configState: configState(join(root, 'runtime', 'config.toml')),
      project: project({ enabled: true, state_scope: 'run' }),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    const deleted: string[] = [];
    const fakeClient = {
      async health() {},
      async createSandbox() {
        return { id: 'sandbox-1', status: { state: 'Running' } };
      },
      async getSandbox() {
        return { id: 'sandbox-1', status: { state: 'Running' } };
      },
      async getEndpoint() {
        return { endpoint: 'http://127.0.0.1:39231' };
      },
      async deleteSandbox(id: string) {
        deleted.push(id);
      },
    } as unknown as OpenSandboxClient;
    const manager = new SandboxManager({
      config: sandbox,
      env: {
        LOCAL_AI_THREAD_ID: 'thread-1',
        LOCAL_AI_WORKSPACE_ID: 'my-project',
        AGENTDOCK_SANDBOX_RUN_ID: 'run-1',
      },
      client: fakeClient,
    });

    const run = await manager.start();
    assert.equal(run.sandboxId, 'sandbox-1');
    assert.equal(existsSync(run.stateHostPath), true);
    await manager.cleanup(run);

    assert.deepEqual(deleted, ['sandbox-1']);
    assert.equal(existsSync(run.stateHostPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
