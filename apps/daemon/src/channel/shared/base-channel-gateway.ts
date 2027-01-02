import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { sqliteChannelIdentityAuthority,isPlatformScope,type ChannelIdentityAuthority } from '../../storage/channel-identity-authority.js';
import type {
  ChannelFileSendInput,
  ChannelFileSendResult,
  ChannelOutboundMessageInput,
  ChannelOutboundMessageResult,
  ChannelRoute,
  DesktopBridgeEvent,
  DesktopConnectConfig,
  LocalCoreAuthorizedUser,
  LocalCoreChannelConnectionResult,
  LocalCoreChannelGatewayStatus,
  LocalCoreChannelQrCode,
  LocalCoreChannelQrCodeStatus,
  LocalCoreErrorInfo,
  LocalCorePairingRequest,
} from '@cc/superai-contracts';
import type { ChannelRuntime } from '@cc/plugin-sdk';
import type { LocalCoreAcpStore } from '../../acp/local-core-acp-store.js';
import type { WorkspaceRouter } from '../../router/workspace-router.js';
import type { LocalPlatformUserRow } from '../../router/workspace-router-types.js';
import type { EventBus } from '@cc/plugin-sdk';
import { createChannelThreadMessageInput } from '../shared/content.js';
import { buildChannelFileSendPayload } from '../../runtime/channel-service-helpers.js';
import { channelPlatformKey, extractChannelInstanceId } from '../shared/channel-keys.js';
import { ChannelSessionCommandRuntime, type ChannelSessionCommandInput } from '../shared/session-command-runtime.js';
import { createProviderCommandOptions } from '../../thread/thread-command-service.js';
import { resolveChannelThreadRoute } from '../shared/thread-routing.js';
import type { SessionCommandResult } from '../../thread/session-command-service.js';
import { LOCAL_SLASH_COMMANDS, ThreadSlashCommandDispatcher } from '../../thread/thread-slash-command-dispatcher.js';
import { distillSessionHandoff } from '../../acp/session-handoff-distiller.js';
import { LocalCoreError } from '../../kernel/local-core-errors.js';

import { parseSlashCommand } from '../../acp/local-core-slash-commands.js';

type ChannelSessionCommandEvent<TRoute> = {
  route: TRoute; text: string; normalizedText: string; displayName?: string;
  platformLabel: string; contextToken?: string; platformMessageId?: string; commandAdmissionKey?: string;
};

function commandAdmissionKey(input: ChannelSessionCommandEvent<GatewayThreadRoute>, requireIdentity = false): string | undefined {
  const parsed = parseSlashCommand(input.text);
  if (!parsed || !LOCAL_SLASH_COMMANDS.some((definition) => definition.names.includes(parsed.name))) return undefined;
  if (!input.platformMessageId) {
    if (requireIdentity) throw new Error('Local channel commands require a stable platform message identity');
    return undefined;
  }
  const { route } = input;
  return JSON.stringify([route.workspaceId, route.platformKey, route.chatId, route.platformUserId, input.platformMessageId]);
}

export interface GatewayOptions {
  store: LocalCoreAcpStore;
  channelIdentity?:ChannelIdentityAuthority;
  readConfig: () => Promise<DesktopConnectConfig | null | undefined>;
  getWorkspaceRouter: () => WorkspaceRouter;
  eventBus: EventBus;
  log?: (message: string) => void;
}

export interface GatewayBinding {
  workspaceId: string;
  instanceId: string;
  displayName: string;
  platformKey: string;
  enabled: boolean;
}

export interface GatewayRuntimeState {
  workspaceId: string;
  instanceId: string;
  displayName: string;
  platformKey: string;
  enabled: boolean;
  status: string;
  connected: boolean;
  lastError?: string;
  lastErrorInfo?: LocalCoreErrorInfo;
  lastErrorAt?: string;
  connectedAt?: string;
}

export interface GatewayThreadRoute {
  workspaceId: string;
  instanceId: string;
  platformKey: string;
  platformUserId: string;
  chatId: string;
  threadId: string;
}

export interface GatewayTurnState {
  awaitingPermission?: boolean;
}

export interface InboundMessageEventInput {
  workspaceId: string;
  platformUserId: string;
  chatId: string;
  displayName: string;
  text: string;
  messageId: string;
}

function resolveRuntimeKey(workspaceId: string, instanceId?: string): string {
  return instanceId ? `${workspaceId}::${instanceId}` : workspaceId;
}

const RENDERABLE_BRIDGE_EVENT_TYPES = new Set<DesktopBridgeEvent['type']>([
  'preview_start',
  'update_message',
  'reply',
  'buttons',
  'typing_start',
  'typing_stop',
  'status',
]);

export abstract class BaseChannelGateway<
  TRuntimeState extends GatewayRuntimeState,
  TBinding extends GatewayBinding,
  TThreadRoute extends GatewayThreadRoute,
  TTurnState extends GatewayTurnState = GatewayTurnState,
> extends EventEmitter implements ChannelRuntime {
  /** Platform identifier (e.g. 'lark', 'weixin'). */
  abstract readonly platform: string;
  readonly routeType = 'channel.chat';

  protected readonly runtime = new Map<string, TRuntimeState>();
  protected readonly threadRouting = new Map<string, TThreadRoute>();
  protected readonly outboundEventChains = new Map<string, Promise<void>>();
  private readonly outboxOwnedRuns = new Map<string, Set<string>>();
  private readonly outboxOwnedSessionCounts = new Map<string, number>();
  protected readonly outboundTurns = new Map<string, TTurnState>();
  protected readonly mutedThreadBridgeCounts = new Map<string, number>();
  protected readonly channelIdentity:ChannelIdentityAuthority;
  protected readonly sessionCommandRuntime: ChannelSessionCommandRuntime<TThreadRoute>;

  constructor(protected readonly options: GatewayOptions) {
    super();
    this.channelIdentity=options.channelIdentity??sqliteChannelIdentityAuthority(options.store);
    const slashCommands = new ThreadSlashCommandDispatcher({
      session: {
        listThreads: (workspaceId) => options.getWorkspaceRouter().listThreads(workspaceId),
        getThread: (threadId) => options.getWorkspaceRouter().getThread(threadId),
        createThread: (workspaceId, title) => options.getWorkspaceRouter().createThread(workspaceId, title),
        renameThread: (threadId, title) => options.getWorkspaceRouter().renameThread(threadId, title),
        deleteThread: (threadId) => options.getWorkspaceRouter().deleteThread(threadId),
      },
      thread: {
        getThreadRow: (threadId) => options.store.getThreadRow(threadId),
        updateThreadAgentMode: (threadId, mode) => options.store.updateThreadAgentMode(threadId, mode),
        updateThreadAgentType: (threadId, agentType) => options.store.updateThreadAgentType(threadId, agentType),
        getLatestRunForThread: (threadId) => options.store.getLatestRunForThread(threadId),
        createAuditEvent: (input) => options.store.createAuditEvent(input),
        getAgentTypes: () => options.getWorkspaceRouter().getAgentTypes(),
        setThreadMode: async (threadId, mode) => {
          await options.getWorkspaceRouter().setThreadMode(threadId, mode);
        },
        closeThreadSession: (threadId) => options.getWorkspaceRouter().closeThreadSession(threadId),
        interruptRun: (runId) => options.getWorkspaceRouter().interruptRun(runId),
        createHandoffOnAgentSwitch: ({ threadId, fromAgent, toAgent }) => {
          const latestRun = options.store.getLatestRunForThread(threadId);
          const spans = latestRun ? options.store.trace.listRunSpans(latestRun.id) : [];
          const thread = options.store.getThread(threadId, []);
          const messages = thread ? thread.messages : [];
          const payload = distillSessionHandoff({
            threadId,
            fromAgent,
            toAgent,
            lastRunId: latestRun?.id,
            messages,
            spans,
          });
          return options.store.sessionHandoffs.createHandoff({
            threadId,
            runId: latestRun?.id,
            fromAgent,
            toAgent,
            payload,
            status: 'pending',
          });
        },

        setChannelPreferredAgent: (input) => this.channelIdentity.updatePlatformThreadPreferredAgent(

          input.workspaceId,
          input.chatId,
          input.platformUserId,
          input.agentType,
          input.platform,
        ),
        ...createProviderCommandOptions(options.store,(workspaceId)=>options.getWorkspaceRouter().getWorkspaceDefaultProviderId(workspaceId),{list:()=>options.getWorkspaceRouter().listModelProviders(),get:(id)=>options.getWorkspaceRouter().getModelProvider(id)},this.channelIdentity),
        log: options.log,
      },
    });
    this.sessionCommandRuntime = new ChannelSessionCommandRuntime({
      dispatcher: slashCommands,
      store: options.store,
      channelIdentity: this.channelIdentity,
      getThreadSessionKey: (threadId) => options.getWorkspaceRouter().getThreadSessionKey(threadId),
      setThreadRoute: (sessionKey, route) => {
        this.threadRouting.set(sessionKey, route as TThreadRoute);
      },
      createRoute: (input, threadId) => this.makeThreadRoute(input, threadId),
      sendResult: (input, result) => this.sendSessionCommandResult(input, result),
    });
  }

  // ==================== Abstract (platform-specific) ====================

  /** All current channel route types are structurally identical to GatewayThreadRoute; override only if a future channel adds route-specific fields. */
  protected makeThreadRoute(input: ChannelSessionCommandInput, threadId: string): TThreadRoute {
    return {
      workspaceId: input.workspaceId,
      instanceId: input.instanceId,
      platformKey: input.platformKey,
      platformUserId: input.platformUserId,
      chatId: input.chatId,
      threadId,
    } as TThreadRoute;
  }

  /** Called by registerScheduledThreadBridge to seed outboundTurns. Returns undefined by default so channels that don't track turn state can register scheduled bridges without overriding. */
  protected createScheduledTurnState(_sessionKey: string): TTurnState | undefined {
    return undefined;
  }

  /** Collect enabled workspace bindings from the desktop config. */
  protected abstract collectBindings(config: DesktopConnectConfig | null | undefined): TBinding[];

  /** Build status DTO from a runtime state entry. */
  protected abstract buildStatusObject(state: TRuntimeState, resolved: { instanceId: string }): Promise<LocalCoreChannelGatewayStatus>;

  /** Create a default runtime state entry for a binding that is disabled. */
  protected abstract createDisabledState(binding: TBinding): TRuntimeState;

  /** Start workspace-level connection (SDK client, WebSocket, or long-poll). */
  protected abstract startWorkspace(binding: TBinding): Promise<void>;

  /** Stop a single workspace runtime, cleaning up platform-specific transport. */
  protected abstract stopWorkspaceTransport(state: TRuntimeState): Promise<void>;

  /** Reset a runtime state to stopped/disabled with platform-specific fields. */
  protected abstract resetStateToStopped(state: TRuntimeState, key: string): void;

  /** Test connectivity for a workspace. */
  abstract testConnection(workspaceId: string, instanceId?: string): Promise<LocalCoreChannelConnectionResult> | LocalCoreChannelConnectionResult;

  /** Generate a QR code for workspace binding. */
  abstract getQrCode(workspaceId: string, instanceId?: string): Promise<LocalCoreChannelQrCode> | LocalCoreChannelQrCode;

  /** Poll QR code status. */
  abstract checkQrCodeStatus(workspaceId: string, ticket: string, instanceId?: string): Promise<LocalCoreChannelQrCodeStatus> | LocalCoreChannelQrCodeStatus;

  /** Send an outbound message through the platform. */
  abstract sendOutboundMessage(workspaceId: string, input: ChannelOutboundMessageInput): Promise<ChannelOutboundMessageResult>;

  /** Send a file through the platform via the standard file-part payload. */
  async sendFile(workspaceId: string, input: ChannelFileSendInput): Promise<ChannelFileSendResult> {
    const result = await this.sendOutboundMessage(workspaceId, {
      route: {
        type: 'channel.chat',
        channelId: input.channelId,
        participantId: input.participantId,
      },
      parts: [{
        type: 'file',
        path: input.path,
        fileName: input.fileName,
      }],
    });
    return buildChannelFileSendPayload(this.platform, workspaceId, input, result);
  }

  /** Handle a bridge event from the ACP runtime. */
  abstract onBridgeEvent(event: DesktopBridgeEvent): Promise<void>;

  /** Handle an inbound message from the platform. */
  abstract handleInboundMessage(input: unknown): Promise<void>;

  /** Platform-specific session command result rendering. */
  protected abstract sendSessionCommandResult(input: ChannelSessionCommandInput, result: SessionCommandResult): Promise<void>;

  // ==================== Lifecycle ====================

  async refreshBindings() {
    const config = await this.options.readConfig();
    const bindings = this.collectBindings(config);
    const nextKeys = new Set(bindings.map((b) => resolveRuntimeKey(b.workspaceId, b.instanceId)));
    for (const key of [...this.runtime.keys()]) {
      if (!nextKeys.has(key)) {
        await this.stopWorkspaceKey(key);
      }
    }
    for (const binding of bindings) {
      const key = resolveRuntimeKey(binding.workspaceId, binding.instanceId);
      const current = this.runtime.get(key);
      if (!binding.enabled) {
        if (current) {
          await this.stopWorkspaceKey(key);
        } else {
          this.runtime.set(key, this.createDisabledState(binding));
        }
        continue;
      }
      if (current?.status === 'running' && this.isSameIdentity(current, binding)) {
        this.refreshSameIdentityBinding(current, binding);
        continue;
      }
      await this.startWorkspace(binding);
    }
    this.notifyRuntimeStateChanged();
  }

  /** Returns true if the current runtime state belongs to the same identity as the binding (skip restart). */
  protected isSameIdentity(_state: TRuntimeState, _binding: TBinding): boolean {
    return false;
  }

  /** Apply settings that do not require restarting a running transport. */
  protected refreshSameIdentityBinding(_state: TRuntimeState, _binding: TBinding): void {}

  async enable(workspaceId: string, instanceId?: string) {
    const binding = await this.getBinding(workspaceId, instanceId);
    await this.startWorkspace(binding);
    return this.getStatus(workspaceId, binding.instanceId);
  }

  async disable(workspaceId: string, instanceId?: string) {
    await this.stopWorkspace(workspaceId, instanceId);
    return this.getStatus(workspaceId, instanceId);
  }

  async start() {
    await this.refreshBindings();
  }

  async stop() {
    await this.close();
  }

  close() {
    return Promise.all([...this.runtime.keys()].map((key) => this.stopWorkspaceKey(key))).then(() => undefined);
  }

  // ==================== Status ====================

  async getStatus(workspaceId:string,instanceId?:string):Promise<LocalCoreChannelGatewayStatus>{
    const resolved=this.resolveRuntimeState(workspaceId,instanceId);
    return this.buildStatusObject(resolved.state!,resolved);
  }

  async listStatuses():Promise<LocalCoreChannelGatewayStatus[]>{
    return Promise.all([...this.runtime.values()].sort((a,b)=>`${a.workspaceId}:${a.instanceId}`.localeCompare(`${b.workspaceId}:${b.instanceId}`)).map(state=>this.getStatus(state.workspaceId,state.instanceId)));
  }

  async listPendingPairings(workspaceId?:string):Promise<LocalCorePairingRequest[]>{
    return (await this.channelIdentity.listPairingRequests(workspaceId)).filter(item=>isPlatformScope(item.platform,this.platform)&&item.status==='pending');
  }

  async listAuthorizedUsers(workspaceId?:string):Promise<LocalCoreAuthorizedUser[]>{
    return (await this.channelIdentity.listAuthorizedUsers(workspaceId)).filter(item=>isPlatformScope(item.platform,this.platform));
  }

  async approvePairing(code:string):Promise<LocalCoreAuthorizedUser>{
    const user=await this.channelIdentity.approvePairing(this.platform,code);
    this.notifyRuntimeStateChanged();return user;
  }

  async rejectPairing(code:string){
    const result=await this.channelIdentity.rejectPairing(this.platform,code);
    this.notifyRuntimeStateChanged();return result;
  }

  // ==================== Bridge Event Throttling ====================

  muteThreadBridge(threadId: string) {
    const current = this.mutedThreadBridgeCounts.get(threadId) || 0;
    this.mutedThreadBridgeCounts.set(threadId, current + 1);
  }

  unmuteThreadBridge(threadId: string) {
    const current = this.mutedThreadBridgeCounts.get(threadId) || 0;
    if (current <= 1) { this.mutedThreadBridgeCounts.delete(threadId); return; }
    this.mutedThreadBridgeCounts.set(threadId, current - 1);
  }

  // ==================== Scheduling ====================

  async sendScheduledCard(workspaceId: string, chatId: string, text: string) {
    return this.sendScheduledMessage(workspaceId, { type: 'channel.chat', channelId: chatId }, text);
  }

  async sendScheduledMessage(workspaceId: string, route: ChannelRoute, text: string): Promise<string> {
    const state = this.resolveRuntimeState(workspaceId, (route as { instanceId?: string }).instanceId).state;
    if (!state?.connected) {
      this.options.log?.(`[${this.platform}] scheduled message skipped: workspace not connected: ${workspaceId}`);
      return '';
    }
    try {
      await this.sendOutboundMessage(workspaceId, {
        route: { type: 'channel.chat', channelId: route.channelId, participantId: route.participantId },
        parts: [{ type: 'text', text }],
      });
      return `${this.platform}_sched_${randomUUID()}`;
    } catch (error) {
      this.options.log?.(`[${this.platform}] scheduled message failed for ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
      return '';
    }
  }

  registerScheduledThreadBridge(input: {
    workspaceId: string;
    platform: string;
    route: ChannelRoute;
    threadId: string;
    sessionKey: string;
    suppressFinalReport?: boolean;
  }) {
    if (input.suppressFinalReport) {
      if (!this.outboxOwnedRuns.has(input.sessionKey)) this.outboxOwnedRuns.set(input.sessionKey, new Set());
      this.outboxOwnedSessionCounts.set(input.sessionKey, (this.outboxOwnedSessionCounts.get(input.sessionKey) || 0) + 1);
    }
    const instanceId = input.route.instanceId || extractChannelInstanceId(input.platform, this.platform) || 'default';
    const route: GatewayThreadRoute = {
      workspaceId: input.workspaceId,
      instanceId,
      platformKey: channelPlatformKey(this.platform, instanceId),
      platformUserId: input.route.participantId || '',
      chatId: input.route.channelId,
      threadId: input.threadId,
    };
    const previousRoute = this.threadRouting.get(input.sessionKey);
    this.threadRouting.set(input.sessionKey, route as TThreadRoute);
    if (!this.outboundTurns.has(input.sessionKey)) {
      const turn = this.createScheduledTurnState(input.sessionKey);
      if (turn) this.outboundTurns.set(input.sessionKey, turn);
    }
    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      if (input.suppressFinalReport) {
        const remaining = (this.outboxOwnedSessionCounts.get(input.sessionKey) || 1) - 1;
        if (remaining) this.outboxOwnedSessionCounts.set(input.sessionKey, remaining);
        else {
          this.outboxOwnedSessionCounts.delete(input.sessionKey);
          this.outboxOwnedRuns.delete(input.sessionKey);
        }
      }
      if (previousRoute) {
        this.threadRouting.set(input.sessionKey, previousRoute as TThreadRoute);
      } else {
        this.threadRouting.delete(input.sessionKey);
      }
    };
  }

  markScheduledThreadRunOwned(sessionKey: string, runId: string) {
    this.outboxOwnedRuns.get(sessionKey)?.add(runId);
  }

  // ==================== Session Commands ====================

  protected async executeSessionCommand(input: ChannelSessionCommandInput) {
    return this.sessionCommandRuntime.execute(input);
  }

  protected async resolveInboundThreadAndSession(input: {
    workspaceId: string;
    platformKey: string;
    platformUserId: string;
    chatId: string;
    displayName: string;
    text?: string;
    authorized: Pick<LocalPlatformUserRow, 'chat_id' | 'thread_id'>;
    fallbackTitlePrefix: string;
    permissionLookupPlatformKey?: string;
  }): Promise<{
    threadId: string;
    normalizedText: string;
    effectiveSessionKey: string;
  }> {
    const router = this.options.getWorkspaceRouter();
    let { threadId } = await resolveChannelThreadRoute({
      store: this.channelIdentity,
      router,
      workspaceId: input.workspaceId,
      platformKey: input.platformKey,
      chatId: input.chatId,
      platformUserId: input.platformUserId,
      displayName: input.displayName,
      fallbackTitlePrefix: input.fallbackTitlePrefix,
      authorized: input.authorized,
    });
    const normalizedText = String(input.text || '').trim().toLowerCase();
    const permissionThreadId = (
      normalizedText === 'allow' || normalizedText === 'allow all' || normalizedText === 'deny'
    )
      ? this.findAwaitingPermissionThreadId(
          input.workspaceId,
          input.chatId,
          input.platformUserId,
          input.permissionLookupPlatformKey,
        )
      : '';
    if (permissionThreadId && permissionThreadId !== threadId) {
      threadId = permissionThreadId;
    }
    const effectiveSessionKey = router.getThreadSessionKey(threadId);
    return { threadId, normalizedText, effectiveSessionKey };
  }

  protected async admitLocalCommandEvent(input: {
    workspaceId: string; platformKey: string; instanceId: string; chatId: string; platformUserId: string;
    text: string; messageId?: string;
  }): Promise<{duplicate:boolean;key?:string}> {
    const key = commandAdmissionKey({ route: { ...input, threadId: '' }, text: input.text,
      normalizedText: input.text.trim().toLowerCase(), platformLabel: this.platform, platformMessageId: input.messageId }, this.channelIdentity.supportsAdmissions);
    return {duplicate:Boolean(key&&this.channelIdentity.supportsAdmissions&&!await this.channelIdentity.claimCommand(key,input.text)),key};
  }

  protected async admitInboundMessage(input: { workspaceId: string; platformKey: string; chatId: string; platformUserId: string; messageId?: string; contextToken?: string; text: string }): Promise<boolean> {
    const messageId = input.messageId || input.contextToken;
    if (!messageId) return true;
    if(!this.channelIdentity.supportsAdmissions)return true;
    const key = JSON.stringify([input.workspaceId, input.platformKey, input.chatId, input.platformUserId, messageId]);
    return this.channelIdentity.claimMessage(key,input.text);
  }

  protected async handleSessionCommandOrAction(input: ChannelSessionCommandEvent<TThreadRoute>): Promise<boolean> {
    const { route } = input;
    if (await this.executeInboundSessionCommand(input)) return true;
    const latestRun = this.options.store.getLatestRunForThread(route.threadId);
    if (
      (input.normalizedText === 'allow' || input.normalizedText === 'allow all' || input.normalizedText === 'deny')
      && latestRun?.status === 'awaiting_input'
    ) {
      const router = this.options.getWorkspaceRouter();
      await router.sendThreadAction(route.threadId, input.text);
      return true;
    }
    return false;
  }

  private async executeInboundSessionCommand(input: ChannelSessionCommandEvent<TThreadRoute>): Promise<boolean> {
    const { route } = input;
    const commandKey=input.commandAdmissionKey||commandAdmissionKey(input,this.channelIdentity.supportsAdmissions);
    if(commandKey&&this.channelIdentity.supportsAdmissions&&!input.commandAdmissionKey&&!await this.channelIdentity.claimCommand(commandKey,input.text)) {
      this.options.log?.(`Skipped previously admitted channel command ${input.platformMessageId}`);
      return true;
    }
    try {
      const sessionCommand = await this.executeSessionCommand({
        workspaceId: route.workspaceId, currentThreadId: route.threadId, text: input.text,
        defaultTitle: `${input.displayName || input.platformLabel} ${new Date().toLocaleTimeString()}`,
        defaultAgentType: parseSlashCommand(input.text) ? await this.resolveDefaultAgentType(route.workspaceId, route.threadId) : '',
        chatId: route.chatId, platformUserId: route.platformUserId, platformKey: route.platformKey,
        instanceId: route.instanceId, contextToken: input.contextToken,
      });
      if(commandKey)await this.channelIdentity.finishCommand(commandKey,'completed');
      return sessionCommand.handled;
    } catch (error) {
      if(commandKey)await this.channelIdentity.finishCommand(commandKey,'unknown');
      throw error;
    }
  }

  protected async resolveDefaultAgentType(workspaceId: string, threadId: string) {
    const router = this.options.getWorkspaceRouter();
    if (typeof router.getWorkspaceDefaultAgentType === 'function') {
      return router.getWorkspaceDefaultAgentType(workspaceId);
    }
    return this.options.store.getThreadRow(threadId)?.agent_type || 'codex';
  }

  protected findAwaitingPermissionThreadId(
    workspaceId: string,
    chatId: string,
    platformUserId: string,
    platformKey?: string,
  ) {
    for (const [sessionKey, route] of this.threadRouting.entries()) {
      if (
        route.workspaceId !== workspaceId
        || route.chatId !== chatId
        || route.platformUserId !== platformUserId
      ) {
        continue;
      }
      if (platformKey !== undefined && route.platformKey !== platformKey) {
        continue;
      }
      const turn = this.outboundTurns.get(sessionKey);
      if (turn?.awaitingPermission && route.threadId) {
        return route.threadId;
      }
    }
    return '';
  }

  protected emitInboundMessageReceived(msg: InboundMessageEventInput) {
    this.options.eventBus.emit({
      type: 'platform.message.received',
      payload: {
        platform: this.platform,
        workspaceId: msg.workspaceId,
        participantId: msg.platformUserId,
        channelId: msg.chatId,
        displayName: msg.displayName,
        text: msg.text,
        messageId: msg.messageId,
      },
    });
  }

  // ==================== Runtime Management ====================

  protected resolveRuntimeState(workspaceId: string, instanceId?: string) {
    const key = resolveRuntimeKey(workspaceId, instanceId);
    if (instanceId) {
      const state = this.runtime.get(key) || (instanceId === 'default' ? this.runtime.get(workspaceId) : undefined);
      return { instanceId, state };
    }
    const states = [...this.runtime.values()].filter((entry) => entry.workspaceId === workspaceId);
    const state = states.find((entry) => entry.instanceId === 'default') || states[0];
    return { instanceId: state?.instanceId || 'default', state: state || this.runtime.get(workspaceId) };
  }

  protected async getBinding(workspaceId: string, instanceId?: string): Promise<TBinding> {
    const config = await this.options.readConfig();
    const bindings = this.collectBindings(config).filter((entry) => entry.workspaceId === workspaceId);
    const binding = instanceId
      ? bindings.find((entry) => entry.instanceId === instanceId)
      : bindings.find((entry) => entry.instanceId === 'default') || bindings[0];
    if (!binding) {
      throw new Error(`No ${this.platform} binding configured for workspace "${workspaceId}"${instanceId ? ` instance "${instanceId}"` : ''}`);
    }
    return binding;
  }

  protected async stopWorkspace(workspaceId: string, instanceId?: string) {
    const resolved = this.resolveRuntimeState(workspaceId, instanceId);
    await this.stopWorkspaceKey(resolveRuntimeKey(workspaceId, resolved.instanceId));
  }

  protected async stopWorkspaceKey(key: string) {
    const state = this.runtime.get(key);
    if (!state) return;
    try {
      await this.stopWorkspaceTransport(state);
    } catch (error) {
      this.options.log?.(`[${this.platform}] stop transport failed for ${state.workspaceId}/${state.instanceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.resetStateToStopped(state, key);
    this.notifyRuntimeStateChanged();
  }

  // ==================== Error Management ====================

  protected notifyRuntimeStateChanged() {
    this.options.eventBus.emit({
      type: 'runtime.state.changed',
      payload: {
        reason: 'channel-bindings',
      },
    });
  }

  protected scheduleOutboundChain(sessionKey: string, work: () => Promise<void>): Promise<void> {
    const previous = this.outboundEventChains.get(sessionKey) || Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(work)
      .finally(() => {
        if (this.outboundEventChains.get(sessionKey) === current) {
          this.outboundEventChains.delete(sessionKey);
        }
      });
    this.outboundEventChains.set(sessionKey, current);
    return current;
  }

  /**
   * Shared onBridgeEvent prologue: resolve the session route, a connected
   * runtime state, and a live platform thread binding for the event. Returns
   * undefined (with a log) when the event should be dropped before any
   * outbound work is scheduled.
   */
  protected resolveBridgeEventContext(event: DesktopBridgeEvent): {
    sessionKey: string;
    route: TThreadRoute;
    state: TRuntimeState;
    platformKey: string;
  } | undefined {
    if (this.shouldSuppressScheduledFinal(event)) return undefined;
    if (!event.sessionKey) {
      this.options.log?.(`localcore-${this.platform} bridge event ignored without sessionKey: ${event.type}`);
      return undefined;
    }
    // Filter on the event alone before any lookups so non-renderable types
    // (which stream continuously during turns) skip the binding read entirely.
    if (!RENDERABLE_BRIDGE_EVENT_TYPES.has(event.type)) {
      this.options.log?.(`localcore-${this.platform} bridge event ignored type=${event.type}`);
      return undefined;
    }
    const route = this.threadRouting.get(event.sessionKey);
    if (!route) {
      return undefined;
    }
    const routeInstanceId = route.instanceId || 'default';
    const platformKey = route.platformKey || channelPlatformKey(this.platform, routeInstanceId);
    const state = this.runtime.get(resolveRuntimeKey(route.workspaceId, routeInstanceId)) || this.runtime.get(route.workspaceId);
    if (!state || !this.isBridgeRuntimeReady(state)) {
      this.options.log?.(`localcore-${this.platform} bridge event ignored because workspace is not connected: ${route.workspaceId}`);
      return undefined;
    }
    return { sessionKey: event.sessionKey, route, state, platformKey };
  }

  private shouldSuppressScheduledFinal(event: DesktopBridgeEvent): boolean {
    return Boolean(event.sessionKey && event.replyCtx && this.outboxOwnedRuns.get(event.sessionKey)?.has(event.replyCtx)
      && ['reply', 'preview_start', 'update_message', 'card'].includes(event.type)
      && (!event.bridgeKind || event.bridgeKind === 'assistant'));
  }

  protected getBridgeBinding(route: TThreadRoute, platformKey: string) {
    return this.channelIdentity.getPlatformThreadBinding(route.workspaceId, route.chatId, route.platformUserId, platformKey);
  }

  protected isThreadBridgeMuted(threadId: string): boolean {
    return this.mutedThreadBridgeCounts.has(threadId);
  }

  /** Runtime readiness check for bridge events; gateways with a transport client override to require it. */
  protected isBridgeRuntimeReady(state: TRuntimeState): boolean {
    return state.connected;
  }

  protected clearRuntimeError(state: TRuntimeState) {
    state.lastError = undefined;
    state.lastErrorInfo = undefined;
    state.lastErrorAt = undefined;
  }

  protected setRuntimeError(state: TRuntimeState, errorInfo: LocalCoreErrorInfo) {
    state.lastError = errorInfo.message;
    state.lastErrorInfo = errorInfo;
    state.lastErrorAt = new Date().toISOString();
    this.options.eventBus.emit({
      type: 'localcore.error',
      payload: {
        scope: `channel.${this.platform}`,
        errorInfo,
        context: {
          workspaceId: state.workspaceId,
          instanceId: state.instanceId,
          platform: this.platform,
        },
      },
    });
  }
}
