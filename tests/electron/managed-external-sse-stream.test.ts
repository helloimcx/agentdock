import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import {
  ManagedExternalRunSseSession,
  writeBoundedSseFrame,
} from '../../apps/daemon/src/runtime/managed-external-sse-stream.js';

class FakeSseResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableNeedDrain = false;
  writableLength = 0;
  readonly writes: string[] = [];
  readonly socket = {
    destroyed: false,
    destroy: () => {
      this.socket.destroyed = true;
      this.destroyed = true;
    },
  };

  write(payload: string): boolean {
    this.writes.push(payload);
    this.writableLength += Buffer.byteLength(payload);
    return true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition.');
}

test('bounded SSE frames reject backpressured clients without buffering more data', () => {
  const saturated = new FakeSseResponse() as unknown as ServerResponse;
  Object.assign(saturated, { writableLength: 64 });
  assert.equal(writeBoundedSseFrame(saturated, 'event: test\n\n', 64), 'overflow');
  assert.equal((saturated as unknown as FakeSseResponse).writes.length, 0);
  assert.equal((saturated as unknown as FakeSseResponse).destroyed, true);

  const flowing = new FakeSseResponse() as unknown as ServerResponse;
  assert.equal(writeBoundedSseFrame(flowing, 'event: test\n\n', 64), 'ok');
  assert.deepEqual((flowing as unknown as FakeSseResponse).writes, ['event: test\n\n']);

  const throwing = new FakeSseResponse() as unknown as ServerResponse;
  (throwing as unknown as { write: () => boolean }).write = () => {
    throw new Error('socket reset');
  };
  assert.equal(writeBoundedSseFrame(throwing, 'event: test\n\n', 64), 'closed');
  assert.equal((throwing as unknown as FakeSseResponse).destroyed, true);
});

test('managed SSE applies backpressure to the initial snapshot and emits an explicit resync', async () => {
  const res = new FakeSseResponse();
  let snapshotFetches = 0;
  const session = new ManagedExternalRunSseSession({
    res: res as unknown as ServerResponse,
    runId: 'run:agentdock::00000000-0000-4000-8000-000000000010:1',
    snapshot: {
      runId: 'run:agentdock::00000000-0000-4000-8000-000000000010:1',
      lastEventSeq: 5,
    } as never,
    isClosed: () => res.destroyed,
    getEventPage: async () => undefined,
    getSnapshot: async () => {
      snapshotFetches += 1;
      res.writableNeedDrain = false;
      res.writableLength = 0;
      res.emit('drain');
      return {
        runId: 'run:agentdock::00000000-0000-4000-8000-000000000010:1',
        lastEventSeq: 7,
      } as never;
    },
    backpressure: {
      maxBufferedBytes: 64,
      drainTimeoutMs: 20,
      resyncTimeoutMs: 500,
      pollIntervalMs: 50,
    },
  });
  res.writableNeedDrain = true;
  const timer = session.start();
  try {
    await waitFor(() => res.writes.length === 1);
    assert.equal(snapshotFetches, 1);
    assert.match(res.writes[0], /^event: external\.run\.resync_required\n/);
    assert.match(res.writes[0], /slow_client_buffer_overflow/);
    assert.doesNotMatch(res.writes[0], /^event: external\.run\.snapshot/);
    assert.equal(res.destroyed, false);
  } finally {
    clearInterval(timer);
  }
});

test('managed SSE closes a stalled client that cannot accept the initial snapshot', async () => {
  const res = new FakeSseResponse();
  const session = new ManagedExternalRunSseSession({
    res: res as unknown as ServerResponse,
    runId: 'run:agentdock::00000000-0000-4000-8000-000000000011:1',
    snapshot: {
      runId: 'run:agentdock::00000000-0000-4000-8000-000000000011:1',
      lastEventSeq: 1,
    } as never,
    isClosed: () => res.destroyed,
    getEventPage: async () => undefined,
    getSnapshot: async () => ({
      runId: 'run:agentdock::00000000-0000-4000-8000-000000000011:1',
      lastEventSeq: 1,
    }) as never,
    backpressure: {
      maxBufferedBytes: 64,
      drainTimeoutMs: 10,
      resyncTimeoutMs: 10,
      pollIntervalMs: 50,
    },
  });
  res.writableNeedDrain = true;
  const timer = session.start();
  try {
    await waitFor(() => res.socket.destroyed);
    assert.equal(res.writes.length, 0);
  } finally {
    clearInterval(timer);
  }
});
