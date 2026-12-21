import type { DatabaseSync } from 'node:sqlite';
import type {
  AttemptId,
  AttemptEpoch,
  CanonicalRunLifecycle,
  OperationId,
  PrincipalId,
  RunId,
} from '@cc/superai-contracts';
import {
  ExecutionSchemaError,
  canonicalJson,
  isTerminalRunLifecycle,
} from './run-contracts.js';
import {
  ApprovalValidationError,
  OperationStateConflictError,
  OperationValidationError,
  computeApprovalDigest,
  normalizeApprovalScopes,
  type BoundApprovalRecord,
  type OperationBarrierBlocker,
  type OperationCapabilitySnapshot,
  type OperationIntentRecord,
  type OperationTurnBarrier,
  type ProviderOperationObservation,
  type RegisteredToolCapability,
} from './operation-contracts.js';
import {
  APPROVAL_COLUMNS,
  BATCH_COLUMNS,
  CASE_COLUMNS,
  OPERATION_COLUMNS,
  loadApprovalRow,
  loadRunRow,
  parseJsonObject,
  validateIsoTimestamp,
  type ApprovalInsertValues,
  type ApprovalRow,
  type ApprovalSource,
  type BatchRow,
  type CaseRow,
  type IntentRow,
  type OperationRow,
} from './operation-store-records.js';

export * from './operation-store-records.js';
export { mapRunRow } from './sqlite-run-store-support.js';

export interface OperationWriteAudit {
  readonly outOfBand: true;
  readonly operator: PrincipalId;
  readonly evidence: Record<string, unknown>;
}

export function validateOutOfBandAudit(
  operator: unknown,
  evidence: unknown,
): OperationWriteAudit {
  if (typeof operator !== 'string' || operator.trim().length === 0) {
    throw new OperationValidationError(
      'Out-of-band provider observation requires a non-empty operator.',
      'OUT_OF_BAND_OPERATOR_REQUIRED',
    );
  }
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new OperationValidationError(
      'Out-of-band provider observation requires an auditable evidence object.',
      'OUT_OF_BAND_EVIDENCE_REQUIRED',
    );
  }
  const record = evidence as Record<string, unknown>;
  const meaningful = Object.values(record).some((entry) => {
    if (typeof entry === 'string') return entry.trim().length > 0;
    if (typeof entry === 'number' || typeof entry === 'boolean') return true;
    if (Array.isArray(entry)) return entry.length > 0;
    if (entry && typeof entry === 'object') return Object.keys(entry).length > 0;
    return false;
  });
  if (!meaningful) {
    throw new OperationValidationError(
      'Out-of-band provider observation requires auditable evidence.',
      'OUT_OF_BAND_EVIDENCE_REQUIRED',
    );
  }
  return { outOfBand: true, operator: operator as PrincipalId, evidence: record };
}

export function outOfBandAuditPayload(
  audit?: OperationWriteAudit,
): Record<string, unknown> {
  return audit
    ? {
        outOfBand: true,
        observedBy: audit.operator,
        observationEvidence: audit.evidence,
      }
    : {};
}

function serializeApprovalMetadata(source: {
  capability: OperationCapabilitySnapshot;
  inputRef?: string;
  targetRef?: string;
  resourceGeneration?: number;
  scopes: readonly string[];
}): string {
  return canonicalJson({
    schemaVersion: source.capability.schemaVersion,
    executionTarget: source.capability.executionTarget,
    approvalPolicy: source.capability.approvalPolicy,
    inputRef: source.inputRef ?? null,
    targetRef: source.targetRef ?? null,
    resourceGeneration: source.resourceGeneration ?? null,
    scopes: source.scopes,
  });
}

export function buildApprovalInsert(
  db: DatabaseSync,
  source: ApprovalSource,
  now: string,
): ApprovalInsertValues {
  const expiryMs = validateIsoTimestamp(source.expiresAt, 'Approval expiresAt');
  if (expiryMs <= Date.parse(now)) {
    throw new OperationValidationError('Approval expiry must be in the future.', 'APPROVAL_EXPIRY_INVALID');
  }
  const scopes = normalizeApprovalScopes(source.scopes);
  const requestedBy = source.requestedBy ?? (source.run.principal_id as PrincipalId | null)
    ?? ('principal:system' as PrincipalId);
  if (typeof requestedBy !== 'string' || !requestedBy.trim()) {
    throw new OperationValidationError('Approval requestedBy must be a non-empty principal.');
  }
  let workspaceId = source.run.workspace_id;
  if (!workspaceId) {
    const thread = db.prepare('SELECT workspace_id FROM threads WHERE id = ?')
      .get(source.run.thread_id) as { workspace_id: string } | undefined;
    workspaceId = thread?.workspace_id ?? 'default';
  }
  const metadataJson = serializeApprovalMetadata({
    capability: source.capability,
    inputRef: source.inputRef,
    targetRef: source.targetRef,
    resourceGeneration: source.resourceGeneration,
    scopes,
  });
  const approvalDigest = computeApprovalDigest({
    approvalId: source.approvalId,
    operationId: source.operationId,
    runId: source.run.id as RunId,
    attemptId: source.attemptId,
    attemptEpoch: source.attemptEpoch,
    inputDigest: source.inputDigest,
    policyDigest: source.capability.policyDigest,
    schemaDigest: source.capability.schemaDigest,
    capabilityId: source.capability.capabilityId,
    executionTarget: source.capability.executionTarget,
    inputRef: source.inputRef,
    targetRef: source.targetRef,
    resourceGeneration: source.resourceGeneration,
    expiresAt: source.expiresAt,
    scopes,
  });
  const riskLevel = source.capability.effectClass === 'read_only' ? 'low' : 'high';
  return {
    id: source.approvalId,
    workspace_id: workspaceId,
    thread_id: source.run.thread_id,
    run_id: source.run.id,
    device_id: 'local',
    kind: 'tool_operation',
    status: 'pending',
    risk_level: riskLevel,
    title: `Approve ${source.capability.capabilityId}`,
    description: `Operation ${source.operationId} on ${source.capability.executionTarget}`,
    requested_action: source.capability.executionTarget,
    scopes_json: canonicalJson(scopes),
    options_json: '[]',
    requested_by: requestedBy,
    created_at: now,
    updated_at: now,
    expires_at: source.expiresAt,
    metadata_json: metadataJson,
    operation_id: source.operationId,
    attempt_id: source.attemptId,
    attempt_epoch: source.attemptEpoch,
    input_digest: source.inputDigest,
    policy_digest: source.capability.policyDigest,
    approval_digest: approvalDigest,
  };
}

export function insertApprovalRow(db: DatabaseSync, values: ApprovalInsertValues): ApprovalRow {
  const existing = loadApprovalRow(db, values.id);
  if (existing) {
    throw new OperationStateConflictError(
      'APPROVAL_ID_CONFLICT',
      `Approval ${values.id} already exists.`,
    );
  }
  db.prepare(`
    INSERT INTO approval_requests (
      id, workspace_id, task_id, thread_id, run_id, device_id, kind, status, risk_level,
      title, description, requested_action, command, scopes_json, options_json, requested_by,
      resolved_by, resolution, created_at, updated_at, resolved_at, expires_at, metadata_json,
      operation_id, attempt_id, attempt_epoch, input_digest, policy_digest, approval_digest
    ) VALUES (
      ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
  `).run(
    values.id,
    values.workspace_id,
    values.thread_id,
    values.run_id,
    values.device_id,
    values.kind,
    values.status,
    values.risk_level,
    values.title,
    values.description,
    values.requested_action,
    values.scopes_json,
    values.options_json,
    values.requested_by,
    values.created_at,
    values.updated_at,
    values.expires_at,
    values.metadata_json,
    values.operation_id,
    values.attempt_id,
    values.attempt_epoch,
    values.input_digest,
    values.policy_digest,
    values.approval_digest,
  );
  const row = loadApprovalRow(db, values.id);
  if (!row) throw new ExecutionSchemaError(`Approval ${values.id} is missing after insert.`);
  return row;
}

type ApprovalBindingDetails = {
  operationId?: OperationId;
  approvalId?: string;
};

function capabilitySnapshotsMatch(
  expected: OperationCapabilitySnapshot,
  capability: OperationCapabilitySnapshot,
): boolean {
  return expected.capabilityId === capability.capabilityId
    && expected.schemaVersion === capability.schemaVersion
    && expected.schemaDigest === capability.schemaDigest
    && expected.executionTarget === capability.executionTarget
    && expected.effectClass === capability.effectClass
    && (expected.idempotencyScope ?? undefined) === (capability.idempotencyScope ?? undefined)
    && expected.supportsLookup === capability.supportsLookup
    && expected.supportsCancel === capability.supportsCancel
    && expected.approvalPolicy === capability.approvalPolicy
    && expected.timeoutMs === capability.timeoutMs
    && expected.maxAttempts === capability.maxAttempts;
}

export function assertCapabilityMatchesIntent(
  intent: OperationIntentRecord,
  capability: OperationCapabilitySnapshot,
  details: ApprovalBindingDetails = {},
): void {
  if (intent.capability.policyDigest !== capability.policyDigest) {
    throw new ApprovalValidationError(
      'approval_policy_digest_mismatch',
      'Current capability policy digest differs from the persisted operation intent.',
      details,
    );
  }
  const expected = intent.capability;
  if (!capabilitySnapshotsMatch(expected, capability)) {
    throw new ApprovalValidationError(
      'capability_snapshot_mismatch',
      'Current capability metadata differs from the persisted operation intent.',
      details,
    );
  }
}

function requireApprovalField(
  value: string | null,
  expected: string,
  reason: string,
  details: ApprovalBindingDetails,
): void {
  if (value === null || value.trim().length === 0 || value !== expected) {
    throw new ApprovalValidationError(reason, `Approval binding mismatch (${reason}).`, details);
  }
}

function parseApprovalMetadataObject(
  row: ApprovalRow,
  details: ApprovalBindingDetails,
): Record<string, unknown> {
  try {
    return parseJsonObject(row.metadata_json, `approval ${row.id} metadata_json`);
  } catch {
    throw new ApprovalValidationError(
      'approval_digest_mismatch',
      'Approval metadata is invalid and cannot be verified.',
      details,
    );
  }
}

function definedApprovalMetadataValue(value: unknown): unknown {
  return value === null || value === undefined ? undefined : value;
}

function assertApprovalMetadataMatchesIntent(
  metadata: Record<string, unknown>,
  intent: OperationIntentRecord,
  details: ApprovalBindingDetails,
): void {
  const targetRef = definedApprovalMetadataValue(metadata.targetRef);
  const inputRef = definedApprovalMetadataValue(metadata.inputRef);
  const generation = definedApprovalMetadataValue(metadata.resourceGeneration);
  if (
    targetRef !== intent.targetRef
    || inputRef !== intent.inputRef
    || generation !== intent.resourceGeneration
  ) {
    throw new ApprovalValidationError(
      'approval_target_mismatch',
      'Approval target/resource generation does not match the operation intent.',
      details,
    );
  }
}

function parseApprovalScopes(
  row: ApprovalRow,
  details: ApprovalBindingDetails,
): string[] {
  let parsedScopes: unknown;
  try {
    parsedScopes = JSON.parse(row.scopes_json) as unknown;
  } catch {
    throw new ApprovalValidationError(
      'approval_state_invalid',
      'Approval scopes JSON is invalid.',
      details,
    );
  }
  if (
    !Array.isArray(parsedScopes)
    || parsedScopes.some((scope) => typeof scope !== 'string' || !scope.trim())
  ) {
    throw new ApprovalValidationError(
      'approval_state_invalid',
      'Approval scopes must be a list of non-empty strings.',
      details,
    );
  }
  return normalizeApprovalScopes(parsedScopes as string[]);
}

function approvalMetadataScopes(metadata: Record<string, unknown>): string[] {
  return normalizeApprovalScopes(
    Array.isArray(metadata.scopes)
      ? (metadata.scopes as unknown[]).filter((scope): scope is string => typeof scope === 'string')
      : [],
  );
}

function parseApprovalMetadata(
  row: ApprovalRow,
  intent: OperationIntentRecord,
  details: ApprovalBindingDetails,
): { metadata: Record<string, unknown>; scopes: string[] } {
  const metadata = parseApprovalMetadataObject(row, details);
  assertApprovalMetadataMatchesIntent(metadata, intent, details);
  const scopes = parseApprovalScopes(row, details);
  const metadataScopes = approvalMetadataScopes(metadata);
  if (JSON.stringify(scopes) !== JSON.stringify(metadataScopes)) {
    throw new ApprovalValidationError(
      'approval_state_invalid',
      'Approval scope metadata is inconsistent.',
      details,
    );
  }
  return { metadata, scopes };
}

export type ApprovalExpectedState = 'accepted' | 'waiting_approval' | 'retry';

function resolveApprovalBindingRow(
  db: DatabaseSync,
  operation: OperationRow,
  intent: OperationIntentRecord,
  approvalRequiredNow: boolean,
  details: ApprovalBindingDetails,
): ApprovalRow | undefined {
  const required = intent.approvalRequired || approvalRequiredNow;
  if (!required) {
    if (operation.approval_id) {
      throw new ApprovalValidationError(
        'approval_state_invalid',
        'Operation unexpectedly carries an approval binding.',
        details,
      );
    }
    return undefined;
  }
  if (!operation.approval_id) {
    throw new ApprovalValidationError(
      'approval_missing',
      'Operation requires approval but has no bound approval request.',
      details,
    );
  }
  const row = loadApprovalRow(db, operation.approval_id);
  if (!row) {
    throw new ApprovalValidationError(
      'approval_missing',
      `Bound approval ${operation.approval_id} does not exist.`,
      details,
    );
  }
  return row;
}

function assertApprovalBindingFields(
  row: ApprovalRow,
  operation: OperationRow,
  details: ApprovalBindingDetails,
): string {
  requireApprovalField(row.operation_id, operation.id, 'approval_operation_mismatch', details);
  requireApprovalField(row.run_id, operation.run_id, 'approval_run_mismatch', details);
  requireApprovalField(row.attempt_id, operation.attempt_id ?? '', 'approval_attempt_mismatch', details);
  if (row.attempt_epoch === null || Number(row.attempt_epoch) !== Number(operation.attempt_epoch)) {
    throw new ApprovalValidationError(
      'approval_epoch_mismatch',
      'Approval attempt epoch does not match the Operation attempt epoch.',
      details,
    );
  }
  requireApprovalField(
    row.input_digest,
    operation.canonical_input_digest,
    'approval_input_digest_mismatch',
    details,
  );
  requireApprovalField(
    row.policy_digest,
    operation.policy_digest ?? '',
    'approval_policy_digest_mismatch',
    details,
  );
  if (!row.expires_at || !row.expires_at.trim()) {
    throw new ApprovalValidationError(
      'approval_expiry_missing',
      'Approval expiry is required before dispatch.',
      details,
    );
  }
  return row.expires_at;
}

function assertApprovalResolutionState(
  row: ApprovalRow,
  expectedState: ApprovalExpectedState,
  details: ApprovalBindingDetails,
): void {
  if (expectedState === 'waiting_approval') {
    if (row.status !== 'pending') {
      throw new OperationStateConflictError(
        'APPROVAL_ALREADY_RESOLVED',
        `Approval ${row.id} is already ${row.status}.`,
      );
    }
    return;
  }
  if (row.status !== 'approved') {
    throw new ApprovalValidationError(
      'approval_not_approved',
      `Approval ${row.id} is ${row.status}, not approved.`,
      details,
    );
  }
  if (!row.resolved_by || !row.resolved_by.trim()) {
    throw new ApprovalValidationError(
      'approval_state_invalid',
      'Approved binding is missing its approver.',
      details,
    );
  }
}

function assertApprovalDigest(
  row: ApprovalRow,
  operation: OperationRow,
  intent: OperationIntentRecord,
  expiresAt: string,
  scopes: string[],
  details: ApprovalBindingDetails,
): void {
  const expectedDigest = computeApprovalDigest({
    approvalId: row.id,
    operationId: operation.id as OperationId,
    runId: operation.run_id as RunId,
    attemptId: operation.attempt_id as AttemptId,
    attemptEpoch: Number(operation.attempt_epoch),
    inputDigest: row.input_digest ?? '',
    policyDigest: row.policy_digest ?? '',
    schemaDigest: intent.capability.schemaDigest,
    capabilityId: intent.capability.capabilityId,
    executionTarget: intent.capability.executionTarget,
    inputRef: intent.inputRef,
    targetRef: intent.targetRef,
    resourceGeneration: intent.resourceGeneration,
    expiresAt,
    scopes,
  });
  if (!row.approval_digest || row.approval_digest !== expectedDigest) {
    throw new ApprovalValidationError(
      'approval_digest_mismatch',
      'Approval digest does not match the canonical binding.',
      details,
    );
  }
}

function assertOperationStateForApproval(
  operation: OperationRow,
  expectedState: ApprovalExpectedState,
  details: ApprovalBindingDetails,
): void {
  if (
    (expectedState === 'accepted' && operation.state !== 'accepted')
    || (expectedState === 'waiting_approval' && operation.state !== 'waiting_approval')
    || (expectedState === 'retry' && !['dispatching', 'running'].includes(operation.state))
  ) {
    throw new ApprovalValidationError(
      'approval_state_invalid',
      `Operation state ${operation.state} is invalid for ${expectedState}.`,
      details,
    );
  }
}

export function validateApprovalBinding(
  db: DatabaseSync,
  operation: OperationRow,
  intent: OperationIntentRecord,
  capability: OperationCapabilitySnapshot,
  approvalRequiredNow: boolean,
  now: string,
  expectedState: ApprovalExpectedState,
): ApprovalRow | undefined {
  const details: ApprovalBindingDetails = {
    operationId: operation.id as OperationId,
    ...(operation.approval_id ? { approvalId: operation.approval_id } : {}),
  };
  assertCapabilityMatchesIntent(intent, capability, details);
  const row = resolveApprovalBindingRow(
    db,
    operation,
    intent,
    approvalRequiredNow,
    details,
  );
  if (!row) return undefined;
  const expiresAt = assertApprovalBindingFields(row, operation, details);
  const { scopes } = parseApprovalMetadata(row, intent, details);
  assertApprovalResolutionState(row, expectedState, details);
  checkedExpiry(expiresAt, now, details);
  assertApprovalDigest(row, operation, intent, expiresAt, scopes, details);
  assertOperationStateForApproval(operation, expectedState, details);
  return row;
}

function checkedExpiry(
  expiresAt: string,
  now: string,
  details: ApprovalBindingDetails,
): void {
  const expiresMs = Date.parse(expiresAt);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw new ApprovalValidationError(
      'approval_expired',
      'Approval binding has expired.',
      details,
    );
  }
}

function addBlocker(blockers: OperationBarrierBlocker[], blocker: OperationBarrierBlocker): void {
  const sample = blockers[0];
  if (sample) {
    const key = `${blocker.kind}:${blocker.batchId ?? ''}:${blocker.operationId ?? ''}:${blocker.reconciliationCaseId ?? ''}`;
    const duplicate = blockers.some((item) => (
      `${item.kind}:${item.batchId ?? ''}:${item.operationId ?? ''}:${item.reconciliationCaseId ?? ''}` === key
    ));
    if (duplicate) return;
  }
  blockers.push(blocker);
}

export function computeTurnBarrier(
  db: DatabaseSync,
  runId: RunId,
  options: { excludeBatchId?: string } = {},
): OperationTurnBarrier {
  const blockers: OperationBarrierBlocker[] = [];
  const run = loadRunRow(db, runId);
  if (!run) return { allowed: true, blockers };
  const batchRows = db.prepare(`
    SELECT ${BATCH_COLUMNS} FROM operation_batches
    WHERE run_id = ? AND state IN ('intents_committed', 'dispatching', 'blocked')
    ORDER BY created_at ASC
  `).all(runId) as unknown as BatchRow[];
  for (const batch of batchRows) {
    if (batch.id === options.excludeBatchId) continue;
    if (batch.state === 'blocked') {
      addBlocker(blockers, {
        kind: batch.barrier_reason === 'operation_unknown' ? 'operation_unknown' : 'batch_blocked',
        message: `Operation batch ${batch.id} is blocked (${batch.barrier_reason ?? 'unknown'}).`,
        batchId: batch.id,
        ...(batch.blocked_by_operation_id
          ? { operationId: batch.blocked_by_operation_id as OperationId }
          : {}),
      });
    } else {
      addBlocker(blockers, {
        kind: 'active_batch',
        message: `Operation batch ${batch.id} is ${batch.state}.`,
        batchId: batch.id,
      });
    }
  }
  const operationRows = db.prepare(`
    SELECT ${OPERATION_COLUMNS} FROM tool_operations
    WHERE run_id = ? AND observation_mode = 'managed'
      AND state IN ('unknown', 'needs_reconciliation')
  `).all(runId) as unknown as OperationRow[];
  for (const operation of operationRows) {
    addBlocker(blockers, {
      kind: 'operation_unknown',
      message: `Operation ${operation.id} is ${operation.state}.`,
      operationId: operation.id as OperationId,
    });
  }
  const caseRows = db.prepare(`
    SELECT ${CASE_COLUMNS} FROM reconciliation_cases
    WHERE run_id = ? AND state IN ('open', 'in_progress')
  `).all(runId) as unknown as CaseRow[];
  for (const reconciliationCase of caseRows) {
    addBlocker(blockers, {
      kind: 'reconciliation_open',
      message: `Reconciliation case ${reconciliationCase.id} is ${reconciliationCase.state}.`,
      reconciliationCaseId: reconciliationCase.id,
      ...(reconciliationCase.operation_id
        ? { operationId: reconciliationCase.operation_id as OperationId }
        : {}),
    });
  }
  const lifecycle = run.lifecycle_state as CanonicalRunLifecycle;
  if (lifecycle === 'needs_reconciliation') {
    addBlocker(blockers, { kind: 'run_parked', message: `Run ${run.id} is parked for reconciliation.` });
  } else if (lifecycle === 'cancel_requested') {
    addBlocker(blockers, { kind: 'run_cancel_requested', message: `Run ${run.id} is cancel requested.` });
  } else if (isTerminalRunLifecycle(lifecycle)) {
    addBlocker(blockers, { kind: 'run_terminal', message: `Run ${run.id} is terminal (${lifecycle}).` });
  }
  return { allowed: blockers.length === 0, blockers };
}

function invalidProviderObservation(reason: string): ProviderOperationObservation {
  return { status: 'unknown', reason };
}

function validateCompletedProviderObservation(
  observation: Extract<ProviderOperationObservation, { status: 'completed' }>,
): ProviderOperationObservation {
  const outcome = observation.outcome;
  if (!outcome || typeof outcome.ok !== 'boolean') {
    return invalidProviderObservation('provider completed observation is missing outcome.ok');
  }
  if (outcome.exitCode !== undefined && !Number.isFinite(outcome.exitCode)) {
    return invalidProviderObservation('provider outcome.exitCode is invalid');
  }
  return observation;
}

function validateRunningProviderObservation(
  observation: Extract<ProviderOperationObservation, { status: 'running' }>,
): ProviderOperationObservation {
  if (observation.resultRef !== undefined && typeof observation.resultRef !== 'string') {
    return invalidProviderObservation('provider resultRef is invalid');
  }
  return observation;
}

function validateReasonedProviderObservation(
  observation: Extract<ProviderOperationObservation, { reason: string }>,
): ProviderOperationObservation {
  if (typeof observation.reason !== 'string' || !observation.reason.trim()) {
    return invalidProviderObservation('provider observation is missing a reason');
  }
  return observation;
}

export function validateProviderObservation(
  observation: ProviderOperationObservation,
): ProviderOperationObservation {
  if (!observation || typeof observation !== 'object') {
    return invalidProviderObservation('provider returned a non-object observation');
  }
  if (observation.status === 'completed') {
    return validateCompletedProviderObservation(observation);
  }
  if (observation.status === 'running') {
    return validateRunningProviderObservation(observation);
  }
  if (
    observation.status === 'failed'
    || observation.status === 'canceled'
    || observation.status === 'unknown'
  ) {
    return validateReasonedProviderObservation(observation);
  }
  return invalidProviderObservation('provider returned an unsupported observation status');
}

