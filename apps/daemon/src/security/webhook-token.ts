import { createHash, timingSafeEqual } from 'node:crypto';
import { isMaskedSecret } from './secret-redaction.js';

const WEBHOOK_TOKEN_HASH_FIELD = 'tokenHash';
const WEBHOOK_TOKEN_CONFIGURED_FIELD = 'webhookTokenConfigured';

const HASH_PREFIX = 'sha256:';
const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;

export interface SealedWebhookSourceConfig {
  sourceConfig: Record<string, unknown>;
  issuedToken?: string;
}

export function hashWebhookToken(token: string): string {
  return `${HASH_PREFIX}${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function normalizeWebhookTokenInput(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const token = value.trim();
  if (!token || isMaskedSecret(token)) return undefined;
  return token;
}

export function extractWebhookToken(sourceConfig: Record<string, unknown> | undefined): string | undefined {
  return normalizeWebhookTokenInput(sourceConfig?.token);
}

export function sealWebhookSourceConfig(
  sourceConfig: Record<string, unknown> | undefined,
  previousSourceConfig?: Record<string, unknown>,
): SealedWebhookSourceConfig {
  const next = { ...(sourceConfig || {}) };
  const issuedToken = normalizeWebhookTokenInput(next.token);
  delete next.token;
  delete next[WEBHOOK_TOKEN_CONFIGURED_FIELD];

  const previousToken = normalizeWebhookTokenInput(previousSourceConfig?.token);
  const previousHash = storedWebhookTokenHash(previousSourceConfig?.[WEBHOOK_TOKEN_HASH_FIELD]);
  const incomingHash = storedWebhookTokenHash(next[WEBHOOK_TOKEN_HASH_FIELD]);
  const tokenHash = issuedToken
    ? hashWebhookToken(issuedToken)
    : incomingHash || previousHash || (previousToken ? hashWebhookToken(previousToken) : undefined);

  if (tokenHash) {
    next[WEBHOOK_TOKEN_HASH_FIELD] = tokenHash;
  } else {
    delete next[WEBHOOK_TOKEN_HASH_FIELD];
  }
  return {
    sourceConfig: next,
    ...(issuedToken ? { issuedToken } : {}),
  };
}

export function publicWebhookSourceConfig(sourceConfig: Record<string, unknown>): Record<string, unknown> {
  const present = Boolean(
    storedWebhookTokenHash(sourceConfig[WEBHOOK_TOKEN_HASH_FIELD])
    || normalizeWebhookTokenInput(sourceConfig.token),
  );
  const publicConfig = { ...sourceConfig };
  delete publicConfig.token;
  delete publicConfig[WEBHOOK_TOKEN_HASH_FIELD];
  delete publicConfig[WEBHOOK_TOKEN_CONFIGURED_FIELD];
  if (present) {
    publicConfig[WEBHOOK_TOKEN_CONFIGURED_FIELD] = true;
  }
  return publicConfig;
}

export function webhookTokenMatches(
  providedToken: string | undefined,
  storedSourceConfig: Record<string, unknown> | undefined,
): boolean {
  const cleanToken = normalizeWebhookTokenInput(providedToken);
  if (!cleanToken || !storedSourceConfig) return false;
  const providedDigest = createHash('sha256').update(cleanToken, 'utf8').digest();
  const storedHash = storedWebhookTokenHash(storedSourceConfig[WEBHOOK_TOKEN_HASH_FIELD]);
  if (storedHash) {
    return timingSafeEqual(providedDigest, Buffer.from(storedHash.slice(HASH_PREFIX.length), 'hex'));
  }
  const legacyToken = normalizeWebhookTokenInput(storedSourceConfig.token);
  if (!legacyToken) return false;
  const legacyDigest = createHash('sha256').update(legacyToken, 'utf8').digest();
  return timingSafeEqual(providedDigest, legacyDigest);
}

function storedWebhookTokenHash(value: unknown): string | undefined {
  return typeof value === 'string' && HASH_PATTERN.test(value) ? value : undefined;
}
