import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LocalAiCoreServer, type LocalAiCoreServerOptions } from '../../apps/daemon/src/runtime/server.js';
import { issueRunCapability, verifyRunCapability } from '../../apps/daemon/src/runtime/auth/run-capability.js';
import { resolveAuthConfig } from '../../apps/daemon/src/runtime/auth/auth-config.js';
import { withCliAuthorizationHeaders } from '../../apps/daemon/src/cli/cli-helpers.js';
import { resolveExternalPermissionMode } from '../../apps/daemon/src/runtime/external-permission-policy.js';

const CONTROL_TOKEN = 'control-token-0123456789abcdef0123456789abcdef';
const EXTERNAL_TOKEN = 'external-token-0123456789abcdef0123456789abcdef';

function createController() {
  return Object.assign(new EventEmitter(), {
    getRuntimeStatus: async () => ({ status: 'running' as const }),
    startService: async () => ({ status: 'running' as const }),
    getLogs: () => [],
    getLogEntries: () => [],
  });
}

async function startServer(
  options: LocalAiCoreServerOptions,
  bindings: Record<string, unknown> = {},
) {
  const server = new LocalAiCoreServer(
    { controller: createController(), ...bindings } as any,
    { port: 0, ...options },
  );
  await server.start();
  const port = (server as any).server.address().port as number;
  return {
    server,
    base: `http://127.0.0.1:${port}/api/local/v1`,
    root: `http://127.0.0.1:${port}`,
  };
}

async function runWithServer(
  options: LocalAiCoreServerOptions,
  run: (context: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
  bindings: Record<string, unknown> = {},
) {
  const context = await startServer(options, bindings);
  try {
    await run(context);
  } finally {
    await context.server.stop();
  }
}

test('protected routes and legacy aliases reject missing or wrong bearer credentials', async () => {
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        externalToken: EXTERNAL_TOKEN,
        allowedOrigins: [],
        includeDefaultDevOrigins: false,
      },
    },
    async ({ base, root }) => {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);

      for (const path of [`${base}/runtime`, `${root}/runtime`, `${base}/logs`, `${base}/providers`, `${base}/events`]) {
        const missing = await fetch(path);
        assert.equal(missing.status, 401, `${path} must reject missing credentials`);
        assert.match(String(missing.headers.get('www-authenticate') || ''), /Bearer/);

        const wrong = await fetch(path, { headers: { Authorization: 'Bearer wrong-token' } });
        assert.equal(wrong.status, 401, `${path} must reject wrong credentials`);
      }

      const externalAsControl = await fetch(`${base}/runtime`, {
        headers: { Authorization: `Bearer ${EXTERNAL_TOKEN}` },
      });
      assert.equal(externalAsControl.status, 401, 'external token must not authorize control routes');

      const allowed = await fetch(`${root}/runtime`, {
        headers: { Authorization: `Bearer ${CONTROL_TOKEN}` },
      });
      assert.equal(allowed.status, 200);
    },
  );
});

test('external and OpenAI routes require external authorization and never accept run capabilities', async () => {
  const externalService = {
    ensureProject: async () => ({ workspace_id: 'w' }),
    createRun: async () => ({ run_id: 'run:agentdock::x:1' }),
    getRunSnapshot: async () => ({ runId: 'run:agentdock::x:1' }),
    getRunReplayFeed: async () => ({ startedAtMs: Number.NaN, messages: [] }),
  };
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        externalToken: EXTERNAL_TOKEN,
        includeDefaultDevOrigins: false,
      },
    },
    async ({ base }) => {
      for (const path of ['/external/projects', '/external/runs', '/openai/chat/completions']) {
        const missing = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(missing.status, 401, `${path} must require external bearer auth`);
        const control = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONTROL_TOKEN}` },
          body: '{}',
        });
        assert.notEqual(control.status, 401, `${path} accepts control token during the compatibility window`);
        const external = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${EXTERNAL_TOKEN}` },
          body: '{}',
        });
        assert.notEqual(external.status, 401, `${path} accepts the external token`);
      }

      const runToken = issueRunCapability({
        runId: 'run:agentdock::11111111-1111-4111-8111-111111111111:1700000000000',
        threadId: 'thread-1',
        secret: CONTROL_TOKEN,
      });
      const denied = await fetch(`${base}/external/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runToken}` },
        body: '{}',
      });
      assert.equal(denied.status, 401);
    },
    { externalService },
  );
});

test('external and OpenAI routes enforce the server permission ceiling over HTTP', async () => {
  const seenModes: string[] = [];
  const externalService = {
    ensureProject: async () => ({ workspace_id: 'w' }),
    createRun: async (input: { permission_mode?: string }) => {
      const mode = resolveExternalPermissionMode(input.permission_mode, 'acceptEdits');
      seenModes.push(mode);
      return {
        workspace_id: 'external-demo-w',
        thread_id: 'external-demo-t',
        run_id: 'run:agentdock::44444444-4444-4444-8444-444444444444:1792231500000',
      };
    },
    getRunSnapshot: async () => ({ task: { status: 'completed' }, thread: { messages: [] } }),
    getRunReplayFeed: async () => ({ startedAtMs: Number.NaN, messages: [] }),
  };
  await runWithServer(
    {
      auth: {
        mode: 'required',
        externalToken: EXTERNAL_TOKEN,
        controlToken: CONTROL_TOKEN,
        allowedOrigins: [],
        includeDefaultDevOrigins: false,
      },
    },
    async ({ base }) => {
      const escalated = await fetch(`${base}/external/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${EXTERNAL_TOKEN}`,
        },
        body: JSON.stringify({
          external_project_id: 'demo-project',
          prompt: 'Run with elevated permissions',
          permission_mode: 'bypassPermissions',
        }),
      });
      assert.equal(escalated.status, 403);
      const escalatedBody = await escalated.json() as any;
      assert.equal(escalatedBody.ok, false);
      assert.match(String(escalatedBody.error || ''), /exceeds the server external permission policy/);

      const narrowed = await fetch(`${base}/external/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${EXTERNAL_TOKEN}`,
        },
        body: JSON.stringify({
          external_project_id: 'demo-project',
          prompt: 'Run with narrowed permissions',
          permission_mode: 'plan',
        }),
      });
      assert.equal(narrowed.status, 200);

      const omitted = await fetch(`${base}/external/runs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${EXTERNAL_TOKEN}`,
        },
        body: JSON.stringify({
          external_project_id: 'demo-project',
          prompt: 'Run with server default',
        }),
      });
      assert.equal(omitted.status, 200);

      const openAiEscalated = await fetch(`${base}/openai/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${EXTERNAL_TOKEN}`,
        },
        body: JSON.stringify({
          model: 'test-model',
          stream: false,
          metadata: {
            project_id: 'demo-project',
            permission_mode: 'bypassPermissions',
          },
          messages: [{ role: 'user', content: 'Attempt escalation' }],
        }),
      });
      assert.equal(openAiEscalated.status, 403);
      const openAiBody = await openAiEscalated.json() as any;
      assert.equal(openAiBody.error?.code, 'permission_policy_denied');

      assert.deepEqual(seenModes, ['plan', 'acceptEdits']);
    },
    { externalService },
  );
});

test('browser session cookie enforces HttpOnly, SameSite, CSRF, origin and login throttling', async () => {
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        allowedOrigins: ['http://127.0.0.1:5173'],
        includeDefaultDevOrigins: false,
        maxLoginAttempts: 3,
        loginWindowMs: 60_000,
      },
    },
    async ({ base }) => {
      const wrong = await fetch(`${base}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'not-the-token' }),
      });
      assert.equal(wrong.status, 401);

      const created = await fetch(`${base}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
        body: JSON.stringify({ token: CONTROL_TOKEN }),
      });
      assert.equal(created.status, 200);
      const setCookie = String(created.headers.get('set-cookie') || '');
      assert.match(setCookie, /agentdock_session=/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      assert.match(setCookie, /Path=\/api\/local\/v1/);
      const cookie = setCookie.split(';')[0];
      const createdBody = await created.json() as any;
      const csrfToken = createdBody.data.csrfToken as string;
      assert.ok(csrfToken);

      const session = await fetch(`${base}/auth/session`, { headers: { Cookie: cookie } });
      assert.equal(session.status, 200);
      assert.equal((await session.json() as any).data.authenticated, true);

      const read = await fetch(`${base}/runtime`, { headers: { Cookie: cookie } });
      assert.equal(read.status, 200);

      const mutationWithoutCsrf = await fetch(`${base}/runtime/service/start`, {
        method: 'POST',
        headers: { Cookie: cookie },
      });
      assert.equal(mutationWithoutCsrf.status, 403);

      const mutationWithBadCsrf = await fetch(`${base}/runtime/service/start`, {
        method: 'POST',
        headers: { Cookie: cookie, 'x-agentdock-csrf': 'bad-csrf' },
      });
      assert.equal(mutationWithBadCsrf.status, 403);

      const mutationWithCsrf = await fetch(`${base}/runtime/service/start`, {
        method: 'POST',
        headers: { Cookie: cookie, 'x-agentdock-csrf': csrfToken, Origin: 'http://127.0.0.1:5173' },
      });
      assert.equal(mutationWithCsrf.status, 200);

      const untrustedOrigin = await fetch(`${base}/runtime/service/start`, {
        method: 'POST',
        headers: { Cookie: cookie, 'x-agentdock-csrf': csrfToken, Origin: 'http://127.0.0.1:9999' },
      });
      assert.equal(untrustedOrigin.status, 403);

      const logoutWithoutCsrf = await fetch(`${base}/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      assert.equal(logoutWithoutCsrf.status, 403);

      const logout = await fetch(`${base}/auth/session`, {
        method: 'DELETE',
        headers: { Cookie: cookie, 'x-agentdock-csrf': csrfToken },
      });
      assert.equal(logout.status, 200);
      assert.match(String(logout.headers.get('set-cookie') || ''), /Max-Age=0/);

      const afterLogout = await fetch(`${base}/runtime`, { headers: { Cookie: cookie } });
      assert.equal(afterLogout.status, 401);

      for (let attempt = 0; attempt < 4; attempt += 1) {
        const response = await fetch(`${base}/auth/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: `bad-${attempt}` }),
        });
        if (attempt === 3) {
          assert.equal(response.status, 429);
        }
      }

      const loginOrigin = await fetch(`${base}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ token: CONTROL_TOKEN }),
      });
      assert.equal(loginOrigin.status, 403);
    },
  );
});

test('CORS reflects only exact allowlisted origins and null only in explicit desktop mode', async () => {
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        allowedOrigins: ['https://admin.example'],
        includeDefaultDevOrigins: false,
      },
    },
    async ({ root }) => {
      const allowed = await fetch(`${root}/api/local/v1/health`, {
        headers: { Origin: 'https://admin.example' },
      });
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://admin.example');
      assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

      const localhost = await fetch(`${root}/api/local/v1/health`, {
        headers: { Origin: 'http://127.0.0.1:9999' },
      });
      assert.equal(localhost.headers.get('access-control-allow-origin'), null);

      const nullOrigin = await fetch(`${root}/api/local/v1/health`, {
        headers: { Origin: 'null' },
      });
      assert.equal(nullOrigin.headers.get('access-control-allow-origin'), null);

      const preflight = await fetch(`${root}/api/local/v1/runtime`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://admin.example' },
      });
      assert.equal(preflight.status, 204);
      assert.match(String(preflight.headers.get('access-control-allow-headers') || ''), /X-AgentDock-CSRF/);
    },
  );

  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        allowedOrigins: [],
        includeDefaultDevOrigins: false,
        desktopMode: true,
      },
    },
    async ({ root }) => {
      const nullOrigin = await fetch(`${root}/api/local/v1/health`, {
        headers: { Origin: 'null' },
      });
      assert.equal(nullOrigin.headers.get('access-control-allow-origin'), 'null');
      assert.equal(nullOrigin.headers.get('access-control-allow-credentials'), 'true');
    },
  );
});

test('run capabilities are short-lived, signed and restricted to bound resources', async () => {
  const threadId = 'thread-workspace-a';
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        includeDefaultDevOrigins: false,
      },
    },
    async ({ base }) => {
      const token = issueRunCapability({
        runId: 'run:agentdock::22222222-2222-4222-8222-222222222222:1700000000000',
        threadId,
        workspaceId: 'workspace-a',
        secret: CONTROL_TOKEN,
      });
      const allowedRoute = await fetch(`${base}/threads/${encodeURIComponent(threadId)}/runtime-snapshot`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(allowedRoute.status, 404, 'authorized run token reaches handler resolution (no handler bound in this fixture)');

      const otherThread = await fetch(`${base}/threads/thread-other/runtime-snapshot`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(otherThread.status, 403);

      const adminRoute = await fetch(`${base}/providers`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(adminRoute.status, 403);

      for (const [method, path, body] of [
        ['POST', '/scheduler/jobs', '{}'],
        ['POST', '/automations', '{}'],
        ['POST', '/butler/tasks', '{}'],
        ['GET', '/events', ''],
      ] as const) {
        const denied = await fetch(`${base}${path}`, {
          method,
          headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            Authorization: `Bearer ${token}`,
          },
          ...(body ? { body } : {}),
        });
        assert.equal(denied.status, 403, `run token must not authorize unbound route ${method} ${path}`);
      }

      const tampered = `${token.slice(0, -4)}AAAA`;
      const tamperedResponse = await fetch(`${base}/threads/${encodeURIComponent(threadId)}/runtime-snapshot`, {
        headers: { Authorization: `Bearer ${tampered}` },
      });
      assert.equal(tamperedResponse.status, 401);

      const payload = verifyRunCapability(token, CONTROL_TOKEN);
      assert.ok(payload);
      assert.equal(verifyRunCapability(token, CONTROL_TOKEN, payload!.exp + 1), null);
      assert.equal(verifyRunCapability(token, 'different-secret'), null);
    },
  );
});

test('hook token and Butler capability protocols stay narrow and separate from control credentials', async () => {
  const hooks = {
    authenticateWebhook: () => ({ id: 'monitor-1', workspaceId: 'w' }),
    triggerWebhook: async () => ({ accepted: true }),
  };
  const butler = {
    runAgentCommand: async () => ({ ok: true }),
    listBots: async () => [],
  };
  await runWithServer(
    {
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        includeDefaultDevOrigins: false,
      },
    },
    async ({ base }) => {
      const hook = await fetch(`${base}/automation/hooks/hook-1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hook-token': 'monitor-token' },
        body: '{}',
      });
      assert.equal(hook.status, 200);

      const hookWithQueryToken = await fetch(`${base}/automation/hooks/hook-1?token=monitor-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hook-token': 'monitor-token' },
        body: '{}',
      });
      assert.equal(hookWithQueryToken.status, 401, 'query tokens must be rejected even with a valid header');

      const butlerWithoutCapability = await fetch(`${base}/butler/agent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CONTROL_TOKEN}`,
          'x-agentdock-thread-id': 'thread-1',
          'x-agentdock-run-id': 'run:agentdock::11111111-1111-4111-8111-111111111111:1700000000000',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      assert.equal(butlerWithoutCapability.status, 400, 'control token must not replace a Butler capability');

      const butlerWithCapability = await fetch(`${base}/butler/agent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-agentdock-thread-id': 'thread-1',
          'x-agentdock-run-id': 'run:agentdock::11111111-1111-4111-8111-111111111111:1700000000000',
          'x-agentdock-butler-capability': 'butler-capability',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      assert.equal(butlerWithCapability.status, 200);
    },
    { automationMonitors: hooks, butler },
  );
});

test('auth config loads token files with precedence and CLI sends bearer headers', () => {
  const config = resolveAuthConfig(
    { includeDefaultDevOrigins: false },
    { AGENTDOCK_API_TOKEN: 'inline-token', AGENTDOCK_ALLOWED_ORIGINS: 'https://a.example, *' },
  );
  assert.equal(config.controlToken, 'inline-token');
  assert.equal(config.allowedOrigins.has('https://a.example'), true);
  assert.equal([...config.allowedOrigins].includes('*'), false);

  const runHeaders = withCliAuthorizationHeaders({ Accept: 'text/event-stream' }, {
    AGENTDOCK_RUN_TOKEN: 'run-capability',
    AGENTDOCK_API_TOKEN: 'control-token',
  });
  assert.equal(runHeaders.Authorization, 'Bearer run-capability');
  assert.equal(Object.keys(runHeaders).filter((key) => key.toLowerCase() === 'authorization').length, 1);

  const explicit = withCliAuthorizationHeaders({ Authorization: 'Bearer explicit' }, {
    AGENTDOCK_RUN_TOKEN: 'run-capability',
  });
  assert.equal(explicit.Authorization, 'Bearer explicit');
});
