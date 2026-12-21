import { randomUUID } from 'node:crypto';
import type {
  OperationBatch,
  OperationId,
  PrincipalId,
  ReconciliationCase,
  RunId,
  ToolOperation,
} from '@cc/superai-contracts';
import {
  ExecutionSchemaError,
  type RunFence,
} from './run-contracts.js';
import {
  ApprovalValidationError,
  OperationBarrierError,
  OperationNotFoundError,
  OperationValidationError,
  ReconciliationValidationError,
  ReconciliationVersionConflictError,
  canonicalInputDigest,
  computeIntentDigest,
  isTerminalOperationState,
  normalizeApprovalScopes,
  toOperationObservationResult,
  type ApprovalPolicyEvaluationInput,
  type ApprovalPolicyEvaluator,
  type BatchDispatchValidation,
  type BoundApprovalRecord,
  type CommitOperationBatchInput,
  type DispatchOperationBatchInput,
  type DispatchOperationBatchResult,
  type IntentOperationInput,
  type ObserveOperationInput,
  type OperationBatchCommitResult,
  type OperationBatchView,
  type OperationCoordinator,
  type OperationDispatchOutcome,
  type OperationIntentInput,
  type OperationIntentPlan,
  type OperationIntentRecord,
  type OperationObservationResult,
  type OperationProviderAdapter,
  type OperationStore,
  type OperationTurnBarrier,
  type OpenRunReconciliationCaseInput,
  type PreparedOperationDispatch,
  type ProviderDispatchRequest,
  type ProviderLookupRequest,
  type ProviderLookupResult,
  type ProviderOperationObservation,
  type RecordOutOfBandObservationInput,
  type ReconciliationApplyResult,
  type ReconciliationCommand,
  type RecoverOperationsRecord,
  type RecoverOperationsResult,
  type RegisteredToolCapability,
  type RequestOperationApprovalInput,
  type ResolveApprovalResult,
  type ResolveOperationApprovalInput,
  type ToolCapabilityRegistry,
} from './operation-contracts.js';
import {
  validateOutOfBandAudit,
  validateProviderObservation,
} from './operation-store-support.js';

export interface OperationCoordinatorOptions {
  readonly store: OperationStore;
  readonly registry: ToolCapabilityRegistry;
  readonly policyEvaluator?: ApprovalPolicyEvaluator;
}

const SUPPORTED_RECONCILIATION_KINDS = new Set([
  'lookup',
  'record_observed_effect',
  'confirm_not_executed',
  'abandon_run',
]);

function hasOwn<T extends object>(value: T, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OperationValidationError(`${label} must be a non-empty string.`);
  }
  return value;
}

function requireEvidence(
  value: unknown,
  code: string,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ReconciliationValidationError(code, `${label} must be a JSON evidence object.`, 400);
  }
  const evidence = value as Record<string, unknown>;
  const meaningful = Object.values(evidence).some((entry) => {
    if (typeof entry === 'string') return entry.trim().length > 0;
    if (typeof entry === 'number' || typeof entry === 'boolean') return true;
    if (Array.isArray(entry)) return entry.length > 0;
    if (entry && typeof entry === 'object') return Object.keys(entry).length > 0;
    return false;
  });
  if (!meaningful) {
    throw new ReconciliationValidationError(code, `${label} requires auditable evidence.`, 400);
  }
  return evidence;
}

function requireConfirmationEvidence(value: unknown): Record<string, unknown> {
  const evidence = requireEvidence(
    value,
    'RECONCILIATION_EVIDENCE_REQUIRED',
    'Not-executed confirmation',
  );
  const keys = ['source', 'providerReceiptId', 'receiptId', 'evidenceRef'];
  const hasReference = keys.some((key) => {
    const entry = evidence[key];
    return typeof entry === 'string' && entry.trim().length > 0;
  });
  if (!hasReference) {
    throw new ReconciliationValidationError(
      'RECONCILIATION_EVIDENCE_REQUIRED',
      'Not-executed confirmation requires evidence.source or a provider receipt reference.',
      400,
    );
  }
  return evidence;
}

function isBusinessOutcome(value: unknown): value is {
  readonly ok: boolean;
  readonly exitCode?: number;
  readonly resultRef?: string;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const outcome = value as Record<string, unknown>;
  if (typeof outcome.ok !== 'boolean') return false;
  if (
    outcome.exitCode !== undefined
    && (typeof outcome.exitCode !== 'number' || !Number.isFinite(outcome.exitCode))
  ) {
    return false;
  }
  if (
    outcome.resultRef !== undefined
    && (typeof outcome.resultRef !== 'string' || !outcome.resultRef.trim())
  ) {
    return false;
  }
  return true;
}

function snapshotOf(capability: RegisteredToolCapability): OperationIntentPlan['capability'] {
  return {
    capabilityId: capability.capabilityId,
    schemaVersion: capability.schemaVersion,
    schemaDigest: capability.schemaDigest,
    executionTarget: capability.executionTarget,
    effectClass: capability.effectClass,
    ...(capability.idempotencyScope ? { idempotencyScope: capability.idempotencyScope } : {}),
    supportsLookup: capability.supportsLookup,
    supportsCancel: capability.supportsCancel,
    approvalPolicy: capability.approvalPolicy,
    timeoutMs: capability.timeoutMs,
    policyDigest: capability.policyDigest,
    maxAttempts: capability.maxAttempts,
  };
}

function buildProviderLookupRequest(
  operation: ToolOperation,
  intent: OperationIntentRecord,
  capability: RegisteredToolCapability,
): ProviderLookupRequest {
  return {
    operationId: operation.id,
    ...(operation.executionId ? { executionId: operation.executionId } : {}),
    ...(operation.providerIdentity ? { providerIdentity: operation.providerIdentity } : {}),
    ...(operation.attemptId ? { attemptId: operation.attemptId } : {}),
    attemptEpoch: operation.attemptEpoch,
    capabilityId: capability.capabilityId,
    executionTarget: capability.executionTarget,
    inputDigest: operation.canonicalInputDigest,
    ...(intent.inputRef ? { inputRef: intent.inputRef } : {}),
    ...(intent.targetRef ? { targetRef: intent.targetRef } : {}),
    ...(intent.resourceGeneration !== undefined
      ? { resourceGeneration: intent.resourceGeneration }
      : {}),
    timeoutMs: capability.timeoutMs,
  };
}

function buildLookupEntry(lookupResult: ProviderLookupResult): Record<string, unknown> {
  if (lookupResult.status === 'observed') {
    return {
      status: 'observed_nonterminal',
      observationStatus: validateProviderObservation(lookupResult.observation).status,
      ...(lookupResult.providerIdentity ? { providerIdentity: lookupResult.providerIdentity } : {}),
      ...(lookupResult.evidence ? { evidence: lookupResult.evidence } : {}),
    };
  }
  return {
    status: lookupResult.status,
    ...(lookupResult.status === 'inconclusive' && lookupResult.reason
      ? { reason: lookupResult.reason }
      : {}),
    ...(lookupResult.evidence ? { evidence: lookupResult.evidence } : {}),
  };
}

function resolvePendingDispatchInput(
  inputs: DispatchOperationBatchInput['inputs'],
  operationId: OperationId,
): unknown {
  return inputs && hasOwn(inputs, operationId) ? inputs[operationId] : undefined;
}

function resolveBlockedState(
  blocked: boolean,
  batch: OperationBatchView['batch'],
): boolean {
  return blocked || batch.state === 'blocked';
}

class DefaultOperationCoordinator implements OperationCoordinator {
  private readonly store: OperationStore;
  private readonly registry: ToolCapabilityRegistry;
  private readonly policyEvaluator?: ApprovalPolicyEvaluator;

  constructor(options: OperationCoordinatorOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.policyEvaluator = options.policyEvaluator;
  }

  async commitBatch(input: CommitOperationBatchInput): Promise<OperationBatchCommitResult> {
    const plans = input.operations.map((operation) => (
      this.buildIntentPlan(input.fence, operation, input.policyContext)
    ));
    return this.store.commitBatch({
      fence: input.fence,
      batchKey: input.batchKey,
      operations: plans,
    });
  }

  async intentOperation(input: IntentOperationInput): Promise<OperationBatchCommitResult> {
    const operationId = input.operationId
      ?? (`operation:${randomUUID()}` as OperationId);
    const plan = this.buildIntentPlan(input.fence, { ...input, operationId }, input.policyContext);
    return this.store.commitBatch({
      fence: input.fence,
      batchKey: `__single__:${operationId}`,
      operations: [plan],
    });
  }

  private buildIntentPlan(
    fence: RunFence,
    operation: OperationIntentInput,
    policyContext?: Record<string, unknown>,
  ): OperationIntentPlan {
    requireText(operation.operationKey, 'operationKey');
    requireText(operation.capabilityId, 'capabilityId');
    const operationId = operation.operationId
      ?? (`operation:${randomUUID()}` as OperationId);
    requireText(operationId, 'operationId');
    const capability = this.registry.require(operation.capabilityId);
    const inputDigest = canonicalInputDigest(operation.input);
    const approvalRequired = this.evaluateApprovalRequired(capability, {
      capability,
      operationId,
      operationKey: operation.operationKey,
      inputDigest,
      inputRef: operation.inputRef,
      targetRef: operation.targetRef,
      resourceGeneration: operation.resourceGeneration,
      context: policyContext,
    });
    const approvalExpiresAt = approvalRequired ? operation.approvalExpiresAt : undefined;
    const approvalScopes = approvalRequired && operation.approvalScopes
      ? normalizeApprovalScopes(operation.approvalScopes)
      : undefined;
    const approvalId = approvalRequired ? operation.approvalId : undefined;
    const requestedBy = approvalRequired ? operation.requestedBy : undefined;
    const capabilitySnapshot = snapshotOf(capability);
    const intentDigest = computeIntentDigest({
      runId: fence.runId,
      attemptId: fence.attemptId,
      attemptEpoch: fence.epoch,
      operationKey: operation.operationKey,
      inputDigest,
      inputRef: operation.inputRef,
      targetRef: operation.targetRef,
      resourceGeneration: operation.resourceGeneration,
      capability: capabilitySnapshot,
      approvalRequired,
      approvalExpiresAt,
      approvalScopes,
    });
    return {
      operationId,
      operationKey: operation.operationKey,
      ...(operation.sandboxResourceId !== undefined
        ? { sandboxResourceId: operation.sandboxResourceId }
        : {}),
      inputDigest,
      ...(operation.inputRef !== undefined ? { inputRef: operation.inputRef } : {}),
      ...(operation.targetRef !== undefined ? { targetRef: operation.targetRef } : {}),
      ...(operation.resourceGeneration !== undefined
        ? { resourceGeneration: operation.resourceGeneration }
        : {}),
      capability: capabilitySnapshot,
      intentDigest,
      approvalRequired,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(approvalExpiresAt !== undefined ? { approvalExpiresAt } : {}),
      ...(approvalScopes !== undefined ? { approvalScopes } : {}),
      ...(requestedBy !== undefined ? { requestedBy } : {}),
    };
  }

  private evaluateApprovalRequired(
    capability: RegisteredToolCapability,
    input: ApprovalPolicyEvaluationInput,
  ): boolean {
    if (capability.approvalPolicy === 'never') return false;
    if (capability.approvalPolicy === 'always') return true;
    if (!this.policyEvaluator) return true;
    try {
      return this.policyEvaluator(input) !== 'not_required';
    } catch {
      return true;
    }
  }

  async dispatchBatch(input: DispatchOperationBatchInput): Promise<DispatchOperationBatchResult> {
    const initial = await this.store.getBatch(input.batchId);
    if (!initial) {
      throw new OperationNotFoundError(`Operation batch ${input.batchId} does not exist.`);
    }
    if (input.inputs) {
      for (const operation of initial.operations) {
        if (!hasOwn(input.inputs, operation.id)) continue;
        const intent = await this.store.getOperationIntent(operation.id);
        if (!intent) throw new ExecutionSchemaError(`Operation ${operation.id} is missing its intent.`);
        this.assertDispatchInputDigest(input.inputs[operation.id], operation.id, intent);
      }
    }
    const validations = await this.buildBatchValidations(initial, input.policyContext);
    const prepared = await this.store.prepareBatchDispatch({
      fence: input.fence,
      batchId: input.batchId,
      validations,
    });
    if (prepared.pending.length === 0) {
      const fresh = await this.store.getBatch(input.batchId);
      return {
        batch: fresh?.batch ?? prepared.batch,
        outcomes: [],
        blocked: (fresh?.batch ?? prepared.batch).state === 'blocked',
      };
    }
    const outcomes: OperationDispatchOutcome[] = [];
    let blocked = false;
    for (const pending of prepared.pending) {
      const currentCapability = this.requirePendingDispatchCapability(pending);
      const approvalRequiredNow = this.evaluateDispatchApprovalRequired(
        currentCapability,
        pending.intent,
        input.policyContext,
      );
      const started = await this.store.beginOperationDispatch({
        fence: input.fence,
        operationId: pending.operation.id,
        capability: snapshotOf(currentCapability),
        approvalRequiredNow,
      });
      const dispatched = await this.executeStartedDispatch({
        fence: input.fence,
        started,
        provider: input.provider,
        rawInput: resolvePendingDispatchInput(input.inputs, pending.operation.id),
        policyContext: input.policyContext,
      });
      outcomes.push(dispatched.outcome);
      if (dispatched.blocked) {
        blocked = true;
        break;
      }
    }
    const fresh = await this.store.getBatch(input.batchId);
    if (!fresh) throw new ExecutionSchemaError(`Operation batch ${input.batchId} disappeared.`);
    return {
      batch: fresh.batch,
      outcomes,
      blocked: resolveBlockedState(blocked, fresh.batch),
    };
  }

  private assertDispatchInputDigest(
    providedInput: unknown,
    operationId: OperationId,
    intent: OperationIntentRecord,
  ): void {
    if (canonicalInputDigest(providedInput) !== intent.inputDigest) {
      throw new OperationValidationError(
        `Provided input for ${operationId} does not match the persisted intent digest.`,
        'OPERATION_INPUT_DIGEST_MISMATCH',
      );
    }
  }

  private requirePendingDispatchCapability(
    pending: PreparedOperationDispatch,
  ): RegisteredToolCapability {
    const currentCapability = this.registry.get(pending.intent.capability.capabilityId);
    if (!currentCapability) {
      throw new ApprovalValidationError(
        'approval_policy_missing',
        `Trusted capability ${pending.intent.capability.capabilityId} is no longer registered.`,
        { operationId: pending.operation.id },
      );
    }
    return currentCapability;
  }

  private async buildBatchValidations(
    view: OperationBatchView,
    policyContext?: Record<string, unknown>,
  ): Promise<BatchDispatchValidation[]> {
    if (view.batch.state === 'blocked' || view.batch.state === 'abandoned') return [];
    const validations: BatchDispatchValidation[] = [];
    for (const operation of view.operations) {
      if (isTerminalOperationState(operation.state) || operation.state === 'running') continue;
      const intent = await this.store.getOperationIntent(operation.id);
      if (!intent) throw new ExecutionSchemaError(`Operation ${operation.id} is missing its intent.`);
      const capability = this.registry.get(intent.capability.capabilityId);
      if (!capability) {
        throw new ApprovalValidationError(
          'approval_policy_missing',
          `Trusted capability ${intent.capability.capabilityId} is no longer registered.`,
          { operationId: operation.id },
        );
      }
      validations.push({
        operationId: operation.id,
        capability: snapshotOf(capability),
        approvalRequiredNow: this.evaluateDispatchApprovalRequired(
          capability,
          intent,
          policyContext,
        ),
      });
    }
    return validations;
  }

  private evaluateDispatchApprovalRequired(
    capability: RegisteredToolCapability,
    intent: OperationIntentRecord,
    policyContext?: Record<string, unknown>,
  ): boolean {
    return this.evaluateApprovalRequired(capability, {
      capability,
      operationId: intent.operationId,
      operationKey: intent.operationKey,
      inputDigest: intent.inputDigest,
      inputRef: intent.inputRef,
      targetRef: intent.targetRef,
      resourceGeneration: intent.resourceGeneration,
      context: policyContext,
    });
  }

  private async executeStartedDispatch(input: {
    readonly fence: RunFence;
    readonly started: Awaited<ReturnType<OperationStore['beginOperationDispatch']>>;
    readonly provider: OperationProviderAdapter;
    readonly rawInput: unknown;
    readonly policyContext?: Record<string, unknown>;
  }): Promise<{ outcome: OperationDispatchOutcome; blocked: boolean }> {
    let executionId = input.started.executionId;
    let attemptNumber = input.started.attemptNumber;
    const intent = input.started.intent;
    while (true) {
      const request: ProviderDispatchRequest = {
        operationId: input.started.operation.id,
        executionId,
        attemptId: input.fence.attemptId,
        attemptEpoch: input.fence.epoch,
        attemptNumber,
        capabilityId: intent.capability.capabilityId,
        executionTarget: intent.capability.executionTarget,
        effectClass: intent.capability.effectClass,
        ...(intent.capability.idempotencyScope
          ? { idempotencyScope: intent.capability.idempotencyScope }
          : {}),
        inputDigest: intent.inputDigest,
        ...(intent.inputRef ? { inputRef: intent.inputRef } : {}),
        ...(intent.targetRef ? { targetRef: intent.targetRef } : {}),
        ...(intent.resourceGeneration !== undefined
          ? { resourceGeneration: intent.resourceGeneration }
          : {}),
        timeoutMs: intent.capability.timeoutMs,
        ...(input.rawInput !== undefined ? { input: input.rawInput } : {}),
      };
      const observation = await this.callProvider(input.provider, request);
      if (observation.status === 'unknown') {
        const retryCapability = this.registry.get(intent.capability.capabilityId);
        const approvalRequiredNow = retryCapability
          ? this.evaluateDispatchApprovalRequired(retryCapability, intent, input.policyContext)
          : true;
        const unknown = await this.store.recordOperationUnknown({
          operationId: input.started.operation.id,
          executionId,
          reason: observation.reason,
          providerIdentity: observation.providerIdentity,
          evidence: observation.evidence,
          allowRetry: true,
          ...(retryCapability ? { capability: snapshotOf(retryCapability) } : {}),
          approvalRequiredNow,
          fence: input.fence,
        });
        if (unknown.retry) {
          executionId = unknown.retry.executionId;
          attemptNumber = unknown.retry.attemptNumber;
          continue;
        }
        return {
          blocked: true,
          outcome: {
            operationId: input.started.operation.id,
            state: unknown.operation.state,
            attempts: unknown.attempts,
            executionId,
            ...(observation.providerIdentity
              ? { providerIdentity: observation.providerIdentity }
              : {}),
            ...(unknown.reconciliationCase
              ? { reconciliationCaseId: unknown.reconciliationCase.id }
              : {}),
            reason: observation.reason,
          },
        };
      }
      const observed = await this.store.recordOperationObservation({
        operationId: input.started.operation.id,
        executionId,
        observation,
        fence: input.fence,
      });
      return {
        blocked: false,
        outcome: {
          operationId: input.started.operation.id,
          state: observed.operation.state,
          attempts: attemptNumber,
          executionId,
          ...(observation.providerIdentity
            ? { providerIdentity: observation.providerIdentity }
            : {}),
          ...(observation.status === 'completed' ? { outcome: observation.outcome } : {}),
        },
      };
    }
  }

  private async callProvider(
    provider: OperationProviderAdapter,
    request: ProviderDispatchRequest,
  ): Promise<ProviderOperationObservation> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<ProviderOperationObservation>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: 'unknown', reason: 'provider_timeout' });
        }, request.timeoutMs);
      });
      const result = await Promise.race([
        provider.dispatch({ ...request, signal: controller.signal }),
        timeout,
      ]);
      return validateProviderObservation(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'unknown', reason: `provider_error:${message}`.slice(0, 1000) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async observeOperation(input: ObserveOperationInput): Promise<OperationObservationResult> {
    const observation = validateProviderObservation(input.observation);
    if (observation.status !== 'unknown') {
      return this.store.recordOperationObservation({
        operationId: input.operationId,
        executionId: input.executionId,
        observation,
        fence: input.fence,
      });
    }
    const operation = await this.store.getOperation(input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intent = await this.store.getOperationIntent(input.operationId);
    const capability = intent ? this.registry.get(intent.capability.capabilityId) : undefined;
    const unknown = await this.store.recordOperationUnknown({
      operationId: input.operationId,
      executionId: input.executionId,
      reason: observation.reason,
      providerIdentity: observation.providerIdentity,
      evidence: observation.evidence,
      allowRetry: false,
      ...(capability ? { capability: snapshotOf(capability) } : {}),
      approvalRequiredNow: false,
      fence: input.fence,
    });
    return toOperationObservationResult(unknown);
  }

  async recordOutOfBandObservation(
    input: RecordOutOfBandObservationInput,
  ): Promise<OperationObservationResult> {
    validateOutOfBandAudit(input.operator, input.evidence);
    const observation = validateProviderObservation(input.observation);
    return this.store.recordOutOfBandObservation({
      operationId: input.operationId,
      executionId: input.executionId,
      observation,
      operator: input.operator,
      evidence: input.evidence,
    });
  }

  async requestApproval(input: RequestOperationApprovalInput): Promise<BoundApprovalRecord> {
    const operation = await this.store.getOperation(input.operationId);
    if (!operation) {
      throw new OperationNotFoundError(`Operation ${input.operationId} does not exist.`);
    }
    const intent = await this.store.getOperationIntent(input.operationId);
    if (!intent) throw new ExecutionSchemaError(`Operation ${input.operationId} is missing its intent.`);
    const capability = this.registry.get(intent.capability.capabilityId);
    if (!capability) {
      throw new ApprovalValidationError(
        'approval_policy_missing',
        `Trusted capability ${intent.capability.capabilityId} is no longer registered.`,
        { operationId: input.operationId },
      );
    }
    return this.store.createApprovalRequest({
      ...input,
      capability: snapshotOf(capability),
    });
  }

  async resolveApproval(input: ResolveOperationApprovalInput): Promise<ResolveApprovalResult> {
    requireText(input.resolvedBy, 'resolvedBy');
    if (input.decision !== 'approved' && input.decision !== 'rejected') {
      throw new OperationValidationError('Approval decision must be approved or rejected.');
    }
    const approval = await this.store.getApproval(input.approvalId);
    if (!approval) throw new OperationNotFoundError(`Approval ${input.approvalId} does not exist.`);
    const intent = await this.store.getOperationIntent(approval.operationId);
    if (!intent) throw new ExecutionSchemaError(`Operation ${approval.operationId} is missing its intent.`);
    const capability = this.registry.get(intent.capability.capabilityId);
    if (!capability) {
      throw new ApprovalValidationError(
        'approval_policy_missing',
        `Trusted capability ${intent.capability.capabilityId} is no longer registered.`,
        { operationId: approval.operationId, approvalId: approval.id },
      );
    }
    const fence = input.assertFence ? input.assertFence() : input.fence;
    return this.store.resolveApproval({
      approvalId: input.approvalId,
      decision: input.decision,
      resolvedBy: input.resolvedBy,
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
      capability: snapshotOf(capability),
      ...(fence ? { fence } : {}),
    });
  }

  async reconcile(command: ReconciliationCommand): Promise<ReconciliationApplyResult> {
    const kind = command && typeof command === 'object'
      ? (command as { kind?: unknown }).kind
      : undefined;
    if (typeof kind !== 'string' || !SUPPORTED_RECONCILIATION_KINDS.has(kind)) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_ACTION_UNSUPPORTED',
        `Unsupported reconciliation action: ${String(kind ?? 'unknown')}.`,
        409,
      );
    }
    requireText(command.caseId, 'caseId');
    requireText(command.operator, 'operator');
    if (!Number.isSafeInteger(command.expectedVersion) || command.expectedVersion <= 0) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_VERSION_INVALID',
        'expectedVersion must be a positive integer.',
        400,
      );
    }
    if (command.kind === 'lookup') return this.reconcileLookup(command);
    if (command.kind === 'record_observed_effect') {
      const evidence = requireEvidence(
        command.evidence,
        'RECONCILIATION_EVIDENCE_REQUIRED',
        'Observed effect reconciliation',
      );
      if (!isBusinessOutcome(command.outcome)) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OUTCOME_REQUIRED',
          'Observed effect reconciliation requires a concrete business outcome.',
          400,
        );
      }
      return this.store.applyReconciliation({
        action: 'observed_effect',
        caseId: command.caseId,
        expectedVersion: command.expectedVersion,
        operator: command.operator,
        evidence,
        observation: {
          status: 'completed',
          outcome: command.outcome,
          evidence,
        },
      });
    }
    if (command.kind === 'confirm_not_executed') {
      const evidence = requireConfirmationEvidence(command.evidence);
      return this.store.applyReconciliation({
        action: 'confirm_not_executed',
        caseId: command.caseId,
        expectedVersion: command.expectedVersion,
        operator: command.operator,
        evidence,
      });
    }
    const reason = requireText(command.reason, 'reason');
    const evidence = command.evidence === undefined
      ? undefined
      : requireEvidence(command.evidence, 'RECONCILIATION_EVIDENCE_INVALID', 'Run abandonment');
    return this.store.applyReconciliation({
      action: 'abandon_run',
      caseId: command.caseId,
      expectedVersion: command.expectedVersion,
      operator: command.operator,
      reason,
      ...(evidence ? { evidence } : {}),
    });
  }

  private async reconcileLookup(
    command: Extract<ReconciliationCommand, { kind: 'lookup' }>,
  ): Promise<ReconciliationApplyResult> {
    const reconciliationCase = await this.store.getReconciliationCase(command.caseId);
    const operationId = this.requireLookupCaseOperationId(reconciliationCase, command);
    const operation = await this.store.getOperation(operationId);
    if (!operation) throw new ExecutionSchemaError(`Operation ${operationId} is missing.`);
    const intent = await this.store.getOperationIntent(operationId);
    if (!intent) throw new ExecutionSchemaError(`Operation ${operationId} is missing its intent.`);
    const capability = this.requireLookupCapability(command, intent, operation);
    const request = buildProviderLookupRequest(operation, intent, capability);
    const lookupResult = await this.callLookup(command.provider, request);
    if (lookupResult.status === 'observed') {
      const observation = validateProviderObservation(lookupResult.observation);
      if (['completed', 'failed', 'canceled'].includes(observation.status)) {
        return this.applyObservedLookupReconciliation(
          command,
          operation,
          lookupResult,
          observation,
        );
      }
    }
    return this.store.applyReconciliation({
      action: 'lookup_inconclusive',
      caseId: command.caseId,
      expectedVersion: command.expectedVersion,
      operator: command.operator,
      evidence: command.evidence ?? {},
      lookup: buildLookupEntry(lookupResult),
    });
  }

  private requireLookupCaseOperationId(
    reconciliationCase: ReconciliationCase | undefined,
    command: Extract<ReconciliationCommand, { kind: 'lookup' }>,
  ): OperationId {
    if (!reconciliationCase) {
      throw new OperationNotFoundError(`Reconciliation case ${command.caseId} does not exist.`);
    }
    if (reconciliationCase.version !== command.expectedVersion) {
      throw new ReconciliationVersionConflictError(
        command.expectedVersion,
        reconciliationCase.version,
      );
    }
    if (reconciliationCase.state !== 'open' && reconciliationCase.state !== 'in_progress') {
      throw new ReconciliationValidationError(
        'RECONCILIATION_CASE_CLOSED',
        `Reconciliation case ${command.caseId} is ${reconciliationCase.state}.`,
        409,
      );
    }
    if (!reconciliationCase.operationId) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_OPERATION_REQUIRED',
        `Reconciliation case ${command.caseId} is not bound to an operation.`,
        409,
      );
    }
    return reconciliationCase.operationId;
  }

  private requireLookupCapability(
    command: Extract<ReconciliationCommand, { kind: 'lookup' }>,
    intent: OperationIntentRecord,
    operation: ToolOperation,
  ): RegisteredToolCapability {
    const capability = this.registry.get(intent.capability.capabilityId);
    if (!capability) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_CAPABILITY_UNAVAILABLE',
        `Trusted capability ${intent.capability.capabilityId} is unavailable.`,
        409,
      );
    }
    if (!capability.supportsLookup || !command.provider.lookup) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_LOOKUP_UNSUPPORTED',
        `Operation ${operation.id} or its provider does not support lookup.`,
        409,
      );
    }
    return capability;
  }

  private applyObservedLookupReconciliation(
    command: Extract<ReconciliationCommand, { kind: 'lookup' }>,
    operation: ToolOperation,
    lookupResult: Extract<ProviderLookupResult, { status: 'observed' }>,
    observation: ProviderOperationObservation,
  ): Promise<ReconciliationApplyResult> {
    return this.store.applyReconciliation({
      action: 'observed_effect',
      caseId: command.caseId,
      expectedVersion: command.expectedVersion,
      operator: command.operator,
      evidence: {
        ...(command.evidence ?? {}),
        ...(lookupResult.evidence ?? {}),
      },
      observation,
      ...(lookupResult.providerIdentity ?? operation.providerIdentity
        ? { providerIdentity: lookupResult.providerIdentity ?? operation.providerIdentity }
        : {}),
    });
  }

  private async callLookup(
    provider: OperationProviderAdapter,
    request: ProviderLookupRequest,
  ): Promise<ProviderLookupResult> {
    if (!provider.lookup) {
      return {
        status: 'inconclusive',
        reason: 'provider_lookup_unavailable',
        evidence: { source: 'operation_coordinator' },
      };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<ProviderLookupResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({
            status: 'inconclusive',
            reason: 'provider_lookup_timeout',
            evidence: { source: 'operation_coordinator' },
          });
        }, request.timeoutMs);
      });
      const result = await Promise.race([
        provider.lookup({ ...request, signal: controller.signal }),
        timeout,
      ]);
      if (!result || typeof result !== 'object') {
        return { status: 'inconclusive', reason: 'invalid_lookup_response' };
      }
      if (result.status === 'observed' || result.status === 'not_found' || result.status === 'inconclusive') {
        return result;
      }
      return { status: 'inconclusive', reason: 'unsupported_lookup_status' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'inconclusive',
        reason: `provider_lookup_error:${message}`.slice(0, 1000),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async recoverAfterRestart(
    input?: RecoverOperationsRecord,
  ): Promise<RecoverOperationsResult> {
    return this.store.recoverAfterRestart(input);
  }

  async getTurnBarrier(runId: RunId): Promise<OperationTurnBarrier> {
    return this.store.getTurnBarrier(runId);
  }

  async assertTurnAllowed(runId: RunId): Promise<void> {
    const barrier = await this.store.getTurnBarrier(runId);
    if (!barrier.allowed) {
      throw new OperationBarrierError(
        barrier.blockers[0] ?? {
          kind: 'active_batch',
          message: `Run ${runId} has an active operation barrier.`,
        },
      );
    }
  }

  async getBatch(batchId: string): Promise<OperationBatchView | undefined> {
    return this.store.getBatch(batchId);
  }

  async listOperations(runId: RunId): Promise<readonly ToolOperation[]> {
    return this.store.listOperations(runId);
  }

  async listBatches(runId: RunId): Promise<readonly OperationBatch[]> {
    return this.store.listBatches(runId);
  }

  async getOperation(operationId: OperationId): Promise<ToolOperation | undefined> {
    return this.store.getOperation(operationId);
  }

  async getReconciliationCase(caseId: string) {
    return this.store.getReconciliationCase(caseId);
  }

  async listReconciliationCases(runId: RunId) {
    return this.store.listReconciliationCases(runId);
  }

  async openRunReconciliationCase(input: OpenRunReconciliationCaseInput) {
    return this.store.openRunReconciliationCase(input);
  }
}

export function createOperationCoordinator(
  options: OperationCoordinatorOptions,
): OperationCoordinator {
  return new DefaultOperationCoordinator(options);
}
