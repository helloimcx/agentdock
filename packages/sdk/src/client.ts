import type { CoreEventSource } from './event-source.js';
export type { CoreEventSource } from './event-source.js';
import { createThreadRuntimeWatch } from './thread-runtime-watch.js';
import type { DesktopBridgeEvent, LocalCoreEvent, ThreadExecutionSnapshot } from '@cc/superai-contracts';
import {
  hasHeader,
  isBrowserLikeRuntime,
  normalizeAuthToken,
  prepareCoreEventTransport,
  readNodeRuntimeAuthToken,
  selectCoreEventSourceFactory,
  type CoreEventConnectionDeps,
  type CoreEventTransportContext,
  type CoreEventTransportPlan,
  type FetchLike,
} from './core-event-transport.js';

declare const __LOCAL_AI_CORE_BASE__: string | undefined;
declare const __AGENTDOCK_DAEMON_BASE__: string | undefined;

const DEFAULT_LOCAL_AI_CORE_ORIGIN = 'http://127.0.0.1:9831';
const DEFAULT_LOCAL_AI_CORE_BASE = `${DEFAULT_LOCAL_AI_CORE_ORIGIN}/api/local/v1`;

export const LOCAL_CORE_EVENT_NAMES = [
  'runtime.updated',
  'runtime.detect.started',
  'runtime.detect.completed',
  'runtime.detect.failed',
  'runtime.status.changed',
  'thread.updated',
  'thread.session.activated',
  'message.created',
  'message.updated',
  'run.updated',
  'scheduler.job.updated',
  'scheduler.run.updated',
  'automation.monitor.updated',
  'automation.monitor.run.updated',
  'automation.definition.updated',
  'automation.evaluation.updated',
  'automation.run.updated',
  'automation.script-version.updated',
  'presence.updated',
  'stream.updated',
] as const;



type JsonEnvelope<T> = {
  ok: boolean;
  data: T;
  error?: string;
};

type CoreEventListener = (event: LocalCoreEvent) => void;
export type CoreConnectionState = 'connected' | 'disconnected';

export type CoreClientOptions = {
  baseUrl: string;
  fetchImpl?: FetchLike;
  authToken?: string | (() => string | undefined | Promise<string | undefined>);
  csrfToken?: string | (() => string | undefined | Promise<string | undefined>);
  eventSourceFactory?: (url: string) => CoreEventSource;
  scheduleReconnect?: (callback: () => void, delayMs: number) => unknown;
  cancelReconnect?: (handle: unknown) => void;
};

export type CoreClient = ReturnType<typeof createCoreClient>;

export function normalizeLocalAiCoreBase(baseUrl: string) {
  const trimmed = baseUrl.trim();
  return (trimmed || DEFAULT_LOCAL_AI_CORE_BASE).replace(/\/+$/, '');
}

type CsrfTokenProvider = () => string | undefined | Promise<string | undefined>;

let globalCsrfTokenProvider: CsrfTokenProvider | undefined;

export function setCoreCsrfTokenProvider(provider: CsrfTokenProvider | undefined) {
  globalCsrfTokenProvider = provider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasString(value: Record<string, unknown>, key: string) {
  return typeof value[key] === 'string';
}

function hasBoolean(value: Record<string, unknown>, key: string) {
  return typeof value[key] === 'boolean';
}

function hasRecord(value: Record<string, unknown>, key: string) {
  return isRecord(value[key]);
}

function hasOptionalString(value: Record<string, unknown>, key: string) {
  return value[key] === undefined || typeof value[key] === 'string';
}

function hasOptionalBoolean(value: Record<string, unknown>, key: string) {
  return value[key] === undefined || typeof value[key] === 'boolean';
}

function isEnumString(value: Record<string, unknown>, key: string, allowed: readonly string[]) {
  return allowed.includes(String(value[key]));
}

function hasOptionalEnumString(value: Record<string, unknown>, key: string, allowed: readonly string[]) {
  return value[key] === undefined || allowed.includes(String(value[key]));
}

function isChannelRoute(value: unknown) {
  return isRecord(value) && hasString(value, 'type') && hasString(value, 'channelId');
}

function isAutomationMonitorCondition(value: unknown) {
  if (!isRecord(value)) {
    return false;
  }
  const conditionValue = value.value;
  return hasString(value, 'metric') &&
    hasString(value, 'operator') &&
    (typeof conditionValue === 'number' || typeof conditionValue === 'string' || typeof conditionValue === 'boolean');
}

function isThreadSummary(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'workspaceId') &&
    hasString(value, 'title') &&
    hasBoolean(value, 'live') &&
    hasString(value, 'updatedAt') &&
    hasString(value, 'createdAt') &&
    typeof value.historyCount === 'number' &&
    hasString(value, 'excerpt');
}

function isThreadMessage(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'role') &&
    hasString(value, 'content') &&
    hasString(value, 'timestamp');
}

function isThreadMessagePatch(value: unknown) {
  if (!isRecord(value)) {
    return false;
  }
  return hasOptionalString(value, 'id') &&
    hasOptionalEnumString(value, 'role', ['user', 'assistant', 'system']) &&
    hasOptionalString(value, 'content') &&
    hasOptionalString(value, 'timestamp');
}

function isRunSummary(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'threadId') &&
    hasString(value, 'status') &&
    hasString(value, 'startedAt') &&
    hasString(value, 'updatedAt');
}

function isScheduledJob(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'workspaceId') &&
    hasString(value, 'platform') &&
    isChannelRoute(value.route) &&
    hasString(value, 'executionMode') &&
    hasString(value, 'triggerType') &&
    hasString(value, 'promptTemplate') &&
    hasString(value, 'description') &&
    hasBoolean(value, 'enabled') &&
    hasString(value, 'concurrencyPolicy') &&
    hasString(value, 'createdAt') &&
    hasString(value, 'updatedAt');
}

function isScheduledJobRun(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'jobId') &&
    hasString(value, 'status') &&
    hasString(value, 'triggeredAt');
}

function isAutomationMonitor(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'workspaceId') &&
    hasString(value, 'title') &&
    hasString(value, 'sourceType') &&
    hasRecord(value, 'sourceConfig') &&
    isAutomationMonitorCondition(value.condition) &&
    hasString(value, 'promptTemplate') &&
    hasString(value, 'platform') &&
    isChannelRoute(value.route) &&
    hasString(value, 'executionMode') &&
    hasBoolean(value, 'enabled') &&
    typeof value.cooldownMs === 'number' &&
    hasString(value, 'concurrencyPolicy') &&
    hasString(value, 'createdAt') &&
    hasString(value, 'updatedAt');
}

function isAutomationMonitorRun(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'id') &&
    hasString(value, 'monitorId') &&
    hasString(value, 'status') &&
    hasString(value, 'triggeredAt');
}

function isAutomationDefinition(value: unknown) {
  return isRecord(value) && hasString(value, 'id') && hasString(value, 'workspaceId') && hasString(value, 'title') &&
    hasBoolean(value, 'enabled') && isEnumString(value, 'health', ['healthy', 'blocked', 'degraded']) &&
    isAutomationActivation(value.activation) && isAutomationCondition(value.condition) && isAutomationAction(value.action) &&
    isAutomationDelivery(value.delivery) && isAutomationPolicies(value.policies) &&
    isNonNegativeInteger(value.consecutiveEvaluationFailures) &&
    hasString(value, 'createdAt') && hasString(value, 'updatedAt') &&
    (value.health !== 'blocked' || hasString(value, 'blockedReason')) &&
    hasOptionalString(value, 'blockedReason') && hasOptionalBoolean(value, 'lastSuccessfulMatch') &&
    hasOptionalString(value, 'lastEvaluationAt') && hasOptionalString(value, 'lastTriggeredAt');
}

// Mirrors the finished-only evaluation fields; note the guard has always been
// permissive about triggeredAt/outputTruncated, which are also finished-only.
const RUNNING_EVALUATION_FORBIDDEN_FIELDS = ['conditionOutcome', 'triggerDecision', 'finishedAt', 'durationMs', 'exitCode', 'errorCategory',
  'stdout', 'stderr', 'resultSummary', 'payload', 'nextState', 'sandboxViolations', 'networkAudit'];

function isRunningEvaluation(value: Record<string, unknown>) {
  return RUNNING_EVALUATION_FORBIDDEN_FIELDS.every((key) => value[key] === undefined);
}

function isAutomationEvaluation(value: unknown) {
  if (!isRecord(value) || !hasString(value, 'id') || !hasString(value, 'automationId') ||
    !isEnumString(value, 'activationKind', ['cron', 'once', 'interval', 'provider-event']) ||
    !hasString(value, 'status') || !hasString(value, 'startedAt')) return false;
  if (value.status === 'running') {
    return isRunningEvaluation(value);
  }
  if (value.status !== 'finished' || !hasString(value, 'finishedAt')) return false;
  if (value.conditionOutcome === 'matched') return isEnumString(value, 'triggerDecision', ['triggered', 'not_rising', 'skipped_cooldown', 'skipped_action_running']);
  if (value.conditionOutcome === 'not_matched') return value.triggerDecision === 'not_rising';
  if (value.conditionOutcome === 'error') return value.triggerDecision === 'not_evaluated';
  return value.conditionOutcome === 'skipped' && isEnumString(value, 'triggerDecision', ['not_evaluated', 'skipped_concurrent', 'skipped_cooldown', 'skipped_action_running']);
}

function isAutomationRun(value: unknown) {
  return isRecord(value) && hasString(value, 'id') && hasString(value, 'automationId') && hasString(value, 'evaluationId') &&
    isEnumString(value, 'status', ['queued', 'running', 'succeeded', 'failed', 'skipped']) &&
    isEnumString(value, 'executionMode', ['same-thread', 'side-thread']) && hasString(value, 'createdAt') &&
    hasOptionalEnumString(value, 'deliveryStatus', ['pending', 'delivering', 'delivered', 'failed', 'unknown', 'cancelled']) &&
    hasOptionalString(value, 'threadId') && hasOptionalString(value, 'acpRunId') && hasOptionalString(value, 'error');
}

function isAutomationScriptVersion(value: unknown) {
  return isRecord(value) && hasString(value, 'id') && hasString(value, 'scriptId') &&
    isEnumString(value, 'status', ['draft', 'pending_test_approval', 'test_authorized', 'testing', 'tested', 'pending_approval', 'approved', 'rejected', 'revoked']) &&
    hasString(value, 'packageSha256') && hasString(value, 'packagePath') && hasString(value, 'shebang') &&
    hasString(value, 'interpreterPath') && hasString(value, 'interpreterVersion') && isRecord(value.capabilities) &&
    isRecord(value.config) && isRecord(value.configSchema) && isEnumString(value, 'networkMode', ['none', 'public']) &&
    hasBoolean(value, 'internalAccess') && isStringArray(value.allowedReadDirs) && isStringArray(value.secretRefs) &&
    isStringArray(value.env) && isRecord(value.limits) && isNonNegativeInteger(value.limits.timeoutMs) &&
    isNonNegativeInteger(value.limits.stdoutBytes) && isNonNegativeInteger(value.limits.stderrBytes) &&
    isNonNegativeInteger(value.limits.payloadBytes) && isNonNegativeInteger(value.limits.stateBytes) &&
    isRecord(value.staticCheck) && isRecord(value.testPlan) && hasString(value, 'createdAt') && hasString(value, 'updatedAt');
}

function isAutomationActivation(value: unknown) {
  if (!isRecord(value)) return false;
  if (value.kind === 'cron') return hasString(value, 'expression') && hasString(value, 'timezone');
  if (value.kind === 'once') return hasString(value, 'runAt');
  if (value.kind === 'interval') return typeof value.intervalMs === 'number' && isNonNegativeInteger(value.intervalMs) && value.intervalMs > 0;
  return value.kind === 'provider-event' && hasString(value, 'sourceType') && isRecord(value.sourceConfig);
}

function isAutomationCondition(value: unknown) {
  if (!isRecord(value)) return false;
  if (value.kind === 'always') return true;
  if (value.kind === 'expression') return hasString(value, 'expression');
  return value.kind === 'approved-script' && hasString(value, 'scriptId') && hasString(value, 'approvedVersionId') && value.edge === 'rising';
}

function isAutomationAction(value: unknown) {
  return isRecord(value) && value.kind === 'agent-prompt' && hasString(value, 'promptTemplate') &&
    isEnumString(value, 'executionMode', ['same-thread', 'side-thread']);
}

function isAutomationDelivery(value: unknown) {
  return isRecord(value) && hasString(value, 'platform') && isChannelRoute(value.route);
}

function isAutomationPolicies(value: unknown) {
  return isRecord(value) && value.concurrency === 'skip-if-running' && isNonNegativeInteger(value.cooldownMs);
}

function isStringArray(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isInstalledAgentRuntime(value: unknown) {
  return isRecord(value) &&
    hasString(value, 'agentType') &&
    hasString(value, 'runtimeId') &&
    hasString(value, 'displayName') &&
    hasString(value, 'status') &&
    hasBoolean(value, 'installed') &&
    hasString(value, 'detectedAt') &&
    hasString(value, 'summary') &&
    Array.isArray(value.issues) &&
    Array.isArray(value.recommendedActions) &&
    hasString(value, 'source');
}

function isDesktopRuntimeStatus(value: unknown) {
  return isRecord(value) &&
    value.mode === 'desktop' &&
    hasString(value, 'phase') &&
    hasBoolean(value, 'pendingRestart') &&
    hasRecord(value, 'service') &&
    hasRecord(value, 'roles') &&
    hasRecord(value, 'settings') &&
    hasRecord(value, 'runtimeConfig') &&
    Array.isArray(value.logs) &&
    value.logs.every((entry) => typeof entry === 'string');
}

function isDesktopBridgeEvent(value: unknown): value is DesktopBridgeEvent {
  return isRecord(value) && hasString(value, 'type');
}

// isLocalCoreEvent guards the *structure* of events arriving on the shared SSE
// stream (rejecting malformed or missing-field payloads) but intentionally does
// NOT hardcode enum value lists (run status, bridge type, policy, role, ...).
// Hardcoded whitelists would silently drop events the moment the contract adds a
// new status/type, with no telemetry. Unknown enum strings are accepted; consumers
// already fall through to safe defaults for values they do not recognize.
function isLocalCoreEvent(value: unknown): value is LocalCoreEvent {
  if (!isRecord(value) || !hasString(value, 'type')) {
    return false;
  }
  return (
    isRuntimeCoreEvent(value) ||
    isThreadCoreEvent(value) ||
    isAutomationCoreEvent(value) ||
    isExternalCoreEvent(value)
  );
}

function isRuntimeCoreEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case 'runtime.updated':
      return isDesktopRuntimeStatus(value.runtime);
    case 'runtime.detect.started':
      return hasString(value, 'detectedAt');
    case 'runtime.detect.completed':
      return hasString(value, 'detectedAt') &&
        Array.isArray(value.runtimes) &&
        value.runtimes.every(isInstalledAgentRuntime);
    case 'runtime.detect.failed':
      return hasString(value, 'detectedAt') && hasString(value, 'error');
    case 'runtime.status.changed':
      return isInstalledAgentRuntime(value.runtime);
    case 'presence.updated':
      return hasBoolean(value, 'live') && (value.stream === undefined || isDesktopBridgeEvent(value.stream));
    case 'stream.updated':
      return isDesktopBridgeEvent(value.stream);
    default:
      return false;
  }
}

function isThreadCoreEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case 'thread.updated':
      return isThreadSummary(value.thread);
    case 'thread.session.activated':
      return hasString(value, 'workspaceId') &&
        hasString(value, 'threadId') &&
        hasString(value, 'reason');
    case 'message.created':
      return hasString(value, 'threadId') && isThreadMessage(value.message) &&
        isOptionalDesktopBridgeEvent(value.stream);
    case 'message.updated':
      return hasString(value, 'threadId') && isThreadMessagePatch(value.message) &&
        isOptionalDesktopBridgeEvent(value.stream);
    case 'run.updated':
      return isRunSummary(value.run) && isOptionalDesktopBridgeEvent(value.stream);
    default:
      return false;
  }
}

function isOptionalDesktopBridgeEvent(value: unknown): boolean {
  return value === undefined || isDesktopBridgeEvent(value);
}

function isAutomationCoreEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case 'scheduler.job.updated':
      return isScheduledJob(value.job);
    case 'scheduler.run.updated':
      return isScheduledJobRun(value.run);
    case 'automation.monitor.updated':
      return isAutomationMonitor(value.monitor);
    case 'automation.monitor.run.updated':
      return isAutomationMonitorRun(value.run);
    case 'automation.definition.updated':
      return isAutomationDefinition(value.automation);
    case 'automation.evaluation.updated':
      return isAutomationEvaluation(value.evaluation);
    case 'automation.run.updated':
      return isAutomationRun(value.run);
    case 'automation.script-version.updated':
      return isAutomationScriptVersion(value.version);
    default:
      return false;
  }
}

function isExternalCoreEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case 'external.run.snapshot':
      return isRecord(value.snapshot) && hasString(value.snapshot, 'runId');
    case 'external.run.stream':
      return hasString(value, 'runId') && isDesktopBridgeEvent(value.stream);
    case 'external.run.event':
      return hasString(value, 'runId') && isRecord(value.event) && hasString(value.event, 'type');
    case 'external.run.resync_required':
      return hasString(value, 'runId')
        && isRecord(value.snapshot)
        && hasString(value.snapshot, 'runId')
        && typeof value.afterSeq === 'number'
        && typeof value.lastEventSeq === 'number';
    default:
      return false;
  }
}

function bridgeEventFromLocalCoreEvent(event: LocalCoreEvent): DesktopBridgeEvent | null {
  if (event.type === 'stream.updated') {
    return event.stream;
  }
  if (
    (event.type === 'message.created' || event.type === 'message.updated' || event.type === 'run.updated') &&
    event.stream
  ) {
    return event.stream;
  }
  return null;
}

type CoreEventConnection = {
  subscribe(listener: CoreEventListener): () => void;
  subscribeConnectionState(listener: (state: CoreConnectionState) => void): () => void;
};

// Shared SSE connections, keyed by normalized base URL plus a safe auth-mode or
// token-fingerprint scope. Raw bearer tokens never appear in keys or URLs. The
// first createCoreClient to subscribe for a given scope donates the transport
// (eventSourceFactory / scheduleReconnect / cancelReconnect); subsequent clients
// reuse that connection and their own transport options are intentionally ignored
// — sharing one socket per identical auth scope is the point. This is safe
// because the connection is removed by `onIdle` once its last subscriber
// unsubscribes, so a discarded client's deps never outlive active subscribers.
const eventConnections = new Map<string, CoreEventConnection>();

function createCoreEventConnection(
  baseUrl: string,
  deps: CoreEventConnectionDeps,
  onIdle: () => void,
): CoreEventConnection {
  const listeners = new Set<CoreEventListener>();
  const connectionStateListeners = new Set<(state: CoreConnectionState) => void>();
  let eventSource: CoreEventSource | null = null;
  let reconnectHandle: unknown = null;
  let currentState: CoreConnectionState = 'disconnected';

  const notifyConnectionState = (state: CoreConnectionState) => {
    currentState = state;
    connectionStateListeners.forEach((listener) => {
      try {
        listener(state);
      } catch {
        // Connection observers are isolated for the same reason as event subscribers.
      }
    });
  };

  const cancelPendingReconnect = () => {
    if (reconnectHandle !== null) {
      deps.cancelReconnect(reconnectHandle);
      reconnectHandle = null;
    }
  };

  const closeEventSource = () => {
    eventSource?.close();
    eventSource = null;
  };

  const shutdown = () => {
    cancelPendingReconnect();
    closeEventSource();
    onIdle();
  };

  const ensureEventSource = () => {
    if (eventSource || (listeners.size === 0 && connectionStateListeners.size === 0)) {
      return;
    }
    const source = deps.eventSourceFactory(`${baseUrl}/events`);
    eventSource = source;
    source.onopen = () => {
      if (eventSource === source) {
        notifyConnectionState('connected');
      }
    };
    const forward = (message: { data: string }) => {
      try {
        const payload = JSON.parse(message.data) as unknown;
        if (isLocalCoreEvent(payload)) {
          listeners.forEach((listener) => {
            try {
              listener(payload);
            } catch {
              // Subscribers are isolated so one renderer callback cannot block the rest.
            }
          });
        }
      } catch {
        // A malformed local event must not tear down the shared stream.
      }
    };
    LOCAL_CORE_EVENT_NAMES.forEach((eventName) => source.addEventListener(eventName, forward));
    source.onerror = () => {
      if (eventSource !== source) {
        return;
      }
      closeEventSource();
      notifyConnectionState('disconnected');
      if ((listeners.size > 0 || connectionStateListeners.size > 0) && reconnectHandle === null) {
        reconnectHandle = deps.scheduleReconnect(() => {
          reconnectHandle = null;
          ensureEventSource();
        }, 1000);
      }
    };
  };

  return {
    subscribe(listener: CoreEventListener) {
      const registration: CoreEventListener = (event) => listener(event);
      listeners.add(registration);
      ensureEventSource();
      return () => {
        if (!listeners.delete(registration)) {
          return;
        }
        if (listeners.size === 0) {
          if (connectionStateListeners.size === 0) {
            shutdown();
          }
        }
      };
    },
    subscribeConnectionState(listener: (state: CoreConnectionState) => void) {
      connectionStateListeners.add(listener);
      ensureEventSource();
      // If the shared source is already open, onopen has already fired in the past
      // and will not repeat — replay the current state so a late subscriber learns
      // it is connected (otherwise it would wait until the next disconnect/reconnect).
      if (currentState === 'connected') {
        try {
          listener('connected');
        } catch {
          // Late connection observers are isolated for the same reason as live ones.
        }
      }
      return () => {
        if (!connectionStateListeners.delete(listener)) {
          return;
        }
        if (listeners.size === 0 && connectionStateListeners.size === 0) {
          shutdown();
        }
      };
    },
  };
}

function getCoreEventConnection(
  connectionKey: string,
  baseUrl: string,
  deps: CoreEventConnectionDeps,
) {
  const existing = eventConnections.get(connectionKey);
  if (existing) {
    return existing;
  }
  let connection: CoreEventConnection;
  connection = createCoreEventConnection(baseUrl, deps, () => {
    if (eventConnections.get(connectionKey) === connection) {
      eventConnections.delete(connectionKey);
    }
  });
  eventConnections.set(connectionKey, connection);
  return connection;
}

function subscribeToSharedEvents(
  context: CoreEventTransportContext,
  unsubscribeHandlers: Set<() => void>,
  attach: (connection: CoreEventConnection) => () => void,
) {
  let stopped = false;
  let detach: (() => void) | undefined;
  const start = (plan: CoreEventTransportPlan) => {
    if (stopped) {
      return;
    }
    const connection = getCoreEventConnection(plan.connectionKey, context.baseUrl, plan.deps);
    detach = attach(connection);
  };
  const prepared = prepareCoreEventTransport(context);
  if (prepared instanceof Promise) {
    void prepared.then(start).catch(() => {});
  } else {
    start(prepared);
  }
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    const activeDetach = detach;
    detach = undefined;
    activeDetach?.();
  };
  unsubscribeHandlers.add(stop);
  return stop;
}

type CoreClientTransportContext = CoreEventTransportContext & {
  resolveCsrfToken: () => Promise<string | undefined>;
};

function resolveCoreFetchImpl(options: CoreClientOptions): FetchLike {
  return options.fetchImpl || ((input, init) => {
    if (!isBrowserLikeRuntime()) {
      return globalThis.fetch(input, init);
    }
    return globalThis.fetch(input, {
      ...init,
      credentials: init?.credentials ?? 'include',
    });
  });
}

function createCoreTransportContext(
  options: CoreClientOptions,
  baseUrl: string,
  fetchImpl: FetchLike,
): CoreClientTransportContext {
  const explicitAuthToken = options.authToken;
  const explicitCsrfToken = options.csrfToken;
  const hasExplicitAuthToken = explicitAuthToken !== undefined;
  const scheduleReconnect = options.scheduleReconnect || ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const cancelReconnect = options.cancelReconnect || ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const resolveAuthToken = async (): Promise<string | undefined> => {
    if (!hasExplicitAuthToken) {
      return readNodeRuntimeAuthToken();
    }
    const rawToken = typeof explicitAuthToken === 'function'
      ? await explicitAuthToken()
      : explicitAuthToken;
    return normalizeAuthToken(rawToken);
  };
  const resolveCsrfToken = async (): Promise<string | undefined> => {
    const source = explicitCsrfToken ?? globalCsrfTokenProvider;
    const rawToken = typeof source === 'function' ? await source() : source;
    return normalizeAuthToken(rawToken);
  };
  return {
    baseUrl,
    fetchImpl,
    customEventSourceFactory: options.eventSourceFactory,
    explicitAuthToken,
    hasExplicitAuthToken,
    resolveAuthToken,
    resolveCsrfToken,
    scheduleReconnect,
    cancelReconnect,
  };
}

function createCoreRequest(context: CoreClientTransportContext) {
  const { baseUrl, fetchImpl, resolveAuthToken, resolveCsrfToken } = context;
  return async <T>(method: string, path: string, body?: unknown, customHeaders?: Record<string, string>): Promise<T> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(customHeaders || {}) };
    if (!hasHeader(customHeaders, 'authorization')) {
      const token = await resolveAuthToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    if (
      !hasHeader(customHeaders, 'authorization')
      && !hasHeader(headers, 'authorization')
      && !hasHeader(customHeaders, 'x-agentdock-csrf')
      && !['GET', 'HEAD', 'OPTIONS'].includes(String(method || '').toUpperCase())
    ) {
      const csrfToken = await resolveCsrfToken();
      if (csrfToken) {
        headers['x-agentdock-csrf'] = csrfToken;
      }
    }
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json() as JsonEnvelope<T>;
    if (!response.ok || !json.ok) {
      throw new Error(json.error || `Local AI Core request failed: ${response.status}`);
    }
    return json.data;
  };
}

async function detectCoreAvailability(baseUrl: string, fetchImpl: FetchLike, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/health`, { signal: controller.signal });
    const json = await response.json() as JsonEnvelope<{ name: string; legacyName?: string }>;
    return response.ok && json.ok && (json.data?.name === 'agentdock-daemon' || json.data?.name === 'local-ai-core' || json.data?.legacyName === 'local-ai-core');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createCoreClient(options: CoreClientOptions) {
  const baseUrl = normalizeLocalAiCoreBase(options.baseUrl);
  const fetchImpl = resolveCoreFetchImpl(options);
  const transportContext = createCoreTransportContext(options, baseUrl, fetchImpl);
  const { scheduleReconnect, cancelReconnect } = transportContext;
  const unsubscribeHandlers = new Set<() => void>();

  const subscribe = (listener: CoreEventListener) => {
    const stop = subscribeToSharedEvents(
      transportContext,
      unsubscribeHandlers,
      (connection) => connection.subscribe(listener),
    );
    return () => {
      unsubscribeHandlers.delete(stop);
      stop();
    };
  };

  const subscribeConnectionState = (listener: (state: CoreConnectionState) => void) => {
    const stop = subscribeToSharedEvents(
      transportContext,
      unsubscribeHandlers,
      (connection) => connection.subscribeConnectionState(listener),
    );
    return () => {
      unsubscribeHandlers.delete(stop);
      stop();
    };
  };

  const request = createCoreRequest(transportContext);

  return {
    baseUrl,
    request,
    watchThreadRuntime(threadId: string, listener: (snapshot: ThreadExecutionSnapshot) => void, options?: { limit?: number }) {
      const eventSourceFactory = selectCoreEventSourceFactory(transportContext);
      const stop = createThreadRuntimeWatch({
        url: `${baseUrl}/threads/${encodeURIComponent(threadId)}/runtime-watch${options?.limit ? `?limit=${encodeURIComponent(options.limit)}` : ''}`, threadId,
        createSource: eventSourceFactory, scheduleReconnect, cancelReconnect, listener,
      });
      unsubscribeHandlers.add(stop);
      return () => { unsubscribeHandlers.delete(stop); stop(); };
    },
    async detect(timeoutMs = 350) {
      return detectCoreAvailability(baseUrl, fetchImpl, timeoutMs);
    },
    events: {
      subscribe,
      subscribeConnectionState,
      subscribeRuntime(listener: (runtime: Extract<LocalCoreEvent, { type: 'runtime.updated' }>['runtime']) => void) {
        return subscribe((event) => {
          if (event.type === 'runtime.updated') {
            listener(event.runtime);
          }
        });
      },
      subscribeBridge(listener: (event: DesktopBridgeEvent) => void) {
        return subscribe((event) => {
          const bridgeEvent = bridgeEventFromLocalCoreEvent(event);
          if (bridgeEvent) {
            listener(bridgeEvent);
          }
        });
      },
      close() {
        const handlers = Array.from(unsubscribeHandlers);
        unsubscribeHandlers.clear();
        handlers.forEach((unsubscribe) => unsubscribe());
      },
    },
  };
}

export const LOCAL_AI_CORE_BASE = normalizeLocalAiCoreBase(
  typeof __AGENTDOCK_DAEMON_BASE__ !== 'undefined' && __AGENTDOCK_DAEMON_BASE__
    ? __AGENTDOCK_DAEMON_BASE__
    : typeof __LOCAL_AI_CORE_BASE__ !== 'undefined'
      ? __LOCAL_AI_CORE_BASE__
      : '',
);
export const LOCAL_AI_CORE_ORIGIN = LOCAL_AI_CORE_BASE.endsWith('/api/local/v1')
  ? LOCAL_AI_CORE_BASE.slice(0, -'/api/local/v1'.length) || DEFAULT_LOCAL_AI_CORE_ORIGIN
  : DEFAULT_LOCAL_AI_CORE_ORIGIN;
export const coreClient = createCoreClient({ baseUrl: LOCAL_AI_CORE_BASE });
