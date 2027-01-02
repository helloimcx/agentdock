import type { PoolClient } from 'pg';
import type { DeliveryIntent } from '@cc/superai-contracts';

interface ChannelDestination {
  workspaceId: string;
  threadId: string;
  platform: 'lark';
  route: DeliveryIntent['route'];
}
export function channelDestination(
  workspaceId: string,
  threadId: string,
  instanceId: string,
  chatId: string,
  userId: string,
): ChannelDestination {
  return {
    workspaceId,
    threadId,
    platform: 'lark',
    route: { type: 'chat', channelId: chatId, instanceId, participantId: userId },
  };
}
/** Only new explicitly marked ingress is eligible; never turn legacy history into a new effect. */
export async function channelDeliveryForRun(
  c: PoolClient,
  runId: string,
  content: string,
  sourceMessageId: string,
): Promise<DeliveryIntent | undefined> {
  const r = await c.query(
    `SELECT m.request_key,m.workspace_id,m.instance_id,m.chat_id,m.platform_user_id,s.thread_id
    FROM channel_message_admissions m JOIN thread_submissions s ON s.id=m.submission_id
    WHERE s.run_id=$1 AND m.deliver_final`,
    [runId],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  return {
    ...channelDestination(
      row.workspace_id,
      row.thread_id,
      row.instance_id,
      row.chat_id,
      row.platform_user_id,
    ),
    ownerKind: 'channel',
    ownerRunId: row.request_key,
    acpRunId: runId,
    sourceMessageId,
    content,
  };
}
