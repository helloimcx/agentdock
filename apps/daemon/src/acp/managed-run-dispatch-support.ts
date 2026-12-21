import { createHash } from 'node:crypto';
import type {
  ApprovalRequest,
  ContextProjection,
  ContextProjectionOmission,
  ContextProjectionSource,
  ContextProjectionToolStatus,
  RunRelationship,
  ToolOperation,
  UsageReservation,
} from '@cc/superai-contracts';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import {
  asRunId,
  canonicalJson,
  isTerminalRunLifecycle,
  type RunFence,
} from '../execution/run-contracts.js';
import { normalizeThreadMessageInput, type ThreadMessageInput } from './local-core-acp-content.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { ThreadSubmission } from './store/submission-store.js';

export const LIVE_CONTEXT_PROJECTION_TOKEN_BUDGET = 6_000;
const LIVE_THREAD_HISTORY_PAGE_SIZE = 200;
const LIVE_THREAD_HISTORY_MAX_PAGES = 5;
const LIVE_OPERATION_LIMIT = 100;
const LIVE_APPROVAL_LIMIT = 100;
const RUN_USAGE_EVENT_LIMIT = 500;
const TERMINAL_OPERATION_STATES = new Set<ToolOperation['state']>([
  'completed',
  'failed',
  'canceled',
  'rejected',
]);

export type ManagedChildOutcome = 'completed' | 'failed' | 'canceled';

interface CollectedContextSources {
  readonly sources: readonly ContextProjectionSource[];
  readonly sourceOmissions: readonly ContextProjectionOmission[];
  readonly sourceStartSeq: number;
  readonly sourceEndSeq: number;
  readonly headEventId?: string;
  readonly headSeq: number;
}

interface ManagedDispatchContext {
  readonly store: LocalCoreAcpStore;
  readonly submission: ThreadSubmission;
  readonly config: LocalCoreProjectConfig;
  readonly fence: RunFence;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function managedPromptUsageRequestKey(runId: string): string {
  return `usage:managed-run:${sha256(runId).slice(0, 32)}:prompt`;
}

export function estimateManagedPromptTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}

function submissionPromptText(submission: ThreadSubmission): string {
  const payload = submission.payload;
  if (!payload || typeof payload !== 'object') return '';
  const record = payload as Record<string, unknown>;
  const input = record.input ?? record.prompt;
  if (typeof input === 'string') return normalizeThreadMessageInput(input).displayText;
  if (input && typeof input === 'object') {
    return normalizeThreadMessageInput(input as ThreadMessageInput).displayText;
  }
  return '';
}

function modelAdapterVersion(config: LocalCoreProjectConfig): string {
  const agentType = config.agentType?.trim() || 'unknown-agent';
  const model = config.model?.trim() || 'unspecified-model';
  return `adapter:${agentType}:${model}`;
}

export function capabilityGeneration(store: LocalCoreAcpStore): string {
  const digests = [...store.operations.registry.list()]
    .map((capability) => capability.policyDigest)
    .sort();
  return `registry:sha256:${sha256(canonicalJson(digests))}`;
}

export function policyGeneration(store: LocalCoreAcpStore, workspaceId: string): string {
  const settings = store.getWorkspaceSecuritySettings(workspaceId);
  return `workspace-policy:sha256:${sha256(canonicalJson({
    permissions: settings.permissions,
    allowPaths: settings.allowPaths,
    denyPaths: settings.denyPaths,
  }))}`;
}

function approvalSourceContent(approval: ApprovalRequest): string {
  return [
    `status: ${approval.status}`,
    `kind: ${approval.kind}`,
    `title: ${approval.title}`,
    `requestedAction: ${approval.requestedAction}`,
    approval.description ? `description: ${approval.description}` : '',
    approval.resolution ? `resolution: ${approval.resolution}` : '',
  ].filter(Boolean).join('\n');
}

function operationToolName(operation: ToolOperation): string {
  return operation.capabilityId ?? operation.providerIdentity ?? operation.operationKey;
}

function operationToolStatus(state: ToolOperation['state']): ContextProjectionToolStatus {
  if (state === 'running') return 'running';
  if (state === 'unknown' || state === 'needs_reconciliation') return 'unknown';
  if (state === 'completed') return 'completed';
  if (state === 'failed') return 'failed';
  if (state === 'canceled' || state === 'rejected') return 'canceled';
  return 'open';
}

function handoffSummaryContent(handoff: {
  readonly summary: string;
  readonly decisions: readonly string[];
  readonly openQuestions: readonly string[];
  readonly nextSteps: readonly string[];
  readonly artifacts: readonly string[];
  readonly toolSummary?: Record<string, unknown>;
}): string {
  const toolSummary = handoff.toolSummary && Object.keys(handoff.toolSummary).length > 0
    ? JSON.stringify(handoff.toolSummary)
    : '';
  return [
    handoff.summary.trim(),
    handoff.decisions.length > 0 ? `Decisions:\n- ${handoff.decisions.join('\n- ')}` : '',
    handoff.openQuestions.length > 0 ? `Open questions:\n- ${handoff.openQuestions.join('\n- ')}` : '',
    handoff.nextSteps.length > 0 ? `Next steps:\n- ${handoff.nextSteps.join('\n- ')}` : '',
    handoff.artifacts.length > 0 ? `Artifacts:\n- ${handoff.artifacts.join('\n- ')}` : '',
    toolSummary ? `Tool summary: ${toolSummary}` : '',
  ].filter(Boolean).join('\n\n');
}

function appendApprovalSources(
  sources: ContextProjectionSource[],
  approvals: readonly ApprovalRequest[],
  nextSeq: () => number,
): void {
  for (const approval of approvals) {
    sources.push({
      id: `run-approval:${approval.approvalId}`,
      seq: nextSeq(),
      kind: 'approval',
      content: approvalSourceContent(approval),
    });
  }
}

function appendOperationSources(
  sources: ContextProjectionSource[],
  operations: readonly ToolOperation[],
  nextSeq: () => number,
): void {
  for (const operation of operations) {
    const toolName = operationToolName(operation);
    const status = operationToolStatus(operation.state);
    if (status === 'completed' && operation.resultRef?.trim()) {
      const toolCallId = `operation:${operation.id}`;
      sources.push({
        id: `run-operation-call:${operation.id}`,
        seq: nextSeq(),
        kind: 'tool_call',
        content: `${toolName} (${operation.observationMode}) completed.`,
        toolCallId,
        toolName,
        operationId: operation.id,
        status,
      });
      sources.push({
        id: `run-operation-result:${operation.id}`,
        seq: nextSeq(),
        kind: 'tool_result',
        content: `resultRef: ${operation.resultRef}`,
        toolCallId,
      });
      continue;
    }
    sources.push({
      id: `run-operation:${operation.id}`,
      seq: nextSeq(),
      kind: 'open_operation',
      content: `${toolName} (${operation.observationMode}) is ${operation.state}.`,
      toolName,
      operationId: operation.id,
      status,
    });
  }
}

function rangeFromSources(
  sources: readonly ContextProjectionSource[],
  sourceOmissions: readonly ContextProjectionOmission[],
  headSeq: number,
): Pick<CollectedContextSources, 'sourceStartSeq' | 'sourceEndSeq'> {
  const sequences = [
    ...sources.map((source) => source.seq),
    ...sourceOmissions.flatMap((entry) => entry.seq === undefined ? [] : [entry.seq]),
  ];
  if (sequences.length === 0) {
    return { sourceStartSeq: 0, sourceEndSeq: Math.max(0, headSeq) };
  }
  return {
    sourceStartSeq: Math.min(headSeq, ...sequences),
    sourceEndSeq: Math.max(headSeq, ...sequences),
  };
}

type ThreadMessage = ReturnType<LocalCoreAcpStore['getThread']>['messages'][number];

interface ThreadMessageWindow {
  readonly messages: readonly ThreadMessage[];
  readonly sourceOmissions: readonly ContextProjectionOmission[];
  readonly messageMaxSeq: number;
  readonly promptCommitted: boolean;
}

function readThreadMessageWindow(
  store: LocalCoreAcpStore,
  submission: ThreadSubmission,
): ThreadMessageWindow {
  const messages: ThreadMessage[] = [];
  const sourceOmissions: ContextProjectionOmission[] = [];
  let beforeSeq: number | undefined;
  let hasMore = false;
  let oldestLoadedSeq: number | undefined;
  let promptCommitted = false;
  for (let page = 0; page < LIVE_THREAD_HISTORY_MAX_PAGES; page += 1) {
    const detail = store.getThread(
      submission.threadId,
      [],
      beforeSeq === undefined
        ? { limit: LIVE_THREAD_HISTORY_PAGE_SIZE }
        : { limit: LIVE_THREAD_HISTORY_PAGE_SIZE, beforeSeq },
    );
    for (const message of detail.messages) {
      if (submission.messageId && message.id === submission.messageId) {
        promptCommitted = true;
      }
      messages.push(message);
    }
    hasMore = Boolean(detail.hasMore);
    oldestLoadedSeq = detail.firstSeq;
    if (!hasMore || detail.firstSeq === undefined) break;
    beforeSeq = detail.firstSeq;
  }
  if (hasMore) {
    sourceOmissions.push({
      sourceId: 'thread-history-window',
      ...(oldestLoadedSeq === undefined ? {} : { seq: Math.max(0, oldestLoadedSeq - 1) }),
      reason: 'context_window_truncated',
    });
  }
  const messageMaxSeq = messages.reduce(
    (max, message) => Math.max(max, message.seq ?? 0),
    0,
  );
  return { messages, sourceOmissions, messageMaxSeq, promptCommitted };
}

function collectMessageSources(
  messages: readonly ThreadMessage[],
  submission: ThreadSubmission,
  promptCommitted: boolean,
  workspaceId: string,
  nextSeq: () => number,
): ContextProjectionSource[] {
  const sources: ContextProjectionSource[] = [];
  for (const message of [...messages].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))) {
    if (!message.content.trim()) continue;
    if (message.role === 'assistant' && message.kind !== 'final') continue;
    sources.push({
      id: `committed-message:${message.id}`,
      seq: message.seq ?? nextSeq(),
      kind: message.role === 'user' && message.kind === 'final' ? 'constraint' : 'message',
      content: message.content,
      workspaceId,
    });
  }
  if (!promptCommitted) {
    const prompt = submissionPromptText(submission);
    if (prompt.trim()) {
      sources.push({
        id: `submission-prompt:${submission.id}`,
        seq: nextSeq(),
        kind: 'constraint',
        content: prompt,
        workspaceId,
      });
    }
  }
  return sources;
}

function operationSourceIds(operation: ToolOperation): readonly string[] {
  if (operationToolStatus(operation.state) === 'completed' && operation.resultRef?.trim()) {
    return [
      `run-operation-call:${operation.id}`,
      `run-operation-result:${operation.id}`,
    ];
  }
  return [`run-operation:${operation.id}`];
}

async function collectRunHead(
  store: LocalCoreAcpStore,
  runId: ReturnType<typeof asRunId>,
): Promise<{ readonly headSeq: number; readonly headEventId?: string }> {
  const snapshot = await store.runCoordinator.getSnapshot(runId);
  const headSeq = snapshot?.lastEventSeq ?? 0;
  if (headSeq <= 0) return { headSeq };
  const tail = await store.runCoordinator.readEvents({
    runId,
    afterSeq: Math.max(0, headSeq - 1),
    limit: 1,
  });
  if (!tail || tail.resyncRequired) return { headSeq };
  const headEventId = tail.events.find((event) => event.seq === headSeq)?.id;
  return {
    headSeq,
    ...(headEventId ? { headEventId } : {}),
  };
}

function pendingHandoffSource(
  store: LocalCoreAcpStore,
  threadId: string,
  workspaceId: string,
  nextSeq: () => number,
): ContextProjectionSource | undefined {
  const handoff = store.sessionHandoffs.getPendingHandoff(threadId);
  if (!handoff) return undefined;
  const content = handoffSummaryContent(handoff);
  if (!content.trim()) return undefined;
  return {
    id: `handoff-summary:${handoff.id}`,
    seq: nextSeq(),
    kind: 'summary',
    content,
    workspaceId,
  };
}

async function collectContextSources(
  store: LocalCoreAcpStore,
  submission: ThreadSubmission,
  workspaceId: string,
): Promise<CollectedContextSources> {
  const runId = asRunId(submission.runId);
  const { headSeq, headEventId } = await collectRunHead(store, runId);
  const messageWindow = readThreadMessageWindow(store, submission);
  const sourceOmissions: ContextProjectionOmission[] = [...messageWindow.sourceOmissions];
  let nextSeqValue = messageWindow.messageMaxSeq + 1;
  const nextSeq = () => {
    const value = nextSeqValue;
    nextSeqValue += 1;
    return value;
  };
  const sources = collectMessageSources(
    messageWindow.messages,
    submission,
    messageWindow.promptCommitted,
    workspaceId,
    nextSeq,
  );
  const approvals = store.listRunApprovals(submission.threadId, submission.runId);
  const omittedApprovalCount = Math.max(0, approvals.length - LIVE_APPROVAL_LIMIT);
  for (const approval of approvals.slice(0, omittedApprovalCount)) {
    sourceOmissions.push({
      sourceId: `run-approval:${approval.approvalId}`,
      reason: 'context_window_truncated',
    });
  }
  appendApprovalSources(
    sources,
    approvals.slice(omittedApprovalCount),
    nextSeq,
  );
  const allOperations = [...await store.operations.listOperations(submission.runId)]
    .sort((left, right) => (
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
    ));
  const terminalOperations = allOperations.filter((operation) => (
    TERMINAL_OPERATION_STATES.has(operation.state)
  ));
  const omittedTerminalCount = Math.max(0, terminalOperations.length - LIVE_OPERATION_LIMIT);
  for (const operation of terminalOperations.slice(0, omittedTerminalCount)) {
    for (const sourceId of operationSourceIds(operation)) {
      sourceOmissions.push({ sourceId, reason: 'context_window_truncated' });
    }
  }
  const retainedOperationIds = new Set([
    ...allOperations
      .filter((operation) => !TERMINAL_OPERATION_STATES.has(operation.state))
      .map((operation) => operation.id),
    ...terminalOperations.slice(omittedTerminalCount).map((operation) => operation.id),
  ]);
  const operations = allOperations.filter((operation) => retainedOperationIds.has(operation.id));
  appendOperationSources(sources, operations, nextSeq);
  const handoff = pendingHandoffSource(store, submission.threadId, workspaceId, nextSeq);
  if (handoff) sources.push(handoff);
  return {
    sources,
    sourceOmissions,
    ...rangeFromSources(sources, sourceOmissions, headSeq),
    ...(headEventId ? { headEventId } : {}),
    headSeq,
  };
}

export async function prepareManagedRunDispatch(
  input: ManagedDispatchContext,
): Promise<{ readonly projection: ContextProjection; readonly reservation: UsageReservation }> {
  const row = input.store.getThreadRow(input.submission.threadId);
  if (!row) throw new Error(`Thread not found: ${input.submission.threadId}`);
  const run = await input.store.runCoordinator.getRun(asRunId(input.submission.runId));
  const workspace = input.store.getWorkspaceRegistryEntry(row.workspace_id);
  if (!workspace?.path) {
    throw new Error(`Workspace root is unavailable for context projection: ${row.workspace_id}`);
  }
  const workspaceVersion = await input.store.evidence.captureWorkspaceVersion({
    workspaceId: row.workspace_id,
    rootPath: workspace.path,
    source: 'managed-context-projection',
    runId: asRunId(input.submission.runId),
    threadId: input.submission.threadId,
  });
  const collected = await collectContextSources(
    input.store,
    input.submission,
    row.workspace_id,
  );
  const projection = input.store.contextProjection.persist({
    runId: asRunId(input.submission.runId),
    attemptId: input.fence.attemptId,
    ...collected,
    modelAdapterVersion: modelAdapterVersion(input.config),
    capabilityGeneration: capabilityGeneration(input.store),
    policyGeneration: policyGeneration(input.store, row.workspace_id),
    tokenBudget: LIVE_CONTEXT_PROJECTION_TOKEN_BUDGET,
    workspaceVersionId: workspaceVersion.id,
    ...(run?.principalId ? { principalId: run.principalId } : {}),
    workspaceId: row.workspace_id,
    authorizedCapabilities: [],
    fence: input.fence,
  });
  const prompt = submissionPromptText(input.submission);
  const reserved = input.store.usageReservations.reserve({
    fence: input.fence,
    requestKey: managedPromptUsageRequestKey(input.submission.runId),
    unit: 'tokens',
    reservedUnits: estimateManagedPromptTokens(prompt),
  });
  return { projection, reservation: reserved.reservation };
}

function knownRunUsage(
  store: LocalCoreAcpStore,
  runId: string,
): { readonly tokens: number; readonly costUsd: number } | undefined {
  const page = store.cost.listCostEvents({ runId, limit: RUN_USAGE_EVENT_LIMIT });
  if (page.events.length === 0 || page.total > page.events.length) return undefined;
  let tokens = 0;
  let costUsd = 0;
  for (const event of page.events) {
    if (
      !Number.isFinite(event.tokensTotal)
      || event.tokensTotal < 0
      || !Number.isFinite(event.costUsd)
      || event.costUsd < 0
    ) {
      return undefined;
    }
    tokens += event.tokensTotal;
    costUsd += event.costUsd;
  }
  return {
    tokens,
    costUsd: Math.round(costUsd * 1_000_000_000_000) / 1_000_000_000_000,
  };
}

export async function settleManagedRunKnownUsage(input: {
  readonly store: LocalCoreAcpStore;
  readonly runId: string;
  readonly fence: RunFence;
}): Promise<UsageReservation | undefined> {
  const requestKey = managedPromptUsageRequestKey(input.runId);
  const existing = input.store.usageReservations.get(requestKey);
  if (!existing || existing.state !== 'pending') return existing;
  const run = await input.store.runCoordinator.getRun(asRunId(input.runId));
  if (!run || isTerminalRunLifecycle(run.lifecycleState)) return existing;
  const usage = knownRunUsage(input.store, input.runId);
  if (!usage) return existing;
  return input.store.usageReservations.settleKnown({
    fence: input.fence,
    requestKey,
    unit: 'tokens',
    units: usage.tokens,
    amount: usage.costUsd,
  });
}

function childOutcome(lifecycle: string): ManagedChildOutcome | undefined {
  if (lifecycle === 'completed') return 'completed';
  if (lifecycle === 'failed') return 'failed';
  if (lifecycle === 'canceled' || lifecycle === 'interrupted') return 'canceled';
  return undefined;
}

function describeError(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return code ? `${code}: ${message}` : message;
}

export async function settleManagedChildRelationship(input: {
  readonly store: LocalCoreAcpStore;
  readonly runId: string;
  readonly reason: string;
  readonly log?: (message: string) => void;
}): Promise<{
  readonly attempted: boolean;
  readonly relationship?: RunRelationship;
  readonly parentResumed: boolean;
  readonly parentRunId?: string;
  readonly error?: unknown;
}> {
  const childRunId = asRunId(input.runId);
  const existing = input.store.runOrchestrator.getByChild(childRunId);
  if (!existing) return { attempted: false, parentResumed: false };
  const run = await input.store.runCoordinator.getRun(childRunId);
  const outcome = run ? childOutcome(run.lifecycleState) : undefined;
  if (!outcome) {
    return {
      attempted: false,
      relationship: existing,
      parentResumed: false,
      parentRunId: existing.parentRunId,
    };
  }
  try {
    const settled = await input.store.runOrchestrator.settleChild({
      childRunId,
      outcome,
      reason: input.reason,
    });
    return {
      attempted: true,
      relationship: settled.relationship,
      parentResumed: settled.parentResumed,
      parentRunId: settled.relationship.parentRunId,
    };
  } catch (error) {
    input.log?.(`Managed child relationship settlement failed for ${input.runId}: ${describeError(error)}`);
    return {
      attempted: true,
      relationship: existing,
      parentResumed: false,
      parentRunId: existing.parentRunId,
      error,
    };
  }
}
