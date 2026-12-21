import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureDaemonCredentials,
  verifyDaemonCredential,
} from '../../apps/desktop/src/daemon-auth.js';
import { buildAcpChildEnvironment } from '../../apps/daemon/src/acp/local-core-acp-transport.js';

test('desktop generates an owner-only daemon token once and reuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-desktop-auth-'));
  try {
    const first = ensureDaemonCredentials(dir);
    assert.ok(first.token.length >= 32);
    assert.equal(first.tokenPath, join(dir, 'runtime', 'api-token'));
    assert.equal(first.secretsKeyPath, join(dir, 'runtime', 'secrets.key'));
    const fileStat = statSync(first.tokenPath);
    assert.equal(fileStat.mode & 0o777, 0o600);
    assert.equal(readFileSync(first.tokenPath, 'utf8').trim(), first.token);
    const keyStat = statSync(first.secretsKeyPath);
    assert.equal(keyStat.mode & 0o777, 0o600);
    const keyBeforeRestart = readFileSync(first.secretsKeyPath, 'utf8');

    const second = ensureDaemonCredentials(dir);
    assert.equal(second.token, first.token);
    assert.equal(readFileSync(second.secretsKeyPath, 'utf8'), keyBeforeRestart);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop rejects symlinked or loose-permission token files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-desktop-auth-'));
  try {
    const runtimeDir = join(dir, 'runtime');
    ensureDaemonCredentials(dir);
    const tokenPath = join(runtimeDir, 'api-token');
    chmodSync(tokenPath, 0o644);
    assert.throws(() => ensureDaemonCredentials(dir), /owner-only/);

    rmSync(tokenPath);
    const target = join(dir, 'elsewhere-token');
    writeFileSync(target, '0123456789abcdef0123456789abcdef\n', { mode: 0o600 });
    symlinkSync(target, tokenPath);
    assert.throws(() => ensureDaemonCredentials(dir), /symbolic link/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP child environment strips daemon control credentials but preserves the run capability', () => {
  const env = buildAcpChildEnvironment({
    threadId: 'thread-1',
    bridgeSessionKey: 'localcore-acp:workspace:thread-1',
    config: {
      workspaceId: 'workspace',
      agentType: 'claude',
      command: 'agent',
      args: [],
      model: '',
      workDir: '/tmp',
      env: {
        AGENTDOCK_API_TOKEN: 'leaked-from-config',
        AGENTDOCK_SECRETS_KEY: 'leaked-key',
        SAFE_WORKSPACE_FLAG: '1',
      },
    },
    runtimeEnv: {
      LOCAL_AI_THREAD_ID: 'thread-1',
      AGENTDOCK_RUN_TOKEN: 'signed-run-token',
      AGENTDOCK_API_TOKEN: 'attempted-runtime-env-leak',
      AGENTDOCK_SECRETS_KEY: 'attempted-key-leak',
      SAFE_RUNTIME_FLAG: '1',
    },
  }, {
    PATH: '/usr/bin',
    AGENTDOCK_API_TOKEN: 'control-token',
    AGENTDOCK_API_TOKEN_FILE: '/tmp/api-token',
    AGENTDOCK_EXTERNAL_API_TOKEN: 'external-token',
    AGENTDOCK_SECRETS_KEY_FILE: '/tmp/secrets.key',
    AGENTDOCK_MESH_ADMIN_TOKEN: 'mesh-admin',
    HOME: '/home/user',
  });
  assert.equal(env.AGENTDOCK_API_TOKEN, undefined);
  assert.equal(env.AGENTDOCK_API_TOKEN_FILE, undefined);
  assert.equal(env.AGENTDOCK_EXTERNAL_API_TOKEN, undefined);
  assert.equal(env.AGENTDOCK_SECRETS_KEY, undefined);
  assert.equal(env.AGENTDOCK_SECRETS_KEY_FILE, undefined);
  assert.equal(env.AGENTDOCK_MESH_ADMIN_TOKEN, undefined);
  assert.equal(env.SAFE_WORKSPACE_FLAG, '1');
  assert.equal(env.AGENTDOCK_RUN_TOKEN, 'signed-run-token');
  assert.equal(env.AGENTDOCK_SECRETS_KEY, undefined);
  assert.equal(env.SAFE_RUNTIME_FLAG, '1');
  assert.equal(env.HOME, '/home/user');
});

function startProbeServer(handler: RequestListener) {
  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/api/local/v1`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('attached daemon verification rejects auth-off or wrong-token daemons', async () => {
  const token = 'daemon-token-0123456789abcdef0123456789abcdef';
  const enforced = await startProbeServer((req, res) => {
    if (req.url !== '/api/local/v1/runtime') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { status: 'running' } }));
  });
  try {
    assert.equal(
      await verifyDaemonCredential({ baseUrl: enforced.baseUrl, token }),
      true,
    );
    assert.equal(
      await verifyDaemonCredential({ baseUrl: enforced.baseUrl, token: 'wrong-token' }),
      false,
    );
  } finally {
    await enforced.close();
  }

  const authOff = await startProbeServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { status: 'running' } }));
  });
  try {
    assert.equal(
      await verifyDaemonCredential({ baseUrl: authOff.baseUrl, token }),
      false,
      'a daemon that answers unauthenticated control requests must not be trusted',
    );
  } finally {
    await authOff.close();
  }
});
