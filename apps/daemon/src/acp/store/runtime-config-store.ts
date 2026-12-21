import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { dirname } from 'node:path';
import type {
  DesktopConnectConfig,
  RuntimeConfigState,
} from '@cc/superai-contracts';
import { migrateDesktopConnectConfig } from '../../runtime/config-migration.js';
import { parseJson } from './utils.js';
import { runInImmediateTransaction } from './sqlite-transaction.js';
import { isMaskedSecret, MASKED_SECRET } from '../../security/secret-redaction.js';
import type { SecretDescriptor, SecretStore } from '../../security/secret-store.js';
import {
  cloneConfig,
  hasLegacyRuntimeConfigSecrets,
  listRuntimeConfigSecretFields,
  maskRuntimeConfigForPublic,
  restoreOmittedRuntimeConfigSecrets,
  RUNTIME_CONFIG_SECRET_PURPOSE,
  SecretConfigError,
  type RuntimeConfigSecretSlot,
  visitRuntimeConfigSecretFields,
} from '../../security/secret-config-integration.js';

const RUNTIME_CONFIG_ID = 'desktop';

type RuntimeConfigRow = {
  config_json: string;
  base_dir: string;
  updated_at: string;
};

type MigratedConfig = {
  config: DesktopConnectConfig;
  changed: boolean;
  warnings: string[];
};

/**
 * Single source of truth for the desktop runtime configuration.
 *
 * `read()` resolves masked credential references for trusted daemon consumers.
 * `readPublic()` and `save()` only expose masked DTOs; neither ciphertext nor
 * plaintext credentials are ever returned through public boundaries.
 */
export class LocalRuntimeConfigStore {
  private readonly baseDir: string;
  private readonly selectStmt: StatementSync;
  private readonly insertStmt: StatementSync;
  private readonly updateStmt: StatementSync;

  constructor(
    private readonly db: DatabaseSync,
    private readonly databasePath: string,
    private readonly secrets?: SecretStore,
  ) {
    this.baseDir = dirname(databasePath);
    this.selectStmt = db.prepare(`
      SELECT config_json, base_dir, updated_at
      FROM runtime_config
      WHERE id = ?
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO runtime_config (id, config_json, base_dir, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    this.updateStmt = db.prepare(`
      UPDATE runtime_config
      SET config_json = ?, base_dir = ?, updated_at = ?
      WHERE id = ?
    `);
    if (this.secrets) {
      this.importLegacySecrets();
    }
  }

  read(): RuntimeConfigState {
    let row = this.selectRow();
    if (!row) {
      return this.saveSecretsAware({ projects: [] });
    }
    let parsed = this.parseConfig(row.config_json);
    if (this.secrets && hasLegacyRuntimeConfigSecrets(parsed)) {
      this.importLegacySecrets();
      row = this.selectRow();
      if (!row) {
        return this.saveSecretsAware({ projects: [] });
      }
      parsed = this.parseConfig(row.config_json);
    }

    if (!this.secrets) {
      const migrated = migrateDesktopConnectConfig(parsed);
      if (migrated.changed) {
        return this.writeLegacyState(migrated.config, { warnings: migrated.warnings });
      }
      return this.toLegacyState(row, parsed, migrated.warnings);
    }

    const migrated = this.migrateSafely(parsed);
    const maskedConfig = maskRuntimeConfigForPublic(migrated.config);
    let updatedAt = row.updated_at;
    if (migrated.changed) {
      updatedAt = this.writeMaskedConfig(maskedConfig);
    }
    const resolved = this.resolveMaskedConfig(maskedConfig);
    return {
      storage: 'sqlite',
      databasePath: this.databasePath,
      baseDir: row.base_dir || this.baseDir,
      config: resolved,
      updatedAt,
      ...(migrated.changed || migrated.warnings.length > 0
        ? { warnings: migrated.warnings.filter(Boolean) }
        : {}),
    };
  }

  readPublic(): RuntimeConfigState {
    const row = this.selectRow();
    if (!row) {
      const migrated = this.migrateSafely({ projects: [] });
      return {
        storage: 'sqlite',
        databasePath: this.databasePath,
        baseDir: this.baseDir,
        config: maskRuntimeConfigForPublic(migrated.config),
        ...(migrated.warnings.length > 0 ? { warnings: migrated.warnings } : {}),
      };
    }
    const parsed = this.parseConfig(row.config_json);
    const migrated = this.migrateSafely(parsed);
    return {
      storage: 'sqlite',
      databasePath: this.databasePath,
      baseDir: row.base_dir || this.baseDir,
      config: maskRuntimeConfigForPublic(migrated.config),
      updatedAt: row.updated_at,
      ...(migrated.warnings.length > 0 ? { warnings: migrated.warnings } : {}),
    };
  }

  save(config: DesktopConnectConfig, options: {
    warnings?: string[];
  } = {}): RuntimeConfigState {
    if (!this.secrets) {
      return this.saveLegacy(config, options);
    }
    return this.saveSecretsAware(config, options);
  }

  private saveSecretsAware(config: DesktopConnectConfig, options: {
    warnings?: string[];
  } = {}): RuntimeConfigState {
    const currentRow = this.selectRow();
    const previousConfig = currentRow ? this.parseConfig(currentRow.config_json) : {};
    const migrated = this.migrateSafely(config);
    const prepared = restoreOmittedRuntimeConfigSecrets(migrated.config, previousConfig);
    const warnings = [
      ...(options.warnings || []),
      ...migrated.warnings,
    ].filter(Boolean);

    const updatedAt = runInImmediateTransaction(this.db, () => {
      this.applySecretValues(prepared);
      this.deleteOrphanSecrets(prepared);
      return this.writeRowInTransaction(prepared);
    });

    return {
      storage: 'sqlite',
      databasePath: this.databasePath,
      baseDir: this.baseDir,
      config: cloneConfig(prepared),
      updatedAt,
      warnings,
    };
  }

  private saveLegacy(config: DesktopConnectConfig, options: {
    warnings?: string[];
  }): RuntimeConfigState {
    const migrated = migrateDesktopConnectConfig(config);
    return this.writeLegacyState(migrated.config, {
      warnings: [
        ...(options.warnings || []),
        ...migrated.warnings,
      ],
    });
  }

  private importLegacySecrets(): void {
    const secrets = this.secrets;
    if (!secrets) return;
    const row = this.selectRow();
    if (!row) return;
    const config = this.parseConfig(row.config_json);
    if (!hasLegacyRuntimeConfigSecrets(config)) return;
    const fields = listRuntimeConfigSecretFields(config).filter((field) =>
      field.value.length > 0 && !isMaskedSecret(field.value),
    );
    if (fields.length === 0) return;

    runInImmediateTransaction(this.db, () => {
      for (const field of fields) {
        const descriptor = this.requireOwnedDescriptor(field.slot);
        if (!descriptor || descriptor.state !== 'active') continue;
        const existing = secrets.resolve(field.slot.ref);
        if (existing.value !== field.value) {
          throw new SecretConfigError(
            `Legacy runtime configuration for workspace "${field.slot.workspaceId}" conflicts with the secret store.`,
          );
        }
      }
      for (const field of fields) {
        const descriptor = this.requireOwnedDescriptor(field.slot);
        if (descriptor?.state === 'active') continue;
        secrets.create({
          ref: field.slot.ref,
          purpose: RUNTIME_CONFIG_SECRET_PURPOSE,
          ownerId: field.slot.ownerId,
          value: field.value,
          metadata: field.slot.metadata,
        });
        const verified = secrets.resolve(field.slot.ref);
        if (verified.value !== field.value) {
          throw new SecretConfigError('Runtime secret migration verification failed.');
        }
      }
      this.writeRowInTransaction(maskRuntimeConfigForPublic(config));
    });
  }

  private applySecretValues(config: DesktopConnectConfig): void {
    const secrets = this.secrets;
    if (!secrets) return;
    visitRuntimeConfigSecretFields(config, (field) => {
      if (field.value === '') {
        this.deleteActiveSecret(field.slot);
        return;
      }
      if (isMaskedSecret(field.value)) {
        const descriptor = this.requireOwnedDescriptor(field.slot);
        if (descriptor?.state === 'active') return;
        field.setValue('');
        return;
      }
      const descriptor = this.requireOwnedDescriptor(field.slot);
      if (!descriptor || descriptor.state !== 'active') {
        secrets.create({
          ref: field.slot.ref,
          purpose: RUNTIME_CONFIG_SECRET_PURPOSE,
          ownerId: field.slot.ownerId,
          value: field.value,
          metadata: field.slot.metadata,
        });
      } else {
        const current = secrets.resolve(field.slot.ref);
        if (current.value !== field.value) {
          secrets.update(field.slot.ref, {
            value: field.value,
            expectedVersion: descriptor.version,
          });
        }
      }
      const verified = secrets.resolve(field.slot.ref);
      if (verified.value !== field.value) {
        throw new SecretConfigError('Runtime secret write verification failed.');
      }
      field.setValue(MASKED_SECRET);
    });
  }

  private deleteOrphanSecrets(config: DesktopConnectConfig): void {
    const secrets = this.secrets;
    if (!secrets) return;
    const referenced = new Set<string>();
    visitRuntimeConfigSecretFields(config, (field) => {
      if (field.value.length > 0 && isMaskedSecret(field.value)) {
        referenced.add(field.slot.ref);
      }
    });
    const active = secrets.list({
      purpose: RUNTIME_CONFIG_SECRET_PURPOSE,
      state: 'active',
    });
    for (const descriptor of active) {
      if (referenced.has(descriptor.ref)) continue;
      secrets.delete(descriptor.ref, { expectedVersion: descriptor.version });
    }
  }

  private resolveMaskedConfig(maskedConfig: DesktopConnectConfig): DesktopConnectConfig {
    const secrets = this.secrets;
    if (!secrets) return maskedConfig;
    const resolved = cloneConfig(maskedConfig);
    visitRuntimeConfigSecretFields(resolved, (field) => {
      if (field.value.length === 0 || !isMaskedSecret(field.value)) return;
      const descriptor = this.requireOwnedDescriptor(field.slot);
      if (!descriptor || descriptor.state !== 'active') {
        field.setValue('');
        return;
      }
      field.setValue(secrets.resolve(field.slot.ref).value);
    });
    return resolved;
  }

  private requireOwnedDescriptor(slot: RuntimeConfigSecretSlot): SecretDescriptor | undefined {
    const descriptor = this.secrets!.describe(slot.ref);
    if (!descriptor) return undefined;
    if (descriptor.purpose !== RUNTIME_CONFIG_SECRET_PURPOSE || descriptor.ownerId !== slot.ownerId) {
      throw new SecretConfigError('Runtime secret reference belongs to a different owner.');
    }
    return descriptor;
  }

  private deleteActiveSecret(slot: RuntimeConfigSecretSlot): void {
    const descriptor = this.requireOwnedDescriptor(slot);
    if (!descriptor || descriptor.state !== 'active') return;
    this.secrets!.delete(slot.ref, { expectedVersion: descriptor.version });
  }

  private migrateSafely(config: DesktopConnectConfig): MigratedConfig {
    try {
      return migrateDesktopConnectConfig(config);
    } catch {
      return {
        config: cloneConfig(config),
        changed: false,
        warnings: ['Runtime configuration structure could not be automatically migrated.'],
      };
    }
  }

  private parseConfig(configJson: string): DesktopConnectConfig {
    const parsed = parseJson<DesktopConnectConfig>(configJson, {});
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  }

  private selectRow(): RuntimeConfigRow | undefined {
    return this.selectStmt.get(RUNTIME_CONFIG_ID) as RuntimeConfigRow | undefined;
  }

  private writeMaskedConfig(config: DesktopConnectConfig): string {
    const row = this.selectRow();
    const now = new Date().toISOString();
    const configJson = JSON.stringify(config);
    if (row) {
      this.updateStmt.run(configJson, this.baseDir, now, RUNTIME_CONFIG_ID);
    } else {
      this.insertStmt.run(RUNTIME_CONFIG_ID, configJson, this.baseDir, now, now);
    }
    return now;
  }

  private writeRowInTransaction(config: DesktopConnectConfig): string {
    return this.writeMaskedConfig(config);
  }

  private writeLegacyState(config: DesktopConnectConfig, options: {
    warnings?: string[];
  } = {}): RuntimeConfigState {
    const now = this.writeMaskedConfig(config);
    return {
      storage: 'sqlite',
      databasePath: this.databasePath,
      baseDir: this.baseDir,
      config,
      updatedAt: now,
      warnings: (options.warnings || []).filter(Boolean),
    };
  }

  private toLegacyState(row: RuntimeConfigRow, config: DesktopConnectConfig, warnings: string[]): RuntimeConfigState {
    return {
      storage: 'sqlite',
      databasePath: this.databasePath,
      baseDir: row.base_dir || this.baseDir,
      config,
      updatedAt: row.updated_at,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}
