import type { LarkRuntimeState, LarkTurnState } from './types.js';

export async function addLarkAcknowledgementReaction(input: {
  state: LarkRuntimeState | undefined;
  messageId: string;
  turn: LarkTurnState;
  log?: (message: string) => void;
}): Promise<void> {
  const { state, messageId, turn, log } = input;
  if (!state?.client || !state.connected || !messageId) {
    return;
  }
  try {
    const response = await state.client.im.messageReaction.create({
      path: {
        message_id: messageId,
      },
      data: {
        reaction_type: {
          emoji_type: 'DONE',
        },
      },
    });
    turn.acknowledgementReactionId = String(response?.data?.reaction_id || '').trim() || undefined;
    log?.(`localcore-lark acknowledgement reaction added for message=${messageId}`);
  } catch (error) {
    log?.(`localcore-lark acknowledgement reaction failed for message=${messageId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function larkAcknowledgement(messageIds: string[]): 'confirmed' | 'unknown' {
  return messageIds.length > 0 && messageIds.every(Boolean) ? 'confirmed' : 'unknown';
}
