import type { Pool, PoolClient } from 'pg';

export async function compatibilityLedgerExists(c:Pool|PoolClient) {
  return Boolean((await c.query("SELECT to_regclass('compat_submissions') AS relation")).rows[0]?.relation);
}
/** Call under the common thread lock for any mutating admission decision. */
export async function hasUnresolvedCompatibility(c:PoolClient,threadId:string) {
  if (!(await compatibilityLedgerExists(c))) return false;
  return Boolean((await c.query("SELECT 1 FROM compat_submissions WHERE thread_id=$1 AND status IN ('pending','dispatching','running','unknown') LIMIT 1",[threadId])).rowCount);
}
export async function legacyChannelLedgerExists(c:Pool|PoolClient){return Boolean((await c.query("SELECT to_regclass('legacy_channel_bindings') AS relation")).rows[0]?.relation);}
export async function hasLegacyChannelBinding(c:PoolClient,threadId:string){
 if(!await legacyChannelLedgerExists(c))return false;
 return Boolean((await c.query('SELECT 1 FROM legacy_channel_bindings WHERE thread_id=$1',[threadId])).rowCount);
}
export type NativeBoundaryBlock='native-runtime-unavailable'|'compatibility-receipt-unresolved'|'legacy-channel-bound';
/** A runtime ownership change is a durable fence, not an exceptional transaction retry. */
export async function nativeBoundaryBlock(c:PoolClient,threadId:string):Promise<NativeBoundaryBlock|undefined> {
  const row=(await c.query('SELECT agent_type FROM threads WHERE id=$1',[threadId])).rows[0];
  if(row?.agent_type!=='pi-durable')return 'native-runtime-unavailable';
  if(await hasUnresolvedCompatibility(c,threadId))return 'compatibility-receipt-unresolved';
  if(await hasLegacyChannelBinding(c,threadId))return 'legacy-channel-bound';
}
export function nativeBoundaryMessage(block:NativeBoundaryBlock) {
  if(block==='legacy-channel-bound')return 'Legacy channel thread requires scoped legacy channel ingress.';
  return block==='native-runtime-unavailable'?'Native runtime ownership is required.':'Unresolved compatibility receipt blocks native execution.';
}

/** All receipt statuses reserve their original request identity across runtime ownership changes.
 * Call while holding the same thread lock as admission. */
export async function compatibilityRequestExists(c:PoolClient,threadId:string,operationKind:string,requestId:string){
 if(!await compatibilityLedgerExists(c))return false;
 return Boolean((await c.query('SELECT 1 FROM compat_submissions WHERE thread_id=$1 AND operation_kind=$2 AND request_id=$3',[threadId,operationKind,requestId])).rowCount);
}
export async function nativeRequestExists(c:PoolClient,threadId:string,operationKind:string,requestId:string){
 return Boolean((await c.query('SELECT 1 FROM thread_submissions WHERE thread_id=$1 AND operation_kind=$2 AND request_id=$3',[threadId,operationKind,requestId])).rowCount);
}
