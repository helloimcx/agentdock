import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AutomationMonitorService, WebhookTriggerError } from '../../apps/daemon/src/automation/automation-monitor-service.js';
import { AutomationService } from '../../apps/daemon/src/automation/automation-service.js';
import { DecisionLogService } from '../../apps/daemon/src/automation/decision-log-service.js';
import { toPublicAutomationMonitorId } from '../../apps/daemon/src/automation/monitor-id.js';
import { WebhookMonitorProvider } from '../../apps/daemon/src/automation/webhook-provider.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { LocalCoreEventBus } from '../../apps/daemon/src/kernel/event-bus.js';
import { parseLocalAiCoreRoute } from '../../apps/daemon/src/runtime/server-routes.js';
import { registerAutomationHandlers } from '../../apps/daemon/src/runtime/handlers/automation-handler.js';
import type { RouteHandler } from '../../apps/daemon/src/runtime/server-helpers.js';
import { parseMonitorCondition } from '../../apps/daemon/src/cli/monitor-cli-parsers.js';

function fixture(execute?: (automationId: string) => Promise<void>) {
  const path = mkdtempSync(join(tmpdir(), 'webhook-monitor-test-'));
  const store = new LocalCoreAcpStore(path);
  const eventBus = new LocalCoreEventBus();
  const executedActions: string[] = [];
  const automations = new AutomationService({
    store,
    eventBus,
    actionExecutor: {
      async execute({ automation }) {
        executedActions.push(automation.id);
        await execute?.(automation.id);
        return {
          threadId: 'thread:test-workspace::11111111-2222-3333-4444-555555555555',
          acpRunId: `run:agentdock::${automation.id}:${Date.now()}`,
          deliveryStatus: 'succeeded' as const,
        };
      },
    },
    ownershipPolicy: { executes: () => true },
  });

  const webhookProvider = new WebhookMonitorProvider();
  const monitors = new AutomationMonitorService({
    store,
    automations,
    eventBus,
    providers: [webhookProvider],
  });

  return {
    path,
    store,
    eventBus,
    automations,
    monitors,
    webhookProvider,
    executedActions,
    close() {
      store.close();
      rmSync(path, { recursive: true, force: true });
    },
  };
}

test('WebhookMonitorProvider declares webhook sourceType and mode', () => {
  const provider = new WebhookMonitorProvider();
  assert.equal(provider.sourceType, 'webhook');
  assert.ok((provider.modes as string[]).includes('webhook'));
});

test('createMonitor auto-generates hookId and token if omitted for webhook source', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'CI Alerts Webhook',
      sourceType: 'webhook',
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze CI alert: {{payload.event}}',
    });

    assert.equal(monitor.sourceType, 'webhook');
    assert.ok(typeof monitor.sourceConfig.hookId === 'string' && monitor.sourceConfig.hookId.startsWith('wh_'));
    assert.ok(typeof monitor.sourceConfig.token === 'string' && monitor.sourceConfig.token.startsWith('whsec_'));

    // Preserves custom hookId and token if supplied
    const custom = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'GitHub Triage Webhook',
      sourceType: 'webhook',
      sourceConfig: {
        hookId: 'github-triage',
        token: 'secret-custom-token-12345',
      },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Triage issue: {{payload.issue.title}}',
    });

    assert.equal(custom.sourceConfig.hookId, 'github-triage');
    assert.equal(custom.sourceConfig.token, 'secret-custom-token-12345');
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('webhook tokens are stored as one-way hashes, shown only on create or rotation, and remain usable', async () => {
  const context = fixture();
  try {
    const token = 'secret-custom-token-12345';
    const created = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Hashed Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'hashed-hook', token },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze webhook event.',
    });
    assert.equal(created.sourceConfig.token, token);

    const stored = (context.store as unknown as {
      db: { prepare(sql: string): { get(id: string): { activation_json: string } } };
    }).db.prepare('SELECT activation_json FROM automations WHERE id = ?').get(created.id);
    assert.equal(stored.activation_json.includes(token), false);
    const activation = JSON.parse(stored.activation_json) as {
      sourceConfig: Record<string, unknown>;
    };
    assert.match(String(activation.sourceConfig.tokenHash), /^sha256:[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(activation.sourceConfig, 'token'), false);

    const listed = context.monitors.listMonitors('workspace-a').find((item) => item.id === created.id);
    assert.equal(listed?.sourceConfig.token, undefined);
    assert.equal(listed?.sourceConfig.tokenHash, undefined);
    assert.equal(listed?.sourceConfig.webhookTokenConfigured, true);
    assert.equal(listed?.sourceConfig.hookId, 'hashed-hook');

    const first = await context.monitors.triggerWebhook('hashed-hook', { event: 'ping' }, token);
    assert.equal(first.decision, 'triggered');

    const updated = await context.monitors.updateMonitor(created.id, {
      title: 'Hashed Hook Updated',
      sourceConfig: { hookId: 'hashed-hook' },
    });
    assert.equal(updated.sourceConfig.token, undefined);
    assert.equal(updated.sourceConfig.webhookTokenConfigured, true);
    await context.monitors.triggerWebhook('hashed-hook', { event: 'still-valid' }, token);

    const rotated = await context.monitors.updateMonitor(created.id, {
      sourceConfig: { hookId: 'hashed-hook', token: 'rotated-webhook-token-67890' },
    });
    assert.equal(rotated.sourceConfig.token, 'rotated-webhook-token-67890');
    await assert.rejects(
      () => context.monitors.triggerWebhook('hashed-hook', { event: 'old' }, token),
      /Invalid or missing webhook token/,
    );
    await context.monitors.triggerWebhook(
      'hashed-hook',
      { event: 'new' },
      'rotated-webhook-token-67890',
    );
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('triggerWebhook authenticates token and evaluates condition', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Deploy Failure Hook',
      sourceType: 'webhook',
      sourceConfig: {
        hookId: 'deploy-fail',
        token: 'sec-deploy-token-999',
      },
      condition: { metric: 'expression', operator: '==', value: true, expression: 'status == "failed"' },
      promptTemplate: 'Analyze failure for {{payload.service}}',
      cooldownMs: 60_000,
    });

    // 1. Invalid token rejects with 401-style error
    await assert.rejects(
      () => context.monitors.triggerWebhook('deploy-fail', { status: 'failed' }, 'wrong-token'),
      /Invalid or missing webhook token/,
    );

    // 2. Missing token rejects
    await assert.rejects(
      () => context.monitors.triggerWebhook('deploy-fail', { status: 'failed' }, undefined),
      /Invalid or missing webhook token/,
    );

    // 3. Unknown hookId rejects with 404-style error
    await assert.rejects(
      () => context.monitors.triggerWebhook('non-existent-hook', { status: 'failed' }, 'sec-deploy-token-999'),
      /Webhook monitor not found/,
    );

    // 4. Condition does NOT match: status == "success"
    const nonMatchResult = await context.monitors.triggerWebhook(
      'deploy-fail',
      { status: 'success', service: 'billing' },
      'sec-deploy-token-999',
    );
    assert.equal(nonMatchResult.decision, 'not_matched');
    assert.equal(context.executedActions.length, 0);

    // 5. Valid token + condition matches: triggers action execution
    const matchResult = await context.monitors.triggerWebhook(
      'deploy-fail',
      { status: 'failed', service: 'billing' },
      'sec-deploy-token-999',
    );
    assert.equal(matchResult.decision, 'triggered');
    assert.equal(context.executedActions.length, 1);
    assert.equal(context.executedActions[0], monitor.id);

    // 6. Immediate second trigger within cooldown period: skipped_cooldown
    const cooldownResult = await context.monitors.triggerWebhook(
      'deploy-fail',
      { status: 'failed', service: 'billing' },
      'sec-deploy-token-999',
    );
    assert.equal(cooldownResult.decision, 'skipped_cooldown');
    assert.equal(context.executedActions.length, 1); // No new execution
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('triggerWebhook decides from a latest-evaluation lookup instead of the full history', async () => {
  const context = fixture();
  const automations = context.automations as unknown as Record<string, unknown>;
  const originalListEvaluations = automations.listEvaluations;
  try {
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'History Read Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'history-read', token: 'sec-history' },
      condition: { metric: 'expression', operator: '==', value: true, expression: 'status == "failed"' },
      promptTemplate: 'Analyze failure for {{payload.service}}',
      cooldownMs: 60_000,
    });

    // Any decision-path read of the full history would take [0] and see this
    // stale sentinel, flipping the asserted decisions — even from inside an
    // error-swallowing caller that a throwing stub could not catch.
    automations.listEvaluations = () => [{
      id: 'automation-evaluation:stale-sentinel',
      automationId: 'automation:stale-sentinel',
      status: 'finished',
      activationKind: 'provider-event',
      conditionOutcome: 'not_matched',
      triggerDecision: 'skipped_cooldown',
    }];

    const match = await context.monitors.triggerWebhook('history-read', { status: 'failed' }, 'sec-history');
    assert.equal(match.decision, 'triggered');
    const cooldown = await context.monitors.triggerWebhook('history-read', { status: 'failed' }, 'sec-history');
    assert.equal(cooldown.decision, 'skipped_cooldown');
    assert.equal(context.executedActions.length, 1);
  } finally {
    automations.listEvaluations = originalListEvaluations;
    await context.monitors.stop();
    context.close();
  }
});

test('webhook evaluation checks active runs without reading the full run history', async () => {
  const context = fixture();
  const automations = context.automations as unknown as Record<string, unknown>;
  const originalListRuns = automations.listRuns;
  try {
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Active Run Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'active-run', token: 'sec-active' },
      condition: { metric: 'expression', operator: '==', value: true, expression: 'status == "failed"' },
      promptTemplate: 'Analyze failure for {{payload.service}}',
      cooldownMs: 60_000,
    });

    // A stale 'running' sentinel in the run history would flip the decision to
    // skipped_action_running if the admission check still scanned the full
    // history instead of asking the store for an active run.
    automations.listRuns = () => [{
      id: 'automation-run:stale-sentinel',
      automationId: 'automation:stale-sentinel',
      evaluationId: 'automation-evaluation:stale-sentinel',
      status: 'running',
      createdAt: '2026-09-22T00:00:00.000Z',
    }];

    const match = await context.monitors.triggerWebhook('active-run', { status: 'failed' }, 'sec-active');
    assert.equal(match.decision, 'triggered');
    assert.equal(context.executedActions.length, 1);
  } finally {
    automations.listRuns = originalListRuns;
    await context.monitors.stop();
    context.close();
  }
});

test('triggerWebhook token compare rejects wrong-length tokens with 401', async () => {
  const context = fixture();
  try {
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Length Mismatch Hook',
      sourceType: 'webhook',
      sourceConfig: {
        hookId: 'length-hook',
        token: 'sec-deploy-token-999',
      },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
      cooldownMs: 60_000,
    });

    // Shorter and longer wrong tokens must both reject with the typed 401
    // error — the timing-safe compare must not throw on length mismatch.
    await assert.rejects(
      () => context.monitors.triggerWebhook('length-hook', { event: 't' }, 'x'),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 401,
    );
    await assert.rejects(
      () => context.monitors.triggerWebhook(
        'length-hook',
        { event: 't' },
        'x'.repeat(64),
      ),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 401,
    );
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('authenticateWebhook enforces hook existence, enabled state, and token before any payload work', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Pre-Auth Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'pre-auth-hook', token: 'sec-pre-auth' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });

    assert.throws(
      () => context.monitors.authenticateWebhook('missing-hook', 'sec-pre-auth'),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 404,
    );
    assert.throws(
      () => context.monitors.authenticateWebhook('pre-auth-hook', 'wrong'),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 401,
    );
    assert.throws(
      () => context.monitors.authenticateWebhook('pre-auth-hook', undefined),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 401,
    );
    await context.monitors.updateMonitor(monitor.id, { enabled: false });
    assert.throws(
      () => context.monitors.authenticateWebhook('pre-auth-hook', 'sec-pre-auth'),
      (error: unknown) => error instanceof WebhookTriggerError && error.status === 400,
    );
    await context.monitors.updateMonitor(monitor.id, { enabled: true });
    assert.doesNotThrow(() => context.monitors.authenticateWebhook('pre-auth-hook', 'sec-pre-auth'));
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('getMonitorByHookId resolves a hook without scanning all monitors', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Hook Lookup Scanner',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'scanner-hook', token: 'sec-scanner' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Hook Lookup Scanner Github Clash',
      sourceType: 'github',
      sourceConfig: { hookId: 'scanner-hook', token: 'sec-clash' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Github Only Hook',
      sourceType: 'github',
      sourceConfig: { hookId: 'solo-github-hook', token: 'sec-solo' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });

    const automations = context.automations as unknown as Record<string, unknown>;
    const countCalls = (method: string) => {
      const original = (automations[method] as (...args: unknown[]) => unknown).bind(context.automations);
      let calls = 0;
      automations[method] = (...args: unknown[]) => {
        calls += 1;
        return original(...args);
      };
      return () => calls;
    };
    const listCalls = countCalls('list');
    const runCalls = countCalls('listRuns');
    const evaluationCalls = countCalls('listEvaluations');

    const resolved = context.monitors.getMonitorByHookId('scanner-hook');
    assert.equal(resolved?.id, monitor.id, 'a shared hookId must resolve to the webhook monitor, not a newer non-webhook one');
    assert.equal(resolved?.sourceConfig?.hookId, 'scanner-hook');
    assert.equal(
      context.monitors.getMonitorByHookId('solo-github-hook'),
      undefined,
      'hookIds held only by non-webhook monitors must not authenticate',
    );
    assert.equal(context.monitors.getMonitorByHookId('missing-hook'), undefined);
    assert.equal(listCalls(), 0, 'hook resolution must hit the store index, not enumerate every monitor');
    assert.equal(runCalls(), 0, 'hook resolution must not eagerly load the run history');
    assert.equal(evaluationCalls(), 0, 'hook resolution must not eagerly load the evaluation history');

    const prefixed = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Prefixed Custom Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'monitor:custom-hook', token: 'sec-prefixed' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });
    assert.equal(
      context.monitors.getMonitorByHookId('monitor:custom-hook')?.id,
      prefixed.id,
      'a custom hookId colliding with the internal id prefix must still resolve by hook',
    );
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('triggerWebhook rejects when monitor is disabled', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Disabled Hook',
      sourceType: 'webhook',
      sourceConfig: {
        hookId: 'disabled-hook',
        token: 'sec-disabled',
      },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
      enabled: false,
    });

    await assert.rejects(
      () => context.monitors.triggerWebhook('disabled-hook', { event: 'test' }, 'sec-disabled'),
      /Webhook monitor is disabled/,
    );
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('parseLocalAiCoreRoute parses POST /api/local/v1/automation/hooks/:hookId', () => {
  const route = parseLocalAiCoreRoute('POST', '/api/local/v1/automation/hooks/hook-abc-123');
  assert.deepEqual(route, {
    name: 'automation.hooks.trigger',
    hookId: 'hook-abc-123',
  });

  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/automation/hooks/hook-abc-123'), null);
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/automation/hooks'), null);
});

test('legacy monitor ID routes reject IDs outside the supplied workspace', async () => {
  const calls: string[] = [];
  const monitors = {
    getMonitorIdentity: () => ({ id: 'monitor-internal-b', workspaceId: 'workspace-b' }),
    getMonitor: () => { calls.push('get'); return {}; },
    listRuns: () => { calls.push('runs'); return []; },
    runMonitorNow: () => { calls.push('run'); return {}; },
    updateMonitor: () => { calls.push('update'); return {}; },
    resolveRequiredMonitorId: () => { calls.push('delete'); return 'monitor-internal-b'; },
    deleteMonitor: () => { calls.push('delete-action'); return {}; },
  };
  const decisions = { listDecisions: () => { calls.push('decisions'); return []; } };
  const handlers = new Map<string, RouteHandler>();
  registerAutomationHandlers(handlers, monitors as any, decisions as any);
  const routeNames = [
    'automation.monitor.get', 'automation.monitor.runs', 'automation.monitor.run',
    'automation.monitor.update', 'automation.monitor.delete', 'automation.monitor.decisions',
  ];

  for (const name of routeNames) {
    const handler = handlers.get(name);
    assert.ok(handler, `${name} handler must be registered`);
    await assert.rejects(
      handler!({ name, monitorId: 'monitor-public-b' } as any, Readable.from([]) as any, {} as any,
        new URL('http://127.0.0.1/api/local/v1/automation/monitors/monitor-public-b?workspace_id=workspace-a')),
      /not found in this workspace/,
      name,
    );
  }
  assert.deepEqual(calls, []);
});

test('HTTP automation.hooks.trigger handler accepts header tokens and rejects query tokens', async () => {
  const context = fixture();
  try {
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'HTTP Hook Test',
      sourceType: 'webhook',
      sourceConfig: {
        hookId: 'http-test-hook',
        token: 'auth-secret-token',
      },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Triggered via HTTP',
      cooldownMs: 0,
    });

    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors);

    const handler = handlers.get('automation.hooks.trigger');
    assert.ok(handler, 'automation.hooks.trigger handler must be registered');

    // Test helper to mock req/res
    function mockReq(body: any, headers: Record<string, string> = {}) {
      const data = Buffer.from(JSON.stringify(body));
      const stream = Readable.from(data) as any;
      stream.headers = headers;
      return stream;
    }

    function mockRes() {
      return {
        statusCode: 200,
        bodyData: '',
        setHeader(_name: string, _value: string) {},
        writeHead(code: number, _headers?: any) {
          this.statusCode = code;
        },
        end(data?: any) {
          this.bodyData = data || '';
        },
        get body() { return this.bodyData ? JSON.parse(this.bodyData) : null; },
      };
    }

    // 1. Bearer token in Authorization header
    const res1 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
      mockReq({ event: 'ping' }, { authorization: 'Bearer auth-secret-token' }),
      res1 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook'),
    );
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.success, true);
    assert.equal(res1.body.decision, 'triggered');

    // 2. X-Hook-Token header
    const res2 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
      mockReq({ event: 'ping2' }, { 'x-hook-token': 'auth-secret-token' }),
      res2 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook'),
    );
    assert.equal(res2.statusCode, 200);

    // 2b. Token-looking query params are rejected even with a valid header
    for (const param of ['token', 'access_token', 'hook-token', 'apiKey', 'secret', 'signature', 'auth']) {
      const rejected = mockRes();
      await handler!(
        { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
        mockReq({ event: 'ping-query' }, { authorization: 'Bearer auth-secret-token' }),
        rejected as any,
        new URL(`http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook?${param}=auth-secret-token`),
      );
      assert.equal(rejected.statusCode, 401, `${param} must be rejected even with a valid header`);
      assert.match(String(rejected.body?.error || ''), /Invalid or missing webhook token/);
      assert.equal(String(rejected.body?.error || '').includes('auth-secret-token'), false);
    }
    assert.equal(context.executedActions.length, 2);

    // 3. Query param token is never accepted as a credential
    const res3 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
      mockReq({ event: 'ping3' }),
      res3 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook?token=auth-secret-token'),
    );
    assert.equal(res3.statusCode, 401);
    assert.match(String(res3.body?.error || ''), /Invalid or missing webhook token/);
    assert.equal(String(res3.body?.error || '').includes('auth-secret-token'), false);
    assert.equal(context.executedActions.length, 2);

    // 4. Invalid token returns 401
    const res4 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
      mockReq({ event: 'bad' }, { authorization: 'Bearer wrong' }),
      res4 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook'),
    );
    assert.equal(res4.statusCode, 401);

    // 5. Unknown hookId returns 404
    const res5 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'unknown-hook' } as any,
      mockReq({ event: 'test' }, { authorization: 'Bearer auth-secret-token' }),
      res5 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/unknown-hook'),
    );
    assert.equal(res5.statusCode, 404);

    // 6. Non-JSON raw body is parsed as { raw: text }
    const res6 = mockRes();
    await handler!(
      { name: 'automation.hooks.trigger', hookId: 'http-test-hook' } as any,
      {
        headers: { authorization: 'Bearer auth-secret-token' },
        [Symbol.asyncIterator]: async function* () {
          yield Buffer.from('plain text body');
        },
      } as any,
      res6 as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/http-test-hook'),
    );
    assert.equal(res6.statusCode, 200);
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('webhook trigger authenticates before consuming the request body', async () => {
  const context = fixture();
  try {
    await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Auth Order Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'auth-order-hook', token: 'sec-order' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });

    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors);
    const handler = handlers.get('automation.hooks.trigger');
    assert.ok(handler, 'automation.hooks.trigger handler must be registered');

    function mockReq(body: unknown, headers: Record<string, string>) {
      const stream = Readable.from(Buffer.from(JSON.stringify(body))) as any;
      stream.headers = headers;
      return stream;
    }

    // Invalid token + oversized payload: the 401 must win before the body is
    // buffered or the 1 MiB cap produces a 400.
    const oversized = { event: 'x'.repeat(2 << 20) };
    const res = mockJsonRes();
    await handler(
      { name: 'automation.hooks.trigger', hookId: 'auth-order-hook' } as any,
      mockReq(oversized, { authorization: 'Bearer wrong' }),
      res as any,
      new URL('http://127.0.0.1/api/local/v1/automation/hooks/auth-order-hook'),
    );
    assert.equal(res.statusCode, 401);
    assert.match(String(res.body?.error || ''), /Invalid or missing webhook token/);

    // Valid token + oversized payload still surfaces the body-cap 400 via the
    // central request-validation mapping (rejected, not stored or executed).
    const resTooLarge = mockJsonRes();
    await assert.rejects(
      () => handler(
        { name: 'automation.hooks.trigger', hookId: 'auth-order-hook' } as any,
        mockReq(oversized, { authorization: 'Bearer sec-order' }),
        resTooLarge as any,
        new URL('http://127.0.0.1/api/local/v1/automation/hooks/auth-order-hook'),
      ),
      /Request body exceeds/,
    );
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('automation.monitor.delete forgets the monitor decision memory', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Forgotten Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'forget-hook', token: 'sec-forget' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Hello',
    });

    // Route the delete through the public short id so the test proves the
    // handler resolves it to the internal id used as the decision-memory key.
    const publicId = toPublicAutomationMonitorId(monitor.id);
    assert.notEqual(publicId, monitor.id);

    const forgotten: string[] = [];
    const decisionService = {
      listDecisions: async () => [],
      forgetMonitor: (monitorId: string) => { forgotten.push(monitorId); },
    };
    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors, decisionService as any);
    const handler = handlers.get('automation.monitor.delete');
    assert.ok(handler, 'automation.monitor.delete handler must be registered');

    const res = mockJsonRes();
    await handler(
      { name: 'automation.monitor.delete', monitorId: publicId } as any,
      {} as any,
      res as any,
      new URL(`http://127.0.0.1/api/local/v1/automation/monitors/${publicId}`),
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(forgotten, [monitor.id]);
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

function mockJsonRes() {
  return {
    statusCode: 200,
    bodyData: '',
    setHeader() {},
    writeHead(code: number) { this.statusCode = code; },
    end(data?: unknown) { this.bodyData = String(data || ''); },
    get body() { return this.bodyData ? JSON.parse(this.bodyData) : null; },
  };
}

test('parseMonitorCondition correctly parses quoted string literals without double escaping', () => {
  const parsed = parseMonitorCondition('status == "failed"');
  assert.equal(parsed.metric, 'status');
  assert.equal(parsed.operator, '==');
  assert.equal(parsed.value, 'failed');

  const parsedSingle = parseMonitorCondition("env == 'production'");
  assert.equal(parsedSingle.metric, 'env');
  assert.equal(parsedSingle.operator, '==');
  assert.equal(parsedSingle.value, 'production');
});

test('automation.monitor.decisions resolves public short monitor ids to internal decision keys', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Webhook Decision Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'decision-hook', token: 'sec-decision' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze the webhook event.',
    });

    const workspacePath = join(context.path, 'workspace');
    const decisionService = new DecisionLogService({ getWorkspacePath: () => workspacePath });
    await decisionService.appendDecision({
      id: 'dec_9f2e4a6b8c3d4e5f',
      monitorId: monitor.id,
      workspaceId: 'workspace-a',
      runId: `run:agentdock::${monitor.id}:1756950000000`,
      threadId: 'thread:workspace-a::11111111-2222-3333-4444-555555555555',
      action: 'BUY',
      confidence: 70,
      thesis: 'Lower-band entry with a dividend cushion.',
      bullPoints: ['Boll %B 0.04'],
      bearPoints: [],
      keyAssumptions: ['Dividend stays >= 4%'],
      dataSnapshot: { symbol: 'AAPL' },
      createdAt: '2026-09-09T08:00:00.000Z',
      retrospectiveStatus: 'pending',
    });

    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors, decisionService);
    const handler = handlers.get('automation.monitor.decisions');
    assert.ok(handler, 'automation.monitor.decisions handler must be registered');

    const publicId = toPublicAutomationMonitorId(monitor.id);
    assert.notEqual(publicId, monitor.id);

    const res = {
      statusCode: 200,
      bodyData: '',
      setHeader() {},
      writeHead(code: number) { this.statusCode = code; },
      end(data?: unknown) { this.bodyData = String(data || ''); },
      get body() { return this.bodyData ? JSON.parse(this.bodyData) : null; },
    };
    await handler(
      { name: 'automation.monitor.decisions', monitorId: publicId } as any,
      {} as any,
      res as any,
      new URL(`http://127.0.0.1/api/local/v1/automation/monitors/${publicId}/decisions`),
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.decisions.length, 1);
    assert.equal(res.body.data.decisions[0].id, 'dec_9f2e4a6b8c3d4e5f');
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('automation.monitor.decisions resolves identity without eager evaluation queries', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Identity Resolution Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'identity-hook', token: 'sec-identity' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze the webhook event.',
    });

    const workspacePath = join(context.path, 'workspace');
    const decisionService = new DecisionLogService({ getWorkspacePath: () => workspacePath });
    await decisionService.appendDecision({
      id: 'dec_b4c5d6e7f8091223',
      monitorId: monitor.id,
      workspaceId: 'workspace-a',
      runId: `run:agentdock::${monitor.id}:1756950000002`,
      threadId: 'thread:workspace-a::11111111-2222-3333-4444-555555555555',
      action: 'WATCH',
      confidence: 50,
      thesis: 'Identity-only resolution.',
      bullPoints: [],
      bearPoints: [],
      keyAssumptions: [],
      dataSnapshot: {},
      createdAt: '2026-09-13T08:00:00.000Z',
      retrospectiveStatus: 'pending',
    });

    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors, decisionService);
    const handler = handlers.get('automation.monitor.decisions');
    assert.ok(handler, 'automation.monitor.decisions handler must be registered');

    // Identity resolution must not pay getMonitor's eager evaluation/run/state
    // queries: the decisions drawer only needs the internal id + workspaceId.
    const automations = context.automations as any;
    const eager = { evaluations: 0, runs: 0, state: 0 };
    for (const [method, counter] of [
      ['listEvaluations', 'evaluations'],
      ['listRuns', 'runs'],
      ['getLatestEvaluationWithState', 'state'],
    ] as const) {
      const original = automations[method].bind(context.automations);
      automations[method] = (...args: unknown[]) => {
        eager[counter] += 1;
        return original(...args);
      };
    }

    const publicId = toPublicAutomationMonitorId(monitor.id);
    assert.notEqual(publicId, monitor.id);
    const res = mockJsonRes();
    await handler(
      { name: 'automation.monitor.decisions', monitorId: publicId } as any,
      {} as any,
      res as any,
      new URL(`http://127.0.0.1/api/local/v1/automation/monitors/${publicId}/decisions`),
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.decisions.length, 1);
    assert.equal(res.body.data.decisions[0].id, 'dec_b4c5d6e7f8091223');
    assert.deepEqual(eager, { evaluations: 0, runs: 0, state: 0 });
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('automation.monitor.decisions reads persisted decisions after restart from the workspace dir', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Restarted Decision Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'restart-hook', token: 'sec-restart' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze the webhook event.',
    });

    const workspacePath = join(context.path, 'workspace');
    const writer = new DecisionLogService({ getWorkspacePath: () => workspacePath });
    await writer.appendDecision({
      id: 'dec_a1b2c3d4e5f60718',
      monitorId: monitor.id,
      workspaceId: 'workspace-a',
      runId: `run:agentdock::${monitor.id}:1756950000001`,
      threadId: 'thread:workspace-a::11111111-2222-3333-4444-555555555555',
      action: 'HOLD',
      confidence: 55,
      thesis: 'Wait for band retest.',
      bullPoints: [],
      bearPoints: [],
      keyAssumptions: [],
      dataSnapshot: { symbol: 'MSFT' },
      createdAt: '2026-09-10T08:00:00.000Z',
      retrospectiveStatus: 'pending',
    }, workspacePath);

    const reader = new DecisionLogService({ getWorkspacePath: () => workspacePath });
    const handlers = new Map<string, RouteHandler>();
    registerAutomationHandlers(handlers, context.monitors, reader);
    const handler = handlers.get('automation.monitor.decisions');
    assert.ok(handler, 'automation.monitor.decisions handler must be registered');

    const res = {
      statusCode: 200,
      bodyData: '',
      setHeader() {},
      writeHead(code: number) { this.statusCode = code; },
      end(data?: unknown) { this.bodyData = String(data || ''); },
      get body() { return this.bodyData ? JSON.parse(this.bodyData) : null; },
    };
    await handler(
      { name: 'automation.monitor.decisions', monitorId: monitor.id } as any,
      {} as any,
      res as any,
      new URL(`http://127.0.0.1/api/local/v1/automation/monitors/${monitor.id}/decisions`),
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.decisions.length, 1);
    assert.equal(res.body.data.decisions[0].id, 'dec_a1b2c3d4e5f60718');
    assert.equal(res.body.data.decisions[0].action, 'HOLD');
  } finally {
    await context.monitors.stop();
    context.close();
  }
});


test('updateMonitor and deleteMonitor resolve a public short id exactly once', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'Resolution Probe Hook',
      sourceType: 'webhook',
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Probe {{payload.x}}',
      enabled: false,
    });
    const publicId = toPublicAutomationMonitorId(monitor.id);
    let listCalls = 0;
    let latestFinishedCalls = 0;
    const originalList = context.automations.list.bind(context.automations);
    (context.automations as unknown as { list: (...args: unknown[]) => unknown }).list = (...args: unknown[]) => {
      listCalls += 1;
      return originalList(...(args as Parameters<typeof originalList>));
    };
    const originalLatestFinished = context.automations.getLatestFinishedEvaluation.bind(context.automations);
    (context.automations as unknown as { getLatestFinishedEvaluation: (...args: unknown[]) => unknown }).getLatestFinishedEvaluation = (...args: unknown[]) => {
      latestFinishedCalls += 1;
      return originalLatestFinished(...(args as Parameters<typeof originalLatestFinished>));
    };

    await context.monitors.updateMonitor(publicId, { title: 'Renamed Probe Hook' });
    assert.equal(listCalls, 1, 'updateMonitor must resolve the monitor automation exactly once');
    // Exactly one getLatestFinishedEvaluation is allowed: AutomationEventProjector
    // .emitDefinition inside updateFromLegacy. The monitor resolution itself must
    // stay lean, and the projector must not hydrate the full evaluation list.
    assert.equal(latestFinishedCalls, 1, 'updateMonitor may only read evaluations via the update event projector');
    assert.equal((await context.monitors.getMonitor(publicId))?.title, 'Renamed Probe Hook');

    listCalls = 0;
    const deleted = await context.monitors.deleteMonitor(publicId);
    assert.equal(listCalls, 1, 'deleteMonitor must resolve the monitor automation exactly once');
    assert.equal(deleted.deleted, true);
  } finally {
    await context.monitors.stop();
    context.close();
  }
});

test('updateMonitor plain path preserves lastState for subscription restarts', async () => {
  const context = fixture();
  try {
    const monitor = await context.monitors.createMonitor({
      workspaceId: 'workspace-a',
      title: 'State Continuity Hook',
      sourceType: 'webhook',
      sourceConfig: { hookId: 'state-hook', token: 'sec-state' },
      condition: { metric: 'always', operator: '==', value: true },
      promptTemplate: 'Analyze the webhook event.',
      enabled: true,
    });

    // The webhook provider has no startMonitor, so installs after createMonitor
    // miss the create-time (no-op) path and capture only the update-time restart.
    const captured: Array<{ lastState?: string } | undefined> = [];
    (context.webhookProvider as unknown as Record<string, unknown>).startMonitor = async (input: unknown) => {
      captured.push(input as { lastState?: string });
      return { stop: async () => {} };
    };

    const automations = context.automations as unknown as Record<string, unknown>;
    automations.getLatestEvaluationWithState = () => ({ id: 'eval-state-stub', status: 'finished', nextState: { lastEventId: 'evt-42' } });

    const publicId = toPublicAutomationMonitorId(monitor.id);
    await context.monitors.updateMonitor(publicId, { title: 'State Continuity Hook v2' });

    assert.equal((await context.monitors.getMonitor(publicId))?.title, 'State Continuity Hook v2');
    assert.equal(captured.length, 1, 'plain-path update must start exactly one fresh handle when none exists');
    assert.deepEqual(captured[0]?.lastState, { lastEventId: 'evt-42' }, 'restarted subscription must receive the persisted lastState');
  } finally {
    await context.monitors.stop();
    context.close();
  }
});
