import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { relative, isAbsolute } from 'node:path';
import type { DurableConfig } from '../agents/pi-durable/protocol.js';
import { PgPiExecutionPilot, pilotBoundary } from '../storage/postgres/pi-execution-pilot.js';
import { PgObservabilityStore } from '../storage/postgres/observability-store.js';
import { registerPgObservabilityReads } from './pg-observability-routes.js';
import { PgEventMonitorWorker } from './pg-event-monitor-worker.js';
import { registerPgMonitorReads } from './pg-event-monitor-routes.js';
import type { TrustedMonitorEvent } from '../storage/postgres/event-monitor-store.js';
import { PgChannelDeliveryWorker, type PgChannelDeliveryOptions } from './pg-channel-delivery-worker.js';
import { PgChannelStore } from '../storage/postgres/channel-store.js';
import { admitTrustedLarkText } from './pg-lark-ingress.js';
import { PgScheduleWorker } from './pg-schedule-worker.js';
import { registerPgScheduleReads } from './pg-schedule-routes.js';
import { PgIdentityStore, PgIdentityReads } from '../storage/postgres/identity-store.js';
import { registerPgIdentityReads } from './pg-identity-routes.js';
import { SubmissionConflictError } from '../acp/store/submission-store.js';
import { registerThreadMessageHandlers } from './handlers/thread-handler.js';
import { parseLocalAiCoreRoute } from './server-routes.js';
import { json, jsonError, createSseEvent, type RouteHandler } from './server-helpers.js';
import { RequestValidationError } from './request-validation.js';
import { watchThreadSnapshot } from './thread-snapshot-watch.js';
import { PgThreadApi, PgPilotNotFound } from './pg-thread-api.js';

interface PgHttpBase {
  coreFile: string;
  durableFile: string;
  userDataPath: string;
  token: string;
  port?: number;
  enableSchedulePilot?: boolean;
  enableChannelPilot?: boolean;
  enableMonitorPilot?: boolean;
  privateStartupFile?: string;
  recover?: Array<{ threadId: string; submissionId: string }>;
}
export type PgHttpOptions = PgHttpBase &
  (
    | { config: DurableConfig; identity?: never }
    | { config?: never; identity: { workspaceId: string; keyFile: string } }
  );
type ResolvedPgHttpOptions = PgHttpBase & {
  config: DurableConfig;
  identity?: { workspaceId: string; keyFile: string };
};
function secureToken(actual: string, token: string) {
  const left = Buffer.from(actual),
    right = Buffer.from('Bearer ' + token);
  return left.length === right.length && timingSafeEqual(left, right);
}
function errorStatus(error: unknown) {
  if (error instanceof PgPilotNotFound) return 404;
  if (error instanceof SubmissionConflictError) return 409;
  if (error instanceof RequestValidationError || error instanceof URIError) return 400;
  return 503;
}
function waitForDrain(res: ServerResponse): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cleanup = () => {
      res.off('drain', drained);
      res.off('close', closed);
      res.off('error', closed);
    };
    const drained = () => {
      cleanup();
      resolve(true);
    };
    const closed = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', drained);
    res.once('close', closed);
    res.once('error', closed);
  });
}
function watch(api: PgThreadApi, watches: Set<() => void>, threadId: string, res: ServerResponse, url: URL) {
  const raw = Number(url.searchParams.get('limit'));
  const opts = Number.isInteger(raw) && raw > 0 ? { limit: Math.min(raw, 200) } : undefined;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  let stop = () => {};
  const close = () => {
    watches.delete(close);
    stop();
    res.end();
  };
  watches.add(close);
  res.once('close', close);
  stop = watchThreadSnapshot({
    subscribe: (notify) => {
      const timer = setInterval(notify, 250);
      return () => clearInterval(timer);
    },
    read: () => api.snapshot(threadId, opts),
    send: (snapshot) => {
      const ok = res.write(
        createSseEvent('thread.runtime.snapshot', {
          type: 'thread.runtime.snapshot',
          snapshot,
        }),
      );
      return ok || waitForDrain(res);
    },
    onError: close,
  });
}
async function assertUnmanaged(pilot: PgPiExecutionPilot, workspaceId: string) {
  const exists = await pilot.store.transaction(
    async (c) =>
      Boolean((await c.query('SELECT 1 FROM workspace_registry WHERE id=$1', [workspaceId])).rowCount),
    'snapshot',
  );
  if (exists) throw new PgPilotNotFound('Managed workspace requires PG identity selection.');
}
async function resolveOptions(
  pilot: PgPiExecutionPilot,
  options: PgHttpOptions,
): Promise<ResolvedPgHttpOptions> {
  if (options.identity) {
    if (options.config) throw Error('Managed identity cannot include inline runtime config.');
    const identity = await PgIdentityStore.open(pilot.store, options.identity.keyFile);
    try {
      return { ...options, config: await identity.resolve(options.identity.workspaceId) };
    } finally {
      identity.close();
    }
  }
  if (!options.config) throw Error('Select managed identity or legacy fixture config.');
  await assertUnmanaged(pilot, options.config.workspaceId);
  return options;
}
function validateChannelDeliveryOptions(options: PgHttpOptions, delivery?: PgChannelDeliveryOptions) {
  if (!delivery) return;
  if (!options.enableChannelPilot) throw Error('Outbound requires opt-in channel pilot.');
  if (
    delivery.runtime.platform !== 'lark' ||
    !delivery.runtime.sendOutboundMessage ||
    !/^[a-zA-Z0-9:_-]{1,256}$/.test(delivery.instanceId)
  )
    throw Error('Invalid channel runtime.');
  const timeout = delivery.effectTimeoutMs;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 50 || timeout > 20000))
    throw Error('Invalid channel transport deadline.');
}
/** Deliberately separate loopback service. Shares existing API routes, never opens production SQLite or channel services. */
export class PgCoreHttpPilot {
  private readonly handlers = new Map<string, RouteHandler>();
  private readonly watches = new Set<() => void>();
  private readonly server = createServer((req, res) => {
    void this.handle(req, res);
  });
  private task?: Promise<void>;
  private scheduleTask?: Promise<void>;
  private scheduleTimer?: NodeJS.Timeout;
  private readonly schedule?: PgScheduleWorker;
  private readonly channels?: PgChannelStore;
  private readonly monitor?: PgEventMonitorWorker;
  private monitorTimer?: NodeJS.Timeout;
  private monitorTask?: Promise<void>;
  private readonly channelDelivery?: PgChannelDeliveryWorker;
  private channelTimer?: NodeJS.Timeout;
  private channelTask?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closing = false;
  private constructor(
    private readonly pilot: PgPiExecutionPilot,
    private readonly options: ResolvedPgHttpOptions,
    private readonly api: PgThreadApi,
    delivery?: PgChannelDeliveryOptions,
  ) {
    registerThreadMessageHandlers(this.handlers, api, 2 * 1024 * 1024);
    registerPgObservabilityReads(
      this.handlers,
      new PgObservabilityStore(pilot.store, options.config.workspaceId),
      options.config.workspaceId,
    );
    if (options.identity)
      registerPgIdentityReads(
        this.handlers,
        new PgIdentityReads(pilot.store, options.config.workspaceId),
        options.config.workspaceId,
      );
    if (options.enableChannelPilot === true) {
      if (!options.identity) throw Error('Channel pilot requires managed identity.');
      this.channels = new PgChannelStore(pilot.store, options.config.workspaceId);
      if (delivery)
        this.channelDelivery = new PgChannelDeliveryWorker(pilot.store, options.config.workspaceId, delivery);
    }
    if (options.enableSchedulePilot === true) {
      this.schedule = new PgScheduleWorker(
        pilot.store,
        options.config.workspaceId,
        pilotBoundary(options.config),
      );
      registerPgScheduleReads(this.handlers, this.schedule.schedules, options.config.workspaceId);
    }
    if (options.enableMonitorPilot === true) {
      this.monitor = new PgEventMonitorWorker(
        pilot.store,
        options.config.workspaceId,
        pilotBoundary(options.config),
      );
      registerPgMonitorReads(this.handlers, this.monitor.monitors, options.config.workspaceId);
    }
    this.handlers.set('thread.runtime.snapshot', async (route, _req, res) => {
      json(res, 200, await api.snapshot((route as { threadId: string }).threadId));
    });
    this.handlers.set('thread.runtime.watch', async (route, _req, res, url) => {
      const id = (route as { threadId: string }).threadId;
      await api.getThread(id, { limit: 1 });
      if (this.watches.size >= 16) {
        jsonError(res, 503, new Error('Pilot watch capacity reached.'));
        return;
      }
      if (!res.destroyed) watch(api, this.watches, id, res, url);
    });
  }
  private async checkAccess() {
    if (!this.options.identity) await assertUnmanaged(this.pilot, this.options.config.workspaceId);
  }
  private async dispatch() {
    await this.checkAccess();
    await this.api.dispatchNext();
  }
  private async pollSchedule() {
    await this.checkAccess();
    await this.schedule!.poll();
  }
  private async pollChannel() {
    await this.checkAccess();
    await this.channelDelivery!.poll();
  }
  private startChannelDelivery() {
    if (!this.channelDelivery) return;
    this.channelTimer = setInterval(() => {
      if (!this.closing && !this.channelTask)
        this.channelTask = this.pollChannel()
          .catch(() => {})
          .finally(() => {
            this.channelTask = undefined;
          });
    }, 500);
  }
  private startMonitor() {
    if (!this.monitor) return;
    this.monitorTimer = setInterval(() => {
      if (!this.closing && !this.monitorTask)
        this.monitorTask = this.monitor!.poll()
          .catch(() => {})
          .finally(() => {
            this.monitorTask = undefined;
          });
    }, 250);
  }
  private startDispatch() {
    this.startMonitor();
    this.startChannelDelivery();
    this.timer = setInterval(() => {
      if (!this.closing && !this.task)
        this.task = this.dispatch()
          .catch(() => {})
          .finally(() => {
            this.task = undefined;
          });
    }, 250);
    if (this.schedule)
      this.scheduleTimer = setInterval(() => {
        if (!this.closing && !this.scheduleTask)
          this.scheduleTask = this.pollSchedule()
            .catch(() => {})
            .finally(() => {
              this.scheduleTask = undefined;
            });
      }, 500);
  }
  static async start(options: PgHttpOptions, delivery?: PgChannelDeliveryOptions) {
    validateChannelDeliveryOptions(options, delivery);
    if (options.token.length < 32 || !/^[\x21-\x7e]+$/.test(options.token))
      throw Error('Require a private bearer token of at least 32 characters.');
    const copy = structuredClone(options);
    const pilot = await PgPiExecutionPilot.open(copy);
    let owned: ResolvedPgHttpOptions;
    try {
      owned = await resolveOptions(pilot, copy);
      if (owned.privateStartupFile) {
        const location = relative(
          await realpath(owned.config.workDir),
          await realpath(owned.privateStartupFile),
        );
        if (location !== '..' && !location.startsWith('../') && !isAbsolute(location))
          throw Error('Private startup file must be outside workspace.');
      }
      if ((owned.enableChannelPilot || owned.enableMonitorPilot) && !owned.identity)
        throw Error('Channel/monitor pilot requires managed identity.');
      await pilot.validateRuntimeBoundary(owned.config);
      for (const entry of owned.recover ?? []) {
        if (!(await pilot.recoverExpired(entry.submissionId, entry.threadId, owned.config)))
          throw Error('Explicit recovery was not eligible.');
      }
    } catch (error) {
      await pilot.close();
      throw error;
    }
    const server = new PgCoreHttpPilot(
      pilot,
      owned,
      new PgThreadApi(
        pilot,
        owned.config,
        owned.enableSchedulePilot === true,
        owned.enableChannelPilot === true,
        owned.enableMonitorPilot === true,
      ),
      delivery,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.server.once('error', reject);
        server.server.listen(options.port ?? 0, '127.0.0.1', () => {
          server.server.off('error', reject);
          resolve();
        });
      });
      server.startDispatch();
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }
  /** Internal trusted transport only; no public route and no live outbound. */
  async admitLarkText(instanceId: string, event: Record<string, unknown>) {
    if (this.closing || !this.channels) throw Error('Channel pilot disabled.');
    await this.checkAccess();
    return admitTrustedLarkText(this.channels, instanceId, event);
  }
  /** Trusted in-process connector contract; no public webhook. */
  async admitMonitorEvent(sourceId: string, event: TrustedMonitorEvent) {
    if (this.closing || !this.monitor) throw Error('Monitor pilot disabled.');
    await this.checkAccess();
    return this.monitor.monitors.ingest(sourceId, event);
  }
  get baseUrl() {
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/api/local/v1`;
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (!secureToken(req.headers.authorization || '', this.options.token)) {
      jsonError(res, 401, new Error('Unauthorized.'));
      return;
    }
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const route = parseLocalAiCoreRoute(req.method, url.pathname);
      const handler = route && this.handlers.get(route.name);
      if (!route || !handler) {
        jsonError(res, 404, new Error('Unsupported pilot route.'));
        return;
      }
      await this.checkAccess();
      await handler(route, req, res, url);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = errorStatus(error);
      jsonError(res, status, status === 503 ? new Error('Pilot authority unavailable.') : error);
    }
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.timer);
    clearInterval(this.scheduleTimer);
    clearInterval(this.channelTimer);
    clearInterval(this.monitorTimer);
    for (const close of this.watches) close();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    await this.task;
    await this.scheduleTask;
    await this.channelTask;
    await this.monitorTask;
    await this.pilot.close();
  }
}
