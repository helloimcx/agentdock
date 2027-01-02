import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { bootstrapLocalCoreRuntime } from '../../apps/daemon/src/kernel/bootstrap.js';
import { selectProductionCoreStorage } from '../../apps/daemon/src/storage/production-core-storage.js';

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
