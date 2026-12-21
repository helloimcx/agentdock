import { issueRunCapability } from './run-capability.js';
import { resolveRunCapabilitySecret } from './auth-config.js';

const DAEMON_PRIVATE_ENV_KEYS = new Set<string>([
  'AGENTDOCK_API_TOKEN',
  'AGENTDOCK_API_TOKEN_FILE',
  'AGENTDOCK_EXTERNAL_API_TOKEN',
  'AGENTDOCK_EXTERNAL_API_TOKEN_FILE',
  'AGENTDOCK_RUN_TOKEN_SECRET',
  'AGENTDOCK_RUN_TOKEN_SECRET_FILE',
  'AGENTDOCK_SECRETS_KEY',
  'AGENTDOCK_SECRETS_KEY_FILE',
  'AGENTDOCK_MESH_ADMIN_TOKEN',
  'AGENTDOCK_MESH_SHELL_TOKEN',
  'AGENTDOCK_COOKIE_SECURE',
  'AGENTDOCK_ALLOWED_ORIGINS',
  'AGENTDOCK_API_AUTH_MODE',
  'AGENTDOCK_SANDBOX_DB_PATH',
].map((key) => key.toUpperCase()));

function isDaemonPrivateEnvKey(key: string): boolean {
  return DAEMON_PRIVATE_ENV_KEYS.has(key.toUpperCase());
}

export function stripDaemonPrivateEnv(
  env: NodeJS.ProcessEnv | Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isDaemonPrivateEnvKey(key)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

export function buildRunCapabilityEnv(
  input: { runId: string; threadId: string; workspaceId?: string },
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!input.runId || !input.threadId) {
    return {};
  }
  const secret = resolveRunCapabilitySecret(env);
  if (!secret) {
    return {};
  }
  return {
    AGENTDOCK_RUN_TOKEN: issueRunCapability({
      runId: input.runId,
      threadId: input.threadId,
      workspaceId: input.workspaceId,
      secret,
    }),
  };
}
