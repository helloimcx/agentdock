import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { SubmissionConflictError } from '../acp/store/submission-store.js';
import { EventEmitter } from 'node:events';
import { parseLocalAiCoreRoute, type LocalAiCoreRoute } from './server-routes.js';
import { setCorsHeaders, jsonError, json, openAiJsonError, createSseEvent, type RouteHandler } from './server-helpers.js';
import { capBridgeEventForBroadcast } from './bridge-broadcast-cap.js';
import { LocalCoreAuthService, type AuthDecision } from './auth/auth-service.js';
import { assertAuthConfigForHost, resolveAuthConfig, type LocalCoreAuthConfigInput } from './auth/auth-config.js';
import { registerAuthHandlers } from './handlers/auth-handler.js';
import type {
  DesktopBridgeEvent,
  DesktopConnectConfig,
  DesktopRuntimeStatus,
  DesktopSettings,
  DesktopSettingsInput,
  DesktopServiceState,
  LocalCoreCapabilities,
  LocalCorePluginDiagnostics,
  LocalCoreDoctorResult,
  LocalCoreErrorSummary,
  LocalCoreEvent,
  AutomationMonitor,
  AutomationMonitorRun,
  AutomationDefinition,
  AutomationEvaluation,
  AutomationRun,
  AutomationScriptVersion,
  ScheduledJob,
  ScheduledJobRun,
  RuntimeConfigState,
} from '@cc/superai-contracts';
import type { AgentDockLogEntry } from '../kernel/rotating-logger.js';
import type { KnowledgeRuntime } from '@cc/plugin-sdk';
import type { LocalCoreKernel } from '../kernel/bootstrap.js';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { WorkspaceRouter } from '../router/workspace-router.js';
import type { ScheduledJobApplicationService } from '../scheduler/scheduled-job-application-service.js';
import type { AutomationMonitorService } from '../automation/automation-monitor-service.js';
import type { AutomationService } from '../automation/automation-service.js';
import type { DecisionLogService } from '../automation/decision-log-service.js';
import type { RuntimeDetectionService } from './runtime-detection-service.js';
import type { LocalCoreErrorReporter } from '../kernel/local-core-errors.js';
import type { ChannelService } from './channel-service.js';
import {
  ExternalExecutionModeError,
  ExternalPrincipalError,
  replayFeedFromSnapshot,
  type ExternalRequestContext,
  type ExternalRunReplayFeed,
  type ExternalService,
} from './external-service.js';
import { ExecutionAuthorityError } from '../execution/run-contracts.js';
import { registerRuntimeHandlers } from './handlers/runtime-handler.js';
import { registerRuntimesHandlers } from './handlers/runtimes-handler.js';
import { registerThreadRuntimeHandlers } from './handlers/thread-runtime-handler.js';
import { registerThreadHandlers } from './handlers/thread-handler.js';
import { registerWorkspaceHandlers } from './handlers/workspace-handler.js';
import { registerSecurityHandlers } from './handlers/security-handler.js';
import { registerEvidenceHandlers } from './handlers/evidence-handler.js';
import { registerSandboxOperatorHandlers } from './handlers/sandbox-operator-handler.js';
import { registerRuntimeMetricsHandlers } from './handlers/runtime-metrics-handler.js';
import { registerTaskHandlers } from './handlers/task-handler.js';
import { registerSchedulerHandlers } from './handlers/scheduler-handler.js';
import { registerAutomationHandlers } from './handlers/automation-handler.js';
import { registerUnifiedAutomationHandlers } from './handlers/automations-handler.js';
import { registerKnowledgeHandlers } from './handlers/knowledge-handler.js';
import { registerSkillsHandlers } from './handlers/skills-handler.js';
import { registerTraceHandlers } from './handlers/trace-handler.js';
import { registerCostHandlers } from './handlers/cost-handler.js';
import { ManagedSkillCatalog } from './managed-skill-catalog.js';
import { registerCapabilitiesHandlers } from './handlers/capabilities-handler.js';
import { registerProviderHandlers } from './handlers/provider-handler.js';
import { registerChannelHandlers } from './handlers/channel-handler.js';
import { registerExternalHandlers } from './handlers/external-handler.js';
import { CostService } from '../cost/cost-service.js';
import { StandardsService } from '../standards/standards-service.js';
import { registerStandardsHandlers } from './handlers/standards-handler.js';
import { WorkspaceMemoryService } from '../memory/workspace-memory-service.js';
import { registerMemoryHandlers } from './handlers/memory-handler.js';
import { registerFilesystemHandlers } from './handlers/fs-handler.js';
import { registerButlerHandlers } from './handlers/butler-handler.js';
import { ButlerError, type ButlerService } from '../butler/butler-service.js';

import {
  registerOpenAiHandler,
  OpenAiChatCompletionStreamAdapter,
  type OpenAiStreamRegistration,
} from './handlers/openai-handler.js';
import { RequestValidationError } from './request-validation.js';
import { MeshGateway } from '../mesh/mesh-gateway.js';
import { ExternalPermissionPolicyError } from './external-permission-policy.js';
import { DEFAULT_SANDBOX_PROVIDER_ID } from '@cc/superai-contracts';
import { defaultOpenSandboxServerUrl } from '../sandbox/sandbox-config.js';
import { OpenSandboxProvider, resolveOpenSandboxInstanceIdentity } from '../sandbox/opensandbox-provider.js';
import { SandboxResourceController } from '../sandbox/sandbox-resource-controller.js';
import { SandboxResourceOperator } from '../sandbox/sandbox-resource-operator.js';
import {
  ManagedExternalRunSseSession,
  type ManagedSseBackpressureOptions,
} from './managed-external-sse-stream.js';

export interface LocalAiCoreServerBindings {
  readonly controller: EventEmitter & {
    getRuntimeStatus(): Promise<DesktopRuntimeStatus>;
    startService(): Promise<DesktopServiceState>;
    stopService(): Promise<DesktopServiceState>;
    restartService(): Promise<DesktopServiceState>;
    getLogs(limit?: number): string[];
    getLogEntries(level?: string, limit?: number): AgentDockLogEntry[];
    readRuntimeConfig(): Promise<RuntimeConfigState>;
    readRuntimeConfigPublic(): Promise<RuntimeConfigState>;
    saveRuntimeConfig(config: DesktopConnectConfig): Promise<RuntimeConfigState>;
    saveSettings(input: DesktopSettingsInput): Promise<DesktopSettings>;
    getPluginDiagnostics(): Promise<LocalCorePluginDiagnostics>;
    runDiagnosticsDoctor(): Promise<LocalCoreDoctorResult>;
    runDeploymentDiagnostics(): Promise<LocalCoreDoctorResult>;
    emitBridge(event: DesktopBridgeEvent): void;
  };
  readonly channelService: ChannelService;
  readonly externalService: ExternalService;
  readonly butler?: ButlerService;
  readonly workspaceRouter: WorkspaceRouter;
  readonly knowledgeProvider: KnowledgeRuntime;
  readonly scheduledJobs: ScheduledJobApplicationService;
  readonly automationMonitors: AutomationMonitorService;
  readonly automations?: AutomationService;
  readonly decisionLogService?: DecisionLogService;
  readonly costService?: CostService;
  readonly store: LocalCoreAcpStore;
  readonly runtimeDetection: RuntimeDetectionService;
  readonly kernel: LocalCoreKernel;
  readonly errorReporter: LocalCoreErrorReporter;
  readonly skillCatalog?: ManagedSkillCatalog;
  readonly standardsService?: StandardsService;
  readonly memoryService?: WorkspaceMemoryService;
}

export interface LocalAiCoreServerOptions {
  host?: string;
  port?: number;
  auth?: LocalCoreAuthConfigInput;
  managedSseBackpressure?: ManagedSseBackpressureOptions;
}

const emittedAuthWarnings = new Set<string>();

export class LocalAiCoreServer {
  private readonly host: string;
  private readonly port: number;
  private readonly managedSseBackpressure?: ManagedSseBackpressureOptions;
  private readonly authService: LocalCoreAuthService;
  private readonly observedAuthFailures = new Set<string>();
  private readonly threadWatches = new Set<() => void>();
  private readonly sseClients = new Set<ServerResponse>();
  private readonly heartbeatTimers = new Map<ServerResponse, NodeJS.Timeout>();
  private readonly externalReplayTimers = new Map<ServerResponse, NodeJS.Timeout>();
  private readonly externalRunSseClients = new Map<string, Set<ServerResponse>>();
  private readonly compatibilityExternalRunSseClients = new Map<string, Set<ServerResponse>>();
  private readonly openAiRunStreams = new Map<string, Set<OpenAiChatCompletionStreamAdapter>>();
  private readonly handlers = new Map<string, RouteHandler>();
  private readonly mesh?: MeshGateway;
  private server = createServer((req, res) => {
    void this.handleRequest(req, res);
  });

  constructor(private readonly bindings: LocalAiCoreServerBindings, options: LocalAiCoreServerOptions = {}) {
    this.host = options.host || '127.0.0.1';
    this.port = options.port ?? 9831;
    this.managedSseBackpressure = options.managedSseBackpressure;
    const resolvedAuth = resolveAuthConfig(options.auth);
    this.authService = new LocalCoreAuthService(resolvedAuth);
    for (const warning of resolvedAuth.warnings) {
      if (!emittedAuthWarnings.has(warning)) {
        emittedAuthWarnings.add(warning);
        process.stderr.write(`[local-ai-core] ${warning}\n`);
      }
    }
    if (bindings.store?.mesh) {
      this.mesh = new MeshGateway(bindings.store.mesh, this.server, process.env.AGENTDOCK_MESH_ADMIN_TOKEN);
      bindings.workspaceRouter?.setMeshGateway?.(this.mesh);
    }
    this.registerHandlers();
    this.wireEvents();
  }

  async start() {
    assertAuthConfigForHost(this.host, this.authService.settings);
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
  }

  async stop() {
    this.mesh?.close();
    for (const close of this.threadWatches) close();
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    for (const timer of this.heartbeatTimers.values()) {
      clearInterval(timer);
    }
    this.heartbeatTimers.clear();
    for (const timer of this.externalReplayTimers.values()) {
      clearInterval(timer);
    }
    this.externalReplayTimers.clear();
    for (const clients of this.externalRunSseClients.values()) {
      for (const client of clients) {
        client.end();
      }
    }
    this.externalRunSseClients.clear();
    this.compatibilityExternalRunSseClients.clear();
    for (const adapters of this.openAiRunStreams.values()) {
      for (const adapter of adapters) {
        adapter.finish('stop', { event: 'server_stopped', kind: 'status' });
      }
    }
    this.openAiRunStreams.clear();
    await new Promise<void>((resolve) => {
      // A stopping server must not wait on in-flight requests (mesh tunnels,
      // unterminated clients) — sever them after a short grace so shutdown
      // stays bounded. Errors (e.g. double stop) resolve instead of rejecting:
      // a rejection here would skip process.exit in the signal handlers.
      const grace = setTimeout(() => this.server.closeAllConnections(), 2000);
      this.server.close(() => {
        clearTimeout(grace);
        resolve();
      });
    });
  }

  private registerHandlers() {
    const b = this.bindings;

    registerAuthHandlers(this.handlers, this.authService);
    registerRuntimeHandlers(this.handlers, b.controller, b.errorReporter, (res) => this.attachSseClient(res));
    registerRuntimesHandlers(this.handlers, b.runtimeDetection);
    registerThreadHandlers(this.handlers, b.workspaceRouter);
    if (b.store?.threadRuntime) registerThreadRuntimeHandlers(this.handlers, b.store, b.workspaceRouter, b.controller, this.threadWatches);
    registerWorkspaceHandlers(this.handlers, b.workspaceRouter);
    registerSecurityHandlers(this.handlers, b.workspaceRouter);
    this.registerEvidenceSupportHandlers();
    registerTaskHandlers(this.handlers, b.workspaceRouter);
    registerOptionalButlerHandlers(this.handlers, b.butler);
    registerSchedulerHandlers(this.handlers, b.scheduledJobs);
    registerAutomationHandlers(this.handlers, b.automationMonitors, b.decisionLogService);
    if (b.automations) {
      registerUnifiedAutomationHandlers(this.handlers, {
        automations: b.automations,
        store: b.store,
        executeScriptTest: (versionId) => b.automations!.executeAuthorizedScriptTest(versionId),
        emitScriptVersion: (version) => b.controller.emit('automation-script-version', version),
      });
    }
    registerSkillsHandlers(this.handlers, b.skillCatalog || new ManagedSkillCatalog({ store: b.store }), {
      workspaceRouter: b.workspaceRouter,
      store: b.store,
    });
    registerTraceHandlers(this.handlers, b.store);
    const costEventBus = b.kernel?.context?.bus || { emit: () => {}, on: () => () => {} };
    const costService = b.costService || new CostService({ store: b.store, eventBus: costEventBus as any });
    registerCostHandlers(this.handlers, costService);
    registerCapabilitiesHandlers(this.handlers, b.kernel);
    registerRuntimeMetricsHandlers(this.handlers, {
      getReport: () => b.store.getRuntimeMetricsReport(),
    });
    registerProviderHandlers(this.handlers, b.store);
    registerChannelHandlers(this.handlers, b.channelService);
    registerExternalHandlers(this.handlers, b.externalService, (runId, res, context, lastEventId) =>
      this.attachExternalRunSseClient(runId, res, context, lastEventId));
    registerStandardsHandlers(this.handlers, b.standardsService || new StandardsService(), b.workspaceRouter);
    this.registerOptionalMemoryHandlers();
    registerFilesystemHandlers(this.handlers);


    const openAiReg: OpenAiStreamRegistration = {
      addAdapter: (runId, adapter) => {
        const adapters = this.openAiRunStreams.get(runId) || new Set<OpenAiChatCompletionStreamAdapter>();
        adapters.add(adapter);
        this.openAiRunStreams.set(runId, adapters);
      },
      removeAdapter: (runId, adapter) => {
        const adapters = this.openAiRunStreams.get(runId);
        if (adapters) {
          adapters.delete(adapter);
          if (adapters.size === 0) {
            this.openAiRunStreams.delete(runId);
          }
        }
      },
    };
    registerOpenAiHandler(this.handlers, b.externalService, openAiReg);
  }

  private registerEvidenceSupportHandlers() {
    const store = this.bindings.store;
    if (!store) return;
    if (store.evidence) {
      registerEvidenceHandlers(this.handlers, {
        evidence: store.evidence,
        getWorkspaceRoot: (workspaceId) =>
          store.getWorkspaceRegistryEntry(workspaceId)?.path,
        assertRunBinding: ({ runId, workspaceId, threadId }) => {
          const run = store.getRun(runId);
          if (!run) throw new RequestValidationError('Run does not exist.');
          const thread = store.getThreadRow(run.thread_id);
          if (!thread || thread.workspace_id !== workspaceId) {
            throw new RequestValidationError('Run does not belong to the requested workspace.');
          }
          if (threadId && run.thread_id !== threadId) {
            throw new RequestValidationError('Run does not belong to the requested thread.');
          }
        },
      });
    }
    if (store.sandboxResources) {
      registerSandboxOperatorHandlers(this.handlers, {
        getOperator: () => createSandboxResourceOperator(store),
      });
    }
  }

  private registerOptionalMemoryHandlers() {
    const b = this.bindings;
    const memoryStore = b.store?.workspaceMemory;
    const memoryService = b.memoryService || (memoryStore && b.workspaceRouter
      ? new WorkspaceMemoryService({
          store: memoryStore,
          getWorkspacePath: async (workspaceId: string) => {
            return b.workspaceRouter.resolveWorkspacePath(workspaceId);
          },
        })
      : undefined);
    if (memoryService) {
      registerMemoryHandlers(this.handlers, memoryService);
    }
  }

  private wireEvents() {
    const b = this.bindings;

    b.controller.on('runtime', (runtime: DesktopRuntimeStatus) => {
      this.broadcast({ type: 'runtime.updated', runtime });
    });
    b.controller.on('bridge', (bridge: DesktopBridgeEvent) => {
      const broadcastBridge = capBridgeEventForBroadcast(bridge);
      this.broadcast({ type: 'stream.updated', stream: broadcastBridge });
      if (bridge.replyCtx) {
        const runId = String(bridge.replyCtx);
        this.broadcastExternalRunStream(runId, bridge);
        this.broadcastOpenAiRunStream(runId, bridge);
      }
      if (bridge.sessionKey) {
        const threadId = this.findThreadIdFromSessionKey(bridge.sessionKey);
        this.broadcast({
          type: 'presence.updated',
          threadId,
          live: bridge.type !== 'typing_stop',
          stream: broadcastBridge,
        });
      }
    });
    b.controller.on('agent-run', (event: LocalCoreEvent) => {
      this.broadcast(event);
    });
    b.controller.on('thread-session-activated', (event: Omit<Extract<LocalCoreEvent, { type: 'thread.session.activated' }>, 'type'>) => {
      this.broadcast({ type: 'thread.session.activated', ...event });
    });
    b.controller.on('scheduler-job', (job: ScheduledJob) => {
      this.broadcast({ type: 'scheduler.job.updated', job });
    });
    b.controller.on('scheduler-run', (run: ScheduledJobRun) => {
      this.broadcast({ type: 'scheduler.run.updated', run });
    });
    b.controller.on('automation-monitor', (monitor: AutomationMonitor) => {
      this.broadcast({ type: 'automation.monitor.updated', monitor });
    });
    b.controller.on('automation-monitor-run', (run: AutomationMonitorRun) => {
      this.broadcast({ type: 'automation.monitor.run.updated', run });
    });
    b.controller.on('automation-definition', (automation: AutomationDefinition) => {
      this.broadcast({ type: 'automation.definition.updated', automation });
    });
    b.controller.on('automation-evaluation', (evaluation: AutomationEvaluation) => {
      this.broadcast({ type: 'automation.evaluation.updated', evaluation });
    });
    b.controller.on('automation-run', (run: AutomationRun) => {
      this.broadcast({ type: 'automation.run.updated', run });
    });
    b.controller.on('automation-script-version', (version: AutomationScriptVersion) => {
      this.broadcast({ type: 'automation.script-version.updated', version });
    });
    b.controller.on('cost-event', (event) => {
      this.broadcast({ type: 'cost.event.recorded', event });
    });
    b.controller.on('budget-threshold', (payload) => {
      const spend = Number(payload.spend !== undefined ? payload.spend : (payload.currentSpendUsd || 0));
      this.broadcast({ type: 'budget.threshold.reached', budget: payload.budget, spend });
    });
    b.controller.on('budget-limit-exceeded', (payload) => {
      const spend = Number(payload.spend !== undefined ? payload.spend : (payload.currentSpendUsd || 0));
      this.broadcast({ type: 'budget.limit.exceeded', budget: payload.budget, spend });
    });
    b.controller.on('runtime-detection', (event: LocalCoreEvent) => {
      this.broadcast(event);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse) {
    setCorsHeaders(req, res, {
      allowedOrigins: this.authService.settings.allowedOrigins,
      desktopMode: this.authService.settings.desktopMode,
    });
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);
    const path = url.pathname;

    try {
      if (await this.mesh?.handle(req, res, url)) return;
      const route = parseLocalAiCoreRoute(req.method, path);
      if (route) {
        const decision = this.authService.authenticate(req, route);
        if (!decision.allowed) {
          this.respondAuthFailure(res, route, decision);
          return;
        }
        if (decision.observedFailure && !this.observedAuthFailures.has(route.name)) {
          this.observedAuthFailures.add(route.name);
          process.stderr.write(`[local-ai-core] auth observe: unauthenticated request for ${route.name} (temporary migration mode).\n`);
        }
        const handler = this.handlers.get(route.name);
        if (handler) {
          await handler(route, req, res, url, { principal: decision.principal });
          return;
        }
        jsonError(res, 404, new Error(`No handler for route: ${route.name}`));
        return;
      }
      jsonError(res, 404, new Error(`Unknown route: ${path}`));
    } catch (error) {
      jsonError(res, resolveRequestErrorStatus(error), error);
    }
  }

  private respondAuthFailure(
    res: ServerResponse,
    route: LocalAiCoreRoute,
    decision: AuthDecision,
  ) {
    const status = decision.status || 401;
    if (decision.challenge) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="AgentDock"');
    }
    if (status === 429) {
      res.setHeader('Retry-After', '60');
    }
    const message = decision.error || 'Authentication required.';
    if (route.name === 'openai.chat.completions') {
      openAiJsonError(res, status, message, decision.code || 'authentication_error');
      return;
    }
    json(res, status, undefined, false, message);
  }

  private attachSseClient(res: ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    this.sseClients.add(res);
    const heartbeat = setInterval(() => {
      this.writeSseClient(res, ': heartbeat\n\n');
    }, 15000);
    this.heartbeatTimers.set(res, heartbeat);
    res.on('close', () => {
      clearInterval(heartbeat);
      this.heartbeatTimers.delete(res);
      this.sseClients.delete(res);
    });
  }

  private async attachExternalRunSseClient(
    runId: string,
    res: ServerResponse,
    context: ExternalRequestContext,
    lastEventId?: string,
  ) {
    const snapshot = await this.bindings.externalService.getRunSnapshot(runId, context);
    const mode = snapshot.recovery?.mode
      ?? await this.bindings.externalService.getRunExecutionMode?.(runId, context)
      ?? 'compatibility';
    let requestedCursor: number | undefined;
    if (lastEventId !== undefined && String(lastEventId).trim() !== '') {
      const parsed = Number(lastEventId);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new RequestValidationError('Last-Event-ID must be a non-negative integer.');
      }
      requestedCursor = parsed;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const clients = this.externalRunSseClients.get(runId) || new Set<ServerResponse>();
    clients.add(res);
    this.externalRunSseClients.set(runId, clients);
    let compatibilityClients: Set<ServerResponse> | undefined;
    if (mode !== 'managed') {
      compatibilityClients = this.compatibilityExternalRunSseClients.get(runId) || new Set<ServerResponse>();
      compatibilityClients.add(res);
      this.compatibilityExternalRunSseClients.set(runId, compatibilityClients);
    }
    let closed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    const heartbeat = setInterval(() => {
      if (!closed) {
        this.writeSseClient(res, ': heartbeat\n\n');
      }
    }, 15000);
    this.heartbeatTimers.set(res, heartbeat);
    if (mode === 'managed') {
      const session = new ManagedExternalRunSseSession({
        res,
        runId,
        snapshot,
        requestedCursor,
        isClosed: () => closed,
        getEventPage: (afterSeq, limit) => this.bindings.externalService.getRunEventPage(
          runId,
          context,
          afterSeq,
          limit,
        ),
        getSnapshot: () => this.bindings.externalService.getRunSnapshot(runId, context),
        backpressure: this.managedSseBackpressure,
      });
      pollTimer = session.start();
    } else {
      pollTimer = this.startCompatibilityExternalRunSse(
        runId,
        res,
        context,
        snapshot,
        requestedCursor,
      );
    }
    if (pollTimer) this.externalReplayTimers.set(res, pollTimer);
    res.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      if (pollTimer) clearInterval(pollTimer);
      this.heartbeatTimers.delete(res);
      this.externalReplayTimers.delete(res);
      clients.delete(res);
      if (clients.size === 0) {
        this.externalRunSseClients.delete(runId);
      }
      if (compatibilityClients) {
        compatibilityClients.delete(res);
        if (compatibilityClients.size === 0) {
          this.compatibilityExternalRunSseClients.delete(runId);
        }
      }
    });
  }

  private startCompatibilityExternalRunSse(
    runId: string,
    res: ServerResponse,
    context: ExternalRequestContext,
    snapshot: Awaited<ReturnType<ExternalService['getRunSnapshot']>>,
    requestedCursor: number | undefined,
  ): NodeJS.Timeout {
    const snapshotFeed = replayFeedFromSnapshot(snapshot);
    const replayedMessageIds = new Set(snapshotFeed.messages.map((message) => message.id));
    let replaySinceIso = replayFeedHighWaterIso(snapshotFeed);
    if (requestedCursor === undefined) {
      this.writeSseClient(res, createSseEvent('external.run.snapshot', {
        type: 'external.run.snapshot',
        snapshot,
      }));
    } else {
      const lastSeq = snapshot.lastEventSeq ?? 0;
      this.writeSseClient(res, createSseEvent('external.run.resync_required', {
        type: 'external.run.resync_required',
        runId,
        snapshot,
        afterSeq: lastSeq,
        lastEventSeq: lastSeq,
        reason: 'compatibility_run_has_no_event_ledger',
      }, lastSeq));
    }
    return setInterval(() => {
      // Compatibility runs keep the projection replay. Managed runs use the
      // authoritative run_events cursor path above.
      void this.bindings.externalService.getRunReplayFeed(runId, context, replaySinceIso)
        .then((feed) => {
          const next = this.replayExternalRunMessages(res, runId, feed, replayedMessageIds);
          if (next && (!replaySinceIso || next > replaySinceIso)) {
            replaySinceIso = next;
          }
        })
        .catch(() => undefined);
    }, 1000);
  }

  private broadcast(event: LocalCoreEvent) {
    if (!this.sseClients.size) {
      // Building the JSON payload with nobody listening still allocates a
      // full serialized copy per event; skip it while the heap is tight.
      return;
    }
    const payload = createSseEvent(event.type, event);
    for (const client of this.sseClients) {
      this.writeSseClient(client, payload);
    }
  }

  private broadcastExternalRunStream(runId: string, stream: DesktopBridgeEvent) {
    const clients = this.compatibilityExternalRunSseClients.get(runId);
    if (!clients?.size) {
      return;
    }
    const payload = createSseEvent('external.run.stream', {
      type: 'external.run.stream',
      runId,
      stream,
    });
    for (const client of clients) {
      if (!this.writeSseClient(client, payload)) {
        clients.delete(client);
      }
    }
  }

  private broadcastOpenAiRunStream(runId: string, stream: DesktopBridgeEvent) {
    const adapters = this.openAiRunStreams.get(runId);
    if (!adapters?.size) {
      return;
    }
    for (const adapter of adapters) {
      adapter.handleBridgeEvent(stream);
    }
  }

  /** Replays assistant messages at/after the run cutoff once per client;
   *  returns the new high-water timestamp ISO for the next feed poll, or
   *  undefined when nothing replayable was seen. */
  private replayExternalRunMessages(
    res: ServerResponse,
    runId: string,
    source: ExternalRunReplayFeed,
    replayedMessageIds: Set<string>,
  ): string | undefined {
    if (!Number.isFinite(source.startedAtMs)) {
      return undefined;
    }
    let highWaterMs: number | undefined;
    for (const message of source.messages) {
      if (message.role && message.role !== 'assistant') {
        continue;
      }
      const messageAt = Date.parse(message.timestamp || '');
      if (!Number.isFinite(messageAt) || messageAt < source.startedAtMs) {
        continue;
      }
      if (!highWaterMs || messageAt > highWaterMs) {
        highWaterMs = messageAt;
      }
      if (replayedMessageIds.has(message.id)) {
        continue;
      }
      replayedMessageIds.add(message.id);
      const written = this.writeSseClient(res, createSseEvent('external.run.stream', {
        type: 'external.run.stream',
        runId,
        stream: {
          type: message.kind === 'final' ? 'reply' : 'update_message',
          sessionKey: source.bridgeSessionKey,
          replyCtx: runId,
          content: message.content,
          bridgeKind: message.bridgeKind,
          bridgeStatus: message.bridgeStatus,
        },
      }));
      if (!written) break;
    }
    return highWaterMs === undefined ? undefined : new Date(highWaterMs).toISOString();
  }

  private writeSseClient(res: ServerResponse, payload: string): boolean {
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.write(payload);
      return true;
    } catch {
      res.destroy();
      return false;
    }
  }

  private findThreadIdFromSessionKey(sessionKey: string) {
    const parts = sessionKey.split(':');
    if (parts.length < 3) {
      return undefined;
    }
    return `${encodeURIComponent(parts[1] || '')}::${encodeURIComponent(parts[2] || '')}`;
  }
}

function replayFeedHighWaterIso(source: ExternalRunReplayFeed): string | undefined {
  if (!Number.isFinite(source.startedAtMs)) return undefined;
  let highWaterMs: number | undefined;
  for (const message of source.messages) {
    if (message.role && message.role !== 'assistant') continue;
    const messageAt = Date.parse(message.timestamp || '');
    if (!Number.isFinite(messageAt) || messageAt < source.startedAtMs) continue;
    if (!highWaterMs || messageAt > highWaterMs) {
      highWaterMs = messageAt;
    }
  }
  return highWaterMs === undefined ? undefined : new Date(highWaterMs).toISOString();
}

function registerOptionalButlerHandlers(handlers: Map<string, RouteHandler>, butler?: ButlerService) {
  if (butler) registerButlerHandlers(handlers, butler);
}

function resolveRequestErrorStatus(error: unknown): number {
  if (error instanceof ButlerError) return error.status;
  if (error instanceof SubmissionConflictError) return 409;
  if (error instanceof ExternalPermissionPolicyError) return error.status;
  if (error instanceof ExternalPrincipalError) return error.status;
  if (error instanceof ExternalExecutionModeError) return error.status;
  if (error instanceof ExecutionAuthorityError) return error.statusCode;
  if (error instanceof RequestValidationError) return 400;
  return 500;
}

function createSandboxResourceOperator(store: LocalCoreAcpStore): SandboxResourceOperator {
  const config = store.readRuntimeConfig().config || {};
  const providers = Array.isArray(config.sandbox_providers) ? config.sandbox_providers : [];
  const selected = providers.find((provider) => provider.id === DEFAULT_SANDBOX_PROVIDER_ID)
    || providers[0];
  const providerId = String(selected?.id || DEFAULT_SANDBOX_PROVIDER_ID).trim()
    || DEFAULT_SANDBOX_PROVIDER_ID;
  const serverUrl = String(selected?.server_url || defaultOpenSandboxServerUrl())
    .trim()
    .replace(/\/+$/, '');
  const apiKeyEnv = String(selected?.api_key_env || 'OPEN_SANDBOX_API_KEY').trim()
    || 'OPEN_SANDBOX_API_KEY';
  const apiKey = String(process.env[apiKeyEnv] || '').trim();
  const provider = new OpenSandboxProvider({
    providerId,
    serverUrl,
    ...(apiKey ? { apiKey } : {}),
    instanceIdentity: resolveOpenSandboxInstanceIdentity(providerId, serverUrl),
  });
  return new SandboxResourceOperator({
    controller: new SandboxResourceController({
      store: store.sandboxResources,
      provider,
    }),
    store: store.sandboxResources,
    audit: (record) => {
      store.recordAuditEvent({
        type: 'sandbox.operator',
        actor: record.operatorId,
        summary: `${record.action} ${record.phase}`,
        riskLevel: 'medium',
        metadata: { ...record },
      });
    },
  });
}
