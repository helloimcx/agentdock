import type { ChannelRoute } from '@cc/superai-contracts';
import type { LocalPlatformThreadBindingRow } from '../acp/store/acp-store-types.js';
import { channelPlatformKey } from '../channel/shared/channel-keys.js';
function explicitPlatform(route:ChannelRoute){
 const raw=typeof route.metadata?.platform==='string'?route.metadata.platform:'';
 const fromKind=route.type?.startsWith('channel.')&&route.type!=='channel.chat'?route.type.slice('channel.'.length):'';
 const platform=raw||fromKind;
 return platform&&route.instanceId&&!platform.includes(':')?channelPlatformKey(platform,route.instanceId):platform;
}
export function candidateChannelPlatforms(route:ChannelRoute){
 const explicit=explicitPlatform(route);
 return explicit?[explicit]:['lark','weixin'].map(platform=>channelPlatformKey(platform,route.instanceId||'default'));
}
export function bindingMatchesChannelRoute(binding:LocalPlatformThreadBindingRow|undefined,workspaceId:string,route?:ChannelRoute){
 if(!binding||binding.workspace_id!==workspaceId)return false;
 if(!route)return true;
 return binding.chat_id===route.channelId&&binding.platform_user_id===(route.participantId||'')&&candidateChannelPlatforms(route).includes(binding.platform);
}
