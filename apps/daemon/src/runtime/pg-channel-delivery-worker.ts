import type { DeliveryReconcileInput } from '@cc/superai-contracts';
import type { PgExecutionStore } from '../storage/postgres/execution-store.js';
import { PgDeliveryOutboxStore } from '../storage/postgres/delivery-store.js';
import { DeliveryOutboxService, type DeliveryRuntime } from '../automation/delivery-outbox-service.js';

/** Only an explicitly injected, trusted runtime may perform effects. No implicit live gateway lookup. */
export interface PgChannelDeliveryOptions {
  instanceId: string;
  runtime: DeliveryRuntime;
  /** Bound trusted transport I/O below the 30s attempt lease. A timed-out send is uncertain. */
  effectTimeoutMs?: number;
}
async function deadline<T>(operation: () => T | Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Channel transport deadline exceeded.')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function boundedRuntime(options: PgChannelDeliveryOptions): DeliveryRuntime {
  const ms = options.effectTimeoutMs ?? 20000;
  if (!Number.isInteger(ms) || ms < 50 || ms > 20000) throw Error('Invalid channel transport deadline.');
  const r = options.runtime;
  return {
    platform: r.platform,
    getStatus: (ws, instance) => deadline(() => r.getStatus(ws, instance), Math.min(5000, ms)),
    sendOutboundMessage: (ws, input) => deadline(() => r.sendOutboundMessage!(ws, input), ms),
  };
}
export class PgChannelDeliveryWorker {
  private readonly outbox: PgDeliveryOutboxStore;
  private readonly service: DeliveryOutboxService;
  private readonly instanceId: string;
  constructor(
    store: PgExecutionStore,
    private readonly workspaceId: string,
    options: PgChannelDeliveryOptions,
  ) {
    if (
      !/^[a-zA-Z0-9:_-]{1,256}$/.test(options.instanceId) ||
      options.runtime.platform !== 'lark' ||
      !options.runtime.sendOutboundMessage
    )
      throw Error('Require explicitly scoped Lark runtime.');
    this.instanceId = options.instanceId;
    this.outbox = new PgDeliveryOutboxStore(store);
    const runtime = boundedRuntime(options);
    this.service = new DeliveryOutboxService(
      this.outbox,
      (p) => (p === 'lark' ? runtime : undefined),
      (r) =>
        r.ownerKind === 'channel' &&
        r.workspaceId === workspaceId &&
        r.platform === 'lark' &&
        r.route.instanceId === this.instanceId,
    );
  }
  async poll() {
    await this.outbox.recover(this.workspaceId, false, this.instanceId);
    for (const id of await this.outbox.pendingChannel(this.workspaceId, this.instanceId))
      await this.service.deliver(id);
  }
  /** Trusted local admin only; no public callback or automatic retransmission. */
  reconcile(
    id: string,
    expectedAttempt: number,
    input: DeliveryReconcileInput,
    actor: string,
    messageIds?: string[],
  ) {
    return this.outbox.reconcile(id, expectedAttempt, input, actor, {
      workspaceId: this.workspaceId,
      instanceId: this.instanceId,
      messageIds,
    });
  }
}
