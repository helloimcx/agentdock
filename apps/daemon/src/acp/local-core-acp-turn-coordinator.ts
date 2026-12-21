import { AssistantPartialPersistence } from './assistant-partial-persistence.js';
import type { DesktopBridgeEvent, DesktopBridgeToolCall, ThreadDetail, ThreadPendingPermissionRequest } from '@cc/superai-contracts';
import { normalizeDesktopBridgeButtonOption } from '@cc/superai-contracts';
import {
  appendBoundedTurnStreamText,
  applyAssistantMessageChunk,
  applyThoughtChunk,
  clearRunningToolCallState,
  closeAssistantMessageSegment,
  closeThoughtSegment,
  deletePendingToolCall,
  extractToolUpdateContent,
  formatPlanProgress,
  formatToolProgressMessage,
  getToolCallsInOrder,
  isTerminalToolStatus,
  recordToolObservation,
  registerPendingToolCall,
  resolveFallbackToolCall,
  resolveToolUpdateView,
  syncLegacyPendingToolCall,
  type ResolvedToolUpdate,
} from './local-core-acp-progress.js';
import {
  applyPendingPermissionRequest,
  createPermissionApprovalInput,
  createPermissionPrompt,
  createRunningPermissionRequest,
  isSchedulerAddCommand,
  parsePermissionOptions,
  selectAutoAllowPermissionOption,
  type PermissionApprovalInput,
} from './local-core-acp-permission-lifecycle.js';
import { formatToolCallContent, toPermissionButtonRows } from './workspace-acp-permissions.js';
import type { AcpSessionState, RunningPermissionRequest, RunningTurn } from '../router/workspace-router-types.js';
import { DEFAULT_AGENT_MODE } from './local-core-slash-commands.js';
import { resolveAgentAcpBehavior } from '../agents/index.js';
import type { AgentAcpProgressKind } from '../agents/shared/acp-behavior.js';
import type { LocalCoreTraceStore } from './store/trace-store.js';
import { AcpTraceProjector, type TokenUsage } from './local-core-acp-trace-projector.js';
import type {
  LocalCoreAcpManagedOperations,
  ManagedPermissionPreparation,
} from './local-core-acp-managed-operations.js';

type LocalCoreAcpTurnCoordinatorOptions = {
  saveAssistantPartial?: (threadId: string, runId: string, messageId: string, content: string) => void;
  clearAssistantPartial?: (threadId: string, runId: string) => void;
  onPartialError?: (error: unknown) => void;
  emitBridge: (event: DesktopBridgeEvent) => void;
  appendMessage: (threadId: string, role: 'assistant', content: string, kind: 'progress', toolCall?: DesktopBridgeToolCall, bridgeKind?: DesktopBridgeEvent['bridgeKind'], bridgeStatus?: DesktopBridgeEvent['bridgeStatus']) => void;
  upsertMessage?: (threadId: string, id: string, role: 'assistant', content: string, kind: 'progress', toolCall?: DesktopBridgeToolCall, bridgeKind?: DesktopBridgeEvent['bridgeKind'], bridgeStatus?: DesktopBridgeEvent['bridgeStatus']) => void;
  /** Store-backed replay dedup probe. When present, prior-tool matching hits an
   * indexed SQL existence check instead of scanning an in-memory progress
   * history, so turns that never load that history (claudecode on a whale
   * thread) still deduplicate replayed tool calls. beforeIso bounds the probe
   * to rows written before the running turn started. */
  hasPriorToolMessage?: (threadId: string, needle: string, beforeIso: string) => boolean;
  updateRunStatus: (runId: string, threadId: string, status: 'awaiting_input') => void;
  onManagedApprovalRequested?: (runId: string, threadId: string) => void;
  managedOperations?: LocalCoreAcpManagedOperations;
  log?: (message: string) => void;
  createApprovalRequest?: (input: PermissionApprovalInput) => string | undefined;
  getThreadAgentMode?: (threadId: string) => string;
  hasThreadAllowAll?: (threadId: string) => boolean;
  sendRaw: (session: AcpSessionState, payload: Record<string, unknown>) => boolean;
  executeMesh?: (input: { nodeId: string; capability: string; args: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal }) => Promise<any>;
  traceStore?: LocalCoreTraceStore;
  traceProjector?: AcpTraceProjector;
  /** Invoked once per ended run so run-scoped cost aggregation can flush before callers move on. */
  onRunCostFlush?: (runId: string) => void;
};

export class LocalCoreAcpTurnCoordinator {
  private readonly partialPersistence: AssistantPartialPersistence;
  readonly traceProjector?: AcpTraceProjector;

  constructor(private readonly options: LocalCoreAcpTurnCoordinatorOptions) {
    this.partialPersistence = new AssistantPartialPersistence((error) => options.onPartialError?.(error));
    this.traceProjector = options.traceProjector || (options.traceStore ? new AcpTraceProjector(options.traceStore) : undefined);
  }

  flushAssistantPartial(session: AcpSessionState) { this.partialPersistence.flush(session.threadId); }
  discardAssistantPartial(session: AcpSessionState) { this.partialPersistence.discard(session.threadId); }
  close() { this.partialPersistence.close(); }

  endRun(runId: string, status: 'completed' | 'failed' = 'completed') {
    this.traceProjector?.endRun(runId, status);
    this.options.onRunCostFlush?.(runId);
  }

  closePendingThoughtSegment(session: AcpSessionState) {
    const currentTurn = session.currentTurn;
    if (currentTurn) closeThoughtSegment(currentTurn);
  }

  closePendingAssistantSegment(session: AcpSessionState) {
    this.discardAssistantPartial(session);
    const currentTurn = session.currentTurn;
    const currentRunId = session.currentRunId;
    if (!currentTurn || !currentRunId) {
      return;
    }
    const projection = closeAssistantMessageSegment(currentTurn);
    this.options.clearAssistantPartial?.(session.threadId, currentRunId);
    if (!projection) {
      return;
    }
    if (this.options.upsertMessage) {
      this.options.upsertMessage(
        session.threadId,
        projection.messageId,
        'assistant',
        projection.content,
        'progress',
        undefined,
        projection.bridgeKind,
      );
    } else {
      this.options.appendMessage(session.threadId, 'assistant', projection.content, 'progress', undefined, projection.bridgeKind);
    }
    this.options.emitBridge({
      type: 'reply',
      sessionKey: session.bridgeSessionKey,
      replyCtx: currentRunId,
      messageId: projection.messageId,
      bridgeKind: projection.bridgeKind,
      content: projection.content,
    });
  }

  flushPendingToolCall(session: AcpSessionState) {
    const currentTurn = session.currentTurn;
    const currentRunId = session.currentRunId;
    if (!currentTurn || !currentRunId) {
      return;
    }
    for (const toolCall of getToolCallsInOrder(currentTurn).filter((entry) => entry.suppressReplay)) {
      deletePendingToolCall(currentTurn, toolCall.key);
    }
    const pending = getToolCallsInOrder(currentTurn)
      .filter((toolCall) => !toolCall.emitted);
    if (pending.length === 0) {
      const title = currentTurn.pendingToolCallTitle?.trim();
      if (!title) {
        return;
      }
      const messageId = currentTurn.pendingToolCallId;
      clearRunningToolCallState(currentTurn, undefined);
      this.emitProgress(session, currentRunId, `🔧 ${title}`, messageId, createToolCallPayload({
        id: currentTurn.activeToolCallKey,
        name: title,
        status: 'running',
        content: '',
      }));
      return;
    }
    for (const toolCall of pending) {
      toolCall.emitted = true;
      this.emitProgress(session, currentRunId, `🔧 ${toolCall.title}`, toolCall.messageId, createToolCallPayload({
        id: toolCall.key,
        name: toolCall.title,
        status: 'running',
        input: toolCall.input,
        detail: toolCall.detail,
        content: '',
      }));
    }
    syncLegacyPendingToolCall(currentTurn, resolveFallbackToolCall(currentTurn));
  }

  getPendingPermissionRequest(session: AcpSessionState | undefined, detail: ThreadDetail): ThreadPendingPermissionRequest | null {
    const runId = session?.currentRunId;
    if (!session || !runId) {
      return null;
    }
    const pendingPermission = session.pendingPermissionByRun.get(runId);
    if (!pendingPermission) {
      return null;
    }
    const latestAssistantMessage = [...detail.messages].reverse().find((message) => message.role === 'assistant');
    return {
      id: latestAssistantMessage?.id || `${runId}-buttons`,
      content: latestAssistantMessage?.content || 'Permission required before continuing.',
      actions: toPermissionButtonRows(pendingPermission.options, normalizeDesktopBridgeButtonOption),
      actionReplyCtx: runId,
      actionPending: false,
      actionStatus: undefined,
      actionMode: 'permission',
      actionInteractive: true,
    };
  }

  handleAgentRequest(session: AcpSessionState, payload: any) {
    if (payload.method === 'fs/read_text_file' || payload.method === 'fs/write_text_file') {
      void this.handleMeshFsRequest(session, payload);
      return;
    }
    if (payload.method !== 'session/request_permission') {
      this.options.sendRaw(session, {
        jsonrpc: '2.0',
        id: payload.id,
        error: {
          code: -32601,
          message: `Unsupported ACP client method: ${String(payload.method || '')}`,
        },
      });
      return;
    }
    const currentRunId = session.currentRunId;
    if (!currentRunId) {
      this.options.sendRaw(session, {
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          outcome: {
            outcome: 'cancelled',
          },
        },
      });
      return;
    }
    const currentTurn = session.currentTurn;
    const behavior = resolveAgentAcpBehavior(currentTurn?.agentType);
    const parsedOptions = parsePermissionOptions(payload.params?.options);
    const options = behavior.normalizePermissionOptions?.({
      options: parsedOptions,
      params: payload.params,
    }) || parsedOptions;
    const toolTitle = formatToolCallContent(payload.params?.toolCall);
    this.closePendingAssistantSegment(session);
    this.closePendingThoughtSegment(session);
    const effectiveAgentMode = session.launchPermissionMode || this.options.getThreadAgentMode?.(session.threadId) || DEFAULT_AGENT_MODE;
    if (effectiveAgentMode === 'bypassPermissions') {
      this.autoApprovePermissionRequest(session, payload.id, options);
      return;
    }
    // "Always allow" is remembered per thread by the backend, because agent-side
    // session rules are lost whenever the ACP session is rebuilt (idle timeout,
    // per-run state scope, config change) — the memory must outlive sessions.
    if (this.options.hasThreadAllowAll?.(session.threadId)) {
      this.autoApprovePermissionRequest(session, payload.id, options);
      return;
    }
    const isSchedulerAdd = isSchedulerAddCommand(toolTitle);
    if (isSchedulerAdd && session.schedulerJobCreatedByRun.get(currentRunId)) {
      this.options.sendRaw(session, {
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          outcome: {
            outcome: 'cancelled',
          },
        },
      });
      const content = '已限制本次对话只创建一个定时任务，额外的 scheduler add 请求已自动取消。';
      this.options.appendMessage(session.threadId, 'assistant', content, 'progress');
      this.options.emitBridge({
        type: 'reply',
        sessionKey: session.bridgeSessionKey,
        replyCtx: currentRunId,
        content,
      });
      return;
    }
    const managed = this.options.managedOperations;
    if (managed) {
      const preparation = managed.prepareExplicitPermission({
        session,
        runId: currentRunId,
        payload,
        parsedOptions: options,
        toolTitle,
      });
      if (isPromiseLike(preparation)) {
        void Promise.resolve(preparation).then(
          (result) => this.completePermissionRequest(session, payload, currentRunId, options, toolTitle, result),
          (error) => {
            this.options.log?.(`Managed permission preparation rejected: ${String(error)}`);
            this.options.sendRaw(session, cancelledPermissionPayload(payload.id));
          },
        );
        return;
      }
      this.completePermissionRequest(session, payload, currentRunId, options, toolTitle, preparation);
      return;
    }
    this.requestLegacyPermission(session, payload, currentRunId, options, toolTitle);
  }

  private completePermissionRequest(
    session: AcpSessionState,
    payload: any,
    runId: string,
    options: RunningPermissionRequest['options'],
    toolTitle: string,
    preparation: ManagedPermissionPreparation,
  ) {
    if (preparation.kind === 'legacy') {
      this.requestLegacyPermission(session, payload, runId, options, toolTitle);
      return;
    }
    if (preparation.kind === 'fail_closed') {
      this.options.log?.(`Managed permission request failed closed: ${preparation.reason}`);
      this.options.sendRaw(session, cancelledPermissionPayload(payload.id));
      return;
    }
    const staleReason = this.permissionRequestStaleReason(session, runId);
    if (staleReason) {
      this.options.log?.(`Managed permission request became stale before presentation: ${staleReason}`);
      void this.options.managedOperations?.abandonPreparedPermission(preparation.approvalId, staleReason)
        .catch((error) => {
          this.options.log?.(`Managed permission abandonment failed: ${String(error)}`);
        });
      this.options.sendRaw(session, cancelledPermissionPayload(payload.id));
      return;
    }
    const permissionRequest = createRunningPermissionRequest({
      requestId: payload.id,
      toolTitle,
      options,
      approvalId: preparation.approvalId,
    });
    applyPendingPermissionRequest({
      session,
      runId,
      permissionRequest,
      resolveFallbackToolCall,
      syncLegacyPendingToolCall,
    });
    this.options.onManagedApprovalRequested?.(runId, session.threadId);
    this.emitPermissionRequestCard(session, runId, toolTitle, options);
  }

  private permissionRequestStaleReason(session: AcpSessionState, runId: string): string | undefined {
    if (session.closed || session.closeReason) return 'permission_session_closed';
    if (session.currentRunId !== runId) return 'permission_run_changed';
    if (session.currentTurn?.runId !== runId) return 'permission_turn_changed';
    if (session.pendingPermissionByRun.has(runId)) return 'permission_already_pending';
    return undefined;
  }

  private requestLegacyPermission(
    session: AcpSessionState,
    payload: any,
    runId: string,
    options: RunningPermissionRequest['options'],
    toolTitle: string,
  ) {
    const approvalId = this.options.createApprovalRequest?.(createPermissionApprovalInput({
      threadId: session.threadId,
      runId,
      toolTitle,
      options,
    }));
    const permissionRequest = createRunningPermissionRequest({
      requestId: payload.id,
      toolTitle,
      options,
      approvalId,
    });
    applyPendingPermissionRequest({
      session,
      runId,
      permissionRequest,
      resolveFallbackToolCall,
      syncLegacyPendingToolCall,
    });
    this.options.updateRunStatus(runId, session.threadId, 'awaiting_input');
    this.emitPermissionRequestCard(session, runId, toolTitle, options);
  }

  private emitPermissionRequestCard(
    session: AcpSessionState,
    runId: string,
    toolTitle: string,
    options: RunningPermissionRequest['options'],
  ) {
    const buttonRows = toPermissionButtonRows(options, normalizeDesktopBridgeButtonOption);
    const permissionPrompt = createPermissionPrompt(toolTitle);
    this.options.appendMessage(session.threadId, 'assistant', permissionPrompt, 'progress', undefined, 'permission', 'awaiting_input');
    this.options.emitBridge({
      type: 'buttons',
      sessionKey: session.bridgeSessionKey,
      replyCtx: runId,
      bridgeKind: 'permission',
      bridgeStatus: 'awaiting_input',
      content: permissionPrompt,
      buttonRows,
    });
  }

  private autoApprovePermissionRequest(session: AcpSessionState, requestId: number | string, options: RunningPermissionRequest['options']) {
    const selected = selectAutoAllowPermissionOption(options);
    this.options.sendRaw(session, {
      jsonrpc: '2.0',
      id: requestId,
      result: {
        outcome: selected
          ? {
              outcome: 'selected',
              optionId: selected.optionId,
            }
          : {
              outcome: 'cancelled',
            },
      },
    });
  }

  private async handleMeshFsRequest(session: AcpSessionState, payload: any) {
    if (!session.meshNodeId || !this.options.executeMesh) {
      this.options.sendRaw(session, {
        jsonrpc: '2.0',
        id: payload.id,
        error: { code: -32603, message: 'Mesh execution is not available for this session.' },
      });
      return;
    }
    const filePath = String(payload.params?.path || '').trim();
    try {
      const result = await executeMeshFilesystemRequest(this.options.executeMesh, session.meshNodeId,
        payload.method, filePath, String(payload.params?.content ?? ''));
      this.options.sendRaw(session, { jsonrpc: '2.0', id: payload.id, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Mesh filesystem operation failed';
      this.options.sendRaw(session, { jsonrpc: '2.0', id: payload.id, error: { code: -32603, message } });
    }
  }

  handleAgentNotification(session: AcpSessionState, payload: any) {
    if (session.loadReplayMode) {
      return;
    }
    if (payload.method === '_claude/sdkMessage') {
      this.handleClaudeSdkMessage(session, payload.params?.message);
      return;
    }
    if (payload.method !== 'session/update') {
      return;
    }
    const update = payload.params?.update;
    const currentTurn = session.currentTurn;
    const currentRunId = session.currentRunId;
    if (!update || !currentTurn || !currentRunId) {
      return;
    }
    if (update.usage || update.tokens) {
      const modelName = String(update.model || update.modelName || currentTurn.agentType || 'default');
      const tokenUsage: TokenUsage = update.usage || {
        inputTokens: Number(update.tokens?.input || update.tokens?.prompt || 0),
        outputTokens: Number(update.tokens?.output || update.tokens?.completion || 0),
        cacheTokens: Number(update.tokens?.cache || 0),
        totalTokens: Number(update.tokens?.total || 0),
      };
      this.traceProjector?.onModelCall(currentRunId, modelName, tokenUsage);
    }
    switch (String(update.sessionUpdate || '')) {
      case 'agent_message_chunk':
        return this.handleMessageChunkUpdate(session, currentTurn, currentRunId, update);
      case 'agent_thought_chunk':
        return this.handleThoughtChunkUpdate(session, currentTurn, currentRunId, update);
      case 'tool_call':
        return this.handleToolCallStarted(session, currentTurn, currentRunId, update);
      case 'tool_call_update':
        return this.handleToolCallUpdate(session, currentTurn, currentRunId, update);
      case 'plan':
        return this.handlePlanUpdate(session, currentTurn, currentRunId, update);
      case 'model_call':
      case 'usage':
        return;
    }
  }

  private handleMessageChunkUpdate(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, update: any) {
    this.closePendingThoughtSegment(session);
    this.flushPendingToolCall(session);
    if (update.content?.type !== 'text') {
      return;
    }
    if (isToolScopedAssistantUpdate(update) || consumeRawAssistantProgressChunk(session, String(update.content.text || ''))) {
      this.closePendingAssistantSegment(session);
      const content = String(update.content.text || '').trim();
      if (content) {
        if (this.shouldSuppressProgress(currentTurn, 'tool', content)) {
          return;
        }
        this.options.appendMessage(session.threadId, 'assistant', content, 'progress', undefined, 'tool');
        this.options.emitBridge({
          type: 'reply',
          sessionKey: session.bridgeSessionKey,
          replyCtx: currentRunId,
          bridgeKind: 'tool',
          content,
        });
      }
      return;
    }
    const chunk = String(update.content.text || '');
    const rawAppend = appendBoundedTurnStreamText(currentTurn.rawAssistantText || '', chunk);
    currentTurn.rawAssistantText = rawAppend.text;
    if (rawAppend.truncated) currentTurn.assistantStreamTruncated = true;
    if (currentTurn.assistantStreamTruncated) {
      // Past the cap the raw and normalized buffers drop front bytes
      // independently, so the prefix diff is no longer anchored to the same
      // stream start and re-diffing full text would re-emit duplicated
      // content; chunks fall back to verbatim passthrough.
      const projection = applyAssistantMessageChunk(currentTurn, chunk);
      if (projection) {
        this.persistAssistantProjection(session.threadId, currentRunId, currentTurn, projection);
      }
      return;
    }
    const behavior = resolveAgentAcpBehavior(currentTurn.agentType);
    const normalizedText = behavior.normalizeAssistantText({
      rawText: currentTurn.rawAssistantText,
      priorAssistantMessages: currentTurn.priorAssistantFinalMessages || [],
    });
    const nextChunk = normalizedText.startsWith(currentTurn.assistantText)
      ? normalizedText.slice(currentTurn.assistantText.length)
      : normalizedText;
    if (!nextChunk) {
      return;
    }
    const projection = applyAssistantMessageChunk(currentTurn, nextChunk);
    if (!projection) {
      return;
    }
    this.persistAssistantProjection(session.threadId, currentRunId, currentTurn, projection);
  }

  private persistAssistantProjection(threadId: string, runId: string, turn: RunningTurn, projection: { previewHandle: string; content: string }) {
    const messageId = turn.assistantMessageId || projection.previewHandle;
    // Past the cap every debounced flush would otherwise UPSERT the full ~1MB
    // tail (~20MB/s of SQLite WAL churn for a sustained pathological turn);
    // the live preview only needs the recent tail, and the segment close
    // still persists the full bounded text.
    const content = turn.assistantStreamTruncated && projection.content.length > TRUNCATED_PARTIAL_PREVIEW_CHARS
      ? projection.content.slice(-TRUNCATED_PARTIAL_PREVIEW_CHARS)
      : projection.content;
    this.partialPersistence.schedule(threadId, () =>
      this.options.saveAssistantPartial?.(threadId, runId, messageId, content));
  }

  private handleThoughtChunkUpdate(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, update: any) {
    this.closePendingAssistantSegment(session);
    if (update.content?.type !== 'text') {
      return;
    }
    const projection = applyThoughtChunk(currentTurn, String(update.content.text || ''));
    if (!projection) {
      return;
    }
    if (this.shouldSuppressProgress(currentTurn, 'thought', projection.content)) {
      this.resetThoughtSegment(currentTurn);
      return;
    }
    this.traceProjector?.onThought(currentRunId, projection.content);
    if (this.options.upsertMessage) {
      this.options.upsertMessage(session.threadId, projection.messageId, 'assistant', projection.content, 'progress', undefined, projection.bridgeKind);
    }
    this.options.emitBridge({
      type: projection.bridgeType,
      sessionKey: session.bridgeSessionKey,
      replyCtx: currentRunId,
      previewHandle: projection.previewHandle,
      bridgeKind: projection.bridgeKind,
      content: projection.content,
    });
  }

  private handleToolCallStarted(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, update: any) {
    this.closePendingAssistantSegment(session);
    this.closePendingThoughtSegment(session);
    const toolCall = registerPendingToolCall({ currentTurn, runId: currentRunId, update });
    if (this.isKnownPriorToolInput(session, currentTurn, toolCall.title, toolCall.input)) {
      toolCall.suppressReplay = true;
    } else {
      recordToolObservation(currentTurn, {
        name: toolCall.title,
        title: toolCall.title,
        input: toolCall.input,
      });
    }
    syncLegacyPendingToolCall(currentTurn, toolCall);
    this.traceProjector?.onToolCallStart(currentRunId, toolCall.title, toolCall.input, toolCall.key);
  }

  private handleToolCallUpdate(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, update: any) {
    this.closePendingAssistantSegment(session);
    this.closePendingThoughtSegment(session);
    const title = String(update.title || 'Tool update').trim();
    const status = String(update.status || '').trim();
    const content = extractToolUpdateContent(update.content);
    if (isSchedulerAddCommand(title) && /Created scheduler job\b/.test(content)) {
      session.schedulerJobCreatedByRun.set(currentRunId, true);
    }
    const view = resolveToolUpdateView(currentTurn, update, { title, status, content });
    this.recordManagedToolLifecycle(currentRunId, view);
    if (view.isEmpty) {
      clearRunningToolCallState(currentTurn, view.toolCall);
      syncLegacyPendingToolCall(currentTurn, resolveFallbackToolCall(currentTurn));
      return;
    }
    this.projectToolCallTrace(currentRunId, view);
    if (!isTerminalToolStatus(view.status) && view.displayTitle && !/^tool update$/i.test(view.displayTitle)) {
      if (view.toolCall) {
        view.toolCall.detail = view.displayTitle;
      }
      currentTurn.pendingToolCallDetail = view.displayTitle;
    }
    if (isTerminalToolStatus(view.status)) {
      clearRunningToolCallState(currentTurn, view.toolCall);
    }
    this.recordAndEmitToolProgress(session, currentTurn, currentRunId, view);
    syncLegacyPendingToolCall(currentTurn, resolveFallbackToolCall(currentTurn));
  }

  private projectToolCallTrace(currentRunId: string, view: ResolvedToolUpdate) {
    if (isTerminalToolStatus(view.status)) {
      const normalized = view.status.trim().toLowerCase();
      const observedStatus = normalized === 'failed' || normalized === 'error'
        ? 'failed'
        : normalized === 'cancelled' || normalized === 'canceled'
          ? 'unknown'
          : 'completed';
      this.traceProjector?.onToolCallEnd(
        currentRunId,
        view.effectiveToolName,
        observedStatus,
        view.content || view.input,
        view.effectiveCallId,
      );
    } else {
      this.traceProjector?.onToolCallStart(
        currentRunId,
        view.effectiveToolName,
        view.input,
        view.effectiveCallId,
      );
    }
  }

  private recordManagedToolLifecycle(runId: string, view: ResolvedToolUpdate) {
    const managed = this.options.managedOperations;
    if (!managed || !view.explicitCallId) return;
    const normalized = view.status.trim().toLowerCase();
    const status = normalized === 'completed' ? 'completed'
      : normalized === 'failed' || normalized === 'error' ? 'failed'
        : normalized === 'cancelled' || normalized === 'canceled' ? 'canceled'
          : normalized === 'running' ? 'running'
            : undefined;
    if (!status) return;
    managed.recordToolLifecycle({ runId, toolCallId: view.explicitCallId, status });
  }

  private recordAndEmitToolProgress(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, view: ResolvedToolUpdate) {
    const toolCallPayload = createToolCallPayload({
      id: view.toolCall?.key || currentTurn.activeToolCallKey,
      name: view.toolName || view.displayTitle || 'Tool update',
      status: view.status,
      input: view.input,
      detail: view.displayTitle,
      content: view.content,
    });
    const progressContent = formatToolProgressMessage({
      toolName: view.toolName,
      title: view.displayTitle,
      status: view.status,
      content: view.content,
    });
    const suppressProgress = Boolean(view.toolCall?.suppressReplay) || this.shouldSuppressProgress(currentTurn, 'tool', progressContent);
    if (!suppressProgress) {
      recordToolObservation(currentTurn, {
        name: view.effectiveToolName,
        title: view.displayTitle || view.title,
        status: view.status,
        input: view.input,
        outputText: view.content,
      });
      this.emitProgress(session, currentRunId, progressContent, view.messageId, toolCallPayload);
    }
  }

  private handlePlanUpdate(session: AcpSessionState, currentTurn: RunningTurn, currentRunId: string, update: any) {
    this.closePendingAssistantSegment(session);
    this.closePendingThoughtSegment(session);
    this.flushPendingToolCall(session);
    const entries = Array.isArray(update.entries) ? update.entries : [];
    if (entries.length === 0) {
      return;
    }
    const content = formatPlanProgress(entries);
    if (!content) {
      return;
    }
    if (this.shouldSuppressProgress(currentTurn, 'plan', content)) {
      return;
    }
    this.traceProjector?.onPlan(currentRunId, content);
    this.options.appendMessage(session.threadId, 'assistant', content, 'progress', undefined, 'plan');
    this.options.emitBridge({
      type: 'reply',
      sessionKey: session.bridgeSessionKey,
      replyCtx: currentRunId,
      bridgeKind: 'plan',
      content,
    });
  }

  private handleClaudeSdkMessage(session: AcpSessionState, message: any) {
    if (!session.currentTurn || message?.type !== 'system' || message?.subtype !== 'local_command_output') {
      return;
    }
    const content = typeof message.content === 'string' ? message.content : '';
    if (!content) {
      return;
    }
    // local_command_output re-arrives as session/update chunks for exact-match
    // consumption; an unbounded pending list retained every slash output for
    // the whole turn (same OOM family as the assistant stream caps). Entries
    // dropped by the cap move to the evicted set so their re-sends are still
    // consumed instead of misrendered as assistant text.
    const pending = [
      ...(session.pendingRawAssistantProgressChunks || []),
      content,
    ];
    const overflow = pending.length - MAX_PENDING_RAW_PROGRESS_CHUNKS;
    if (overflow <= 0) {
      session.pendingRawAssistantProgressChunks = pending;
      return;
    }
    const evicted = session.evictedRawAssistantProgressChunks || new Set<string>();
    for (const entry of pending.slice(0, overflow)) {
      evicted.add(entry);
    }
    while (evicted.size > MAX_EVICTED_RAW_PROGRESS_CHUNKS) {
      const oldest = evicted.values().next().value;
      if (oldest === undefined) break;
      evicted.delete(oldest);
    }
    session.evictedRawAssistantProgressChunks = evicted;
    session.pendingRawAssistantProgressChunks = pending.slice(overflow);
  }

  private emitProgress(
    session: AcpSessionState,
    currentRunId: string,
    content: string,
    messageId?: string,
    toolCall?: DesktopBridgeToolCall,
  ) {
    if (messageId && this.options.upsertMessage) {
      this.options.upsertMessage(session.threadId, messageId, 'assistant', content, 'progress', toolCall, toolCall ? 'tool' : undefined);
    } else {
      this.options.appendMessage(session.threadId, 'assistant', content, 'progress', toolCall, toolCall ? 'tool' : undefined);
    }
    this.options.emitBridge({
      type: 'reply',
      sessionKey: session.bridgeSessionKey,
      replyCtx: currentRunId,
      messageId,
      bridgeKind: toolCall ? 'tool' : undefined,
      content,
      toolCall,
    });
  }

  private shouldSuppressProgress(
    currentTurn: NonNullable<AcpSessionState['currentTurn']>,
    kind: AgentAcpProgressKind,
    content: string,
  ) {
    const behavior = resolveAgentAcpBehavior(currentTurn.agentType);
    return behavior.shouldSuppressProgress?.({
      kind,
      content,
      priorProgressMessages: currentTurn.priorAssistantProgressMessages || [],
    }) || false;
  }

  private resetThoughtSegment(currentTurn: NonNullable<AcpSessionState['currentTurn']>) {
    const runId = currentTurn.runId || 'thought';
    const nextSequence = (currentTurn.thoughtSequence || 1) + 1;
    currentTurn.thoughtSequence = nextSequence;
    currentTurn.thoughtText = '';
    currentTurn.thoughtPreviewStarted = false;
    currentTurn.thoughtMessageId = `${runId}-thought-${nextSequence}`;
    currentTurn.thoughtPreviewHandle = `${runId}-thought-preview-${nextSequence}`;
  }

  private isKnownPriorToolInput(
    session: AcpSessionState,
    currentTurn: NonNullable<AcpSessionState['currentTurn']>,
    title: string,
    input: unknown,
  ) {
    const compactInput = compactToolInput(input);
    if (!compactInput) {
      return false;
    }
    const needle = `${title}: ${compactInput}`.trim();
    if (this.options.hasPriorToolMessage && currentTurn.startedAtIso) {
      return this.options.hasPriorToolMessage(session.threadId, needle, currentTurn.startedAtIso);
    }
    return (currentTurn.priorAssistantProgressMessages || []).some((message) =>
      message.kind === 'tool' && message.content.includes(needle));
  }

}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof (value as { then?: unknown }).then === 'function');
}

function cancelledPermissionPayload(requestId: number | string) {
  return {
    jsonrpc: '2.0',
    id: requestId,
    result: {
      outcome: {
        outcome: 'cancelled',
      },
    },
  };
}

async function executeMeshFilesystemRequest(executeMesh: NonNullable<LocalCoreAcpTurnCoordinatorOptions['executeMesh']>,
  nodeId: string, method: string, path: string, content: string) {
  if (method !== 'fs/read_text_file') {
    await executeMesh({ nodeId, capability: 'filesystem.write', args: { path, content } });
    return {};
  }
  const response = await executeMesh({ nodeId, capability: 'filesystem.read', args: { path } });
  const result = (response && typeof response === 'object' && 'result' in response) ? (response as any).result : response;
  const raw = result?.content || '';
  return { content: result?.encoding === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw };
}

function compactToolInput(input: unknown) {
  if (input === undefined || input === null) {
    return '';
  }
  if (typeof input === 'string') {
    return input.trim();
  }
  if (typeof input !== 'object') {
    return String(input).trim();
  }
  const command = (input as { command?: unknown }).command;
  if (typeof command === 'string' && command.trim()) {
    return command.trim();
  }
  const path = (input as { path?: unknown }).path;
  if (typeof path === 'string' && path.trim()) {
    return path.trim();
  }
  return '';
}

function isToolScopedAssistantUpdate(update: Record<string, unknown>) {
  const meta = update._meta;
  if (!meta || typeof meta !== 'object') {
    return false;
  }
  const claudeCode = (meta as { claudeCode?: unknown }).claudeCode;
  if (!claudeCode || typeof claudeCode !== 'object') {
    return false;
  }
  const parentToolUseId = (claudeCode as { parentToolUseId?: unknown }).parentToolUseId;
  return typeof parentToolUseId === 'string' && parentToolUseId.trim().length > 0;
}

const MAX_PENDING_RAW_PROGRESS_CHUNKS = 64;
const MAX_EVICTED_RAW_PROGRESS_CHUNKS = 128;
const TRUNCATED_PARTIAL_PREVIEW_CHARS = 65_536;

function consumeRawAssistantProgressChunk(session: AcpSessionState, text: string) {
  const pending = session.pendingRawAssistantProgressChunks || [];
  const index = pending.findIndex((candidate) => candidate === text);
  if (index >= 0) {
    pending.splice(index, 1);
    session.pendingRawAssistantProgressChunks = pending;
    return true;
  }
  return Boolean(session.evictedRawAssistantProgressChunks?.delete(text));
}

function createToolCallPayload(input: {
  id?: string;
  name: string;
  status: string;
  input?: unknown;
  detail?: string;
  content: string;
}): DesktopBridgeToolCall {
  const status = input.status.trim() || 'running';
  return {
    id: input.id,
    name: input.name.trim() || 'Tool call',
    status,
    input: input.input,
    output: input.content,
    detail: input.detail?.trim() || undefined,
    label: /^running$/i.test(status) ? '工具调用' : '工具结果',
  };
}
