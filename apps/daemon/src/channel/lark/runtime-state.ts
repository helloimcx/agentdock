import type { DesktopBridgeEvent, LarkResponseVisibility } from '@cc/superai-contracts';
import type { LarkOutboundRender, LarkRuntimeState, LarkThreadRoute, LarkTurnState } from './types.js';
import { pushUniqueLine, resolveBridgeEventKind } from '../shared/bridge-event-helpers.js';

export function createLarkTurnState(sessionKey: string, sourceMessageId?: string) {
  const turn: LarkTurnState = {
    sessionKey,
    sourceMessageId,
    awaitingPermission: false,
    processing: false,
    previewText: '',
    finalText: '',
    progressMessageIds: {},
    thinkingSteps: [],
    pendingThoughtKey: undefined,
    pendingThoughtText: undefined,
    thoughtSegmentSequence: 0,
    toolCalls: [],
    statusLines: [],
    buttonRows: [],
    lastPatchedAt: 0,
    lastPatchedAtByMessageId: {},
  };
  return turn;
}

export function foldToolResultForLark(content: string): string {
  return String(content || '').trim();
}

export function summarizeToolCallForLark(event: DesktopBridgeEvent, content: string): string {
  const toolCall = event.toolCall;
  if (toolCall) {
    const name = String(toolCall.name || '').trim() || summarizeToolContentForLark(content);
    const input = formatToolInputForLark(toolCall.input);
    return [`🔧 ${name}`, input]
      .filter(Boolean)
      .join('\n\n');
  }
  return summarizeToolContentForLark(content);
}

function preserveScheduledProgressMessageIds(messageIds?: Record<string, string>): Record<string, string> {
  const preserved: Record<string, string> = {};
  for (const [key, msgId] of Object.entries(messageIds || {})) {
    if (key.includes('scheduled-status:')) {
      preserved[key] = msgId;
    }
  }
  return preserved;
}

export function isPendingToolProgressForLark(event: DesktopBridgeEvent) {
  return event.toolCall?.status.trim().toLowerCase() === 'pending';
}

export function consumeLarkBridgeEvent(turn: LarkTurnState, event: DesktopBridgeEvent, options: { mirrorPermissionStateInMainCard: boolean }) {
  const content = foldToolResultForLark(String(event.content || '').trim());
  const bridgeKind = resolveBridgeEventKind(event);
  if (event.type === 'typing_start') {
    turn.messageId = undefined;
    turn.finalMessageId = undefined;
    turn.replyMessageId = undefined;
    turn.progressMessageIds = preserveScheduledProgressMessageIds(turn.progressMessageIds);
    turn.processing = true;
    turn.permissionMessageId = undefined;
    turn.previewText = '';
    turn.finalText = '';
    turn.thinkingSteps = [];
    turn.pendingThoughtKey = undefined;
    turn.pendingThoughtText = undefined;
    turn.thoughtSegmentSequence = 0;
    turn.toolCalls = [];
    turn.buttonRows = [];
    turn.statusLines = [];
    turn.lastPatchedAtByMessageId = {};
    return;
  }
  if (event.type === 'typing_stop') {
    turn.processing = false;
    return;
  }
  if (event.type === 'preview_start' || event.type === 'update_message') {
    if (bridgeKind === 'thought') {
      turn.pendingThoughtKey = event.previewHandle || 'thinking-preview';
      turn.pendingThoughtText = content;
      pushUniqueLarkTurnLine(turn.thinkingSteps, content);
      return;
    }
    turn.previewText = content;
    return;
  }
  if (event.type === 'status') {
    if (content) {
      pushUniqueLarkTurnLine(turn.statusLines, content);
    }
    return;
  }
  if (event.type === 'buttons') {
    turn.awaitingPermission = true;
    turn.buttonRows = [];
    if (options.mirrorPermissionStateInMainCard && content) {
      pushUniqueLarkTurnLine(turn.statusLines, `等待确认: ${content}`);
    }
    return;
  }
  if (!content) {
    return;
  }
  if (bridgeKind === 'thought' || bridgeKind === 'plan') {
    turn.pendingThoughtKey = progressKey('thinking', event);
    turn.pendingThoughtText = content;
    pushUniqueLarkTurnLine(turn.thinkingSteps, content);
    return;
  }
  if (bridgeKind === 'tool') {
    pushUniqueLarkTurnLine(turn.toolCalls, content.slice(3).trim());
    return;
  }
  if (bridgeKind === 'status') {
    pushUniqueLarkTurnLine(turn.statusLines, content.slice(3).trim());
    return;
  }
  if (bridgeKind === 'assistant' && event.messageId) {
    turn.previewText = content;
    return;
  }
  turn.finalText = content;
  turn.previewText = content;
}

export function renderLarkBridgeEventMessage(turn: LarkTurnState, event: DesktopBridgeEvent): LarkOutboundRender {
  const content = foldToolResultForLark(String(event.content || '').trim());
  const bridgeKind = resolveBridgeEventKind(event);
  if (event.type === 'preview_start' || event.type === 'update_message') {
    if (bridgeKind === 'thought') {
      return { key: 'noop', text: '', buttonRows: [], isFinal: false };
    }
    if (bridgeKind === 'tool') {
      if (isPendingToolProgressForLark(event)) {
        return { key: 'noop', text: '', buttonRows: [], isFinal: false };
      }
      return renderToolMessage(progressKey('tool', event), summarizeToolCallForLark(event, content));
    }
    return { key: 'noop', text: '', buttonRows: [], isFinal: false };
  }
  if (event.type === 'status') {
    const text = /^[\u2705\u274c\u26a0\u23f3\u2714\u2716]/.test(content) ? content : `⏳ ${content}`;
    return renderProgressMessage(progressKey('status', event), text);
  }
  if (event.type === 'reply') {
    if (bridgeKind === 'thought' || bridgeKind === 'plan') {
      return renderProgressMessage(progressKey(bridgeKind, event), renderProcessText(bridgeKind, content));
    }
    if (bridgeKind === 'tool') {
      if (isPendingToolProgressForLark(event)) {
        return { key: 'noop', text: '', buttonRows: [], isFinal: false };
      }
      return renderToolMessage(progressKey('tool', event), summarizeToolCallForLark(event, content));
    }
    if (bridgeKind === 'status') {
      return renderProgressMessage(progressKey('status', event), content);
    }
    if (bridgeKind === 'assistant' && event.messageId) {
      return renderAssistantSegmentMessage(progressKey('assistant', event), content);
    }
    return {
      key: 'final',
      text: content,
      buttonRows: turn.buttonRows,
      isFinal: true,
      delivery: 'message',
      finalSource: 'reply',
    };
  }
  if (event.type === 'typing_start' || event.type === 'typing_stop') {
    return { key: 'noop', text: '', buttonRows: [], isFinal: false };
  }
  return {
    key: 'noop',
    text: '',
    buttonRows: [],
    isFinal: false,
  };
}

export function renderLarkBridgeEventMessages(
  turn: LarkTurnState,
  event: DesktopBridgeEvent,
  visibility?: LarkResponseVisibility,
): LarkOutboundRender[] {
  const isThought = isThoughtBridgeEvent(event);
  const isTool = resolveBridgeEventKind(event) === 'tool';
  const isProgressEvent = event.type === 'reply' || event.type === 'preview_start' || event.type === 'update_message';
  // A buffered thought must not escape via a later assistant/tool/status event.
  if (visibility?.showThinking === false) {
    clearPendingLarkThought(turn);
  }
  const hidden = isProgressEvent && (
    (isThought && visibility?.showThinking === false) || (isTool && visibility?.showToolCalls === false)
  );
  const rendered = hidden ? [] : [renderLarkBridgeEventMessage(turn, event)];
  const pendingThought = isThought ? null : takePendingLarkThoughtRender(turn);
  return pendingThought ? [pendingThought, ...rendered] : rendered;
}

/** Apply changes to one running instance and discard its unrendered thoughts immediately. */
export function refreshLarkResponseVisibility(
  state: LarkRuntimeState,
  visibility: LarkResponseVisibility,
  routes: ReadonlyMap<string, LarkThreadRoute>,
  turns: ReadonlyMap<string, LarkTurnState>,
): void {
  state.responseVisibility = visibility;
  if (visibility.showThinking) return;
  for (const [sessionKey, route] of routes) {
    if (route.workspaceId !== state.workspaceId || (route.instanceId || 'default') !== (state.instanceId || 'default')) continue;
    const turn = turns.get(sessionKey);
    if (turn) clearPendingLarkThought(turn);
  }
}

function clearPendingLarkThought(turn: LarkTurnState): void {
  turn.pendingThoughtKey = undefined;
  turn.pendingThoughtText = undefined;
}

function takePendingLarkThoughtRender(turn: LarkTurnState): LarkOutboundRender | null {
  const text = String(turn.pendingThoughtText || '').trim();
  if (!text) {
    return null;
  }
  turn.thoughtSegmentSequence += 1;
  const baseKey = turn.pendingThoughtKey || 'thinking-preview';
  const rendered = renderProgressMessage(`thinking:${baseKey}:${turn.thoughtSegmentSequence}`, renderProcessText('thought', text));
  clearPendingLarkThought(turn);
  return rendered;
}

export function getLarkRenderedMessageId(turn: LarkTurnState, rendered: LarkOutboundRender) {
  if (rendered.isFinal) {
    return undefined;
  }
  return turn.progressMessageIds[rendered.key];
}

export function setLarkRenderedMessageId(turn: LarkTurnState, rendered: LarkOutboundRender, messageId: string) {
  if (rendered.isFinal) {
    turn.finalMessageId = messageId;
    turn.messageId = messageId;
    turn.replyMessageId = messageId;
    return;
  }
  turn.progressMessageIds[rendered.key] = messageId;
}

function renderProgressMessage(key: string, text: string): LarkOutboundRender {
  return {
    key,
    text,
    buttonRows: [],
    isFinal: false,
  };
}

function renderToolMessage(key: string, text: string): LarkOutboundRender {
  return {
    ...renderProgressMessage(key, text),
    delivery: 'message',
    updatePolicy: 'create-only',
  };
}

function renderAssistantSegmentMessage(key: string, text: string): LarkOutboundRender {
  return {
    ...renderProgressMessage(key, text),
    delivery: 'message',
    updatePolicy: 'create-only',
  };
}

function progressKey(prefix: string, event: DesktopBridgeEvent) {
  const stableId = String(event.messageId || event.previewHandle || '').trim();
  if (stableId) {
    return `${prefix}:${stableId}`;
  }
  const content = String(event.content || '').trim().replace(/\s+/g, ' ');
  return `${prefix}:${content.slice(0, 120)}`;
}

function isThoughtBridgeEvent(event: DesktopBridgeEvent) {
  const kind = resolveBridgeEventKind(event);
  return kind === 'thought' || kind === 'plan';
}

function renderProcessText(kind: 'thought' | 'plan', content: string) {
  const text = content.trim();
  return kind === 'plan' ? `计划\n${text}` : text;
}

function summarizeToolContentForLark(content: string) {
  return String(content || '').trim();
}

function formatToolInputForLark(input: unknown) {
  if (input == null) {
    return '';
  }
  if (typeof input === 'string') {
    return fencedCode(input);
  }
  try {
    return fencedCode(JSON.stringify(input, null, 2), 'json');
  } catch {
    return fencedCode(String(input));
  }
}

function fencedCode(value: string, language = '') {
  const normalized = value.trim();
  if (!normalized) {
    return '';
  }
  const fence = normalized.includes('```') ? '````' : '```';
  return `${fence}${language}\n${normalized}\n${fence}`;
}

function pushUniqueLarkTurnLine(target: string[], value: string) {
  pushUniqueLine(target, value, 6);
}
