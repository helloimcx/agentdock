import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { readLarkResponseVisibility } from '@cc/superai-contracts';
import type {
  ChannelInboundContentPart,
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
  LocalCoreLarkConnectionResult,
  LocalCoreLarkGatewayStatus,
  LocalCoreLarkQrCodeStatus,
  LocalCorePairingRequest,
} from '@cc/superai-contracts';
import type { ChannelRuntime } from '@cc/plugin-sdk';
import { LocalCoreError, formatSafeError, toLocalCoreErrorInfo } from '../../kernel/local-core-errors.js';
import { createChannelThreadMessageInput } from '../shared/content.js';
import { ChannelSessionCommandRuntime, type ChannelSessionCommandInput } from '../shared/session-command-runtime.js';
import { BaseChannelGateway, type GatewayBinding, type GatewayRuntimeState, type GatewayThreadRoute } from '../shared/base-channel-gateway.js';
import {
  extractCardActionMessageId,
  extractCardActionValue,
  extractSessionCommandActionValue,
  formatPermissionResponseLabel,
  renderPendingPairingCard,
  renderPermissionCard,
} from './cards.js';
import { channelPlatformKey, extractChannelInstanceId, runtimeKey } from '../shared/channel-keys.js';
import { collectLarkWorkspaceBindings } from './config.js';
import {
  DEFAULT_LARK_QR_EXPIRES_IN,
  getLarkOpenBase,
  LARK_APP_REGISTRATION_SETUP_PATH,
  pollAppRegistration,
  requestAppRegistration,
} from './registration.js';
import { summarizeLarkInboundPayload } from './inbound.js';
import { LarkInboundHandler } from './inbound-handler.js';
import { LarkOutboundTransport } from './outbound-transport.js';
import {
  consumeLarkBridgeEvent,
  createLarkTurnState,
  getLarkRenderedMessageId,
  refreshLarkResponseVisibility,
  renderLarkBridgeEventMessages,
  setLarkRenderedMessageId,
} from './runtime-state.js';
import type {
  LarkInboundMessage,
  LarkModule,
  LarkRuntimeState,
  LarkThreadRoute,
  LarkTurnState,
  LarkWorkspaceBinding,
  LocalCoreLarkGatewayOptions,
} from './types.js';
import type { SessionCommandResult } from '../../thread/session-command-service.js';
import { ThreadSlashCommandDispatcher } from '../../thread/thread-slash-command-dispatcher.js';
import {
  attachLarkWsDiagnostics,
  maskLarkAppId,
} from './gateway-utils.js';
import { splitMarkdownForLark } from './rendering/markdown.js';

const LARK_FINAL_PATCH_INTERVAL_MS = 900;
const LARK_PROGRESS_PATCH_INTERVAL_MS = 3000;
const LARK_EMPTY_RENDER_LOG_WINDOW_MS = 5 * 60 * 1000;

export class LocalCoreLarkGateway extends BaseChannelGateway<LarkRuntimeState, LarkWorkspaceBinding, LarkThreadRoute, LarkTurnState> {
  // Lark returns 200340 when card action events are not enabled in the app's
  // event subscription. Keep card actions opt-in so text approval always works.
  private readonly defaultCardActionsEnabled = false;
  // Keep permission state in a dedicated card to avoid mixing order in the main reply card.
  private readonly mirrorPermissionStateInMainCard = false;
  private larkModulePromise: Promise<LarkModule> | null = null;
  private readonly emptyRenderLogWindows = new Map<string, number>();
  private readonly inboundHandler: LarkInboundHandler;
  private readonly outboundTransport: LarkOutboundTransport;
  readonly platform = 'lark';

  protected isBridgeRuntimeReady(state: LarkRuntimeState): boolean {
    return Boolean(state.connected && state.client);
  }

  constructor(options: LocalCoreLarkGatewayOptions) {
    super(options);
    this.inboundHandler = new LarkInboundHandler({
      store: options.store,
      channelIdentity:this.channelIdentity,
      eventBus: options.eventBus,
      getWorkspaceRouter: options.getWorkspaceRouter,
      getRuntimeState: (workspaceId, instanceId) => this.resolveRuntimeState(workspaceId, instanceId).state,
      getBinding: (workspaceId, instanceId) => this.getBinding(workspaceId, instanceId),
      dispatchInboundMessage: (message) => this.handleInboundMessage(message),
      log: options.log,
    });
    this.outboundTransport = new LarkOutboundTransport(options.log);
  }

  // ==================== Lifecycle (platform-specific) ====================

  async testConnection(workspaceId: string, instanceId?: string): Promise<LocalCoreLarkConnectionResult> {
    const binding = await this.getBinding(workspaceId, instanceId);
    const result = await this.createSdkClientResult(binding);
    return {
      ...result,
      platform: 'lark',
      workspaceId,
      instanceId: binding.instanceId,
    };
  }

  async getQrCode(workspaceId: string, instanceId?: string): Promise<LocalCoreChannelQrCode> {
    const binding = await this.resolveQrBinding(workspaceId, instanceId);
    const data = await requestAppRegistration(binding);
    const ticket = String(data.device_code || '').trim();
    const userCode = String(data.user_code || '').trim();
    if (!ticket || !userCode) {
      this.options.log?.(`localcore-lark qr begin failed for ${workspaceId}/${binding.instanceId}: response did not include device_code/user_code`);
      throw new Error('Lark app registration did not return a device code and user code.');
    }
    const expiresIn = Number(data.expires_in || DEFAULT_LARK_QR_EXPIRES_IN) || DEFAULT_LARK_QR_EXPIRES_IN;
    const interval = Number(data.interval || 5) || 5;
    this.options.log?.(`localcore-lark qr begin workspace=${workspaceId} instance=${binding.instanceId} brand=${binding.brand} userCode=${userCode} expiresIn=${expiresIn} interval=${interval}`);
    return {
      ticket,
      expiresIn,
      interval,
      qrCodeUrl: `${getLarkOpenBase(binding)}${LARK_APP_REGISTRATION_SETUP_PATH}?user_code=${encodeURIComponent(userCode)}&from=openclaw`,
      instanceId: binding.instanceId,
      displayName: binding.displayName,
    };
  }

  async checkQrCodeStatus(workspaceId: string, ticket: string, instanceId?: string): Promise<LocalCoreLarkQrCodeStatus> {
    const binding = await this.resolveQrBinding(workspaceId, instanceId);
    let data: Record<string, unknown>;
    try {
      data = await pollAppRegistration(binding, ticket);
    } catch (error) {
      this.options.log?.(`localcore-lark qr poll request failed for ${workspaceId}/${binding.instanceId}: ${formatSafeError(error)}`);
      throw error;
    }
    const error = String(data.error || '').trim();
    if (error === 'authorization_pending' || error === 'slow_down') {
      this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: waiting (${error})`);
      return { status: 'wait' };
    }
    if (error === 'expired_token' || error === 'invalid_grant') {
      this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: expired (${error})`);
      return { status: 'expired' };
    }
    if (error === 'access_denied') {
      this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: rejected (access_denied)`);
      throw new Error('Lark app registration was rejected.');
    }
    if (error) {
      this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: unexpected error=${error} description=${String(data.error_description || '')}`);
      throw new Error(`Lark app registration failed: ${String(data.error_description || error)}`);
    }
    const appId = String(data.client_id || '').trim();
    const appSecret = String(data.client_secret || '').trim();
    if (!appId || !appSecret) {
      this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: confirmed but credentials incomplete (client_id=${appId ? 'present' : 'missing'} client_secret=${appSecret ? 'present' : 'missing'})`);
      return { status: 'wait' };
    }
    this.options.log?.(`localcore-lark qr poll workspace=${workspaceId} instance=${binding.instanceId}: confirmed app=${maskLarkAppId(appId)}`);
    return {
      status: 'confirmed',
      credentials: {
        appId,
        appSecret,
      },
    };
  }

  /**
   * Resolves the binding for QR registration. Unlike runtime operations, the
   * Feishu device flow only needs the brand and identifiers, so an instance
   * that has not been persisted yet (client generates the QR before the bot
   * credentials exist) gets an ephemeral binding instead of an error. This
   * keeps empty-credential instances out of the saved config until the flow
   * actually confirms.
   */
  private async resolveQrBinding(workspaceId: string, instanceId?: string): Promise<LarkWorkspaceBinding> {
    try {
      return await this.getBinding(workspaceId, instanceId);
    } catch {
      const config = await this.options.readConfig();
      const projects = Array.isArray(config?.projects) ? config!.projects : [];
      const project = projects.find((entry) => (entry.workspace_id || entry.name) === workspaceId);
      if (!project) {
        throw new Error(`No lark binding configured for workspace "${workspaceId}"`);
      }
      const resolvedInstanceId = String(instanceId || '').trim() || 'default';
      const existingCount = this.collectBindings(config).filter((entry) => entry.workspaceId === workspaceId).length;
      return {
        workspaceId,
        instanceId: resolvedInstanceId,
        displayName: `Lark ${existingCount + 1}`,
        platformKey: channelPlatformKey('lark', resolvedInstanceId),
        appId: '',
        appSecret: '',
        encryptKey: '',
        verificationToken: '',
        autoApprove: false,
        cardActionsEnabled: this.defaultCardActionsEnabled,
        groupReplyAll: false,
        responseVisibility: readLarkResponseVisibility(),
        downloadsDir: '',
        brand: 'feishu',
        enabled: false,
        project,
      };
    }
  }

  async sendScheduledCard(workspaceId: string, chatId: string, text: string) {
    return this.sendImmediateCard(workspaceId, chatId, text);
  }

  async sendScheduledMessage(workspaceId: string, route: ChannelRoute, text: string) {
    return this.sendScheduledCard(workspaceId, route.channelId, text);
  }

  protected async sendSessionCommandResult(input: {
    workspaceId: string;
    currentThreadId: string;
    chatId: string;
    instanceId: string;
  }, result: SessionCommandResult) {
    const state = this.resolveRuntimeState(input.workspaceId, input.instanceId).state;
    if (state?.client && state.connected && result.card?.actions?.length && state.cardActionsEnabled) {
      await this.outboundTransport.sendSessionCommandCard(
        state,
        input.chatId,
        result.displayText,
        result.card.actions,
        this.options.getWorkspaceRouter().getThreadSessionKey(input.currentThreadId),
        input.currentThreadId,
      );
      return;
    }
    await this.sendImmediateCard(input.workspaceId, input.chatId, result.displayText, input.instanceId);
  }

  async sendOutboundMessage(workspaceId: string, input: ChannelOutboundMessageInput): Promise<ChannelOutboundMessageResult> {
    const state = this.resolveRuntimeState(workspaceId, input.route?.instanceId as string | undefined).state;
    if (!state?.client || !state.connected) {
      throw new Error(`Lark workspace is not connected: ${workspaceId}`);
    }
    const channelId = String(input.route?.channelId || '').trim();
    if (!channelId) {
      throw new Error('Missing Lark target channel id');
    }
    const messageIds: string[] = [];
    const attachments: NonNullable<ChannelOutboundMessageResult['attachments']> = [];
    for (const part of input.parts || []) {
      if (part.type === 'text') {
        const text = String(part.text || '').trim();
        if (text) {
          const chunks = splitMarkdownForLark(text);
          for (const chunk of chunks) {
            messageIds.push((await this.sendTextAsMessage(state, channelId, chunk)).messageId);
          }
        }
        continue;
      }
      if (part.type === 'file') {
        const sent = await this.outboundTransport.sendFilePart(state, channelId, part);
        messageIds.push(sent.messageId);
        attachments.push({
          kind: 'file',
          attachmentId: sent.fileKey,
          fileName: sent.file.fileName,
          fileSize: sent.file.fileSize,
          metadata: {
            fileKey: sent.fileKey,
          },
        });
      }
    }
    return {
      platform: 'lark',
      deliveryAcknowledgement: larkAcknowledgement(messageIds),
      workspaceId,
      channelId,
      participantId: input.route.participantId,
      messageIds: messageIds.filter(Boolean),
      attachments,
    };
  }

  async sendBotMessage(workspaceId: string, input: import('@cc/superai-contracts').ChannelBotMessageInput): Promise<import('@cc/superai-contracts').ChannelBotMessageResult> {
    const state = this.resolveRuntimeState(workspaceId, input.instanceId).state;
    if (!state?.client || !state.connected) throw new Error(`Lark bot runtime is not connected: ${workspaceId}/${input.instanceId}`);
    if (!input.channelId.startsWith('oc_')) throw new Error('Lark bot-to-bot delivery requires a shared group chat.');
    if (!input.recipientBotName.trim()) throw new Error('A Lark group bot name is required.');
    if (!input.text.trim() || Buffer.byteLength(input.text, 'utf8') > 24 * 1024) throw new Error('Lark bot protocol message must contain 1 to 24576 bytes.');
    const recipientBotOpenId = await this.outboundTransport.resolveBotMemberId(state, input.channelId, input.recipientBotName);
    const messageId = await this.outboundTransport.sendBotMessage(
      state,
      input.channelId,
      recipientBotOpenId,
      input.recipientBotName,
      input.text,
    );
    return {
      platform: 'lark',
      workspaceId,
      instanceId: input.instanceId,
      channelId: input.channelId,
      messageId,
      deliveryAcknowledgement: messageId ? 'confirmed' : 'unknown',
    };
  }

  async resolveBotMemberId(workspaceId: string, input: import('@cc/superai-contracts').ChannelBotMemberLookupInput): Promise<string> {
    const state = this.resolveRuntimeState(workspaceId, input.instanceId).state;
    if (!state?.client || !state.connected) throw new Error(`Lark bot runtime is not connected: ${workspaceId}/${input.instanceId}`);
    if (!input.channelId.startsWith('oc_')) throw new Error('Lark bot member lookup requires a shared group chat.');
    return this.outboundTransport.resolveBotMemberId(state, input.channelId, input.botName);
  }


  async onBridgeEvent(event: DesktopBridgeEvent) {
    const context = this.resolveBridgeEventContext(event);
    if (!context) {
      return;
    }
    const { sessionKey, route, state, platformKey: routePlatformKey } = context;
    const current = this.scheduleOutboundChain(sessionKey, async () => {
      const binding = await this.getBridgeBinding(route, routePlatformKey);
      if (!binding) {
        this.options.log?.(`localcore-lark bridge binding disappeared for sessionKey=${sessionKey}`);
        return;
      }
      const bridgeThreadId = route.threadId || binding.thread_id;
      if (this.isThreadBridgeMuted(bridgeThreadId)) {
        this.options.log?.(`localcore-lark bridge muted for thread=${bridgeThreadId} type=${event.type}`);
        return;
      }
      const turn = this.getOrCreateTurnState(sessionKey, binding.last_platform_message_id || undefined);
      if (event.replyCtx) {
        turn.replyCtx = event.replyCtx;
      }
      try {
        if (event.type === 'typing_start') {
          turn.messageId = undefined;
        }
        if (event.type === 'typing_start' && (turn.permissionMessageId || turn.awaitingPermission)) {
          if (turn.permissionMessageId) {
            await this.outboundTransport.patchTextCard(
              state,
              turn.permissionMessageId,
              '**工具确认已处理**\n\n继续生成中...',
              [],
              sessionKey,
              bridgeThreadId,
            );
          }
          turn.permissionMessageId = undefined;
          turn.awaitingPermission = false;
          // Start a fresh assistant message after permission approval so the
          // final answer appears after the confirmation flow in chat order.
          turn.messageId = undefined;
          await this.channelIdentity.clearPlatformThreadMessageId(route.workspaceId, route.chatId, route.platformUserId,routePlatformKey);
        }
        if (event.type === 'buttons') {
          const permissionCard = renderPermissionCard(turn, event, Boolean(state.cardActionsEnabled));
          if (permissionCard.text || permissionCard.buttonRows.length > 0) {
            if (!turn.permissionMessageId) {
              const createdId = await this.outboundTransport.sendTextAsCard(
                state,
                route.chatId,
                permissionCard.text,
                permissionCard.buttonRows,
                sessionKey,
                bridgeThreadId,
              );
              if (createdId) {
                turn.permissionMessageId = createdId;
                this.options.log?.(`localcore-lark sent permission card ${createdId} for sessionKey=${sessionKey}`);
              }
            } else {
              await this.outboundTransport.patchTextCard(
                state,
                turn.permissionMessageId,
                permissionCard.text,
                permissionCard.buttonRows,
                sessionKey,
                bridgeThreadId,
              );
              this.options.log?.(`localcore-lark patched permission card ${turn.permissionMessageId} for sessionKey=${sessionKey}`);
            }
          }
          this.consumeBridgeEvent(turn, event);
          return;
        }
        this.consumeBridgeEvent(turn, event);
        const renderedMessages = renderLarkBridgeEventMessages(turn, event, state.responseVisibility);
        for (const renderedMessage of renderedMessages) {
          if (!renderedMessage.text && renderedMessage.buttonRows.length === 0) {
            this.logEmptyRender(sessionKey, event.type);
            continue;
          }
          const existingMessageId = getLarkRenderedMessageId(turn, renderedMessage);
          const shouldThrottle =
            event.type === 'update_message' &&
            existingMessageId &&
            Date.now() - (turn.lastPatchedAtByMessageId[existingMessageId] || 0) < (
              renderedMessage.isFinal ? LARK_FINAL_PATCH_INTERVAL_MS : LARK_PROGRESS_PATCH_INTERVAL_MS
            );
          if (shouldThrottle) {
            continue;
          }
          if (existingMessageId && renderedMessage.updatePolicy === 'create-only') {
            continue;
          }
          if (!existingMessageId) {
            const sendAsPlainMessage = renderedMessage.delivery === 'message' && renderedMessage.buttonRows.length === 0;
            const sentMessage = sendAsPlainMessage
              ? await this.sendTextAsMessage(state, route.chatId, renderedMessage.text)
              : {
                  messageId: await this.outboundTransport.sendTextAsCard(state, route.chatId, renderedMessage.text, renderedMessage.buttonRows, sessionKey, bridgeThreadId),
                  renderKind: 'card',
                };
            const createdId = sentMessage.messageId;
            if (createdId) {
              setLarkRenderedMessageId(turn, renderedMessage, createdId);
              if (renderedMessage.isFinal) {
                await this.channelIdentity.updatePlatformThreadMessageId(route.workspaceId, route.chatId, route.platformUserId, createdId, routePlatformKey);
              }
              this.options.log?.(`localcore-lark sent new ${sentMessage.renderKind} message ${createdId} for sessionKey=${sessionKey}`);
            }
            continue;
          }
          if (renderedMessage.delivery === 'message') {
            continue;
          }
          await this.outboundTransport.patchTextCard(state, existingMessageId, renderedMessage.text, renderedMessage.buttonRows, sessionKey, bridgeThreadId);
          turn.lastPatchedAt = Date.now();
          turn.lastPatchedAtByMessageId[existingMessageId] = turn.lastPatchedAt;
          this.options.log?.(`localcore-lark patched card message ${existingMessageId} for sessionKey=${sessionKey}`);
        }
      } catch (error) {
        this.options.log?.(`localcore-lark bridge send failed for sessionKey=${sessionKey}: ${formatSafeError(error)}`);
      }
    });
    await current;
  }

  async handleInboundMessage(input: unknown) {
    const msg = input as LarkInboundMessage;
    const instanceId = msg.instanceId || 'default';
    const platformKey = msg.platformKey || channelPlatformKey('lark', instanceId);
    this.emitInboundMessageReceived(msg);
    const runtimeState = this.resolveRuntimeState(msg.workspaceId, instanceId).state;
    let binding: LarkWorkspaceBinding | undefined;
    try {
      binding = await this.getBinding(msg.workspaceId, instanceId);
    } catch (error) {
      if (!runtimeState) {
        throw error;
      }
      this.options.log?.(`localcore-lark using active runtime binding snapshot for ${msg.workspaceId}/${instanceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const authorization = await this.channelIdentity.authorizeInbound({
      identity: {
        workspaceId: msg.workspaceId,
        platformKey,
        platformUserId: msg.platformUserId,
        chatId: msg.chatId,
        displayName: msg.displayName,
      },
      autoApprove: Boolean(binding?.autoApprove || runtimeState?.autoApprove),
      authorizedUserIdPrefix: 'lark-user',
      generatePairingCode: () => this.generatePairingCode(),
      onStateChanged: () => this.notifyRuntimeStateChanged(),
    });
    if (authorization.status === 'pending') {
      await this.sendImmediateCard(
        msg.workspaceId,
        msg.chatId,
        renderPendingPairingCard(authorization.pairingCode),
        instanceId,
      );
      return; // { paired: false };
    }
    if (authorization.autoApproved) {
      this.options.log?.(`localcore-lark auto-approved user for ${msg.workspaceId}: ${msg.platformUserId}`);
    }
    const authorized = authorization.authorized;
    if(!await this.admitInboundMessage({ workspaceId: msg.workspaceId, platformKey, chatId: msg.chatId,
      platformUserId: msg.platformUserId, messageId: msg.messageId, text: msg.text })) return;
    const commandAdmission = await this.admitLocalCommandEvent({
      workspaceId: msg.workspaceId, platformKey, instanceId, chatId: msg.chatId,
      platformUserId: msg.platformUserId, text: msg.text, messageId: msg.messageId,
    });
    if (commandAdmission.duplicate) return;

    const router = this.options.getWorkspaceRouter();
    const { threadId, normalizedText, effectiveSessionKey } = await this.resolveInboundThreadAndSession({
      workspaceId: msg.workspaceId,
      platformKey,
      platformUserId: msg.platformUserId,
      chatId: msg.chatId,
      displayName: msg.displayName,
      text: msg.text,
      authorized,
      fallbackTitlePrefix: 'Lark',
    });
    const route: LarkThreadRoute = {
      workspaceId: msg.workspaceId,
      instanceId,
      platformKey,
      platformUserId: msg.platformUserId,
      chatId: msg.chatId,
      threadId,
    };
    this.threadRouting.set(effectiveSessionKey, route);
    const acknowledgement = this.createTurnState(effectiveSessionKey, msg.messageId);
    await this.addAcknowledgementReaction(msg.workspaceId, msg.messageId, acknowledgement, instanceId);
    if (
      await this.handleSessionCommandOrAction({
        route,
        text: msg.text,
        normalizedText,
        displayName: msg.displayName,
        platformLabel: 'Lark',
        commandAdmissionKey: commandAdmission.key,
        platformMessageId: msg.messageId,
      })
    ) {
      return;
    }
    await this.channelIdentity.clearPlatformThreadMessageId(msg.workspaceId, msg.chatId, msg.platformUserId,platformKey);
    await router.sendThreadMessage(threadId, createChannelThreadMessageInput(msg.text, msg.contentParts), {
      requestId: msg.messageId ? `channel:${platformKey}:${msg.messageId}` : undefined,
      channelRoute: {
        type: 'channel.chat',
        channelId: msg.chatId,
        participantId: msg.platformUserId,
        metadata: { platform: platformKey },
      },
    });
    return; // { paired: true, threadId };
  }




  private async createSdkClientResult(binding: LarkWorkspaceBinding): Promise<LocalCoreLarkConnectionResult> {
    try {
      const mod = await this.getLarkModule();
      const client = new mod.Client({
        appId: binding.appId,
        appSecret: binding.appSecret,
        appType: mod.AppType.SelfBuild,
        domain: mod.Domain.Feishu,
      });
      await client.auth.v3.appAccessToken.internal({ data: { app_id: binding.appId, app_secret: binding.appSecret } });
      return {
        success: true,
        platform: 'lark',
        workspaceId: binding.workspaceId,
        instanceId: binding.instanceId,
        appId: binding.appId,
      };
    } catch (error) {
      return {
        success: false,
        platform: 'lark',
        workspaceId: binding.workspaceId,
        instanceId: binding.instanceId,
        appId: binding.appId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  protected async startWorkspace(binding: LarkWorkspaceBinding) {
    const key = runtimeKey(binding.workspaceId, binding.instanceId);
    await this.stopWorkspaceKey(key);
    const status: LarkRuntimeState = {
      workspaceId: binding.workspaceId,
      instanceId: binding.instanceId,
      displayName: binding.displayName,
      platformKey: binding.platformKey,
      enabled: true,
      status: 'starting',
      connected: false,
      appId: binding.appId,
      autoApprove: binding.autoApprove,
      cardActionsEnabled: binding.cardActionsEnabled,
      groupReplyAll: binding.groupReplyAll,
      responseVisibility: binding.responseVisibility,
      downloadsDir: binding.downloadsDir,
      botOpenId: binding.botOpenId,
    };
    this.runtime.set(key, status);
    this.notifyRuntimeStateChanged();
    try {
      this.options.log?.(`localcore-lark starting workspace=${binding.workspaceId} app=${maskLarkAppId(binding.appId)} cardActions=${binding.cardActionsEnabled}`);
      const mod = await this.getLarkModule();
      status.client = new mod.Client({
        appId: binding.appId,
        appSecret: binding.appSecret,
        appType: mod.AppType.SelfBuild,
        domain: mod.Domain.Feishu,
      });
      try {
        status.botOpenId = await this.fetchBotOpenId(status);
        binding.botOpenId = status.botOpenId;
        this.options.log?.(`localcore-lark bot identified for ${binding.workspaceId}/${binding.instanceId}: ${status.botOpenId}`);
      } catch (error) {
        this.options.log?.(`localcore-lark bot identity lookup failed for ${binding.workspaceId}/${binding.instanceId}; group mention filtering may be limited: ${error instanceof Error ? error.message : String(error)}`);
      }
      status.eventDispatcher = new mod.EventDispatcher({
        encryptKey: binding.encryptKey || '',
        verificationToken: binding.verificationToken || '',
        loggerLevel: mod.LoggerLevel.info,
      });
      status.eventDispatcher.register({
        'im.message.receive_v1': async (data: Record<string, unknown>) => {
          this.options.log?.(`localcore-lark received im.message.receive_v1 for ${binding.workspaceId}/${binding.instanceId}: ${summarizeLarkInboundPayload(data)}`);
          void this.handleMessageEvent(binding.workspaceId, binding.instanceId, binding.platformKey, data).catch((error) => {
            this.options.log?.(`localcore-lark inbound message failed for ${binding.workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
          });
          return {};
        },
        'card.action.trigger': async (data: Record<string, unknown>) => {
          this.options.log?.(`localcore-lark received card.action.trigger for ${binding.workspaceId}/${binding.instanceId}`);
          void this.handleCardActionEvent(binding.workspaceId, binding.instanceId, data);
          return {};
        },
      });
      this.options.log?.(`localcore-lark event dispatcher registered for ${binding.workspaceId}`);
      status.wsClient = new mod.WSClient({
        appId: binding.appId,
        appSecret: binding.appSecret,
        domain: mod.Domain.Feishu,
        loggerLevel: mod.LoggerLevel.info,
      });
      attachLarkWsDiagnostics(binding.workspaceId, status.wsClient, this.options.log);
      this.options.log?.(`localcore-lark ws starting for ${binding.workspaceId}`);
      await status.wsClient.start({
        eventDispatcher: status.eventDispatcher,
      });
      status.status = 'running';
      status.connected = true;
      status.connectedAt = new Date().toISOString();
      this.clearRuntimeError(status);
      this.options.log?.(`localcore-lark ws ready for ${binding.workspaceId}`);
    } catch (error) {
      status.status = 'error';
      status.connected = false;
      const errorInfo = toLocalCoreErrorInfo(
        error instanceof LocalCoreError
          ? error
          : new LocalCoreError('channel_auth_failed', error instanceof Error ? error.message : String(error), {
            userMessage: 'Lark is not connected.',
            suggestedAction: 'Check app credentials and restart the Lark gateway.',
            details: { workspaceId: binding.workspaceId, instanceId: binding.instanceId },
          }),
        'channel_auth_failed',
      );
      this.setRuntimeError(status, errorInfo);
      this.options.log?.(`localcore-lark start failed for ${binding.workspaceId}: ${status.lastError}`);
    }
    this.notifyRuntimeStateChanged();
  }






  private async handleMessageEvent(workspaceId: string, instanceIdOrData: string | Record<string, unknown>, platformKeyOrData?: string | Record<string, unknown>, maybeData?: Record<string, unknown>) {
    await this.inboundHandler.handleMessageEvent(workspaceId, instanceIdOrData, platformKeyOrData, maybeData);
  }

  private async downloadMessageImage(workspaceId: string, messageId: string, imageKey: string, instanceId?: string): Promise<ChannelInboundContentPart> {
    return this.inboundHandler.downloadMessageImage(workspaceId, messageId, imageKey, instanceId);
  }

  private async downloadMessageFile(workspaceId: string, messageId: string, fileKey: string, fileName: string, instanceId?: string): Promise<ChannelInboundContentPart> {
    return this.inboundHandler.downloadMessageFile(workspaceId, messageId, fileKey, fileName, instanceId);
  }

  private async fetchBotOpenId(state: LarkRuntimeState) {
    const response = await state.client.request({
      url: '/open-apis/bot/v3/info',
      method: 'GET',
    });
    const bot = response?.bot || response?.data?.bot;
    const openId = String(bot?.open_id || bot?.openId || '').trim();
    if (!openId) {
      throw new Error('Lark bot info response did not include bot.open_id');
    }
    return openId;
  }

  protected createScheduledTurnState(sessionKey: string): LarkTurnState {
    return createLarkTurnState(sessionKey);
  }

  protected collectBindings(config: DesktopConnectConfig | null | undefined): LarkWorkspaceBinding[] {
    return collectLarkWorkspaceBindings(config, {
      defaultCardActionsEnabled: this.defaultCardActionsEnabled,
    });
  }

  protected async buildStatusObject(state: LarkRuntimeState, _resolved: { instanceId: string }): Promise<LocalCoreLarkGatewayStatus> {
    const resolved = this.resolveRuntimeState(state.workspaceId, state.instanceId);
    const binding = resolved.state;
    const platformKey = binding?.platformKey || channelPlatformKey('lark', resolved.instanceId);
    const pairings = (await this.channelIdentity.listPendingPairingRows(state.workspaceId))
      .filter((row) => row.platform === platformKey);
    const users = await this.channelIdentity.listAuthorizedUsers(state.workspaceId, platformKey);
    return {
      workspaceId: state.workspaceId,
      platform: 'lark',
      instanceId: resolved.instanceId,
      displayName: binding?.displayName,
      enabled: Boolean(binding?.enabled),
      connected: Boolean(binding?.connected),
      status: binding?.status || 'disabled',
      appId: binding?.appId || '',
      botOpenId: binding?.botOpenId,
      lastError: binding?.lastError,
      lastErrorInfo: binding?.lastErrorInfo,
      lastErrorAt: binding?.lastErrorAt,
      connectedAt: binding?.connectedAt,
      pendingPairings: pairings.length,
      authorizedUsers: users.length,
    };
  }

  protected createDisabledState(binding: LarkWorkspaceBinding): LarkRuntimeState {
    return {
      workspaceId: binding.workspaceId,
      instanceId: binding.instanceId,
      displayName: binding.displayName,
      platformKey: binding.platformKey,
      enabled: false,
      status: 'disabled',
      connected: false,
      appId: binding.appId,
      autoApprove: binding.autoApprove,
      cardActionsEnabled: binding.cardActionsEnabled,
      groupReplyAll: binding.groupReplyAll,
      responseVisibility: binding.responseVisibility,
      downloadsDir: binding.downloadsDir,
      botOpenId: binding.botOpenId,
    };
  }

  protected async stopWorkspaceTransport(state: LarkRuntimeState): Promise<void> {
    this.options.log?.(`localcore-lark stopping workspace=${state.workspaceId}/${state.instanceId} status=${state.status}`);
    try {
      await state.wsClient?.stop?.();
      this.options.log?.(`localcore-lark stopped workspace=${state.workspaceId}/${state.instanceId}`);
    } catch (error) {
      this.options.log?.(`localcore-lark stop failed for ${state.workspaceId}/${state.instanceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  protected resetStateToStopped(state: LarkRuntimeState, _key: string): void {
    Object.assign(state, {
      enabled: false,
      status: 'stopped' as const,
      connected: false,
      appId: state.appId,
      autoApprove: state.autoApprove,
      cardActionsEnabled: state.cardActionsEnabled,
      groupReplyAll: state.groupReplyAll,
      botOpenId: state.botOpenId,
    });
  }

  protected refreshSameIdentityBinding(state: LarkRuntimeState, binding: LarkWorkspaceBinding): void {
    refreshLarkResponseVisibility(state, binding.responseVisibility, this.threadRouting, this.outboundTurns);
  }

  protected isSameIdentity(state: LarkRuntimeState, binding: LarkWorkspaceBinding): boolean {
    return state.appId === binding.appId;
  }

  private async getLarkModule() {
    if (!this.larkModulePromise) {
      this.larkModulePromise = import('@larksuiteoapi/node-sdk');
    }
    return this.larkModulePromise;
  }

  private async sendTextAsMessage(
    state: LarkRuntimeState,
    chatId: string,
    text: string,
  ) {
    return this.outboundTransport.sendTextAsMessage(state, chatId, text);
  }

  private generatePairingCode() {
    return String(randomInt(100000, 1000000));
  }

  private createTurnState(sessionKey: string, sourceMessageId?: string) {
    const turn = createLarkTurnState(sessionKey, sourceMessageId);
    this.outboundTurns.set(sessionKey, turn);
    return turn;
  }

  private getOrCreateTurnState(sessionKey: string, messageId?: string) {
    const existing = this.outboundTurns.get(sessionKey);
    if (existing) {
      if (messageId && !existing.sourceMessageId) {
        existing.sourceMessageId = messageId;
      }
      return existing;
    }
    return this.createTurnState(sessionKey, messageId);
  }

  private consumeBridgeEvent(turn: LarkTurnState, event: DesktopBridgeEvent) {
    consumeLarkBridgeEvent(turn, event, {
      mirrorPermissionStateInMainCard: this.mirrorPermissionStateInMainCard,
    });
  }

  private async handleCardActionEvent(workspaceId: string, instanceIdOrData: string | Record<string, unknown>, maybeData?: Record<string, unknown>) {
    const legacyCall = typeof instanceIdOrData === 'object';
    const instanceId = legacyCall ? 'default' : instanceIdOrData;
    const data = (legacyCall ? instanceIdOrData : maybeData) || {};
    try {
      const sessionAction = extractSessionCommandActionValue(data);
      if (sessionAction) {
        const route = this.threadRouting.get(sessionAction.sessionKey)
          || await this.routeFromThreadBinding(sessionAction.threadId, instanceId);
        if (!route) {
          this.options.log?.(`localcore-lark session card action ignored without route for thread=${sessionAction.threadId}`);
          return;
        }
        await this.executeSessionCommand({
          workspaceId,
          currentThreadId: sessionAction.threadId,
          text: sessionAction.command,
          defaultTitle: `Lark ${new Date().toLocaleTimeString()}`,
          defaultAgentType: await this.resolveDefaultAgentType(workspaceId, sessionAction.threadId),
          chatId: route.chatId,
          platformUserId: route.platformUserId,
          platformKey: route.platformKey,
          instanceId: route.instanceId,
        });
        this.options.log?.(`localcore-lark processed session card action for ${workspaceId}/${instanceId}: ${sessionAction.command}`);
        return;
      }
      const action = extractCardActionValue(data);
      if (!action) {
        return;
      }
      const router = this.options.getWorkspaceRouter();
      await this.markPermissionCardActionHandled(workspaceId, instanceId, data, action.event, action.value, action.response, action.threadId);
      await router.sendThreadAction(action.threadId, action.response);
      this.options.log?.(`localcore-lark processed card action for ${workspaceId}/${instanceId}: ${action.response}`);
    } catch (error) {
      this.options.log?.(`localcore-lark card action failed for ${workspaceId}/${instanceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async routeFromThreadBinding(threadId: string, instanceId: string): Promise<LarkThreadRoute | undefined> {
    const binding = await this.channelIdentity.getPlatformThreadBindingByThreadId(threadId);
    if (!binding || (binding.platform !== 'lark' && !binding.platform.startsWith('lark:'))) {
      return undefined;
    }
    const bindingInstanceId = extractChannelInstanceId(binding.platform, 'lark') || instanceId || 'default';
    return {
      workspaceId: binding.workspace_id,
      instanceId: bindingInstanceId,
      platformKey: binding.platform,
      platformUserId: binding.platform_user_id,
      chatId: binding.chat_id,
      threadId: binding.thread_id,
    };
  }

  private async markPermissionCardActionHandled(
    workspaceId: string,
    instanceId: string,
    rootPayload: Record<string, unknown>,
    payload: Record<string, unknown>,
    value: Record<string, unknown>,
    response: string,
    threadId: string,
  ) {
    const state = this.resolveRuntimeState(workspaceId, instanceId).state;
    if (!state?.client) {
      return;
    }
    const sessionKey = String(value.session_key || '').trim();
    const turn = sessionKey ? this.outboundTurns.get(sessionKey) : undefined;
    const messageId = extractCardActionMessageId(rootPayload, payload, value) || turn?.permissionMessageId;
    if (!messageId) {
      this.options.log?.(`localcore-lark could not find permission card message id for workspace=${workspaceId} sessionKey=${sessionKey || 'missing'}`);
      return;
    }
    try {
      await this.outboundTransport.patchTextCard(
        state,
        messageId,
        [
          '**工具确认已处理**',
          `已选择：${formatPermissionResponseLabel(response)}`,
          '等待代理继续执行...',
        ].join('\n\n'),
        [],
        sessionKey || undefined,
        threadId,
      );
      if (turn) {
        turn.awaitingPermission = false;
        turn.buttonRows = [];
      }
    } catch (error) {
      this.options.log?.(`localcore-lark failed to patch handled permission card ${messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sendImmediateCard(workspaceId: string, chatId: string, text: string, instanceId?: string) {
    const state = this.resolveRuntimeState(workspaceId, instanceId).state;
    if (!state?.client || !state.connected) {
      this.options.log?.(`localcore-lark immediate card skipped because workspace is not connected: ${workspaceId}`);
      return '';
    }
    try {
      return await this.outboundTransport.sendTextAsCard(state, chatId, text);
    } catch (error) {
      this.options.log?.(`localcore-lark immediate card failed for ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
      return '';
    }
  }

  private async addAcknowledgementReaction(workspaceId: string, messageId: string, turn: LarkTurnState, instanceId?: string) {
    const state = this.resolveRuntimeState(workspaceId, instanceId).state;
    if (!state?.client || !state.connected || !messageId) {
      return;
    }
    try {
      const response = await state.client.im.messageReaction.create({
        path: {
          message_id: messageId,
        },
        data: {
          reaction_type: {
            emoji_type: 'DONE',
          },
        },
      });
      turn.acknowledgementReactionId = String(response?.data?.reaction_id || '').trim() || undefined;
      this.options.log?.(`localcore-lark acknowledgement reaction added for message=${messageId}`);
    } catch (error) {
      this.options.log?.(`localcore-lark acknowledgement reaction failed for message=${messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private logEmptyRender(sessionKey: string, type: string) {
    const key = `${sessionKey}|${type}`;
    const now = Date.now();
    const lastAt = this.emptyRenderLogWindows.get(key);
    if (lastAt !== undefined && now - lastAt < LARK_EMPTY_RENDER_LOG_WINDOW_MS) {
      return;
    }
    this.emptyRenderLogWindows.set(key, now);
    if (this.emptyRenderLogWindows.size > 1000) {
      const oldestKey = this.emptyRenderLogWindows.keys().next().value;
      if (oldestKey) {
        this.emptyRenderLogWindows.delete(oldestKey);
      }
    }
    this.options.log?.(`localcore-lark bridge event produced empty render for sessionKey=${sessionKey} type=${type}`);
  }

}

function larkAcknowledgement(messageIds: string[]): 'confirmed' | 'unknown' {
  return messageIds.length > 0 && messageIds.every(Boolean) ? 'confirmed' : 'unknown';
}
