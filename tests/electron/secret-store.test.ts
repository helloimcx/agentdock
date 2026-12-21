import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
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

import { SecretStoreRepository } from '../../apps/daemon/src/acp/store/secret-store-repository.js';
import {
  buildSecretAad,
  decryptSecret,
  encryptSecret,
  SecretDecryptionError,
  SECRET_CRYPTO_SCHEMA_VERSION,
} from '../../apps/daemon/src/security/secret-crypto.js';
import {
  decodeSecretKey,
  SECRET_KEY_FILE_ENV,
  SECRET_KEY_ENV,
  SecretKeyError,
  SecretKeyProvider,
} from '../../apps/daemon/src/security/secret-key-provider.js';
import {
  isMaskedSecret,
  MASKED_SECRET,
  maskSecret,
  redactSecretsInText,
} from '../../apps/daemon/src/security/secret-redaction.js';
import {
  SecretAlreadyExistsError,
  SecretNotFoundError,
  SecretStore,
  SecretValidationError,
  SecretVersionConflict,
} from '../../apps/daemon/src/security/secret-store.js';

const TEST_KEY = Buffer.alloc(32, 0x5a);
const TEST_KEY_HEX = TEST_KEY.toString('hex');
const CANARY = 'canary-secret-value-7f3d8a91';
const UPDATED_CANARY = 'updated-canary-secret-a42e91';
const SECRET_ID = 'secret:0f4bca3e-6a8e-4c93-9d53-2bc3a6f11d20';
const OTHER_SECRET_ID = 'secret:1e79b3aa-4e10-4d1e-9e28-c0a0f7f4b9af';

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

type SecretDbRow = {
  id: string;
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
  created_at: string;
  updated_at: string;
};

function createFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(SECRETS_DDL);
  const keyProvider = new SecretKeyProvider({ key: TEST_KEY, env: {} });
  const repository = new SecretStoreRepository(db);
  const store = new SecretStore(repository, keyProvider);
  return {
    db,
    keyProvider,
    repository,
    store,
    row(ref: string): SecretDbRow {
      return db.prepare(`
        SELECT id, ref, purpose, owner_id, version, key_version, nonce, ciphertext, tag,
               metadata_json, state, created_at, updated_at
        FROM secrets
        WHERE ref = ?
      `).get(ref) as unknown as SecretDbRow;
    },
    close() {
      db.close();
    },
  };
}

function flipFirstByte(value: Uint8Array | null): Buffer {
  assert.ok(value);
  const copy = Buffer.from(value);
  copy[0] ^= 0x7f;
  return copy;
}

function bytesEqual(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (!left || !right) return false;
  return Buffer.from(left).equals(Buffer.from(right));
}

function captureError(work: () => void): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  assert.fail('Expected an error to be thrown.');
}

test('SecretStore creates, resolves, updates, and rotates values with fresh nonces', () => {
  const fixture = createFixture();
  try {
    const ref = 'provider:primary:api_key';
    const created = fixture.store.create({
      ref,
      purpose: 'provider.api_key',
      ownerId: 'workspace:alpha',
      value: CANARY,
      metadata: { label: 'Primary' },
    });

    assert.equal(created.ref, ref);
    assert.equal(created.purpose, 'provider.api_key');
    assert.equal(created.ownerId, 'workspace:alpha');
    assert.equal(created.version, 1);
    assert.equal(created.keyVersion, 1);
    assert.equal(created.hasSecret, true);
    assert.equal(created.state, 'active');
    assert.deepEqual(created.metadata, { label: 'Primary' });

    const initialRow = fixture.row(ref);
    assert.equal(initialRow.nonce?.byteLength, 12);
    assert.equal(initialRow.tag?.byteLength, 16);
    assert.ok(initialRow.ciphertext);
    assert.equal(Buffer.from(initialRow.ciphertext).includes(Buffer.from(CANARY)), false);

    const initialResolved = fixture.store.resolve(ref);
    assert.deepEqual(initialResolved, {
      ref,
      purpose: 'provider.api_key',
      value: CANARY,
      version: 1,
      keyVersion: 1,
    });

    const updated = fixture.store.update(ref, {
      value: UPDATED_CANARY,
      expectedVersion: 1,
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.hasSecret, true);
    assert.equal(updated.metadata?.label, 'Primary');

    const updatedRow = fixture.row(ref);
    assert.equal(bytesEqual(initialRow.nonce, updatedRow.nonce), false);
    assert.equal(bytesEqual(initialRow.ciphertext, updatedRow.ciphertext), false);
    assert.equal(fixture.store.resolve(ref).value, UPDATED_CANARY);

    const rotated = fixture.store.rotate(ref, { expectedVersion: 2 });
    assert.equal(rotated.version, 3);
    assert.equal(rotated.keyVersion, 1);
    const rotatedRow = fixture.row(ref);
    assert.equal(bytesEqual(updatedRow.nonce, rotatedRow.nonce), false);
    assert.equal(bytesEqual(updatedRow.ciphertext, rotatedRow.ciphertext), false);
    assert.equal(fixture.store.resolve(ref).value, UPDATED_CANARY);
  } finally {
    fixture.close();
  }
});

test('AES-256-GCM uses unique 12-byte nonces and rejects AAD context changes', () => {
  const plaintext = CANARY;
  const context = {
    schemaVersion: SECRET_CRYPTO_SCHEMA_VERSION,
    id: SECRET_ID,
    ref: 'provider:test:api_key',
    purpose: 'provider.api_key',
    keyVersion: 1,
  };
  const first = encryptSecret(plaintext, TEST_KEY, context);
  const second = encryptSecret(plaintext, TEST_KEY, context);

  assert.equal(first.nonce.byteLength, 12);
  assert.equal(first.tag.byteLength, 16);
  assert.equal(bytesEqual(first.nonce, second.nonce), false);
  assert.equal(bytesEqual(first.ciphertext, second.ciphertext), false);
  assert.equal(decryptSecret(first, TEST_KEY, context).toString('utf8'), plaintext);

  const baseAad = buildSecretAad(context);
  const variants = [
    buildSecretAad({ ...context, schemaVersion: context.schemaVersion + 1 }),
    buildSecretAad({ ...context, id: OTHER_SECRET_ID }),
    buildSecretAad({ ...context, ref: 'provider:other:api_key' }),
    buildSecretAad({ ...context, purpose: 'provider.other' }),
    buildSecretAad({ ...context, keyVersion: context.keyVersion + 1 }),
  ];
  for (const variant of variants) {
    assert.equal(baseAad.equals(variant), false);
  }

  for (const changedContext of [
    { ...context, schemaVersion: context.schemaVersion + 1 },
    { ...context, id: OTHER_SECRET_ID },
    { ...context, ref: 'provider:other:api_key' },
    { ...context, purpose: 'provider.other' },
    { ...context, keyVersion: context.keyVersion + 1 },
  ]) {
    const error = captureError(() => {
      decryptSecret(first, TEST_KEY, changedContext);
    });
    assert.ok(error instanceof SecretDecryptionError);
    assert.equal(error.message, 'Secret decryption failed.');
    assert.equal(error.message.includes(plaintext), false);
  }
});

test('SecretStore rejects tampering of ciphertext, nonce, tag, ref, purpose, id, and key version', () => {
  const ref = 'provider:tamper:api_key';
  const tamperedRef = 'provider:tamper:renamed';
  const mutations: Array<{
    name: string;
    mutate: (fixture: ReturnType<typeof createFixture>, row: SecretDbRow) => string;
  }> = [
    {
      name: 'ciphertext',
      mutate: (fixture, row) => {
        fixture.db.prepare('UPDATE secrets SET ciphertext = ? WHERE ref = ?')
          .run(flipFirstByte(row.ciphertext), ref);
        return ref;
      },
    },
    {
      name: 'nonce',
      mutate: (fixture, row) => {
        fixture.db.prepare('UPDATE secrets SET nonce = ? WHERE ref = ?')
          .run(flipFirstByte(row.nonce), ref);
        return ref;
      },
    },
    {
      name: 'tag',
      mutate: (fixture, row) => {
        fixture.db.prepare('UPDATE secrets SET tag = ? WHERE ref = ?')
          .run(flipFirstByte(row.tag), ref);
        return ref;
      },
    },
    {
      name: 'ref',
      mutate: (fixture) => {
        fixture.db.prepare('UPDATE secrets SET ref = ? WHERE ref = ?').run(tamperedRef, ref);
        return tamperedRef;
      },
    },
    {
      name: 'purpose',
      mutate: (fixture) => {
        fixture.db.prepare('UPDATE secrets SET purpose = ? WHERE ref = ?')
          .run('tampered.purpose', ref);
        return ref;
      },
    },
    {
      name: 'id',
      mutate: (fixture) => {
        fixture.db.prepare('UPDATE secrets SET id = ? WHERE ref = ?')
          .run(OTHER_SECRET_ID, ref);
        return ref;
      },
    },
    {
      name: 'key version',
      mutate: (fixture) => {
        fixture.db.prepare('UPDATE secrets SET key_version = ? WHERE ref = ?').run(2, ref);
        return ref;
      },
    },
  ];

  for (const mutation of mutations) {
    const fixture = createFixture();
    try {
      fixture.store.create({
        ref,
        purpose: 'provider.api_key',
        value: CANARY,
      });
      const targetRef = mutation.mutate(fixture, fixture.row(ref));
      const error = captureError(() => {
        fixture.store.resolve(targetRef);
      });
      assert.ok(error instanceof SecretDecryptionError, mutation.name);
      assert.equal(error.message, 'Secret decryption failed.');
      assert.equal(error.message.includes(CANARY), false, mutation.name);
      assert.equal(error.message.includes(TEST_KEY_HEX), false, mutation.name);

      const updateError = captureError(() => {
        fixture.store.update(targetRef, {
          value: 'replacement-secret',
          expectedVersion: 1,
        });
      });
      assert.ok(updateError instanceof SecretDecryptionError, mutation.name);
    } finally {
      fixture.close();
    }
  }
});

test('SecretStore enforces optimistic versions and keeps ciphertext out of descriptors', () => {
  const fixture = createFixture();
  try {
    const ref = 'provider:versioned:api_key';
    fixture.store.create({
      ref,
      purpose: 'provider.api_key',
      ownerId: 'workspace:alpha',
      value: CANARY,
      metadata: { role: 'primary' },
    });

    const descriptor = fixture.store.describe(ref);
    assert.ok(descriptor);
    assert.deepEqual(
      Object.keys(descriptor).sort(),
      ['createdAt', 'hasSecret', 'keyVersion', 'metadata', 'ownerId', 'purpose', 'ref', 'state', 'updatedAt', 'version'],
    );
    assert.equal('id' in descriptor, false);
    assert.equal('value' in descriptor, false);
    assert.equal('nonce' in descriptor, false);
    assert.equal('ciphertext' in descriptor, false);
    assert.equal('tag' in descriptor, false);

    const updateError = captureError(() => {
      fixture.store.update(ref, { value: UPDATED_CANARY, expectedVersion: 2 });
    });
    assert.ok(updateError instanceof SecretVersionConflict);
    assert.equal(updateError.expectedVersion, 2);
    assert.equal(updateError.actualVersion, 1);
    assert.equal(updateError.message.includes(CANARY), false);

    const rotateError = captureError(() => {
      fixture.store.rotate(ref, { expectedVersion: 2 });
    });
    assert.ok(rotateError instanceof SecretVersionConflict);

    const deleteError = captureError(() => {
      fixture.store.delete(ref, { expectedVersion: 2 });
    });
    assert.ok(deleteError instanceof SecretVersionConflict);

    const updated = fixture.store.update(ref, { value: UPDATED_CANARY, expectedVersion: 1 });
    assert.equal(updated.version, 2);
    assert.equal(fixture.store.resolve(ref).value, UPDATED_CANARY);

    const staleUpdate = captureError(() => {
      fixture.store.update(ref, { value: CANARY, expectedVersion: 1 });
    });
    assert.ok(staleUpdate instanceof SecretVersionConflict);
    assert.equal(staleUpdate.actualVersion, 2);
    assert.equal(fixture.store.resolve(ref).value, UPDATED_CANARY);

    const listed = fixture.store.list({ purpose: 'provider.api_key', ownerId: 'workspace:alpha' });
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], fixture.store.describe(ref));
    assert.equal(fixture.store.list({ purpose: 'other.purpose' }).length, 0);
  } finally {
    fixture.close();
  }
});

test('SecretStore writes tombstones and recreates a deleted ref with a new immutable id', () => {
  const fixture = createFixture();
  try {
    const ref = 'channel:lark:app_secret';
    fixture.store.create({
      ref,
      purpose: 'channel.secret',
      ownerId: 'workspace:alpha',
      value: CANARY,
      metadata: { platform: 'lark' },
    });
    const originalId = fixture.row(ref).id;

    const deleted = fixture.store.delete(ref, { expectedVersion: 1 });
    assert.equal(deleted.state, 'deleted');
    assert.equal(deleted.hasSecret, false);
    assert.equal(deleted.version, 2);
    assert.deepEqual(deleted.metadata, { platform: 'lark' });

    const deletedRow = fixture.row(ref);
    assert.equal(deletedRow.nonce, null);
    assert.equal(deletedRow.ciphertext, null);
    assert.equal(deletedRow.tag, null);
    assert.equal(deletedRow.state, 'deleted');

    const notFound = captureError(() => {
      fixture.store.resolve(ref);
    });
    assert.ok(notFound instanceof SecretNotFoundError);
    assert.equal(fixture.store.describe(ref)?.hasSecret, false);
    assert.equal(fixture.store.list({ purpose: 'channel.secret', state: 'deleted' }).length, 1);
    assert.equal(fixture.store.list({ purpose: 'channel.secret', state: 'active' }).length, 0);

    const recreated = fixture.store.create({
      ref,
      purpose: 'channel.secret',
      ownerId: 'workspace:alpha',
      value: UPDATED_CANARY,
      metadata: { platform: 'lark', recreated: true },
    });
    const recreatedRow = fixture.row(ref);
    assert.equal(recreated.state, 'active');
    assert.equal(recreated.hasSecret, true);
    assert.equal(recreated.version, 3);
    assert.notEqual(recreatedRow.id, originalId);
    assert.ok(recreatedRow.nonce);
    assert.ok(recreatedRow.ciphertext);
    assert.ok(recreatedRow.tag);
    assert.equal(fixture.store.resolve(ref).value, UPDATED_CANARY);

    const duplicate = captureError(() => {
      fixture.store.create({
        ref,
        purpose: 'channel.secret',
        value: 'another-secret',
      });
    });
    assert.ok(duplicate instanceof SecretAlreadyExistsError);

    const generated = fixture.store.create({
      purpose: 'runtime.token',
      value: 'generated-ref-secret',
    });
    assert.match(generated.ref, /^secret:[0-9a-f-]{36}$/);
    assert.equal(fixture.store.resolve(generated.ref).value, 'generated-ref-secret');
  } finally {
    fixture.close();
  }
});

test('SecretStore rejects empty, masked, and invalid metadata without echoing secret values', () => {
  const fixture = createFixture();
  try {
    for (const invalidValue of ['', '   ', MASKED_SECRET]) {
      const error = captureError(() => {
        fixture.store.create({
          purpose: 'provider.api_key',
          value: invalidValue,
        });
      });
      assert.ok(error instanceof SecretValidationError);
      assert.equal(error.message.includes(MASKED_SECRET), false);
    }

    const circular: Record<string, unknown> = { label: CANARY };
    circular.self = circular;
    const metadataError = captureError(() => {
      fixture.store.create({
        purpose: 'provider.api_key',
        value: CANARY,
        metadata: circular,
      });
    });
    assert.ok(metadataError instanceof SecretValidationError);
    assert.equal(metadataError.message.includes(CANARY), false);
    assert.equal(fixture.store.describe('provider:missing:api_key'), undefined);
  } finally {
    fixture.close();
  }
});

test('SecretKeyProvider applies source precedence and validates hex and base64 keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'secret-key-provider-'));
  try {
    const keyA = Buffer.alloc(32, 0x11);
    const keyB = Buffer.alloc(32, 0x22);
    const keyC = Buffer.alloc(32, 0x33);
    const fileA = join(root, 'source-a.key');
    const fileC = join(root, 'source-c.key');
    writeFileSync(fileA, `${keyA.toString('hex')}\n`, { mode: 0o600 });
    writeFileSync(fileC, keyC.toString('base64'), { mode: 0o600 });
    chmodSync(fileA, 0o600);
    chmodSync(fileC, 0o600);

    const allSources = new SecretKeyProvider({
      env: {
        [SECRET_KEY_FILE_ENV]: fileA,
        [SECRET_KEY_ENV]: keyB.toString('base64'),
      },
      keyFilePath: fileC,
    });
    const fromFile = allSources.load();
    assert.equal(fromFile.source, 'env-file');
    assert.equal(fromFile.keyVersion, 1);
    assert.equal(fromFile.key.equals(keyA), true);

    const fromEnv = new SecretKeyProvider({
      env: {
        [SECRET_KEY_ENV]: keyB.toString('base64'),
      },
      keyFilePath: fileC,
    });
    const loadedEnv = fromEnv.load();
    assert.equal(loadedEnv.source, 'environment');
    assert.equal(loadedEnv.key.equals(keyB), true);

    const fromInjectedFile = new SecretKeyProvider({
      env: {},
      keyFilePath: fileC,
    });
    const loadedFile = fromInjectedFile.load();
    assert.equal(loadedFile.source, 'key-file');
    assert.equal(loadedFile.key.equals(keyC), true);

    const explicit = new SecretKeyProvider({
      key: keyB.toString('base64'),
      env: {
        [SECRET_KEY_ENV]: keyA.toString('hex'),
      },
      keyFilePath: fileC,
    });
    const loadedExplicit = explicit.load();
    assert.equal(loadedExplicit.source, 'explicit');
    assert.equal(loadedExplicit.key.equals(keyB), true);
    assert.equal(decodeSecretKey(keyA.toString('hex')).equals(keyA), true);
    assert.equal(decodeSecretKey(keyA.toString('base64')).equals(keyA), true);

    const missingEnvFile = new SecretKeyProvider({
      env: {
        [SECRET_KEY_FILE_ENV]: join(root, 'missing.key'),
        [SECRET_KEY_ENV]: keyB.toString('hex'),
      },
    });
    assert.throws(() => missingEnvFile.getKey(), SecretKeyError);

    const invalidText = `not-a-valid-key-${CANARY}`;
    const invalid = new SecretKeyProvider({ key: invalidText, env: {} });
    const invalidError = captureError(() => invalid.getKey());
    assert.ok(invalidError instanceof SecretKeyError);
    assert.equal(invalidError.message.includes(CANARY), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SecretKeyProvider generates owner-only files atomically and rejects unsafe paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'secret-key-files-'));
  try {
    const runtimeDir = join(root, 'runtime');
    const keyPath = join(runtimeDir, 'secrets.key');
    const first = new SecretKeyProvider({ env: {}, keyFilePath: keyPath });
    const generated = first.load();

    assert.equal(generated.source, 'generated-file');
    assert.equal(generated.key.byteLength, 32);
    assert.equal(statSync(runtimeDir).mode & 0o777, 0o700);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(runtimeDir), ['secrets.key']);
    const fileContent = readFileSync(keyPath, 'utf8').trim();
    assert.match(fileContent, /^[0-9a-f]{64}$/);
    assert.equal(Buffer.from(fileContent, 'hex').equals(generated.key), true);

    const second = new SecretKeyProvider({ env: {}, keyFilePath: keyPath });
    const reloaded = second.load();
    assert.equal(reloaded.source, 'key-file');
    assert.equal(reloaded.key.equals(generated.key), true);
    assert.equal(readFileSync(keyPath, 'utf8').trim(), fileContent);

    chmodSync(keyPath, 0o644);
    const looseFileError = captureError(() => {
      new SecretKeyProvider({ env: {}, keyFilePath: keyPath }).getKey();
    });
    assert.ok(looseFileError instanceof SecretKeyError);
    assert.match(looseFileError.message, /owner-only/);
    assert.equal(looseFileError.message.includes(fileContent), false);

    const invalidDir = join(root, 'invalid');
    mkdirSync(invalidDir, { mode: 0o700 });
    chmodSync(invalidDir, 0o700);
    const invalidPath = join(invalidDir, 'secrets.key');
    const invalidText = `invalid-key-${CANARY}`;
    writeFileSync(invalidPath, invalidText, { mode: 0o600 });
    chmodSync(invalidPath, 0o600);
    const invalidFileError = captureError(() => {
      new SecretKeyProvider({ env: {}, keyFilePath: invalidPath }).getKey();
    });
    assert.ok(invalidFileError instanceof SecretKeyError);
    assert.match(invalidFileError.message, /Invalid secret key/);
    assert.equal(invalidFileError.message.includes(invalidText), false);

    const looseDir = join(root, 'loose-runtime');
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    const looseDirKeyPath = join(looseDir, 'secrets.key');
    const looseDirError = captureError(() => {
      new SecretKeyProvider({ env: {}, keyFilePath: looseDirKeyPath }).getKey();
    });
    assert.ok(looseDirError instanceof SecretKeyError);
    assert.match(looseDirError.message, /owner-only/);
    assert.equal(existsSync(looseDirKeyPath), false);

    if (process.platform !== 'win32') {
      const symlinkDir = join(root, 'symlink');
      mkdirSync(symlinkDir, { mode: 0o700 });
      chmodSync(symlinkDir, 0o700);
      const realPath = join(symlinkDir, 'real.key');
      const linkPath = join(symlinkDir, 'link.key');
      writeFileSync(realPath, `${TEST_KEY_HEX}\n`, { mode: 0o600 });
      chmodSync(realPath, 0o600);
      symlinkSync(realPath, linkPath);
      const symlinkError = captureError(() => {
        new SecretKeyProvider({ env: {}, keyFilePath: linkPath }).getKey();
      });
      assert.ok(symlinkError instanceof SecretKeyError);
      assert.match(symlinkError.message, /symbolic link/);
      assert.equal(symlinkError.message.includes(TEST_KEY_HEX), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('secret redaction masks values and removes known canaries, sk- keys, and bearer tokens', () => {
  assert.equal(typeof MASKED_SECRET, 'string');
  assert.ok(MASKED_SECRET.length > 0);
  assert.equal(maskSecret(CANARY), MASKED_SECRET);
  assert.equal(maskSecret(CANARY).includes(CANARY), false);
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('   '), '');
  assert.equal(isMaskedSecret(''), true);
  assert.equal(isMaskedSecret('   '), true);
  assert.equal(isMaskedSecret(MASKED_SECRET), true);
  assert.equal(isMaskedSecret(CANARY), false);
  assert.equal(isMaskedSecret(undefined), false);

  const skToken = 'sk-proj-abcdefghijklmnop123456';
  const bearerToken = 'eyJhbGciOiJIUzI1NiJ9.payload.signature';
  const regexHeavyCanary = 'canary+secret.[bracket]$value';
  const text = [
    `plain ${CANARY} remains readable elsewhere`,
    `special ${regexHeavyCanary} value`,
    `prefix ${skToken} suffix`,
    `Authorization: Bearer ${bearerToken}`,
    'unchanged words survive',
  ].join('\n');

  const redacted = redactSecretsInText(text, [CANARY, regexHeavyCanary]);
  assert.equal(redacted.includes(CANARY), false);
  assert.equal(redacted.includes(regexHeavyCanary), false);
  assert.equal(redacted.includes(skToken), false);
  assert.equal(redacted.includes(bearerToken), false);
  assert.match(redacted, /Authorization: Bearer \[REDACTED_SECRET\]/);
  assert.match(redacted, /unchanged words survive/);

  const repeated = redactSecretsInText(`${CANARY}:${CANARY}`, [CANARY]);
  assert.equal(repeated, '[REDACTED_SECRET]:[REDACTED_SECRET]');
});
