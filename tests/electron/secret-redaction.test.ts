import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AgentDockRotatingLogger } from '../../apps/daemon/src/kernel/rotating-logger.js';
import {
  clearRememberedSecretsForTests,
  REDACTED_SECRET,
  redactKnownSecretsInText,
  redactSecretsInText,
  redactSecretsInValue,
  registerSecretForRedaction,
} from '../../apps/daemon/src/security/secret-redaction.js';

const CANARY = 'canary-redaction-value-9a7b5c3d';

test('redaction removes remembered, structured and bearer credentials from logs', () => {
  registerSecretForRedaction(CANARY);
  const raw = [
    `provider failed with ${CANARY}`,
    'Authorization: Bearer synthetic-bearer-value',
    'api_key=another-sensitive-value',
    '{"appSecret":"structured-app-secret"}',
    `sk-${'a'.repeat(24)}`,
  ].join(' | ');

  const redacted = redactSecretsInText(raw);
  for (const value of [
    CANARY,
    'synthetic-bearer-value',
    'another-sensitive-value',
    'structured-app-secret',
    `sk-${'a'.repeat(24)}`,
  ]) {
    assert.equal(redacted.includes(value), false, `expected ${value} to be redacted`);
  }
  assert.ok(redacted.includes(REDACTED_SECRET));

  const value = redactSecretsInValue({
    message: `using ${CANARY}`,
    apiKey: 'meta-api-key',
    nested: { accessToken: 'meta-access-token', label: 'safe' },
  });
  assert.deepEqual(value, {
    message: `using ${REDACTED_SECRET}`,
    apiKey: REDACTED_SECRET,
    nested: { accessToken: REDACTED_SECRET, label: 'safe' },
  });
});

test('transport redaction preserves intentional one-time and CSRF fields', () => {
  registerSecretForRedaction(CANARY);
  const payload = JSON.stringify({
    csrfToken: 'csrf-token-returned-to-browser',
    hookToken: 'hook-token-shown-once',
    leaked: `Bearer ${CANARY}`,
  });
  const safe = redactKnownSecretsInText(payload);
  assert.equal(safe.includes(CANARY), false);
  const parsed = JSON.parse(safe) as Record<string, string>;
  assert.equal(parsed.csrfToken, 'csrf-token-returned-to-browser');
  assert.equal(parsed.hookToken, 'hook-token-shown-once');
});

test('redaction retains active credentials after many later secrets are registered', () => {
  clearRememberedSecretsForTests();
  try {
    registerSecretForRedaction(CANARY);
    let lastSecret = '';
    for (let index = 0; index < 600; index += 1) {
      lastSecret = `canary-post-registration-secret-${index}-a1b2c3d4`;
      registerSecretForRedaction(lastSecret);
    }
    const raw = `first credential ${CANARY} and latest ${lastSecret}`;
    const redacted = redactSecretsInText(raw);
    assert.equal(redacted.includes(CANARY), false);
    assert.equal(redacted.includes(lastSecret), false);
    assert.ok(redacted.includes(REDACTED_SECRET));
  } finally {
    clearRememberedSecretsForTests();
  }
});

test('rotating logger sanitizes message, metadata and previously written legacy lines', () => {
  registerSecretForRedaction(CANARY);
  const logDir = mkdtempSync(join(tmpdir(), 'agentdock-log-redaction-'));
  try {
    const logger = new AgentDockRotatingLogger({ logDir, scope: 'redaction-test' });
    logger.write('error', `request failed token=${CANARY}`, {
      apiKey: CANARY,
      nested: { message: `Bearer ${CANARY}`, safe: 'ok' },
    });

    const raw = readFileSync(logger.sysLogPath, 'utf8');
    assert.equal(raw.includes(CANARY), false);
    const logged = JSON.parse(raw.trim()) as {
      message: string;
      meta: { apiKey: string; nested: { message: string; safe: string } };
    };
    assert.equal(logged.message.includes(CANARY), false);
    assert.equal(logged.meta.apiKey, REDACTED_SECRET);
    assert.equal(logged.meta.nested.message.includes(CANARY), false);
    assert.equal(logged.meta.nested.safe, 'ok');

    const legacy = JSON.stringify({
      ts: '2026-12-20 00:00:00.000',
      level: 'error',
      scope: 'legacy',
      message: `legacy failure ${CANARY}`,
      meta: { token: CANARY },
    });
    writeFileSync(logger.sysLogPath, `${legacy}\n`, 'utf8');
    const tail = logger.tailSysLog(1);
    assert.equal(tail.length, 1);
    assert.equal(String(tail[0]).includes(CANARY), false);
  } finally {
    rmSync(logDir, { recursive: true, force: true });
    clearRememberedSecretsForTests();
  }
});
