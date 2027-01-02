import type { DesktopModelProvider,DesktopModelProviderInput } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
export interface ModelProviderAuthority{
 list():Promise<DesktopModelProvider[]>;
 get(id:string):Promise<DesktopModelProvider|undefined>;
 getSync?(id:string):DesktopModelProvider|undefined;
 upsert(input:DesktopModelProviderInput):Promise<DesktopModelProvider>;
 update(id:string,input:DesktopModelProviderInput):Promise<DesktopModelProvider>;
 remove(id:string):Promise<{deleted:boolean}>;
}
export function sqliteModelProviderAuthority(store:Pick<LocalCoreAcpStore,'listModelProviders'|'getModelProvider'|'upsertModelProvider'|'deleteModelProvider'>):ModelProviderAuthority{
 return {list:async()=>store.listModelProviders(),get:async id=>store.getModelProvider(id),getSync:id=>store.getModelProvider(id),upsert:async input=>store.upsertModelProvider(input),update:async(id,input)=>{if(!store.getModelProvider(id))throw Error("Provider not found.");return store.upsertModelProvider({...input,id});},remove:async id=>store.deleteModelProvider(id)};
}

export function coreProviderAuthority(store:Pick<LocalCoreAcpStore,'listModelProviders'|'getModelProvider'|'upsertModelProvider'|'deleteModelProvider'>,provided?:ModelProviderAuthority):ModelProviderAuthority{return provided??sqliteModelProviderAuthority(store);}
