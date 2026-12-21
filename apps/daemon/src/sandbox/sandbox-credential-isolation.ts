import type { DesktopProviderConfig } from '@cc/superai-contracts';
import type { AgentSandboxLaunchConfig } from '@cc/plugin-sdk';

const MODEL_PROVIDER_CREDENTIAL_ENV_KEYS = new Set([
  'AI_GATEWAY_API_KEY',
  'ANTHROPIC_ADMIN_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SECURITY_TOKEN',
  'AWS_SESSION_TOKEN',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AZURE_CLIENT_CERTIFICATE_PATH',
  'AZURE_CLIENT_SECRET',
  'AZURE_FEDERATED_TOKEN_FILE',
  'AZURE_OPENAI_AD_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'CEREBRAS_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLOUDFLARE_API_KEY',
  'COHERE_API_KEY',
  'DEEPSEEK_API_KEY',
  'FIREWORKS_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'HERMES_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACE_HUB_TOKEN',
  'KIMI_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY',
  'MISTRAL_API_KEY',
  'MOONSHOT_API_KEY',
  'OPENAI_ADMIN_KEY',
  'OPENAI_API_KEY',
  'OPENAI_API_TOKEN',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'PERPLEXITY_API_KEY',
  'SILICONFLOW_API_KEY',
  'TOGETHER_API_KEY',
  'XAI_API_KEY',
  'ZAI_API_KEY',
  'ZHIPU_API_KEY',
]);

const CREDENTIAL_ENV_SUFFIX_PATTERN = /(?:^|_)(?:API_KEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|SESSION_TOKEN|SECRET_ACCESS_KEY|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD)$/;
const BROAD_CREDENTIAL_KEY_PATTERN = /(?:^|_)(?:API_KEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|SESSION_TOKEN|TOKEN|SECRET|SECRET_ACCESS_KEY|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|ACCESS_KEY|PASSWORD|CREDENTIALS?)$/;
const OPENCODE_PROVIDER_API_KEY_PATTERN = /^AI_WORKSTATION_OPENCODE_[A-Z0-9_]+_API_KEY$/;
const CREDENTIAL_ARGUMENT_PATTERN = /^--?(?:api[-_]?key|api[-_]?token|auth[-_]?token|access[-_]?token|client[-_]?secret|secret|password|token)(?:=|$)/i;

type SandboxEnvSanitizationResult = {
  env: Record<string, string>;
  strippedKeys: string[];
};

export function isExplicitModelProviderCredentialEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  return MODEL_PROVIDER_CREDENTIAL_ENV_KEYS.has(normalized)
    || OPENCODE_PROVIDER_API_KEY_PATTERN.test(normalized);
}

function isModelProviderCredentialEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  return isExplicitModelProviderCredentialEnvKey(normalized)
    || CREDENTIAL_ENV_SUFFIX_PATTERN.test(normalized);
}

export function stripModelProviderCredentialEnv(
  env: NodeJS.ProcessEnv | Record<string, string>,
): SandboxEnvSanitizationResult {
  const sanitized: Record<string, string> = {};
  const strippedKeys: string[] = [];
  const strippedSecrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (isModelProviderCredentialEnvKey(key)) {
      strippedKeys.push(key);
      if (value.trim().length >= 6) strippedSecrets.add(value.trim());
      continue;
    }
    sanitized[key] = value;
  }
  for (const [key, value] of Object.entries(sanitized)) {
    if (containsProviderSecret(value, strippedSecrets)) {
      delete sanitized[key];
      strippedKeys.push(key);
    }
  }
  return { env: sanitized, strippedKeys };
}

export function stripModelProviderCredentialsFromSandboxConfig(
  config: AgentSandboxLaunchConfig,
): AgentSandboxLaunchConfig {
  const sanitizedEnv = stripModelProviderCredentialEnv(config.runtimeEnv).env;
  const configuredApiKeyEnv = String(config.apiKeyEnv || '').trim();
  if (configuredApiKeyEnv) delete sanitizedEnv[configuredApiKeyEnv];
  if (
    Object.keys(sanitizedEnv).length === Object.keys(config.runtimeEnv).length
    && Object.entries(sanitizedEnv).every(([key, value]) => config.runtimeEnv[key] === value)
  ) {
    return config;
  }
  return {
    ...config,
    runtimeEnv: sanitizedEnv,
  };
}

export function sanitizeManagedSandboxProviderEnv(input: {
  env: Record<string, string>;
  providers: DesktopProviderConfig[];
  runtimeSecretEnvKeys?: readonly string[];
}): SandboxEnvSanitizationResult {
  const { providerOwnedKeys, providerSecretValues } = collectProviderBoundary(input.providers);
  for (const key of input.runtimeSecretEnvKeys || []) {
    const normalized = String(key || '').trim();
    if (!normalized) continue;
    providerOwnedKeys.add(normalized);
    const value = input.env[normalized];
    if (value && value.trim().length >= 6) providerSecretValues.add(value.trim());
  }
  const sanitized: Record<string, string> = {};
  const strippedKeys: string[] = [];
  for (const [key, value] of Object.entries(input.env)) {
    if (shouldStripProviderEnv(key, value, providerOwnedKeys, providerSecretValues)) {
      strippedKeys.push(key);
      continue;
    }
    sanitized[key] = value;
  }
  return { env: sanitized, strippedKeys };
}

export function validateSandboxRuntimeArguments(input: {
  command: string;
  args: readonly string[];
  entrypoint: readonly string[];
  providers?: readonly DesktopProviderConfig[];
  runtimeSecretValues?: readonly string[];
}): void {
  const { providerSecretValues } = collectProviderBoundary([...(input.providers || [])]);
  for (const value of input.runtimeSecretValues || []) {
    const trimmed = String(value || '').trim();
    if (trimmed.length >= 6) providerSecretValues.add(trimmed);
  }
  const values = [input.command, ...input.args, ...input.entrypoint];
  for (const value of values) {
    if (containsProviderSecret(value, providerSecretValues)) {
      throw new Error('Sandbox runtime command, args, and entrypoint must not contain provider credentials.');
    }
  }
  for (let index = 0; index < input.args.length; index += 1) {
    const argument = input.args[index];
    if (!CREDENTIAL_ARGUMENT_PATTERN.test(argument)) continue;
    const hasInlineValue = argument.includes('=') && argument.split('=').slice(1).join('=').trim().length > 0;
    const nextValue = input.args[index + 1]?.trim();
    if (hasInlineValue || (nextValue && !nextValue.startsWith('-'))) {
      throw new Error('Sandbox runtime args must not pass credentials literally; use SecretStore/provider configuration.');
    }
  }
}

export function collectSandboxCredentialValues(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): readonly string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length < 6) continue;
    const normalized = key.trim().toUpperCase();
    if (
      isModelProviderCredentialEnvKey(normalized)
      || BROAD_CREDENTIAL_KEY_PATTERN.test(normalized)
    ) {
      values.add(trimmed);
    }
  }
  return [...values];
}

function collectProviderBoundary(providers: DesktopProviderConfig[]) {
  const providerOwnedKeys = new Set<string>();
  const providerSecretValues = new Set<string>();
  for (const provider of providers) {
    const apiKey = String(provider.api_key || '').trim();
    if (apiKey) {
      providerSecretValues.add(apiKey);
    }
    if (!provider.env || typeof provider.env !== 'object') {
      continue;
    }
    for (const [rawKey, rawValue] of Object.entries(provider.env)) {
      const key = String(rawKey || '').trim();
      const value = String(rawValue ?? '');
      if (!key) {
        continue;
      }
      providerOwnedKeys.add(key);
      if (isModelProviderCredentialEnvKey(key) && value) {
        providerSecretValues.add(value);
      }
    }
  }
  return { providerOwnedKeys, providerSecretValues };
}

function shouldStripProviderEnv(
  key: string,
  value: string,
  providerOwnedKeys: Set<string>,
  providerSecretValues: Set<string>,
) {
  return providerOwnedKeys.has(key)
    || isModelProviderCredentialEnvKey(key)
    || containsProviderSecret(value, providerSecretValues);
}

function containsProviderSecret(value: string, secrets: Set<string>): boolean {
  if (!value || secrets.size === 0) {
    return false;
  }
  for (const secret of secrets) {
    if (value.includes(secret)) {
      return true;
    }
  }
  return false;
}
