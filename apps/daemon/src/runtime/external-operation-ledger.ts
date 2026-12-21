import type {
  AgentTask,
  ApprovalRequest,
  ExternalRunOperationLedger,
  ExternalRunOperationSummary,
  OperationApprovalResolveInput,
  ReconciliationResolveInput,
  RunId,
} from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import { asOperationId, asPrincipalId, asRunId } from '../execution/run-contracts.js';
import {
  OperationNotFoundError,
  OperationStateConflictError,
  ReconciliationValidationError,
  type ReconciliationApplyResult,
  type ReconciliationCommand,
} from '../execution/operation-exports.js';

interface AuthorizedRunTarget {
  readonly task?: AgentTask;
  readonly threadId: string;
}

export interface ExternalOperationLedgerDeps {
  readonly onRunQueued?: (input: {
    readonly runId: string;
    readonly caseId: string;
    readonly threadId: string;
  }) => void | Promise<void>;
}

/**
 * Authenticated external-facing view of the Operation ledger. The caller
 * resolves the authenticated principal and Run ownership; this service only
 * applies Run-scoped reads, approval authority and reconciliation commands.
 * Provider implementations for lookup are resolved exclusively through the
 * store's trusted capability registry, never from request input.
 */
export class ExternalOperationLedgerService {
  constructor(
    private readonly store: LocalCoreAcpStore,
    private readonly deps: ExternalOperationLedgerDeps = {},
  ) {}

  async listRunOperations(
    runId: string,
    target: AuthorizedRunTarget,
  ): Promise<ExternalRunOperationLedger> {
    const run = await this.store.runCoordinator.getRun(asRunId(runId));
    const [operations, batches, reconciliationCases] = await Promise.all([
      this.store.operations.coordinator.listOperations(asRunId(runId)),
      this.store.operations.coordinator.listBatches(asRunId(runId)),
      this.store.operations.coordinator.listReconciliationCases(asRunId(runId)),
    ]);
    const approvalIds = new Set(
      operations.flatMap((operation) => operation.approvalId ? [operation.approvalId] : []),
    );
    const approvals = target.threadId
      ? this.store.listRunApprovals(target.threadId, runId).filter((approval) => (
          approvalIds.has(approval.approvalId)
          || this.store.operations.isApprovalBound(approval.approvalId)
        ))
      : [];
    return {
      runId,
      mode: run?.kind === 'external' ? 'managed' : 'compatibility',
      operations: [...operations],
      batches: [...batches],
      reconciliationCases: [...reconciliationCases],
      approvals,
    };
  }

  async resolveReconciliationCase(
    runId: string,
    caseId: string,
    input: ReconciliationResolveInput,
    operatorId: string,
    target: AuthorizedRunTarget,
  ): Promise<ReconciliationApplyResult> {
    const existing = await this.store.operations.coordinator.getReconciliationCase(caseId);
    if (!existing) {
      throw new OperationNotFoundError(`Reconciliation case ${caseId} does not exist.`);
    }
    if (String(existing.runId) !== runId) {
      throw new ReconciliationValidationError(
        'RECONCILIATION_CASE_RUN_MISMATCH',
        `Reconciliation case ${caseId} does not belong to Run ${runId}.`,
        409,
      );
    }
    const operator = asPrincipalId(operatorId);
    const command = await this.buildReconciliationCommand(
      existing.operationId,
      caseId,
      input,
      operator,
    );
    const result = await this.store.operations.coordinator.reconcile(command);
    const thread = target.threadId ? this.store.getThreadRow(target.threadId) : undefined;
    this.store.createAuditEvent({
      type: 'operation.reconciled',
      ...(thread?.workspace_id ? { workspaceId: thread.workspace_id } : {}),
      ...(target.task?.taskId ? { taskId: target.task.taskId } : {}),
      actor: operator,
      summary: `Operation reconciliation ${input.action} for ${caseId}.`,
      riskLevel: 'high',
      metadata: {
        runId,
        caseId,
        action: input.action,
        expectedVersion: input.expectedVersion,
        resultingVersion: result.case.version,
        resultingState: result.case.state,
        ...(result.case.resolution ? { resolution: result.case.resolution } : {}),
        ...(result.operation
          ? { operationId: String(result.operation.id), operationState: result.operation.state }
          : {}),
        scope: existing.operationId ? 'operation' : 'run',
      },
    });
    if (result.run?.lifecycleState === 'queued' && target.threadId) {
      try {
        await this.deps.onRunQueued?.({
          runId,
          caseId,
          threadId: target.threadId,
        });
      } catch {}
    }
    return result;
  }

  async resolveOperationApproval(
    runId: string,
    approvalId: string,
    input: OperationApprovalResolveInput,
    operatorId: string,
  ): Promise<ApprovalRequest> {
    const approval = this.store.getApprovalRequest(approvalId);
    if (!approval) {
      throw new OperationNotFoundError(`Approval ${approvalId} does not exist.`);
    }
    if (approval.runId !== runId) {
      throw new OperationStateConflictError(
        'APPROVAL_RUN_MISMATCH',
        `Approval ${approvalId} does not belong to Run ${runId}.`,
      );
    }
    if (!this.store.operations.isApprovalBound(approvalId)) {
      throw new OperationStateConflictError(
        'OPERATION_APPROVAL_REQUIRED',
        `Approval ${approvalId} is not bound to a managed Operation.`,
      );
    }
    return await this.store.operations.resolveApprovalRequestAuthoritative(approvalId, {
      status: input.decision,
      resolvedBy: operatorId,
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
    });
  }

  async summarize(runId: RunId, threadId: string): Promise<ExternalRunOperationSummary> {
    return this.summarizeSync(runId, threadId);
  }

  summarizeSync(runId: RunId, threadId: string): ExternalRunOperationSummary {
    const operations = this.store.operations.listOperationsSync(String(runId));
    const cases = this.store.operations.listReconciliationCasesSync(String(runId));
    const approvalIds = new Set(
      operations.flatMap((operation) => operation.approvalId ? [operation.approvalId] : []),
    );
    const pendingApprovals = threadId
      ? this.store.listRunApprovals(threadId, String(runId)).filter((approval) => (
          approval.status === 'pending'
          && (approvalIds.has(approval.approvalId) || this.store.operations.isApprovalBound(approval.approvalId))
        )).length
      : 0;
    const activeStates = new Set(['proposed', 'waiting_approval', 'accepted', 'dispatching', 'running']);
    return {
      total: operations.length,
      active: operations.filter((operation) => activeStates.has(operation.state)).length,
      unknown: operations.filter((operation) => operation.state === 'unknown').length,
      needsReconciliation: operations.filter((operation) => operation.state === 'needs_reconciliation').length,
      pendingApprovals,
      openReconciliationCases: cases.filter((entry) => entry.state === 'open' || entry.state === 'in_progress').length,
    };
  }

  private async buildReconciliationCommand(
    operationId: string | undefined,
    caseId: string,
    input: ReconciliationResolveInput,
    operator: ReturnType<typeof asPrincipalId>,
  ): Promise<ReconciliationCommand> {
    const base = {
      caseId,
      expectedVersion: input.expectedVersion,
      operator,
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    };
    if (input.action === 'lookup') {
      if (!operationId) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OPERATION_REQUIRED',
          `Reconciliation case ${caseId} is not bound to an operation.`,
          409,
        );
      }
      const intent = await this.store.operations.store.getOperationIntent(asOperationId(operationId));
      if (!intent) {
        throw new OperationNotFoundError(`Operation ${operationId} has no persisted intent.`);
      }
      const provider = this.store.operations.providers.get(intent.capability.capabilityId);
      if (!provider) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_LOOKUP_UNAVAILABLE',
          `No trusted lookup provider is registered for capability ${intent.capability.capabilityId}.`,
          409,
        );
      }
      return { kind: 'lookup', ...base, provider };
    }
    if (input.action === 'record_observed_effect') {
      if (!operationId) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OPERATION_REQUIRED',
          `Reconciliation case ${caseId} is not bound to an operation.`,
          409,
        );
      }
      if (!input.outcome) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OUTCOME_REQUIRED',
          'Observed effect reconciliation requires a concrete business outcome.',
          400,
        );
      }
      return {
        kind: 'record_observed_effect',
        ...base,
        evidence: input.evidence ?? {},
        outcome: input.outcome,
      };
    }
    if (input.action === 'confirm_not_executed') {
      if (!operationId) {
        throw new ReconciliationValidationError(
          'RECONCILIATION_OPERATION_REQUIRED',
          `Reconciliation case ${caseId} is not bound to an operation.`,
          409,
        );
      }
      return {
        kind: 'confirm_not_executed',
        ...base,
        evidence: input.evidence ?? {},
      };
    }
    return {
      kind: 'abandon_run',
      ...base,
      reason: String(input.reason || ''),
    };
  }
}
