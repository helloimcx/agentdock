import type { DatabaseSync } from 'node:sqlite';
import type {
  SandboxBinding,
  SandboxBlockers,
  SandboxResource,
  SandboxResourceFence,
  SandboxResourceId,
  SandboxResourceState,
} from '@cc/superai-contracts';
import {
  SandboxResourceSchemaError,
  SandboxResourceValidationError,
} from './sandbox-resource-errors.js';

export const RESOURCE_COLUMNS = `
  id, provider_id, provider_identity, provision_profile_digest,
  binding_run_id, binding_thread_id, binding_workspace_id, binding_principal_id,
  provider_resource_id, desired_state, observed_state, lifecycle_epoch,
  claim_owner, lease_expires_at, health_observed_at, capacity_reserved, tombstone,
  create_attempted_at, destroy_requested_at, destroy_attempted_at, destroy_confirmed_at,
  last_error_code, last_error_message, created_at, updated_at, deleted_at
`;

const REQUIRED_COLUMNS = [
  'id', 'provider_id', 'provider_identity', 'provision_profile_digest',
  'binding_run_id', 'binding_thread_id', 'binding_workspace_id', 'binding_principal_id',
  'provider_resource_id', 'desired_state', 'observed_state', 'lifecycle_epoch',
  'claim_owner', 'lease_expires_at', 'health_observed_at', 'capacity_reserved', 'tombstone',
  'create_attempted_at', 'destroy_requested_at', 'destroy_attempted_at', 'destroy_confirmed_at',
  'last_error_code', 'last_error_message', 'created_at', 'updated_at', 'deleted_at',
] as const;

export const RESOURCE_STATES: readonly SandboxResourceState[] = [
  'requested', 'provisioning', 'ready', 'draining', 'stopped', 'deleted', 'failed', 'unknown',
];

const BLOCKING_OPERATION_STATES = [
  'proposed', 'waiting_approval', 'accepted', 'dispatching', 'running', 'unknown', 'needs_reconciliation',
] as const;

export const BLOCKING_OPERATION_STATES_SQL =
  `(${BLOCKING_OPERATION_STATES.map((state) => `'${state}'`).join(', ')})`;
export const TERMINAL_RUN_STATES = new Set(['completed', 'failed', 'canceled', 'interrupted']);
export const MAX_LEASE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ERROR_MESSAGE_LENGTH = 1000;
export const MAX_LIST_LIMIT = 5000;
export const DEFAULT_LIST_LIMIT = 1000;
export const MAX_TIME_MS = 8_640_000_000_000_000;

export type SqlValue = string | number | bigint | null;

export interface SandboxResourceRow {
  id: string;
  provider_id: string;
  provider_identity: string | null;
  provision_profile_digest: string;
  binding_run_id: string | null;
  binding_thread_id: string | null;
  binding_workspace_id: string | null;
  binding_principal_id: string | null;
  provider_resource_id: string | null;
  desired_state: string;
  observed_state: string;
  lifecycle_epoch: number | bigint;
  claim_owner: string | null;
  lease_expires_at: string | null;
  health_observed_at: string | null;
  capacity_reserved: number | bigint;
  tombstone: number | bigint;
  create_attempted_at: string | null;
  destroy_requested_at: string | null;
  destroy_attempted_at: string | null;
  destroy_confirmed_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export type SandboxResourceClock = () => Date;
export type SandboxBindingExclusiveScope = 'thread' | 'workspace';

export interface CreateSandboxResourceIntentInput {
  readonly resourceId: SandboxResourceId;
  readonly providerId: string;
  readonly provisionProfileDigest: string;
  readonly binding: SandboxBinding;
  readonly exclusiveBindingScope?: SandboxBindingExclusiveScope;
}

export interface CreateSandboxResourceIntentResult {
  readonly resource: SandboxResource;
  readonly created: boolean;
}

export interface ClaimSandboxResourceInput {
  readonly resourceId: SandboxResourceId;
  readonly owner: string;
  readonly leaseTtlMs: number;
}

export interface ClaimSandboxResourceResult {
  readonly resource: SandboxResource;
  readonly fence: SandboxResourceFence;
  readonly leaseExpiresAt: string;
}

export interface SandboxObservationInput {
  readonly providerResourceId: string;
  readonly providerIdentity: string;
  readonly provisionProfileDigest: string;
  readonly observedState: 'ready' | 'provisioning' | 'draining' | 'stopped' | 'failed';
}

export interface SandboxDestroyAcceptedInput {
  readonly observedState: 'draining' | 'stopped' | 'unknown';
  readonly reason?: string;
}

export interface SandboxResourceListQuery {
  readonly providerId?: string;
  readonly includeTombstones?: boolean;
  readonly limit?: number;
}

export interface SandboxBindingActivity {
  readonly active: boolean;
  readonly reason: string;
}

export interface SandboxResourceStore {
  createIntent(input: CreateSandboxResourceIntentInput): Promise<CreateSandboxResourceIntentResult>;
  getResource(resourceId: SandboxResourceId): Promise<SandboxResource | undefined>;
  listResources(query?: SandboxResourceListQuery): Promise<readonly SandboxResource[]>;
  findByProviderResourceId(
    providerId: string,
    providerResourceId: string,
  ): Promise<SandboxResource | undefined>;
  claimResource(input: ClaimSandboxResourceInput): Promise<ClaimSandboxResourceResult>;
  renewClaim(fence: SandboxResourceFence, leaseTtlMs: number): Promise<SandboxResource>;
  releaseClaim(fence: SandboxResourceFence): Promise<SandboxResource>;
  recordError(fence: SandboxResourceFence, code: string, message: string): Promise<SandboxResource>;
  beginCreate(fence: SandboxResourceFence): Promise<SandboxResource>;
  recordCreateAccepted(fence: SandboxResourceFence, providerResourceId: string): Promise<SandboxResource>;
  markUnknown(fence: SandboxResourceFence, code: string, message: string): Promise<SandboxResource>;
  markProviderMismatch(fence: SandboxResourceFence, code: string, message: string): Promise<SandboxResource>;
  recordObservation(fence: SandboxResourceFence, input: SandboxObservationInput): Promise<SandboxResource>;
  markDestroyRequested(fence: SandboxResourceFence): Promise<SandboxResource>;
  markDestroyAttempted(fence: SandboxResourceFence): Promise<SandboxResource>;
  markDestroyAcceptedUnconfirmed(
    fence: SandboxResourceFence,
    input: SandboxDestroyAcceptedInput,
  ): Promise<SandboxResource>;
  markDestroyUnknown(fence: SandboxResourceFence, code: string, message: string): Promise<SandboxResource>;
  markDestroyConfirmed(fence: SandboxResourceFence, providerResourceId: string): Promise<SandboxResource>;
  confirmUnattemptedDestroy(fence: SandboxResourceFence): Promise<SandboxResource>;
  finalizeConfirmedDestroy(fence: SandboxResourceFence): Promise<SandboxResource>;
  getBlockers(resourceId: SandboxResourceId): Promise<SandboxBlockers>;
  getBindingActivity(resourceId: SandboxResourceId): Promise<SandboxBindingActivity>;
}

export interface SqliteSandboxResourceStoreOptions {
  readonly now?: SandboxResourceClock;
}

export function defaultClock(): Date {
  return new Date();
}

export function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SandboxResourceValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

export function requireDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new SandboxResourceValidationError(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}

export function validateLeaseTtlMs(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_LEASE_TTL_MS) {
    throw new SandboxResourceValidationError(
      `leaseTtlMs must be an integer between 1 and ${MAX_LEASE_TTL_MS}.`,
    );
  }
}

export function normalizeBinding(binding: SandboxBinding | undefined): SandboxBinding {
  if (!binding) return {};
  return {
    ...(binding.runId !== undefined ? { runId: requireText(binding.runId, 'binding.runId') as SandboxBinding['runId'] } : {}),
    ...(binding.threadId !== undefined ? { threadId: requireText(binding.threadId, 'binding.threadId') } : {}),
    ...(binding.workspaceId !== undefined ? { workspaceId: requireText(binding.workspaceId, 'binding.workspaceId') } : {}),
    ...(binding.principalId !== undefined ? { principalId: requireText(binding.principalId, 'binding.principalId') as SandboxBinding['principalId'] } : {}),
  };
}

export function bindingsEqual(left: SandboxBinding, right: SandboxBinding): boolean {
  return (left.runId ?? null) === (right.runId ?? null)
    && (left.threadId ?? null) === (right.threadId ?? null)
    && (left.workspaceId ?? null) === (right.workspaceId ?? null)
    && (left.principalId ?? null) === (right.principalId ?? null);
}

export function bindingFromRow(row: SandboxResourceRow): SandboxBinding {
  return {
    ...(row.binding_run_id ? { runId: row.binding_run_id as SandboxBinding['runId'] } : {}),
    ...(row.binding_thread_id ? { threadId: row.binding_thread_id } : {}),
    ...(row.binding_workspace_id ? { workspaceId: row.binding_workspace_id } : {}),
    ...(row.binding_principal_id ? { principalId: row.binding_principal_id as SandboxBinding['principalId'] } : {}),
  };
}

export function parseTime(value: string, label: string): number {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) {
    throw new SandboxResourceSchemaError(`${label} is not a valid timestamp: ${value}.`);
  }
  return millis;
}

export function mapRow(row: SandboxResourceRow): SandboxResource {
  return {
    id: row.id as SandboxResourceId,
    providerId: row.provider_id,
    ...(row.provider_identity ? { providerIdentity: row.provider_identity } : {}),
    provisionProfileDigest: row.provision_profile_digest,
    binding: bindingFromRow(row),
    ...(row.provider_resource_id ? { providerResourceId: row.provider_resource_id } : {}),
    desiredState: row.desired_state as SandboxResourceState,
    observedState: row.observed_state as SandboxResourceState,
    lifecycleEpoch: Number(row.lifecycle_epoch),
    ...(row.claim_owner ? { claimOwner: row.claim_owner } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}),
    ...(row.health_observed_at ? { healthObservedAt: row.health_observed_at } : {}),
    capacityReserved: Number(row.capacity_reserved) === 1,
    tombstone: Number(row.tombstone) === 1,
    ...(row.create_attempted_at ? { createAttemptedAt: row.create_attempted_at } : {}),
    ...(row.destroy_requested_at ? { destroyRequestedAt: row.destroy_requested_at } : {}),
    ...(row.destroy_attempted_at ? { destroyAttemptedAt: row.destroy_attempted_at } : {}),
    ...(row.destroy_confirmed_at ? { destroyConfirmedAt: row.destroy_confirmed_at } : {}),
    ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
    ...(row.last_error_message ? { lastErrorMessage: row.last_error_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
  };
}

export function sanitizeErrorCode(code: string): string {
  const normalized = requireText(code, 'error code').trim().toUpperCase();
  return normalized.slice(0, 128);
}

export function sanitizeErrorMessage(message: string): string {
  return String(message || 'Sandbox provider operation did not complete.').slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

export function validateObservedState(
  value: string,
): asserts value is SandboxObservationInput['observedState'] {
  if (!['ready', 'provisioning', 'draining', 'stopped', 'failed'].includes(value)) {
    throw new SandboxResourceValidationError(`Unsupported observed sandbox state: ${value}.`);
  }
}

export function validateUnconfirmedDestroyState(
  value: string,
): asserts value is SandboxDestroyAcceptedInput['observedState'] {
  if (!['draining', 'stopped', 'unknown'].includes(value)) {
    throw new SandboxResourceValidationError(`Unconfirmed destroy cannot record observed state: ${value}.`);
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

export function requireSchema(db: DatabaseSync): void {
  for (const table of ['sandbox_resources', 'runs', 'tool_operations', 'reconciliation_cases']) {
    if (!tableExists(db, table)) {
      throw new SandboxResourceSchemaError(
        `Sandbox resource store requires table ${table}; run local core migrations first.`,
      );
    }
  }
  const missing = REQUIRED_COLUMNS.filter((column) => !hasColumn(db, 'sandbox_resources', column));
  if (missing.length > 0) {
    throw new SandboxResourceSchemaError(
      `Table sandbox_resources is missing columns: ${missing.join(', ')}.`,
    );
  }
}
