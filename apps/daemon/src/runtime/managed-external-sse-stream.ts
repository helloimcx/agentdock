import type { ServerResponse } from 'node:http';
import type { ExternalRunSnapshot, RunEvent } from '@cc/superai-contracts';
import { createSseEvent } from './server-helpers.js';

export interface ManagedSseBackpressureOptions {
  maxBufferedBytes?: number;
  drainTimeoutMs?: number;
  resyncTimeoutMs?: number;
  pollIntervalMs?: number;
}

type ResolvedManagedSseBackpressure = Required<ManagedSseBackpressureOptions>;

const DEFAULT_MANAGED_SSE_BACKPRESSURE: ResolvedManagedSseBackpressure = {
  maxBufferedBytes: 256 * 1024,
  drainTimeoutMs: 30_000,
  resyncTimeoutMs: 30_000,
  pollIntervalMs: 1_000,
};

export function resolveManagedSseBackpressure(
  options: ManagedSseBackpressureOptions = {},
): ResolvedManagedSseBackpressure {
  return {
    maxBufferedBytes: positiveOption(options.maxBufferedBytes, DEFAULT_MANAGED_SSE_BACKPRESSURE.maxBufferedBytes),
    drainTimeoutMs: positiveOption(options.drainTimeoutMs, DEFAULT_MANAGED_SSE_BACKPRESSURE.drainTimeoutMs),
    resyncTimeoutMs: positiveOption(options.resyncTimeoutMs, DEFAULT_MANAGED_SSE_BACKPRESSURE.resyncTimeoutMs),
    pollIntervalMs: positiveOption(options.pollIntervalMs, DEFAULT_MANAGED_SSE_BACKPRESSURE.pollIntervalMs),
  };
}

export type BoundedSseWriteOutcome = 'ok' | 'overflow' | 'closed';

export function writeBoundedSseFrame(
  res: ServerResponse,
  payload: string,
  maxBufferedBytes: number,
): BoundedSseWriteOutcome {
  if (res.destroyed || res.writableEnded) return 'closed';
  if (res.writableNeedDrain || (res.writableLength ?? 0) >= maxBufferedBytes) {
    res.destroy();
    return 'overflow';
  }
  try {
    res.write(payload);
    return 'ok';
  } catch {
    res.destroy();
    return 'closed';
  }
}

function positiveOption(value: number | undefined, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

interface ManagedRunEventPage {
  readonly events: readonly RunEvent[];
  readonly afterSeq: number;
  readonly lastEventSeq: number;
  readonly hasMore: boolean;
  readonly resyncRequired: boolean;
}

type ManagedExternalRunSseSessionOptions = {
  readonly res: ServerResponse;
  readonly runId: string;
  readonly snapshot: ExternalRunSnapshot;
  readonly requestedCursor?: number;
  readonly isClosed: () => boolean;
  readonly getEventPage: (afterSeq: number, limit: number) => Promise<ManagedRunEventPage | undefined>;
  readonly getSnapshot: () => Promise<ExternalRunSnapshot>;
  readonly backpressure?: ManagedSseBackpressureOptions;
};

type WriteOutcome = 'ok' | 'overflow' | 'closed';

/**
 * Pulls managed run events from the canonical ledger and bounds the bytes
 * queued in the HTTP response. If a slow client cannot drain within the
 * configured window, the session abandons its cursor and emits an explicit
 * resync baseline at the latest watermark instead of silently skipping gaps.
 */
export class ManagedExternalRunSseSession {
  private readonly options: ResolvedManagedSseBackpressure;
  private cursor: number;
  private pendingResync = false;
  private polling = false;
  private initializing = false;

  constructor(private readonly input: ManagedExternalRunSseSessionOptions) {
    this.options = resolveManagedSseBackpressure(input.backpressure);
    this.cursor = input.requestedCursor ?? input.snapshot.lastEventSeq ?? 0;
  }

  start(): NodeJS.Timeout {
    if (this.input.requestedCursor === undefined) {
      this.initializing = true;
      void this.writeInitialSnapshot();
    } else {
      void this.flush();
    }
    return setInterval(() => { void this.flush(); }, this.options.pollIntervalMs);
  }

  private async writeInitialSnapshot() {
    const payload = createSseEvent('external.run.snapshot', {
      type: 'external.run.snapshot',
      snapshot: this.input.snapshot,
    }, this.input.snapshot.lastEventSeq);
    const outcome = await this.writeManagedEvent(payload, this.options.drainTimeoutMs);
    try {
      if (outcome === 'overflow') {
        this.pendingResync = true;
        await this.emitOverflowResync();
      }
    } finally {
      this.initializing = false;
    }
  }

  private async flush() {
    if (this.polling || this.initializing || this.isClosed()) return;
    this.polling = true;
    try {
      for (let pageCount = 0; pageCount < 32 && !this.isClosed(); pageCount += 1) {
        if (this.pendingResync) {
          await this.emitOverflowResync();
          return;
        }
        const page = await this.input.getEventPage(this.cursor, 200).catch(() => undefined);
        if (!page || this.isClosed()) return;
        if (page.resyncRequired) {
          await this.emitRetentionResync(page.lastEventSeq);
          return;
        }
        const outcome = await this.writePage(page);
        if (outcome !== 'continue') return;
      }
    } finally {
      this.polling = false;
    }
  }

  private async writePage(page: ManagedRunEventPage): Promise<'continue' | 'stop'> {
    for (const event of page.events) {
      if (this.isClosed()) return 'stop';
      const outcome = await this.writeManagedEvent(createSseEvent('external.run.event', {
        type: 'external.run.event',
        runId: this.input.runId,
        event,
      }, event.seq), this.options.drainTimeoutMs);
      if (outcome === 'closed' || outcome === 'overflow') return 'stop';
      this.cursor = Math.max(this.cursor, event.seq);
    }
    this.cursor = Math.max(this.cursor, page.afterSeq);
    if (!page.hasMore) return 'stop';
    return 'continue';
  }

  private async writeManagedEvent(payload: string, timeoutMs: number): Promise<WriteOutcome> {
    if (await this.waitForWritable(timeoutMs)) {
      const outcome = this.writeRaw(payload);
      if (outcome !== 'ok') return outcome;
      if (!this.needsBackpressure()) return 'ok';
      if (await this.waitForWritable(timeoutMs)) return 'ok';
      if (this.isClosed()) return 'closed';
      this.pendingResync = true;
      return 'overflow';
    }
    if (this.isClosed()) return 'closed';
    this.pendingResync = true;
    return 'overflow';
  }

  private writeRaw(payload: string): WriteOutcome {
    if (this.isClosed()) return 'closed';
    try {
      this.input.res.write(payload);
      return 'ok';
    } catch {
      return 'closed';
    }
  }

  private needsBackpressure() {
    const { res } = this.input;
    return Boolean(res.writableNeedDrain || (res.writableLength ?? 0) >= this.options.maxBufferedBytes);
  }

  private waitForWritable(timeoutMs: number): Promise<boolean> {
    if (this.isClosed()) return Promise.resolve(false);
    if (!this.needsBackpressure()) return Promise.resolve(true);
    const { res } = this.input;
    return new Promise((resolve) => {
      let settled = false;
      let pollTimer: NodeJS.Timeout | undefined;
      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        res.off('drain', onDrain);
        res.off('close', onClose);
        res.off('error', onClose);
        resolve(result && !this.isClosed());
      };
      const check = () => {
        if (!this.needsBackpressure()) finish(true);
      };
      const onDrain = check;
      const onClose = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
      pollTimer = setInterval(check, Math.min(25, Math.max(1, Math.floor(timeoutMs / 4))));
      pollTimer.unref();
      res.once('drain', onDrain);
      res.once('close', onClose);
      res.once('error', onClose);
    });
  }

  private async emitRetentionResync(pageLastEventSeq: number) {
    const fresh = await this.input.getSnapshot().catch(() => undefined);
    if (!fresh || this.isClosed()) return;
    const lastSeq = fresh.lastEventSeq ?? pageLastEventSeq;
    const outcome = await this.writeManagedEvent(createSseEvent('external.run.resync_required', {
      type: 'external.run.resync_required',
      runId: this.input.runId,
      snapshot: fresh,
      afterSeq: lastSeq,
      lastEventSeq: lastSeq,
      reason: 'cursor_outside_retained_history',
    }, lastSeq), this.options.drainTimeoutMs);
    if (outcome === 'ok') this.cursor = lastSeq;
    else if (outcome === 'overflow') await this.emitOverflowResync();
  }

  private async emitOverflowResync() {
    this.pendingResync = true;
    const fresh = await this.input.getSnapshot().catch(() => undefined);
    if (!fresh || this.isClosed()) return;
    const lastSeq = fresh.lastEventSeq ?? this.cursor;
    const payload = createSseEvent('external.run.resync_required', {
      type: 'external.run.resync_required',
      runId: this.input.runId,
      snapshot: fresh,
      afterSeq: lastSeq,
      lastEventSeq: lastSeq,
      reason: 'slow_client_buffer_overflow',
    }, lastSeq);
    const outcome = await this.writeManagedEvent(payload, this.options.resyncTimeoutMs);
    if (outcome === 'closed') return;
    if (outcome === 'overflow') {
      this.closeStalledClient();
      return;
    }
    this.cursor = lastSeq;
    this.pendingResync = false;
  }

  private closeStalledClient() {
    const { res } = this.input;
    if (res.socket && !res.socket.destroyed) {
      res.socket.destroy();
    } else if (typeof res.destroy === 'function') {
      res.destroy();
    } else {
      res.end();
    }
  }

  private isClosed() {
    const { res } = this.input;
    return this.input.isClosed() || Boolean(res.destroyed || res.writableEnded);
  }
}
