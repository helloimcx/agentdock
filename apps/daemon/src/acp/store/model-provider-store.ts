import type { DatabaseSync } from 'node:sqlite';
import type {
  DesktopModelProvider,
  DesktopModelProviderInput,
  DesktopProviderConfig,
} from '@cc/superai-contracts';
import type { LocalModelProviderRow } from './acp-store-types.js';
import { parseJson } from './utils.js';
import { runInImmediateTransaction } from './sqlite-transaction.js';
import { isMaskedSecret, MASKED_SECRET } from '../../security/secret-redaction.js';
import type { SecretDescriptor, SecretStore } from '../../security/secret-store.js';
import {
  MODEL_PROVIDER_SECRET_PURPOSE,
  providerApiKeySecretRef,
  providerEnvSecretRef,
  SecretConfigError,
} from '../../security/secret-config-integration.js';

const PROVIDER_COLUMNS = `
  id, name, api_key, base_url, model, models_json, thinking, env_json,
  unit_price_in, unit_price_out, unit_price_cache, created_at, updated_at
`;

type ProviderSecretInput = {
  ref: string;
  ownerId: string;
  value: string;
  metadata: Record<string, unknown>;
};

type PublicProviderSecrets = {
  env: Record<string, string>;
  envSecretRefs: Record<string, string>;
  hasApiSecret: boolean;
  apiSecretRef?: string;
};

export class LocalModelProviderStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly secrets?: SecretStore,
  ) {
    if (this.secrets) {
      this.importLegacySecrets();
    }
  }

  list(): DesktopModelProvider[] {
    return this.selectAll().map((row) => this.toResolvedProvider(row));
  }

  get(providerId: string): DesktopModelProvider | undefined {
    const row = this.selectOne(providerId);
    return row ? this.toResolvedProvider(row) : undefined;
  }

  listPublic(): DesktopModelProvider[] {
    return this.selectAll().map((row) => this.toPublicProvider(row));
  }

  getPublic(providerId: string): DesktopModelProvider | undefined {
    const row = this.selectOne(providerId);
    return row ? this.toPublicProvider(row) : undefined;
  }

  upsert(input: DesktopModelProviderInput | DesktopProviderConfig): DesktopModelProvider {
    if (!this.secrets) {
      return this.upsertLegacy(input);
    }
    this.importLegacySecrets();
    const id = runInImmediateTransaction(this.db, () => this.upsertWithSecrets(input));
    return this.get(id)!;
  }

  delete(providerId: string) {
    if (!this.secrets) {
      this.db.prepare('DELETE FROM model_providers WHERE id = ?').run(providerId);
      return { deleted: true };
    }
    return runInImmediateTransaction(this.db, () => {
      for (const descriptor of this.listActiveDescriptors(providerId)) {
        this.secrets!.delete(descriptor.ref, { expectedVersion: descriptor.version });
      }
      this.db.prepare('DELETE FROM model_providers WHERE id = ?').run(providerId);
      return { deleted: true };
    });
  }

  private upsertLegacy(input: DesktopModelProviderInput | DesktopProviderConfig): DesktopModelProvider {
    const now = new Date().toISOString();
    const requestedId = String((input as DesktopModelProviderInput).id || '').trim();
    const id = requestedId || this.allocateProviderId(input.name);
    const existing = this.selectOne(id);
    this.writeProviderRow(this.providerRowInput(input, id, existing, now, {
      apiKey: stringOrNull(input.api_key),
      envJson: JSON.stringify(input.env && typeof input.env === 'object' ? input.env : {}),
    }));
    return this.get(id)!;
  }

  private upsertWithSecrets(input: DesktopModelProviderInput | DesktopProviderConfig): string {
    const now = new Date().toISOString();
    const requestedId = String((input as DesktopModelProviderInput).id || '').trim();
    const id = requestedId || this.allocateProviderId(input.name);
    const existing = this.selectOne(id);

    this.applyApiKeySecret(id, input.api_key);
    this.applyEnvSecrets(id, input.env);
    this.writeProviderRow(this.providerRowInput(input, id, existing, now, {
      apiKey: null,
      envJson: '{}',
    }));
    return id;
  }

  private providerRowInput(
    input: DesktopModelProviderInput | DesktopProviderConfig,
    id: string,
    existing: LocalModelProviderRow | undefined,
    now: string,
    persisted: { apiKey: string | null; envJson: string },
  ) {
    return {
      id,
      name: String(input.name || id).trim() || id,
      baseUrl: stringOrNull(input.base_url),
      model: stringOrNull(input.model),
      modelsJson: JSON.stringify(Array.isArray(input.models) ? input.models : []),
      thinking: stringOrNull(input.thinking),
      unitPriceIn: numberOrNull(input.unit_price_in),
      unitPriceOut: numberOrNull(input.unit_price_out),
      unitPriceCache: numberOrNull(input.unit_price_cache),
      createdAt: existing?.created_at || now,
      updatedAt: now,
      apiKey: persisted.apiKey,
      envJson: persisted.envJson,
    };
  }

  private applyApiKeySecret(providerId: string, rawValue: unknown): void {
    if (rawValue === undefined || rawValue === null) return;
    const value = String(rawValue);
    const ref = providerApiKeySecretRef(providerId);
    if (value === '') {
      this.deleteOwnedSecret(ref, providerId);
      return;
    }
    if (isMaskedSecret(value)) return;
    this.upsertOwnedSecret({
      ref,
      ownerId: providerId,
      value,
      metadata: { kind: 'api_key' },
    });
  }

  private applyEnvSecrets(providerId: string, rawEnv: unknown): void {
    const env = this.parseProviderEnv(rawEnv);
    if (!env) return;
    const activeByKey = new Map<string, SecretDescriptor>();
    for (const descriptor of this.listActiveDescriptors(providerId)) {
      if (descriptor.ref === providerApiKeySecretRef(providerId)) continue;
      const envKey = envKeyFromDescriptor(descriptor);
      if (envKey !== undefined) activeByKey.set(envKey, descriptor);
    }

    for (const [envKey, descriptor] of activeByKey) {
      if (!Object.prototype.hasOwnProperty.call(env, envKey)) {
        this.deleteOwnedSecret(descriptor.ref, providerId);
      }
    }

    for (const [envKey, rawValue] of Object.entries(env)) {
      if (!isSafeEnvKey(envKey)) {
        throw new SecretConfigError('Provider environment contains an invalid key.');
      }
      const value = rawValue === undefined || rawValue === null ? '' : String(rawValue);
      const ref = providerEnvSecretRef(providerId, envKey);
      if (value === '') {
        this.deleteOwnedSecret(ref, providerId);
        continue;
      }
      if (isMaskedSecret(value)) continue;
      this.upsertOwnedSecret({
        ref,
        ownerId: providerId,
        value,
        metadata: { kind: 'env', envKey },
      });
    }
  }

  private parseProviderEnv(rawEnv: unknown): Record<string, unknown> | undefined {
    if (rawEnv === undefined || rawEnv === null) return undefined;
    if (typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
      throw new SecretConfigError('Provider environment must be an object.');
    }
    return rawEnv as Record<string, unknown>;
  }

  private upsertOwnedSecret(input: ProviderSecretInput): void {
    const secrets = this.secrets!;
    const descriptor = this.requireOwnedDescriptor(input.ref, input.ownerId);
    if (!descriptor || descriptor.state !== 'active') {
      secrets.create({
        ref: input.ref,
        purpose: MODEL_PROVIDER_SECRET_PURPOSE,
        ownerId: input.ownerId,
        value: input.value,
        metadata: input.metadata,
      });
    } else {
      const current = secrets.resolve(input.ref);
      if (current.value === input.value) return;
      secrets.update(input.ref, {
        value: input.value,
        expectedVersion: descriptor.version,
      });
    }
    const verified = secrets.resolve(input.ref);
    if (verified.value !== input.value) {
      throw new SecretConfigError('Secret write verification failed.');
    }
  }

  private deleteOwnedSecret(ref: string, ownerId: string): void {
    const descriptor = this.requireOwnedDescriptor(ref, ownerId);
    if (!descriptor || descriptor.state !== 'active') return;
    this.secrets!.delete(ref, { expectedVersion: descriptor.version });
  }

  private requireOwnedDescriptor(ref: string, ownerId: string): SecretDescriptor | undefined {
    const descriptor = this.secrets!.describe(ref);
    if (!descriptor) return undefined;
    if (descriptor.purpose !== MODEL_PROVIDER_SECRET_PURPOSE || descriptor.ownerId !== ownerId) {
      throw new SecretConfigError('Secret reference belongs to a different owner.');
    }
    return descriptor;
  }

  private listActiveDescriptors(providerId: string): SecretDescriptor[] {
    return this.secrets!.list({
      purpose: MODEL_PROVIDER_SECRET_PURPOSE,
      ownerId: providerId,
      state: 'active',
    });
  }

  private importLegacySecrets(): void {
    if (!this.secrets) return;
    const rows = this.selectAll();
    if (rows.length === 0) return;
    const hasLegacy = rows.some((row) =>
      (row.api_key !== null && row.api_key !== undefined)
      || (String(row.env_json || '{}').trim() !== '{}' && String(row.env_json || '').trim() !== ''),
    );
    if (!hasLegacy) return;
    runInImmediateTransaction(this.db, () => {
      for (const row of rows) {
        this.importLegacyRow(row);
      }
    });
  }

  private importLegacyRow(row: LocalModelProviderRow): void {
    const envResult = parseLegacyProviderEnv(row.env_json, row.id);
    const slots = legacyProviderSecrets(row, envResult.value);
    const secrets = this.secrets!;

    for (const slot of slots) {
      const descriptor = this.requireOwnedDescriptor(slot.ref, row.id);
      if (!descriptor || descriptor.state !== 'active') continue;
      const existing = secrets.resolve(slot.ref);
      if (existing.value !== slot.value) {
        throw new SecretConfigError(
          `Legacy provider "${row.id}" contains a secret value that conflicts with the secret store.`,
        );
      }
    }

    for (const slot of slots) {
      const descriptor = this.requireOwnedDescriptor(slot.ref, row.id);
      if (descriptor?.state === 'active') continue;
      secrets.create({
        ref: slot.ref,
        purpose: MODEL_PROVIDER_SECRET_PURPOSE,
        ownerId: row.id,
        value: slot.value,
        metadata: slot.metadata,
      });
      const verified = secrets.resolve(slot.ref);
      if (verified.value !== slot.value) {
        throw new SecretConfigError('Secret migration verification failed.');
      }
    }

    const scrubApiKey = row.api_key !== null && row.api_key !== undefined;
    if (scrubApiKey || envResult.shouldScrub) {
      this.db.prepare(`
        UPDATE model_providers
        SET api_key = NULL, env_json = '{}'
        WHERE id = ?
      `).run(row.id);
    }
  }

  private selectAll(): LocalModelProviderRow[] {
    return this.db.prepare(`
      SELECT ${PROVIDER_COLUMNS}
      FROM model_providers
      ORDER BY name ASC, id ASC
    `).all() as unknown as LocalModelProviderRow[];
  }

  private selectOne(providerId: string): LocalModelProviderRow | undefined {
    return this.db.prepare(`
      SELECT ${PROVIDER_COLUMNS}
      FROM model_providers
      WHERE id = ?
    `).get(providerId) as LocalModelProviderRow | undefined;
  }

  private hasRow(providerId: string): boolean {
    return this.db.prepare('SELECT 1 FROM model_providers WHERE id = ?').get(providerId) !== undefined;
  }

  private writeProviderRow(input: {
    id: string;
    name: string;
    apiKey: string | null;
    baseUrl: string | null;
    model: string | null;
    modelsJson: string;
    thinking: string | null;
    envJson: string;
    unitPriceIn: number | null;
    unitPriceOut: number | null;
    unitPriceCache: number | null;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO model_providers (
        id, name, api_key, base_url, model, models_json, thinking, env_json,
        unit_price_in, unit_price_out, unit_price_cache, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        api_key = excluded.api_key,
        base_url = excluded.base_url,
        model = excluded.model,
        models_json = excluded.models_json,
        thinking = excluded.thinking,
        env_json = excluded.env_json,
        unit_price_in = excluded.unit_price_in,
        unit_price_out = excluded.unit_price_out,
        unit_price_cache = excluded.unit_price_cache,
        updated_at = excluded.updated_at
    `).run(
      input.id,
      input.name,
      input.apiKey,
      input.baseUrl,
      input.model,
      input.modelsJson,
      input.thinking,
      input.envJson,
      input.unitPriceIn,
      input.unitPriceOut,
      input.unitPriceCache,
      input.createdAt,
      input.updatedAt,
    );
  }

  private allocateProviderId(name: string) {
    const base = slugifyProviderId(name, 'provider');
    let candidate = base;
    let index = 2;
    while (this.hasRow(candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }

  private toResolvedProvider(row: LocalModelProviderRow): DesktopModelProvider {
    if (!this.secrets) return this.toLegacyProvider(row);
    const base = this.toBaseProvider(row);
    const active = this.listActiveDescriptors(row.id);
    const apiRef = providerApiKeySecretRef(row.id);
    const apiDescriptor = active.find((descriptor) => descriptor.ref === apiRef);
    const env: Record<string, string> = {};
    for (const descriptor of active) {
      if (descriptor.ref === apiRef) continue;
      const envKey = envKeyFromDescriptor(descriptor);
      if (envKey === undefined) continue;
      env[envKey] = this.secrets.resolve(descriptor.ref).value;
    }
    return {
      ...base,
      api_key: apiDescriptor ? this.secrets.resolve(apiDescriptor.ref).value : undefined,
      env,
    };
  }

  private toLegacyProvider(row: LocalModelProviderRow): DesktopModelProvider {
    return {
      ...this.toBaseProvider(row),
      api_key: row.api_key || undefined,
      env: parseJson(row.env_json, {}),
    };
  }

  private toPublicProvider(row: LocalModelProviderRow): DesktopModelProvider {
    const base = this.toBaseProvider(row);
    const secrets = this.secrets
      ? this.collectStoredPublicSecrets(row)
      : this.collectLegacyPublicSecrets(row);
    return {
      ...base,
      ...(secrets.hasApiSecret ? { api_key: MASKED_SECRET, secretRef: secrets.apiSecretRef } : {}),
      env: secrets.env,
      hasSecret: secrets.hasApiSecret,
      ...(Object.keys(secrets.envSecretRefs).length > 0 ? { envSecretRefs: secrets.envSecretRefs } : {}),
      credentialsRedacted: true,
    };
  }

  private collectStoredPublicSecrets(row: LocalModelProviderRow): PublicProviderSecrets {
    const env: Record<string, string> = {};
    const envSecretRefs: Record<string, string> = {};
    let hasApiSecret = false;
    let apiSecretRef: string | undefined;
    const apiRef = providerApiKeySecretRef(row.id);
    const active = this.listActiveDescriptors(row.id);
    for (const descriptor of active) {
      if (descriptor.ref === apiRef) {
        hasApiSecret = true;
        apiSecretRef = descriptor.ref;
        continue;
      }
      const envKey = envKeyFromDescriptor(descriptor);
      if (envKey === undefined || !isSafeEnvKey(envKey)) continue;
      env[envKey] = MASKED_SECRET;
      envSecretRefs[envKey] = descriptor.ref;
    }
    return { env, envSecretRefs, hasApiSecret, apiSecretRef };
  }

  private collectLegacyPublicSecrets(row: LocalModelProviderRow): PublicProviderSecrets {
    const env: Record<string, string> = {};
    let hasApiSecret = false;
    if (typeof row.api_key === 'string' && row.api_key.trim().length > 0) {
      hasApiSecret = true;
    }
    const legacyEnv = parseJson<Record<string, unknown>>(row.env_json, {});
    if (legacyEnv && typeof legacyEnv === 'object' && !Array.isArray(legacyEnv)) {
      for (const [envKey, value] of Object.entries(legacyEnv)) {
        if (!isSafeEnvKey(envKey) || value === undefined || value === null || value === '') continue;
        env[envKey] = MASKED_SECRET;
      }
    }
    return { env, envSecretRefs: {}, hasApiSecret };
  }

  private toBaseProvider(row: LocalModelProviderRow): DesktopModelProvider {
    return {
      id: row.id,
      name: row.name,
      base_url: row.base_url || undefined,
      model: row.model || undefined,
      models: parseJson(row.models_json, []),
      thinking: row.thinking || undefined,
      unit_price_in: row.unit_price_in !== null && row.unit_price_in !== undefined ? Number(row.unit_price_in) : undefined,
      unit_price_out: row.unit_price_out !== null && row.unit_price_out !== undefined ? Number(row.unit_price_out) : undefined,
      unit_price_cache: row.unit_price_cache !== null && row.unit_price_cache !== undefined ? Number(row.unit_price_cache) : undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

export function slugifyProviderId(value: string, fallback: string) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

function legacyProviderSecrets(
  row: LocalModelProviderRow,
  env: Record<string, string>,
): ProviderSecretInput[] {
  const slots: ProviderSecretInput[] = [];
  if (typeof row.api_key === 'string' && row.api_key.length > 0 && !isMaskedSecret(row.api_key)) {
    slots.push({
      ref: providerApiKeySecretRef(row.id),
      ownerId: row.id,
      value: row.api_key,
      metadata: { kind: 'api_key' },
    });
  }
  for (const [envKey, value] of Object.entries(env)) {
    if (!isSafeEnvKey(envKey) || value.length === 0 || isMaskedSecret(value)) continue;
    slots.push({
      ref: providerEnvSecretRef(row.id, envKey),
      ownerId: row.id,
      value,
      metadata: { kind: 'env', envKey },
    });
  }
  return slots;
}

function parseLegacyProviderEnv(
  raw: string | null | undefined,
  providerId: string,
): { value: Record<string, string>; shouldScrub: boolean } {
  if (raw === null || raw === undefined) return { value: {}, shouldScrub: false };
  const normalized = String(raw).trim();
  if (!normalized || normalized === '{}') return { value: {}, shouldScrub: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    throw new SecretConfigError(`Legacy provider "${providerId}" environment JSON is invalid.`);
  }
  if (parsed === null) return { value: {}, shouldScrub: true };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SecretConfigError(`Legacy provider "${providerId}" environment must be an object.`);
  }
  const value: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isSafeEnvKey(key)) continue;
    if (entry === undefined || entry === null) value[key] = '';
    else value[key] = typeof entry === 'string' ? entry : String(entry);
  }
  return { value, shouldScrub: true };
}

function envKeyFromDescriptor(descriptor: SecretDescriptor): string | undefined {
  const metadataKey = descriptor.metadata?.envKey;
  if (typeof metadataKey === 'string' && metadataKey.length > 0 && isSafeEnvKey(metadataKey)) {
    return metadataKey;
  }
  const marker = ':env:';
  const markerIndex = descriptor.ref.lastIndexOf(marker);
  if (markerIndex < 0) return undefined;
  const encodedKey = descriptor.ref.slice(markerIndex + marker.length);
  try {
    const decoded = decodeURIComponent(encodedKey);
    return isSafeEnvKey(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function isSafeEnvKey(key: string): boolean {
  return key.length > 0 && key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

function stringOrNull(value: unknown) {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function numberOrNull(value: unknown) {
  return typeof value === 'number' && !Number.isNaN(value) ? value : null;
}
