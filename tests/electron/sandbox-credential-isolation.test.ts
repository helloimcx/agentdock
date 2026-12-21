import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentLaunchConfig } from '../../packages/plugin-sdk/src/index.js';
import type {
  DesktopProjectConfig,
  RuntimeConfigState,
} from '../../packages/contracts/src/index.js';
import {
  describeSandboxCapabilities,
  normalizeSandboxLaunchConfig,
  sandboxProxyLaunchEnv,
} from '../../apps/daemon/src/sandbox/sandbox-config.js';
import { toLocalCoreProjectConfig } from '../../apps/daemon/src/router/workspace-route-config.js';
import {
  buildOpenSandboxCreateInput,
} from '../../apps/daemon/src/sandbox/sandbox-manager.js';
import {
  sanitizeManagedSandboxProviderEnv,
  stripModelProviderCredentialEnv,
  stripModelProviderCredentialsFromSandboxConfig,
} from '../../apps/daemon/src/sandbox/sandbox-credential-isolation.js';

const PROVIDER_KEY = 'sk-provider-managed-canary-7c63f58d';
const PROVIDER_ENV_SECRET = 'provider-env-managed-canary-2e1a';
const RUN_ID = 'run:agentdock::00000000-0000-4000-8000-000000000201:1734685200000';

function configState(root: string): RuntimeConfigState {
  const baseDir = join(root, 'runtime');
  return {
    storage: 'sqlite',
    databasePath: join(baseDir, 'local-core.db'),
    baseDir,
    config: { projects: [] },
  };
}

function project(): DesktopProjectConfig {
  return {
    workspace_id: 'sandbox-creds',
    name: 'sandbox-creds',
    agent: {
      type: 'opencode',
      options: {
        work_dir: '/workspace/source',
        sandbox: { enabled: true, state_scope: 'run' },
      },
      providers: [{
        name: 'managed-provider',
        base_url: 'https://provider.example.test/v1',
        api_key: PROVIDER_KEY,
        env: {
          OPENAI_BASE_URL: 'https://provider.example.test/v1',
          CUSTOM_PROVIDER_HEADER: PROVIDER_ENV_SECRET,
        },
      }],
    },
    platforms: [],
  };
}

function launchConfig(): AgentLaunchConfig {
  return {
    workspaceId: 'sandbox-creds',
    agentType: 'opencode',
    workDir: '/workspace/source',
    command: 'opencode',
    args: ['acp'],
    env: {
      OPENAI_API_KEY: PROVIDER_KEY,
      OPENAI_BASE_URL: 'https://provider.example.test/v1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: {
          managed: {
            options: {
              baseURL: 'https://provider.example.test/v1',
              apiKey: { env: 'OPENAI_API_KEY' },
            },
          },
        },
      }),
      OPENCODE_API_KEY: PROVIDER_KEY,
      KEEP_RUNTIME_FLAG: '1',
    },
    model: 'managed-provider/model-a',
  };
}

test('credential env classifier strips model provider keys but preserves unrelated tool tokens', () => {
  const sanitized = stripModelProviderCredentialEnv({
    OPENAI_API_KEY: 'openai-key',
    ANTHROPIC_AUTH_TOKEN: 'anthropic-token',
    CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-token',
    AWS_BEARER_TOKEN_BEDROCK: 'bedrock-token',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AZURE_CLIENT_SECRET: 'azure-secret',
    GOOGLE_APPLICATION_CREDENTIALS: '/host/google-credentials.json',
    AI_WORKSTATION_OPENCODE_MANAGED_API_KEY: 'opencode-key',
    HERMES_API_KEY: 'hermes-key',
    CUSTOM_CARRIER: 'prefix openai-key suffix',
    GITHUB_TOKEN: 'github-tool-token',
    SAFE_FLAG: '1',
  });
  assert.deepEqual(sanitized.env, {
    GITHUB_TOKEN: 'github-tool-token',
    SAFE_FLAG: '1',
  });
  assert.deepEqual(sanitized.strippedKeys.sort(), [
    'AI_WORKSTATION_OPENCODE_MANAGED_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_SECRET_ACCESS_KEY',
    'AZURE_CLIENT_SECRET',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CUSTOM_CARRIER',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'HERMES_API_KEY',
    'OPENAI_API_KEY',
  ]);
});

test('managed sandbox provider env drops provider-owned config and embedded secrets', () => {
  const sanitized = sanitizeManagedSandboxProviderEnv({
    env: launchConfig().env,
    providers: project().agent!.providers!,
  });
  assert.equal(sanitized.env.KEEP_RUNTIME_FLAG, '1');
  assert.equal(sanitized.env.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.env.OPENAI_BASE_URL, undefined);
  assert.equal(sanitized.env.OPENCODE_API_KEY, undefined);
  assert.equal(sanitized.env.OPENCODE_CONFIG_CONTENT.includes('apiKey'), true);
  assert.equal(JSON.stringify(sanitized).includes(PROVIDER_KEY), false);
  assert.equal(JSON.stringify(sanitized).includes(PROVIDER_ENV_SECRET), false);
});

test('managed sandbox configuration and OpenSandbox create input never contain long-lived provider keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-sandbox-credentials-'));
  try {
    const state = configState(root);
    const sandbox = normalizeSandboxLaunchConfig({
      configState: state,
      project: project(),
      launchConfig: launchConfig(),
    });
    assert.ok(sandbox);
    assert.equal(sandbox.sandboxCapabilities?.credentialIsolation, false);
    assert.equal(JSON.stringify(sandbox).includes(PROVIDER_KEY), false);
    assert.equal(JSON.stringify(sandbox).includes(PROVIDER_ENV_SECRET), false);
    assert.equal(JSON.stringify(sandboxProxyLaunchEnv(sandbox)).includes(PROVIDER_KEY), false);
    assert.equal(JSON.stringify(sandboxProxyLaunchEnv(sandbox)).includes(PROVIDER_ENV_SECRET), false);

    const createInput = buildOpenSandboxCreateInput(sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'sandbox-creds',
      LOCAL_AI_THREAD_ID: 'thread:sandbox-creds::00000000-0000-4000-8000-000000000202',
      AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
      AGENTDOCK_SANDBOX_DB_PATH: state.databasePath,
    });
    assert.equal(JSON.stringify(createInput).includes(PROVIDER_KEY), false);
    assert.equal(JSON.stringify(createInput).includes(PROVIDER_ENV_SECRET), false);
    assert.equal(createInput.env.OPENAI_API_KEY, undefined);
    assert.equal(createInput.env.OPENCODE_API_KEY, undefined);
    assert.equal(
      stripModelProviderCredentialsFromSandboxConfig({
        ...sandbox,
        runtimeEnv: { ...sandbox.runtimeEnv, OPENAI_API_KEY: PROVIDER_KEY },
      }).runtimeEnv.OPENAI_API_KEY,
      undefined,
    );

    const capabilities = describeSandboxCapabilities({ projects: [project()] });
    assert.equal(capabilities.credentialIsolation, false);
    assert.equal(JSON.stringify(capabilities).includes(PROVIDER_KEY), false);
    assert.match(capabilities.warnings.join('\n'), /fail-closed/);
    assert.match(capabilities.warnings.join('\n'), /credentialIsolation=false/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('managed Pi sandbox route keeps provider materializations off runtimeEnv and create requests', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-pi-sandbox-credentials-'));
  try {
    const state = configState(root);
    const piProject: DesktopProjectConfig = {
      workspace_id: 'pi-sandbox',
      name: 'pi-sandbox',
      agent: {
        type: 'pi',
        options: {
          work_dir: '/workspace/source',
          sandbox: { enabled: true, state_scope: 'run' },
        },
        providers: [{
          name: 'deepseek',
          base_url: 'https://api.deepseek.com',
          api_key: PROVIDER_KEY,
          model: 'deepseek-chat',
        }],
      },
      platforms: [],
    };
    const launch = toLocalCoreProjectConfig(state, piProject);
    assert.ok(launch.sandbox);
    assert.equal(launch.sandbox.runtimeEnv.PI_CODING_AGENT_DIR, '/agent-state/pi');
    assert.equal(launch.sandbox.runtimeEnv.DEEPSEEK_API_KEY, undefined);
    assert.equal(JSON.stringify(launch).includes(PROVIDER_KEY), false);
    assert.equal(JSON.stringify(launch.sandbox).includes(PROVIDER_KEY), false);
    assert.equal(existsSync(join(state.baseDir, '.pi-agent')), false);

    const createInput = buildOpenSandboxCreateInput(launch.sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'pi-sandbox',
      LOCAL_AI_THREAD_ID: 'thread:pi-sandbox::00000000-0000-4000-8000-000000000203',
      AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
      AGENTDOCK_SANDBOX_DB_PATH: state.databasePath,
    });
    assert.equal(JSON.stringify(createInput).includes(PROVIDER_KEY), false);
    assert.equal(
      createInput.volumes.some((volume) => volume.host.includes('.pi-agent')),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('managed Hermes sandbox route does not materialize provider keys or mount its host config home', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-hermes-sandbox-credentials-'));
  try {
    const state = configState(root);
    const hermesProject: DesktopProjectConfig = {
      workspace_id: 'hermes-sandbox',
      name: 'hermes-sandbox',
      agent: {
        type: 'hermes',
        options: {
          work_dir: '/workspace/source',
          sandbox: { enabled: true, state_scope: 'run' },
        },
        providers: [{
          name: 'openai',
          base_url: 'https://provider.example.test/v1',
          api_key: PROVIDER_KEY,
          model: 'gpt-5',
        }],
      },
      platforms: [],
    };
    const launch = toLocalCoreProjectConfig(state, hermesProject);
    assert.ok(launch.sandbox);
    assert.equal(launch.sandbox.runtimeEnv.OPENAI_API_KEY, undefined);
    assert.equal(launch.sandbox.runtimeEnv.HERMES_API_KEY, undefined);
    assert.equal(JSON.stringify(launch).includes(PROVIDER_KEY), false);
    assert.equal(JSON.stringify(launch.sandbox).includes(PROVIDER_KEY), false);
    assert.equal(existsSync(join(state.baseDir, 'hermes-homes')), false);

    const createInput = buildOpenSandboxCreateInput(launch.sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'hermes-sandbox',
      LOCAL_AI_THREAD_ID: 'thread:hermes-sandbox::00000000-0000-4000-8000-000000000204',
      AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
      AGENTDOCK_SANDBOX_DB_PATH: state.databasePath,
    });
    assert.equal(JSON.stringify(createInput).includes(PROVIDER_KEY), false);
    assert.equal(
      createInput.volumes.some((volume) => volume.host.includes('hermes-homes')),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom OpenSandbox control-plane key and literal credential args never enter sandbox requests', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentdock-control-plane-credentials-'));
  try {
    const state = configState(root);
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
    const customProject: DesktopProjectConfig = {
      ...project(),
      agent: {
        ...project().agent!,
        options: {
          ...project().agent!.options,
          sandbox: {
            enabled: true,
            state_scope: 'run',
            provider_id: 'team-opensandbox',
          },
        },
      },
    };
    const controlPlaneSecret = 'team-opensandbox-control-plane-secret';
    const customLaunch = launchConfig();
    customLaunch.env = {
      ...customLaunch.env,
      TEAM_OPEN_SANDBOX_KEY: controlPlaneSecret,
    };
    const sandbox = normalizeSandboxLaunchConfig({
      configState: state,
      project: customProject,
      launchConfig: customLaunch,
    });
    assert.ok(sandbox);
    assert.equal(sandbox.apiKeyEnv, 'TEAM_OPEN_SANDBOX_KEY');
    assert.equal(sandbox.runtimeEnv.TEAM_OPEN_SANDBOX_KEY, undefined);
    const createInput = buildOpenSandboxCreateInput(sandbox, {
      LOCAL_AI_WORKSPACE_ID: 'sandbox-creds',
      LOCAL_AI_THREAD_ID: 'thread:sandbox-creds::00000000-0000-4000-8000-000000000205',
      AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
      AGENTDOCK_SANDBOX_DB_PATH: state.databasePath,
    });
    assert.equal(JSON.stringify(createInput).includes(controlPlaneSecret), false);

    assert.throws(
      () => normalizeSandboxLaunchConfig({
        configState: state,
        project: customProject,
        launchConfig: {
          ...launchConfig(),
          args: ['acp', `--api-key=${PROVIDER_KEY}`],
        },
      }),
      /must not pass credentials literally|must not contain provider credentials/,
    );
    assert.throws(
      () => normalizeSandboxLaunchConfig({
        configState: state,
        project: customProject,
        launchConfig: {
          ...launchConfig(),
          args: ['acp', '--token', PROVIDER_KEY],
        },
      }),
      /must not pass credentials literally|must not contain provider credentials/,
    );
    assert.throws(
      () => normalizeSandboxLaunchConfig({
        configState: state,
        project: customProject,
        launchConfig: {
          ...launchConfig(),
          args: ['acp', `--header=Authorization: Bearer ${controlPlaneSecret}`],
          env: {
            ...launchConfig().env,
            TEAM_OPEN_SANDBOX_KEY: controlPlaneSecret,
          },
        },
      }),
      /must not contain provider credentials/,
    );
    assert.throws(
      () => buildOpenSandboxCreateInput({
        ...sandbox,
        runtimeArgs: ['acp', `--authorization=Bearer ${controlPlaneSecret}`],
        runtimeEnv: { ...sandbox.runtimeEnv, TEAM_OPEN_SANDBOX_KEY: controlPlaneSecret },
      }, {
        AGENTDOCK_SANDBOX_RUN_ID: RUN_ID,
        AGENTDOCK_SANDBOX_DB_PATH: state.databasePath,
      }),
      /must not contain provider credentials/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
