import type { ApprovalRequestCreateInput } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { PermissionApprovalInput } from './local-core-acp-permission-lifecycle.js';
import { classifyCommandRisk } from '../security/command-risk.js';

export function createAcpApprovalRequest(
  store: LocalCoreAcpStore,
  input: PermissionApprovalInput,
): string | undefined {
  const row = store.getThreadRow(input.threadId);
  if (!row) return undefined;
  const task = store.getAgentTaskByRunId(input.runId);
  const classification = classifyCommandRisk(input.command || input.description || input.title);
  const approval: ApprovalRequestCreateInput = {
    workspaceId: row.workspace_id,
    ...(task?.taskId ? { taskId: task.taskId } : {}),
    threadId: input.threadId,
    runId: input.runId,
    deviceId: 'local',
    kind: classification.scopes.includes('git.modify') ? 'git' : 'command',
    riskLevel: classification.riskLevel,
    title: input.title,
    description: input.description,
    requestedAction: input.command || input.description || input.title,
    ...(input.command ? { command: input.command } : {}),
    scopes: classification.scopes,
    options: input.options.map((option) => ({
      optionId: option.optionId,
      label: option.name || option.optionId,
      action: option.normalizedAction === 'deny' ? 'reject' : 'approve',
    })),
    requestedBy: 'agent',
    metadata: { classification, acpSessionEpoch: store.threadRuntime.epoch },
  };
  return store.createApprovalRequest(approval).approvalId;
}
