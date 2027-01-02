import type { ChannelRoute } from '@cc/superai-contracts';
import type { LocalPlatformThreadBindingRow } from '../acp/store/acp-store-types.js';
import { channelPlatformKey } from '../channel/shared/channel-keys.js';

export function candidateChannelPlatforms(route:ChannelRoute){
 const raw=typeof route.metadata?.platform==='string'?route.metadata.platform:'';
 const fromKind=route.type?.startsWith('channel.')&&route.type!=='channel.chat'?route.type.slice('channel.'.length):'';
 const platform=raw||fromKind;
 if(!platform)return ['lark','weixin'].map(p=>channelPlatformKey(p,route.instanceId||'default'));
 return [validatedExplicitPlatform(platform,fromKind,route.instanceId)];
}
function validatedExplicitPlatform(platform:string,fromKind:string,instanceId?:string){
 const [base,instance,...rest]=platform.split(':');
 if(!['lark','weixin'].includes(base)||rest.length||instance===''||instance==='default'
   ||(fromKind&&fromKind!==base)||(instance&&instanceId&&instance!==instanceId)){
  throw Error('Inconsistent channel route platform scope.');
 }
 return instance?platform:channelPlatformKey(base,instanceId||'default');
}
export function bindingMatchesChannelRoute(binding:LocalPlatformThreadBindingRow|undefined,workspaceId:string,route?:ChannelRoute){
 if(!binding||binding.workspace_id!==workspaceId)return false;
 if(!route)return true;
 return binding.chat_id===route.channelId&&binding.platform_user_id===(route.participantId||'')&&candidateChannelPlatforms(route).includes(binding.platform);
}
