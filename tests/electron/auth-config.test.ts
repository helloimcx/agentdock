import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertAuthConfigForHost,
  resolveAuthConfig,
  resolveTokenEnvValue,
} from '../../apps/daemon/src/runtime/auth/auth-config.js';

test('auth config prefers token files, fails closed on unreadable files, and derives run secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-auth-config-'));
  try {
    const tokenPath = join(dir, 'api-token');
    writeFileSync(tokenPath, 'file-control-token-0123456789\n', { mode: 0o600 });
    const config = resolveAuthConfig(
      { includeDefaultDevOrigins: false },
      {
        AGENTDOCK_API_TOKEN: 'inline-control-token',
        AGENTDOCK_API_TOKEN_FILE: tokenPath,
        AGENTDOCK_EXTERNAL_API_TOKEN: 'external-token-0123456789',
      },
    );
    assert.equal(config.mode, 'required');
    assert.equal(config.controlToken, 'file-control-token-0123456789');
    assert.equal(config.externalToken, 'external-token-0123456789');
    assert.equal(config.runTokenSecret, 'file-control-token-0123456789');

    assert.throws(
      () => resolveTokenEnvValue('AGENTDOCK_API_TOKEN', {
        AGENTDOCK_API_TOKEN: 'fallback-must-not-be-used',
        AGENTDOCK_API_TOKEN_FILE: join(dir, 'missing-token'),
      }),
      /does not point to a readable file/,
    );

    const linkPath = join(dir, 'api-token-link');
    symlinkSync(tokenPath, linkPath);
    assert.throws(
      () => resolveTokenEnvValue('AGENTDOCK_API_TOKEN', {
        AGENTDOCK_API_TOKEN_FILE: linkPath,
      }),
      /must not be a symbolic link/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth config falls back to the control token only for the compatibility external window', () => {
  const config = resolveAuthConfig(
    {},
    { AGENTDOCK_API_TOKEN: 'shared-compatibility-token' },
  );
  assert.equal(config.externalToken, 'shared-compatibility-token');
  assert.equal(config.runTokenSecret, 'shared-compatibility-token');
  assert.equal(config.allowedOrigins.size, 0, 'non-desktop production must require explicit CORS origins');

  const dedicated = resolveAuthConfig(
    { includeDefaultDevOrigins: false },
    {
      AGENTDOCK_API_TOKEN: 'control-token',
      AGENTDOCK_RUN_TOKEN_SECRET: 'dedicated-run-signing-secret',
    },
  );
  assert.equal(dedicated.runTokenSecret, 'dedicated-run-signing-secret');

  const desktop = resolveAuthConfig({ desktopMode: true, includeDefaultDevOrigins: undefined }, {});
  assert.equal(desktop.allowedOrigins.has('http://127.0.0.1:5173'), true);
});

test('remote binds require required auth plus a control token; loopback allows explicit modes', () => {
  const requiredNoToken = resolveAuthConfig({ includeDefaultDevOrigins: false }, {});
  assert.throws(
    () => assertAuthConfigForHost('0.0.0.0', requiredNoToken),
    /requires AGENTDOCK_API_TOKEN/,
  );
  const observe = resolveAuthConfig(
    { includeDefaultDevOrigins: false },
    { AGENTDOCK_API_AUTH_MODE: 'observe', AGENTDOCK_API_TOKEN: 'secret-token' },
  );
  assert.throws(
    () => assertAuthConfigForHost('0.0.0.0', observe),
    /requires AGENTDOCK_API_AUTH_MODE=required/,
  );
  assert.doesNotThrow(() => assertAuthConfigForHost('127.0.0.1', observe));
  assert.doesNotThrow(() => assertAuthConfigForHost('::1', observe));
  const remoteReady = resolveAuthConfig(
    { includeDefaultDevOrigins: false },
    { AGENTDOCK_API_TOKEN: 'secret-token' },
  );
  assert.doesNotThrow(() => assertAuthConfigForHost('0.0.0.0', remoteReady));
});
