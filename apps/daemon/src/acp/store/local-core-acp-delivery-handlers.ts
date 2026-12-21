import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryRecord } from '@cc/superai-contracts';
import type { LocalAutomationStore } from './automation-store.js';
import type { LocalSchedulerStore } from './scheduler-store.js';

export function handleDeliveryOutboxUpdate(
  db: DatabaseSync,
  automations: LocalAutomationStore,
  scheduler: LocalSchedulerStore,
  record: DeliveryRecord,
): void {
  if (record.ownerKind === 'automation') {
    handleAutomationDeliveryUpdate(db, automations, record);
  } else if (scheduler.getRun(record.ownerRunId)) {
    scheduler.updateRun(record.ownerRunId, {
      deliveryStatus: record.status === 'delivered' ? 'succeeded' : record.status,
      deliveryError: record.error || '',
      platformMessageIds: record.messageIds,
    });
  }
}

function handleAutomationDeliveryUpdate(
  db: DatabaseSync,
  automations: LocalAutomationStore,
  record: DeliveryRecord,
): void {
  const runRow = db.prepare('SELECT id, automation_id FROM automation_runs WHERE id = ?').get(record.ownerRunId) as { id: string; automation_id: string } | undefined;
  if (!runRow) return;

  const isFailed = record.status === 'failed';
  const isDelivered = record.status === 'delivered';
  automations.updateRun(record.ownerRunId, {
    deliveryStatus: record.status === 'sending' ? 'delivering' : record.status,
    ...(record.error ? { deliveryError: record.error } : {}),
    ...(isFailed && record.error ? { error: record.error } : {}),
  });

  if (isFailed && record.error) {
    handleAutomationDeliveryFailure(automations, runRow.automation_id, record.error);
  } else if (isDelivered) {
    handleAutomationDeliverySuccess(automations, runRow.automation_id);
  }
}

function handleAutomationDeliveryFailure(
  automations: LocalAutomationStore,
  automationId: string,
  error: string,
): void {
  const automation = automations.get(automationId);
  if (automation && automation.health !== 'blocked') {
    automations.updateState(automationId, {
      health: 'degraded',
      blockedReason: `Delivery failed: ${error}`,
    });
  }
}

function handleAutomationDeliverySuccess(
  automations: LocalAutomationStore,
  automationId: string,
): void {
  const automation = automations.get(automationId);
  if (automation && automation.health === 'degraded') {
    automations.updateState(automationId, {
      health: 'healthy',
      blockedReason: null,
    });
  }
}
