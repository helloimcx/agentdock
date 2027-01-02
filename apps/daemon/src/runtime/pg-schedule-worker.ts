import type { PgExecutionStore } from '../storage/postgres/execution-store.js';
import { PgScheduleStore } from '../storage/postgres/schedule-store.js';
import { PgDeliveryOutboxStore } from '../storage/postgres/delivery-store.js';
import { DeliveryOutboxService } from '../automation/delivery-outbox-service.js';
/** Pilot worker is opt-in, scoped to one workspace, and has no real channel runtime. */
export class PgScheduleWorker {
  readonly schedules: PgScheduleStore;
  private readonly outbox: PgDeliveryOutboxStore;
  private readonly delivery: DeliveryOutboxService;
  constructor(
    store: PgExecutionStore,
    private readonly workspaceId: string,
    private readonly boundary: string,
  ) {
    this.schedules = new PgScheduleStore(store);
    this.outbox = new PgDeliveryOutboxStore(store);
    this.delivery = new DeliveryOutboxService(
      this.outbox,
      () => undefined,
      (row) => row.workspaceId === workspaceId && row.platform === 'local',
    );
  }
  async poll() {
    await this.schedules.activateDue(this.workspaceId, this.boundary);
    await this.outbox.recover(this.workspaceId, true);
    for (const id of await this.schedules.pendingLocal(this.workspaceId)) await this.delivery.deliver(id);
  }
}
