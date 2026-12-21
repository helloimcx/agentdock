import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';
import { stripDaemonPrivateEnv } from '../../apps/daemon/src/runtime/auth/agent-env.js';
import { buildAcpChildEnvironment } from '../../apps/daemon/src/acp/local-core-acp-transport.js';

function controllerStub() {
  return Object.assign(new EventEmitter(), {
    getRuntimeStatus: async () => ({ status: 'running' as const }),
    startService: async () => ({ status: 'running' as const }),
    getLogs: () => [],
    getLogEntries: () => [],
  });
}

test('daemon-private environment filtering is case-insensitive', () => {
  const filtered = stripDaemonPrivateEnv({
    AgentDock_Api_Token: 'forged-control-token',
    AGENTDOCK_SANDBOX_DB_PATH: '/tmp/upper.db',
    agentdock_secrets_key_file: '/tmp/lower.key',
    AgentDock_Mesh_Shell_Token: 'forged-shell-token',
    SAFE_TRANSIENT_OVERRIDE: 'kept',
  });
  assert.deepEqual(filtered, { SAFE_TRANSIENT_OVERRIDE: 'kept' });
});

test('ACP child environment strips inherited Mesh shell tokens unless Mesh launch supplies a trusted value', () => {
  const inherited = {
    PATH: '/usr/bin',
    AGENTDOCK_MESH_SHELL_TOKEN: 'inherited-shell-token',
    agentdock_mesh_shell_token: 'lower-inherited-shell-token',
  };
  const local = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:local-env',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: 'pi',
      args: [],
      workDir: '/tmp/workspace-a',
      model: '',
      env: { AGENTDOCK_MESH_SHELL_TOKEN: 'untrusted-config-shell-token' },
      execution: { mode: 'local', transport: 'stdio' },
    },
    runtimeEnv: { AGENTDOCK_MESH_SHELL_TOKEN: 'untrusted-runtime-shell-token', SAFE_FLAG: '1' },
  }, inherited);
  assert.equal(local.AGENTDOCK_MESH_SHELL_TOKEN, undefined);
  assert.equal(local.agentdock_mesh_shell_token, undefined);
  assert.equal(local.SAFE_FLAG, '1');

  const mesh = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:mesh-env',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: 'pi',
      args: [],
      workDir: '/tmp/workspace-a',
      model: '',
      env: { AGENTDOCK_MESH_SHELL_TOKEN: 'trusted-shell-token' },
      execution: { mode: 'mesh', transport: 'remote-mesh-shell' },
    },
    runtimeEnv: { AGENTDOCK_MESH_SHELL_TOKEN: 'trusted-shell-token' },
  }, inherited);
  assert.equal(mesh.AGENTDOCK_MESH_SHELL_TOKEN, 'trusted-shell-token');
  assert.equal(mesh.AGENTDOCK_MESH_ADMIN_TOKEN, undefined);

  const meshWithoutTrustedToken = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:mesh-env-empty',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: 'pi',
      args: [],
      workDir: '/tmp/workspace-a',
      model: '',
      env: {},
      execution: { mode: 'mesh', transport: 'remote-mesh-shell' },
    },
    runtimeEnv: {},
  }, inherited);
  assert.equal(meshWithoutTrustedToken.AGENTDOCK_MESH_SHELL_TOKEN, undefined);
});

test('sandbox ACP child environment strips model provider credentials from all sources', () => {
  const sandboxEnv = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:sandbox-env',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: 'pi',
      args: [],
      workDir: '/tmp/workspace-a',
      model: '',
      env: {
        OPENAI_API_KEY: 'config-provider-key',
        ANTHROPIC_API_KEY: 'config-anthropic-key',
        AGENTDOCK_SANDBOX_CONFIG: '{"image":"safe"}',
      },
      execution: { mode: 'sandbox', transport: 'sandbox-http-ndjson-stdio-proxy' },
    },
    runtimeEnv: {
      AI_WORKSTATION_OPENCODE_PROVIDER_API_KEY: 'runtime-opencode-key',
      KEEP_RUNTIME_FLAG: '1',
    },
  }, {
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'inherited-provider-key',
    GITHUB_TOKEN: 'tool-token-is-not-a-model-provider-key',
  });
  assert.equal(sandboxEnv.OPENAI_API_KEY, undefined);
  assert.equal(sandboxEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(sandboxEnv.AI_WORKSTATION_OPENCODE_PROVIDER_API_KEY, undefined);
  assert.equal(sandboxEnv.GITHUB_TOKEN, 'tool-token-is-not-a-model-provider-key');
  assert.equal(sandboxEnv.KEEP_RUNTIME_FLAG, '1');
  assert.equal(sandboxEnv.AGENTDOCK_SANDBOX_CONFIG, '{"image":"safe"}');
});

test('sandbox host proxy child keeps only its configured OpenSandbox control-plane key', () => {
  const sandboxEnv = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:sandbox-proxy-env',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: process.execPath,
      args: ['/host/sandbox-stdio-proxy.js'],
      workDir: '/tmp/workspace-a',
      model: '',
      env: { AGENTDOCK_SANDBOX_CONFIG: '{"image":"safe"}' },
      execution: { mode: 'sandbox', transport: 'sandbox-http-ndjson-stdio-proxy' },
      sandbox: {
        enabled: true,
        provider: 'opensandbox',
        providerId: 'opensandbox-default',
        transport: 'http-ndjson',
        serverUrl: 'https://sandbox.example.test',
        apiKeyEnv: 'OPEN_SANDBOX_API_KEY',
        image: 'agentdock/pi-acp:local',
        acpPort: 8080,
        entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
        timeoutSeconds: 60,
        lifecycle: 'per_run',
        idleSeconds: 60,
        warmPoolSize: 0,
        cpu: '1000m',
        memory: '2Gi',
        userId: 'local',
        projectId: 'workspace-a',
        stateScope: 'run',
        workspaceHostPath: '/tmp/workspace-a',
        workspaceMountPath: '/workspace',
        stateMountPath: '/agent-state',
        runtimeCommand: '/usr/local/bin/pi-acp',
        runtimeArgs: [],
        runtimeEnv: {},
      },
    },
    runtimeEnv: { KEEP_RUNTIME_FLAG: '1' },
  }, {
    PATH: '/usr/bin',
    OPEN_SANDBOX_API_KEY: 'opensandbox-control-key',
    OPENAI_API_KEY: 'model-provider-key-must-not-leak',
  });
  assert.equal(sandboxEnv.OPEN_SANDBOX_API_KEY, 'opensandbox-control-key');
  assert.equal(sandboxEnv.OPENAI_API_KEY, undefined);
  assert.equal(JSON.stringify(sandboxEnv).includes('model-provider-key-must-not-leak'), false);
  assert.equal(sandboxEnv.KEEP_RUNTIME_FLAG, '1');
});

test('sandbox host proxy never preserves a model provider key as its controller credential', () => {
  const sandboxEnv = buildAcpChildEnvironment({
    threadId: 'thread:workspace-a::11111111-1111-4111-8111-111111111111',
    bridgeSessionKey: 'session:sandbox-proxy-provider-env',
    config: {
      workspaceId: 'workspace-a',
      agentType: 'pi',
      command: process.execPath,
      args: ['/host/sandbox-stdio-proxy.js'],
      workDir: '/tmp/workspace-a',
      model: '',
      env: {},
      execution: { mode: 'sandbox', transport: 'sandbox-http-ndjson-stdio-proxy' },
      sandbox: {
        enabled: true,
        provider: 'opensandbox',
        providerId: 'opensandbox-default',
        transport: 'http-ndjson',
        serverUrl: 'https://sandbox.example.test',
        apiKeyEnv: 'OPENAI_API_KEY',
        image: 'agentdock/pi-acp:local',
        acpPort: 8080,
        entrypoint: ['node', '/opt/agentdock/acp-bridge.mjs'],
        timeoutSeconds: 60,
        lifecycle: 'per_run',
        idleSeconds: 60,
        warmPoolSize: 0,
        cpu: '1000m',
        memory: '2Gi',
        userId: 'local',
        projectId: 'workspace-a',
        stateScope: 'run',
        workspaceHostPath: '/tmp/workspace-a',
        workspaceMountPath: '/workspace',
        stateMountPath: '/agent-state',
        runtimeCommand: '/usr/local/bin/pi-acp',
        runtimeArgs: [],
        runtimeEnv: {},
      },
    },
    runtimeEnv: {},
  }, {
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'model-provider-key-must-not-leak',
  });
  assert.equal(sandboxEnv.OPENAI_API_KEY, undefined);
  assert.equal(sandboxEnv.OPEN_SANDBOX_API_KEY, undefined);
});

test('public external run route rejects caller runtime_env before service dispatch', async () => {
  let receivedInput: unknown;
  const externalService = {
    createRun: async (input: unknown) => {
      receivedInput = input;
      return {
        workspace_id: 'external-user-project',
        thread_id: 'thread-1',
        run_id: 'run:agentdock::11111111-1111-4111-8111-111111111111:1700000000000',
      };
    },
  };
  const server = new LocalAiCoreServer(
    { controller: controllerStub(), externalService } as never,
    { port: 0, auth: { mode: 'off' } },
  );
  await server.start();
  try {
    const port = (server as any).server.address().port as number;
    const response = await fetch(`http://127.0.0.1:${port}/api/local/v1/external/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_project_id: 'project-env-canary',
        prompt: 'Run safely',
        runtime_env: {
          NODE_OPTIONS: '--require /workspace/attacker.js',
          SAFE_CANARY: 'must-not-reach-service',
        },
      }),
    });
    assert.equal(response.status, 400);
    const body = await response.json() as { code?: string };
    assert.equal(body.code, 'config_invalid');
    assert.equal(receivedInput, undefined);

    const allowed = await fetch(`http://127.0.0.1:${port}/api/local/v1/external/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_project_id: 'project-env-empty',
        prompt: 'Run safely',
        runtime_env: {},
      }),
    });
    assert.equal(allowed.status, 200);
    assert.ok(receivedInput);
  } finally {
    await server.stop();
  }
});
