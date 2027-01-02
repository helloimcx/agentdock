import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { bootstrapLocalCoreRuntime } from '../../apps/daemon/src/kernel/bootstrap.js';
import { selectProductionCoreStorage } from '../../apps/daemon/src/storage/production-core-mode.js';

test('only default and explicit SQLite production mode are admitted; PG and ambiguous configuration fail closed', () => {
  assert.equal(selectProductionCoreStorage({}), 'sqlite');
  assert.equal(selectProductionCoreStorage({AGENTDOCK_CORE_STORAGE: 'sqlite'}), 'sqlite');
  for (const env of [
    {AGENTDOCK_CORE_STORAGE: 'postgres'},
    {AGENTDOCK_CORE_STORAGE: 'pg'},
    {AGENTDOCK_CORE_STORAGE: ''},
    {AGENTDOCK_CORE_POSTGRES_CONFIG_FILE: '/fixture/private.json'},
    {AGENTDOCK_CORE_STORAGE: 'sqlite', AGENTDOCK_CORE_POSTGRES_CONFIG_FILE: '/fixture/private.json'},
  ]) assert.throws(() => selectProductionCoreStorage(env), /Production Core storage/);
});
test('normal Core bootstrap and standalone refuse unsupported PG before creating data directory', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pg-production-selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userDataPath = join(root, 'bootstrap');
  const standaloneDataPath = join(root, 'standalone');
  const previous = process.env.AGENTDOCK_CORE_STORAGE;
  process.env.AGENTDOCK_CORE_STORAGE = 'postgres';
  try {
    assert.throws(() => bootstrapLocalCoreRuntime({ userDataPath }), /Production Core storage/);
    assert.equal(existsSync(userDataPath), false);
  } finally {
    if (previous === undefined) delete process.env.AGENTDOCK_CORE_STORAGE;
    else process.env.AGENTDOCK_CORE_STORAGE = previous;
  }
  const result = spawnSync(process.execPath, ['dist-electron/apps/daemon/src/runtime/standalone.js'], {
    env: { ...process.env, AGENTDOCK_CORE_STORAGE: 'postgres', AI_WORKSTATION_USER_DATA_DIR: standaloneDataPath },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Production Core storage/);
  assert.equal(existsSync(standaloneDataPath), false);
});


test('CLI serve and web refuse explicit unsupported Core storage before probing or proxying a healthy existing daemon', async (t) => {
  let probes = 0;
  const healthy = createServer((_req, res) => { probes++; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, data: { name: 'agentdock-daemon' } })); });
  await new Promise<void>((r) => healthy.listen(0, '127.0.0.1', r));
  t.after(() => { healthy.close(); });
  const origin = `http://127.0.0.1:${(healthy.address() as AddressInfo).port}`;
  for (const command of ['serve', 'web', 'daemon']) {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['bin/agentdock.mjs', command, '--core-origin', origin, '--port', '14179'], { env: { ...process.env, AGENTDOCK_CORE_STORAGE: 'postgres' }, stdio: ['ignore','ignore','pipe'] });
      let stderr = ''; child.stderr.on('data', (data) => { stderr += data; });
      const timer = setTimeout(() => child.kill('SIGTERM'), 2000);
      child.once('exit', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
    });
    assert.equal(result.code, 1, command);
    assert.match(result.stderr, /Production Core storage/);
  }
  assert.equal(probes, 0);
});

test('desktop entry validates unsupported storage before override directory creation or Electron API use', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pg-desktop-selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userDataPath = join(root, 'desktop');
  const script = `const Module=require('node:module'); const original=Module._load; Module._load=function(id,...args){if(id==='electron')return {app:{setPath(){throw Error('unexpected Electron API call')}}};return original.call(this,id,...args)}; try { require('./dist-electron/apps/desktop/src/main.js'); } catch(e) { console.error(e.message); process.exit(1); }`;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, AGENTDOCK_CORE_STORAGE: 'postgres', AI_WORKSTATION_USER_DATA_DIR: userDataPath }, timeout: 10000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Production Core storage/);
  assert.equal(existsSync(userDataPath), false);
});


test('normal Core must not open SQLite in a directory bound to a paired PG pilot, including dangling marker symlinks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pg-paired-marker-selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const kind of ['file','dangling'] as const) {
    const path = join(root, kind); mkdirSync(path);
    const marker = join(path, 'core-pg-pilot.identity');
    if (kind === 'file') writeFileSync(marker, 'synthetic-bound-target'); else symlinkSync(join(path,'missing-target'), marker);
    assert.throws(() => bootstrapLocalCoreRuntime({ userDataPath: path }), /Production Core storage/);
    assert.equal(existsSync(join(path, 'runtime')), false);
  }
});
