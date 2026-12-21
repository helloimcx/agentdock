import type { DatabaseSync } from 'node:sqlite';
import type {
  SandboxBinding,
  SandboxBlockers,
  SandboxResource,
  SandboxResourceFence,
  SandboxResourceId,
  SandboxResourceState,
} from '@cc/superai-contracts';
import { runInImmediateTransaction } from '../acp/store/sqlite-transaction.js';
import {
  SandboxResourceConflictError,
  SandboxResourceLeaseLostError,
  SandboxResourceNotFoundError,
  SandboxResourceSchemaError,
  SandboxResourceTombstoneError,
  SandboxResourceValidationError,
} from './sandbox-resource-errors.js';
import {
  BLOCKING_OPERATION_STATES_SQL,
  DEFAULT_LIST_LIMIT,
  MAX_LEASE_TTL_MS,
  MAX_LIST_LIMIT,
  MAX_TIME_MS,
  RESOURCE_COLUMNS,
  RESOURCE_STATES,
  TERMINAL_RUN_STATES,
  bindingFromRow,
  bindingsEqual,
  defaultClock,
  hasColumn,
  mapRow,
  normalizeBinding,
  parseTime,
  requireDigest,
  requireSchema,
  requireText,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  validateLeaseTtlMs,
  validateObservedState,
  validateUnconfirmedDestroyState,
  type ClaimSandboxResourceInput,
  type ClaimSandboxResourceResult,
  type SandboxBindingExclusiveScope,
  type CreateSandboxResourceIntentInput,
  type CreateSandboxResourceIntentResult,
  type SandboxBindingActivity,
  type SandboxDestroyAcceptedInput,
  type SandboxObservationInput,
  type SandboxResourceClock,
  type SandboxResourceListQuery,
  type SandboxResourceRow,
  type SandboxResourceStore,
  type SqlValue,
  type SqliteSandboxResourceStoreOptions,
} from './sandbox-resource-store-support.js';

export type {
  ClaimSandboxResourceInput,
  ClaimSandboxResourceResult,
  SandboxBindingExclusiveScope,
  CreateSandboxResourceIntentInput,
  CreateSandboxResourceIntentResult,
  SandboxBindingActivity,
  SandboxDestroyAcceptedInput,
  SandboxObservationInput,
  SandboxResourceClock,
  SandboxResourceListQuery,
  SandboxResourceRow,
  SandboxResourceStore,
  SqliteSandboxResourceStoreOptions,
} from './sandbox-resource-store-support.js';

export class SqliteSandboxResourceStore implements SandboxResourceStore {
  private readonly db: DatabaseSync;
  private readonly clock: SandboxResourceClock;
  private readonly hasOperationSandboxResourceColumn: boolean;

  constructor(db: DatabaseSync, options: SqliteSandboxResourceStoreOptions = {}) {
    this.db = db;
    this.clock = options.now ?? defaultClock;
    this.db.exec('PRAGMA foreign_keys = ON');
    requireSchema(db);
    this.hasOperationSandboxResourceColumn = hasColumn(db, 'tool_operations', 'sandbox_resource_id');
  }

  async createIntent(input: CreateSandboxResourceIntentInput): Promise<CreateSandboxResourceIntentResult> {
    const resourceId = requireText(input.resourceId, 'resourceId') as SandboxResourceId;
    const providerId = requireText(input.providerId, 'providerId');
    const provisionProfileDigest = requireDigest(
      input.provisionProfileDigest,
      'provisionProfileDigest',
    );
    const binding = normalizeBinding(input.binding);
    const exclusiveBindingScope = validateExclusiveBindingScope(input.exclusiveBindingScope);
    return runInImmediateTransaction(this.db, () => {
      const existing = this.loadRow(resourceId);
      if (existing) {
        return { resource: this.verifyExistingIntent(existing, providerId, provisionProfileDigest, binding), created: false };
      }
      if (exclusiveBindingScope) {
        this.assertExclusiveBindingAvailable(binding, exclusiveBindingScope, resourceId);
      }
      const now = this.nowIso();
      this.db.prepare(`
        INSERT INTO sandbox_resources (
          id, provider_id, provision_profile_digest,
          binding_run_id, binding_thread_id, binding_workspace_id, binding_principal_id,
          desired_state, observed_state, lifecycle_epoch, capacity_reserved, tombstone,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', 'requested', 1, 1, 0, ?, ?)
      `).run(
        resourceId,
        providerId,
        provisionProfileDigest,
        binding.runId ?? null,
        binding.threadId ?? null,
        binding.workspaceId ?? null,
        binding.principalId ?? null,
        now,
        now,
      );
      return { resource: mapRow(this.requireRow(resourceId)), created: true };
    });
  }

  async getResource(resourceId: SandboxResourceId): Promise<SandboxResource | undefined> {
    requireText(resourceId, 'resourceId');
    const row = this.loadRow(resourceId);
    return row ? mapRow(row) : undefined;
  }

  async listResources(query: SandboxResourceListQuery = {}): Promise<readonly SandboxResource[]> {
    const limit = query.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new SandboxResourceValidationError(`limit must be an integer between 1 and ${MAX_LIST_LIMIT}.`);
    }
    const conditions: string[] = [];
    const values: SqlValue[] = [];
    if (query.providerId !== undefined) {
      conditions.push('provider_id = ?');
      values.push(requireText(query.providerId, 'providerId'));
    }
    if (query.includeTombstones === false) conditions.push('tombstone = 0');
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT ${RESOURCE_COLUMNS} FROM sandbox_resources
      ${where}
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(...values, limit) as unknown as SandboxResourceRow[];
    return rows.map(mapRow);
  }

  async findByProviderResourceId(
    providerId: string,
    providerResourceId: string,
  ): Promise<SandboxResource | undefined> {
    requireText(providerId, 'providerId');
    requireText(providerResourceId, 'providerResourceId');
    const row = this.db.prepare(`
      SELECT ${RESOURCE_COLUMNS} FROM sandbox_resources
      WHERE provider_id = ? AND provider_resource_id = ?
    `).get(providerId, providerResourceId) as unknown as SandboxResourceRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  async claimResource(input: ClaimSandboxResourceInput): Promise<ClaimSandboxResourceResult> {
    const resourceId = requireText(input.resourceId, 'resourceId') as SandboxResourceId;
    const owner = requireText(input.owner, 'owner');
    validateLeaseTtlMs(input.leaseTtlMs);
    return runInImmediateTransaction(this.db, () => {
      const row = this.requireRow(resourceId);
      if (Number(row.tombstone) === 1) throw new SandboxResourceTombstoneError(resourceId);
      const now = this.nowIso();
      const nowMs = parseTime(now, 'clock');
      if (row.claim_owner && row.lease_expires_at
        && parseTime(row.lease_expires_at, 'lease_expires_at') > nowMs) {
        throw new SandboxResourceConflictError(
          'SANDBOX_RESOURCE_CLAIMED',
          `Sandbox resource ${resourceId} is already claimed by ${row.claim_owner} until ${row.lease_expires_at}.`,
        );
      }
      const nextEpoch = Number(row.lifecycle_epoch) + 1;
      const leaseExpiresAt = new Date(nowMs + input.leaseTtlMs).toISOString();
      const takeoverFromExpiredClaim = Boolean(row.claim_owner)
        && row.observed_state !== 'deleted';
      const uncertaintyAssignment = takeoverFromExpiredClaim
        ? `observed_state = 'unknown',
           last_error_code = COALESCE(last_error_code, 'SANDBOX_CLAIM_LEASE_EXPIRED'),
           last_error_message = COALESCE(
             last_error_message,
             'Previous lifecycle claim lease expired; observed state requires reconciliation.'
           ),`
        : '';
      this.db.prepare(`
        UPDATE sandbox_resources
        SET ${uncertaintyAssignment}
            claim_owner = ?, lease_expires_at = ?, lifecycle_epoch = ?, updated_at = ?
        WHERE id = ?
      `).run(owner, leaseExpiresAt, nextEpoch, now, resourceId);
      const resource = mapRow(this.requireRow(resourceId));
      return {
        resource,
        fence: { resourceId, owner, epoch: nextEpoch },
        leaseExpiresAt,
      };
    });
  }

  async renewClaim(fence: SandboxResourceFence, leaseTtlMs: number): Promise<SandboxResource> {
    validateLeaseTtlMs(leaseTtlMs);
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      const nowMs = parseTime(this.nowIso(), 'clock');
      const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
      this.db.prepare(`
        UPDATE sandbox_resources SET lease_expires_at = ?, updated_at = ? WHERE id = ?
      `).run(leaseExpiresAt, new Date(nowMs).toISOString(), row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async releaseClaim(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertFence(fence, true);
      if (!row.claim_owner) return mapRow(row);
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources SET claim_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async recordError(
    fence: SandboxResourceFence,
    code: string,
    message: string,
  ): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources SET last_error_code = ?, last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(sanitizeErrorCode(code), sanitizeErrorMessage(message), now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async beginCreate(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (row.provider_resource_id) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_RESOURCE_BOUND',
          `Sandbox resource ${row.id} already has provider resource ${row.provider_resource_id}.`,
        );
      }
      if (row.destroy_requested_at || row.desired_state === 'deleted') {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_REQUESTED',
          `Sandbox resource ${row.id} has a destructive lifecycle intent.`,
        );
      }
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'ready', observed_state = 'provisioning',
            create_attempted_at = COALESCE(create_attempted_at, ?),
            last_error_code = NULL, last_error_message = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async recordCreateAccepted(
    fence: SandboxResourceFence,
    providerResourceId: string,
  ): Promise<SandboxResource> {
    const resourceId = requireText(providerResourceId, 'providerResourceId');
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      this.assertProviderResourceAvailable(row, resourceId);
      if (row.provider_resource_id && row.provider_resource_id !== resourceId) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
          `Sandbox resource ${row.id} is already bound to ${row.provider_resource_id}.`,
        );
      }
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET provider_resource_id = ?, observed_state = 'provisioning',
            last_error_code = NULL, last_error_message = NULL, updated_at = ?
        WHERE id = ?
      `).run(resourceId, now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async markUnknown(
    fence: SandboxResourceFence,
    code: string,
    message: string,
  ): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = CASE WHEN desired_state = 'requested' THEN 'ready' ELSE desired_state END,
            observed_state = 'unknown', last_error_code = ?, last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(sanitizeErrorCode(code), sanitizeErrorMessage(message), now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async markProviderMismatch(
    fence: SandboxResourceFence,
    code: string,
    message: string,
  ): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'unknown', observed_state = 'unknown',
            last_error_code = ?, last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(sanitizeErrorCode(code), sanitizeErrorMessage(message), now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async recordObservation(
    fence: SandboxResourceFence,
    input: SandboxObservationInput,
  ): Promise<SandboxResource> {
    const providerResourceId = requireText(input.providerResourceId, 'providerResourceId');
    const providerIdentity = requireText(input.providerIdentity, 'providerIdentity');
    const profileDigest = requireDigest(input.provisionProfileDigest, 'provisionProfileDigest');
    validateObservedState(input.observedState);
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      this.assertProviderResourceAvailable(row, providerResourceId);
      if (row.provider_resource_id && row.provider_resource_id !== providerResourceId) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
          `Observed provider resource ${providerResourceId} does not match ${row.provider_resource_id}.`,
        );
      }
      if (row.provider_identity && row.provider_identity !== providerIdentity) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_IDENTITY_MISMATCH',
          `Observed provider identity ${providerIdentity} does not match ${row.provider_identity}.`,
        );
      }
      if (row.provision_profile_digest !== profileDigest) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROFILE_MISMATCH',
          'Observed sandbox provision profile digest does not match the durable intent.',
        );
      }
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET provider_resource_id = ?, provider_identity = ?,
            desired_state = CASE
              WHEN desired_state IN ('deleted', 'unknown') THEN desired_state
              WHEN ? = 'failed' THEN 'failed'
              ELSE 'ready'
            END,
            observed_state = ?,
            health_observed_at = CASE WHEN ? = 'ready' THEN ? ELSE health_observed_at END,
            last_error_code = NULL, last_error_message = NULL, updated_at = ?
        WHERE id = ?
      `).run(
        providerResourceId,
        providerIdentity,
        input.observedState,
        input.observedState,
        input.observedState,
        now,
        now,
        row.id,
      );
      return mapRow(this.requireRow(row.id));
    });
  }

  async markDestroyRequested(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (row.tombstone) throw new SandboxResourceTombstoneError(row.id);
      const now = this.nowIso();
      const observedState = row.observed_state === 'unknown' ? 'unknown' : 'draining';
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'deleted', observed_state = ?,
            destroy_requested_at = COALESCE(destroy_requested_at, ?),
            updated_at = ?
        WHERE id = ?
      `).run(observedState, now, now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async markDestroyAttempted(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (!row.destroy_requested_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_NOT_REQUESTED',
          `Sandbox resource ${row.id} must persist a destroy request before provider deletion.`,
        );
      }
      const now = this.nowIso();
      const observedState = row.observed_state === 'unknown' ? 'unknown' : 'draining';
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'deleted', observed_state = ?,
            destroy_attempted_at = COALESCE(destroy_attempted_at, ?),
            updated_at = ?
        WHERE id = ?
      `).run(observedState, now, now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async markDestroyAcceptedUnconfirmed(
    fence: SandboxResourceFence,
    input: SandboxDestroyAcceptedInput,
  ): Promise<SandboxResource> {
    validateUnconfirmedDestroyState(input.observedState);
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (!row.destroy_attempted_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_NOT_ATTEMPTED',
          `Sandbox resource ${row.id} has no recorded provider destroy attempt.`,
        );
      }
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'deleted', observed_state = ?,
            last_error_code = 'SANDBOX_DESTROY_UNCONFIRMED',
            last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.observedState,
        sanitizeErrorMessage(input.reason ?? 'Deletion was accepted but termination is not confirmed.'),
        now,
        row.id,
      );
      return mapRow(this.requireRow(row.id));
    });
  }

  async markDestroyUnknown(
    fence: SandboxResourceFence,
    code: string,
    message: string,
  ): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (!row.destroy_attempted_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_NOT_ATTEMPTED',
          `Sandbox resource ${row.id} has no recorded provider destroy attempt.`,
        );
      }
      const now = this.nowIso();
      this.db.prepare(`
        UPDATE sandbox_resources
        SET desired_state = 'deleted', observed_state = 'unknown',
            last_error_code = ?, last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(sanitizeErrorCode(code), sanitizeErrorMessage(message), now, row.id);
      return mapRow(this.requireRow(row.id));
    });
  }

  async markDestroyConfirmed(
    fence: SandboxResourceFence,
    providerResourceId: string,
  ): Promise<SandboxResource> {
    const expectedProviderResourceId = requireText(providerResourceId, 'providerResourceId');
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (!row.destroy_attempted_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_NOT_ATTEMPTED',
          `Sandbox resource ${row.id} has no recorded provider destroy attempt.`,
        );
      }
      if (row.provider_resource_id && row.provider_resource_id !== expectedProviderResourceId) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_RESOURCE_MISMATCH',
          `Destroy confirmation does not match provider resource ${row.provider_resource_id}.`,
        );
      }
      const now = this.nowIso();
      const blockers = this.queryBlockers(row);
      if (this.hasBlockers(blockers)) {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET desired_state = 'deleted', observed_state = 'deleted',
              destroy_confirmed_at = COALESCE(destroy_confirmed_at, ?),
              last_error_code = 'SANDBOX_DESTROY_DEFERRED_BY_OPERATIONS',
              last_error_message = ?, updated_at = ?
          WHERE id = ?
        `).run(
          now,
          'Provider deletion was confirmed, but active or unknown operations still reference this resource.',
          now,
          row.id,
        );
      } else {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET desired_state = 'deleted', observed_state = 'deleted',
              destroy_confirmed_at = COALESCE(destroy_confirmed_at, ?),
              capacity_reserved = 0, tombstone = 1, deleted_at = COALESCE(deleted_at, ?),
              last_error_code = NULL, last_error_message = NULL, updated_at = ?
          WHERE id = ?
        `).run(now, now, now, row.id);
      }
      return mapRow(this.requireRow(row.id));
    });
  }

  async confirmUnattemptedDestroy(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (row.provider_resource_id || row.create_attempted_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_PROVIDER_RESOURCE_UNRESOLVED',
          `Sandbox resource ${row.id} had provider creation activity and cannot be tombstoned without resolution.`,
        );
      }
      const now = this.nowIso();
      const blockers = this.queryBlockers(row);
      if (this.hasBlockers(blockers)) {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET desired_state = 'deleted', observed_state = 'draining',
              destroy_requested_at = COALESCE(destroy_requested_at, ?),
              last_error_code = 'SANDBOX_DESTROY_BLOCKED_BY_OPERATIONS',
              last_error_message = ?, updated_at = ?
          WHERE id = ?
        `).run(
          now,
          'Destroy is blocked by active, unknown or unconfirmed-cancellation operations.',
          now,
          row.id,
        );
      } else {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET desired_state = 'deleted', observed_state = 'deleted',
              destroy_requested_at = COALESCE(destroy_requested_at, ?),
              destroy_confirmed_at = COALESCE(destroy_confirmed_at, ?),
              capacity_reserved = 0, tombstone = 1, deleted_at = COALESCE(deleted_at, ?),
              last_error_code = NULL, last_error_message = NULL, updated_at = ?
          WHERE id = ?
        `).run(now, now, now, now, row.id);
      }
      return mapRow(this.requireRow(row.id));
    });
  }

  async finalizeConfirmedDestroy(fence: SandboxResourceFence): Promise<SandboxResource> {
    return runInImmediateTransaction(this.db, () => {
      const row = this.assertMutableFence(fence);
      if (!row.destroy_confirmed_at) {
        throw new SandboxResourceConflictError(
          'SANDBOX_DESTROY_NOT_CONFIRMED',
          `Sandbox resource ${row.id} has no confirmed provider deletion proof.`,
        );
      }
      if (Number(row.tombstone) === 1) return mapRow(row);
      const now = this.nowIso();
      const blockers = this.queryBlockers(row);
      if (this.hasBlockers(blockers)) {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET last_error_code = 'SANDBOX_DESTROY_DEFERRED_BY_OPERATIONS',
              last_error_message = ?, updated_at = ?
          WHERE id = ?
        `).run(
          'Provider deletion was confirmed, but active or unknown operations still reference this resource.',
          now,
          row.id,
        );
      } else {
        this.db.prepare(`
          UPDATE sandbox_resources
          SET capacity_reserved = 0, tombstone = 1, deleted_at = COALESCE(deleted_at, ?),
              last_error_code = NULL, last_error_message = NULL, updated_at = ?
          WHERE id = ?
        `).run(now, now, row.id);
      }
      return mapRow(this.requireRow(row.id));
    });
  }

  async getBlockers(resourceId: SandboxResourceId): Promise<SandboxBlockers> {
    requireText(resourceId, 'resourceId');
    const row = this.loadRow(resourceId);
    if (!row) throw new SandboxResourceNotFoundError(resourceId);
    return this.queryBlockers(row);
  }

  async getBindingActivity(resourceId: SandboxResourceId): Promise<SandboxBindingActivity> {
    requireText(resourceId, 'resourceId');
    const row = this.loadRow(resourceId);
    if (!row) throw new SandboxResourceNotFoundError(resourceId);
    if (row.binding_run_id) {
      const run = this.db.prepare('SELECT lifecycle_state FROM runs WHERE id = ?')
        .get(row.binding_run_id) as { lifecycle_state?: string } | undefined;
      if (!run) return { active: false, reason: 'bound_run_missing' };
      const lifecycle = String(run.lifecycle_state || '');
      if (TERMINAL_RUN_STATES.has(lifecycle)) return { active: false, reason: `run_${lifecycle}` };
      return { active: true, reason: `run_${lifecycle || 'active'}` };
    }
    if (row.binding_thread_id || row.binding_workspace_id) {
      return { active: true, reason: 'thread_or_workspace_binding_unresolved' };
    }
    return { active: true, reason: 'unbound_resource' };
  }

  private verifyExistingIntent(
    row: SandboxResourceRow,
    providerId: string,
    provisionProfileDigest: string,
    binding: SandboxBinding,
  ): SandboxResource {
    if (Number(row.tombstone) === 1) throw new SandboxResourceTombstoneError(row.id);
    this.assertExistingIntentCompatible(row, providerId, provisionProfileDigest, binding);
    if (this.bindingNeedsBackfill(row, binding)) {
      return this.backfillBinding(row, binding);
    }
    return mapRow(row);
  }

  private assertExistingIntentCompatible(
    row: SandboxResourceRow,
    providerId: string,
    provisionProfileDigest: string,
    binding: SandboxBinding,
  ): void {
    const existingBinding = bindingFromRow(row);
    if (row.provider_id !== providerId
      || row.provision_profile_digest !== provisionProfileDigest
      || (!bindingsEqual(existingBinding, binding)
        && !legacyBindingCanBeCompleted(existingBinding, binding))) {
      throw new SandboxResourceConflictError(
        'SANDBOX_INTENT_CONFLICT',
        `Sandbox resource ${row.id} already has a different durable intent.`,
      );
    }
  }

  private bindingNeedsBackfill(row: SandboxResourceRow, binding: SandboxBinding): boolean {
    return (row.binding_run_id === null && binding.runId !== undefined)
      || (row.binding_thread_id === null && binding.threadId !== undefined)
      || (row.binding_workspace_id === null && binding.workspaceId !== undefined)
      || (row.binding_principal_id === null && binding.principalId !== undefined);
  }

  private backfillBinding(row: SandboxResourceRow, binding: SandboxBinding): SandboxResource {
    this.db.prepare(`
      UPDATE sandbox_resources
      SET binding_run_id = COALESCE(binding_run_id, ?),
          binding_thread_id = COALESCE(binding_thread_id, ?),
          binding_workspace_id = COALESCE(binding_workspace_id, ?),
          binding_principal_id = COALESCE(binding_principal_id, ?)
      WHERE id = ?
    `).run(
      binding.runId ?? null,
      binding.threadId ?? null,
      binding.workspaceId ?? null,
      binding.principalId ?? null,
      row.id,
    );
    return mapRow(this.requireRow(row.id));
  }

  private assertExclusiveBindingAvailable(
    binding: SandboxBinding,
    scope: SandboxBindingExclusiveScope,
    resourceId: SandboxResourceId,
  ): void {
    const column = scope === 'thread' ? 'binding_thread_id' : 'binding_workspace_id';
    const value = scope === 'thread' ? binding.threadId : binding.workspaceId;
    if (!value) {
      throw new SandboxResourceValidationError(
        `exclusiveBindingScope=${scope} requires binding.${scope}Id.`,
      );
    }
    const rows = this.db.prepare(`
      SELECT id,
             COALESCE(
               binding_workspace_id,
               (SELECT workspace_id FROM runs WHERE runs.id = binding_run_id)
             ) AS binding_workspace_id,
             COALESCE(
               binding_principal_id,
               (SELECT principal_id FROM runs WHERE runs.id = binding_run_id)
             ) AS binding_principal_id,
             tombstone
      FROM sandbox_resources
      WHERE id <> ? AND ${column} = ?
      ORDER BY updated_at ASC, id ASC
    `).all(resourceId, value) as Array<{
      id: string;
      binding_workspace_id: string | null;
      binding_principal_id: string | null;
      tombstone: number | bigint;
    }>;
    if (rows.length === 0) return;
    const incompatible = rows.find((row) => !exclusiveBindingCompatible(row, binding, scope));
    if (incompatible) {
      throw new SandboxResourceConflictError(
        'SANDBOX_BINDING_COMPATIBILITY_CONFLICT',
        `Sandbox resource ${incompatible.id} already owns ${scope} binding ${value} with a different workspace or principal.`,
      );
    }
    const live = rows.find((row) => Number(row.tombstone) === 0);
    if (live) {
      throw new SandboxResourceConflictError(
        'SANDBOX_BINDING_CONCURRENCY_CONFLICT',
        `Sandbox resource ${live.id} already owns the exclusive ${scope} binding.`,
      );
    }
  }

  private assertProviderResourceAvailable(row: SandboxResourceRow, providerResourceId: string): void {
    const owner = this.db.prepare(`
      SELECT id FROM sandbox_resources
      WHERE provider_id = ? AND provider_resource_id = ? AND id <> ?
      LIMIT 1
    `).get(row.provider_id, providerResourceId, row.id) as { id?: string } | undefined;
    if (owner?.id) {
      throw new SandboxResourceConflictError(
        'SANDBOX_PROVIDER_RESOURCE_CONFLICT',
        `Provider resource ${providerResourceId} is already owned by durable sandbox resource ${owner.id}.`,
      );
    }
  }

  private assertMutableFence(fence: SandboxResourceFence): SandboxResourceRow {
    const row = this.assertFence(fence, false);
    if (Number(row.tombstone) === 1) throw new SandboxResourceTombstoneError(row.id);
    return row;
  }

  private assertFence(fence: SandboxResourceFence, allowExpired: boolean): SandboxResourceRow {
    const row = this.requireRow(fence.resourceId);
    if (Number(row.lifecycle_epoch) !== fence.epoch || row.claim_owner !== fence.owner) {
      throw new SandboxResourceLeaseLostError('fence_mismatch');
    }
    if (!allowExpired) {
      if (!row.lease_expires_at) throw new SandboxResourceLeaseLostError('lease_missing');
      const nowMs = this.now().getTime();
      if (parseTime(row.lease_expires_at, 'lease_expires_at') <= nowMs) {
        throw new SandboxResourceLeaseLostError('lease_expired');
      }
    }
    return row;
  }

  private queryBlockers(row: SandboxResourceRow): SandboxBlockers {
    const activeOperationIds = this.loadBlockingOperationIds(row);
    const cancellationUnconfirmed = this.hasUnconfirmedCancellation(row, activeOperationIds);
    return { activeOperationIds, cancellationUnconfirmed };
  }

  private blockingOperationFilter(row: SandboxResourceRow): { where: string; values: SqlValue[] } | null {
    const clauses: string[] = [];
    const values: SqlValue[] = [];
    if (this.hasOperationSandboxResourceColumn) {
      clauses.push('sandbox_resource_id = ?');
      values.push(row.id);
    }
    const runFilter = this.bindingRunFilter(row);
    if (runFilter) {
      clauses.push(`run_id IN (SELECT id FROM runs WHERE ${runFilter.where})`);
      values.push(...runFilter.values);
    }
    if (clauses.length === 0) return null;
    return {
      where: clauses.map((clause) => `(${clause})`).join(' OR '),
      values,
    };
  }

  private loadBlockingOperationIds(row: SandboxResourceRow): readonly string[] {
    const filter = this.blockingOperationFilter(row);
    if (!filter) return [];
    const rows = this.db.prepare(`
      SELECT id FROM tool_operations
      WHERE ${filter.where} AND state IN ${BLOCKING_OPERATION_STATES_SQL}
      ORDER BY created_at ASC, id ASC
    `).all(...filter.values) as Array<{ id: string }>;
    return rows.map((operation) => operation.id);
  }

  private hasUnconfirmedCancellation(
    row: SandboxResourceRow,
    activeOperationIds: readonly string[],
  ): boolean {
    const runFilter = this.bindingRunFilter(row);
    if (runFilter) {
      const canceled = this.db.prepare(`
        SELECT 1 FROM runs
        WHERE ${runFilter.where} AND lifecycle_state = 'cancel_requested'
        LIMIT 1
      `).get(...runFilter.values);
      if (canceled) return true;
    }
    const clauses: string[] = [];
    const values: SqlValue[] = [];
    if (runFilter) {
      clauses.push(`run_id IN (SELECT id FROM runs WHERE ${runFilter.where})`);
      values.push(...runFilter.values);
    }
    if (activeOperationIds.length > 0) {
      clauses.push(`operation_id IN (${activeOperationIds.map(() => '?').join(', ')})`);
      values.push(...activeOperationIds);
    }
    if (clauses.length === 0) return false;
    const rowResult = this.db.prepare(`
      SELECT 1 FROM reconciliation_cases
      WHERE state IN ('open', 'in_progress') AND (${clauses.join(' OR ')})
      LIMIT 1
    `).get(...values);
    return Boolean(rowResult);
  }

  private bindingRunFilter(row: SandboxResourceRow): { where: string; values: SqlValue[] } | null {
    if (row.binding_run_id) {
      return { where: 'id = ?', values: [row.binding_run_id] };
    }
    const clauses: string[] = [];
    const values: SqlValue[] = [];
    if (row.binding_thread_id) {
      clauses.push('thread_id = ?');
      values.push(row.binding_thread_id);
    }
    if (row.binding_workspace_id) {
      clauses.push('workspace_id = ?');
      values.push(row.binding_workspace_id);
    }
    if (row.binding_principal_id) {
      clauses.push('principal_id = ?');
      values.push(row.binding_principal_id);
    }
    return clauses.length > 0 ? { where: clauses.join(' AND '), values } : null;
  }

  private hasBlockers(blockers: SandboxBlockers): boolean {
    return blockers.activeOperationIds.length > 0 || blockers.cancellationUnconfirmed;
  }

  private now(): Date {
    const value = this.clock();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new SandboxResourceSchemaError('Sandbox resource clock did not return a valid Date.');
    }
    const time = value.getTime();
    if (Math.abs(time) > MAX_TIME_MS) {
      throw new SandboxResourceSchemaError('Sandbox resource clock returned an out-of-range Date.');
    }
    return value;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private loadRow(resourceId: string): SandboxResourceRow | undefined {
    return this.db.prepare(`
      SELECT ${RESOURCE_COLUMNS} FROM sandbox_resources WHERE id = ?
    `).get(resourceId) as unknown as SandboxResourceRow | undefined;
  }

  private requireRow(resourceId: string): SandboxResourceRow {
    const row = this.loadRow(resourceId);
    if (!row) throw new SandboxResourceNotFoundError(resourceId);
    if (!RESOURCE_STATES.includes(row.desired_state as SandboxResourceState)
      || !RESOURCE_STATES.includes(row.observed_state as SandboxResourceState)) {
      throw new SandboxResourceSchemaError(`Sandbox resource ${resourceId} contains an unsupported state.`);
    }
    return row;
  }
}

function validateExclusiveBindingScope(
  value: SandboxBindingExclusiveScope | undefined,
): SandboxBindingExclusiveScope | undefined {
  if (value === undefined) return undefined;
  if (value === 'thread' || value === 'workspace') return value;
  throw new SandboxResourceValidationError(
    'exclusiveBindingScope must be thread or workspace.',
  );
}

function exclusiveBindingCompatible(
  row: {
    binding_workspace_id: string | null;
    binding_principal_id: string | null;
  },
  binding: SandboxBinding,
  scope: SandboxBindingExclusiveScope,
): boolean {
  if (scope === 'thread'
    && !bindingScopeValueCompatible(row.binding_workspace_id, binding.workspaceId)) {
    return false;
  }
  return bindingScopeValueCompatible(row.binding_principal_id, binding.principalId);
}

function bindingScopeValueCompatible(
  existing: string | null,
  incoming: string | undefined,
): boolean {
  if (existing === null) return true;
  return incoming !== undefined && existing === incoming;
}

function legacyBindingCanBeCompleted(
  existing: SandboxBinding,
  incoming: SandboxBinding,
): boolean {
  return (existing.runId === undefined || existing.runId === incoming.runId)
    && (existing.threadId === undefined || existing.threadId === incoming.threadId)
    && (existing.workspaceId === undefined || existing.workspaceId === incoming.workspaceId)
    && (existing.principalId === undefined || existing.principalId === incoming.principalId);
}
