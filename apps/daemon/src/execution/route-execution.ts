import { createHash } from 'node:crypto';
import type {
  AutomationRun,
  CanonicalRun,
  MeshExecution,
  OperationObservationMode,
  RunId,
  RunKind,
  ScheduledJobRun,
} from '@cc/superai-contracts';
import type { DurableResult } from '../agents/pi-durable/protocol.js';
import { managedRuntimeAllowlist, resolveExecutionLedgerMode, type ExecutionLedgerMode } from './ledger-mode.js';
import { canonicalJson, type RunCoordinator } from './run-contracts.js';

export const EXECUTION_ROUTES = [
  'external',
  'local-acp',
  'pi-durable',
  'automation',
  'scheduler',
  'butler',
  'mesh',
] as const;

export type ExecutionRoute = (typeof EXECUTION_ROUTES)[number];
export type RouteExecutionMode = 'compatibility' | 'managed';

export interface RouteOwnershipPlan {
  readonly route: ExecutionRoute;
  readonly mode: RouteExecutionMode;
  readonly kind: RunKind;
  readonly capabilities: RouteCapabilityProfile;
}

export interface RouteCapabilityProfile {
  readonly route: ExecutionRoute;
  readonly managedRunAuthority: boolean;
  readonly toolOperationMode: 'managed_with_capability' | 'observed_projection';
  readonly defaultObservationMode: OperationObservationMode;
  readonly capabilityNegotiated: boolean;
  readonly toolReplaySafe: boolean;
  readonly supportsLookup: boolean;
  readonly supportsConfirmedCancel: boolean;
  readonly durableCheckpoint: boolean;
}

const ROUTE_KIND: Readonly<Record<ExecutionRoute, RunKind>> = {
  external: 'external',
  'local-acp': 'interactive',
  'pi-durable': 'interactive',
  automation: 'automation',
  scheduler: 'scheduler',
  butler: 'butler',
  mesh: 'mesh',
};

const ROUTE_CAPABILITIES: Readonly<Record<ExecutionRoute, RouteCapabilityProfile>> = {
  external: {
    route: 'external',
    managedRunAuthority: true,
    toolOperationMode: 'managed_with_capability',
    defaultObservationMode: 'managed',
    capabilityNegotiated: true,
    toolReplaySafe: false,
    supportsLookup: false,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
  'local-acp': {
    route: 'local-acp',
    managedRunAuthority: true,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: false,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
  'pi-durable': {
    route: 'pi-durable',
    managedRunAuthority: true,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: true,
    supportsConfirmedCancel: false,
    durableCheckpoint: true,
  },
  automation: {
    route: 'automation',
    managedRunAuthority: true,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: false,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
  scheduler: {
    route: 'scheduler',
    managedRunAuthority: true,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: false,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
  butler: {
    route: 'butler',
    managedRunAuthority: true,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: false,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
  mesh: {
    route: 'mesh',
    managedRunAuthority: false,
    toolOperationMode: 'observed_projection',
    defaultObservationMode: 'observed',
    capabilityNegotiated: false,
    toolReplaySafe: false,
    supportsLookup: true,
    supportsConfirmedCancel: false,
    durableCheckpoint: false,
  },
};

export class RouteRolloutConfigError extends Error {
  readonly code = 'ROUTE_ROLLOUT_CONFIG_INVALID';
  readonly statusCode = 500;

  constructor(message: string) {
    super(message);
    this.name = 'RouteRolloutConfigError';
  }
}

export class RouteOwnershipError extends Error {
  readonly code: string;
  readonly statusCode = 409;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RouteOwnershipError';
    this.code = code;
  }
}

export function isExecutionRoute(value: unknown): value is ExecutionRoute {
  return typeof value === 'string' && (EXECUTION_ROUTES as readonly string[]).includes(value);
}

export function requireExecutionRoute(value: unknown, label = 'executionRoute'): ExecutionRoute {
  if (!isExecutionRoute(value)) {
    throw new RouteRolloutConfigError(
      `${label} must be one of: ${EXECUTION_ROUTES.join(', ')}.`,
    );
  }
  return value;
}

export function routeForRuntimeType(runtimeType: string): ExecutionRoute {
  return String(runtimeType || '').trim().toLowerCase() === 'pi-durable'
    ? 'pi-durable'
    : 'local-acp';
}

export function routeCapabilityProfile(route: ExecutionRoute): RouteCapabilityProfile {
  return ROUTE_CAPABILITIES[route];
}

function configuredRouteAllowlist(env: NodeJS.ProcessEnv): ReadonlySet<ExecutionRoute> {
  const raw = String(env.AGENTDOCK_MANAGED_ROUTE_ALLOWLIST || '').trim();
  if (!raw) return new Set<ExecutionRoute>(['external']);
  const routes = raw.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const allowed = new Set<ExecutionRoute>();
  for (const value of routes) {
    if (!isExecutionRoute(value)) {
      throw new RouteRolloutConfigError(
        `Unsupported AGENTDOCK_MANAGED_ROUTE_ALLOWLIST entry "${value}".`,
      );
    }
    allowed.add(value);
  }
  if (allowed.size === 0) {
    throw new RouteRolloutConfigError('AGENTDOCK_MANAGED_ROUTE_ALLOWLIST must name at least one route.');
  }
  return allowed;
}

function compatibilityPlan(route: ExecutionRoute): RouteOwnershipPlan {
  return {
    route,
    mode: 'compatibility',
    kind: ROUTE_KIND[route],
    capabilities: ROUTE_CAPABILITIES[route],
  };
}

export function resolveRouteOwnership(
  route: ExecutionRoute,
  runtimeType?: string,
  env: NodeJS.ProcessEnv = process.env,
  modeOverride?: RouteExecutionMode,
): RouteOwnershipPlan {
  const normalizedRoute = requireExecutionRoute(route);
  const ledgerMode: ExecutionLedgerMode = modeOverride ?? resolveExecutionLedgerMode(env);
  const capabilities = routeCapabilityProfile(normalizedRoute);
  if (ledgerMode !== 'managed' || !capabilities.managedRunAuthority) {
    return compatibilityPlan(normalizedRoute);
  }
  if (!configuredRouteAllowlist(env).has(normalizedRoute)) {
    return compatibilityPlan(normalizedRoute);
  }
  if (runtimeType && !managedRuntimeAllowlist(env).has(runtimeType.trim().toLowerCase())) {
    throw new RouteOwnershipError(
      'MANAGED_RUNTIME_NOT_ALLOWED',
      `Runtime "${runtimeType}" is not enabled for managed route "${normalizedRoute}".`,
    );
  }
  return {
    route: normalizedRoute,
    mode: 'managed',
    kind: ROUTE_KIND[normalizedRoute],
    capabilities,
  };
}

export interface ActiveRouteSubmission {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly status: string;
  readonly runtimeType?: string;
}

export interface RouteOwnershipDependencies {
  readonly coordinator: Pick<RunCoordinator, 'getRun'>;
  readonly activeSubmissions: (threadId: string) => readonly ActiveRouteSubmission[];
  readonly allActiveSubmissions?: () => readonly ActiveRouteSubmission[];
}

function runMode(run: CanonicalRun | undefined): RouteExecutionMode {
  return run && run.kind !== 'legacy' ? 'managed' : 'compatibility';
}

function routeForRun(
  run: CanonicalRun | undefined,
  runtimeType?: string,
): ExecutionRoute | undefined {
  if (!run) return undefined;
  switch (run.kind) {
    case 'external':
      return 'external';
    case 'automation':
      return 'automation';
    case 'scheduler':
      return 'scheduler';
    case 'butler':
      return 'butler';
    case 'mesh':
      return 'mesh';
    case 'interactive':
      return runtimeType ? routeForRuntimeType(runtimeType) : 'local-acp';
    default:
      return undefined;
  }
}

/**
 * Serializes route admission per thread and prevents a new admission from
 * switching ownership while the thread still has work in the other mode.
 * Existing request keys are resolved before this guard so idempotent retries
 * keep their original owner even after a rollout flag changes.
 */
export class RouteOwnershipGuard {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RouteOwnershipDependencies) {}

  runExclusive<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.queues.get(threadId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(task);
    this.queues.set(threadId, next);
    return next.finally(() => {
      if (this.queues.get(threadId) === next) this.queues.delete(threadId);
    });
  }

  async assertNewAdmission(
    threadId: string,
    desiredMode: RouteExecutionMode,
    route?: ExecutionRoute,
  ): Promise<void> {
    for (const submission of this.deps.activeSubmissions(threadId)) {
      if (submission.threadId !== threadId) continue;
      const run = await this.deps.coordinator.getRun(submission.runId as RunId);
      const existingMode = runMode(run);
      if (existingMode === desiredMode) continue;
      throw new RouteOwnershipError(
        'EXECUTION_MODE_FLIP_BLOCKED',
        `Cannot start a ${desiredMode} Run for ${threadId} while submission ${submission.id} ` +
        `still owns the route in ${existingMode} mode. Wait for ${submission.runId} to finish.`,
      );
    }
    if (!route || !this.deps.allActiveSubmissions) return;
    for (const submission of this.deps.allActiveSubmissions()) {
      if (submission.threadId === threadId) continue;
      const run = await this.deps.coordinator.getRun(submission.runId as RunId);
      if (routeForRun(run, submission.runtimeType) !== route) continue;
      const existingMode = runMode(run);
      if (existingMode === desiredMode) continue;
      throw new RouteOwnershipError(
        'EXECUTION_MODE_FLIP_BLOCKED',
        `Cannot start a ${desiredMode} Run on route ${route} while submission ` +
        `${submission.id} (${submission.runId}) still owns the route in ${existingMode} mode. ` +
        `Wait for the in-flight Run to finish before switching modes.`,
      );
    }
  }
}

function requiredIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RouteRolloutConfigError(`${label} must be a non-empty identity string.`);
  }
  return value.trim();
}

function requiredPiDurableIdentity(value: unknown, label: string): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RouteRolloutConfigError(`${label} must be a string or safe integer identity.`);
    }
    return String(value);
  }
  return requiredIdentity(value, label);
}

function requirePrefixedIdentity(value: unknown, prefix: string, label: string): string {
  const identity = requiredIdentity(value, label);
  if (!identity.startsWith(prefix)) {
    throw new RouteRolloutConfigError(`${label} must use the ${prefix} identity domain.`);
  }
  return identity;
}

function requireDistinct(left: string, right: string, leftLabel: string, rightLabel: string): void {
  if (left === right) {
    throw new RouteRolloutConfigError(
      `${leftLabel} and ${rightLabel} are different identity domains and must not be substituted.`,
    );
  }
}

export interface AutomationRunIdentityLink {
  readonly route: 'automation' | 'scheduler';
  readonly outerRunId: string;
  readonly coreRunId: string;
  readonly requestId: string;
  readonly automationId: string;
  readonly workspaceId: string;
}

export function mapAutomationRunIdentity(input: {
  readonly automation: Pick<AutomationRun, 'automationId'> & { readonly workspaceId?: string };
  readonly automationRunId: string;
  readonly acpRunId: string;
  readonly requestId?: string;
  readonly route?: 'automation' | 'scheduler';
}): AutomationRunIdentityLink {
  const outerRunId = requirePrefixedIdentity(input.automationRunId, 'automation-run:', 'automationRunId');
  const coreRunId = requirePrefixedIdentity(input.acpRunId, 'run:', 'acpRunId');
  requireDistinct(outerRunId, coreRunId, 'automationRunId', 'acpRunId');
  const automationId = requiredIdentity(input.automation.automationId, 'automationId');
  return Object.freeze({
    route: input.route ?? 'automation',
    outerRunId,
    coreRunId,
    requestId: input.requestId ?? `automation:${outerRunId}`,
    automationId,
    workspaceId: input.automation.workspaceId ?? '',
  });
}

export interface ScheduledJobRunIdentityLink {
  readonly route: 'scheduler';
  readonly outerRunId: string;
  readonly coreRunId: string;
  readonly jobId: string;
  readonly requestId: string;
}

export function mapScheduledJobRunIdentity(input: {
  readonly scheduledRun: Pick<ScheduledJobRun, 'id' | 'jobId' | 'runId'>;
  readonly requestId?: string;
}): ScheduledJobRunIdentityLink {
  const outerRunId = requirePrefixedIdentity(input.scheduledRun.id, 'jobrun:', 'scheduledJobRun.id');
  const coreRunId = requirePrefixedIdentity(input.scheduledRun.runId, 'run:', 'scheduledJobRun.runId');
  requireDistinct(outerRunId, coreRunId, 'scheduledJobRun.id', 'scheduledJobRun.runId');
  return Object.freeze({
    route: 'scheduler',
    outerRunId,
    coreRunId,
    jobId: requiredIdentity(input.scheduledRun.jobId, 'scheduledJobRun.jobId'),
    requestId: input.requestId ?? `scheduler:${outerRunId}`,
  });
}

export interface ButlerExecutionIdentityLink {
  readonly route: 'butler';
  readonly taskId: string;
  readonly delegationId: string;
  readonly operationId: string;
  readonly runId: string;
  readonly requestId: string;
}

export function mapButlerExecutionIdentity(input: {
  readonly taskId: string;
  readonly delegationId: string;
  readonly operationId: string;
  readonly runId: string;
  readonly requestId?: string;
}): ButlerExecutionIdentityLink {
  const operationId = requirePrefixedIdentity(input.operationId, 'butler-operation:', 'butler operationId');
  const runId = requirePrefixedIdentity(input.runId, 'run:', 'butler runId');
  requireDistinct(operationId, runId, 'butler operationId', 'butler runId');
  return Object.freeze({
    route: 'butler',
    taskId: requirePrefixedIdentity(input.taskId, 'butler-task:', 'butler taskId'),
    delegationId: requirePrefixedIdentity(input.delegationId, 'butler-delegation:', 'butler delegationId'),
    operationId,
    runId,
    requestId: input.requestId ?? `butler:worker:${operationId}`,
  });
}

export interface PiDurableExecutionIdentityLink {
  readonly route: 'pi-durable';
  readonly coreRunId: string;
  readonly coreSubmissionId: string;
  readonly conversationId: string;
  readonly durableSubmissionId: string;
  readonly status: DurableResult['status'];
}

export function mapPiDurableExecutionIdentity(input: {
  readonly coreRunId: string;
  readonly coreSubmissionId: string;
  readonly result: DurableResult;
}): PiDurableExecutionIdentityLink {
  const coreRunId = requirePrefixedIdentity(input.coreRunId, 'run:', 'coreRunId');
  const coreSubmissionId = requirePrefixedIdentity(input.coreSubmissionId, 'submission:', 'coreSubmissionId');
  const durableSubmissionId = requiredPiDurableIdentity(input.result.durableSubmissionId, 'durableSubmissionId');
  requireDistinct(coreSubmissionId, durableSubmissionId, 'coreSubmissionId', 'durableSubmissionId');
  return Object.freeze({
    route: 'pi-durable',
    coreRunId,
    coreSubmissionId,
    conversationId: requiredPiDurableIdentity(input.result.conversationId, 'conversationId'),
    durableSubmissionId,
    status: input.result.status,
  });
}

export interface MeshOperationIdentityLink {
  readonly route: 'mesh';
  readonly nodeId: string;
  readonly operationId: string;
  readonly executionId: string;
  readonly lookupSupported: boolean;
}

export function mapMeshOperationIdentity(input: {
  readonly execution: Pick<MeshExecution, 'id' | 'nodeId' | 'operationId' | 'receiptSupportedAtDispatch'>;
  readonly operationId?: string;
}): MeshOperationIdentityLink {
  const executionId = requiredIdentity(input.execution.id, 'mesh execution id');
  if (!executionId.startsWith('mesh-request:')) {
    throw new RouteRolloutConfigError('Mesh execution id must use the mesh-request:<uuid> domain.');
  }
  const operationId = requiredIdentity(input.operationId ?? input.execution.operationId, 'mesh operationId');
  if (!operationId.startsWith('mesh-operation:')) {
    throw new RouteRolloutConfigError('Mesh operation id must use the mesh-operation:<uuid> domain.');
  }
  if (input.execution.operationId && input.execution.operationId !== operationId) {
    throw new RouteRolloutConfigError('Mesh execution operationId does not match the requested operation.');
  }
  requireDistinct(operationId, executionId, 'mesh operationId', 'mesh execution id');
  return Object.freeze({
    route: 'mesh',
    nodeId: requiredIdentity(input.execution.nodeId, 'mesh nodeId'),
    operationId,
    executionId,
    lookupSupported: input.execution.receiptSupportedAtDispatch === true,
  });
}

export interface ExternalRunIdentityLink {
  readonly route: 'external';
  readonly externalProjectId: string;
  readonly externalThreadId: string;
  readonly runId: string;
  readonly requestId?: string;
}

export function mapExternalRunIdentity(input: {
  readonly externalProjectId: string;
  readonly externalThreadId: string;
  readonly runId: string;
  readonly requestId?: string;
}): ExternalRunIdentityLink {
  const runId = requirePrefixedIdentity(input.runId, 'run:', 'external runId');
  requireDistinct(runId, requiredIdentity(input.externalThreadId, 'externalThreadId'), 'external runId', 'externalThreadId');
  return Object.freeze({
    route: 'external',
    externalProjectId: requiredIdentity(input.externalProjectId, 'externalProjectId'),
    externalThreadId: input.externalThreadId,
    runId,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  });
}

export interface LocalAcpRunIdentityLink {
  readonly route: 'local-acp';
  readonly runId: string;
  readonly submissionId: string;
  readonly requestId: string;
  readonly operationKind: string;
}

export function mapLocalAcpRunIdentity(input: {
  readonly runId: string;
  readonly submissionId: string;
  readonly requestId: string;
  readonly operationKind: string;
}): LocalAcpRunIdentityLink {
  const runId = requirePrefixedIdentity(input.runId, 'run:', 'local ACP runId');
  const submissionId = requirePrefixedIdentity(input.submissionId, 'submission:', 'local ACP submissionId');
  const requestId = requiredIdentity(input.requestId, 'local ACP requestId');
  requireDistinct(runId, submissionId, 'local ACP runId', 'local ACP submissionId');
  requireDistinct(runId, requestId, 'local ACP runId', 'local ACP requestId');
  requireDistinct(submissionId, requestId, 'local ACP submissionId', 'local ACP requestId');
  return Object.freeze({
    route: 'local-acp',
    runId,
    submissionId,
    requestId,
    operationKind: requiredIdentity(input.operationKind, 'local ACP operationKind'),
  });
}

export interface ObservedRouteOperation {
  readonly route: 'mesh' | 'local-acp';
  readonly observationMode: 'observed';
  readonly toolReplaySafe: false;
  readonly operationId: string;
  readonly operationKey: string;
  readonly state: string;
  readonly executionId?: string;
  readonly providerIdentity?: string;
  readonly canonicalInputDigest: string;
  readonly lookupSupported: boolean;
  readonly cancelSupport: 'lookup_only' | 'request_only' | 'none';
  readonly evidence?: Record<string, unknown>;
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function meshOperationState(execution: Pick<MeshExecution, 'status' | 'recovery'>): string {
  const recovery = execution.recovery?.state;
  if (recovery === 'completed') return 'completed';
  if (recovery === 'failed') return 'failed';
  if (recovery === 'unknown' || recovery === 'expired' || recovery === 'unsupported') {
    return 'needs_reconciliation';
  }
  if (execution.status === 'completed' || execution.status === 'failed' || execution.status === 'running') {
    return execution.status;
  }
  return 'needs_reconciliation';
}

export function projectObservedMeshOperation(input: {
  readonly execution: MeshExecution;
  readonly operationId?: string;
}): ObservedRouteOperation {
  const identity = mapMeshOperationIdentity({
    execution: input.execution,
    ...(input.operationId ? { operationId: input.operationId } : {}),
  });
  const state = meshOperationState(input.execution);
  const recovery = input.execution.recovery;
  return Object.freeze({
    route: 'mesh',
    observationMode: 'observed',
    toolReplaySafe: false,
    operationId: identity.operationId,
    operationKey: identity.operationId,
    state,
    executionId: identity.executionId,
    providerIdentity: `mesh-node:${identity.nodeId}`,
    canonicalInputDigest: sha256Canonical({
      nodeId: identity.nodeId,
      capability: input.execution.capability,
      args: input.execution.args,
    }),
    lookupSupported: identity.lookupSupported,
    cancelSupport: 'request_only',
    ...(recovery
      ? {
          evidence: {
            meshRecoveryState: recovery.state,
            observedAt: recovery.observedAt,
            ...(recovery.error ? { error: recovery.error } : {}),
          },
        }
      : {}),
  });
}

export function projectObservedAcpOperation(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly runId?: string;
  readonly attemptEpoch?: number;
}): ObservedRouteOperation {
  const callId = requiredIdentity(input.callId, 'ACP tool callId');
  const runId = input.runId === undefined
    ? undefined
    : requiredIdentity(input.runId, 'ACP Run ID');
  const runScope = runId === undefined
    ? ''
    : `${createHash('sha256').update(runId).digest('hex').slice(0, 16)}:`;
  return Object.freeze({
    route: 'local-acp',
    observationMode: 'observed',
    toolReplaySafe: false,
    operationId: `acp-observed:${runScope}${callId}`,
    operationKey: `acp:${callId}`,
    state: 'observed',
    canonicalInputDigest: sha256Canonical({
      ...(runId !== undefined ? { runId } : {}),
      toolName: requiredIdentity(input.toolName, 'ACP toolName'),
      callId,
      ...(input.attemptEpoch !== undefined ? { attemptEpoch: input.attemptEpoch } : {}),
    }),
    lookupSupported: false,
    cancelSupport: 'none',
  });
}
