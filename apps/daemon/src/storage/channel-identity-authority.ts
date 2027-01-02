import { randomUUID } from 'node:crypto';
import type { LocalCorePairingRequest,LocalCoreAuthorizedUser } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { LocalPlatformPairingRow,LocalPlatformUserRow,LocalPlatformThreadBindingRow } from '../acp/store/acp-store-types.js';
import { projectAuthorizedUser } from '../acp/store/platform-projections.js';
import { resolveInboundChannelAuthorization,type InboundChannelIdentity,type InboundChannelAuthorizationResult } from '../channel/shared/inbound-authorization.js';

export type ChannelAuthorizationInput={identity:InboundChannelIdentity;autoApprove:boolean;authorizedUserIdPrefix:string;generatePairingCode:()=>string;pairingExpiryMs?:number;onStateChanged?:()=>void};
export interface ChannelIdentityAuthority {
 readonly supportsAdmissions:boolean;
 claimMessage(key:string,text:string):Promise<boolean>;
 claimCommand(key:string,text:string):Promise<boolean>;
 finishCommand(key:string,status:"completed"|"unknown"):Promise<void>;
 authorizeInbound(input:ChannelAuthorizationInput):Promise<InboundChannelAuthorizationResult>;
 getAuthorizedUser(workspaceId:string,userId:string,platform?:string):Promise<LocalPlatformUserRow|undefined>;
 listPendingPairingRows(workspaceId?:string):Promise<LocalPlatformPairingRow[]>;
 listPairingRequests(workspaceId?:string,platform?:string):Promise<LocalCorePairingRequest[]>;
 listAuthorizedUsers(workspaceId?:string,platform?:string):Promise<LocalCoreAuthorizedUser[]>;
 approvePairing(platform:string,code:string):Promise<LocalCoreAuthorizedUser>;
 rejectPairing(platform:string,code:string):Promise<{rejected:boolean}>;
 getPlatformThreadBinding(workspaceId:string,chatId:string,userId:string,platform?:string):Promise<LocalPlatformThreadBindingRow|undefined>;
 getPlatformThreadBindingByThreadId(threadId:string):Promise<LocalPlatformThreadBindingRow|undefined>;
 updateAuthorizedUserThread(workspaceId:string,userId:string,threadId:string,platform?:string):Promise<void>;
 upsertPlatformThreadBinding(input:Omit<LocalPlatformThreadBindingRow,'platform'> & {platform?:string}):Promise<void>;
 bindThread(input:LocalPlatformThreadBindingRow,mode:"activate"|"ifAbsent"):Promise<{threadId:string;createdBinding:boolean}>;
 updatePlatformThreadPreferredAgent(workspaceId:string,chatId:string,userId:string,agentType:string|null,platform?:string):Promise<void>;
 updatePlatformThreadPreferredProvider(workspaceId:string,chatId:string,userId:string,providerId:string|null,platform?:string):Promise<void>;
 updatePlatformThreadMessageId(workspaceId:string,chatId:string,userId:string,messageId:string,platform?:string):Promise<void>;
 clearPlatformThreadMessageId(workspaceId:string,chatId:string,userId:string,platform?:string):Promise<void>;
}
export function isPlatformScope(actual:string,platform:string){return actual===platform||actual.startsWith(platform+':');}
function checkedPairing(store:LocalCoreAcpStore,platform:string,code:string){
 const row=store.getPairingRequest(code);
 if(!row||!isPlatformScope(row.platform,platform))throw Error('Pairing code not found for this platform.');
 if(row.status!=='pending')throw Error('Pairing code is not pending.');
 return row;
}
export function sqliteChannelIdentityAuthority(store:LocalCoreAcpStore):ChannelIdentityAuthority{
 const atomic=<T>(fn:()=>T):T=>store.withChannelIdentityTransaction?store.withChannelIdentityTransaction(fn):fn();
 return {
  supportsAdmissions:Boolean(store.channelCommands),
  claimMessage:async(key,text)=>store.channelCommands?.claimMessage(key,text)??true,
  claimCommand:async(key,text)=>store.channelCommands?.claim(key,text)??true,
  finishCommand:async(key,status)=>{store.channelCommands?.finish(key,status);},
  authorizeInbound:async input=>{let changed=false;const result=atomic(()=>resolveInboundChannelAuthorization({...input,store,onStateChanged:()=>{changed=true;}}));if(changed)input.onStateChanged?.();return result;},
  getAuthorizedUser:async(...args)=>store.getAuthorizedUser(...args),
  listPendingPairingRows:async workspaceId=>{store.expirePendingPairings();return store.listPendingPairings(workspaceId);},
  listPairingRequests:async(...args)=>{store.expirePendingPairings();return store.listPairingRequests(...args);},
  listAuthorizedUsers:async(...args)=>store.listAuthorizedUsers(...args),
  approvePairing:async(platform,code)=>{
   // Persist expiry before the transaction that may reject a decision.
   store.expirePendingPairings();
   return atomic(()=>{
    const p=checkedPairing(store,platform,code);
    const old=store.getAuthorizedUser(p.workspace_id,p.platform_user_id,p.platform);
    const id=old?.id||platform+'-user-'+randomUUID();
    store.createAuthorizedUser({id,workspace_id:p.workspace_id,platform:p.platform,platform_user_id:p.platform_user_id,chat_id:p.chat_id,display_name:p.display_name,thread_id:old?.thread_id||null,authorized_at:new Date().toISOString()});
    store.updatePairingStatus(code,'approved');
    const row=store.getAuthorizedUser(p.workspace_id,p.platform_user_id,p.platform);if(!row)throw Error('Authorized user not found after approval.');
    return projectAuthorizedUser(row);
   });
  },
  rejectPairing:async(platform,code)=>{store.expirePendingPairings();return atomic(()=>{checkedPairing(store,platform,code);store.updatePairingStatus(code,'rejected');return {rejected:true};});},
  getPlatformThreadBinding:async(...args)=>store.getPlatformThreadBinding(...args),
  getPlatformThreadBindingByThreadId:async id=>store.getPlatformThreadBindingByThreadId(id),
  updateAuthorizedUserThread:async(...args)=>{store.updateAuthorizedUserThread(...args);},
  upsertPlatformThreadBinding:async input=>{store.upsertPlatformThreadBinding(input);},
  bindThread:async(input,mode)=>atomic(()=>{
   const old=store.getPlatformThreadBinding(input.workspace_id,input.chat_id,input.platform_user_id,input.platform);
   if(mode==='ifAbsent'&&old)return {threadId:old.thread_id,createdBinding:false};
   store.updateAuthorizedUserThread(input.workspace_id,input.platform_user_id,input.thread_id,input.platform);
   store.upsertPlatformThreadBinding(input);
   return {threadId:input.thread_id,createdBinding:!old};
  }),
  updatePlatformThreadPreferredAgent:async(...args)=>{store.updatePlatformThreadPreferredAgent(...args);},
  updatePlatformThreadPreferredProvider:async(...args)=>{store.updatePlatformThreadPreferredProvider(...args);},
  updatePlatformThreadMessageId:async(...args)=>{store.updatePlatformThreadMessageId(...args);},
  clearPlatformThreadMessageId:async(...args)=>{store.clearPlatformThreadMessageId(...args);},
 };
}
