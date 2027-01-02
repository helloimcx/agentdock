import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { DurableConfig } from '../agents/pi-durable/protocol.js';
import { PgPiExecutionPilot, pilotBoundary } from '../storage/postgres/pi-execution-pilot.js';
import { PgScheduleWorker } from './pg-schedule-worker.js';
import { registerPgScheduleReads } from './pg-schedule-routes.js';
import { SubmissionConflictError } from '../acp/store/submission-store.js';
import { registerThreadMessageHandlers } from './handlers/thread-handler.js';
import { parseLocalAiCoreRoute } from './server-routes.js';
import { json, jsonError, createSseEvent, type RouteHandler } from './server-helpers.js';
import { RequestValidationError } from './request-validation.js';
import { watchThreadSnapshot } from './thread-snapshot-watch.js';
import { PgThreadApi, PgPilotNotFound } from './pg-thread-api.js';

export interface PgHttpOptions {
  coreFile: string;
  durableFile: string;
  userDataPath: string;
  config: DurableConfig;
  token: string;
  port?: number;
  enableSchedulePilot?: boolean;
  recover?: Array<{ threadId: string; submissionId: string }>;
}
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
  private timer?: NodeJS.Timeout;
  private closing = false;
  private constructor(
    private readonly pilot: PgPiExecutionPilot,
    private readonly options: PgHttpOptions,
    private readonly api: PgThreadApi,
  ) {
    registerThreadMessageHandlers(this.handlers, api, 2 * 1024 * 1024);
    if (options.enableSchedulePilot === true) {
      this.schedule = new PgScheduleWorker(
        pilot.store,
        options.config.workspaceId,
        pilotBoundary(options.config),
      );
      registerPgScheduleReads(this.handlers, this.schedule.schedules, options.config.workspaceId);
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
  private startDispatch() {
    this.timer = setInterval(() => {
      if (!this.closing && !this.task)
        this.task = this.api
          .dispatchNext()
          .catch(() => {})
          .finally(() => {
            this.task = undefined;
          });
    }, 250);
    if (this.schedule)
      this.scheduleTimer = setInterval(() => {
        if (!this.closing && !this.scheduleTask)
          this.scheduleTask = this.schedule!.poll()
            .catch(() => {})
            .finally(() => {
              this.scheduleTask = undefined;
            });
      }, 500);
  }
  static async start(options: PgHttpOptions) {
    if (options.token.length < 32 || !/^[\x21-\x7e]+$/.test(options.token))
      throw Error('Require a private bearer token of at least 32 characters.');
    const owned = structuredClone(options);
    const pilot = await PgPiExecutionPilot.open(owned);
    try {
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
      new PgThreadApi(pilot, owned.config, owned.enableSchedulePilot === true),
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
    for (const close of this.watches) close();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    await this.task;
    await this.scheduleTask;
    await this.pilot.close();
  }
}
