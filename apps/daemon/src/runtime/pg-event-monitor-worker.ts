import type { PgExecutionStore } from '../storage/postgres/execution-store.js';
import { PgEventMonitorStore } from '../storage/postgres/event-monitor-store.js';
import { PgDeliveryOutboxStore } from '../storage/postgres/delivery-store.js';
import { DeliveryOutboxService } from '../automation/delivery-outbox-service.js';
/** Explicitly enabled managed workspace; trusted signals only; local receipts only. */
export class PgEventMonitorWorker {
  readonly monitors: PgEventMonitorStore;
  private readonly outbox: PgDeliveryOutboxStore;
  private readonly delivery: DeliveryOutboxService;
  constructor(
    store: PgExecutionStore,
    private readonly workspaceId: string,
    private readonly boundary: string,
  ) {
    this.monitors = new PgEventMonitorStore(store, workspaceId);
    this.outbox = new PgDeliveryOutboxStore(store);
    this.delivery = new DeliveryOutboxService(
      this.outbox,
      () => undefined,
      (row) => row.workspaceId === workspaceId && row.platform === 'local' && row.ownerKind === 'automation',
    );
  }
  async poll() {
    await this.monitors.activateDue(this.boundary);
    await this.outbox.recover(this.workspaceId, false, undefined, true);
    for (const id of await this.monitors.pendingLocal()) await this.delivery.deliver(id);
  }
}
