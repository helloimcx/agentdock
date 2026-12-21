import { randomUUID } from 'node:crypto';
import type { DesktopBridgeEvent, ThreadDetail, ThreadGetOptions, ThreadSummary } from '@cc/superai-contracts';
import {
  LOCALCORE_ACP_AGENT_TYPE,
  normalizeDesktopBridgeButtonOption,
  normalizePermissionResponse,
} from '@cc/superai-contracts';
import { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { SubmissionStatus } from './store/submission-store.js';
import type { EventBus } from '@cc/plugin-sdk';
import type {
  AcpSessionState,
  LocalCoreProjectConfig,
  RunningPermissionRequest,
} from '../router/workspace-router-types.js';
import { ThreadSubmissionDispatcher, type SendThreadMessageOptions } from './thread-submission-dispatcher.js';
import { LocalCoreAcpTransport } from './local-core-acp-transport.js';
import { LocalCoreAcpTurnCoordinator } from './local-core-acp-turn-coordinator.js';
import { AcpTraceProjector } from './local-core-acp-trace-projector.js';
import { createObservedAcpOperationRecorder } from './local-core-acp-observed-operations.js';
import { LocalCoreAcpManagedOperations } from './local-core-acp-managed-operations.js';
import { LocalCoreAcpSessionCoordinator } from './local-core-acp-session-coordinator.js';
import { LocalCoreAcpResponseProcessor, type SchedulerHandlers } from './local-core-acp-response-processor.js';
import type { ThreadMessageInput } from './local-core-acp-content.js';
import { normalizeThreadMessageInput } from './local-core-acp-content.js';
import { DEFAULT_AGENT_MODE } from './local-core-slash-commands.js';
import { stripObservedToolTranscriptsFromAssistantText } from './local-core-acp-progress.js';
import { resolveAgentAcpBehavior } from '../agents/index.js';
import { routeFromPlatformThreadBinding } from '../scheduler/scheduled-job-route.js';
import { isLocalSubmissionCommand, ThreadSlashCommandDispatcher } from '../thread/thread-slash-command-dispatcher.js';
import { createProviderCommandOptions } from '../thread/thread-command-service.js';
import { distillSessionHandoff } from './session-handoff-distiller.js';
import { createAcpRunCostRecorder, type AcpRunCostRecorder } from './run-cost-event.js';
import { RouteOwnershipGuard } from '../execution/route-execution.js';
import { resolveRouteAdmission } from './local-core-acp-route-admission.js';
import { withManagedContextCheckpoint } from './managed-context-prompt.js';
import {
  admitCanonicalThreadMessage,
  admitQueuedThreadMessage,
} from './local-core-acp-message-admission.js';
import { interruptAcpRun } from './local-core-acp-cancellation.js';
import { registerDiscoveredArtifacts as discoverRunArtifacts } from './local-core-acp-artifacts.js';
import {
  projectInterruptedRun,
  projectRunFailure,
  settleManagedRunEnd,
  type AcpRunFlow,
} from './local-core-acp-run-projection.js';

import { toLocalCoreErrorInfo } from '../kernel/local-core-errors.js';
import { ACP_PROMPT_TIMEOUT_MS } from '../agents/shared/execution-timeouts.js';
import { LocalCoreAcpActions } from './local-core-acp-actions.js';
import { LocalCoreAcpPiDurableRuntime } from './local-core-acp-pi-durable.js';
import { closeLocalCoreAcpRuntime } from './local-core-acp-shutdown.js';
import { createAcpApprovalRequest } from './local-core-acp-approval-request.js';

import { RemoteMeshScreenSessionManager } from '../execution/remote-mesh/screen-session-manager.js';

import type { CostService } from '../cost/cost-service.js';

export type { SendThreadMessageOptions } from './thread-submission-dispatcher.js';


type LocalCoreAcpBackendOptions = {
  store: LocalCoreAcpStore;
  costService?: CostService;
  runThreadMap: Map<string, string>;
  cliBinDir?: string;
  localCoreBase?: string;
  emitBridge: (event: DesktopBridgeEvent) => void;
  eventBus: EventBus;
  scheduler: SchedulerHandlers;
  getAgentTypes?: () => string[];
  executeMesh?: (input: { nodeId: string; capability: string; args: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal }) => Promise<any>;
  log?: (message: string) => void;
};

export class LocalCoreAcpBackend {
  private readonly screenSessions: RemoteMeshScreenSessionManager;
  private readonly transport: LocalCoreAcpTransport;
  private readonly turnCoordinator: LocalCoreAcpTurnCoordinator;
  private readonly sessionCoordinator: LocalCoreAcpSessionCoordinator;
  private readonly responseProcessor: LocalCoreAcpResponseProcessor;
  private readonly slashCommands: ThreadSlashCommandDispatcher;
  // Thread-scoped "always allow" memory. Kept at backend level (not on the ACP
  // session) so the choice survives session rebuilds; in-memory only, so a
  // Local AI Core restart asks once again.
  private readonly threadAllowAll = new Set<string>();
  private readonly submissionDispatcher: ThreadSubmissionDispatcher;
  private readonly durable: LocalCoreAcpPiDurableRuntime;
  private readonly actions: LocalCoreAcpActions;
  private readonly runCostRecorder: AcpRunCostRecorder;
  private readonly routeOwnership: RouteOwnershipGuard;
  private readonly managedOperations: LocalCoreAcpManagedOperations;
  private readonly managedSweeps = new Set<Promise<unknown>>();
  private closing = false;
  private closePromise?: Promise<void>;

  constructor(private readonly options: LocalCoreAcpBackendOptions) {
    this.routeOwnership = new RouteOwnershipGuard({
      coordinator: options.store.runCoordinator,
      activeSubmissions: (threadId) => [
        ...options.store.submissions.listPending(threadId),
        ...options.store.submissions.listActive().filter((submission) => submission.threadId === threadId),
      ],
      allActiveSubmissions: () => [
        ...options.store.submissions.listPending(),
        ...options.store.submissions.listActive(),
      ],
    });
    this.runCostRecorder = createAcpRunCostRecorder({
      runThreadMap: options.runThreadMap,
      store: options.store,
      costService: options.costService,
    });
    this.durable = new LocalCoreAcpPiDurableRuntime({
      store: options.store,
      eventBus: options.eventBus,
      emitBridge: (event) => this.emitBridgeEvent(event),
      costService: options.costService,
      endRun: (runId, status) => this.turnCoordinator.endRun(runId, status),
      log: options.log,
    });
    this.screenSessions = new RemoteMeshScreenSessionManager({
      execute: options.executeMesh,
      log: options.log,
      onFailure: (runId) => { void this.interruptRun(runId).catch(error => options.log?.(`Screen interruption failed: ${String(error)}`)); },
    });
    this.transport = new LocalCoreAcpTransport({
      log: options.log,
      onAgentRequest: (session, payload) => this.handleAgentRequest(session, payload),
      onAgentNotification: (session, payload) => this.handleAgentNotification(session, payload),
      onSessionClosed: (session, error) => this.handleTransportSessionClosed(session, error),
    });
    this.managedOperations = new LocalCoreAcpManagedOperations({
      store: options.store,
      sendRaw: (session, payload) => this.transport.sendRaw(session, payload),
      log: options.log,
    });
    const traceProjector = new AcpTraceProjector(options.store.trace, (runId, modelName, usage) => {
      this.runCostRecorder.observe(runId, modelName, usage);
    }, createObservedAcpOperationRecorder(
      options.store,
      options.log,
      (runId, callId) => this.managedOperations.isManagedCall(runId, callId),
    ));
    this.turnCoordinator = new LocalCoreAcpTurnCoordinator({
      traceProjector,
      onRunCostFlush: (runId) => this.runCostRecorder.flush(runId),
      saveAssistantPartial: (threadId, runId, messageId, content) => this.options.store.threadRuntime.savePartial(threadId, runId, messageId, content),
      clearAssistantPartial: (threadId, runId) => this.options.store.threadRuntime.clearPartial(threadId, runId),
      onPartialError: (error) => this.options.log?.(`Assistant partial persistence failed: ${String(error)}`),
      emitBridge: (event) => this.emitBridgeEvent(event),
      appendMessage: (threadId, role, content, kind, toolCall, bridgeKind, bridgeStatus) => {
        this.options.store.appendMessage(threadId, role, content, kind, toolCall, bridgeKind, bridgeStatus);
      },
      upsertMessage: (threadId, id, role, content, kind, toolCall, bridgeKind, bridgeStatus) => {
        this.options.store.upsertMessage(threadId, id, role, content, kind, toolCall, bridgeKind, bridgeStatus);
      },
      hasPriorToolMessage: (threadId, needle, beforeIso) => this.options.store.hasAssistantToolCallMessage(threadId, needle, beforeIso),
      updateRunStatus: (runId, threadId, status) => {
        this.options.store.updateRun(runId, threadId, status);
        const task = this.options.store.getAgentTaskByRunId(runId);
        if (task) {
          this.options.store.updateAgentTask(task.taskId, {
            status: status === 'awaiting_input' ? 'waiting_for_user' : 'running',
          });
        }
      },
      onManagedApprovalRequested: (runId) => {
        const task = this.options.store.getAgentTaskByRunId(runId);
        if (task) {
          this.options.store.updateAgentTask(task.taskId, { status: 'waiting_for_user' });
        }
      },
      managedOperations: this.managedOperations,
      log: options.log,
      createApprovalRequest: (input) => createAcpApprovalRequest(options.store, input),
      getThreadAgentMode: (threadId) => this.options.store.getThreadRow(threadId)?.agent_mode || DEFAULT_AGENT_MODE,
      hasThreadAllowAll: (threadId) => this.threadAllowAll.has(threadId),
      executeMesh: options.executeMesh,
      sendRaw: (session, payload) => this.transport.sendRaw(session, payload),
    });
    this.sessionCoordinator = new LocalCoreAcpSessionCoordinator({
      store: options.store,
      transport: this.transport,
      runThreadMap: options.runThreadMap,
      cliBinDir: options.cliBinDir,
      localCoreBase: options.localCoreBase,
      onRunStopped: (runId) => { void this.screenSessions.stop(runId); },
      onBeforeInterrupt: (runId, reason) => this.trackManagedSweep(
        this.managedOperations.prepareRunCancellation(runId, reason),
      ),
      onSessionClosed: (runId, reason) => this.trackManagedSweep(
        this.managedOperations.handleSessionClosed(runId, reason),
      ),
      emitBridge: (event) => this.emitBridgeEvent(event),
      log: options.log,
    });
    this.slashCommands = new ThreadSlashCommandDispatcher({
      session: {
        listThreads: (workspaceId) => this.listThreads(workspaceId),
        getThread: (targetThreadId) => this.getThread(targetThreadId),
        createThread: (workspaceId, title) => this.createThread(workspaceId, title),
        renameThread: (targetThreadId, title) => this.renameThread(targetThreadId, title),
        deleteThread: (targetThreadId) => this.deleteThread(targetThreadId),
      },
      thread: {
        getThreadRow: (threadId) => this.options.store.getThreadRow(threadId),
        updateThreadAgentMode: (threadId, mode) => this.options.store.updateThreadAgentMode(threadId, mode),
        updateThreadAgentType: (threadId, agentType) => this.options.store.updateThreadAgentType(threadId, agentType),
        getLatestRunForThread: (threadId) => this.options.store.getActiveRunForThread(threadId) ?? this.options.store.getLatestRunForThread(threadId),
        createAuditEvent: (input) => {
          this.options.store.createAuditEvent(input);
        },
        getAgentTypes: options.getAgentTypes,
        setThreadMode: (threadId, mode) => this.sessionCoordinator.setThreadMode(threadId, mode),
        closeThreadSession: (threadId) => this.sessionCoordinator.closeThreadSession(threadId),
        interruptRun: (runId) => this.sessionCoordinator.interruptRun(runId),
        createHandoffOnAgentSwitch: ({ threadId, fromAgent, toAgent }) => {
          const latestRun = this.options.store.getLatestRunForThread(threadId);
          const spans = latestRun ? this.options.store.trace.listRunSpans(latestRun.id) : [];
          const thread = this.options.store.getThread(threadId, []);
          const messages = thread ? thread.messages : [];
          const payload = distillSessionHandoff({
            threadId,
            fromAgent,
            toAgent,
            lastRunId: latestRun?.id,
            messages,
            spans,
          });
          return this.options.store.sessionHandoffs.createHandoff({
            threadId,
            runId: latestRun?.id,
            fromAgent,
            toAgent,
            payload,
            status: 'pending',
          });
        },

        ...createProviderCommandOptions(this.options.store),
        log: options.log,

      },
    });
    this.responseProcessor = new LocalCoreAcpResponseProcessor({
      getScheduledDeliveryBinding: (threadId) => {
        const binding = this.options.store.getPlatformThreadBindingByThreadId(threadId);
        if (!binding) {
          return null;
        }
        return {
          workspaceId: binding.workspace_id,
          platform: binding.platform,
          route: routeFromPlatformThreadBinding(binding),
        };
      },
      scheduler: options.scheduler,
    });
    this.submissionDispatcher = new ThreadSubmissionDispatcher(
      this.options.store,
      (submission, config, options) => this.executeSubmission(submission, config, options),
      this.options.log,
      (attached) => {
        this.options.eventBus.emit({ type: 'thread.message.accepted', payload: {
          threadId: attached.threadId, workspaceId: attached.workspaceId, role: 'user',
          content: attached.content, kind: 'final', source: 'user',
        } });
      },
    );
    this.actions = new LocalCoreAcpActions({
      store: options.store,
      sessions: this.sessionCoordinator,
      transport: this.transport,
      managedOperations: this.managedOperations,
      eventBus: options.eventBus,
      threadAllowAll: this.threadAllowAll,
      emitBridge: (event) => this.emitBridgeEvent(event),
      resolveDurableWriteApproval: (input) => this.durable.resolveWriteApproval(input),
      sendThreadMessage: (threadId, content, config, actionOptions) => this.sendThreadMessage(threadId, content, config, actionOptions),
    });
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = closeLocalCoreAcpRuntime({
      submissionDispatcher: this.submissionDispatcher,
      sessionCoordinator: this.sessionCoordinator,
      screenSessions: this.screenSessions,
      managedSweeps: this.managedSweeps,
      managedOperations: this.managedOperations,
      store: this.options.store,
      turnCoordinator: this.turnCoordinator,
      durable: this.durable,
      ...(this.options.log ? { log: this.options.log } : {}),
    });
    return this.closePromise;
  }

  private trackManagedSweep<T>(promise: Promise<T>): Promise<T> {
    this.managedSweeps.add(promise);
    void promise.then(
      () => { this.managedSweeps.delete(promise); },
      () => { this.managedSweeps.delete(promise); },
    );
    return promise;
  }

  async listThreads(workspaceId: string): Promise<ThreadSummary[]> {
    return this.options.store.listThreadSummaries(workspaceId);
  }

  async createThread(workspaceId: string, title: string, agentType = LOCALCORE_ACP_AGENT_TYPE, agentMode = DEFAULT_AGENT_MODE): Promise<ThreadDetail> {
    return this.options.store.createThread(workspaceId, title, agentType, agentMode);
  }

  async getThread(threadId: string, options?: ThreadGetOptions): Promise<ThreadDetail> {
    const detail = this.options.store.getThread(threadId, [], options);
    return {
      ...detail,
      pendingPermissionRequest: this.turnCoordinator.getPendingPermissionRequest(this.sessionCoordinator.getSession(threadId), detail),
    };
  }

  listAssistantRunMessagesSince(threadId: string, sinceIso: string, options?: { includeToolCall?: boolean }) {
    return this.options.store.listAssistantRunMessagesSince(threadId, sinceIso, options);
  }

  async renameThread(threadId: string, title: string): Promise<ThreadDetail> {
    this.options.store.renameThread(threadId, title);
    return this.getThread(threadId);
  }

  async deleteThread(threadId: string) {
    this.sessionCoordinator.closeThreadSession(threadId);
    this.threadAllowAll.delete(threadId);
    this.options.store.deleteThread(threadId);
    return { deleted: true };
  }

  async sendThreadMessage(
    threadId: string, input: ThreadMessageInput, config?: LocalCoreProjectConfig,
    options: SendThreadMessageOptions = {},
  ) {
    return this.routeOwnership.runExclusive(threadId, () => (
      this.sendThreadMessageSerialized(threadId, input, config, options)
    ));
  }

  private async sendThreadMessageSerialized(
    threadId: string, input: ThreadMessageInput, config?: LocalCoreProjectConfig,
    options: SendThreadMessageOptions = {},
  ) {
    if (!config) throw new Error('localcore-acp message send requires a workspace config.');
    const row = this.options.store.getThreadRow(threadId);
    if (!row) throw new Error(`Thread not found: ${threadId}`);
    const message = normalizeThreadMessageInput(input);
    const content = message.displayText;
    const isCommand = isLocalSubmissionCommand(content);
    const routeAdmission = isCommand || options.canonicalAdmission || options.operationKind === 'action'
      ? undefined
      : await resolveRouteAdmission({
          store: this.options.store,
          routeOwnership: this.routeOwnership,
          threadId,
          runtimeType: row.agent_type,
          workspaceId: row.workspace_id,
          input,
          message,
          config,
          options,
        });
    const canonicalResult = admitCanonicalThreadMessage({
      store: this.options.store,
      eventBus: this.options.eventBus,
      submissionDispatcher: this.submissionDispatcher,
      threadId,
      row,
      content,
      isCommand,
      config,
      options,
      routeAdmission,
      log: this.options.log,
    });
    if (canonicalResult) return canonicalResult;
    const admitted = admitQueuedThreadMessage({
      store: this.options.store,
      threadId,
      row,
      input,
      message,
      content,
      isCommand,
      config,
      options,
    });
    if (!isCommand) options.onRunAdmitted?.(admitted.submission.runId);
    let responseStatus = admitted.submission.status;
    if (admitted.submission.status === 'pending') this.submissionDispatcher.remember(admitted.submission.id, config, options);
    if (!admitted.deduplicated) {
      this.options.eventBus.emit({ type: 'thread.message.accepted', payload: {
        threadId, workspaceId: row.workspace_id, role: 'user', content, kind: 'final', source: 'user',
      } });
    }
    if (isCommand) {
      const completed = await this.completeCommandSubmission(admitted.submission, config, options);
      if (completed) responseStatus = completed;
    }
    setImmediate(() => { void this.submissionDispatcher.drain(threadId).catch((error) => this.options.log?.(`submission dispatch failed: ${String(error)}`)); });
    return { runId: isCommand ? '' : admitted.submission.runId, submissionId: admitted.submission.id,
      status: responseStatus, deduplicated: admitted.deduplicated };
  }

  async resumePendingSubmissions(resolveConfig: (threadId: string, options?: SendThreadMessageOptions) => Promise<LocalCoreProjectConfig>) {
    await this.options.store.operations.coordinator.recoverAfterRestart();
    await this.options.store.managedRuns.reconcileInterruptedRuns();
    const reconciledChildren = await this.options.store.runOrchestrator.reconcileTerminalChildren();
    for (const failure of reconciledChildren.failed) {
      this.options.log?.(
        `Child reconciliation failed for ${failure.childRunId}: ${failure.code}: ${failure.message}`,
      );
    }
    await this.durable.prepareForResume(resolveConfig);
    return this.submissionDispatcher.resume(resolveConfig);
  }

  async wakeThreadSubmissions(
    threadId: string,
    resolveConfig: (threadId: string, options?: SendThreadMessageOptions) => Promise<LocalCoreProjectConfig>,
  ) {
    await this.submissionDispatcher.wake(threadId, resolveConfig);
  }

  private async completeCommandSubmission(
    submission: import('./store/submission-store.js').ThreadSubmission,
    config: LocalCoreProjectConfig, options: SendThreadMessageOptions,
  ): Promise<'completed' | undefined> {
    if (!(submission.status === 'pending' && this.options.store.submissions.claim(submission.id, true))) return undefined;
    try {
      await this.executeSubmission(submission, config, options);
      this.options.store.submissions.finish(submission.id, 'completed', { runId: '' });
      return 'completed';
    } catch (error) {
      this.options.store.submissions.finish(submission.id, 'unknown', undefined, String(error));
      throw error;
    } finally { this.submissionDispatcher.forget(submission.id); }
  }

  private async executeSubmission(
    submission: import('./store/submission-store.js').ThreadSubmission,
    config: LocalCoreProjectConfig, options: SendThreadMessageOptions,
  ) {
    const threadId = submission.threadId;
    const runId = submission.runId;
    const row = this.options.store.getThreadRow(threadId);
    if (!row) throw new Error(`Thread not found: ${threadId}`);
    const message = (submission.payload as { input: ThreadMessageInput }).input;
    const content = normalizeThreadMessageInput(message).displayText;
    const slashCommandResult = await this.slashCommands.execute({
      threadId,
      workspaceId: row.workspace_id,
      content,
      defaultAgentType: config.agentType,
      defaultTitle: `New thread ${new Date().toLocaleTimeString()}`,
    });
    if (slashCommandResult.handled) {
      const activeThreadEffect = (slashCommandResult.effects || [])
        .find((effect) => effect.type === 'activate_thread');
      this.options.store.appendRunFinalMessage(runId, threadId, slashCommandResult.displayText);
      this.options.eventBus.emit({
        type: 'thread.message.accepted',
        payload: {
          threadId,
          workspaceId: row.workspace_id,
          role: 'assistant',
          content: slashCommandResult.displayText,
          kind: 'final',
          source: 'system',
        },
      });
      if (activeThreadEffect) {
        this.options.eventBus.emit({
          type: 'thread.session.activated',
          payload: {
            workspaceId: row.workspace_id,
            threadId: activeThreadEffect.threadId,
            previousThreadId: threadId,
            reason: activeThreadEffect.reason,
          },
        });
      }
      this.emitBridgeEvent({
        type: 'reply',
        sessionKey: row.bridge_session_key,
        content: slashCommandResult.displayText,
      });
      this.emitBridgeEvent({
        type: 'typing_stop',
        sessionKey: row.bridge_session_key,
      });
      if (this.options.store.getRun(runId)) this.options.store.updateRun(runId, threadId, 'completed');
      if (submission.taskId) this.options.store.updateAgentTask(submission.taskId, { status: 'completed' });
      await this.options.store.managedRuns.complete(runId, { handled: true, slashCommand: true });
      return;
    }
    this.options.store.updateRun(runId, threadId, 'running');
    this.options.store.submissions.finish(submission.id, 'running');
    if (submission.taskId) this.options.store.updateAgentTask(submission.taskId, { status: 'running' });
    this.options.eventBus.emit({ type: 'run.started', payload: {
      runId, threadId, workspaceId: row.workspace_id, prompt: content, sessionKey: row.bridge_session_key,
    } });
    await this.runPrompt(threadId, runId, row.bridge_session_key, config, message, options);
  }

  async sendThreadAction(threadId: string, content: string, config?: LocalCoreProjectConfig, options: SendThreadMessageOptions = {}): Promise<{ runId: string; submissionId?: string; status?: SubmissionStatus; deduplicated?: boolean }> {
    return this.actions.sendThreadAction(threadId, content, config, options);
  }

  async interruptRun(runId: string): Promise<{ interrupted: boolean }> {
    return interruptAcpRun({
      runId,
      store: this.options.store,
      submissionDispatcher: this.submissionDispatcher,
      runThreadMap: this.options.runThreadMap,
      cancelDurableThread: (threadId) => this.durable.cancelThread(threadId),
      sessionInterruptRun: (targetRunId) => this.sessionCoordinator.interruptRun(targetRunId),
      stopScreenSessions: (targetRunId) => this.screenSessions.stop(targetRunId),
      log: this.options.log,
    });
  }

  async setThreadMode(threadId: string, mode: string) {
    return this.sessionCoordinator.setThreadMode(threadId, mode);
  }

  closeThreadSession(threadId: string) {
    const runId = this.sessionCoordinator.getSession(threadId)?.currentRunId;
    if (runId) void this.screenSessions.stop(runId);
    this.sessionCoordinator.closeThreadSession(threadId);
  }

  private async runPrompt(
    threadId: string,
    runId: string,
    bridgeSessionKey: string,
    config: LocalCoreProjectConfig,
    input: ThreadMessageInput,
    options: SendThreadMessageOptions = {},
  ) {
    const row = this.options.store.getThreadRow(threadId);
    if (!row) {
      throw new Error(`Thread not found: ${threadId}`);
    }
    let session: AcpSessionState | null = null;
    const runStartedAt = Date.now();
    const flow: AcpRunFlow = { runId, threadId, workspaceId: row.workspace_id, bridgeSessionKey, config };
    try {
      this.options.runThreadMap.set(runId, threadId);
      this.emitBridgeEvent({
        type: 'typing_start',
        sessionKey: bridgeSessionKey,
        replyCtx: runId,
      });
      const message = normalizeThreadMessageInput(input);
      const content = message.displayText;
      if (row.agent_type === 'pi-durable') {
        await this.durable.runPrompt(threadId, runId, bridgeSessionKey, config, content, options, runStartedAt);
        return;
      }
      session = await this.sessionCoordinator.ensureSession(threadId, bridgeSessionKey, config, {
        permissionMode: options.permissionMode,
        runtimeEnv: options.runtimeEnv,
        runId,
      });
      this.options.log?.(`[acp.run:${runId}] session ready in ${Date.now() - runStartedAt}ms`);
      if (this.isRunInterrupted(runId)) {
        await this.finishInterruptedRun(runId, threadId, row.workspace_id, bridgeSessionKey);
        return;
      }
      session.currentRunId = runId;
      session.currentTurn = this.buildRunningTurn(threadId, runId, row, runStartedAt);
      const screenReady = await this.screenSessions.begin(runId, config);
      if (!screenReady || this.isRunInterrupted(runId)) {
        await this.finishInterruptedRun(runId, threadId, row.workspace_id, bridgeSessionKey);
        return;
      }
      const promptPromise = this.transport.request(session, 'session/prompt', {
        sessionId: session.sessionId,
        messageId: randomUUID(),
        prompt: (await withManagedContextCheckpoint({ store: this.options.store, runId, contentParts: message.contentParts, log: this.options.log })).contentParts,
      }, ACP_PROMPT_TIMEOUT_MS) as Promise<{ stopReason?: string }>;
      this.options.log?.(`[acp.run:${runId}] prompt sent in ${Date.now() - runStartedAt}ms`);
      session.promptPromise = promptPromise;
      const result = await promptPromise;
      this.options.log?.(`[acp.run:${runId}] prompt completed in ${Date.now() - runStartedAt}ms`);
      const currentTurn = session.currentTurn;
      if (!currentTurn || currentTurn.runId !== runId) {
        return;
      }
      await this.processPromptResult(flow, session, currentTurn, content, result);
    } catch (error) {
      if (this.closing) return;
      if (this.isRunInterrupted(runId)) {
        await this.finishInterruptedRun(runId, threadId, row.workspace_id, bridgeSessionKey);
        return;
      }
      await this.handleRunFailure(flow, error);
    } finally {
      await this.releaseRunSession(session, runId, threadId, config);
    }
  }

  private isRunInterrupted(runId: string) {
    return this.options.store.getRun(runId)?.status === 'interrupted';
  }

  /** Fresh turn state for one prompt: finals always load (small); progress
   * loads only for behaviors with replay suppression (hermes) — claudecode
   * turns never hydrate megabytes of progress rows they will not read. */
  private buildRunningTurn(threadId: string, runId: string, row: { agent_type: string }, runStartedAt: number): NonNullable<AcpSessionState['currentTurn']> {
    const priorAssistantFinalMessages = this.options.store.listAssistantFinalMessages(threadId);
    const behavior = resolveAgentAcpBehavior(row.agent_type);
    const priorAssistantProgressMessages = behavior.shouldSuppressProgress
      ? this.options.store.listAssistantProgressMessages(threadId)
      : undefined;
    return {
      runId,
      startedAtIso: new Date(runStartedAt).toISOString(),
      replyCtx: runId,
      previewHandle: randomUUID(),
      thoughtPreviewHandle: randomUUID(),
      thoughtMessageId: `${runId}-thought-1`,
      agentType: row.agent_type,
      assistantText: '',
      rawAssistantText: '',
      assistantSequence: 1,
      assistantMessageId: `${runId}-assistant-1`,
      closedAssistantSegments: 0,
      priorAssistantFinalMessages,
      priorAssistantProgressMessages,
      thoughtText: '',
      thoughtSequence: 1,
      typingStarted: true,
      previewStarted: false,
      thoughtPreviewStarted: false,
      pendingToolCallTitle: undefined,
      pendingToolCallId: undefined,
      pendingToolCallDetail: undefined,
      activeToolCallKey: undefined,
      pendingToolCalls: {},
      pendingToolCallOrder: [],
      toolCallSequence: 0,
      toolObservations: [],
      permission: null,
    };
  }

  private async processPromptResult(
    flow: AcpRunFlow,
    session: AcpSessionState,
    currentTurn: NonNullable<AcpSessionState['currentTurn']>,
    content: string,
    result: { stopReason?: string },
  ) {
    this.turnCoordinator.closePendingThoughtSegment(session);
    this.turnCoordinator.flushPendingToolCall(session);
    const behavior = resolveAgentAcpBehavior(currentTurn.agentType);
    // Slash commands complete even when no reply is derivable; cancellation is
    // handled by finalizeRunOutcome. Assistant text resets at every tool-call
    // boundary and empty segment closes still bump assistantSequence, so a
    // silent agent failure (e.g. abort on a provider error) is a turn with no
    // current text, no non-empty closed segment, and no tool activity — it
    // used to be recorded as 'completed' with no final message, which left
    // automation consumers only an opaque "final result unavailable" to
    // diagnose from.
    let handled = Boolean(currentTurn.assistantText?.trim())
      || (currentTurn.closedAssistantSegments || 0) > 0
      || (currentTurn.toolCallSequence || 0) > 0;
    if (currentTurn.assistantText) {
      const normalizedFinalAssistantText = behavior.normalizeFinalAssistantText({
        rawText: currentTurn.rawAssistantText || currentTurn.assistantText,
        priorAssistantMessages: currentTurn.priorAssistantFinalMessages || [],
      });
      const assistantText = stripObservedToolTranscriptsFromAssistantText(
        normalizedFinalAssistantText,
        currentTurn.toolObservations,
      );
      const processed = await this.responseProcessor.processAssistantResponse(flow.threadId, assistantText);
      if (processed.displayContent) {
        this.turnCoordinator.discardAssistantPartial(session);
        this.persistFinalReply(flow, processed.displayContent);
        handled = true;
      } else {
        // Normalization or tool-transcript stripping emptied the surviving
        // text; fall back to whether the turn produced durable output
        // elsewhere instead of completing with no final message.
        handled = (currentTurn.closedAssistantSegments || 0) > 0
          || (currentTurn.toolCallSequence || 0) > 0;
      }
      for (const systemResponse of processed.systemResponses) {
        this.options.store.appendMessage(flow.threadId, 'system', systemResponse, 'system');
        this.options.eventBus.emit({
          type: 'thread.message.accepted',
          payload: {
            threadId: flow.threadId,
            workspaceId: flow.workspaceId,
            role: 'system',
            content: systemResponse,
            kind: 'system',
            source: 'system',
          },
        });
      }
    } else if (String(content || '').trim().startsWith('/')) {
      const slashReply = this.responseProcessor.deriveSlashCommandReply(content, result as Record<string, unknown>);
      if (slashReply) {
        this.persistFinalReply(flow, slashReply);
      }
      handled = true;
    } else if (result?.stopReason === 'cancelled') {
      this.emitBridgeEvent({
        type: 'reply',
        sessionKey: flow.bridgeSessionKey,
        replyCtx: flow.runId,
        content: 'Request cancelled.',
      });
    }
    await this.finalizeRunOutcome(flow, result, { handled });
  }

  /** Shared persistence for a final assistant reply (agent answer or slash
   * reply): run-final row, thread.message.accepted event, reply bridge. The
   * failure tail does NOT reuse this pair — there the reply bridge must stay
   * ordered after run.failed/localcore.error. */
  private persistFinalReply(flow: AcpRunFlow, replyContent: string) {
    this.options.store.appendRunFinalMessage(flow.runId, flow.threadId, replyContent);
    this.options.eventBus.emit({
      type: 'thread.message.accepted',
      payload: {
        threadId: flow.threadId,
        workspaceId: flow.workspaceId,
        role: 'assistant',
        content: replyContent,
        kind: 'final',
        source: 'agent',
      },
    });
    this.emitBridgeEvent({
      type: 'reply',
      sessionKey: flow.bridgeSessionKey,
      replyCtx: flow.runId,
      content: replyContent,
    });
  }

  private async finalizeRunOutcome(flow: AcpRunFlow, result: { stopReason?: string }, options: { handled: boolean }) {
    const cancelled = result?.stopReason === 'cancelled';
    if (!cancelled && !options.handled) {
      // A run that already ended keeps that outcome: interrupted runs get the
      // canonical interrupted cleanup (endRun, typing_stop), while failed runs
      // already went through the full failure tail.
      const status = this.options.store.getRun(flow.runId)?.status;
      if (status === 'interrupted') {
        await this.finishInterruptedRun(flow.runId, flow.threadId, flow.workspaceId, flow.bridgeSessionKey);
      } else if (status !== 'failed') {
        await this.handleRunFailure(flow, new Error(`Agent turn ended without producing a final answer (stopReason: ${result?.stopReason || 'unknown'}).`));
      }
      return;
    }
    if (await settleManagedRunEnd({
      store: this.options.store,
      managedOperations: this.managedOperations,
      runId: flow.runId,
      reason: cancelled ? 'acp_prompt_cancelled' : 'acp_prompt_finished',
      log: this.options.log,
    })) {
      this.emitBridgeEvent({
        type: 'typing_stop',
        sessionKey: flow.bridgeSessionKey,
        replyCtx: flow.runId,
      });
      return;
    }
    const outcome = cancelled
      ? {
          nextStatus: 'interrupted' as const,
          turnResult: 'failed' as const,
          task: { status: 'cancelled' as const, summary: 'Request cancelled.' },
        }
      : {
          nextStatus: 'completed' as const,
          turnResult: 'completed' as const,
          task: { status: 'completed' as const, summary: 'Task completed.' },
        };
    this.options.store.updateRun(flow.runId, flow.threadId, outcome.nextStatus);
    this.turnCoordinator.endRun(flow.runId, outcome.turnResult);
    this.registerTaskOutcomeForRun(flow, outcome.task);
    this.options.eventBus.emit({
      type: 'run.completed',
      payload: {
        runId: flow.runId,
        threadId: flow.threadId,
        workspaceId: flow.workspaceId,
        stopReason: result?.stopReason,
      },
    });
    this.emitBridgeEvent({
      type: 'typing_stop',
      sessionKey: flow.bridgeSessionKey,
      replyCtx: flow.runId,
    });
  }

  /** Shared tail for a run that produced an agent task: register discovered
   * artifacts and record the task outcome (success, cancellation, failure). */
  private registerTaskOutcomeForRun(flow: AcpRunFlow, update: Parameters<LocalCoreAcpStore['updateAgentTask']>[1]) {
    const task = this.options.store.getAgentTaskByRunId(flow.runId);
    if (!task) {
      return;
    }
    const workspaceDir = flow.workspaceId ? this.options.store.getWorkspaceRegistryEntry(flow.workspaceId)?.path : undefined;
    discoverRunArtifacts({
      store: this.options.store,
      taskId: task.taskId,
      workspaceDir: workspaceDir || flow.config.workDir,
      runId: flow.runId,
      log: this.options.log,
    });
    this.options.store.updateAgentTask(task.taskId, update);
  }

  private registerDiscoveredArtifacts(taskId: string, workspaceDir?: string, runId?: string) {
    discoverRunArtifacts({
      store: this.options.store,
      taskId,
      workspaceDir,
      runId,
      log: this.options.log,
    });
  }

  private async handleRunFailure(flow: AcpRunFlow, error: unknown) {
    if (await settleManagedRunEnd({
      store: this.options.store,
      managedOperations: this.managedOperations,
      runId: flow.runId,
      reason: 'acp_run_failed',
      log: this.options.log,
    })) {
      this.emitBridgeEvent({
        type: 'typing_stop',
        sessionKey: flow.bridgeSessionKey,
        replyCtx: flow.runId,
      });
      return;
    }
    projectRunFailure({
      flow,
      error,
      store: this.options.store,
      eventBus: this.options.eventBus,
      emitBridgeEvent: (event) => this.emitBridgeEvent(event),
      endRun: (runId, status) => this.turnCoordinator.endRun(runId, status),
      registerTaskOutcome: (targetFlow, update) => this.registerTaskOutcomeForRun(targetFlow, update),
    });
  }

  private async releaseRunSession(session: AcpSessionState | null, runId: string, threadId: string, config: LocalCoreProjectConfig) {
    if (session) this.turnCoordinator.flushAssistantPartial(session);
    await this.screenSessions.stop(runId);
    if (session?.currentRunId === runId) {
      session.currentRunId = null;
    }
    if (session?.currentTurn?.runId === runId) {
      session.currentTurn = null;
    }
    if (session) {
      session.promptPromise = null;
      session.schedulerJobCreatedByRun.delete(runId);
    }
    if (session?.launchPermissionMode === 'bypassPermissions') this.sessionCoordinator.closeThreadSession(threadId);
    else this.sessionCoordinator.releaseThreadSession(threadId, config);
    this.options.runThreadMap.delete(runId);
  }

  private async finishInterruptedRun(
    runId: string,
    threadId: string,
    workspaceId: string,
    bridgeSessionKey: string,
  ) {
    if (await settleManagedRunEnd({
      store: this.options.store,
      managedOperations: this.managedOperations,
      runId,
      reason: 'acp_run_interrupted',
      log: this.options.log,
    })) {
      this.emitBridgeEvent({
        type: 'typing_stop',
        sessionKey: bridgeSessionKey,
        replyCtx: runId,
      });
      return;
    }
    projectInterruptedRun({
      runId,
      threadId,
      workspaceId,
      bridgeSessionKey,
      store: this.options.store,
      eventBus: this.options.eventBus,
      emitBridgeEvent: (event) => this.emitBridgeEvent(event),
      endRun: (targetRunId, status) => this.turnCoordinator.endRun(targetRunId, status),
    });
  }

  private handleAgentRequest(session: AcpSessionState, payload: any) {
    this.turnCoordinator.handleAgentRequest(session, payload);
  }

  private handleAgentNotification(session: AcpSessionState, payload: any) {
    if (session.currentTurn && !session.currentTurn.firstAgentUpdateLogged) {
      session.currentTurn.firstAgentUpdateLogged = true;
      this.options.log?.(`[acp.run:${session.currentTurn.runId}] first agent update received`);
    }
    this.turnCoordinator.handleAgentNotification(session, payload);
  }

  private handleTransportSessionClosed(session: AcpSessionState, error: Error) {
    this.turnCoordinator.flushAssistantPartial(session);
    if (session.currentRunId) void this.screenSessions.stop(session.currentRunId);
    const row = this.options.store.getThreadRow(session.threadId);
    const runtimeId = session.currentTurn?.agentType || row?.agent_type || '';
    const errorInfo = toLocalCoreErrorInfo(error, 'runtime_exited', {
      threadId: session.threadId,
      workspaceId: row?.workspace_id || '',
      runtimeId,
    });
    void this.sessionCoordinator.handleTransportSessionClosed(session, error).catch((cause) => {
      this.options.log?.(`ACP session close settlement failed: ${String(cause)}`);
    });
    this.options.eventBus.emit({
      type: 'localcore.error',
      payload: {
        scope: 'acp.session',
        errorInfo,
        context: {
          threadId: session.threadId,
          workspaceId: row?.workspace_id || '',
          runtimeId,
          runId: session.currentRunId || '',
        },
      },
    });
  }

  private emitBridgeEvent(event: DesktopBridgeEvent) {
    if (event.replyCtx) {
      const threadId = this.options.runThreadMap.get(event.replyCtx);
      if (threadId) {
        const thread = this.options.store.getThreadRow(threadId);
        if (thread) {
          this.options.eventBus.emit({
            type: 'run.progress',
            payload: {
              runId: event.replyCtx,
              threadId,
              workspaceId: thread.workspace_id,
              stream: event,
            },
          });
        }
      }
    }
    this.options.emitBridge(event);
  }
}
