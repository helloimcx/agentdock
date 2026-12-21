import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { AgentDockRotatingLogger } from '../../apps/daemon/src/kernel/rotating-logger.js';
import {
  LocalCoreError,
  LocalCoreErrorReporter,
  errorInfoToHttpBody,
  formatLogError,
  toLocalCoreErrorInfo,
} from '../../apps/daemon/src/kernel/local-core-errors.js';
import { redactSecretsInText } from '../../apps/daemon/src/security/secret-redaction.js';
import { stripDaemonPrivateEnv } from '../../apps/daemon/src/runtime/auth/agent-env.js';

const NOW = '2026-12-20T12:00:00.000Z';
const PROVIDER_CANARY = 'canary-provider-api-key-7c63f58d3f5b48b9';
const ENV_CANARY = 'canary-provider-env-75f391973a044f79';
const PLATFORM_CANARY = 'canary-platform-app-secret-e6537b1b962a4e2c';
const AGENT_ENV_CANARY = 'canary-agent-env-f8b546bf32cd4cef';
const CONTROL_CANARY = 'canary-control-token-4d12aec632794f3e';

function withStore(
  work: (context: {
    directory: string;
    store: LocalCoreAcpStore;
    db: import('node:sqlite').DatabaseSync;
  }) => void | Promise<void>,
) {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), 'agentdock-canary-'));
    const previousKey = process.env.AGENTDOCK_SECRETS_KEY;
    process.env.AGENTDOCK_SECRETS_KEY = 'ab'.repeat(32);
    let store: LocalCoreAcpStore | undefined;
    try {
      store = new LocalCoreAcpStore(directory);
      await work({ directory, store, db: (store as unknown as { db: import('node:sqlite').DatabaseSync }).db });
    } finally {
      store?.close();
      if (previousKey === undefined) {
        delete process.env.AGENTDOCK_SECRETS_KEY;
      } else {
        process.env.AGENTDOCK_SECRETS_KEY = previousKey;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function assertNoCanary(value: unknown, label: string): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const canary of [
    PROVIDER_CANARY,
    ENV_CANARY,
    PLATFORM_CANARY,
    AGENT_ENV_CANARY,
  ]) {
    assert.equal(
      serialized.includes(canary),
      false,
      `${label} must not expose a secret canary`,
    );
  }
}

test('provider/runtime secrets do not leak through public API projections or SQLite plaintext', withStore(async ({ directory, store, db }) => {
  store.upsertModelProvider({
    id: 'provider-canary',
    name: 'Canary provider',
    api_key: PROVIDER_CANARY,
    env: { OPENAI_API_KEY: ENV_CANARY },
    base_url: 'https://provider.example/v1',
  });
  store.saveRuntimeConfig({
    projects: [{
      workspace_id: 'workspace-canary',
      name: 'Canary workspace',
      agent: {
        type: 'acp',
        options: {
          env: { SERVICE_TOKEN: AGENT_ENV_CANARY },
        },
      },
      platforms: [{
        type: 'lark',
        options: {
          app_id: 'cli_canary',
          app_secret: PLATFORM_CANARY,
        },
      }],
    }],
  });

  assertNoCanary(store.listModelProvidersPublic(), 'provider list projection');
  assertNoCanary(store.getModelProviderPublic('provider-canary'), 'provider detail projection');
  assertNoCanary(store.readRuntimeConfigPublic(), 'runtime config projection');

  const databaseBytes = readFileSync(join(directory, 'runtime', 'local-core.db'));
  const dbText = databaseBytes.toString('latin1');
  for (const canary of [
    PROVIDER_CANARY,
    ENV_CANARY,
    PLATFORM_CANARY,
    AGENT_ENV_CANARY,
  ]) {
    assert.equal(dbText.includes(canary), false, 'SQLite file must not contain plaintext secrets');
  }
  const secrets = db.prepare(
    'SELECT ref, ciphertext FROM secrets ORDER BY ref ASC',
  ).all() as Array<{ ref: string; ciphertext: Uint8Array }>;
  assert.ok(secrets.length >= 4);
  assert.ok(secrets.every((row) => row.ciphertext instanceof Uint8Array && row.ciphertext.byteLength > 0));
}));

test('logs, errors, audit payloads, and child process environments redact secret canaries', withStore(async ({ store }) => {
  store.upsertModelProvider({
    id: 'provider-canary',
    name: 'Canary provider',
    api_key: PROVIDER_CANARY,
    env: { OPENAI_API_KEY: ENV_CANARY },
  });
  store.saveRuntimeConfig({
    projects: [{
      workspace_id: 'workspace-canary',
      name: 'Canary workspace',
      agent: {
        type: 'acp',
        options: { env: { SERVICE_TOKEN: AGENT_ENV_CANARY } },
      },
      platforms: [{
        type: 'lark',
        options: { app_id: 'cli_canary', app_secret: PLATFORM_CANARY },
      }],
    }],
  });

  const logDir = mkdtempSync(join(tmpdir(), 'agentdock-canary-logs-'));
  try {
    const logger = new AgentDockRotatingLogger({ logDir });
    logger.write('error', `request failed with ${PROVIDER_CANARY}`, {
      apiKey: PROVIDER_CANARY,
      nested: { authorization: `Bearer ${ENV_CANARY}` },
    });
    assertNoCanary(logger.tailSysLog(50), 'rotating system logs');
    assertNoCanary(logger.tail('error', 50), 'rotating error logs');
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }

  const error = new LocalCoreError('provider_auth_failed', `upstream rejected ${PROVIDER_CANARY}`, {
    cause: `Authorization: Bearer ${ENV_CANARY}`,
    details: {
      token: AGENT_ENV_CANARY,
      nested: { appSecret: PLATFORM_CANARY },
    },
  });
  const info = toLocalCoreErrorInfo(error, 'internal_error', {
    workspaceId: 'workspace-canary',
    credential: PROVIDER_CANARY,
  });
  assertNoCanary(JSON.stringify(info), 'LocalCoreError info');
  assertNoCanary(JSON.stringify(errorInfoToHttpBody(info)), 'HTTP error body');
  assertNoCanary(formatLogError(info), 'formatted log error');
  assertNoCanary(redactSecretsInText(`Bearer ${PROVIDER_CANARY} ${ENV_CANARY}`), 'text redaction');

  const reported: string[] = [];
  const reporter = new LocalCoreErrorReporter((line) => reported.push(line));
  reporter.report('provider', new Error(`failed ${PROVIDER_CANARY}`), {
    workspaceId: 'workspace-canary',
    apiKey: PROVIDER_CANARY,
    headers: { authorization: `Bearer ${ENV_CANARY}` },
  });
  assertNoCanary(reporter.list(), 'error reporter summaries');
  assertNoCanary(reported.join('\n'), 'error reporter log output');

  store.createAuditEvent({
    type: 'permission.changed',
    workspaceId: 'workspace-canary',
    actor: 'owner',
    summary: `rotated ${PROVIDER_CANARY}`,
    riskLevel: 'high',
    metadata: {
      apiKey: PROVIDER_CANARY,
      token: ENV_CANARY,
      nested: { app_secret: PLATFORM_CANARY },
    },
  });
  assertNoCanary(store.listAuditEvents({ workspaceId: 'workspace-canary' }), 'audit API response');

  const rawAudit = (store as unknown as {
    db: { prepare(sql: string): { get(): Record<string, unknown> } };
  }).db.prepare('SELECT summary, metadata_json FROM audit_events ORDER BY created_at DESC LIMIT 1').get();
  assertNoCanary(rawAudit, 'persisted audit row');

  const childEnv = stripDaemonPrivateEnv({
    AGENTDOCK_API_TOKEN: CONTROL_CANARY,
    AGENTDOCK_SECRETS_KEY: 'cd'.repeat(32),
    PATH: '/usr/bin',
  });
  assert.equal(childEnv.PATH, '/usr/bin');
  assertNoCanary(childEnv, 'child process environment');
  assert.equal(JSON.stringify(childEnv).includes(CONTROL_CANARY), false);
}));
