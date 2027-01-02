import { normalizeLarkInboundMessageEvent } from '../channel/lark/inbound.js';
import type { PgChannelStore } from '../storage/postgres/channel-store.js';

/** Only trusted local transport code may call this; this is NOT a webhook verifier. */
export function admitTrustedLarkText(
  store: PgChannelStore,
  instanceId: string,
  data: Record<string, unknown>,
) {
  const normalized = normalizeLarkInboundMessageEvent(data);
  if (!normalized.ok) throw Error('Unsupported Lark event.');
  const m = normalized.message;
  // Existing normalizer can synthesize IDs/fallback chats; never accept them as durable identity.
  if (m.messageType !== 'text' || m.chatType !== 'p2p' || m.senderType !== 'user')
    throw Error('Only private user text is supported.');
  if (
    typeof m.message.message_id !== 'string' ||
    typeof m.message.chat_id !== 'string' ||
    !m.message.message_id.trim() ||
    !m.message.chat_id.trim()
  )
    throw Error('Stable message and chat IDs required.');
  if (typeof m.parsedContent.text !== 'string') throw Error('Text required.');
  return store.admit({
    instanceId,
    chatId: m.chatId,
    userId: m.platformUserId,
    messageId: m.messageId,
    text: m.text,
  });
}
