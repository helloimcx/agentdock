import { createHash } from 'node:crypto';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import type { ExecutionRoute, RouteExecutionMode } from '../execution/route-execution.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { ChannelRoute, RunId } from '@cc/superai-contracts';
import {
  asRunId,
  LeaseLostError,
  RunConflictError,
  type RunFence,
} from '../execution/run-contracts.js';
import { OperationBarrierError } from '../execution/operation-contracts.js';
import { normalizeThreadMessageInput, type ThreadMessageInput } from './local-core-acp-content.js';
import { attachCanonicalSubmission } from './canonical-submission-admission.js';
import { captureManagedRunWorkspace } from '../evidence/managed-run-workspace-capture.js';
import {
  prepareManagedRunDispatch,
  settleManagedChildRelationship,
  settleManagedRunKnownUsage,
} from './managed-run-dispatch-support.js';
type DispatchState = {
  managed: boolean;
  executionStarted: boolean;
  retainContext: boolean;
  fence?: RunFence;
};
export type SendThreadMessageOptions = {
  onRunAdmitted?: (runId: string) => void;
  requestId?: string;
  executionRoute?: ExecutionRoute;
  routeModeOverride?: RouteExecutionMode;
  canonicalAdmission?: {
    readonly runId: string;
    readonly submissionId: string;
    readonly requestId: string;
    readonly operationKind: string;
  };
  expectedRunId?: string;
  expectedApprovalId?: string;
  providerIdOverride?: string;
  agentTypeOverride?: string;
  channelRoute?: ChannelRoute;
  operationKind?: 'message' | 'action';
  submissionIdentity?: unknown;
  permissionMode?: string;
  runtimeEnv?: Record<string, string>;
};

type PendingSubmissionPayload = {
  permissionMode?: string;
  requiresRuntimeEnv?: boolean;
  resumeOptions?: SendThreadMessageOptions;
  canonicalAdmission?: SendThreadMessageOptions['canonicalAdmission'];
  boundaryFingerprint?: string;
  targetRunId?: string;
};
import { canonicalSubmissionJson, SubmissionConflictError, type ThreadSubmission, type SubmissionStatus } from './store/submission-store.js';

/** Only hashes launch data; credentials never enter the persisted submission payload. */
export function submissionBoundary(config: LocalCoreProjectConfig) {
  return createHash('sha256').update(canonicalSubmissionJson(config)).digest('hex');
}

export class ThreadSubmissionDispatcher {
  private readonly dispatchingThreads = new Set<string>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly submissionContexts = new Map<string, { config: LocalCoreProjectConfig; options: SendThreadMessageOptions }>();
  private configResolver?: (
    threadId: string,
    options?: SendThreadMessageOptions,
  ) => Promise<LocalCoreProjectConfig>;
  private stopped = false;
  constructor(private readonly store: LocalCoreAcpStore,
    private readonly execute: (submission: ThreadSubmission, config: LocalCoreProjectConfig, options: SendThreadMessageOptions) => Promise<void>,
    private readonly log?: (message: string) => void,
    private readonly onCanonicalMessageRecovered?: (input: {
      threadId: string;
      workspaceId: string;
      content: string;
    }) => void,
  ) { this.reconcileSubmissionRuns(); }
  async close() {
    this.stopped = true;
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }
  remember(id: string, config: LocalCoreProjectConfig, options: SendThreadMessageOptions) {
    const submission = this.store.submissions.get(id);
    const payload = submission?.payload as { boundaryFingerprint?: string; requiresRuntimeEnv?: boolean } | undefined;
    if (payload?.boundaryFingerprint && submissionBoundary(config) !== payload.boundaryFingerprint) throw new SubmissionConflictError('Recovery blocked: the original runtime/provider/workspace boundary changed. Use a new requestId for a new intent.');
    if (payload?.requiresRuntimeEnv && !options.runtimeEnv) throw new SubmissionConflictError('Recovery blocked: supply the original transient runtime environment with this requestId.');
    this.submissionContexts.set(id, { config, options });
  }
  forget(id: string) { this.submissionContexts.delete(id); }
  private reconcileSubmissionRuns() {
    for (const active of this.store.submissions.listActive()) {
      const run = this.store.getRun(active.runId);
      if (run && ['completed', 'failed', 'interrupted'].includes(run.status)) {
        this.store.submissions.finish(active.id, run.status as 'completed' | 'failed' | 'interrupted', { runId: active.runId });
      }
    }
    for (const uncertain of this.store.submissions.reconcileInterrupted()) {
      const run = this.store.getRun(uncertain.runId);
      if (run && !['completed', 'failed', 'interrupted'].includes(run.status)) this.store.updateRun(uncertain.runId, uncertain.threadId, 'interrupted');
      if (uncertain.taskId) this.store.updateAgentTask(uncertain.taskId, { status: 'cancelled', error: uncertain.error });
    }
    this.store.submissions.requeueDurableAfterRestart();
  }

  async resume(resolveConfig: (threadId: string, options?: SendThreadMessageOptions) => Promise<LocalCoreProjectConfig>) {
    this.configResolver = resolveConfig;
    for (const pending of this.store.submissions.listPending()) {
      if (this.stopped) return;
      if (this.isDeferredLifecycle(await this.lifecycleFor(pending.runId))) continue;
      await this.preparePendingContext(pending, resolveConfig);
    }
    for (const threadId of new Set(this.store.submissions.listPending().map((s) => s.threadId))) {
      void this.drain(threadId).catch((error) => this.log?.(`submission recovery failed: ${String(error)}`));
    }
  }

  async wake(
    threadId: string,
    resolveConfig: (threadId: string, options?: SendThreadMessageOptions) => Promise<LocalCoreProjectConfig>,
  ) {
    if (this.stopped) return;
    this.configResolver = resolveConfig;
    for (const pending of this.store.submissions.listPending(threadId)) {
      if (this.isDeferredLifecycle(await this.lifecycleFor(pending.runId))) continue;
      await this.preparePendingContext(pending, resolveConfig);
    }
    setImmediate(() => {
      void this.drain(threadId).catch((error) => {
        this.log?.(`resumed submission dispatch failed: ${String(error)}`);
      });
    });
  }

  async drain(threadId: string) {
    if (this.stopped || this.dispatchingThreads.has(threadId)) return;
    this.dispatchingThreads.add(threadId);
    const task = this.drainThread(threadId);
    this.inFlight.set(threadId, task);
    try {
      await task;
    } finally {
      if (this.inFlight.get(threadId) === task) this.inFlight.delete(threadId);
      this.dispatchingThreads.delete(threadId);
    }
  }

  private async drainThread(threadId: string) {
    while (!this.stopped) {
      const submission = await this.nextPendingSubmission(threadId);
      if (!submission) break;
      const context = await this.resolveSubmissionContext(submission);
      if (!context) break;
      const isCommand = Boolean((submission.payload as { isCommand?: boolean }).isCommand);
      if (!this.store.submissions.claim(submission.id, isCommand)) break;
      const state: DispatchState = {
        managed: await this.store.managedRuns.isManagedRun(submission.runId),
        executionStarted: false,
        retainContext: false,
      };
      try {
        await this.store.operations.coordinator.assertTurnAllowed(asRunId(submission.runId));
        const fence = await this.store.managedRuns.begin(submission.runId, {
          runtimeType: submission.runtimeType,
          configDigest: submissionBoundary(context.config),
          boundaryDigest: submissionBoundary(context.config),
        });
        await this.beginManagedDispatch(state, submission, context.config, fence);
        await this.execute(submission, context.config, context.options);
        if (this.stopped) return;
        const disposition = await this.settleExecutedDispatch(state, submission, context, isCommand);
        if (disposition === 'retain') continue;
      } catch (error) {
        const keepDraining = await this.recoverFromDispatchFailure(
          threadId, submission, context, state, error,
        );
        if (keepDraining) continue;
        return;
      } finally {
        if (!state.retainContext) this.submissionContexts.delete(submission.id);
      }
    }
  }

  private async resolveSubmissionContext(submission: ThreadSubmission) {
    const existing = this.submissionContexts.get(submission.id);
    if (existing) return existing;
    return this.preparePendingContext(submission, this.configResolver);
  }

  private async settleExecutedDispatch(
    state: DispatchState,
    submission: ThreadSubmission,
    context: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions },
    isCommand: boolean,
  ): Promise<'retain' | 'next'> {
    const canonicalRun = await this.store.runCoordinator.getRun(asRunId(submission.runId));
    if (
      state.managed
      && (canonicalRun?.lifecycleState === 'waiting_dependency'
        || canonicalRun?.lifecycleState === 'queued')
    ) {
      this.retainSubmission(state, submission);
      return 'retain';
    }
    if (canonicalRun?.lifecycleState === 'needs_reconciliation') {
      this.parkReconciliationSubmission(submission);
      return 'next';
    }
    const run = this.store.getRun(submission.runId);
    await this.settleManagedDispatch(
      state,
      submission,
      run,
      context.config.workDir,
    );
    const finalCanonical = await this.store.runCoordinator.getRun(asRunId(submission.runId));
    if (finalCanonical?.lifecycleState === 'needs_reconciliation') {
      this.parkReconciliationSubmission(submission);
      return 'next';
    }
    const finalRun = this.store.getRun(submission.runId);
    this.store.submissions.finish(submission.id,
      terminalStatus(finalRun?.status, isCommand),
      { runId: submission.runId });
    return 'next';
  }

  private retainSubmission(state: DispatchState, submission: ThreadSubmission) {
    this.store.submissions.finish(submission.id, 'pending');
    state.retainContext = true;
  }

  private parkReconciliationSubmission(submission: ThreadSubmission) {
    this.store.submissions.finish(
      submission.id,
      'unknown',
      { runId: submission.runId },
      'Managed Run is parked for reconciliation.',
    );
  }

  private async recoverFromDispatchFailure(
    threadId: string,
    submission: ThreadSubmission,
    context: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions },
    state: DispatchState,
    error: unknown,
  ): Promise<boolean> {
    const deferredLifecycle = await this.lifecycleFor(submission.runId).catch(() => undefined);
    if (state.managed && this.isDeferredLifecycle(deferredLifecycle)) {
      this.retainSubmission(state, submission);
      return true;
    }
    return this.handleDispatchError(threadId, submission, context, state, error);
  }

  private async nextPendingSubmission(threadId: string): Promise<ThreadSubmission | undefined> {
    for (const submission of this.store.submissions.listPending(threadId)) {
      const lifecycle = await this.lifecycleFor(submission.runId);
      if (!this.isDeferredLifecycle(lifecycle)) return submission;
    }
    return undefined;
  }

  private async lifecycleFor(runId: string) {
    const run = await this.store.runCoordinator.getRun(asRunId(runId));
    return run?.lifecycleState;
  }

  private isDeferredLifecycle(lifecycle: string | undefined): boolean {
    return lifecycle === 'waiting_dependency' || lifecycle === 'needs_reconciliation';
  }

  private async preparePendingContext(
    pending: ThreadSubmission,
    resolveConfig?: (
      threadId: string,
      options?: SendThreadMessageOptions,
    ) => Promise<LocalCoreProjectConfig>,
    refresh = false,
  ): Promise<{ config: LocalCoreProjectConfig; options: SendThreadMessageOptions } | undefined> {
    const existing = this.submissionContexts.get(pending.id);
    if (existing && !refresh) return existing;
    try {
      const payload = pending.payload as PendingSubmissionPayload;
      if (this.rejectUnconfirmedAction(pending, payload)) return undefined;
      if (this.rejectMissingRuntimeEnv(pending, payload, existing)) return undefined;
      const resumeOptions = this.pendingResumeOptions(payload, existing);
      if (!resolveConfig) return existing;
      if (existing) this.submissionContexts.delete(pending.id);
      const config = await resolveConfig(pending.threadId, resumeOptions);
      if (this.rejectChangedBoundary(pending, payload, config)) return undefined;
      if (!existing && await this.store.managedRuns.isManagedRun(pending.runId)) {
        this.recoverCanonicalAttachment(pending, config);
      }
      const context = { config, options: resumeOptions };
      this.submissionContexts.set(pending.id, context);
      return context;
    } catch (error) {
      this.log?.(`Pending submission ${pending.id} awaits configuration: ${String(error)}`);
      return undefined;
    }
  }

  private rejectUnconfirmedAction(
    pending: ThreadSubmission,
    payload: PendingSubmissionPayload,
  ): boolean {
    if (pending.operationKind === 'action' && payload.targetRunId) {
      this.store.submissions.finish(
        pending.id,
        'unknown',
        { runId: payload.targetRunId },
        'The original approval session ended before this action was confirmed.',
      );
      return true;
    }
    return false;
  }

  private rejectMissingRuntimeEnv(
    pending: ThreadSubmission,
    payload: PendingSubmissionPayload,
    existing: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions } | undefined,
  ): boolean {
    if (payload.requiresRuntimeEnv && !existing?.options.runtimeEnv) {
      this.store.submissions.finish(
        pending.id,
        'pending',
        undefined,
        'Recovery blocked: retry the original requestId with its transient runtime environment.',
      );
      return true;
    }
    return false;
  }

  private pendingResumeOptions(
    payload: PendingSubmissionPayload,
    existing: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions } | undefined,
  ): SendThreadMessageOptions {
    if (existing) return { ...existing.options };
    return {
      ...payload.resumeOptions,
      permissionMode: payload.permissionMode,
      ...(payload.canonicalAdmission ? { canonicalAdmission: payload.canonicalAdmission } : {}),
    };
  }

  private rejectChangedBoundary(
    pending: ThreadSubmission,
    payload: PendingSubmissionPayload,
    config: LocalCoreProjectConfig,
  ): boolean {
    if (payload.boundaryFingerprint && submissionBoundary(config) !== payload.boundaryFingerprint) {
      this.submissionContexts.delete(pending.id);
      this.store.submissions.finish(
        pending.id,
        'pending',
        undefined,
        'Recovery blocked: runtime, model or workspace boundary changed.',
      );
      return true;
    }
    return false;
  }

  private async beginManagedDispatch(
    state: DispatchState,
    submission: ThreadSubmission,
    config: LocalCoreProjectConfig,
    fence?: RunFence,
  ) {
    state.managed = Boolean(fence);
    state.fence = fence;
    state.executionStarted = true;
    if (!fence) return;
    await prepareManagedRunDispatch({
      store: this.store,
      submission,
      config,
      fence,
    });
  }

  private async settleManagedDispatch(
    state: DispatchState,
    submission: ThreadSubmission,
    run: ReturnType<LocalCoreAcpStore['getRun']>,
    workspaceRoot?: string,
  ) {
    if (!state.managed || !state.fence) return;
    await this.settleManagedRun(submission, run, state.fence, workspaceRoot);
  }

  private async settleManagedRun(
    submission: ThreadSubmission,
    run: ReturnType<LocalCoreAcpStore['getRun']>,
    fence: RunFence,
    workspaceRoot?: string,
  ) {
    const canonical = await this.store.runCoordinator.getRun(asRunId(submission.runId));
    if (canonical?.lifecycleState === 'needs_reconciliation') return;
    if (run?.status === 'failed') {
      await this.settleManagedRunUsageBestEffort(submission, fence);
      await this.store.managedRuns.fail(
        submission.runId,
        submission.error || 'Managed run failed.',
      );
    } else if (run?.status === 'interrupted') {
      await this.settleManagedRunUsageBestEffort(submission, fence);
      await this.store.managedRuns.cancel(submission.runId, 'interrupted_during_dispatch');
    } else {
      await settleManagedRunKnownUsage({
        store: this.store,
        runId: submission.runId,
        fence,
      });
      const workspaceEvidence = await this.captureManagedRunEvidence(submission, workspaceRoot);
      if (workspaceEvidence.state === 'failed') {
        this.log?.(`Workspace evidence capture failed for ${submission.runId}: ${workspaceEvidence.reason}`);
      }
      await this.store.managedRuns.complete(submission.runId, {
        messageId: submission.messageId,
        taskId: submission.taskId,
        workspaceEvidence,
      });
    }
    await this.settleManagedChild(submission.runId, 'managed_run_settled');
  }

  private async settleManagedRunUsageBestEffort(submission: ThreadSubmission, fence: RunFence) {
    try {
      await settleManagedRunKnownUsage({
        store: this.store,
        runId: submission.runId,
        fence,
      });
    } catch (error) {
      this.log?.(`Managed Run ${submission.runId} usage settlement failed before failure transition: ${String(error)}`);
    }
  }

  private async settleManagedChild(runId: string, reason: string) {
    const settled = await settleManagedChildRelationship({
      store: this.store,
      runId,
      reason,
      ...(this.log ? { log: this.log } : {}),
    });
    if (settled.parentResumed && settled.parentRunId) {
      await this.wakeResumedParent(settled.parentRunId);
    }
    return settled;
  }

  private async wakeResumedParent(parentRunId: string) {
    if (this.stopped) return;
    const parentSubmission = this.store.submissions.byRun(parentRunId);
    if (!parentSubmission) return;
    const lifecycle = await this.lifecycleFor(parentRunId);
    if (lifecycle !== 'queued') return;
    const context = await this.preparePendingContext(parentSubmission, this.configResolver, true);
    if (!context) {
      this.log?.(`Resumed parent Run ${parentRunId} is pending without dispatch context.`);
      return;
    }
    setImmediate(() => {
      void this.drain(parentSubmission.threadId).catch((error) => {
        this.log?.(`resumed parent dispatch failed: ${String(error)}`);
      });
    });
  }

  private async captureManagedRunEvidence(submission: ThreadSubmission, workspaceRoot?: string) {
    const row = this.store.getThreadRow(submission.threadId);
    if (!row?.workspace_id) {
      return { state: 'skipped' as const, reason: 'workspace_not_found' };
    }
    const rootPath = this.store.getWorkspaceRegistryEntry(row.workspace_id)?.path || workspaceRoot;
    return await captureManagedRunWorkspace({
      evidence: this.store.evidence,
      workspaceId: row.workspace_id,
      ...(rootPath ? { rootPath } : {}),
      runId: submission.runId as RunId,
      threadId: submission.threadId,
    });
  }

  private async handleDispatchError(
    threadId: string,
    submission: ThreadSubmission,
    context: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions },
    state: DispatchState,
    error: unknown,
  ): Promise<boolean> {
    if (this.stopped) return false;
    if (this.store.submissions.get(submission.id)?.status === 'interrupted') return true;
    const immediate = this.handleImmediateDispatchError(submission, context, state, error);
    if (immediate !== undefined) return immediate;
    if (state.managed) {
      const transitioned = await this.failManagedRunAfterError(submission, state, error);
      if (!transitioned) return false;
    }
    this.markSubmissionFailed(threadId, submission, error);
    return true;
  }

  private handleImmediateDispatchError(
    submission: ThreadSubmission,
    context: { config: LocalCoreProjectConfig; options: SendThreadMessageOptions },
    state: DispatchState,
    error: unknown,
  ): boolean | undefined {
    const fenceLoss = error instanceof LeaseLostError || error instanceof RunConflictError;
    if (!state.executionStarted && fenceLoss) {
      this.store.submissions.finish(submission.id, 'pending', undefined, String(error));
      this.submissionContexts.set(submission.id, context);
      state.retainContext = true;
      return false;
    }
    if (state.managed && fenceLoss) {
      this.log?.(`Managed Run ${submission.runId} lost its fence after execution started: ${String(error)}`);
      this.store.submissions.finish(submission.id, 'unknown', { runId: submission.runId }, String(error));
      return false;
    }
    if (state.managed && error instanceof OperationBarrierError) {
      this.log?.(`Managed Run ${submission.runId} is held by an operation barrier: ${error.message}`);
      const status = this.store.getRun(submission.runId)?.status === 'interrupted'
        ? 'interrupted'
        : 'unknown';
      this.store.submissions.finish(submission.id, status, { runId: submission.runId }, String(error));
      return false;
    }
    return undefined;
  }

  private async failManagedRunAfterError(
    submission: ThreadSubmission,
    state: DispatchState,
    error: unknown,
  ): Promise<boolean> {
    try {
      if (state.fence) {
        await this.settleManagedRunUsageBestEffort(submission, state.fence);
      }
      await this.store.managedRuns.fail(submission.runId, error);
      await this.settleManagedChild(submission.runId, 'managed_run_failed');
      return true;
    } catch (fenceError) {
      this.log?.(`Managed Run failure transition failed: ${String(fenceError)}`);
      if (state.executionStarted) {
        this.store.submissions.finish(
          submission.id,
          'unknown',
          { runId: submission.runId },
          String(fenceError),
        );
      }
      return false;
    }
  }

  private markSubmissionFailed(
    threadId: string,
    submission: ThreadSubmission,
    error: unknown,
  ) {
    this.store.updateRun(submission.runId, threadId, 'failed');
    if (submission.taskId) this.store.updateAgentTask(submission.taskId, { status: 'failed', error: String(error) });
    this.store.submissions.finish(submission.id, 'failed', undefined, String(error));
  }

  private recoverCanonicalAttachment(submission: ThreadSubmission, config: LocalCoreProjectConfig) {
    if (submission.messageId) return;
    const payload = submission.payload as { input?: ThreadMessageInput } | undefined;
    if (payload?.input === undefined) return;
    const row = this.store.getThreadRow(submission.threadId);
    if (!row) return;
    const content = normalizeThreadMessageInput(payload.input).displayText;
    const attached = attachCanonicalSubmission({
      store: this.store,
      threadId: submission.threadId,
      row,
      content,
      config,
      canonical: {
        runId: submission.runId,
        submissionId: submission.id,
        requestId: submission.requestId,
        operationKind: submission.operationKind,
      },
    });
    if (!attached.deduplicated) {
      this.onCanonicalMessageRecovered?.({
        threadId: submission.threadId,
        workspaceId: row.workspace_id,
        content,
      });
    }
  }

}

function terminalStatus(status: string | undefined, isCommand: boolean): SubmissionStatus {
  if (isCommand || status === 'completed') return 'completed';
  return status === 'interrupted' ? 'interrupted' : 'failed';
}
