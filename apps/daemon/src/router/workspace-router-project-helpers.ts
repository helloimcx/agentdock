import type {
  ChannelInboundMessageContent,
  DesktopProjectConfig,
} from '@cc/superai-contracts';
import { resolveAgentRuntimeDefinition } from '../agents/registry.js';
import { normalizeAgentType } from '../agents/shared/definition.js';
import type { WorkspaceRoute } from './workspace-router-types.js';

export function withProviderOverride(project: DesktopProjectConfig, providerId: string): DesktopProjectConfig {
  const options = project.agent?.options && typeof project.agent.options === 'object'
    ? { ...(project.agent.options as Record<string, unknown>) }
    : {};
  return {
    ...project,
    agent: {
      ...(project.agent || {}),
      options: {
        ...options,
        provider_id: providerId,
      },
    },
  };
}

export function withAgentTypeOverride(project: DesktopProjectConfig, agentType: string): DesktopProjectConfig {
  const configuredType = project.agent?.type;
  const configuredAgent = resolveAgentRuntimeDefinition(configuredType)?.agentType ?? normalizeAgentType(configuredType);
  const selectedAgent = resolveAgentRuntimeDefinition(agentType)?.agentType ?? normalizeAgentType(agentType);
  if (selectedAgent === configuredAgent) {
    return project;
  }
  const options = project.agent?.options && typeof project.agent.options === 'object'
    ? { ...(project.agent.options as Record<string, unknown>) }
    : {};
  delete options.command;
  delete options.args;
  return {
    ...project,
    agent: {
      ...(project.agent || {}),
      type: agentType,
      options,
    },
  };
}

export function withThreadWorkspacePath(route: WorkspaceRoute, workspacePath: string): WorkspaceRoute {
  const workDir = String(workspacePath || '').trim();
  if (!workDir) {
    return route;
  }
  return {
    ...route,
    config: {
      ...route.config,
      workDir,
      sandbox: route.config.sandbox
        ? {
            ...route.config.sandbox,
            workspaceHostPath: workDir,
          }
        : route.config.sandbox,
    },
  };
}

export function isLocalSlashCommand(content: string | ChannelInboundMessageContent) {
  const text = typeof content === 'string' ? content : String(content.displayText || '');
  const normalized = text.trim().toLowerCase();
  return normalized === '/agent'
    || normalized.startsWith('/agent ')
    || normalized === '/provider'
    || normalized.startsWith('/provider ')
    || normalized === '/mode'
    || normalized.startsWith('/mode ');
}
