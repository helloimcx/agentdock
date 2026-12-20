import type { AutomationActionExecutionResult, AutomationActionExecutor } from './automation-action-executor.js';
import type { AutomationRun, DeliveryReconcileInput } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import { normalizeAutomationError } from './automation-event-utils.js';

export type ActionExecutor = Pick<AutomationActionExecutor, 'execute'> & Partial<Pick<AutomationActionExecutor, 'deliveryService' | 'recoverCompletedExecutions'>>;

function formatDeliveryFailureReason(outcome?: { status: string; error?: string }): string {
  if (!outcome) return 'Channel delivery service unavailable';
  if (outcome.error) return outcome.error;
  if (outcome.status === 'unknown') return 'Channel returned no confirmed platform acknowledgement';
  return `Delivery unconfirmed (status: ${outcome.status})`;
}

export async function safelyCloseResultBridge(
  result?: AutomationActionExecutionResult,
  outcome?: { status: 'succeeded' | 'failed'; error?: string },
): Promise<void> {
  if (!result) return;
  if (outcome && result.settleBridge) {
    const settle = result.settleBridge;
    result.settleBridge = undefined;
    try {
      await settle(outcome);
    } catch {}
  }
  if (result.closeBridge) {
    const close = result.closeBridge;
    result.closeBridge = undefined;
    try {
      await close();
    } catch {}
  }
}

export async function dispatchDeliveryAndSettle(
  deliveryService: ActionExecutor['deliveryService'],
  deliveryId: string,
  result: AutomationActionExecutionResult,
  onFailed: (error?: string) => void,
  log?: (message: string) => void,
): Promise<void> {
  try {
    const outcome = deliveryService ? await deliveryService.deliver(deliveryId) : undefined;
    if (outcome?.status === 'delivered') {
      if (result.settleBridge) await result.settleBridge({ status: 'succeeded' });
      return;
    }
    const errorMsg = formatDeliveryFailureReason(outcome);
    if (result.settleBridge) await result.settleBridge({ status: 'failed', error: errorMsg });
    onFailed(errorMsg);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    if (result.settleBridge) {
      try {
        await result.settleBridge({ status: 'failed', error: errorMsg });
      } catch {}
    }
    try {
      onFailed(errorMsg);
    } catch {}
    log?.(normalizeAutomationError(error, 'Delivery checkpoint failed: '));
  } finally {
    if (result.closeBridge) await result.closeBridge();
  }
}

export async function reconcileAutomationDelivery(
  store: LocalCoreAcpStore,
  deliveryService: ActionExecutor['deliveryService'],
  record: { id: string; ownerRunId: string },
  input: DeliveryReconcileInput,
  emitRun: (run: AutomationRun) => void,
) {
  if (input.action === 'retry' && input.acknowledgeDuplicateRisk !== true) {
    throw new Error('Retry requires acknowledgement that another send may duplicate the report');
  }
  const result = store.deliveries.reconcile(record.id, input.action, 'authenticated-core-admin', input.reason);
  if (input.action === 'retry') await deliveryService?.deliver(record.id);
  const run = store.getAutomationRun(record.ownerRunId);
  if (run) emitRun(run);
  return store.deliveries.get(record.id) || result;
}
