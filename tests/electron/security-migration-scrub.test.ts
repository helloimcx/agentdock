import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { webhookTokenHashMigration } from '../../apps/daemon/src/acp/store/migrations/005-webhook-token-hash.js';
import { workspaceMetadataScrubMigration } from '../../apps/daemon/src/acp/store/migrations/006-workspace-metadata-scrub.js';
import {
  hashWebhookToken,
  webhookTokenMatches,
} from '../../apps/daemon/src/security/webhook-token.js';

const LEGACY_TOKEN = 'legacy-webhook-token-f5f40a4b4d5c';
const LEGACY_MONITOR_TOKEN = 'legacy-monitor-token-7e26b79632b7';
const API_KEY = 'canary-provider-key-91da50e88e4a';
const APP_SECRET = 'canary-lark-app-secret-b39dc512984a';

test('webhook token migration hashes and removes legacy plaintext while remaining idempotent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE automations (
        id TEXT PRIMARY KEY,
        activation_json TEXT NOT NULL
      );
      CREATE TABLE automation_monitors (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_config_json TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO automations (id, activation_json) VALUES (?, ?)').run(
      'monitor:11111111-2222-4333-8444-555555555555',
      JSON.stringify({
        kind: 'provider-event',
        sourceType: 'webhook',
        sourceConfig: { hookId: 'deploy-hook', token: LEGACY_TOKEN },
      }),
    );
    db.prepare(`
      INSERT INTO automation_monitors (id, source_type, source_config_json)
      VALUES (?, ?, ?)
    `).run(
      'monitor:legacy',
      'webhook',
      JSON.stringify({ hookId: 'legacy-hook', token: LEGACY_MONITOR_TOKEN }),
    );

    webhookTokenHashMigration.apply(db);
    const first = db.prepare('SELECT activation_json FROM automations').get() as {
      activation_json: string;
    };
    const activation = JSON.parse(first.activation_json) as {
      sourceConfig: Record<string, unknown>;
    };
    assert.equal(first.activation_json.includes(LEGACY_TOKEN), false);
    assert.equal(activation.sourceConfig.token, undefined);
    assert.equal(activation.sourceConfig.tokenHash, hashWebhookToken(LEGACY_TOKEN));
    assert.equal(webhookTokenMatches(LEGACY_TOKEN, activation.sourceConfig), true);

    const legacyMonitor = db.prepare(
      'SELECT source_config_json FROM automation_monitors WHERE id = ?',
    ).get('monitor:legacy') as { source_config_json: string };
    assert.equal(legacyMonitor.source_config_json.includes(LEGACY_MONITOR_TOKEN), false);
    const monitorConfig = JSON.parse(legacyMonitor.source_config_json) as Record<string, unknown>;
    assert.equal(monitorConfig.tokenHash, hashWebhookToken(LEGACY_MONITOR_TOKEN));

    webhookTokenHashMigration.apply(db);
    const second = db.prepare('SELECT activation_json FROM automations').get() as {
      activation_json: string;
    };
    assert.equal(second.activation_json, first.activation_json);
  } finally {
    db.close();
  }
});

test('workspace metadata scrub removes credential canaries from legacy rows', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE workspace_registry (
        id TEXT PRIMARY KEY,
        metadata_json TEXT NOT NULL
      );
    `);
    const metadata = {
      workspacePath: '/workspace/project',
      provider: { api_key: API_KEY },
      platforms: [{ type: 'lark', options: { app_id: 'cli_1', app_secret: APP_SECRET } }],
      agent: { options: { env: { OPENAI_API_KEY: API_KEY } } },
    };
    db.prepare('INSERT INTO workspace_registry (id, metadata_json) VALUES (?, ?)').run(
      'workspace:legacy',
      JSON.stringify(metadata),
    );

    workspaceMetadataScrubMigration.apply(db);
    const row = db.prepare('SELECT metadata_json FROM workspace_registry').get() as {
      metadata_json: string;
    };
    assert.equal(row.metadata_json.includes(API_KEY), false);
    assert.equal(row.metadata_json.includes(APP_SECRET), false);
    const scrubbed = JSON.parse(row.metadata_json) as {
      workspacePath: string;
      provider: { api_key: string };
      platforms: Array<{ options: { app_secret: string } }>;
      agent: { options: { env: { OPENAI_API_KEY: string } } };
    };
    assert.equal(scrubbed.workspacePath, '/workspace/project');
    assert.equal(scrubbed.provider.api_key, '[REDACTED_SECRET]');
    assert.equal(scrubbed.platforms[0].options.app_secret, '[REDACTED_SECRET]');
    assert.equal(scrubbed.agent.options.env.OPENAI_API_KEY, '[REDACTED_SECRET]');

    workspaceMetadataScrubMigration.apply(db);
    const second = db.prepare('SELECT metadata_json FROM workspace_registry').get() as {
      metadata_json: string;
    };
    assert.equal(second.metadata_json, row.metadata_json);
  } finally {
    db.close();
  }
});
