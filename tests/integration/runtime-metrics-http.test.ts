import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';

const CONTROL_TOKEN = 'control-token-0123456789abcdef0123456789abcdef';

function createController() {
  return Object.assign(new EventEmitter(), {
    getRuntimeStatus: async () => ({ status: 'running' as const }),
    startService: async () => ({ status: 'running' as const }),
    getLogs: () => [],
    getLogEntries: () => [],
  });
}

test('diagnostics.metrics is served over authenticated HTTP from the authoritative store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-metrics-http-'));
  const store = new LocalCoreAcpStore(dir);
  const server = new LocalAiCoreServer(
    { controller: createController(), store } as any,
    {
      port: 0,
      auth: {
        mode: 'required',
        controlToken: CONTROL_TOKEN,
        allowedOrigins: [],
        includeDefaultDevOrigins: false,
      },
    },
  );
  try {
    await server.start();
    const port = (server as any).server.address().port as number;
    const endpoint = `http://127.0.0.1:${port}/api/local/v1/diagnostics/metrics`;

    const missing = await fetch(endpoint);
    assert.equal(missing.status, 401);
    const wrong = await fetch(endpoint, { headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(wrong.status, 401);

    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    const payload = await response.json() as {
      ok: boolean;
      data: {
        snapshot: { generatedAt: string; queue: { admittedRuns: number } };
        slos: Array<{ id: string; status: string }>;
      };
    };
    assert.equal(payload.ok, true);
    assert.ok(Number.isFinite(Date.parse(payload.data.snapshot.generatedAt)));
    assert.equal(payload.data.snapshot.queue.admittedRuns, 0);
    assert.equal(payload.data.slos.length, 9);
  } finally {
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
