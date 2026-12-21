import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { ensureLocalCoreAcpSchema } from '../../apps/daemon/src/acp/store/schema.js';
import { runLocalCoreMigrations } from '../../apps/daemon/src/acp/store/migrations/index.js';
import { deriveRuntimeMetricsReport } from '../../apps/daemon/src/observability/runtime-metrics.js';
import { registerRuntimeMetricsHandlers } from '../../apps/daemon/src/runtime/handlers/runtime-metrics-handler.js';
import type { RouteHandler } from '../../apps/daemon/src/runtime/server-helpers.js';

function createDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  ensureLocalCoreAcpSchema(db);
  runLocalCoreMigrations(db, { now: () => new Date('2026-12-20T09:00:00.000Z') });
  return db;
}

test('runtime metrics handler is read-only and returns the derived report envelope', async () => {
  const db = createDatabase();
  try {
    const report = deriveRuntimeMetricsReport(db, {
      now: () => new Date('2026-12-20T11:00:00.000Z'),
    });
    const handlers = new Map<string, RouteHandler>();
    let requests = 0;
    registerRuntimeMetricsHandlers(handlers, {
      getReport: async () => {
        requests += 1;
        return report;
      },
    });
    const handler = handlers.get('diagnostics.metrics');
    assert.ok(handler);
    let statusCode = 0;
    let body = '';
    const headers = new Map<string, string>();
    const response = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(value: number) {
        statusCode = value;
      },
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
      end(chunk?: string | Buffer) {
        body += chunk ? chunk.toString() : '';
      },
    };
    await handler!(
      { name: 'diagnostics.metrics' } as never,
      {} as IncomingMessage,
      response as unknown as ServerResponse,
      new URL('http://127.0.0.1:9831/api/local/v1/diagnostics/metrics'),
    );
    assert.equal(requests, 1);
    assert.equal(statusCode, 200);
    assert.equal(headers.get('content-type'), 'application/json; charset=utf-8');
    const payload = JSON.parse(body) as { ok: boolean; data: typeof report };
    assert.equal(payload.ok, true);
    assert.equal(payload.data.snapshot.generatedAt, '2026-12-20T11:00:00.000Z');
    assert.equal(payload.data.snapshot.queue.admittedRuns, 0);
    assert.equal(payload.data.slos.length, 9);
    assert.equal(
      payload.data.slos.find((slo) => slo.id === 'queue.duration_p95_ms')?.status,
      'no_data',
    );
  } finally {
    db.close();
  }
});
