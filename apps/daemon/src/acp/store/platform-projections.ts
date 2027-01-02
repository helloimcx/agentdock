import type { LocalCorePairingRequest,LocalCoreAuthorizedUser } from '@cc/superai-contracts';
import type { LocalPlatformPairingRow,LocalPlatformUserRow } from './acp-store-types.js';
export function projectAuthorizedUser(row:LocalPlatformUserRow):LocalCoreAuthorizedUser{
 return {id:row.id,workspaceId:row.workspace_id,platform:row.platform,participantId:row.platform_user_id,channelId:row.chat_id,platformUserId:row.platform_user_id,chatId:row.chat_id,displayName:row.display_name,threadId:row.thread_id||undefined,authorizedAt:row.authorized_at};
}
export function projectPairing(row:LocalPlatformPairingRow):LocalCorePairingRequest{
 return {code:row.code,workspaceId:row.workspace_id,platform:row.platform,participantId:row.platform_user_id,channelId:row.chat_id,platformUserId:row.platform_user_id,chatId:row.chat_id,displayName:row.display_name,requestedAt:row.requested_at,expiresAt:row.expires_at,status:row.status};
}
