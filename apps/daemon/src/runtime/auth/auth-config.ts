import { lstatSync, readFileSync } from 'node:fs';

type LocalCoreAuthMode = 'required' | 'observe' | 'off';

export interface LocalCoreAuthConfigInput {
  mode?: LocalCoreAuthMode;
  controlToken?: string;
  externalToken?: string;
  runTokenSecret?: string;
  allowedOrigins?: readonly string[];
  desktopMode?: boolean;
  sessionTtlMs?: number;
  maxLoginAttempts?: number;
  loginWindowMs?: number;
  includeDefaultDevOrigins?: boolean;
}

export interface ResolvedLocalCoreAuthConfig {
  readonly mode: LocalCoreAuthMode;
  readonly controlToken: string;
  readonly externalToken: string;
  readonly runTokenSecret: string;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly desktopMode: boolean;
  readonly sessionTtlMs: number;
  readonly maxLoginAttempts: number;
  readonly loginWindowMs: number;
  readonly warnings: readonly string[];
}

const DEFAULT_ALLOWED_ORIGINS = [
  'http://127.0.0.1:5173',
  'http://localhost:5173',
] as const;

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_LOGIN_ATTEMPTS = 10;
const DEFAULT_LOGIN_WINDOW_MS = 5 * 60 * 1000;

function isLoopbackHost(host: string) {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function normalizeOrigin(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return '';
    }
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function parseAuthMode(raw: string | undefined): { mode: LocalCoreAuthMode; warning?: string } {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) {
    return { mode: 'required' };
  }
  if (value === 'required' || value === 'observe' || value === 'off') {
    return { mode: value };
  }
  return {
    mode: 'required',
    warning: `Unknown AGENTDOCK_API_AUTH_MODE "${value}"; falling back to required authentication.`,
  };
}

function readSecretFile(path: string, envVar: string): string {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error(`${envVar} does not point to a readable file.`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${envVar} must not be a symbolic link.`);
  }
  if (!stat.isFile()) {
    throw new Error(`${envVar} must point to a regular file.`);
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8').trim();
  } catch {
    throw new Error(`${envVar} could not be read.`);
  }
  if (!content) {
    throw new Error(`${envVar} is empty.`);
  }
  return content;
}

/**
 * Reads a token-family env pair with FILE precedence. An explicitly configured
 * but unreadable FILE value fails closed instead of falling back to the inline
 * variable.
 */
export function resolveTokenEnvValue(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string, envVar: string) => string = readSecretFile,
): string {
  const fileVar = `${name}_FILE`;
  const filePath = String(env[fileVar] || '').trim();
  if (filePath) {
    return readFile(filePath, fileVar);
  }
  return String(env[name] || '').trim();
}

export function resolveRunCapabilitySecret(env: NodeJS.ProcessEnv = process.env): string {
  const dedicated = resolveTokenEnvValue('AGENTDOCK_RUN_TOKEN_SECRET', env);
  if (dedicated) {
    return dedicated;
  }
  return resolveTokenEnvValue('AGENTDOCK_API_TOKEN', env);
}

function resolveAuthMode(
  input: LocalCoreAuthConfigInput,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): LocalCoreAuthMode {
  const parsedMode = input.mode
    ? { mode: input.mode }
    : parseAuthMode(env.AGENTDOCK_API_AUTH_MODE);
  if (parsedMode.warning) {
    warnings.push(parsedMode.warning);
  }
  return parsedMode.mode;
}

function resolveConfiguredToken(
  explicitValue: string | undefined,
  envVar: string,
  env: NodeJS.ProcessEnv,
): string {
  return explicitValue !== undefined
    ? String(explicitValue).trim()
    : resolveTokenEnvValue(envVar, env);
}

function resolveAuthTokens(
  input: LocalCoreAuthConfigInput,
  env: NodeJS.ProcessEnv,
): { controlToken: string; externalToken: string; runTokenSecret: string } {
  const controlToken = resolveConfiguredToken(input.controlToken, 'AGENTDOCK_API_TOKEN', env);
  const explicitExternal = resolveConfiguredToken(
    input.externalToken,
    'AGENTDOCK_EXTERNAL_API_TOKEN',
    env,
  );
  const externalToken = explicitExternal || controlToken;
  const configuredRunTokenSecret = resolveConfiguredToken(
    input.runTokenSecret,
    'AGENTDOCK_RUN_TOKEN_SECRET',
    env,
  );
  const runTokenSecret = input.runTokenSecret !== undefined
    ? configuredRunTokenSecret
    : (configuredRunTokenSecret || controlToken);
  return { controlToken, externalToken, runTokenSecret };
}

function appendAuthModeWarnings(
  mode: LocalCoreAuthMode,
  controlToken: string,
  warnings: string[],
): void {
  if (mode === 'off') {
    warnings.push(
      'SECURITY WARNING: AGENTDOCK_API_AUTH_MODE=off disables control-plane authentication; use only for isolated local development.',
    );
  }
  if (mode !== 'required' && !controlToken && mode === 'observe') {
    warnings.push('Authentication observe mode is active without a control token; every protected route is unauthenticated.');
  }
}

function resolveDesktopMode(
  configured: boolean | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  return configured ?? /^(?:1|true|yes)$/i.test(String(env.AGENTDOCK_DESKTOP_MODE || '').trim());
}

function resolveAllowedOrigins(
  input: LocalCoreAuthConfigInput,
  desktopMode: boolean,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): Set<string> {
  const allowedOrigins = new Set<string>();
  const includeDefaults = input.includeDefaultDevOrigins ?? desktopMode;
  if (includeDefaults) {
    for (const origin of DEFAULT_ALLOWED_ORIGINS) {
      allowedOrigins.add(origin);
    }
  }
  const configuredOrigins = String(env.AGENTDOCK_ALLOWED_ORIGINS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const raw of [...configuredOrigins, ...(input.allowedOrigins || [])]) {
    const normalized = normalizeOrigin(raw);
    if (normalized) {
      allowedOrigins.add(normalized);
    } else {
      warnings.push(`Ignoring invalid CORS origin "${raw}".`);
    }
  }
  return allowedOrigins;
}

function resolveAuthLimits(input: LocalCoreAuthConfigInput): {
  sessionTtlMs: number;
  maxLoginAttempts: number;
  loginWindowMs: number;
} {
  return {
    sessionTtlMs: Math.max(60_000, input.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS),
    maxLoginAttempts: Math.max(1, input.maxLoginAttempts ?? DEFAULT_MAX_LOGIN_ATTEMPTS),
    loginWindowMs: Math.max(1_000, input.loginWindowMs ?? DEFAULT_LOGIN_WINDOW_MS),
  };
}

export function resolveAuthConfig(
  input: LocalCoreAuthConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLocalCoreAuthConfig {
  const warnings: string[] = [];
  const mode = resolveAuthMode(input, env, warnings);
  const tokens = resolveAuthTokens(input, env);
  appendAuthModeWarnings(mode, tokens.controlToken, warnings);
  const desktopMode = resolveDesktopMode(input.desktopMode, env);
  const allowedOrigins = resolveAllowedOrigins(input, desktopMode, env, warnings);
  const limits = resolveAuthLimits(input);

  return {
    mode,
    controlToken: tokens.controlToken,
    externalToken: tokens.externalToken,
    runTokenSecret: tokens.runTokenSecret,
    allowedOrigins,
    desktopMode,
    sessionTtlMs: limits.sessionTtlMs,
    maxLoginAttempts: limits.maxLoginAttempts,
    loginWindowMs: limits.loginWindowMs,
    warnings,
  };
}

export function assertAuthConfigForHost(host: string, config: ResolvedLocalCoreAuthConfig) {
  if (isLoopbackHost(host)) {
    return;
  }
  if (config.mode !== 'required') {
    throw new Error(
      `Remote binding on "${host}" requires AGENTDOCK_API_AUTH_MODE=required; mode "${config.mode}" is loopback-only.`,
    );
  }
  if (!config.controlToken) {
    throw new Error(
      `Remote binding on "${host}" requires AGENTDOCK_API_TOKEN or AGENTDOCK_API_TOKEN_FILE.`,
    );
  }
}

