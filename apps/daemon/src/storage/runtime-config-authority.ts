import type { DesktopConnectConfig, RuntimeConfigState, WorkspaceRegistryEntry } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import { normalizeMcpServerOptions } from '../router/workspace-route-config.js';
import { resolveWorkspaceMemoryProvider } from '../router/workspace-memory-provider.js';

export type ConfigMutation=(config:DesktopConnectConfig)=>DesktopConnectConfig;
/** One configuration authority for the Core's normal controller, routing, channels and commands. */
export interface RuntimeConfigAuthority {
 read():Promise<RuntimeConfigState>;
 save(config:DesktopConnectConfig):Promise<RuntimeConfigState>;
 update(change:ConfigMutation):Promise<RuntimeConfigState>;
 listRegistry():Promise<WorkspaceRegistryEntry[]>;
}
export function validateRuntimeConfiguration(config:DesktopConnectConfig){
 for(const project of Array.isArray(config.projects)?config.projects:[]){
  resolveWorkspaceMemoryProvider(project.agent?.options?.memory_provider,normalizeMcpServerOptions(project.agent?.options?.mcp_servers));
 }
 return config;
}
export function sqliteRuntimeConfigAuthority(store:Pick<LocalCoreAcpStore,'readRuntimeConfig'|'updateRuntimeConfigAndRegistry'|'listWorkspaceRegistry'>):RuntimeConfigAuthority{
 return {
  read:async()=>store.readRuntimeConfig(),
  listRegistry:async()=>store.listWorkspaceRegistry(),
  save:async(config)=>store.updateRuntimeConfigAndRegistry(()=>validateRuntimeConfiguration(config)),
  update:async(change)=>store.updateRuntimeConfigAndRegistry(current=>validateRuntimeConfiguration(change(current))),
 };
}
