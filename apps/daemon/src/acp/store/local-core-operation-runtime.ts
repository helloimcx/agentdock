import type { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalRequest,
  ApprovalRequestResolveInput,
  OperationId,
  ReconciliationCase,
  ToolOperation,
} from '@cc/superai-contracts';
import {
  OperationProviderRegistry,
  OperationValidationError,
  SqliteOperationStore,
  createOperationCoordinator,
  createToolCapabilityRegistry,
  type CancelUndispatchedOperationResult,
  type OperationBatch,
  type OperationCoordinator,
  type OperationProviderAdapter,
  type RecordObservedOperationRecord,
  type RegisteredToolCapability,
  type ToolCapabilityDefinition,
  type ToolCapabilityRegistry,
} from '../../execution/operation-exports.js';
import { asPrincipalId, asRunId, type RunFence } from '../../execution/run-contracts.js';
import type { LocalSecurityStore } from './security-store.js';

export interface AuthoritativeApprovalResolveInput extends ApprovalRequestResolveInput {
  readonly fence?: RunFence;
  readonly assertFence?: () => RunFence;
}

/**
 * Owns the Operation ledger wiring for `LocalCoreAcpStore`: trusted capability
 * registration, provider lookup wiring, Run-scoped ledger reads, and the
 * authoritative approval path that revalidates binding, expiry, epoch and
 * capability policy before resolving. Operation-bound approvals fail closed on
 * the legacy security path so they cannot bypass the ledger.
 */
export class LocalCoreOperationRuntime {
  readonly store: SqliteOperationStore;
  readonly registry: ToolCapabilityRegistry;
  readonly coordinator: OperationCoordinator;
  readonly providers: OperationProviderRegistry;

  constructor(
    private readonly security: LocalSecurityStore,
    db: DatabaseSync,
  ) {
    this.store = new SqliteOperationStore(db);
    this.registry = createToolCapabilityRegistry();
    this.coordinator = createOperationCoordinator({
      store: this.store,
      registry: this.registry,
    });
    this.providers = new OperationProviderRegistry();
  }

  registerCapability(definition: ToolCapabilityDefinition): RegisteredToolCapability {
    return this.registry.register(definition);
  }

  registerProvider(capabilityId: string, adapter: OperationProviderAdapter): void {
    this.providers.register(capabilityId, adapter);
  }

  listOperations(runId: string): Promise<readonly ToolOperation[]> {
    return this.coordinator.listOperations(asRunId(runId));
  }

  listOperationsSync(runId: string): readonly ToolOperation[] {
    return this.store.listOperationsSync(asRunId(runId));
  }

  recordObservedOperation(input: RecordObservedOperationRecord): Promise<ToolOperation> {
    return this.store.recordObservedOperation(input);
  }

  async cancelUndispatchedOperation(input: {
    readonly operationId: OperationId;
    readonly fence: RunFence;
    readonly reason: string;
    readonly resolvedBy: string;
  }): Promise<CancelUndispatchedOperationResult> {
    const resolvedBy = asPrincipalId(input.resolvedBy.trim() || 'local');
    const result = await this.store.cancelUndispatched({
      operationId: input.operationId,
      fence: input.fence,
      reason: input.reason,
      resolvedBy,
    });
    if (['waiting_approval', 'accepted'].includes(result.previousState)) {
      const approval = result.operation.approvalId
        ? this.security.getApprovalRequest(result.operation.approvalId)
        : undefined;
      this.security.createAuditEvent({
        type: approval ? 'approval.resolved' : 'permission.changed',
        ...(approval?.workspaceId ? { workspaceId: approval.workspaceId } : {}),
        ...(approval?.taskId ? { taskId: approval.taskId } : {}),
        ...(result.operation.approvalId ? { approvalId: result.operation.approvalId } : {}),
        actor: resolvedBy,
        summary: `Managed ACP operation canceled before dispatch: ${input.reason}`,
        riskLevel: 'high',
        metadata: {
          operationId: String(result.operation.id),
          runId: String(result.operation.runId),
          previousState: result.previousState,
          state: result.operation.state,
          reason: input.reason,
          undispatched: true,
          attemptId: input.fence.attemptId,
          attemptEpoch: input.fence.epoch,
        },
      });
    }
    return result;
  }

  listBatches(runId: string): Promise<readonly OperationBatch[]> {
    return this.coordinator.listBatches(asRunId(runId));
  }

  listReconciliationCases(runId: string): Promise<readonly ReconciliationCase[]> {
    return this.coordinator.listReconciliationCases(asRunId(runId));
  }

  listReconciliationCasesSync(runId: string): readonly ReconciliationCase[] {
    return this.store.listReconciliationCasesSync(asRunId(runId));
  }

  isApprovalBound(approvalId: string): boolean {
    return this.store.hasApprovalBinding(approvalId);
  }

  resolveApprovalRequest(approvalId: string, input: ApprovalRequestResolveInput): ApprovalRequest {
    if (this.store.hasApprovalBinding(approvalId)) {
      throw new OperationValidationError(
        'Operation-bound approvals must be resolved through the execution authority.',
        'OPERATION_APPROVAL_AUTHORITY_REQUIRED',
      );
    }
    return this.security.resolveApprovalRequest(approvalId, input);
  }

  async resolveApprovalRequestAuthoritative(
    approvalId: string,
    input: AuthoritativeApprovalResolveInput,
  ): Promise<ApprovalRequest> {
    if (!this.store.hasApprovalBinding(approvalId)) {
      return this.security.resolveApprovalRequest(approvalId, input);
    }
    if (input.status !== 'approved' && input.status !== 'rejected') {
      throw new OperationValidationError(
        'Operation-bound approvals only accept approved or rejected decisions.',
        'APPROVAL_DECISION_INVALID',
      );
    }
    const existing = this.security.getApprovalRequest(approvalId);
    if (!existing) {
      throw new OperationValidationError(`Approval not found: ${approvalId}`, 'APPROVAL_NOT_FOUND');
    }
    const resolvedBy = asPrincipalId(String(input.resolvedBy || 'local').trim() || 'local');
    await this.coordinator.resolveApproval({
      approvalId,
      decision: input.status,
      resolvedBy,
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
      ...(input.fence ? { fence: input.fence } : {}),
      ...(input.assertFence ? { assertFence: input.assertFence } : {}),
    });
    this.security.createAuditEvent({
      type: input.status === 'rejected' ? 'approval.rejected' : 'approval.resolved',
      workspaceId: existing.workspaceId,
      ...(existing.taskId ? { taskId: existing.taskId } : {}),
      approvalId,
      actor: resolvedBy,
      summary: `Operation approval ${input.status}: ${existing.title}`,
      riskLevel: existing.riskLevel,
      metadata: {
        operationBound: true,
        decision: input.status,
        ...(input.resolution ? { resolution: input.resolution } : {}),
      },
    });
    const resolved = this.security.getApprovalRequest(approvalId);
    if (!resolved) {
      throw new OperationValidationError(`Approval disappeared: ${approvalId}`, 'APPROVAL_NOT_FOUND');
    }
    return resolved;
  }
}
