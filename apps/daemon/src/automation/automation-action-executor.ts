import { DeliveryOutboxService } from './delivery-outbox-service.js';
import { channelPlatformKey, extractChannelInstanceId } from '../channel/shared/channel-keys.js';
import type { DeliveryIntent } from '@cc/superai-contracts';
import type { AutomationDefinition, AutomationEvaluation, AutomationRun } from '@cc/superai-contracts';
import type { ChannelRuntime } from '@cc/plugin-sdk';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { RunFinalResult } from '../acp/store/submission-store.js';
import type { WorkspaceRouter } from '../router/workspace-router.js';
import type { CostService } from '../cost/cost-service.js';
import { BACKGROUND_AGENT_EXECUTION_TIMEOUT_MS } from '../agents/shared/execution-timeouts.js';
import { ScheduledBridgeSession, type ScheduledBridgeSessionHandle } from '../scheduler/scheduled-bridge-session.js';
import { buildPlatformRuntimeEnv, getChannelPlatformBase } from '../scheduler/scheduled-job-route.js';
import { waitForRunCompletion } from '../scheduler/run-polling.js';
import { threadExists } from '../scheduler/thread-resolution.js';

// Narrow contract supplied by Core submission admission (kept separate from delivery ownership).


const AUTOMATION_RUN_PERMISSION_MODE = 'bypassPermissions';
const UNSAFE_PROMPT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString']);

export interface AutomationActionExecutionInput {
  automation: AutomationDefinition;
  automationRunId?: string;
  evaluation: AutomationEvaluation;
  promptVariables: Record<string, unknown>;
}

import type { AutomationDecisionRecord } from '@cc/superai-contracts';
import {
  composeDeepAnalysisPrompt,
  extractDecisionRecord,
  composeRetrospectivePrompt,
  extractRetrospectiveReflection,
} from './decision-workflow.js';
import { DecisionLogService } from './decision-log-service.js';

export interface AutomationActionExecutionResult {
  threadId: string;
  acpRunId: string;
  replyText?: string;
  deliveryMode?: 'thread-only' | 'bridge-stream' | 'final-message';
  deliveryIntent?: DeliveryIntent;
  deliveryStatus?: 'succeeded' | 'failed' | 'pending';
  deliveryError?: string;
  lastBridgeEventAt?: string;
  settleBridge?: (outcome: { status: 'succeeded' | 'failed'; error?: string }) => Promise<void>;
  closeBridge?: () => Promise<void>;
  decision?: AutomationDecisionRecord;
  retrospectiveOutcome?: {
    accuracy: 'correct' | 'incorrect' | 'neutral';
    realizedOutcome: string;
    reflection: string;
    lessons: string[];
  };
}

interface AutomationCreatorService {
  create: (definition: any) => any;
  emitRun?: (run: AutomationRun) => void;
  reportDiagnostic?: (phase: string, error: unknown) => void;
}

export type AutomationActionExecutorOptions = {
  store: LocalCoreAcpStore;
  getWorkspaceRouter: () => WorkspaceRouter;
  getChannelRuntime: (platform: string) => ChannelRuntime | undefined;
  costService?: CostService;
  decisionLogService?: DecisionLogService;
  getAutomationService?: () => AutomationCreatorService;
};

type RecoveryDestination = NonNullable<ReturnType<LocalCoreAcpStore['deliveries']['destination']>>;
type RecoveryDelivery = ReturnType<LocalCoreAcpStore['deliveries']['forRun']>;

function extractChannelId(route: unknown): string | undefined {
  if (typeof route === 'object' && route && 'channelId' in route) {
    const raw = (route as Record<string, unknown>).channelId;
    return raw ? String(raw) : undefined;
  }
  return undefined;
}

function checkBudgetPreflight(costService: CostService | undefined, automation: AutomationDefinition): void {
  if (!costService) return;
  const preflight = costService.checkBudgetPreflight({
    workspaceId: automation.workspaceId,
    channelId: extractChannelId(automation.delivery.route),
    sourceId: automation.id,
  });
  if (!preflight.allowed) {
    throw new Error(`budget_exceeded: ${preflight.budget?.name || 'budget limit reached'}`);
  }
}

async function resolveExecutionPrompt(
  automation: AutomationDefinition,
  input: AutomationActionExecutionInput,
  decisionService: DecisionLogService,
  workspacePath?: string,
): Promise<string> {
  const basePrompt = renderAutomationPrompt(automation.action.promptTemplate, input.promptVariables);
  if (automation.action.workflowTemplate !== 'deep-analysis') {
    return basePrompt;
  }
  const priorLessons = await decisionService.getPriorLessons(automation.id, automation.workspaceId, workspacePath);
  return composeDeepAnalysisPrompt(basePrompt, input.promptVariables, priorLessons, automation.title);
}

async function openExecutionBridge(
  automation: AutomationDefinition,
  promptVariables: Record<string, unknown>,
  threadId: string,
  workspaceRouter: WorkspaceRouter,
  getChannelRuntime: (platform: string) => ChannelRuntime | undefined,
): Promise<ScheduledBridgeSessionHandle | undefined> {
  if (automation.delivery.platform === 'local') {
    return undefined;
  }
  const channelRuntime = getChannelRuntime(automation.delivery.platform);
  if (!channelRuntime) {
    return undefined;
  }
  const isStock = automation.originKind === 'automation-monitor' && promptVariables.sourceType === 'stock.quote';
  return ScheduledBridgeSession.open({
    target: {
      id: automation.id,
      workspaceId: automation.workspaceId,
      platform: automation.delivery.platform,
      route: automation.delivery.route,
      title: automation.title,
      promptTemplate: automation.action.promptTemplate,
    },
    threadId,
    workspaceRouter,
    getChannelRuntime: () => channelRuntime,
    noticeIcon: isStock ? '📈' : '🔔',
    noticeTitle: automation.title,
    suppressFinalReport: true,
  });
}

function buildDeliveryResult(input: AutomationActionExecutionInput, final: RunFinalResult, runId: string) {
  const { automation } = input;
  const delivery: Pick<AutomationActionExecutionResult, 'deliveryMode' | 'deliveryStatus' | 'deliveryIntent'> = {
    deliveryMode: automation.delivery.platform === 'local' ? 'thread-only' : 'final-message',
    deliveryStatus: automation.delivery.platform === 'local' ? 'succeeded' : 'pending',
  };
  if (input.automationRunId) delivery.deliveryIntent = {
    ownerKind: 'automation', ownerRunId: input.automationRunId,
    workspaceId: automation.workspaceId, platform: automation.delivery.platform, route: automation.delivery.route,
    threadId: final.threadId, acpRunId: runId, sourceMessageId: final.messageId, content: final.content,
  };
  return delivery;
}

async function settleBridgeSafely(
  bridge: Awaited<ReturnType<typeof openExecutionBridge>>,
  outcome: { status: 'succeeded' } | { status: 'failed'; error?: string },
): Promise<void> {
  if (bridge?.settle) {
    await bridge.settle(outcome);
  }
}

function buildExecutionResult(options: {
  input: AutomationActionExecutionInput;
  threadId: string;
  runId: string;
  final: RunFinalResult;
  replyText: string;
  bridge: Awaited<ReturnType<typeof openExecutionBridge>>;
  decision: AutomationDecisionRecord | undefined;
  retrospectiveOutcome: AutomationActionExecutionResult['retrospectiveOutcome'];
}): AutomationActionExecutionResult {
  const { input, threadId, runId, final, replyText, bridge, decision, retrospectiveOutcome } = options;
  return {
    threadId,
    acpRunId: runId,
    replyText,
    ...buildDeliveryResult(input, final, runId),
    lastBridgeEventAt: bridge ? new Date().toISOString() : undefined,
    settleBridge: bridge?.settle ? (outcome) => bridge.settle!(outcome) : undefined,
    closeBridge: bridge?.close ? () => bridge.close() : undefined,
    ...(decision ? { decision } : {}),
    ...(retrospectiveOutcome ? { retrospectiveOutcome } : {}),
  };
}

async function dispatchAndWaitRun(
  options: {
    workspaceRouter: WorkspaceRouter;
    store: LocalCoreAcpStore;
    threadId: string;
    prompt: string;
    automationRunId?: string;
    platform: string;
    route: DeliveryIntent['route'];
    originKind?: AutomationDefinition['originKind'];
    timeoutMs: number;
    onRunAdmitted: (runId: string) => void;
  },
): Promise<{ runId: string; final: RunFinalResult }> {
  const sendResult = await options.workspaceRouter.sendThreadMessage(options.threadId, options.prompt, {
    ...(options.automationRunId ? { requestId: `automation:${options.automationRunId}` } : {}),
    ...(options.automationRunId ? { submissionOwner: { kind: 'automation' as const, id: options.automationRunId } } : {}),
    permissionMode: AUTOMATION_RUN_PERMISSION_MODE,
    runtimeEnv: buildPlatformRuntimeEnv(options.platform, options.route),
    onRunAdmitted: options.onRunAdmitted,
  });
  // Routers that only return the admitted ID still link before waiting.
  options.onRunAdmitted(sendResult.runId);
  const run = await waitForRunCompletion({
    store: options.store,
    runId: sendResult.runId,
    timeoutMs: options.timeoutMs,
    label: options.originKind === 'automation-monitor' ? 'Monitor' : 'Automation',
    interruptRun: (runId) => options.workspaceRouter.interruptRun(runId),
  });
  const final = options.store.getRunFinalResult(sendResult.runId);
  if (!final || final.threadId !== options.threadId) {
    throw new Error(`Final result for the target execution is unavailable (run ${sendResult.runId}, status ${run.status}, thread ${options.threadId}).`);
  }
  return { runId: sendResult.runId, final };
}

export class AutomationActionExecutor {
  readonly deliveryService: DeliveryOutboxService;
  private readonly decisionService: DecisionLogService;

  constructor(private readonly options: AutomationActionExecutorOptions) {
    this.deliveryService = new DeliveryOutboxService(options.store.deliveries, options.getChannelRuntime, (record) => {
      const thread = options.store.getThreadRow(record.threadId);
      if (!thread || thread.workspace_id !== record.workspaceId) {
        return { valid: false, reason: `Execution thread was removed or workspace mismatch (${record.threadId})` };
      }
      if (record.ownerKind === 'automation') {
        const run = options.store.getAutomationRun(record.ownerRunId);
        if (!run) return { valid: false, reason: `Delivery owner run was removed (${record.ownerRunId})` };
        if (!options.store.getAutomation(run.automationId)) return { valid: false, reason: `Delivery owner automation was removed (${run.automationId})` };
      } else {
        const run = options.store.getScheduledJobRun(record.ownerRunId);
        if (!run) return { valid: false, reason: `Delivery owner job run was removed (${record.ownerRunId})` };
        if (!options.store.getScheduledJob(run.jobId)) return { valid: false, reason: `Delivery owner job was removed (${run.jobId})` };
      }
      if (record.platform === 'local') return { valid: true };
      if (!record.route?.channelId) {
        return { valid: false, reason: 'Channel route is invalid: missing destination channelId' };
      }
      const runtime = options.getChannelRuntime(record.platform);
      if (!runtime) {
        return { valid: false, reason: `Channel platform runtime "${record.platform}" is unavailable` };
      }
      return { valid: true };
    });
    this.decisionService = options.decisionLogService ?? new DecisionLogService(options.store);
  }

  /** Restore saved execution links and final answers before interrupted-run cleanup; never re-prompt an Agent. */
  recoverCompletedExecutions(): void {
    for (const automation of this.options.store.listAutomations()) {
      for (const run of this.options.store.listAutomationRuns(automation.id)) this.recoverAutomationExecution(automation, run);
    }
  }

  private recoverAutomationExecution(automation: AutomationDefinition, run: AutomationRun): void {
    const target = this.resolveRecoveryTarget(automation, run);
    if (!target) return;
    const acpRunId = this.resolveOwnerBoundRunId(run, target.destination, target.delivery);
    if (!acpRunId) return;
    if (!run.acpRunId) {
      const restored = this.options.store.updateAutomationRun(run.id, { threadId: target.destination.threadId, acpRunId });
      this.options.getAutomationService?.().emitRun?.(restored);
    }
    if (target.delivery) return;
    const final = this.options.store.getRunFinalResult(acpRunId);
    if (!final || final.threadId !== target.destination.threadId) return;
    this.options.store.deliveries.enqueue({
      ownerKind: 'automation', ownerRunId: run.id, workspaceId: target.destination.workspaceId,
      platform: target.destination.platform, route: target.destination.route,
      threadId: final.threadId, acpRunId, sourceMessageId: final.messageId, content: final.content,
    }, () => this.options.store.updateAutomationRun(run.id, {
      status: 'succeeded', threadId: final.threadId, acpRunId,
      finishedAt: new Date().toISOString(), deliveryStatus: 'pending',
    }));
  }

  private resolveRecoveryTarget(automation: AutomationDefinition, run: AutomationRun): { destination: RecoveryDestination; delivery: RecoveryDelivery } | undefined {
    if (!['queued', 'running'].includes(run.status)) return undefined;
    const destination = this.options.store.deliveries.destination(run.id);
    if (!destination || destination.workspaceId !== automation.workspaceId) return undefined;
    const thread = this.options.store.getThreadRow(destination.threadId);
    if (!thread || thread.workspace_id !== automation.workspaceId) return undefined;
    const delivery = this.options.store.deliveries.forRun(run.id, 'automation');
    if (delivery && (delivery.workspaceId !== automation.workspaceId || delivery.threadId !== destination.threadId)) return undefined;
    return { destination, delivery };
  }

  private resolveOwnerBoundRunId(run: AutomationRun, destination: RecoveryDestination, delivery: RecoveryDelivery): string | undefined {
    const submissions = this.options.store.submissions.byOwner({ kind: 'automation', id: run.id })
      .filter((submission) => submission.threadId === destination.threadId && submission.operationKind === 'message');
    if (submissions.length > 1) return undefined;
    if (submissions[0] && submissions[0].requestId !== `automation:${run.id}`) return undefined;
    const persistedRunIds = [run.acpRunId, submissions[0]?.runId, delivery?.acpRunId].filter((id): id is string => Boolean(id));
    if (new Set(persistedRunIds).size > 1) return undefined;
    return persistedRunIds[0];
  }

  async execute(
    input: AutomationActionExecutionInput,
    timeoutMs = BACKGROUND_AGENT_EXECUTION_TIMEOUT_MS,
  ): Promise<AutomationActionExecutionResult> {
    const { automation } = input;
    checkBudgetPreflight(this.options.costService, automation);

    const workspaceRouter = this.options.getWorkspaceRouter();
    const threadId = await this.resolveThread(automation);
    rememberDeliveryDestination(this.options.store, input, automation, threadId);
    const workspacePath = this.options.store.getWorkspaceRegistryEntry?.(automation.workspaceId)?.path;

    const isDeepAnalysis = automation.action.workflowTemplate === 'deep-analysis';
    const prompt = await resolveExecutionPrompt(automation, input, this.decisionService, workspacePath);

    const bridge = await openExecutionBridge(
      automation,
      input.promptVariables,
      threadId,
      workspaceRouter,
      this.options.getChannelRuntime,
    );
    let runSuccess = false;
    try {
      const { runId, final } = await dispatchAndWaitRun({
        workspaceRouter,
        store: this.options.store,
        threadId,
        prompt,
        automationRunId: input.automationRunId,
        platform: automation.delivery.platform,
        route: automation.delivery.route,
        originKind: automation.originKind,
        timeoutMs,
        onRunAdmitted: createRunAdmissionHandler(this.options, input, automation, bridge, threadId),
      });
      const replyText = final.content;

      const { decision, retrospectiveOutcome } = await processPostRunDecision({
        automation,
        replyText,
        runId,
        threadId,
        dataSnapshot: input.promptVariables,
        decisionService: this.decisionService,
        workspacePath,
        isDeepAnalysis,
        getAutomationService: this.options.getAutomationService,
      });

      runSuccess = true;
      return buildExecutionResult({ input, threadId, runId, final, replyText, bridge, decision, retrospectiveOutcome });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      await settleBridgeSafely(bridge, { status: 'failed', error: errorMsg });
      throw error;
    } finally {
      if (!runSuccess) {
        await bridge?.close();
      }
    }
  }

  private async resolveThread(automation: AutomationDefinition): Promise<string> {
    const workspaceRouter = this.options.getWorkspaceRouter();
    const route = automation.delivery.route;
    const platform = automation.delivery.platform;
    if (automation.action.executionMode === 'same-thread') {
      const binding = this.options.store.getPlatformThreadBinding(
        automation.workspaceId,
        route.channelId,
        route.participantId || '',
        platform,
      );
      if (binding?.thread_id && await threadExists(workspaceRouter, binding.thread_id)) return binding.thread_id;
      if (route.threadId && await threadExists(workspaceRouter, route.threadId)) return route.threadId;
    }
    const label = automation.originKind === 'automation-monitor' ? 'Monitor' : 'Automation';
    const title = platform === 'local'
      ? `[${label}] ${automation.title}`
      : `[${label}:${getChannelPlatformBase(platform) || platform}] ${automation.title}`;
    const existing = (await workspaceRouter.listThreads(automation.workspaceId))
      .find((thread) => thread.title === title);
    if (existing) {
      // A scheduled task must follow the workspace's current agent runtime.
      // The thread created under a previous agent keeps a session that no
      // longer exists once the workspace agent changes, so reuse it only when
      // its agent type still matches; otherwise start a fresh thread under the
      // current agent.
      const currentAgentType = await workspaceRouter.getWorkspaceAgentType(automation.workspaceId);
      if (existing.agentType === currentAgentType) return existing.id;
    }
    return (await workspaceRouter.createThread(automation.workspaceId, title)).id;
  }
}

function rememberDeliveryDestination(store: AutomationActionExecutorOptions['store'], input: AutomationActionExecutionInput,
  automation: AutomationDefinition, threadId: string) {
  if (!input.automationRunId) return;
  store.deliveries.rememberDestination(input.automationRunId, {
    workspaceId: automation.workspaceId, platform: automation.delivery.platform, route: automation.delivery.route, threadId,
  });
}

function createRunAdmissionHandler(options: AutomationActionExecutorOptions, input: AutomationActionExecutionInput,
  automation: AutomationDefinition, bridge: Awaited<ReturnType<typeof openExecutionBridge>>, threadId: string) {
  let admittedRunId: string | undefined;
  return (runId: string) => {
    if (admittedRunId === runId) return;
    if (bridge?.sessionKey) options.getChannelRuntime(automation.delivery.platform)?.markScheduledThreadRunOwned?.(bridge.sessionKey, runId);
    admittedRunId = runId;
    try {
      if (input.automationRunId) {
        const run = options.store.updateAutomationRun(input.automationRunId, { threadId, acpRunId: runId });
        options.getAutomationService?.().emitRun?.(run);
      }
    } catch (error) {
      options.getAutomationService?.().reportDiagnostic?.('run-admission-correlation', error);
    }
  };
}

async function processPostRunDecision(options: {
  automation: AutomationDefinition;
  replyText?: string;
  runId: string;
  threadId: string;
  dataSnapshot: Record<string, unknown>;
  decisionService: DecisionLogService;
  workspacePath?: string;
  isDeepAnalysis: boolean;
  getAutomationService?: () => AutomationCreatorService;
}): Promise<{
  decision?: AutomationDecisionRecord;
  retrospectiveOutcome?: AutomationActionExecutionResult['retrospectiveOutcome'];
}> {
  const {
    automation,
    replyText,
    runId,
    threadId,
    dataSnapshot,
    decisionService,
    workspacePath,
    isDeepAnalysis,
    getAutomationService,
  } = options;

  let decision: AutomationDecisionRecord | undefined;
  let retrospectiveOutcome: AutomationActionExecutionResult['retrospectiveOutcome'];

  if (automation.action.retrospectiveTarget) {
    retrospectiveOutcome = extractRetrospectiveReflection(replyText);
    await decisionService.recordRetrospective(
      automation.action.retrospectiveTarget.monitorId,
      automation.action.retrospectiveTarget.decisionId,
      retrospectiveOutcome,
      workspacePath,
    );
  } else if (isDeepAnalysis) {
    decision = extractDecisionRecord({
      replyText,
      monitorId: automation.id,
      workspaceId: automation.workspaceId,
      runId,
      threadId,
      dataSnapshot,
    });
    await decisionService.appendDecision(decision, workspacePath);

    const delayHours = automation.action.retrospectiveDelayHours;
    if (delayHours !== undefined && delayHours > 0) {
      const automationService = getAutomationService?.();
      if (automationService) {
        const delayMs = delayHours * 60 * 60 * 1000;
        const runAt = new Date(Date.now() + delayMs).toISOString();
        const retroPrompt = composeRetrospectivePrompt({
          monitorTitle: automation.title,
          decision,
          currentSnapshot: dataSnapshot,
        });
        automationService.create({
          workspaceId: automation.workspaceId,
          title: `[Retrospective] ${automation.title}`,
          enabled: true,
          activation: { kind: 'once', runAt },
          condition: { kind: 'always' },
          action: {
            kind: 'agent-prompt',
            promptTemplate: retroPrompt,
            executionMode: 'side-thread',
            retrospectiveTarget: {
              monitorId: automation.id,
              decisionId: decision.id,
            },
          },
          delivery: automation.delivery,
          policies: { concurrency: 'skip-if-running', cooldownMs: 0 },
        });
      }
    }
  }

  return { decision, retrospectiveOutcome };
}

export function renderAutomationPrompt(template: string, values: Record<string, unknown>): string {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (UNSAFE_PROMPT_KEYS.has(key)) return '';
    const descriptor = Object.getOwnPropertyDescriptor(values, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return '';
    return serializePromptValue(descriptor.value);
  });
}

function serializePromptValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(toSafeJsonValue(value, new Set<object>())) ?? '';
  } catch {
    return '[Unserializable]';
  }
}

function toSafeJsonValue(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? String(value) : value;
  }
  if (seen.has(value)) throw new Error('Circular prompt value.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((_entry, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')
          ? toSafeJsonValue(descriptor.value, seen)
          : null;
      });
    }
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      if (UNSAFE_PROMPT_KEYS.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) continue;
      const nested = descriptor.value;
      if (typeof nested === 'function' || typeof nested === 'symbol' || nested === undefined) continue;
      result[key] = toSafeJsonValue(nested, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}
