import { extractChannelInstanceId } from '../channel/shared/channel-keys.js';
import type { ChannelRuntime } from '@cc/plugin-sdk';
import type { DeliveryIntent, DeliveryRecord } from '@cc/superai-contracts';
import type { DeliveryOutboxStore } from '../acp/store/delivery-outbox-store.js';
export type DeliveryRuntime = Pick<ChannelRuntime, 'platform' | 'getStatus' | 'sendOutboundMessage'>;
type OutboxPort = { [K in 'get'|'list'|'claim'|'settle'|'recover']: (...args: Parameters<DeliveryOutboxStore[K]>) => ReturnType<DeliveryOutboxStore[K]> | Promise<ReturnType<DeliveryOutboxStore[K]>> };

export interface DeliveryValidationResult {
  valid: boolean;
  reason?: string;
}

export type DeliveryPreflightCheck = (record: DeliveryRecord) => boolean | DeliveryValidationResult;

/** Receipts are persisted separately from successful Agent execution. */
function normalizePreflightResult(result: boolean | DeliveryValidationResult): { valid: boolean; reason: string } {
  if (typeof result === 'object' && result !== null) {
    return {
      valid: result.valid,
      reason: result.reason || 'Delivery owner or destination was removed.',
    };
  }
  return {
    valid: Boolean(result),
    reason: 'Delivery owner or destination was removed.',
  };
}

async function verifyChannelConnected(
  runtime: DeliveryRuntime,
  workspaceId: string,
  instanceId?: string,
  strictScope = false,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const status = await runtime.getStatus(workspaceId, instanceId);
    if (strictScope && (status.workspaceId !== workspaceId || status.instanceId !== instanceId || status.platform !== runtime.platform)) return {ok:false,reason:'Channel runtime scope mismatch.'};
    if (!status.connected) {
      return { ok: false, reason: 'Channel destination is disconnected.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'Channel destination is unavailable.' };
  }
}

function matchesChannelReceipt(record: DeliveryRecord, result: Awaited<ReturnType<NonNullable<DeliveryRuntime['sendOutboundMessage']>>>) {
  return result.platform === record.platform && result.workspaceId === record.workspaceId &&
    result.channelId === record.route.channelId && result.participantId === record.route.participantId &&
    Array.isArray(result.messageIds) && result.messageIds.length>0 &&
    result.messageIds.every(id=>typeof id==='string'&&id.trim().length>0);
}
export class DeliveryOutboxService {
  private readonly active = new Map<string, Promise<DeliveryRecord | undefined>>();
  constructor(private readonly store: OutboxPort,
    private readonly getChannelRuntime: (platform: string) => DeliveryRuntime | undefined,
    private readonly destinationExists: DeliveryPreflightCheck = () => true) {}

  async recover(): Promise<void> {
    await this.store.recover();
    for (const record of (await this.store.list()).filter((row) => row.status === 'pending')) await this.deliver(record.id);
  }

  deliver(id: string): Promise<DeliveryRecord | undefined> {
    const active = this.active.get(id);
    if (active) return active;
    const promise = this.send(id).finally(() => this.active.delete(id));
    this.active.set(id, promise);
    return promise;
  }

  private async send(id: string): Promise<DeliveryRecord | undefined> {
    const pending = await this.store.get(id);
    if (!pending || pending.status !== 'pending') return pending;
    const runtime = this.getChannelRuntime(pending.platform);
    // These checks precede claim/send; they cannot represent an uncertain remote effect.
    const record = await this.store.claim(id);
    if (!record) return this.store.get(id);

    const preflight = normalizePreflightResult(this.destinationExists(record));
    if (!preflight.valid) return this.store.settle(id, record.attempt, 'failed', [], preflight.reason);
    if (record.platform === 'local') return this.store.settle(id, record.attempt, 'delivered');
    if (!runtime?.sendOutboundMessage) return this.store.settle(id, record.attempt, 'failed', [], 'Channel delivery is unavailable.');

    const route = { ...record.route, instanceId: record.route.instanceId || extractChannelInstanceId(record.platform, runtime.platform) || undefined };
    const connection = await verifyChannelConnected(runtime, record.workspaceId, route.instanceId, record.ownerKind === 'channel');
    if (!connection.ok) return this.store.settle(id, record.attempt, 'failed', [], connection.reason);

    return this.dispatchOutboundMessage(record, runtime, route);
  }

  private async dispatchOutboundMessage(
    record: DeliveryRecord,
    runtime: DeliveryRuntime,
    route: DeliveryIntent['route'],
  ): Promise<DeliveryRecord | undefined> {
    let result: Awaited<ReturnType<NonNullable<ChannelRuntime['sendOutboundMessage']>>>;
    try {
      result = await runtime.sendOutboundMessage!(record.workspaceId, {
        route, parts: [{ type: 'text', text: record.content }],
        metadata: { deliveryId: record.id, sourceRunId: record.acpRunId },
      });
    } catch (error) {
      return this.store.settle(record.id, record.attempt, 'unknown', [], record.ownerKind === 'channel' ? 'Channel effect outcome uncertain.' : error instanceof Error ? error.message : String(error));
    }
    // Persistence failures propagate. The durable sending record will become unknown on restart.
    if (record.ownerKind === 'channel' && !matchesChannelReceipt(record, result))
      return this.store.settle(record.id, record.attempt, 'unknown', [], 'Channel receipt scope or identity mismatch.');
    if (result.deliveryAcknowledgement !== 'confirmed') {
      return this.store.settle(record.id, record.attempt, 'unknown', [], 'Channel returned no confirmed platform acknowledgement.');
    }
    return this.store.settle(record.id, record.attempt, 'delivered', result.messageIds);
  }
}
