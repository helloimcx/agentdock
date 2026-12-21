import { randomUUID } from 'node:crypto';
import type {
  ExecutionId,
  OperationId,
  ToolOperation,
} from '@cc/superai-contracts';
import type { AcpSessionState } from '../router/workspace-router-types.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import {
  LeaseLostError,
  asRunId,
  type RunFence,
} from '../execution/run-contracts.js';
import {
  OperationStateConflictError,
  isTerminalOperationState,
} from '../execution/operation-exports.js';
import { classifyCommandRisk } from '../security/command-risk.js';
import {
  APPROVAL_TTL_MS,
  MANAGED_ACP_TOOL_CAPABILITY_ID,
  buildApprovalPresentation,
  callKey,
  bindingOperationState,
  commandFromParameters,
  extractToolBinding,
  managedBatchKey,
  managedOperationId,
  recordManagedApprovalRequested,
  recordOperationUnknownAudit,
  recordTaskCanceled,
  sameFence,
  type PendingPermissionBatch,
  type PendingPermissionEntry,
  type ExtractedToolBinding,
  type ManagedAcpToolLifecycleEvent,
  type ManagedCallBinding,
  type ManagedPermissionPreparation,
  type ManagedRunSweepResult,
  type PrepareManagedPermissionInput,
  type ResolveManagedApprovalInput,
  type ResolveManagedApprovalResult,
} from './local-core-acp-managed-operation-support.js';
import {
  finalizeManagedApprovedBatch,
  type ManagedBatchFinalizerHost,
} from './local-core-acp-managed-batch-finalizer.js';
import {
  resolveManagedApprovalDecision,
  type ManagedApprovalDecisionHost,
} from './local-core-acp-managed-approval-decision.js';

export type {
  ManagedAcpToolLifecycleEvent,
  ManagedPermissionPreparation,
  ManagedRunSweepResult,
  PrepareManagedPermissionInput,
  ResolveManagedApprovalInput,
  ResolveManagedApprovalResult,
} from './local-core-acp-managed-operation-support.js';

const DEFAULT_PERMISSION_BATCH_WINDOW_MS = 10;

type PendingApprovalPresentation = {
  readonly entry: PendingPermissionEntry;
  readonly binding: ManagedCallBinding;
  readonly classification: ReturnType<typeof classifyCommandRisk>;
};

/**
 * Managed Operation wiring for explicit ACP tool permissions.
 *
 * Only a fenced `session/request_permission` on an owned managed Run binds a
 * durable Operation and approval. The card is emitted only after intent and
 * waiting_approval persist, and transport release happens only through the
 * coordinator dispatch boundary. Auto-approved paths never enter this module
 * and remain observed-only.
 */
export class LocalCoreAcpManagedOperations {
  private readonly byApproval = new Map<string, ManagedCallBinding>();
  private readonly byCall = new Map<string, ManagedCallBinding>();
  private readonly byOperation = new Map<OperationId, ManagedCallBinding>();
  private readonly byRun = new Map<string, Set<ManagedCallBinding>>();
  private readonly preparing = new Map<string, Promise<ManagedPermissionPreparation>>();
  private readonly pendingBatches = new Map<string, PendingPermissionBatch>();
  private readonly pendingBatchTasks = new Set<Promise<void>>();
  private readonly presentationByApproval = new Map<string, PendingApprovalPresentation>();
  private readonly pendingPresentationsByRun = new Map<string, PendingApprovalPresentation[]>();
  private readonly batchBindings = new Map<string, ManagedCallBinding[]>();
  private readonly managedCallKeys = new Set<string>();
  private readonly blockedRuns = new Set<string>();
  private readonly pendingWrites = new Set<Promise<void>>();
  private readonly activeSweeps = new Map<string, Promise<ManagedRunSweepResult>>();
  private readonly batchWindowMs: number;

  constructor(private readonly options: {
    readonly store: LocalCoreAcpStore;
    readonly sendRaw: (session: AcpSessionState, payload: Record<string, unknown>) => boolean;
    readonly log?: (message: string) => void;
    readonly now?: () => number;
    readonly permissionBatchWindowMs?: number;
  }) {
    this.batchWindowMs = typeof options.permissionBatchWindowMs === 'number'
      && Number.isFinite(options.permissionBatchWindowMs)
      && options.permissionBatchWindowMs >= 0
      ? Math.floor(options.permissionBatchWindowMs)
      : DEFAULT_PERMISSION_BATCH_WINDOW_MS;
    options.store.operations.registerCapability({
      capabilityId: MANAGED_ACP_TOOL_CAPABILITY_ID,
      schemaVersion: 1,
      inputSchema: {
        type: 'object',
        required: ['toolCallId', 'toolName', 'parameters'],
        properties: {
          toolCallId: { type: 'string' },
          toolName: { type: 'string' },
          parameters: {},
        },
        additionalProperties: false,
      },
      executionTarget: 'local-acp',
      effectClass: 'non_idempotent_write',
      supportsLookup: false,
      supportsCancel: false,
      approvalPolicy: 'always',
      timeoutMs: 30_000,
      maxAttempts: 1,
      policy: {
        mediation: 'acp_permission_request',
        replaySafe: false,
        automaticRetry: false,
      },
    });
  }

  prepareExplicitPermission(
    input: PrepareManagedPermissionInput,
  ): ManagedPermissionPreparation | Promise<ManagedPermissionPreparation> {
    if (this.activeSweeps.has(input.runId)) {
      return { kind: 'fail_closed', reason: 'managed_run_sweep_in_progress' };
    }
    const fence = this.options.store.managedRuns.getFence(input.runId);
    if (!fence) {
      return this.options.store.managedRuns.isKnownManagedRun(input.runId)
        ? { kind: 'fail_closed', reason: 'managed_fence_unavailable' }
        : { kind: 'legacy' };
    }
    const extraction = extractToolBinding(input);
    if ('reason' in extraction) return { kind: 'fail_closed', reason: extraction.reason };
    const key = callKey(input.runId, extraction.callId);
    const existing = this.byCall.get(key);
    if (existing) {
      return existing.state === 'waiting_approval'
        ? { kind: 'managed', approvalId: existing.approvalId, callId: extraction.callId }
        : { kind: 'fail_closed', reason: 'tool_call_already_bound' };
    }
    const inFlight = this.preparing.get(key);
    if (inFlight) return inFlight;
    let resolveEntry!: (result: ManagedPermissionPreparation) => void;
    const pending = new Promise<ManagedPermissionPreparation>((resolve) => {
      resolveEntry = resolve;
    });
    const entry: PendingPermissionEntry = {
      key,
      input,
      fence,
      extracted: extraction,
      operationId: managedOperationId(input.runId, extraction.callId),
      approvalId: `approval:${randomUUID()}`,
      operationInput: {
        toolCallId: extraction.callId,
        toolName: extraction.toolName,
        parameters: extraction.parameters,
      },
      resolve: resolveEntry,
      settled: false,
    };
    this.enqueuePermissionEntry(entry);
    this.preparing.set(key, pending);
    return pending;
  }

  isManagedCall(runId: string, callId: string | undefined): boolean {
    return Boolean(callId && this.managedCallKeys.has(callKey(runId, callId.trim())));
  }

  isManagedApproval(approvalId: string): boolean {
    return this.byApproval.has(approvalId);
  }

  isRunBlocked(runId: string): boolean {
    if (this.blockedRuns.has(runId)) return true;
    return this.options.store.operations.listOperationsSync(runId).some((operation) => (
      operation.observationMode === 'managed'
      && ['dispatching', 'running', 'unknown', 'needs_reconciliation'].includes(operation.state)
    ));
  }

  async abandonPreparedPermission(approvalId: string, reason: string): Promise<void> {
    const binding = this.byApproval.get(approvalId);
    if (!binding || binding.state !== 'waiting_approval') return;
    const presentation = this.presentationByApproval.get(approvalId);
    if (presentation) {
      this.settlePreparationEntry(presentation.entry, { kind: 'fail_closed', reason });
      this.presentationByApproval.delete(approvalId);
    }
    const canceled = await this.cancelBindingUndispatched(binding, reason);
    this.cleanupBinding(binding);
    if (!canceled) this.blockedRuns.add(binding.runId);
    else await this.activateNextApproval(binding.runId);
  }

  async resolveApproval(
    input: ResolveManagedApprovalInput,
  ): Promise<ResolveManagedApprovalResult> {
    return await resolveManagedApprovalDecision(this.decisionHost(), input);
  }

  private decisionHost(): ManagedApprovalDecisionHost {
    return {
      store: this.options.store,
      sendRaw: this.options.sendRaw,
      ...(this.options.log ? { log: this.options.log } : {}),
      blockedRuns: this.blockedRuns,
      requireActionableBinding: (input) => this.requireActionableBinding(input),
      requireFence: (binding) => this.requireFence(binding),
      validateDecisionBinding: (binding) => this.validateDecisionBinding(binding),
      batchMembers: (binding) => this.batchMembers(binding),
      finalizeApprovedBatch: (binding, fence, input, released, decision) => (
        this.finalizeApprovedBatch(binding, fence, input, released, decision)
      ),
      cancelBindingUndispatched: (binding, reason) => (
        this.cancelBindingUndispatched(binding, reason)
      ),
      cleanupBinding: (binding) => this.cleanupBinding(binding),
    };
  }

  /**
   * Tool updates are observed after dispatch. Completed/failed tool results
   * close the Operation; canceled/unconfirmed results park as unknown and are
   * never projected as a confirmed cancellation.
   */
  recordToolLifecycle(event: ManagedAcpToolLifecycleEvent): void {
    const callId = event.toolCallId?.trim();
    if (!callId) return;
    const binding = this.byCall.get(callKey(event.runId, callId));
    if (!binding) return;
    if (event.status === 'running') return;
    if (binding.state !== 'running' || !binding.executionId || binding.observingTerminal) return;
    binding.observingTerminal = true;
    const executionId = binding.executionId;
    const fence = binding.fence;
    const write = event.status === 'canceled'
      ? this.trackWrite(this.options.store.operations.store.recordOperationUnknown({
          operationId: binding.operationId,
          executionId,
          reason: 'acp_tool_canceled_outcome_unconfirmed',
          providerIdentity: 'local-acp',
          allowRetry: false,
          fence,
        }).then((result) => {
          binding.state = 'unknown';
          this.blockedRuns.add(binding.runId);
          recordOperationUnknownAudit(
            this.options.store,
            binding,
            result.operation,
            'acp_tool_canceled_outcome_unconfirmed',
            this.options.log,
          );
          this.cleanupBinding(binding);
        }))
      : this.trackWrite(this.options.store.operations.store.recordOperationObservation({
          operationId: binding.operationId,
          executionId,
          fence,
          observation: event.status === 'completed'
            ? {
                status: 'completed',
                providerIdentity: 'local-acp',
                outcome: { ok: true },
              }
            : {
                status: 'failed',
                reason: 'acp_tool_failed',
                providerIdentity: 'local-acp',
              },
        }).then(() => {
          binding.state = 'terminal';
          this.cleanupBinding(binding);
        }));
    if (event.status === 'canceled') this.blockedRuns.add(binding.runId);
    void write.catch((error) => {
      binding.observingTerminal = false;
      this.blockedRuns.add(binding.runId);
      this.options.log?.(`Managed ACP tool ${event.status} update failed for ${callId}: ${String(error)}`);
    });
  }

  /**
   * Starts durable cleanup synchronously: waiting approvals cancel with fence
   * and audit, and dispatched/running effects park for reconciliation.
   */
  handleSessionClosed(runId: string, reason: string): Promise<ManagedRunSweepResult> {
    return this.sweepRun(runId, reason);
  }

  async settleRunEnd(runId: string, reason: string): Promise<{
    readonly blocked: boolean;
    readonly unknownOperations: number;
  }> {
    const result = await this.sweepRun(runId, reason);
    if (!result.blocked && result.parked === 0) {
      this.blockedRuns.delete(runId);
      this.clearManagedCalls(runId);
    }
    return {
      blocked: result.blocked || result.parked > 0,
      unknownOperations: result.parked,
    };
  }

  prepareRunCancellation(runId: string, reason: string): Promise<ManagedRunSweepResult> {
    return this.sweepRun(runId, reason);
  }

  async flush(): Promise<void> {
    while (this.pendingBatchTasks.size > 0 || this.pendingWrites.size > 0) {
      await Promise.allSettled([
        ...this.pendingBatchTasks,
        ...this.pendingWrites,
      ]);
    }
  }

  private enqueuePermissionEntry(entry: PendingPermissionEntry): void {
    const batchKey = JSON.stringify([
      entry.input.runId,
      entry.input.session.threadId,
      entry.fence.attemptId,
      entry.fence.epoch,
    ]);
    const existing = this.pendingBatches.get(batchKey);
    if (existing) {
      existing.entries.push(entry);
      return;
    }
    const batch: PendingPermissionBatch = {
      key: batchKey,
      runId: entry.input.runId,
      session: entry.input.session,
      entries: [entry],
    };
    batch.timer = setTimeout(() => {
      void this.flushPendingBatch(batchKey);
    }, this.batchWindowMs);
    batch.timer.unref?.();
    this.pendingBatches.set(batchKey, batch);
  }

  private settlePreparationEntry(
    entry: PendingPermissionEntry,
    result: ManagedPermissionPreparation,
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    if (this.preparing.get(entry.key)) this.preparing.delete(entry.key);
    entry.resolve(result);
  }

  private flushPendingBatch(batchKey: string): Promise<void> {
    const batch = this.pendingBatches.get(batchKey);
    if (!batch) return Promise.resolve();
    this.pendingBatches.delete(batchKey);
    if (batch.timer) clearTimeout(batch.timer);
    const task = this.commitPendingBatch(batch).catch((error) => {
      this.options.log?.(`Managed ACP permission batch failed: ${String(error)}`);
      for (const entry of batch.entries) {
        this.settlePreparationEntry(entry, { kind: 'fail_closed', reason: 'managed_intent_failed' });
      }
    }).finally(() => {
      this.pendingBatchTasks.delete(task);
    });
    this.pendingBatchTasks.add(task);
    return task;
  }

  private async commitPendingBatch(batch: PendingPermissionBatch): Promise<void> {
    const rejectionReason = this.pendingBatchRejectionReason(batch);
    if (rejectionReason) {
      this.settlePendingEntries(batch.entries, rejectionReason);
      return;
    }
    const fence = this.currentBatchFence(batch);
    if (!fence) {
      this.settlePendingEntries(batch.entries, 'managed_fence_unavailable');
      return;
    }
    const nowMs = this.options.now?.() ?? Date.now();
    const classifications = new Map<OperationId, ReturnType<typeof classifyCommandRisk>>();
    const batchKey = managedBatchKey(batch.runId, batch.entries.map((entry) => entry.extracted.callId));
    const committed = await this.options.store.operations.coordinator.commitBatch({
      fence,
      batchKey,
      operations: batch.entries.map((entry) => (
        buildBatchOperation(entry, nowMs, classifications)
      )),
    });
    const operationsById = new Map(committed.operations.map((operation) => [operation.id, operation]));
    if (!this.isCommittedBatchValid(batch.entries, operationsById)) {
      await this.invalidateCommittedBatch(batch, operationsById, fence);
      return;
    }
    const bindings = createCommittedBindings(batch, committed.batch.id);
    await this.registerCommittedBindings(bindings, committed.batch.id, fence);
    try {
      await this.options.store.managedRuns.waitForApproval(
        batch.runId,
        bindings[0]?.approvalId,
      );
    } catch (error) {
      await this.failApprovalWait(batch, bindings, committed.batch.id, error);
      return;
    }
    const queue = this.buildPresentationQueue(batch, bindings, classifications);
    this.pendingPresentationsByRun.set(batch.runId, queue);
    await this.activateNextApproval(batch.runId);
  }

  private pendingBatchRejectionReason(batch: PendingPermissionBatch): string | undefined {
    if (this.activeSweeps.has(batch.runId)) return 'managed_run_sweep_in_progress';
    if (batch.session.closed || Boolean(batch.session.closeReason)) {
      return 'permission_session_closed';
    }
    return undefined;
  }

  private settlePendingEntries(entries: readonly PendingPermissionEntry[], reason: string): void {
    for (const entry of entries) {
      this.settlePreparationEntry(entry, { kind: 'fail_closed', reason });
    }
  }

  private currentBatchFence(batch: PendingPermissionBatch): RunFence | undefined {
    const fence = this.options.store.managedRuns.getFence(batch.runId);
    const firstFence = batch.entries[0]?.fence;
    return fence && firstFence && sameFence(fence, firstFence) ? fence : undefined;
  }

  private isCommittedBatchValid(
    entries: readonly PendingPermissionEntry[],
    operationsById: ReadonlyMap<OperationId, ToolOperation>,
  ): boolean {
    return entries.every((entry) => {
      const operation = operationsById.get(entry.operationId);
      if (!operation || operation.state !== 'waiting_approval' || operation.approvalId !== entry.approvalId) {
        return false;
      }
      return this.options.store.getApprovalRequest(entry.approvalId)?.status === 'pending';
    });
  }

  private async invalidateCommittedBatch(
    batch: PendingPermissionBatch,
    operationsById: ReadonlyMap<OperationId, ToolOperation>,
    fence: RunFence,
  ): Promise<void> {
    for (const entry of batch.entries) {
      const operation = operationsById.get(entry.operationId);
      if (operation && operation.observationMode === 'managed') {
        await this.options.store.operations.cancelUndispatchedOperation({
          operationId: entry.operationId,
          fence,
          reason: 'managed_intent_invalid',
          resolvedBy: 'system',
        }).catch(() => undefined);
      }
      this.settlePreparationEntry(entry, { kind: 'fail_closed', reason: 'operation_not_waiting_approval' });
    }
  }

  private async registerCommittedBindings(
    bindings: readonly ManagedCallBinding[],
    batchId: string,
    fence: RunFence,
  ): Promise<void> {
    for (const binding of bindings) this.registerBinding(binding);
    this.batchBindings.set(batchId, [...bindings]);
    for (const binding of bindings) {
      this.managedCallKeys.add(callKey(binding.runId, binding.toolCallId));
    }
    for (const binding of bindings) {
      await this.options.store.operations.store.discardObservedOperation({
        runId: asRunId(binding.runId),
        operationKey: `acp:${binding.toolCallId}`,
        fence,
      }).catch((error) => {
        this.options.log?.(`Managed ACP observed projection cleanup failed for ${binding.toolCallId}: ${String(error)}`);
      });
    }
  }

  private async failApprovalWait(
    batch: PendingPermissionBatch,
    bindings: readonly ManagedCallBinding[],
    batchId: string,
    error: unknown,
  ): Promise<void> {
    this.options.log?.(`Managed Run approval transition failed: ${String(error)}`);
    for (const binding of bindings) {
      await this.cancelBindingUndispatched(binding, 'wait_for_approval_failed');
      this.cleanupBinding(binding);
    }
    this.batchBindings.delete(batchId);
    this.settlePendingEntries(batch.entries, 'run_waiting_approval_failed');
  }

  private buildPresentationQueue(
    batch: PendingPermissionBatch,
    bindings: readonly ManagedCallBinding[],
    classifications: ReadonlyMap<OperationId, ReturnType<typeof classifyCommandRisk>>,
  ): PendingApprovalPresentation[] {
    return batch.entries.map((entry, index) => {
      const binding = bindings[index]!;
      const classification = classifications.get(entry.operationId)!;
      const presentation: PendingApprovalPresentation = { entry, binding, classification };
      this.presentationByApproval.set(binding.approvalId, presentation);
      return presentation;
    });
  }

  async activateNextApproval(runId: string): Promise<void> {
    const queue = this.pendingPresentationsByRun.get(runId);
    while (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (next.entry.settled) {
        this.presentationByApproval.delete(next.binding.approvalId);
        continue;
      }
      const thread = this.options.store.getThreadRow(next.binding.threadId);
      let presented = false;
      try {
        presented = await this.presentApproval(
          next.binding,
          next.entry.input,
          next.classification,
          thread,
        );
      } catch (error) {
        this.options.log?.(`Managed approval presentation failed: ${String(error)}`);
      }
      if (presented) {
        this.presentationByApproval.delete(next.binding.approvalId);
        this.settlePreparationEntry(next.entry, {
          kind: 'managed',
          approvalId: next.binding.approvalId,
          callId: next.binding.toolCallId,
        });
        if (queue.length === 0) this.pendingPresentationsByRun.delete(runId);
        await Promise.resolve();
        return;
      }
      await this.cancelBindingUndispatched(next.binding, 'permission_session_changed');
      this.cleanupBinding(next.binding);
      this.presentationByApproval.delete(next.binding.approvalId);
      this.settlePreparationEntry(next.entry, {
        kind: 'fail_closed',
        reason: 'permission_session_changed',
      });
    }
    if (queue?.length === 0) this.pendingPresentationsByRun.delete(runId);
  }

  private async presentApproval(
    binding: ManagedCallBinding,
    input: PrepareManagedPermissionInput,
    classification: ReturnType<typeof classifyCommandRisk>,
    thread: ReturnType<LocalCoreAcpStore['getThreadRow']>,
  ): Promise<boolean> {
    const command = commandFromParameters(binding.operationInput.parameters)
      || input.toolTitle;
    const taskId = this.options.store.getAgentTaskByRunId(binding.runId)?.taskId;
    const presentation = buildApprovalPresentation(input, binding, command, taskId);
    await this.options.store.operations.store.updateApprovalPresentation({
      ...presentation,
      fence: this.requireFence(binding),
    });
    const approval = this.options.store.getApprovalRequest(binding.approvalId);
    const operation = await this.options.store.operations.store.getOperation(binding.operationId);
    if (
      binding.state !== 'waiting_approval'
      || approval?.status !== 'pending'
      || operation?.state !== 'waiting_approval'
    ) {
      return false;
    }
    recordManagedApprovalRequested(
      this.options.store,
      binding,
      classification,
      thread,
      taskId,
      presentation,
      operation.canonicalInputDigest,
    );
    return true;
  }

  private requireActionableBinding(input: ResolveManagedApprovalInput): ManagedCallBinding {
    const binding = this.byApproval.get(input.approvalId);
    if (!binding || binding.runId !== input.runId) {
      throw new OperationStateConflictError(
        'APPROVAL_BINDING_UNAVAILABLE',
        `Approval ${input.approvalId} has no actionable managed tool binding.`,
      );
    }
    if (!this.options.store.operations.isApprovalBound(input.approvalId)) {
      throw new OperationStateConflictError(
        'APPROVAL_BINDING_UNAVAILABLE',
        `Approval ${input.approvalId} is not bound to a managed Operation.`,
      );
    }
    if (
      input.session.closed
      || Boolean(input.session.closeReason)
      || input.session.currentRunId !== input.runId
    ) {
      throw new OperationStateConflictError(
        'APPROVAL_SESSION_NOT_ACTIONABLE',
        `ACP session for approval ${input.approvalId} is no longer writable.`,
      );
    }
    if (binding.state !== 'waiting_approval') {
      throw new OperationStateConflictError(
        'APPROVAL_DECISION_IN_PROGRESS',
        `Approval ${input.approvalId} already has an in-flight or committed decision.`,
      );
    }
    return binding;
  }

  private async validateDecisionBinding(binding: ManagedCallBinding): Promise<void> {
    const [operation, approval] = await Promise.all([
      this.options.store.operations.store.getOperation(binding.operationId),
      this.options.store.operations.store.getApproval(binding.approvalId),
    ]);
    if (
      !operation
      || operation.state !== 'waiting_approval'
      || operation.approvalId !== binding.approvalId
      || !approval
      || approval.operationId !== binding.operationId
      || approval.status !== 'pending'
    ) {
      throw new OperationStateConflictError(
        'APPROVAL_BINDING_CHANGED',
        `Approval ${binding.approvalId} no longer matches its Operation binding.`,
      );
    }
  }

  private async resumeStrict(binding: ManagedCallBinding): Promise<boolean> {
    try {
      this.requireFence(binding);
      await this.options.store.managedRuns.resumeFromApproval(binding.runId);
      const run = await this.options.store.runCoordinator.getRun(asRunId(binding.runId));
      if (run?.lifecycleState !== 'running') {
        throw new LeaseLostError(
          'run_not_running',
          `Managed Run ${binding.runId} is ${run?.lifecycleState ?? 'missing'} after approval resume.`,
        );
      }
      return true;
    } catch (error) {
      this.options.log?.(`Managed Run approval resume failed for ${binding.runId}: ${String(error)}`);
      return false;
    }
  }

  private batchMembers(binding: ManagedCallBinding): ManagedCallBinding[] {
    return this.batchBindings.get(binding.batchId) ?? [binding];
  }

  private async finalizeApprovedBatch(
    currentBinding: ManagedCallBinding,
    fence: RunFence,
    input: ResolveManagedApprovalInput,
    currentAlreadyReleased: boolean,
    currentDecision: 'approved' | 'rejected',
  ): Promise<ResolveManagedApprovalResult> {
    return await finalizeManagedApprovedBatch(
      this.finalizerHost(),
      currentBinding,
      fence,
      input,
      currentAlreadyReleased,
      currentDecision,
    );
  }

  private finalizerHost(): ManagedBatchFinalizerHost {
    return {
      store: this.options.store,
      sendRaw: this.options.sendRaw,
      ...(this.options.log ? { log: this.options.log } : {}),
      blockedRuns: this.blockedRuns,
      batchMembers: (binding) => this.batchMembers(binding),
      batchMembersForBatch: (batchId) => this.batchBindings.get(batchId),
      requireFence: (binding) => this.requireFence(binding),
      resumeStrict: (binding) => this.resumeStrict(binding),
      cancelBindingUndispatched: (binding, reason) => (
        this.cancelBindingUndispatched(binding, reason)
      ),
      cleanupBinding: (binding) => this.cleanupBinding(binding),
      deleteBatch: (batchId) => { this.batchBindings.delete(batchId); },
    };
  }

  private async cancelBindingUndispatched(binding: ManagedCallBinding, reason: string): Promise<boolean> {
    try {
      await this.options.store.operations.cancelUndispatchedOperation({
        operationId: binding.operationId,
        fence: binding.fence,
        reason,
        resolvedBy: 'system',
      });
      binding.state = 'terminal';
      return true;
    } catch (error) {
      this.options.log?.(`Managed operation cancellation failed for ${binding.toolCallId}: ${String(error)}`);
      return false;
    }
  }

  private sweepRun(runId: string, reason: string): Promise<ManagedRunSweepResult> {
    const existing = this.activeSweeps.get(runId);
    if (existing) return existing;
    const task = this.performSweepRun(runId, reason).finally(() => {
      if (this.activeSweeps.get(runId) === task) this.activeSweeps.delete(runId);
    });
    this.activeSweeps.set(runId, task);
    return task;
  }

  private async performSweepRun(runId: string, reason: string): Promise<ManagedRunSweepResult> {
    this.discardQueuedPermissions(runId, reason);
    await this.flush();
    this.discardQueuedPermissions(runId, reason);
    const releasing = [...(this.byRun.get(runId) ?? [])]
      .map((binding) => binding.releaseTask)
      .filter((task): task is Promise<void> => Boolean(task));
    if (releasing.length > 0) {
      await Promise.allSettled(releasing);
    }
    const fence = this.options.store.managedRuns.getFence(runId);
    const active = this.options.store.operations.listOperationsSync(runId).filter((operation) => (
      operation.observationMode === 'managed' && !isTerminalOperationState(operation.state)
    ));
    let canceled = 0;
    let parked = 0;
    let blocked = false;
    const tasks: Promise<void>[] = [];
    for (const operation of active) {
      const binding = this.byOperation.get(operation.id);
      if (operation.state === 'waiting_approval' || operation.state === 'accepted') {
        if (!fence) {
          blocked = true;
          parked += 1;
          continue;
        }
        canceled += 1;
        if (binding) {
          binding.state = 'terminal';
          this.cleanupBinding(binding);
        }
        const task = this.options.store.operations.cancelUndispatchedOperation({
          operationId: operation.id,
          fence,
          reason,
          resolvedBy: 'system',
        }).then((result) => {
          if (binding) {
            recordTaskCanceled(this.options.store, binding, result.operation, this.options.log);
          }
        }).catch((error) => {
          blocked = true;
          parked += 1;
          this.blockedRuns.add(runId);
          this.options.log?.(`Managed operation ${operation.id} cancellation failed at run end: ${String(error)}`);
        });
        tasks.push(this.trackWrite(task));
        continue;
      }
      blocked = true;
      parked += 1;
      this.blockedRuns.add(runId);
      if (operation.state === 'unknown' || operation.state === 'needs_reconciliation') {
        if (binding) {
          binding.state = 'unknown';
          this.cleanupBinding(binding);
        }
        continue;
      }
      if (!fence || !operation.executionId) {
        if (binding) {
          binding.state = 'unknown';
          this.cleanupBinding(binding);
        }
        continue;
      }
      if (binding) {
        binding.state = 'unknown';
        binding.executionId = operation.executionId;
        this.cleanupBinding(binding);
      }
      const task = this.options.store.operations.store.recordOperationUnknown({
        operationId: operation.id,
        executionId: operation.executionId,
        reason,
        providerIdentity: 'local-acp',
        allowRetry: false,
        fence,
      }).then((result) => {
        if (binding) {
          recordOperationUnknownAudit(this.options.store, binding, result.operation, reason, this.options.log);
        }
      }).catch((error) => {
        this.blockedRuns.add(runId);
        this.options.log?.(`Managed operation ${operation.id} unknown parking failed: ${String(error)}`);
      });
      tasks.push(this.trackWrite(task));
    }
    this.cleanupRunBindings(runId);
    const tracked = Promise.all(tasks).then(() => ({
      canceled,
      parked,
      blocked: blocked || this.blockedRuns.has(runId),
    }));
    return tracked;
  }

  private discardQueuedPermissions(runId: string, reason: string): void {
    for (const [batchKey, batch] of [...this.pendingBatches.entries()]) {
      if (batch.runId !== runId) continue;
      this.pendingBatches.delete(batchKey);
      if (batch.timer) clearTimeout(batch.timer);
      for (const entry of batch.entries) {
        this.settlePreparationEntry(entry, { kind: 'fail_closed', reason });
      }
    }
    const queue = this.pendingPresentationsByRun.get(runId);
    if (queue) {
      this.pendingPresentationsByRun.delete(runId);
      for (const presentation of queue) {
        this.presentationByApproval.delete(presentation.binding.approvalId);
        this.settlePreparationEntry(presentation.entry, { kind: 'fail_closed', reason });
      }
    }
    for (const [batchId, members] of [...this.batchBindings.entries()]) {
      if (members.every((member) => member.runId !== runId)) continue;
      for (const member of members) {
        if (member.state === 'prepared' || member.state === 'waiting_approval') {
          member.state = 'terminal';
        }
      }
    }
  }

  private requireFence(binding: ManagedCallBinding): RunFence {
    const fence = this.options.store.managedRuns.getFence(binding.runId);
    if (!fence || !sameFence(fence, binding.fence)) {
      throw new LeaseLostError(
        'managed_fence_unavailable',
        `Managed Run ${binding.runId} no longer owns the fence for approval ${binding.approvalId}.`,
      );
    }
    return fence;
  }

  private registerBinding(binding: ManagedCallBinding): void {
    this.byApproval.set(binding.approvalId, binding);
    this.byCall.set(callKey(binding.runId, binding.toolCallId), binding);
    this.byOperation.set(binding.operationId, binding);
    let runBindings = this.byRun.get(binding.runId);
    if (!runBindings) {
      runBindings = new Set();
      this.byRun.set(binding.runId, runBindings);
    }
    runBindings.add(binding);
  }

  private cleanupBinding(binding: ManagedCallBinding): void {
    this.byApproval.delete(binding.approvalId);
    this.byCall.delete(callKey(binding.runId, binding.toolCallId));
    this.byOperation.delete(binding.operationId);
    const runBindings = this.byRun.get(binding.runId);
    if (!runBindings) return;
    runBindings.delete(binding);
    if (runBindings.size === 0) this.byRun.delete(binding.runId);
  }

  private cleanupRunBindings(runId: string): void {
    const bindings = this.byRun.get(runId);
    if (!bindings) return;
    for (const binding of [...bindings]) this.cleanupBinding(binding);
  }

  private clearManagedCalls(runId: string): void {
    const prefix = `${runId}\u0000`;
    for (const key of [...this.managedCallKeys]) {
      if (key.startsWith(prefix)) this.managedCallKeys.delete(key);
    }
  }

  private trackWrite(promise: Promise<void>): Promise<void> {
    const tracked = promise.then(
      () => undefined,
      (error) => {
        this.options.log?.(`Managed ACP operation write failed: ${String(error)}`);
      },
    );
    this.pendingWrites.add(tracked);
    void tracked.finally(() => { this.pendingWrites.delete(tracked); });
    return tracked;
  }

}

function buildBatchOperation(
  entry: PendingPermissionEntry,
  nowMs: number,
  classifications: Map<OperationId, ReturnType<typeof classifyCommandRisk>>,
) {
  const command = commandFromParameters(entry.extracted.parameters) || entry.input.toolTitle;
  const classification = classifyCommandRisk(command || entry.extracted.toolName);
  classifications.set(entry.operationId, classification);
  return {
    operationId: entry.operationId,
    operationKey: `acp:managed:${entry.extracted.callId}`,
    capabilityId: MANAGED_ACP_TOOL_CAPABILITY_ID,
    input: entry.operationInput,
    approvalId: entry.approvalId,
    approvalExpiresAt: new Date(nowMs + APPROVAL_TTL_MS).toISOString(),
    approvalScopes: classification.scopes,
  };
}

function createCommittedBindings(
  batch: PendingPermissionBatch,
  batchId: string,
): ManagedCallBinding[] {
  return batch.entries.map((entry) => ({
    runId: entry.input.runId,
    threadId: entry.input.session.threadId,
    toolCallId: entry.extracted.callId,
    operationId: entry.operationId,
    batchId,
    approvalId: entry.approvalId,
    fence: entry.fence,
    toolTitle: entry.input.toolTitle || entry.extracted.toolName,
    operationInput: entry.operationInput,
    state: 'waiting_approval',
  }));
}
