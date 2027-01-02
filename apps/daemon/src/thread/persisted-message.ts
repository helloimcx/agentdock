import type { DesktopBridgeEvent, DesktopBridgeEventKind, DesktopBridgeToolCall, ThreadMessage } from '@cc/superai-contracts';
import { parseJsonSafe } from '../kernel/parse-json-safe.js';

// Preserve the historical SQLite projection for both backends. The underlying record is unchanged.
const THREAD_TOOL_OUTPUT_MAX_CHARS = 65536;
export const TRUNCATION_MARKER = '\n... [output truncated for performance]';
export function capToolCallOutput(toolCall: DesktopBridgeToolCall, maxChars: number): DesktopBridgeToolCall {
  if (toolCall.output === undefined || toolCall.output.length <= maxChars) return toolCall;
  return { ...toolCall, output: `${toolCall.output.slice(0, maxChars)}${TRUNCATION_MARKER}` };
}
export function parseToolCallColumn(toolCallJson: string | null | undefined): DesktopBridgeToolCall | undefined {
  const toolCall = parseJsonSafe<DesktopBridgeToolCall | null>(toolCallJson || 'null', null) || undefined;
  if (!toolCall) return undefined;
  return capToolCallOutput(toolCall, THREAD_TOOL_OUTPUT_MAX_CHARS);
}
export function normalizeBridgeKind(value: string | null | undefined): DesktopBridgeEventKind | undefined {
  switch (value) {
    case 'assistant': case 'thought': case 'plan': case 'tool': case 'status': case 'permission': return value;
    default: return undefined;
  }
}
export function normalizeBridgeStatus(value: string | null | undefined): DesktopBridgeEvent['bridgeStatus'] | undefined {
  return value === 'awaiting_input' ? value : undefined;
}
interface PersistedMessage {
  id: string;
  role: ThreadMessage['role'];
  content: string;
  tool_call_json: string | null;
  bridge_kind: string | null;
  bridge_status: string | null;
  timestamp: string;
  kind: ThreadMessage['kind'];
  seq: number | string;
}
export function projectPersistedMessage(message: PersistedMessage): ThreadMessage {
  const seq = Number(message.seq);
  if (!Number.isSafeInteger(seq)) throw Error('Message sequence exceeds the safe integer range.');
  return {
    id: message.id, role: message.role, content: message.content,
    toolCall: parseToolCallColumn(message.tool_call_json),
    bridgeKind: normalizeBridgeKind(message.bridge_kind), bridgeStatus: normalizeBridgeStatus(message.bridge_status),
    timestamp: message.timestamp, kind: message.kind, seq,
  };
}
