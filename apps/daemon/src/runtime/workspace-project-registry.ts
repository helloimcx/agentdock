import { isAbsolute,resolve } from 'node:path';
import type { DesktopProjectConfig,DesktopConnectConfig,RuntimeConfigState,DesktopStandardsOptions,WorkspaceRegistryEntry,WorkspaceRegistryCreateInput,WorkspaceGitSummary,WorkspaceHealthSummary } from '@cc/superai-contracts';

interface ProjectRegistry {
  listWorkspaceRegistry(): WorkspaceRegistryEntry[];
  upsertWorkspaceRegistryEntry(input:WorkspaceRegistryCreateInput & {workspaceId?:string;deviceId:string;git?:WorkspaceGitSummary;health?:WorkspaceHealthSummary}): WorkspaceRegistryEntry;
  deleteWorkspaceRegistryEntry(workspaceId:string): unknown;
}

const PROJECT_SOURCE = 'runtime-project';

type ProjectMetadata = {
  source?: string;
  project?: DesktopProjectConfig;
  [key: string]: unknown;
};

export function projectWorkspaceId(project: DesktopProjectConfig) {
  return String(project.workspace_id || '').trim();
}

export function effectiveWorkspaceWorkDir(baseDir:string,project:DesktopProjectConfig){
  const raw=String(project.agent?.options?.work_dir||'.').trim()||'.';
  return isAbsolute(raw)?raw:resolve(baseDir,raw);
}

export function workspacePathFromProject(project: DesktopProjectConfig) {
  const options = project.agent?.options || {};
  for (const key of ['work_dir', 'workDir', 'cwd', 'path', 'workspacePath', 'root']) {
    const value = options[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * Assign a stable `workspace_id` to every project, reusing the id previously
 * registered under the same display name when the project does not carry one.
 */
function normalizeWorkspaceIds(
  store: Pick<ProjectRegistry, 'listWorkspaceRegistry'>,
  projects: DesktopProjectConfig[],
): DesktopProjectConfig[] {
  const existing = store.listWorkspaceRegistry();
  const byDisplayName = new Map(existing.map((entry) => [entry.displayName, entry]));
  return projects.map((project) => {
    const existingByName = byDisplayName.get(project.name);
    const workspaceId = projectWorkspaceId(project)
      || existingByName?.workspaceId
      || project.name;
    return { ...project, workspace_id: workspaceId };
  });
}

/**
 * Reconcile the workspace registry so it mirrors the projects from the
 * runtime configuration (the single source of truth stored in SQLite).
 *
 * The registry is a derived read-model: it is written only from here and
 * serves the desktop workspace list and workspace path lookups. Projects that
 * are no longer in the config are removed from the registry.
 */
function syncWorkspaceRegistry(
  store: ProjectRegistry,
  projects: DesktopProjectConfig[],
): DesktopProjectConfig[] {
  const existing = store.listWorkspaceRegistry();
  const managed = existing.filter((entry) => (entry.metadata as ProjectMetadata | undefined)?.source === PROJECT_SOURCE);
  const retainedIds = new Set<string>();

  const normalized = normalizeWorkspaceIds(store, projects).map((nextProject) => {
    const workspaceId = String(nextProject.workspace_id || '').trim();
    const previous = existing.find((entry) => entry.workspaceId === workspaceId);
    const path = workspacePathFromProject(nextProject);
    retainedIds.add(workspaceId);
    const configuredDeviceId = String(nextProject.device_id || nextProject.agent?.options?.device_id || '').trim();
    store.upsertWorkspaceRegistryEntry({
      workspaceId,
      displayName: nextProject.name,
      path,
      deviceId: configuredDeviceId || previous?.deviceId || 'local',
      defaultRuntimeId: nextProject.agent?.type,
      git: previous?.git,
      health: previous?.health,
      metadata: {
        ...(previous?.metadata || {}),
        source: PROJECT_SOURCE,
        project: nextProject,
      },
    });
    return nextProject;
  });

  for (const entry of managed) {
    if (!retainedIds.has(entry.workspaceId)) store.deleteWorkspaceRegistryEntry(entry.workspaceId);
  }
  return normalized;
}


export function persistRuntimeProjects(store:ProjectRegistry,config:DesktopConnectConfig,save:(value:DesktopConnectConfig)=>RuntimeConfigState){
  const projects=normalizeWorkspaceIds(store,Array.isArray(config.projects)?config.projects:[]);
  const next=save({...config,projects});
  syncWorkspaceRegistry(store,next.config.projects||[]);
  return next;
}

export function withWorkspaceStandards(config:DesktopConnectConfig,workspaceId:string,standards:DesktopStandardsOptions,registryEntry?:WorkspaceRegistryEntry):DesktopConnectConfig{
  const current=Array.isArray(config.projects)?config.projects:[];
  const matches=(project:DesktopProjectConfig)=>(projectWorkspaceId(project)||project.name)===workspaceId;
  if(current.some(matches)){
    return {...config,projects:current.map(project=>matches(project)?{...project,agent:{...project.agent,options:{...project.agent?.options,standards}}}:project)};
  }
  if(!registryEntry)return {...config,projects:current};
  return {...config,projects:[...current,{workspace_id:workspaceId,name:registryEntry.displayName||workspaceId,device_id:registryEntry.deviceId,agent:{type:registryEntry.defaultRuntimeId||'localcore-acp',options:{standards,...(registryEntry.path?{work_dir:registryEntry.path}:{})}},platforms:[]}]};
}
