import type { DatabaseSync } from 'node:sqlite';
import { sealWebhookSourceConfig } from '../../../security/webhook-token.js';
import { defineRuntimeSqlMigration, type SqliteMigration } from './runner.js';

const WEBHOOK_TOKEN_HASH_SQL = `
  -- Runtime transformation: hash legacy webhook tokens in automations and automation_monitors.
  -- Plaintext token values are removed after a deterministic SHA-256 digest is stored.
`;

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

export const webhookTokenHashMigration: SqliteMigration = defineRuntimeSqlMigration({
  version: 5,
  name: 'webhook-token-hash',
  sql: WEBHOOK_TOKEN_HASH_SQL,
  implementation: [
    sealWebhookSourceConfig,
    tableExists,
    migrateAutomationActivations,
    migrateLegacyMonitorConfigs,
  ],
  apply(db: DatabaseSync): void {
    migrateAutomationActivations(db);
    migrateLegacyMonitorConfigs(db);
  },
});

function migrateAutomationActivations(db: DatabaseSync): void {
  if (!tableExists(db, 'automations')) return;
  const rows = db.prepare(
    'SELECT id, activation_json FROM automations',
  ).all() as Array<{ id: string; activation_json: string }>;
  const update = db.prepare('UPDATE automations SET activation_json = ? WHERE id = ?');
  for (const row of rows) {
    let activation: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.activation_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      activation = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (activation.kind !== 'provider-event' || activation.sourceType !== 'webhook') continue;
    const sourceConfig = activation.sourceConfig;
    if (!sourceConfig || typeof sourceConfig !== 'object' || Array.isArray(sourceConfig)) continue;
    const sealed = sealWebhookSourceConfig(sourceConfig as Record<string, unknown>).sourceConfig;
    if (JSON.stringify(sealed) === JSON.stringify(sourceConfig)) continue;
    update.run(
      JSON.stringify({ ...activation, sourceConfig: sealed }),
      row.id,
    );
  }
}

function migrateLegacyMonitorConfigs(db: DatabaseSync): void {
  if (!tableExists(db, 'automation_monitors')) return;
  const rows = db.prepare(
    "SELECT id, source_config_json FROM automation_monitors WHERE source_type = 'webhook'",
  ).all() as Array<{ id: string; source_config_json: string }>;
  const update = db.prepare('UPDATE automation_monitors SET source_config_json = ? WHERE id = ?');
  for (const row of rows) {
    let sourceConfig: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.source_config_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      sourceConfig = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const sealed = sealWebhookSourceConfig(sourceConfig).sourceConfig;
    if (JSON.stringify(sealed) === JSON.stringify(sourceConfig)) continue;
    update.run(JSON.stringify(sealed), row.id);
  }
}
