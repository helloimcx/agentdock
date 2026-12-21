import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExternalPermissionPolicyError,
  resolveExternalPermissionMode,
} from '../../apps/daemon/src/runtime/external-permission-policy.js';
import { RequestValidationError } from '../../apps/daemon/src/runtime/request-validation.js';

test('external permission policy defaults to default and rejects escalation', () => {
  assert.equal(resolveExternalPermissionMode(undefined, 'default'), 'default');
  assert.equal(resolveExternalPermissionMode('plan', 'default'), 'plan');
  assert.equal(resolveExternalPermissionMode('', 'acceptEdits'), 'acceptEdits');
  assert.equal(resolveExternalPermissionMode('acceptEdits', 'acceptEdits'), 'acceptEdits');

  assert.throws(
    () => resolveExternalPermissionMode('bypassPermissions', 'default'),
    (error: unknown) => {
      assert.ok(error instanceof ExternalPermissionPolicyError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'permission_policy_denied');
      return true;
    },
  );

  assert.throws(
    () => resolveExternalPermissionMode('dontAsk', 'acceptEdits'),
    ExternalPermissionPolicyError,
  );
  assert.throws(
    () => resolveExternalPermissionMode('not-a-mode', 'default'),
    RequestValidationError,
  );
});

test('external permission policy normalizes aliases and honors the configured ceiling', () => {
  assert.equal(resolveExternalPermissionMode('yolo', 'bypassPermissions'), 'bypassPermissions');
  assert.equal(resolveExternalPermissionMode('bypassPermissions', 'bypassPermissions'), 'bypassPermissions');
  assert.equal(resolveExternalPermissionMode('auto', 'bypassPermissions'), 'auto');
  assert.equal(resolveExternalPermissionMode('dontAsk', 'bypassPermissions'), 'dontAsk');
});
