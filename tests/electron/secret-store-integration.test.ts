import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type {
  DesktopConnectConfig,
  DesktopProjectConfig,
} from '../../packages/contracts/src/desktop.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import {
  configureSqlitePragmas,
  ensureLocalCoreAcpSchema,
} from '../../apps/daemon/src/acp/store/schema.js';
import { LocalCoreController } from '../../apps/daemon/src/runtime/local-core-controller.js';
import { registerProviderHandlers } from '../../apps/daemon/src/runtime/handlers/provider-handler.js';
import { registerRuntimeHandlers } from '../../apps/daemon/src/runtime/handlers/runtime-handler.js';
import type { RouteHandler } from '../../apps/daemon/src/runtime/server-helpers.js';
import {
  SECRET_KEY_ENV,
  SECRET_KEY_FILE_ENV,
} from '../../apps/daemon/src/security/secret-key-provider.js';
import { MASKED_SECRET } from '../../apps/daemon/src/security/secret-redaction.js';
import { SecretNotFoundError } from '../../apps/daemon/src/security/secret-store.js';
import {
  isAgentEnvSecretKey,
  isSensitivePlatformOptionKey,
  providerApiKeySecretRef,
  providerEnvSecretRef,
  runtimeConfigAgentEnvSecretRef,
  runtimeConfigPlatformOptionSecretRef,
  SecretConfigError,
} from '../../apps/daemon/src/security/secret-config-integration.js';

const NOW = '2026-12-20T12:00:00.000Z';

type SecretDbRow = {
  ref: string;
  purpose: string;
  owner_id: string | null;
  version: number;
  key_version: number;
  nonce: Uint8Array | null;
  ciphertext: Uint8Array | null;
  tag: Uint8Array | null;
  metadata_json: string;
  state: string;
};

type CapturedResponse = {
  statusCode: number;
  raw: string;
  body: {
    ok: boolean;
    data?: unknown;
    error?: string;
  };
};

function withTempDir<T>(prefix: string, work: (directory: string) => T | Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => work(directory))
    .finally(() => rmSync(directory, { recursive: true, force: true }));
}

function seedLegacyDatabase(directory: string, input: {
  provider?: {
    id: string;
    name: string;
    api_key: string | null;
    env: Record<string, string>;
  };
  config?: unknown;
}): void {
  const runtimeDir = join(directory, 'runtime');
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(runtimeDir, 'local-core.db'));
  try {
    configureSqlitePragmas(db);
    ensureLocalCoreAcpSchema(db);
    if (input.provider) {
      db.prepare(`
        INSERT INTO model_providers (
          id, name, api_key, base_url, model, models_json, thinking, env_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.provider.id,
        input.provider.name,
        input.provider.api_key,
        'https://legacy.example/v1',
        'legacy-model',
        '[]',
        null,
        JSON.stringify(input.provider.env),
        NOW,
        NOW,
      );
    }
    if (input.config !== undefined) {
      db.prepare(`
        INSERT INTO runtime_config (id, config_json, base_dir, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run('desktop', JSON.stringify(input.config), runtimeDir, NOW, NOW);
    }
  } finally {
    db.close();
  }
}

function readRawProviderRow(directory: string, providerId: string) {
  const db = new DatabaseSync(join(directory, 'runtime', 'local-core.db'));
  try {
    return db.prepare(`
      SELECT id, api_key, env_json
      FROM model_providers
      WHERE id = ?
    `).get(providerId) as { id: string; api_key: string | null; env_json: string } | undefined;
  } finally {
    db.close();
  }
}

function readRawRuntimeConfig(directory: string): { config_json: string } | undefined {
  const db = new DatabaseSync(join(directory, 'runtime', 'local-core.db'));
  try {
    return db.prepare(`
      SELECT config_json
      FROM runtime_config
      WHERE id = 'desktop'
    `).get() as { config_json: string } | undefined;
  } finally {
    db.close();
  }
}

function readRuntimeConfigRowCount(directory: string): number {
  const db = new DatabaseSync(join(directory, 'runtime', 'local-core.db'));
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS total
      FROM runtime_config
      WHERE id = 'desktop'
    `).get() as { total: number };
    return Number(row.total);
  } finally {
    db.close();
  }
}

function readSecretRows(directory: string): SecretDbRow[] {
  const db = new DatabaseSync(join(directory, 'runtime', 'local-core.db'));
  try {
    return db.prepare(`
      SELECT ref, purpose, owner_id, version, key_version, nonce, ciphertext, tag,
             metadata_json, state
      FROM secrets
      ORDER BY ref ASC
    `).all() as unknown as SecretDbRow[];
  } finally {
    db.close();
  }
}

function assertNoPlaintext(value: unknown, secrets: readonly string[]): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `Unexpected plaintext secret in output: ${secret}`);
  }
}

function assertEncryptedRowsExclude(rows: readonly SecretDbRow[], secrets: readonly string[]): void {
  for (const row of rows) {
    const blobs = [row.nonce, row.ciphertext, row.tag]
      .filter((value): value is Uint8Array => Boolean(value))
      .map((value) => Buffer.from(value));
    for (const secret of secrets) {
      const needle = Buffer.from(secret, 'utf8');
      assert.equal(blobs.some((blob) => blob.includes(needle)), false);
      assert.equal(row.metadata_json.includes(secret), false);
    }
  }
}

function projectAgentEnv(project: DesktopProjectConfig | undefined): Record<string, unknown> {
  const options = project?.agent?.options as Record<string, unknown> | undefined;
  const env = options?.env;
  return env && typeof env === 'object' && !Array.isArray(env)
    ? env as Record<string, unknown>
    : {};
}

async function invokeRoute(
  handler: RouteHandler,
  route: Record<string, unknown>,
  body?: unknown,
  path = '/api/local/v1/providers',
): Promise<CapturedResponse> {
  const chunks: Buffer[] = [];
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
  } as unknown as ServerResponse;
  const request = body === undefined
    ? Object.assign(Readable.from([]), { headers: {} })
    : Object.assign(Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]), {
        headers: { 'content-type': 'application/json' },
      });
  await handler(route as never, request as never, response, new URL(`http://127.0.0.1${path}`));
  const raw = Buffer.concat(chunks).toString('utf8');
  return {
    statusCode: response.statusCode,
    raw,
    body: JSON.parse(raw) as CapturedResponse['body'],
  };
}

test('provider credentials are encrypted at rest and public/provider-handler responses stay masked', async () => {
  await withTempDir('agentdock-secret-provider-', async (directory) => {
    const providerId = 'provider-openai-primary';
    const apiKey = 'sk-provider-canary-9c1f2e4b';
    const openAiEnv = 'provider-env-openai-canary-44c7';
    const extraEnv = 'provider-env-extra-canary-a1d9';
    const store = new LocalCoreAcpStore(directory);
    try {
      const created = store.upsertModelProvider({
        id: providerId,
        name: 'OpenAI Primary',
        api_key: apiKey,
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        env: {
          OPENAI_API_KEY: openAiEnv,
          EXTRA_TOKEN: extraEnv,
        },
      });
      assert.equal(created.api_key, apiKey);
      assert.equal(created.env?.OPENAI_API_KEY, openAiEnv);
      assert.equal(created.env?.EXTRA_TOKEN, extraEnv);

      const rawProvider = readRawProviderRow(directory, providerId);
      assert.equal(rawProvider?.api_key, null);
      assert.equal(rawProvider?.env_json, '{}');
      const secretRows = readSecretRows(directory);
      assert.equal(secretRows.length, 3);
      assert.ok(secretRows.every((row) => row.state === 'active'));
      assert.ok(secretRows.every((row) => row.purpose === 'model-provider'));
      assert.ok(secretRows.every((row) => row.owner_id === providerId));
      assert.deepEqual(new Set(secretRows.map((row) => row.ref)), new Set([
        providerApiKeySecretRef(providerId),
        providerEnvSecretRef(providerId, 'OPENAI_API_KEY'),
        providerEnvSecretRef(providerId, 'EXTRA_TOKEN'),
      ]));
      assertEncryptedRowsExclude(secretRows, [apiKey, openAiEnv, extraEnv]);

      const publicProvider = store.getModelProviderPublic(providerId);
      assert.ok(publicProvider);
      assert.equal(publicProvider.api_key, MASKED_SECRET);
      assert.equal(publicProvider.hasSecret, true);
      assert.equal(publicProvider.secretRef, providerApiKeySecretRef(providerId));
      assert.equal(publicProvider.credentialsRedacted, true);
      assert.deepEqual(publicProvider.env, {
        OPENAI_API_KEY: MASKED_SECRET,
        EXTRA_TOKEN: MASKED_SECRET,
      });
      assert.deepEqual(publicProvider.envSecretRefs, {
        OPENAI_API_KEY: providerEnvSecretRef(providerId, 'OPENAI_API_KEY'),
        EXTRA_TOKEN: providerEnvSecretRef(providerId, 'EXTRA_TOKEN'),
      });
      assertNoPlaintext(publicProvider, [apiKey, openAiEnv, extraEnv]);
      assertNoPlaintext(store.listModelProvidersPublic(), [apiKey, openAiEnv, extraEnv]);

      const handlers = new Map<string, RouteHandler>();
      registerProviderHandlers(handlers, store);
      const listResponse = await invokeRoute(handlers.get('providers.list')!, { name: 'providers.list' });
      assert.equal(listResponse.statusCode, 200);
      assertNoPlaintext(listResponse.body, [apiKey, openAiEnv, extraEnv]);
      const listedProvider = (listResponse.body.data as { providers: Array<Record<string, unknown>> }).providers[0];
      assert.equal(listedProvider.api_key, MASKED_SECRET);

      const handlerProviderId = 'provider-handler-created';
      const handlerKey = 'sk-handler-canary-7a2b6c1d';
      const createResponse = await invokeRoute(
        handlers.get('providers.create')!,
        { name: 'providers.create' },
        {
          id: handlerProviderId,
          name: 'Handler Created',
          api_key: handlerKey,
          base_url: 'https://handler.example/v1',
        },
      );
      assert.equal(createResponse.statusCode, 200);
      assertNoPlaintext(createResponse.body, [handlerKey]);
      assert.equal((createResponse.body.data as Record<string, unknown>).api_key, MASKED_SECRET);
      assert.equal(store.getModelProvider(handlerProviderId)?.api_key, handlerKey);

      const updateResponse = await invokeRoute(
        handlers.get('provider.update')!,
        { name: 'provider.update', providerId: handlerProviderId },
        {
          id: handlerProviderId,
          name: 'Handler Renamed',
          api_key: MASKED_SECRET,
          base_url: 'https://handler.example/v1',
        },
      );
      assert.equal(updateResponse.statusCode, 200);
      assertNoPlaintext(updateResponse.body, [handlerKey]);
      assert.equal((updateResponse.body.data as Record<string, unknown>).api_key, MASKED_SECRET);
      assert.equal(store.getModelProvider(handlerProviderId)?.api_key, handlerKey);

      const deleteResponse = await invokeRoute(
        handlers.get('provider.delete')!,
        { name: 'provider.delete', providerId: handlerProviderId },
      );
      assert.equal(deleteResponse.statusCode, 200);
      assert.deepEqual(deleteResponse.body.data, { deleted: true });
      assertNoPlaintext(deleteResponse.body, [handlerKey]);
    } finally {
      store.close();
    }
  });
});

test('startup imports legacy provider and runtime-config plaintext, scrubs storage, and stays idempotent', async () => {
  await withTempDir('agentdock-secret-legacy-', async (directory) => {
    const workspaceId = 'workspace-legacy-01';
    const providerId = 'provider-legacy-01';
    const providerKey = 'legacy-provider-key-6e5c2d';
    const providerEnvValue = 'legacy-provider-env-8a7b1f';
    const platformSecret = 'legacy-platform-app-secret-3f9a';
    const verificationToken = 'legacy-platform-verification-token-1b2c';
    const encryptKey = 'legacy-platform-encrypt-key-9d8e';
    const agentEnvSecret = 'legacy-agent-env-secret-5c4b';
    const legacyConfig = {
      config_version: 1,
      projects: [
        {
          workspace_id: workspaceId,
          name: 'Legacy Workspace',
          agent: {
            type: 'pi',
            options: {
              work_dir: '/tmp/legacy-workspace',
              env: {
                OPENAI_API_KEY: agentEnvSecret,
                API_KEY_ENV: 'REFERENCE_ONLY',
                TOOL_TOKEN_REF: 'REFERENCE_TOKEN',
                NORMAL_SETTING: 'visible-value',
              },
            },
          },
          platforms: [{
            type: 'lark',
            options: {
              instance_id: 'lark-main',
              app_id: 'cli_legacy',
              app_secret: platformSecret,
              verification_token: verificationToken,
              encrypt_key: encryptKey,
              api_key_env: 'LARK_SECRET_ENV',
              normal_option: 'keep-option',
            },
          }],
        },
        {
          workspace_id: 'workspace-legacy-02',
          name: 'No Platforms',
          agent: { type: 'pi', options: { work_dir: '/tmp/legacy-two' } },
        },
        {
          workspace_id: 'workspace-legacy-03',
          name: 'Odd Platforms',
          agent: { type: 'pi', options: { work_dir: '/tmp/legacy-three' } },
          platforms: null,
        },
      ],
    };
    seedLegacyDatabase(directory, {
      provider: {
        id: providerId,
        name: 'Legacy Provider',
        api_key: providerKey,
        env: { OPENAI_API_KEY: providerEnvValue },
      },
      config: legacyConfig,
    });

    const firstStore = new LocalCoreAcpStore(directory);
    try {
      const rawProvider = readRawProviderRow(directory, providerId);
      assert.equal(rawProvider?.api_key, null);
      assert.equal(rawProvider?.env_json, '{}');
      const rawConfig = readRawRuntimeConfig(directory);
      assert.ok(rawConfig);
      assertNoPlaintext(rawConfig.config_json, [
        platformSecret,
        verificationToken,
        encryptKey,
        agentEnvSecret,
      ]);
      const storedConfig = JSON.parse(rawConfig.config_json) as DesktopConnectConfig;
      const storedProject = storedConfig.projects?.[0];
      assert.equal(storedProject?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
      assert.equal(storedProject?.platforms?.[0]?.options?.verification_token, MASKED_SECRET);
      assert.equal(storedProject?.platforms?.[0]?.options?.encrypt_key, MASKED_SECRET);
      assert.equal(storedProject?.platforms?.[0]?.options?.api_key_env, 'LARK_SECRET_ENV');
      assert.equal(storedProject?.platforms?.[0]?.options?.normal_option, 'keep-option');
      assert.equal(projectAgentEnv(storedProject).OPENAI_API_KEY, MASKED_SECRET);
      assert.equal(projectAgentEnv(storedProject).API_KEY_ENV, 'REFERENCE_ONLY');
      assert.equal(projectAgentEnv(storedProject).TOOL_TOKEN_REF, 'REFERENCE_TOKEN');
      assert.equal(projectAgentEnv(storedProject).NORMAL_SETTING, 'visible-value');
      assert.equal(storedConfig.projects?.[1]?.platforms, undefined);
      assert.equal((storedConfig.projects?.[2] as unknown as { platforms: unknown }).platforms, null);

      const expectedRuntimeRefs = [
        runtimeConfigPlatformOptionSecretRef(workspaceId, 'lark', 'lark-main', ['app_secret']),
        runtimeConfigPlatformOptionSecretRef(workspaceId, 'lark', 'lark-main', ['verification_token']),
        runtimeConfigPlatformOptionSecretRef(workspaceId, 'lark', 'lark-main', ['encrypt_key']),
        runtimeConfigAgentEnvSecretRef(workspaceId, 'OPENAI_API_KEY'),
      ];
      const secretRows = readSecretRows(directory);
      const refs = new Set(secretRows.map((row) => row.ref));
      assert.deepEqual(refs, new Set([
        providerApiKeySecretRef(providerId),
        providerEnvSecretRef(providerId, 'OPENAI_API_KEY'),
        ...expectedRuntimeRefs,
      ]));
      assert.equal(secretRows.some((row) => row.ref.includes('api_key_env')), false);
      assert.equal(secretRows.some((row) => row.ref.includes('API_KEY_ENV')), false);
      assert.equal(secretRows.some((row) => row.ref.includes('TOOL_TOKEN_REF')), false);
      assertEncryptedRowsExclude(secretRows, [
        providerKey,
        providerEnvValue,
        platformSecret,
        verificationToken,
        encryptKey,
        agentEnvSecret,
      ]);

      const internalProvider = firstStore.getModelProvider(providerId);
      assert.equal(internalProvider?.api_key, providerKey);
      assert.equal(internalProvider?.env?.OPENAI_API_KEY, providerEnvValue);
      const internalConfig = firstStore.readRuntimeConfig().config;
      const internalProject = internalConfig.projects?.find((project) => project.workspace_id === workspaceId);
      assert.equal(internalProject?.platforms?.[0]?.options?.app_secret, platformSecret);
      assert.equal(internalProject?.platforms?.[0]?.options?.verification_token, verificationToken);
      assert.equal(internalProject?.platforms?.[0]?.options?.encrypt_key, encryptKey);
      assert.equal(internalProject?.platforms?.[0]?.options?.api_key_env, 'LARK_SECRET_ENV');
      assert.equal(projectAgentEnv(internalProject).OPENAI_API_KEY, agentEnvSecret);
      assert.equal(projectAgentEnv(internalProject).API_KEY_ENV, 'REFERENCE_ONLY');

      const publicProvider = firstStore.getModelProviderPublic(providerId);
      assertNoPlaintext(publicProvider, [providerKey, providerEnvValue]);
      assert.equal(publicProvider?.api_key, MASKED_SECRET);
      const publicConfig = firstStore.readRuntimeConfigPublic();
      assertNoPlaintext(publicConfig, [platformSecret, verificationToken, encryptKey, agentEnvSecret]);
      assert.equal(
        publicConfig.config.projects?.[0]?.platforms?.[0]?.options?.app_secret,
        MASKED_SECRET,
      );
    } finally {
      firstStore.close();
    }

    const reopened = new LocalCoreAcpStore(directory);
    try {
      assert.equal(reopened.getModelProvider(providerId)?.api_key, providerKey);
      const internalConfig = reopened.readRuntimeConfig().config;
      assert.equal(
        internalConfig.projects?.[0]?.platforms?.[0]?.options?.app_secret,
        platformSecret,
      );
      assert.equal(readSecretRows(directory).length, 6);
    } finally {
      reopened.close();
    }
  });
});

test('provider masked updates preserve secrets and sessions; explicit clears tombstone and credential changes invalidate sessions', async () => {
  await withTempDir('agentdock-secret-provider-lifecycle-', async (directory) => {
    const providerId = 'provider-lifecycle-01';
    const oldKey = 'provider-old-key-canary-8a1b';
    const newKey = 'provider-new-key-canary-2d3e';
    const recreatedKey = 'provider-recreated-key-canary-6f7a';
    const openAiEnv = 'provider-lifecycle-env-1-4b5c';
    const extraEnv = 'provider-lifecycle-env-2-9e0f';
    const store = new LocalCoreAcpStore(directory);
    try {
      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider',
        base_url: 'https://lifecycle.example/v1',
        api_key: oldKey,
        env: {
          OPENAI_API_KEY: openAiEnv,
          EXTRA_TOKEN: extraEnv,
        },
      });
      const thread = store.createThread('workspace-lifecycle-01', 'Lifecycle Thread', 'pi');
      store.updateThreadSession(thread.id, 'session-lifecycle-01', true, 'hash-old');

      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider Renamed',
        base_url: 'https://lifecycle.example/v1',
        api_key: MASKED_SECRET,
        env: { OPENAI_API_KEY: MASKED_SECRET },
      });
      assert.equal(store.getThreadRow(thread.id)?.acp_session_id, 'session-lifecycle-01');
      let internal = store.getModelProvider(providerId);
      assert.equal(internal?.api_key, oldKey);
      assert.equal(internal?.env?.OPENAI_API_KEY, openAiEnv);
      assert.equal(internal?.env?.EXTRA_TOKEN, undefined);
      const removedEnvRef = providerEnvSecretRef(providerId, 'EXTRA_TOKEN');
      assert.equal(store.secrets.describe(removedEnvRef)?.state, 'deleted');
      assert.throws(() => store.secrets.resolve(removedEnvRef), SecretNotFoundError);
      assert.equal(store.secrets.describe(providerApiKeySecretRef(providerId))?.version, 1);

      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider Same Key',
        base_url: 'https://lifecycle.example/v1',
        api_key: oldKey,
        env: { OPENAI_API_KEY: openAiEnv },
      });
      assert.equal(store.getThreadRow(thread.id)?.acp_session_id, 'session-lifecycle-01');
      assert.equal(store.secrets.describe(providerApiKeySecretRef(providerId))?.version, 1);

      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider New Key',
        base_url: 'https://lifecycle.example/v1',
        api_key: newKey,
        env: { OPENAI_API_KEY: openAiEnv },
      });
      assert.equal(store.getThreadRow(thread.id)?.acp_session_id, null);
      assert.equal(store.getModelProvider(providerId)?.api_key, newKey);
      assert.equal(store.secrets.describe(providerApiKeySecretRef(providerId))?.version, 2);

      store.updateThreadSession(thread.id, 'session-lifecycle-02', true, 'hash-new');
      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider Cleared',
        base_url: 'https://lifecycle.example/v1',
        api_key: '',
        env: { OPENAI_API_KEY: '' },
      });
      assert.equal(store.getThreadRow(thread.id)?.acp_session_id, null);
      internal = store.getModelProvider(providerId);
      assert.equal(internal?.api_key, undefined);
      assert.deepEqual(internal?.env, {});
      const apiKeyRef = providerApiKeySecretRef(providerId);
      const openAiRef = providerEnvSecretRef(providerId, 'OPENAI_API_KEY');
      assert.equal(store.secrets.describe(apiKeyRef)?.state, 'deleted');
      assert.equal(store.secrets.describe(openAiRef)?.state, 'deleted');
      assert.throws(() => store.secrets.resolve(apiKeyRef), SecretNotFoundError);
      const tombstoneRows = readSecretRows(directory).filter((row) =>
        row.ref === apiKeyRef || row.ref === openAiRef,
      );
      assert.equal(tombstoneRows.length, 2);
      assert.ok(tombstoneRows.every((row) =>
        row.state === 'deleted'
        && row.nonce === null
        && row.ciphertext === null
        && row.tag === null,
      ));

      store.upsertModelProvider({
        id: providerId,
        name: 'Lifecycle Provider Recreated',
        base_url: 'https://lifecycle.example/v1',
        api_key: recreatedKey,
      });
      assert.equal(store.getModelProvider(providerId)?.api_key, recreatedKey);
      assert.equal(store.secrets.describe(apiKeyRef)?.state, 'active');
      assert.ok((store.secrets.describe(apiKeyRef)?.version || 0) > 2);
      assert.equal(store.getModelProviderPublic(providerId)?.api_key, MASKED_SECRET);

      store.deleteModelProvider(providerId);
      assert.equal(store.getModelProvider(providerId), undefined);
      assert.equal(store.getModelProviderPublic(providerId), undefined);
      const deletedRefs = readSecretRows(directory).filter((row) => row.owner_id === providerId);
      assert.ok(deletedRefs.length >= 3);
      assert.ok(deletedRefs.every((row) => row.state === 'deleted'));
      assert.ok(deletedRefs.every((row) =>
        row.nonce === null && row.ciphertext === null && row.tag === null,
      ));
    } finally {
      store.close();
    }
  });
});

test('runtime config round-trips real secrets as masks, preserves masked/omitted fields, and clears with empty strings', async () => {
  await withTempDir('agentdock-secret-runtime-', async (directory) => {
    const workspaceId = 'workspace-runtime-01';
    const appSecret = 'runtime-app-secret-canary-1a2b';
    const verificationToken = 'runtime-verification-token-canary-3c4d';
    const encryptKey = 'runtime-encrypt-key-canary-5e6f';
    const agentEnvSecret = 'runtime-agent-env-canary-7a8b';
    const store = new LocalCoreAcpStore(directory);
    try {
      const config: DesktopConnectConfig = {
        config_version: 2,
        projects: [{
          workspace_id: workspaceId,
          name: 'Runtime Workspace',
          agent: {
            type: 'pi',
            options: {
              work_dir: '/tmp/runtime-workspace',
              env: {
                OPENAI_API_KEY: agentEnvSecret,
                API_KEY_ENV: 'REFERENCE_ONLY',
                NORMAL_SETTING: 'visible-value',
              },
            },
          },
          platforms: [{
            type: 'lark',
            options: {
              instance_id: 'lark-main',
              app_id: 'cli_runtime',
              app_secret: appSecret,
              verification_token: verificationToken,
              encrypt_key: encryptKey,
              api_key_env: 'LARK_API_KEY_ENV',
              normal_option: 'keep-option',
            },
          }],
        }],
      };

      const saved = store.saveRuntimeConfig(config);
      assertNoPlaintext(saved, [appSecret, verificationToken, encryptKey, agentEnvSecret]);
      assert.equal(saved.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
      assert.equal(saved.config.projects?.[0]?.platforms?.[0]?.options?.api_key_env, 'LARK_API_KEY_ENV');
      assert.equal(projectAgentEnv(saved.config.projects?.[0]).OPENAI_API_KEY, MASKED_SECRET);
      assert.equal(projectAgentEnv(saved.config.projects?.[0]).API_KEY_ENV, 'REFERENCE_ONLY');
      const rawConfig = readRawRuntimeConfig(directory);
      assert.ok(rawConfig);
      assertNoPlaintext(rawConfig.config_json, [appSecret, verificationToken, encryptKey, agentEnvSecret]);
      assert.ok(rawConfig.config_json.includes(MASKED_SECRET));

      let internal = store.readRuntimeConfig().config;
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.app_secret, appSecret);
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.verification_token, verificationToken);
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.encrypt_key, encryptKey);
      assert.equal(projectAgentEnv(internal.projects?.[0]).OPENAI_API_KEY, agentEnvSecret);

      const appSecretRef = runtimeConfigPlatformOptionSecretRef(
        workspaceId,
        'lark',
        'lark-main',
        ['app_secret'],
      );
      const agentEnvRef = runtimeConfigAgentEnvSecretRef(workspaceId, 'OPENAI_API_KEY');
      const activeRuntimeSecrets = store.secrets.list({
        purpose: 'runtime-config',
        ownerId: workspaceId,
        state: 'active',
      });
      assert.equal(activeRuntimeSecrets.length, 4);
      assert.equal(store.secrets.describe(appSecretRef)?.version, 1);

      const maskedSave = structuredClone(saved);
      maskedSave.config.projects![0]!.name = 'Runtime Workspace Renamed';
      const maskedSaved = store.saveRuntimeConfig(maskedSave.config);
      assertNoPlaintext(maskedSaved, [appSecret, verificationToken, encryptKey, agentEnvSecret]);
      assert.equal(store.secrets.describe(appSecretRef)?.version, 1);
      assert.equal(store.secrets.describe(agentEnvRef)?.version, 1);
      internal = store.readRuntimeConfig().config;
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.app_secret, appSecret);
      assert.equal(projectAgentEnv(internal.projects?.[0]).OPENAI_API_KEY, agentEnvSecret);

      const omittedSave = structuredClone(maskedSaved);
      const omittedProject = omittedSave.config.projects![0]!;
      delete omittedProject.platforms[0]!.options!.app_secret;
      delete projectAgentEnv(omittedProject).OPENAI_API_KEY;
      const afterOmitted = store.saveRuntimeConfig(omittedSave.config);
      assertNoPlaintext(afterOmitted, [appSecret, agentEnvSecret]);
      assert.equal(afterOmitted.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
      assert.equal(projectAgentEnv(afterOmitted.config.projects?.[0]).OPENAI_API_KEY, MASKED_SECRET);
      internal = store.readRuntimeConfig().config;
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.app_secret, appSecret);
      assert.equal(projectAgentEnv(internal.projects?.[0]).OPENAI_API_KEY, agentEnvSecret);
      assert.equal(store.secrets.describe(appSecretRef)?.version, 1);
      assert.equal(store.secrets.describe(agentEnvRef)?.version, 1);

      const clearedSave = structuredClone(afterOmitted);
      clearedSave.config.projects![0]!.platforms[0]!.options!.app_secret = '';
      projectAgentEnv(clearedSave.config.projects![0]!).OPENAI_API_KEY = '';
      const afterClear = store.saveRuntimeConfig(clearedSave.config);
      assert.equal(afterClear.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, '');
      assert.equal(projectAgentEnv(afterClear.config.projects?.[0]).OPENAI_API_KEY, '');
      internal = store.readRuntimeConfig().config;
      assert.equal(internal.projects?.[0]?.platforms?.[0]?.options?.app_secret, '');
      assert.equal(projectAgentEnv(internal.projects?.[0]).OPENAI_API_KEY, '');
      assert.equal(store.secrets.describe(appSecretRef)?.state, 'deleted');
      assert.equal(store.secrets.describe(agentEnvRef)?.state, 'deleted');
      assert.throws(() => store.secrets.resolve(appSecretRef), SecretNotFoundError);
      assert.throws(() => store.secrets.resolve(agentEnvRef), SecretNotFoundError);
      const rawAfterClear = readRawRuntimeConfig(directory);
      assert.ok(rawAfterClear);
      assertNoPlaintext(rawAfterClear.config_json, [appSecret, agentEnvSecret]);
      assert.equal(rawAfterClear.config_json.includes('"app_secret":""'), true);
    } finally {
      store.close();
    }
  });
});

test('runtime status and public runtime-config HTTP responses never expose secrets', async () => {
  await withTempDir('agentdock-secret-status-', async (directory) => {
    const store = new LocalCoreAcpStore(directory);
    try {
      const controller = new LocalCoreController(directory, {
        state: {
          getSettings: () => ({
            binaryPath: '',
            autoStartService: true,
            defaultProject: '',
            managementPort: 0,
            managementToken: '',
            bridgePort: 0,
            bridgeToken: '',
            bridgePath: '',
            plugins: {},
          }),
          getLogs: () => [],
          getLogEntries: () => [],
          pushLog: () => {},
        },
        store,
        kernel: {
          context: {
            bus: { on: () => () => {} },
          },
          diagnostics: {
            snapshot: async () => ({
              pluginCount: 0,
              enabledPluginCount: 0,
              plugins: [],
            }),
          },
        },
        costService: {},
        knowledgeProvider: {},
        workspaceRouter: {},
        channelRuntimes: [],
        scheduledJobs: {},
        start: async () => {},
        stop: async () => {},
      } as never);
      assert.equal(readRuntimeConfigRowCount(directory), 0);
      await controller.store.readRuntimeConfigPublic();
      assert.equal(readRuntimeConfigRowCount(directory), 0);

      const appSecret = 'status-platform-secret-canary-1f2e';
      const agentSecret = 'status-agent-secret-canary-3d4c';
      const config: DesktopConnectConfig = {
        config_version: 2,
        projects: [{
          workspace_id: 'workspace-status-01',
          name: 'Status Workspace',
          agent: {
            type: 'pi',
            options: {
              work_dir: '/tmp/status-workspace',
              env: { OPENAI_API_KEY: agentSecret },
            },
          },
          platforms: [{
            type: 'lark',
            options: {
              instance_id: 'lark-status',
              app_id: 'cli_status',
              app_secret: appSecret,
            },
          }],
        }],
      };
      const saved = await controller.saveRuntimeConfig(config);
      assertNoPlaintext(saved, [appSecret, agentSecret]);
      assert.equal(saved.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
      const status = await controller.getRuntimeStatus();
      assertNoPlaintext(status, [appSecret, agentSecret]);
      assert.equal(status.runtimeConfig.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
      assert.equal(projectAgentEnv(status.runtimeConfig.config.projects?.[0]).OPENAI_API_KEY, MASKED_SECRET);
      const internal = await controller.readRuntimeConfig();
      assert.equal(internal.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, appSecret);
      assert.equal(projectAgentEnv(internal.config.projects?.[0]).OPENAI_API_KEY, agentSecret);

      const handlers = new Map<string, RouteHandler>();
      registerRuntimeHandlers(handlers, controller, controller.errorReporter, () => {});
      const readResponse = await invokeRoute(
        handlers.get('runtime.runtime-config.read')!,
        { name: 'runtime.runtime-config.read' },
        undefined,
        '/api/local/v1/runtime/runtime-config',
      );
      assert.equal(readResponse.statusCode, 200);
      assert.equal(readResponse.body.ok, true);
      assertNoPlaintext(readResponse.body, [appSecret, agentSecret]);
      const publicState = readResponse.body.data as {
        config: DesktopConnectConfig;
      };
      assert.equal(publicState.config.projects?.[0]?.platforms?.[0]?.options?.app_secret, MASKED_SECRET);
    } finally {
      store.close();
    }
  });
});

test('invalid secret key fails closed before migrating legacy plaintext', async () => {
  await withTempDir('agentdock-secret-badkey-', async (directory) => {
    const providerId = 'provider-badkey-01';
    const providerKey = 'badkey-provider-secret-canary-7e6d';
    const platformSecret = 'badkey-platform-secret-canary-2f1e';
    seedLegacyDatabase(directory, {
      provider: {
        id: providerId,
        name: 'Bad Key Provider',
        api_key: providerKey,
        env: {},
      },
      config: {
        config_version: 2,
        projects: [{
          workspace_id: 'workspace-badkey-01',
          name: 'Bad Key Workspace',
          agent: { type: 'pi', options: {} },
          platforms: [{
            type: 'lark',
            options: { instance_id: 'badkey-lark', app_secret: platformSecret },
          }],
        }],
      },
    });
    const previousKey = process.env[SECRET_KEY_ENV];
    const previousKeyFile = process.env[SECRET_KEY_FILE_ENV];
    delete process.env[SECRET_KEY_FILE_ENV];
    process.env[SECRET_KEY_ENV] = 'invalid-key-value-that-must-not-leak';
    let thrown: unknown;
    try {
      new LocalCoreAcpStore(directory);
    } catch (error) {
      thrown = error;
    } finally {
      if (previousKey === undefined) delete process.env[SECRET_KEY_ENV];
      else process.env[SECRET_KEY_ENV] = previousKey;
      if (previousKeyFile === undefined) delete process.env[SECRET_KEY_FILE_ENV];
      else process.env[SECRET_KEY_FILE_ENV] = previousKeyFile;
    }
    assert.ok(thrown instanceof Error);
    assert.equal(thrown.name, 'SecretKeyError');
    assert.equal(thrown.message.includes('invalid-key-value-that-must-not-leak'), false);
    assert.equal(readRawProviderRow(directory, providerId)?.api_key, providerKey);
    const rawConfig = readRawRuntimeConfig(directory);
    assert.ok(rawConfig?.config_json.includes(platformSecret));
  });
});

test('conflicting legacy provider plaintext fails closed and remains untouched', async () => {
  await withTempDir('agentdock-secret-conflict-', async (directory) => {
    const providerId = 'provider-conflict-01';
    const originalKey = 'conflict-original-secret-canary-5a4b';
    const conflictingKey = 'conflict-new-legacy-secret-canary-3c2d';
    seedLegacyDatabase(directory, {
      provider: {
        id: providerId,
        name: 'Conflict Provider',
        api_key: originalKey,
        env: {},
      },
    });
    const initial = new LocalCoreAcpStore(directory);
    initial.close();

    const db = new DatabaseSync(join(directory, 'runtime', 'local-core.db'));
    try {
      db.prepare('UPDATE model_providers SET api_key = ? WHERE id = ?').run(conflictingKey, providerId);
    } finally {
      db.close();
    }

    let thrown: unknown;
    try {
      new LocalCoreAcpStore(directory);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof SecretConfigError);
    assert.equal(thrown.message.includes(conflictingKey), false);
    assert.equal(readRawProviderRow(directory, providerId)?.api_key, conflictingKey);
    const rows = readSecretRows(directory).filter((row) => row.owner_id === providerId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.state, 'active');
  });
});

test('secret config key classification covers variants and excludes reference-only keys', () => {
  for (const key of [
    'app_secret',
    'AppSecret',
    'encrypt-key',
    'verificationToken',
    'TOKEN',
    'proxy_password',
    'api_key',
    'secret',
    'password',
    'access_token',
    'clientSecret',
  ]) {
    assert.equal(isSensitivePlatformOptionKey(key), true, key);
  }
  for (const key of [
    'api_key_env',
    'apiKeyEnv',
    'api_key_ref',
    'token_url',
    'max_tokens',
    'app_id',
    'instance_id',
    'normal_option',
  ]) {
    assert.equal(isSensitivePlatformOptionKey(key), false, key);
  }
  for (const key of [
    'OPENAI_API_KEY',
    'LARK_APP_SECRET',
    'DATABASE_PASSWORD',
    'GITHUB_TOKEN',
    'AWS_CREDENTIALS',
    'apiKey',
    'KEY',
  ]) {
    assert.equal(isAgentEnvSecretKey(key), true, key);
  }
  for (const key of [
    'API_KEY_ENV',
    'api_key_env',
    'TOKEN_REF',
    'LARK_APP_SECRET_REF',
    'BASE_URL',
    'NORMAL_SETTING',
    'API_KEY_PATH',
  ]) {
    assert.equal(isAgentEnvSecretKey(key), false, key);
  }
  assert.equal(
    providerEnvSecretRef('provider-alpha', 'OPENAI_API_KEY'),
    'provider:provider-alpha:env:OPENAI_API_KEY',
  );
});
