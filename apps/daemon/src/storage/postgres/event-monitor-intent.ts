import type { PoolClient } from 'pg';
import type { DeliveryIntent } from '@cc/superai-contracts';
export function monitorDestination(workspaceId: string, threadId: string) {
  return { workspaceId, threadId, platform: 'local', route: { type: 'local', channelId: threadId } };
}
export async function monitorDeliveryForRun(
  c: PoolClient,
  runId: string,
  content: string,
  sourceMessageId: string,
): Promise<DeliveryIntent | undefined> {
  const row = (
    await c.query(
      `SELECT m.workspace_id,m.thread_id,e.owner_run_id FROM automation_monitor_runs e JOIN automation_monitors m ON m.id=e.monitor_id WHERE e.acp_run_id=$1 AND e.decision='triggered'`,
      [runId],
    )
  ).rows[0];
  if (!row) return undefined;
  return {
    ...monitorDestination(row.workspace_id, row.thread_id),
    ownerKind: 'automation',
    ownerRunId: row.owner_run_id,
    acpRunId: runId,
    sourceMessageId,
    content,
  };
}
