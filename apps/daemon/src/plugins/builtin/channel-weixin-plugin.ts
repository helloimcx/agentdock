import type { ChannelIdentityAuthority } from '../../storage/channel-identity-authority.js';
import type { DesktopConnectConfig } from '@cc/superai-contracts';
import type { ChannelPlugin } from '@cc/plugin-sdk';
import { LocalCoreWeixinGateway } from '../../channel/weixin/local-core-weixin-gateway.js';
import type { LocalCoreAcpStore } from '../../acp/local-core-acp-store.js';
import type { WorkspaceRouter } from '../../router/workspace-router.js';
import { createBuiltinChannelPlugin } from '../../channel/shared/plugin.js';

export function createBuiltinWeixinChannelPlugin(options: {
  store: LocalCoreAcpStore;
  channelIdentity?:ChannelIdentityAuthority;
  readConfig: () => Promise<DesktopConnectConfig | null | undefined>;
  getWorkspaceRouter: () => WorkspaceRouter;
  log?: (message: string) => void;
}): ChannelPlugin {
  return createBuiltinChannelPlugin({
    manifest: {
      id: 'builtin.channel-weixin',
      kind: 'channel',
      version: '0.1.0',
      provides: [
        'channel:weixin',
      ],
      configSchema: {
        fields: [],
      },
    },
    channels: [
      {
        id: 'channel.weixin',
        platform: 'weixin',
        routeType: 'channel.chat',
        displayName: 'LocalCore WeChat',
      },
    ],
    createChannel: (ctx) => new LocalCoreWeixinGateway({
      store: options.store,
      channelIdentity:options.channelIdentity,
      readConfig: options.readConfig,
      getWorkspaceRouter: options.getWorkspaceRouter,
      eventBus: ctx.bus,
      log: options.log,
    }),
  });
}
