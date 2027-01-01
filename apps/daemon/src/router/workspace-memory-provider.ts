import type { DesktopMemoryProvider } from '@cc/superai-contracts';
import type { AgentMcpServerConfig } from '@cc/plugin-sdk';
import { createHash } from 'node:crypto';

const MEMORY_PROVIDER_ENV = 'AGENTDOCK_MEMORY_PROVIDER';
const MEMORY_SERVER_ENV = 'AGENTDOCK_MEMORY_SERVER';
export const MEMORY_PROVIDER_ENV_KEYS = [MEMORY_PROVIDER_ENV, MEMORY_SERVER_ENV] as const;
const INTERNAL_MCP_SERVERS = new Set(['agentdock-lac-control', 'agentdock-remote-mesh']);

/** Resolve only explicit workspace policy; external MCP registration alone does not select it. */
export function resolveWorkspaceMemoryProvider(raw: unknown, servers: AgentMcpServerConfig[]): DesktopMemoryProvider {
  if (raw === undefined) return { type: 'native' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid memory_provider.');
  const input = raw as Record<string, unknown>;
  if (input.type === 'native' && input.server === undefined) return { type: 'native' };
  if (input.type !== 'mcp' || typeof input.server !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.server)) {
    throw new Error('Invalid memory_provider: expected native or mcp with a server name.');
  }
  const server = input.server;
  if (INTERNAL_MCP_SERVERS.has(server.toLowerCase())) throw new Error('Memory provider cannot use a reserved internal server.');
  const selected = servers.find((entry) => entry.name === server && entry.enabled !== false);
  if (!selected) throw new Error('Memory provider requires a named enabled MCP server.');
  validateMemoryEndpoint(selected);
  return { type: 'mcp', server };
}

function validateMemoryEndpoint(selected: AgentMcpServerConfig) {
  if (selected.type !== 'http' && selected.type !== 'sse') return;
  let endpoint: URL | undefined;
  try { endpoint = new URL(selected.url || ''); } catch { /* Invalid endpoint. */ }
  if (!endpoint?.hostname || !['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error('Memory provider requires a valid HTTP(S) MCP endpoint.');
  }
}

export function memoryProviderEnvironment(provider?: DesktopMemoryProvider): Record<string, string> {
  return { [MEMORY_PROVIDER_ENV]: provider?.type || 'native', [MEMORY_SERVER_ENV]: provider?.type === 'mcp' ? provider.server : '' };
}

export function usesExternalMemory(env: NodeJS.ProcessEnv): boolean {
  return env[MEMORY_PROVIDER_ENV] === 'mcp';
}

/** Sign only the selected MCP descriptor, including secrets by hash, never raw values. */
export function memoryProviderSessionFingerprint(provider: DesktopMemoryProvider | undefined, servers: AgentMcpServerConfig[] = []): string | undefined {
  if (provider?.type !== 'mcp') return undefined;
  const descriptor = servers.find((server) => server.name === provider.server);
  return createHash('sha256').update(JSON.stringify([provider, descriptor])).digest('hex');
}
