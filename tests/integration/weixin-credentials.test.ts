import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { SecretStoreRepository } from '../../apps/daemon/src/acp/store/secret-store-repository.js';
import {
  getWeixinCredentialRef,
  getWeixinCredentialsPath,
  WEIXIN_CREDENTIAL_SECRET_PURPOSE,
  WeixinCredentialManager,
} from '../../apps/daemon/src/channel/weixin/credentials.js';
import {
  collectWeixinWorkspaceBindings,
  migrateWeixinLegacyCredentials,
} from '../../apps/daemon/src/channel/weixin/config.js';
import { LocalCoreWeixinGateway } from '../../apps/daemon/src/channel/weixin/local-core-weixin-gateway.js';
import type {
  WeixinCredentialContext,
  WeixinCredentials,
} from '../../apps/daemon/src/channel/weixin/types.js';
import { SecretKeyProvider } from '../../apps/daemon/src/security/secret-key-provider.js';
import { SecretStore } from '../../apps/daemon/src/security/secret-store.js';

const TEST_KEY = Buffer.alloc(32, 0x5a);
const TOKEN_CANARY = 'weixin-token-canary-3d1b7f9a2c6e';
const ROTATED_TOKEN_CANARY = 'weixin-token-rotated-74c2a9e5b1d8';

const SECRETS_DDL = `
  CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY,
    ref TEXT NOT NULL UNIQUE,
    purpose TEXT NOT NULL,
    owner_id TEXT,
    version INTEGER NOT NULL,
    key_version INTEGER NOT NULL,
    nonce BLOB,
    ciphertext BLOB,
    tag BLOB,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_secrets_purpose_owner ON secrets (purpose, owner_id);
`;

type SecretRow = {
  ref: string;
  purpose: string;
  owner_id: string | null;
  version: number;
  ciphertext: Uint8Array | null;
  metadata_json: string;
};

function createSecretStoreFixture(key: Buffer | string = TEST_KEY) {
  const db = new DatabaseSync(':memory:');
  db.exec(SECRETS_DDL);
  const keyProvider = new SecretKeyProvider({ key, env: {} });
  const repository = new SecretStoreRepository(db);
  const secretStore = new SecretStore(repository, keyProvider);
  return {
    db,
    secretStore,
    row(ref: string): SecretRow | undefined {
      return db.prepare(
        'SELECT ref, purpose, owner_id, version, ciphertext, metadata_json FROM secrets WHERE ref = ?',
      ).get(ref) as unknown as SecretRow | undefined;
    },
    allRows(): SecretRow[] {
      return db.prepare(
        'SELECT ref, purpose, owner_id, version, ciphertext, metadata_json FROM secrets ORDER BY ref',
      ).all() as unknown as SecretRow[];
    },
    close() {
      db.close();
    },
  };
}

function writeLegacyCredentials(
  context: WeixinCredentialContext,
  credentials: unknown,
  mode = 0o600,
): string {
  const filePath = getWeixinCredentialsPath(
    context.workspaceId,
    context.stateDir,
    context.instanceId,
  );
  writeFileSync(filePath, typeof credentials === 'string' ? credentials : JSON.stringify(credentials), {
    mode,
  });
  if (process.platform !== 'win32') chmodSync(filePath, mode);
  return filePath;
}

function listFilesRecursively(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursively(absolute, relative));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

function assertDirectoryDoesNotContainCanary(directory: string, token: string): void {
  for (const relative of listFilesRecursively(directory)) {
    const content = readFileSync(join(directory, relative));
    assert.equal(content.includes(Buffer.from(token)), false, `plaintext token leaked in ${relative}`);
  }
}

function createGatewayStoreStub() {
  return {
    expirePendingPairings: () => {},
    listPendingPairings: () => [],
    listPairingRequests: () => [],
    listAuthorizedUsers: () => [],
    getAuthorizedUser: () => undefined,
    getPlatformThreadBinding: () => undefined,
    getLatestRunForThread: () => null,
  };
}

function mockConfirmedQrFetch(
  requests: Array<{ url: string; headers: Headers }>,
  token: string,
): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url.includes('/get_qrcode_status')) {
      return new Response(JSON.stringify({
        status: 'confirmed',
        bot_token: token,
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_bot_id: 'bot-canary-1',
        ilink_user_id: 'user-canary-1',
        user_name: 'WeChat Tester',
        user_id: 'user-canary-1',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }) as typeof fetch;
}

test('weixin legacy credentials import into encrypted SecretStore and scrub plaintext', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-import-'));
  const fixture = createSecretStoreFixture();
  const logs: string[] = [];
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const legacyPath = writeLegacyCredentials(context, {
      token: TOKEN_CANARY,
      baseUrl: 'https://ilinkai.weixin.qq.com',
      botId: 'bot-canary-1',
      userId: 'user-canary-1',
      savedAt: '2026-12-20T01:02:03.000Z',
    });
    const manager = new WeixinCredentialManager({
      secretStore: fixture.secretStore,
      log: (message) => logs.push(message),
    });

    const result = manager.importLegacy(context);

    const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);
    assert.equal(ref, 'channel:weixin:workspace-alpha:wx-main:credentials');
    assert.deepEqual(result, { status: 'imported', ref });
    assert.equal(existsSync(legacyPath), false);
    assert.deepEqual(listFilesRecursively(stateDir), []);

    const descriptor = fixture.secretStore.describe(ref);
    assert.equal(descriptor?.purpose, WEIXIN_CREDENTIAL_SECRET_PURPOSE);
    assert.equal(descriptor?.ownerId, 'workspace-alpha');
    assert.equal(descriptor?.hasSecret, true);
    assert.equal(descriptor?.state, 'active');

    const stored = JSON.parse(fixture.secretStore.resolve(ref).value) as WeixinCredentials;
    assert.equal(stored.token, TOKEN_CANARY);
    assert.equal(stored.botId, 'bot-canary-1');
    assert.equal(stored.savedAt, '2026-12-20T01:02:03.000Z');

    const row = fixture.row(ref);
    assert.ok(row);
    assert.equal(Buffer.from(row.ciphertext ?? []).includes(Buffer.from(TOKEN_CANARY)), false);
    assert.equal(row.metadata_json.includes(TOKEN_CANARY), false);
    assert.equal(row.metadata_json.includes('bot-canary-1'), false);
    assert.equal(JSON.stringify(result).includes(TOKEN_CANARY), false);
    assert.equal(logs.join('\n').includes(TOKEN_CANARY), false);
  } finally {
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin legacy migration is idempotent across restarts and reconciles leftover files', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-idempotent-'));
  const fixture = createSecretStoreFixture();
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const credentials = { token: TOKEN_CANARY, botId: 'bot-canary-1' };
    const legacyPath = writeLegacyCredentials(context, credentials);
    const first = new WeixinCredentialManager({ secretStore: fixture.secretStore });
    const second = new WeixinCredentialManager({ secretStore: fixture.secretStore });
    const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);

    assert.deepEqual(first.importLegacy(context), { status: 'imported', ref });
    assert.deepEqual(second.importLegacy(context), { status: 'already-migrated', ref });
    assert.equal(fixture.secretStore.describe(ref)?.version, 1);

    writeLegacyCredentials(context, credentials);
    assert.deepEqual(second.importLegacy(context), { status: 'already-migrated', ref });
    assert.equal(existsSync(legacyPath), false);
    assert.equal(fixture.secretStore.describe(ref)?.version, 1);
    assert.equal(fixture.allRows().length, 1);

    writeLegacyCredentials(context, { token: ROTATED_TOKEN_CANARY, botId: 'bot-other' });
    assert.deepEqual(second.importLegacy(context), {
      status: 'failed',
      ref,
      reason: 'legacy_conflict',
    });
    assert.equal(existsSync(legacyPath), true);
    assert.equal(JSON.parse(fixture.secretStore.resolve(ref).value).token, TOKEN_CANARY);
  } finally {
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin legacy migration preserves files and leaks no token on invalid JSON, permissions, or key', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-failures-'));
  const fixture = createSecretStoreFixture();
  const logs: string[] = [];
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);
    const manager = new WeixinCredentialManager({
      secretStore: fixture.secretStore,
      log: (message) => logs.push(message),
    });

    const malformedPath = writeLegacyCredentials(context, `{"token":"${TOKEN_CANARY}"`);
    const malformedContent = readFileSync(malformedPath);
    assert.deepEqual(manager.importLegacy(context), {
      status: 'failed',
      ref,
      reason: 'malformed_json',
    });
    assert.equal(existsSync(malformedPath), true);
    assert.deepEqual(readFileSync(malformedPath), malformedContent);
    assert.equal(fixture.allRows().length, 0);

    rmSync(malformedPath);
    if (process.platform !== 'win32') {
      const unsafePath = writeLegacyCredentials(context, { token: TOKEN_CANARY }, 0o644);
      const unsafeContent = readFileSync(unsafePath);
      assert.deepEqual(manager.importLegacy(context), {
        status: 'failed',
        ref,
        reason: 'unsafe_permissions',
      });
      assert.equal(existsSync(unsafePath), true);
      assert.deepEqual(readFileSync(unsafePath), unsafeContent);
      assert.equal(statSync(unsafePath).mode & 0o777, 0o644);
      assert.equal(fixture.allRows().length, 0);

      rmSync(unsafePath);
      const targetPath = join(stateDir, 'symlink-target.json');
      writeFileSync(targetPath, JSON.stringify({ token: TOKEN_CANARY }), { mode: 0o600 });
      chmodSync(targetPath, 0o600);
      const legacyPath = getWeixinCredentialsPath(
        context.workspaceId,
        context.stateDir,
        context.instanceId,
      );
      symlinkSync(targetPath, legacyPath);
      assert.deepEqual(manager.importLegacy(context), {
        status: 'failed',
        ref,
        reason: 'unsafe_path',
      });
      assert.equal(existsSync(legacyPath), true);
      assert.equal(readFileSync(legacyPath, 'utf8'), JSON.stringify({ token: TOKEN_CANARY }));
      assert.equal(fixture.allRows().length, 0);
      rmSync(legacyPath);
      rmSync(targetPath);
    }

    const keyFailurePath = writeLegacyCredentials(context, { token: TOKEN_CANARY });
    const keyFailureContent = readFileSync(keyFailurePath);
    const brokenFixture = createSecretStoreFixture('invalid-secret-key');
    try {
      const brokenManager = new WeixinCredentialManager({
        secretStore: brokenFixture.secretStore,
        log: (message) => logs.push(message),
      });
      assert.deepEqual(brokenManager.importLegacy(context), {
        status: 'failed',
        ref,
        reason: 'secret_store_error',
      });
      assert.equal(existsSync(keyFailurePath), true);
      assert.deepEqual(readFileSync(keyFailurePath), keyFailureContent);
      assert.equal(brokenFixture.allRows().length, 0);
    } finally {
      brokenFixture.close();
    }

    assert.equal(JSON.stringify(logs).includes(TOKEN_CANARY), false);
  } finally {
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin legacy migration preserves plaintext when existing ciphertext is corrupt', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-corrupt-store-'));
  const fixture = createSecretStoreFixture();
  const logs: string[] = [];
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);
    fixture.secretStore.create({
      ref,
      purpose: WEIXIN_CREDENTIAL_SECRET_PURPOSE,
      ownerId: context.workspaceId,
      value: JSON.stringify({
        token: TOKEN_CANARY,
        botId: 'bot-canary-1',
        savedAt: '2026-12-20T01:02:03.000Z',
      }),
    });
    fixture.db.prepare('UPDATE secrets SET ciphertext = ? WHERE ref = ?').run(
      Buffer.alloc(32, 0),
      ref,
    );
    const legacyPath = writeLegacyCredentials(context, {
      token: TOKEN_CANARY,
      botId: 'bot-canary-1',
      savedAt: '2026-12-20T01:02:03.000Z',
    });
    const legacyContent = readFileSync(legacyPath);
    const manager = new WeixinCredentialManager({
      secretStore: fixture.secretStore,
      log: (message) => logs.push(message),
    });

    assert.deepEqual(manager.importLegacy(context), {
      status: 'failed',
      ref,
      reason: 'secret_store_error',
    });
    assert.equal(existsSync(legacyPath), true);
    assert.deepEqual(readFileSync(legacyPath), legacyContent);
    assert.equal(JSON.stringify(logs).includes(TOKEN_CANARY), false);
  } finally {
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin bootstrap migration uses configured instances without overriding configured token', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-bootstrap-'));
  const fixture = createSecretStoreFixture();
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const legacyPath = writeLegacyCredentials(context, {
      token: TOKEN_CANARY,
      botId: 'bot-canary-1',
    });
    const config = {
      projects: [{
        name: context.workspaceId,
        agent: { type: 'localcore-acp', providers: [] },
        platforms: [{
          type: 'weixin',
          options: {
            instance_id: context.instanceId,
            state_dir: stateDir,
            token: ROTATED_TOKEN_CANARY,
          },
        }],
      }],
    } as any;

    assert.deepEqual(migrateWeixinLegacyCredentials(config, fixture.secretStore), [{
      status: 'imported',
      ref: getWeixinCredentialRef(context.workspaceId, context.instanceId),
    }]);
    assert.equal(existsSync(legacyPath), false);

    const manager = new WeixinCredentialManager({ secretStore: fixture.secretStore });
    const [binding] = collectWeixinWorkspaceBindings(config, manager.resolve.bind(manager));
    assert.equal(binding?.token, ROTATED_TOKEN_CANARY);
    assert.equal(
      JSON.parse(fixture.secretStore.resolve(getWeixinCredentialRef(context.workspaceId, context.instanceId)).value).token,
      TOKEN_CANARY,
    );
  } finally {
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin legacy migration integrates with LocalCoreAcpStore.secrets', async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'weixin-credential-real-store-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-real-store-files-'));
  const store = new LocalCoreAcpStore(userDataPath);
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const legacyPath = writeLegacyCredentials(context, {
      token: TOKEN_CANARY,
      botId: 'bot-canary-1',
    });
    const config = {
      projects: [{
        name: context.workspaceId,
        agent: { type: 'localcore-acp', providers: [] },
        platforms: [{
          type: 'weixin',
          options: {
            instance_id: context.instanceId,
            state_dir: stateDir,
          },
        }],
      }],
    } as any;
    const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);

    assert.deepEqual(migrateWeixinLegacyCredentials(config, store.secrets), [{
      status: 'imported',
      ref,
    }]);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(JSON.parse(store.secrets.resolve(ref).value).token, TOKEN_CANARY);

    const gateway = new LocalCoreWeixinGateway({
      store,
      readConfig: async () => config,
      getWorkspaceRouter: () => ({} as any),
      eventBus: { emit: () => {}, on: () => () => {} } as any,
    });
    const binding = await (gateway as any).getBinding(context.workspaceId, context.instanceId);
    assert.equal(binding.token, TOKEN_CANARY);
  } finally {
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin gateway binding resolution migrates legacy credentials from its SecretStore', async () => {
  const originalFetch = globalThis.fetch;
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-gateway-import-'));
  const fixture = createSecretStoreFixture();
  const requests: Array<{ url: string; headers: Headers }> = [];
  const logs: string[] = [];
  try {
    const context: WeixinCredentialContext = {
      workspaceId: 'workspace-alpha',
      instanceId: 'wx-main',
      stateDir,
    };
    const legacyPath = writeLegacyCredentials(context, {
      token: TOKEN_CANARY,
      botId: 'bot-canary-1',
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }) as typeof fetch;

    const gateway = new LocalCoreWeixinGateway({
      store: createGatewayStoreStub() as any,
      readConfig: async () => ({
        projects: [{
          name: context.workspaceId,
          agent: { type: 'localcore-acp', providers: [] },
          platforms: [{
            type: 'weixin',
            options: {
              instance_id: context.instanceId,
              state_dir: stateDir,
              base_url: 'https://weixin.example',
            },
          }],
        }],
      }) as any,
      getWorkspaceRouter: () => ({} as any),
      eventBus: { emit: () => {}, on: () => () => {} } as any,
      secretStore: fixture.secretStore,
      log: (message) => logs.push(message),
    });

    try {
      await gateway.refreshBindings();
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.equal(existsSync(legacyPath), false);
      const ref = getWeixinCredentialRef(context.workspaceId, context.instanceId);
      assert.equal(JSON.parse(fixture.secretStore.resolve(ref).value).token, TOKEN_CANARY);
      assert.equal(gateway.getStatus(context.workspaceId, context.instanceId).connected, true);
      const poll = requests.find((request) => request.url.endsWith('/ilink/bot/getupdates'));
      assert.equal(poll?.headers.get('Authorization'), `Bearer ${TOKEN_CANARY}`);
      assert.equal(logs.join('\n').includes(TOKEN_CANARY), false);
      assertDirectoryDoesNotContainCanary(stateDir, TOKEN_CANARY);
    } finally {
      await gateway.stop();
    }
  } finally {
    globalThis.fetch = originalFetch;
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin QR confirmation persists directly to SecretStore without legacy plaintext', async () => {
  const originalFetch = globalThis.fetch;
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-qr-'));
  const fixture = createSecretStoreFixture();
  const requests: Array<{ url: string; headers: Headers }> = [];
  const logs: string[] = [];
  try {
    mockConfirmedQrFetch(requests, TOKEN_CANARY);
    const gateway = new LocalCoreWeixinGateway({
      store: { ...createGatewayStoreStub(), secrets: fixture.secretStore } as any,
      readConfig: async () => ({
        projects: [{
          name: 'workspace-alpha',
          agent: { type: 'localcore-acp', providers: [] },
          platforms: [{
            type: 'weixin',
            options: {
              instance_id: 'wx-main',
              state_dir: stateDir,
              base_url: 'https://weixin.example',
            },
          }],
        }],
      }) as any,
      getWorkspaceRouter: () => ({} as any),
      eventBus: { emit: () => {}, on: () => () => {} } as any,
      log: (message) => logs.push(message),
    });

    try {
      const result = await gateway.checkQrCodeStatus('workspace-alpha', 'ticket-canary', 'wx-main');
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.equal(result.status, 'confirmed');
      assert.equal(result.userName, 'WeChat Tester');
      assert.equal(JSON.stringify(result).includes(TOKEN_CANARY), false);
      const legacyPath = getWeixinCredentialsPath('workspace-alpha', stateDir, 'wx-main');
      assert.equal(existsSync(legacyPath), false);
      assert.deepEqual(listFilesRecursively(stateDir), []);
      assertDirectoryDoesNotContainCanary(stateDir, TOKEN_CANARY);

      const ref = getWeixinCredentialRef('workspace-alpha', 'wx-main');
      const stored = JSON.parse(fixture.secretStore.resolve(ref).value) as WeixinCredentials;
      assert.equal(stored.token, TOKEN_CANARY);
      assert.equal(stored.botId, 'bot-canary-1');
      const row = fixture.row(ref);
      assert.equal(Buffer.from(row?.ciphertext ?? []).includes(Buffer.from(TOKEN_CANARY)), false);
      assert.equal((row?.metadata_json || '').includes(TOKEN_CANARY), false);

      const poll = requests.find((request) => request.url.endsWith('/ilink/bot/getupdates'));
      assert.equal(poll?.headers.get('Authorization'), `Bearer ${TOKEN_CANARY}`);
      assert.equal(logs.join('\n').includes(TOKEN_CANARY), false);
    } finally {
      await gateway.stop();
    }
  } finally {
    globalThis.fetch = originalFetch;
    fixture.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin QR confirmation fails closed without legacy plaintext when direct persistence fails', async () => {
  const originalFetch = globalThis.fetch;
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-qr-failure-'));
  const requests: Array<{ url: string; headers: Headers }> = [];
  const logs: string[] = [];
  try {
    mockConfirmedQrFetch(requests, TOKEN_CANARY);
    const gateway = new LocalCoreWeixinGateway({
      store: createGatewayStoreStub() as any,
      readConfig: async () => ({
        projects: [{
          name: 'workspace-alpha',
          agent: { type: 'localcore-acp', providers: [] },
          platforms: [{
            type: 'weixin',
            options: {
              instance_id: 'wx-main',
              state_dir: stateDir,
              base_url: 'https://weixin.example',
            },
          }],
        }],
      }) as any,
      getWorkspaceRouter: () => ({} as any),
      eventBus: { emit: () => {}, on: () => () => {} } as any,
      persistQrCredentials: async () => {
        throw new Error(`persistence failed for ${TOKEN_CANARY}`);
      },
      log: (message) => logs.push(message),
    });

    try {
      await assert.rejects(
        () => gateway.checkQrCodeStatus('workspace-alpha', 'ticket-canary', 'wx-main'),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, 'WeChat credentials could not be persisted.');
          assert.equal(error.message.includes(TOKEN_CANARY), false);
          return true;
        },
      );
      assert.equal(existsSync(getWeixinCredentialsPath('workspace-alpha', stateDir, 'wx-main')), false);
      assert.deepEqual(listFilesRecursively(stateDir), []);
      assert.equal(logs.join('\n').includes(TOKEN_CANARY), false);
    } finally {
      await gateway.stop();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('weixin QR confirmation uses the daemon persistence callback without writing legacy files', async () => {
  const originalFetch = globalThis.fetch;
  const stateDir = mkdtempSync(join(tmpdir(), 'weixin-credential-qr-callback-'));
  const requests: Array<{ url: string; headers: Headers }> = [];
  const persisted: Array<{ workspaceId: string; instanceId: string; token: string }> = [];
  let currentCredentials: WeixinCredentials | null = null;
  try {
    mockConfirmedQrFetch(requests, ROTATED_TOKEN_CANARY);
    const legacyPath = writeLegacyCredentials(
      { workspaceId: 'workspace-alpha', instanceId: 'wx-main', stateDir },
      { token: 'stale-weixin-token-5a0e3f7c' },
    );
    const gateway = new LocalCoreWeixinGateway({
      store: createGatewayStoreStub() as any,
      readConfig: async () => ({
        projects: [{
          name: 'workspace-alpha',
          agent: { type: 'localcore-acp', providers: [] },
          platforms: [{
            type: 'weixin',
            options: {
              instance_id: 'wx-main',
              state_dir: stateDir,
              base_url: 'https://weixin.example',
            },
          }],
        }],
      }) as any,
      getWorkspaceRouter: () => ({} as any),
      eventBus: { emit: () => {}, on: () => () => {} } as any,
      credentialResolver: () => currentCredentials,
      persistQrCredentials: async (input) => {
        currentCredentials = input.credentials;
        persisted.push({
          workspaceId: input.workspaceId,
          instanceId: input.instanceId,
          token: input.credentials.token,
        });
      },
    });

    try {
      const result = await gateway.checkQrCodeStatus('workspace-alpha', 'ticket-canary', 'wx-main');
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.equal(result.status, 'confirmed');
      assert.deepEqual(persisted, [{
        workspaceId: 'workspace-alpha',
        instanceId: 'wx-main',
        token: ROTATED_TOKEN_CANARY,
      }]);
      assert.equal(existsSync(legacyPath), false);
      assert.deepEqual(listFilesRecursively(stateDir), []);
      const poll = requests.find((request) => request.url.endsWith('/ilink/bot/getupdates'));
      assert.equal(poll?.headers.get('Authorization'), `Bearer ${ROTATED_TOKEN_CANARY}`);
    } finally {
      await gateway.stop();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(stateDir, { recursive: true, force: true });
  }
});
