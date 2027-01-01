import test from 'node:test';
import assert from 'node:assert/strict';
import type { DesktopBridgeEvent, DesktopConnectConfig } from '@cc/superai-contracts';
import { normalizePlatformDraft } from '../../apps/web/src/pages/Desktop/workspace-model.js';
import { collectLarkWorkspaceBindings } from '../../apps/daemon/src/channel/lark/config.js';
import { LocalCoreLarkGateway } from '../../apps/daemon/src/channel/lark/local-core-lark-gateway.js';

function platformConfig(options: Record<string, unknown> = {}, secondary?: Record<string, unknown>): DesktopConnectConfig {
  return {
    projects: [{
      name: 'workspace',
      agent: { type: 'pi' },
      platforms: [{
        type: 'lark',
        options: { instance_id: 'default', app_id: 'test-app', app_secret: 'test-secret', ...options },
      }, ...(secondary ? [{ type: 'lark', options: { instance_id: 'secondary',
        app_id: 'test-app-2', app_secret: 'test-secret-2', ...secondary } }] : [])],
    }],
  } as DesktopConnectConfig;
}

function gatewayFixture(initialOptions: Record<string, unknown> = {}, secondary?: Record<string, unknown>) {
  let config = platformConfig(initialOptions, secondary);
  const sent: string[] = [];
  const stored: string[] = [];
  const patched: string[] = [];
  const client = {
    im: { message: {
      create: async (request: any) => {
        const content = JSON.parse(request.data.content);
        sent.push(request.data.msg_type === 'post'
          ? content.zh_cn.content.flat().map((item: any) => item.text).join('')
          : JSON.stringify(content));
        return { data: { message_id: `msg-${sent.length}` } };
      },
      patch: async (request: any) => { patched.push(request.data.content); },
    } },
  };
  const gateway = new LocalCoreLarkGateway({
    store: {
      getPlatformThreadBinding: () => ({ workspace_id: 'workspace', platform: 'lark', chat_id: 'chat',
        platform_user_id: 'user', thread_id: 'thread', last_platform_message_id: null }),
      updatePlatformThreadMessageId: (_w: string, _c: string, _u: string, id: string) => stored.push(id),
      clearPlatformThreadMessageId: () => {},
    } as any,
    readConfig: async () => config,
    getWorkspaceRouter: () => ({} as any),
    eventBus: { emit: () => {}, on: () => () => {} } as any,
  });
  const internals = gateway as any;
  const state = { workspaceId: 'workspace', instanceId: 'default', enabled: true, status: 'running',
    connected: true, appId: 'test-app', cardActionsEnabled: true, client };
  internals.runtime.set('workspace::default', state);
  internals.threadRouting.set('session:thread', {
    workspaceId: 'workspace', instanceId: 'default', platformUserId: 'user', chatId: 'chat', threadId: 'thread',
  });
  const secondaryState = { ...state, instanceId: 'secondary', appId: 'test-app-2' };
  if (secondary) {
    internals.runtime.set('workspace::secondary', secondaryState);
    internals.threadRouting.set('session:secondary', {
      workspaceId: 'workspace', instanceId: 'secondary', platformUserId: 'user-2', chatId: 'chat-2', threadId: 'thread-2',
    });
  }
  async function event(input: Omit<DesktopBridgeEvent, 'sessionKey'>, sessionKey = 'session:thread') {
    await gateway.onBridgeEvent({ sessionKey, ...input });
  }
  async function refresh(options?: Record<string, unknown>) {
    if (options) config = platformConfig(options, secondary);
    await gateway.refreshBindings();
    assert.equal(internals.runtime.get('workspace::default'), state, 'display preferences must not restart the connection');
    if (secondary) assert.equal(internals.runtime.get('workspace::secondary'), secondaryState);
  }
  return { event, refresh, sent, stored, patched };
}

test('Lark visibility options keep existing defaults and persist boolean/string false', () => {
  const get = (options?: Record<string, unknown>) =>
    collectLarkWorkspaceBindings(platformConfig(options), { defaultCardActionsEnabled: false })[0];
  assert.deepEqual(get().responseVisibility, { showThinking: true, showToolCalls: true });
  assert.deepEqual(get({ show_thinking: ' FALSE ', show_tool_calls: false }).responseVisibility,
    { showThinking: false, showToolCalls: false });
  const normalized = normalizePlatformDraft({ type: 'feishu', options: { show_thinking: 'false', show_tool_calls: false } });
  assert.equal(normalized.options?.show_thinking, false);
  assert.equal(normalized.options?.show_tool_calls, false);
  assert.deepEqual(get(normalized.options).responseVisibility, { showThinking: false, showToolCalls: false });
});

for (const showThinking of [true, false]) {
  for (const showToolCalls of [true, false]) {
    test(`Lark gateway sends only enabled progress: thinking=${showThinking}, tools=${showToolCalls}`, async () => {
      const f = gatewayFixture({ show_thinking: showThinking, show_tool_calls: showToolCalls });
      await f.refresh();
      await f.event({ type: 'typing_start' });
      await f.event({ type: 'preview_start', bridgeKind: 'thought', previewHandle: 'thought', content: 'THOUGHT-OLD' });
      await f.event({ type: 'update_message', bridgeKind: 'thought', previewHandle: 'thought', content: 'THOUGHT-LATEST' });
      await f.event({ type: 'update_message', bridgeKind: 'tool', messageId: 'pending-tool', content: 'TOOL-PENDING',
        toolCall: { id: 'pending-tool', name: 'TOOL-PENDING', status: 'pending', output: '' } });
      await f.event({ type: 'reply', bridgeKind: 'tool', messageId: 'tool', content: 'TOOL-RESULT',
        toolCall: { id: 'tool', name: 'TOOL-NAME', status: 'completed', input: { command: 'TOOL-INPUT' }, output: 'TOOL-RESULT' } });
      await f.event({ type: 'reply', bridgeKind: 'plan', messageId: 'plan', content: 'PLAN-VISIBLE' });
      await f.event({ type: 'reply', bridgeKind: 'assistant', messageId: 'body', content: 'BODY-VISIBLE' });
      await f.event({ type: 'status', content: 'ERROR-STATUS' });
      await f.event({ type: 'reply', bridgeKind: 'assistant', content: 'FINAL-VISIBLE' });
      const all = f.sent.join('\n');
      assert.equal(all.includes('THOUGHT-LATEST'), showThinking);
      assert.equal(all.includes('PLAN-VISIBLE'), showThinking);
      assert.equal(all.includes('TOOL-NAME'), showToolCalls);
      assert.equal(all.includes('TOOL-INPUT'), showToolCalls);
      assert.doesNotMatch(all, /THOUGHT-OLD|TOOL-RESULT|TOOL-PENDING/);
      assert.match(all, /BODY-VISIBLE/);
      assert.match(all, /ERROR-STATUS/);
      assert.equal(f.sent.at(-1), 'FINAL-VISIBLE');
      assert.equal(f.stored.length, 1);
    });
  }
}

test('Lark hidden progress does not leak after re-enabling; permission card still arrives', async () => {
  const f = gatewayFixture({ show_thinking: true, show_tool_calls: true });
  await f.refresh();
  await f.event({ type: 'typing_start' });
  await f.event({ type: 'preview_start', bridgeKind: 'thought', previewHandle: 'pending', content: 'PENDING-THOUGHT' });
  await f.refresh({ show_thinking: false, show_tool_calls: false });
  await f.event({ type: 'update_message', bridgeKind: 'thought', previewHandle: 'pending', content: 'HIDDEN-THOUGHT' });
  await f.event({ type: 'reply', bridgeKind: 'tool', messageId: 'tool', content: '🔧 approval-needed',
    toolCall: { id: 'tool', name: 'HIDDEN-TOOL', status: 'completed', input: { command: 'hidden' }, output: '' } });
  await f.event({ type: 'buttons', content: '等待工具确认: allow or deny',
    buttonRows: [[{ text: '允许', data: 'allow' }, { text: '拒绝', data: 'deny' }]] });
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /allow/);
  await f.refresh({ show_thinking: true, show_tool_calls: true });
  await f.event({ type: 'typing_start' });
  await f.event({ type: 'reply', content: 'FINAL-VISIBLE' });
  assert.doesNotMatch(f.sent.join('\n'), /PENDING-THOUGHT|HIDDEN-THOUGHT|HIDDEN-TOOL/);
  assert.equal(f.sent.at(-1), 'FINAL-VISIBLE');
  assert.match(f.patched.join('\n'), /工具确认已处理/);
});

for (const permissionDuringHidden of [false, true]) {
  test(`Lark drops buffered thought across off/on without render event, permission=${permissionDuringHidden}`, async () => {
    const f = gatewayFixture();
    await f.refresh();
    await f.event({ type: 'preview_start', bridgeKind: 'thought', content: 'STALE-BUFFERED-THOUGHT' });
    await f.refresh({ show_thinking: false });
    if (permissionDuringHidden) {
      await f.event({ type: 'buttons', bridgeKind: 'permission', content: '等待确认',
        buttonRows: [[{ text: '允许', data: 'allow' }]] });
      assert.equal(f.sent.length, 1);
    }
    await f.refresh({ show_thinking: true });
    await f.event({ type: 'reply', content: 'FINAL-VISIBLE' });
    assert.doesNotMatch(f.sent.join('\n'), /STALE-BUFFERED-THOUGHT/);
    assert.equal(f.sent.at(-1), 'FINAL-VISIBLE');
  });
}

test('Lark refreshing one bot preserves other bot progress and buffered thought in the same workspace', async () => {
  const f = gatewayFixture({}, { show_thinking: true, show_tool_calls: true });
  await f.refresh();
  await f.event({ type: 'preview_start', bridgeKind: 'thought', content: 'FIRST-BUFFER' });
  await f.event({ type: 'preview_start', bridgeKind: 'thought', content: 'SECOND-BUFFER' }, 'session:secondary');
  await f.refresh({ show_thinking: false, show_tool_calls: false });
  await f.event({ type: 'reply', bridgeKind: 'tool', content: 'FIRST-TOOL',
    toolCall: { name: 'FIRST-TOOL', status: 'completed', output: '' } });
  await f.event({ type: 'reply', bridgeKind: 'tool', content: 'SECOND-TOOL',
    toolCall: { name: 'SECOND-TOOL', status: 'completed', output: '' } }, 'session:secondary');
  await f.event({ type: 'reply', content: 'FIRST-FINAL' });
  await f.event({ type: 'reply', content: 'SECOND-FINAL' }, 'session:secondary');
  assert.deepEqual(f.sent.length, 4);
  assert.doesNotMatch(f.sent.join('\n'), /FIRST-BUFFER|FIRST-TOOL/);
  assert.match(f.sent.join('\n'), /SECOND-BUFFER/);
  assert.match(f.sent.join('\n'), /SECOND-TOOL/);
  assert.equal(f.sent.at(-2), 'FIRST-FINAL');
  assert.equal(f.sent.at(-1), 'SECOND-FINAL');
});
