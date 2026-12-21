import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentTask,
  ApprovalRequest,
  DesktopConnectConfig,
  DesktopProjectConfig,
  ExternalProject,
  ExternalProjectEnsureInput,
  ExternalRunOperationLedger,
  ExternalRunCreateInput,
  ExternalRunCreateResponse,
  ExternalRunSnapshot,
  ExternalThread,
  OperationApprovalResolveInput,
  ReconciliationResolveInput,
  RuntimeConfigState,
  ThreadDetail,
} from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { WorkspaceRouter } from '../router/workspace-router.js';
import { resolveExternalPermissionMode } from './external-permission-policy.js';
import { ExternalOperationLedgerService } from './external-operation-ledger.js';
import {
  loadExternalRunExecutionFields,
  projectExternalRunExecutionFields,
} from './external-run-execution-view.js';
import type { RunEventRead } from '../execution/run-contracts.js';
import {
  asPrincipalId,
  asRunId,
  asSubmissionId,
  canonicalRunRequestDigest,
  IdempotencyConflictError,
  isTerminalRunLifecycle,
} from '../execution/run-contracts.js';
import type { ReconciliationApplyResult } from '../execution/operation-exports.js';
import {
  resolveExecutionLedgerMode,
  managedRuntimeAllowlist,
  type ExecutionLedgerMode,
} from '../execution/ledger-mode.js';
import { RequestValidationError } from './request-validation.js';
import { canonicalSubmissionJson } from '../acp/store/submission-store.js';
import {
  mapExternalRunIdentity,
  resolveRouteOwnership,
  RouteOwnershipError,
  RouteOwnershipGuard,
  type RouteOwnershipPlan,
} from '../execution/route-execution.js';
import { normalizeRunAcceptanceCondition } from '../execution/run-acceptance.js';
import {
  assertExternalPromptPresent,
  assertManagedExternalPromptAllowed,
  externalRequestCoordinates,
  externalSubmissionIdentity,
  externalWorkspaceId,
  managedSubmissionPayload,
  normalizeExternalId,
  normalizeExternalSegment,
} from './external-service-helpers.js';
import {
  assertExternalProjectAccess,
  assertExternalThreadAccess,
  externalLegacyUserIdCompatEnabled,
  ExternalExecutionModeError,
  ExternalPrincipalError,
  requireExternalPrincipal,
  resolveExternalUserKey,
  type ExternalRequestContext,
} from './external-service-identity.js';
import {
  runStartedAtMs,
  type ExternalRunReplayFeed,
} from './external-run-replay-feed.js';

export {
  ExternalExecutionModeError,
  ExternalPrincipalError,
} from './external-service-identity.js';
export type { ExternalRequestContext } from './external-service-identity.js';
export {
  replayFeedFromSnapshot,
  runStartedAtMs,
  type ExternalRunReplayFeed,
  type ExternalRunReplayFeedMessage,
} from './external-run-replay-feed.js';

export interface ExternalServiceDeps {
  readRuntimeConfig: () => Promise<RuntimeConfigState>;
  saveRuntimeConfig: (config: DesktopConnectConfig) => Promise<RuntimeConfigState>;
  executionLedgerMode?: ExecutionLedgerMode;
}

type PreparedManagedTarget = {
  project: ExternalProject;
  thread: ExternalThread;
  runtimeType: string;
};

export class ExternalService {
  private readonly admissionLocks = new Map<string, Promise<unknown>>();
  private readonly operationLedger: ExternalOperationLedgerService;
  private readonly routeOwnership: RouteOwnershipGuard;
  constructor(
    private readonly store: LocalCoreAcpStore,
    private readonly workspaceRouter: WorkspaceRouter,
    private readonly deps: ExternalServiceDeps,
    private readonly userDataPath: string,
  ) {
    this.operationLedger = new ExternalOperationLedgerService(store, {
      onRunQueued: async ({ threadId }) => {
        await this.workspaceRouter.wakeThreadSubmissions?.(threadId);
      },
    });
    this.routeOwnership = new RouteOwnershipGuard({
      coordinator: store.runCoordinator ?? { getRun: async () => undefined },
      activeSubmissions: (threadId) => [
        ...store.submissions.listPending(threadId),
        ...store.submissions.listActive().filter((submission) => submission.threadId === threadId),
      ],
      allActiveSubmissions: () => [
        ...store.submissions.listPending(),
        ...store.submissions.listActive(),
      ],
    });
  }

  async ensureProject(
    input: ExternalProjectEnsureInput,
    context: ExternalRequestContext,
  ): Promise<ExternalProject> {
    const principalId = requireExternalPrincipal(context);
    const userId = resolveExternalUserKey(input, principalId);
    const externalProjectId = normalizeExternalId(input.external_project_id, 'external_project_id');
    const agentType = normalizeExternalSegment(input.agent_type || 'pi', 'pi');
    const existing = this.store.getExternalProject(userId, externalProjectId);
    if (existing) {
      assertExternalProjectAccess(existing, principalId);
    }
    const provider = this.resolveProvider(input.provider_id || existing?.providerId);
    const workspaceId = externalWorkspaceId(userId, externalProjectId);
    const workspacePath = this.projectBasePath(userId, externalProjectId);
    const displayName = String(input.display_name || externalProjectId).trim() || externalProjectId;
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 });

    const now = new Date().toISOString();
    const project = this.store.upsertExternalProject({
      userId,
      principalId,
      externalProjectId,
      workspaceId,
      workspacePath,
      displayName,
      agentType,
      providerId: provider.id,
      metadata: input.metadata || existing?.metadata || {},
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    await this.ensureWorkspaceConfig(project, input.model);
    this.store.upsertWorkspaceRegistryEntry({
      workspaceId: project.workspaceId,
      displayName: project.displayName,
      path: project.workspacePath,
      deviceId: 'external',
      defaultRuntimeId: project.agentType,
      health: { status: 'healthy', summary: 'External workspace is available.', issues: [], checkedAt: now },
      metadata: {
        ...(this.store.getWorkspaceRegistryEntry(project.workspaceId)?.metadata || {}),
        external: true,
        userId: project.userId,
        externalProjectId: project.externalProjectId,
      },
    });
    return project;
  }

  async createRun(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
  ): Promise<ExternalRunCreateResponse> {
    const principalId = requireExternalPrincipal(context);
    const userKey = resolveExternalUserKey(input, principalId);
    if (!input.request_id) return this.admitRun(input, { principalId }, userKey);
    const key = JSON.stringify([
      this.externalRoutePlan().mode,
      userKey,
      input.external_project_id,
      input.external_thread_id,
      input.request_id,
    ]);
    const prior = this.admissionLocks.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => this.admitRun(input, { principalId }, userKey));
    this.admissionLocks.set(key, next);
    try { return await next; }
    finally { if (this.admissionLocks.get(key) === next) this.admissionLocks.delete(key); }
  }

  private async admitRun(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    userKey: string,
  ): Promise<ExternalRunCreateResponse> {
    assertExternalPromptPresent(input.prompt);
    const acceptance = normalizeRunAcceptanceCondition(input.acceptance);
    const routePlan = this.externalRoutePlan();
    if (acceptance && routePlan.mode !== 'managed') {
      throw new RequestValidationError(
        'Run acceptance conditions require managed execution ledger mode.',
      );
    }
    const identity = externalSubmissionIdentity(input, acceptance);
    const { requestId, externalThreadId } = externalRequestCoordinates(input, userKey);
    if (routePlan.mode === 'managed') {
      return this.admitManagedRun(input, context, userKey, externalThreadId, requestId, identity);
    }
    const { savedProject, savedThread } = this.loadAccessibleCompatibilityScope(
      input,
      context,
      userKey,
      externalThreadId,
    );
    if (requestId && savedProject && savedThread) {
      const replayed = await this.replayCompatibleExistingSubmission(
        input,
        savedProject,
        savedThread,
        requestId,
        identity,
      );
      if (replayed) {
        return replayed;
      }
    }
    const project = await this.ensureProject(input, context);
    const thread = await this.ensureThread(project, { ...input, external_thread_id: externalThreadId });
    return this.routeOwnership.runExclusive(thread.threadId, async () => {
      await this.assertExternalAdmissionMode(thread.threadId, 'compatibility');
      return this.submitRun(project, thread, input, requestId, identity);
    });
  }

  private loadAccessibleCompatibilityScope(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    userKey: string,
    externalThreadId: string | undefined,
  ): { savedProject?: ExternalProject; savedThread?: ExternalThread } {
    const savedProject = this.store.getExternalProject(userKey, input.external_project_id);
    if (savedProject) {
      assertExternalProjectAccess(savedProject, context.principalId);
    }
    const savedThread = externalThreadId
      ? this.store.getExternalThread(userKey, input.external_project_id, externalThreadId)
      : undefined;
    if (savedThread) {
      assertExternalThreadAccess(savedThread, context.principalId);
    }
    return { savedProject, savedThread };
  }

  private async replayCompatibleExistingSubmission(
    input: ExternalRunCreateInput,
    savedProject: ExternalProject,
    savedThread: ExternalThread,
    requestId: string,
    identity: ReturnType<typeof externalSubmissionIdentity>,
  ): Promise<ExternalRunCreateResponse | undefined> {
    const existingMode = await this.existingExecutionMode(savedThread.threadId, requestId);
    if (existingMode === 'managed') {
      const prior = this.store.submissions.byRequestId?.(requestId, 'message')
        .find((submission) => submission.threadId === savedThread.threadId);
      const priorRun = prior ? await this.store.runCoordinator?.getRun(asRunId(prior.runId)) : undefined;
      if (priorRun && !isTerminalRunLifecycle(priorRun.lifecycleState)) {
        throw new ExternalExecutionModeError(
          'Cannot switch an active managed Run to compatibility mode.',
          'execution_mode_flip_blocked',
        );
      }
      if (prior) return this.runResponse(savedProject, savedThread, prior.runId);
    }
    // Check the original caller intent before ensureProject can mutate provider/model configuration.
    const previous = this.store.submissions.lookup({ threadId: savedThread.threadId, requestId, identity });
    if (!previous) return undefined;
    if (previous.status !== 'pending') return this.runResponse(savedProject, savedThread, previous.runId);
    return this.submitRun(savedProject, savedThread, input, requestId, identity);
  }

  private async submitRun(project: ExternalProject, thread: ExternalThread, input: ExternalRunCreateInput, requestId: string | undefined, identity: unknown) {
    const permissionMode = resolveExternalPermissionMode(input.permission_mode);
    const sent = await this.workspaceRouter.sendThreadMessage(thread.threadId, input.prompt, {
      requestId, submissionIdentity: identity,
      permissionMode,
      runtimeEnv: input.runtime_env,
      executionRoute: 'external',
      routeModeOverride: 'compatibility',
    });
    return this.runResponse(project, thread, sent.runId);
  }

  private async admitManagedRun(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    userKey: string,
    externalThreadId: string | undefined,
    requestId: string | undefined,
    identity: ReturnType<typeof externalSubmissionIdentity>,
  ): Promise<ExternalRunCreateResponse> {
    assertManagedExternalPromptAllowed(input.prompt);
    const permissionMode = resolveExternalPermissionMode(input.permission_mode);
    const payload = managedSubmissionPayload(input, permissionMode);
    if (requestId && externalThreadId) {
      const replayed = await this.replayExistingManagedSubmission(
        input,
        context,
        userKey,
        externalThreadId,
        requestId,
        identity,
        payload,
      );
      if (replayed) {
        return replayed;
      }
    }
    const target = await this.prepareManagedTarget(input, context, externalThreadId);
    const canonicalRequestId = requestId ?? `external:${randomUUID()}`;
    if (requestId) {
      const replayed = await this.replayManagedThreadSubmission(
        target.project,
        target.thread,
        requestId,
      );
      if (replayed) {
        return replayed;
      }
    }
    return this.routeOwnership.runExclusive(target.thread.threadId, async () => {
      await this.assertExternalAdmissionMode(target.thread.threadId, 'managed');
      return this.admitPreparedManagedRun(
        input,
        context,
        userKey,
        target,
        identity,
        permissionMode,
        canonicalRequestId,
      );
    });
  }

  private async replayExistingManagedSubmission(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    userKey: string,
    externalThreadId: string,
    requestId: string,
    identity: ReturnType<typeof externalSubmissionIdentity>,
    payload: ReturnType<typeof managedSubmissionPayload>,
  ): Promise<ExternalRunCreateResponse | undefined> {
    const savedProject = this.store.getExternalProject(userKey, input.external_project_id);
    if (!savedProject) return undefined;
    assertExternalProjectAccess(savedProject, context.principalId);
    const savedThread = this.store.getExternalThread(
      userKey,
      input.external_project_id,
      externalThreadId,
    );
    if (!savedThread) return undefined;
    assertExternalThreadAccess(savedThread, context.principalId);
    const prior = this.store.submissions.byRequestId(requestId, 'message')
      .find((submission) => submission.threadId === savedThread.threadId);
    const priorRun = prior
      ? await this.store.runCoordinator?.getRun(asRunId(prior.runId))
      : undefined;
    if (!prior || !priorRun) return undefined;
    if (priorRun.kind !== 'external') {
      if (!isTerminalRunLifecycle(priorRun.lifecycleState)) {
        throw new ExternalExecutionModeError(
          'Cannot switch an active compatibility Run to managed mode.',
          'execution_mode_flip_blocked',
        );
      }
      return this.runResponse(savedProject, savedThread, prior.runId);
    }
    const expectedDigest = canonicalRunRequestDigest({
      principalId: asPrincipalId(context.principalId),
      scope: savedProject.workspaceId,
      identity: {
        userKey,
        externalProjectId: input.external_project_id,
        externalThreadId: savedThread.threadId,
        ...identity,
      },
    });
    const storedDigest = this.store.submissions.digestFor(prior.id);
    if ((storedDigest && storedDigest !== expectedDigest)
      || canonicalSubmissionJson(prior.payload) !== canonicalSubmissionJson(payload)) {
      throw new IdempotencyConflictError();
    }
    return undefined;
  }

  private async prepareManagedTarget(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    externalThreadId: string | undefined,
  ): Promise<PreparedManagedTarget> {
    const project = await this.ensureProject(input, context);
    this.assertManagedRuntimeAllowed(project.agentType);
    const thread = await this.ensureThread(project, { ...input, external_thread_id: externalThreadId });
    const runtimeType = this.store.getThreadRow(thread.threadId)?.agent_type || project.agentType;
    this.assertManagedRuntimeAllowed(runtimeType);
    return { project, thread, runtimeType };
  }

  private assertManagedRuntimeAllowed(runtimeType: string): void {
    if (!managedRuntimeAllowlist().has(runtimeType.toLowerCase())) {
      throw new ExternalExecutionModeError(
        `Runtime "${runtimeType}" is not enabled for managed execution.`,
        'managed_runtime_not_allowed',
      );
    }
  }

  private async replayManagedThreadSubmission(
    project: ExternalProject,
    thread: ExternalThread,
    requestId: string,
  ): Promise<ExternalRunCreateResponse | undefined> {
    const priorSubmission = this.store.submissions.byRequestId?.(requestId, 'message')
      .find((submission) => submission.threadId === thread.threadId);
    if (!priorSubmission) return undefined;
    const priorRun = await this.store.runCoordinator?.getRun(asRunId(priorSubmission.runId));
    if (!priorRun || priorRun.kind === 'external') return undefined;
    if (!isTerminalRunLifecycle(priorRun.lifecycleState)) {
      throw new ExternalExecutionModeError(
        'Cannot switch an active compatibility Run to managed mode.',
        'execution_mode_flip_blocked',
      );
    }
    return this.runResponse(project, thread, priorSubmission.runId);
  }

  private async admitPreparedManagedRun(
    input: ExternalRunCreateInput,
    context: ExternalRequestContext,
    userKey: string,
    target: PreparedManagedTarget,
    identity: ReturnType<typeof externalSubmissionIdentity>,
    permissionMode: ReturnType<typeof resolveExternalPermissionMode>,
    canonicalRequestId: string,
  ): Promise<ExternalRunCreateResponse> {
    const { project, thread, runtimeType } = target;
    const authority = this.store.managedRuns;
    if (!authority || !this.store.runCoordinator) {
      throw new ExternalExecutionModeError(
        'Managed execution authority is unavailable.',
        'managed_execution_unavailable',
      );
    }
    const probeRunId = `run:agentdock::${randomUUID()}:${Date.now()}`;
    const probeSubmissionId = `submission:${randomUUID()}`;
    const canonicalAdmission = {
      runId: probeRunId,
      submissionId: probeSubmissionId,
      requestId: canonicalRequestId,
      operationKind: 'message' as const,
    };
    const permissionModeValue = permissionMode;
    const admissionPayload = managedSubmissionPayload(input, permissionModeValue);
    const admission = await authority.admit({
      runId: asRunId(probeRunId),
      submissionId: asSubmissionId(probeSubmissionId),
      threadId: thread.threadId,
      requestId: canonicalRequestId,
      operationKind: 'message',
      runtimeType,
      principalId: asPrincipalId(context.principalId),
      scope: project.workspaceId,
      workspaceId: project.workspaceId,
      payload: admissionPayload,
      identity: { userKey, externalProjectId: input.external_project_id, externalThreadId: thread.threadId, ...identity },
    });
    const effectiveAdmission = {
      runId: String(admission.run.id),
      submissionId: String(admission.submissionId),
      requestId: canonicalRequestId,
      operationKind: 'message' as const,
    };
    const existingSubmission = this.store.submissions.get(effectiveAdmission.submissionId);
    const needsDispatch = !admission.deduplicated
      || !existingSubmission?.messageId
      || existingSubmission.status === 'pending';
    if (needsDispatch) {
      await this.workspaceRouter.sendThreadMessage(thread.threadId, input.prompt, {
        requestId: canonicalRequestId,
        canonicalAdmission: effectiveAdmission,
        permissionMode,
        runtimeEnv: input.runtime_env,
      });
    }
    return this.runResponse(project, thread, effectiveAdmission.runId);
  }

  private async existingExecutionMode(threadId: string, requestId: string): Promise<'managed' | 'compatibility' | undefined> {
    const prior = this.store.submissions.byRequestId?.(requestId, 'message')
      .find((submission) => submission.threadId === threadId);
    if (!prior) return undefined;
    const run = await this.store.runCoordinator?.getRun(asRunId(prior.runId));
    if (!run) return undefined;
    return run.kind === 'external' ? 'managed' : 'compatibility';
  }

  private async runResponse(project: ExternalProject, thread: ExternalThread, runId: string): Promise<ExternalRunCreateResponse> {
    const identity = mapExternalRunIdentity({
      externalProjectId: project.externalProjectId,
      externalThreadId: thread.externalThreadId,
      runId,
    });
    const linkedRunId = identity.runId;
    const task = this.store.getAgentTaskByRunId(linkedRunId);
    const execution = await this.executionSnapshotFields(linkedRunId);
    return { project, thread, workspace_id: project.workspaceId, thread_id: thread.threadId,
      run_id: linkedRunId, task_id: task?.taskId,
      events_url: `/api/local/v1/external/runs/${encodeURIComponent(linkedRunId)}/events`,
      snapshot_url: `/api/local/v1/external/runs/${encodeURIComponent(linkedRunId)}/snapshot`,
      last_event_seq: execution.lastEventSeq ?? 0,
      ...(execution.attempt ? { attempt: execution.attempt } : {}),
      ...(execution.recovery ? { recovery: execution.recovery } : {}),
    };
  }

  private resolveRunThread(runId: string): { task?: AgentTask; threadId: string } {
    const task = this.store.getAgentTaskByRunId(runId);
    const run = this.store.getRun(runId);
    return { task, threadId: task?.threadId || run?.thread_id || '' };
  }

  async listRunOperations(
    runId: string,
    context: ExternalRequestContext,
  ): Promise<ExternalRunOperationLedger> {
    const target = this.authorizedRunThread(runId, context);
    return await this.operationLedger.listRunOperations(runId, target);
  }

  async resolveRunReconciliationCase(
    runId: string,
    caseId: string,
    input: ReconciliationResolveInput,
    context: ExternalRequestContext,
  ): Promise<ReconciliationApplyResult> {
    const target = this.authorizedRunThread(runId, context);
    return await this.operationLedger.resolveReconciliationCase(
      runId,
      caseId,
      input,
      context.principalId,
      target,
    );
  }

  async resolveRunOperationApproval(
    runId: string,
    approvalId: string,
    input: OperationApprovalResolveInput,
    context: ExternalRequestContext,
  ): Promise<ApprovalRequest> {
    this.authorizedRunThread(runId, context);
    return await this.operationLedger.resolveOperationApproval(
      runId,
      approvalId,
      input,
      context.principalId,
    );
  }

  async getRunSnapshot(
    runId: string,
    context: ExternalRequestContext,
  ): Promise<ExternalRunSnapshot> {
    const authorized = this.authorizedRunThread(runId, context);
    if (typeof this.store.readRunSnapshotState === 'function') {
      const state = this.store.readRunSnapshotState(
        runId,
        (threadId) => this.operationLedger.summarizeSync(asRunId(runId), threadId),
      );
      if (state.threadId !== authorized.threadId) {
        throw new ExternalPrincipalError(
          'Run ownership changed while reading the snapshot.',
          403,
          'external_run_binding_changed',
        );
      }
      const execution = projectExternalRunExecutionFields({
        ...(state.canonicalSnapshot ? { snapshot: state.canonicalSnapshot } : {}),
        fallbackMode: this.externalRoutePlan().mode,
        operationSummary: state.additional,
      });
      const thread = state.thread
        ? await this.attachThreadKnowledgeSelection(state.thread)
        : undefined;
      return this.composeRunSnapshot(runId, state.task, thread, execution);
    }
    const { task, threadId } = authorized;
    const thread = threadId
      ? await this.getRunThreadDetail(threadId, task).catch(() => undefined)
      : undefined;
    const execution = await this.executionSnapshotFields(runId);
    return this.composeRunSnapshot(runId, task, thread, execution);
  }

  private composeRunSnapshot(
    runId: string,
    task: AgentTask | undefined,
    thread: ThreadDetail | undefined,
    execution: Awaited<ReturnType<typeof loadExternalRunExecutionFields>>,
  ): ExternalRunSnapshot {
    return {
      runId,
      ...(task ? { task } : {}),
      ...(thread ? { thread } : {}),
      ...(execution.lifecycleState ? { lifecycleState: execution.lifecycleState } : {}),
      ...(execution.attempt ? { attempt: execution.attempt } : {}),
      ...(execution.lastEventSeq !== undefined ? { lastEventSeq: execution.lastEventSeq } : {}),
      ...(execution.eventsStartSeq !== undefined ? { eventsStartSeq: execution.eventsStartSeq } : {}),
      ...(execution.continuity ? { continuity: execution.continuity } : {}),
      ...(execution.recovery ? { recovery: execution.recovery } : {}),
      ...(execution.operationSummary ? { operationSummary: execution.operationSummary } : {}),
    };
  }

  private async attachThreadKnowledgeSelection(thread: ThreadDetail): Promise<ThreadDetail> {
    const readKnowledgeIds = (this.workspaceRouter as unknown as {
      listThreadKnowledgeBaseIds?: (threadId: string) => Promise<string[]>;
    }).listThreadKnowledgeBaseIds;
    if (typeof readKnowledgeIds !== 'function') return thread;
    try {
      const selectedKnowledgeBaseIds = await readKnowledgeIds.call(
        this.workspaceRouter,
        thread.id,
      );
      return { ...thread, selectedKnowledgeBaseIds };
    } catch {
      return thread;
    }
  }

  async getRunEventPage(
    runId: string,
    context: ExternalRequestContext,
    afterSeq: number,
    limit?: number,
  ): Promise<RunEventRead | undefined> {
    this.authorizedRunThread(runId, context);
    return this.store.runCoordinator?.readEvents({
      runId: asRunId(runId),
      afterSeq,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  async getRunExecutionMode(
    runId: string,
    context: ExternalRequestContext,
  ): Promise<'managed' | 'compatibility'> {
    this.authorizedRunThread(runId, context);
    const run = await this.store.runCoordinator?.getRun(asRunId(runId));
    return run?.kind === 'external' ? 'managed' : 'compatibility';
  }

  private async executionSnapshotFields(runId: string) {
    return await loadExternalRunExecutionFields({
      store: this.store,
      operationLedger: this.operationLedger,
      runId,
      fallbackMode: this.externalRoutePlan().mode,
    });
  }

  private executionLedgerMode(): ExecutionLedgerMode {
    return this.deps.executionLedgerMode ?? resolveExecutionLedgerMode();
  }

  private externalRoutePlan(runtimeType?: string): RouteOwnershipPlan {
    return resolveRouteOwnership(
      'external',
      runtimeType,
      process.env,
      this.executionLedgerMode(),
    );
  }

  private async assertExternalAdmissionMode(
    threadId: string,
    mode: 'managed' | 'compatibility',
  ): Promise<void> {
    try {
      await this.routeOwnership.assertNewAdmission(threadId, mode, 'external');
    } catch (error) {
      if (error instanceof RouteOwnershipError) {
        throw new ExternalExecutionModeError(
          error.message,
          error.code === 'EXECUTION_MODE_FLIP_BLOCKED'
            ? 'execution_mode_flip_blocked'
            : error.code,
        );
      }
      throw error;
    }
  }

  /** Run-scoped thread detail: hydrates O(run assistant messages) instead of
   *  the whole thread. Every snapshot consumer (external SSE attach replay,
   *  OpenAI streaming/non-streaming) filters to assistant rows at/after the
   *  run start, so this window is exact; hydrating a 16k-message whale thread
   *  per attach aborted the prod daemon at 90% heap (2026-11-19 10:48 death
   *  #8). Threads with no parseable run start keep a bounded newest window
   *  via the store default limit. */
  private async getRunThreadDetail(threadId: string, task: AgentTask | undefined): Promise<ThreadDetail> {
    const startedAtMs = runStartedAtMs(task);
    if (!Number.isFinite(startedAtMs)) {
      return this.workspaceRouter.getThread(threadId);
    }
    const [thread, runMessages] = await Promise.all([
      this.workspaceRouter.getThread(threadId, { limit: 1 }),
      this.workspaceRouter.listAssistantRunMessagesSince(threadId, new Date(startedAtMs).toISOString(), { includeToolCall: true }),
    ]);
    const { firstSeq: _windowFirstSeq, lastSeq: _windowLastSeq, ...threadMeta } = thread;
    return {
      ...threadMeta,
      messages: runMessages.map((message) => ({ ...message, role: 'assistant' as const })),
      hasMore: runMessages.length < threadMeta.historyCount,
    };
  }

  /** Polling feed for external-run SSE replay: O(run messages) per tick instead
   *  of a full ThreadDetail hydration (the OpenAI polling path made the same
   *  trade). startedAtMs keeps the snapshot cutoff semantics — NaN when the run
   *  has no parseable start, and callers skip replay in that case. `sinceIso`
   *  optionally advances the window to a caller-tracked high-water mark so
   *  steady-state ticks only read new messages; message ids already dedupe. */
  async getRunReplayFeed(
    runId: string,
    context: ExternalRequestContext,
    sinceIso?: string,
  ): Promise<ExternalRunReplayFeed> {
    const { task, threadId } = this.authorizedRunThread(runId, context);
    const startedAtMs = runStartedAtMs(task);
    if (!threadId || !Number.isFinite(startedAtMs)) {
      return { startedAtMs: Number.NaN, bridgeSessionKey: undefined, messages: [] };
    }
    const cutoffIso = sinceIso ?? new Date(startedAtMs).toISOString();
    const bridgeSessionKey = this.workspaceRouter.getThreadSessionKey(threadId) || undefined;
    const messages = await this.workspaceRouter.listAssistantRunMessagesSince(threadId, cutoffIso);
    return { startedAtMs, bridgeSessionKey, messages };
  }

  async getRunStatus(
    runId: string,
    context: ExternalRequestContext,
  ): Promise<AgentTask | undefined> {
    this.authorizedRunThread(runId, context);
    return this.store.getAgentTaskByRunId(runId);
  }

  private authorizedRunThread(runId: string, context: ExternalRequestContext): { task?: AgentTask; threadId: string } {
    const principalId = requireExternalPrincipal(context);
    const resolved = this.resolveRunThread(runId);
    const externalThread = resolved.threadId
      ? this.store.getExternalThreadByThreadId?.(resolved.threadId)
      : undefined;
    if (!externalThread) {
      if (externalLegacyUserIdCompatEnabled()) return resolved;
      throw new ExternalPrincipalError(
        'Run is not bound to an authenticated external principal.',
        403,
        'external_run_not_bound',
      );
    }
    assertExternalThreadAccess(externalThread, principalId);
    return resolved;
  }

  private resolveProvider(providerId?: string) {
    const requested = String(providerId || '').trim();
    if (requested) {
      const provider = this.store.getModelProvider(requested);
      if (!provider) {
        throw new Error(`Provider not found: ${requested}`);
      }
      return provider;
    }
    const provider = this.store.listModelProviders()[0];
    if (!provider) {
      throw new Error('No model provider is configured. Create a provider before starting an external run.');
    }
    return provider;
  }

  private async ensureWorkspaceConfig(project: ExternalProject, model?: string) {
    const current = await this.readAndMigrateConfigFile();
    const config: DesktopConnectConfig = {
      ...(current.config || {}),
      projects: Array.isArray(current.config?.projects) ? [...current.config.projects] : [],
    };
    const existingIndex = config.projects!.findIndex((item) =>
      item?.workspace_id === project.workspaceId || item?.name === project.workspaceId
    );
    const existing = existingIndex >= 0 ? config.projects![existingIndex] : undefined;
    const defaultRuntimeImageId = Array.isArray(config.sandbox_runtime_images)
      ? config.sandbox_runtime_images.find((image) => image?.agent_type === project.agentType)?.id
      : undefined;
    const options = {
      ...(existing?.agent?.options || {}),
      work_dir: project.workspacePath,
      user_id: project.userId,
      provider_id: project.providerId,
      ...(model ? { model } : {}),
      sandbox: {
        ...(existing?.agent?.options?.sandbox || {}),
        enabled: true,
        ...(defaultRuntimeImageId ? { runtime_image_id: defaultRuntimeImageId } : {}),
        state_scope: 'project' as const,
        sandbox_lifecycle: 'per_thread' as const,
      },
    };
    const nextProject: DesktopProjectConfig = {
      workspace_id: project.workspaceId,
      name: project.workspaceId,
      agent: {
        ...(existing?.agent || {}),
        type: project.agentType,
        options,
      },
      platforms: Array.isArray(existing?.platforms) ? existing!.platforms : [],
      admin_from: existing?.admin_from,
      disabled_commands: existing?.disabled_commands,
    };
    if (existingIndex >= 0) {
      // External run creation calls this on every request; persisting the
      // identical project would also trigger refreshBindings + emitRuntime in
      // the controller save path, so keep repeats write-free.
      if (JSON.stringify(config.projects![existingIndex]) === JSON.stringify(nextProject)) {
        return;
      }
      config.projects![existingIndex] = nextProject;
    } else {
      config.projects!.push(nextProject);
    }
    await this.deps.saveRuntimeConfig(config);
  }

  private async ensureThread(project: ExternalProject, input: ExternalRunCreateInput): Promise<ExternalThread> {
    const externalThreadId = normalizeExternalId(input.external_thread_id || `thread-${randomUUID()}`, 'external_thread_id');
    const existing = this.store.getExternalThread(project.userId, project.externalProjectId, externalThreadId);
    if (existing) {
      assertExternalThreadAccess(existing, project.principalId || project.userId);
      if (!existing.principalId && project.principalId) {
        return this.store.upsertExternalThread({ ...existing, principalId: project.principalId });
      }
      const thread = await this.workspaceRouter.getThread(existing.threadId).catch(() => undefined);
      if (thread) {
        return existing;
      }
    }
    const workspacePath = this.threadWorkspacePath(project.userId, project.externalProjectId, externalThreadId);
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
    const title = String(input.title || externalThreadId).trim() || externalThreadId;
    const thread = await this.workspaceRouter.createThread(project.workspaceId, title);
    const now = new Date().toISOString();
    return this.store.upsertExternalThread({
      userId: project.userId,
      ...(project.principalId ? { principalId: project.principalId } : {}),
      externalProjectId: project.externalProjectId,
      externalThreadId,
      workspaceId: project.workspaceId,
      threadId: thread.id,
      workspacePath,
      metadata: input.metadata || {},
      createdAt: now,
      updatedAt: now,
    });
  }

  private async readAndMigrateConfigFile(): Promise<RuntimeConfigState> {
    return this.deps.readRuntimeConfig();
  }

  private projectBasePath(userId: string, externalProjectId: string) {
    return join(
      this.workspaceRoot(),
      'users',
      normalizeExternalSegment(userId, 'user'),
      'projects',
      normalizeExternalSegment(externalProjectId, 'project'),
    );
  }

  private threadWorkspacePath(userId: string, externalProjectId: string, externalThreadId: string) {
    return join(
      this.projectBasePath(userId, externalProjectId),
      'threads',
      normalizeExternalSegment(externalThreadId, 'thread'),
      'workspace',
    );
  }

  private workspaceRoot() {
    return String(process.env.AGENTDOCK_EXTERNAL_WORKSPACE_ROOT || '').trim()
      || join(this.userDataPath, 'external-workspaces');
  }
}
