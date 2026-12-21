export const MASKED_SECRET = '••••••••';
export const REDACTED_SECRET = '[REDACTED_SECRET]';

const rememberedSecrets = new Set<string>();
const SENSITIVE_ENV_KEY_PATTERN = /(?:^|_)(?:API_KEY|ACCESS_KEY|PRIVATE_KEY|SECRETS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)(?:_|$)/i;
const NON_SECRET_ENV_SUFFIX = /(?:_FILE|_MODE|_ORIGINS|_DIR|_PATH|_URL)$/i;
const SENSITIVE_VALUE_KEY_PATTERN = /(?:^|[_-])(?:api[_-]?key|apikey|app[_-]?secret|appsecret|client[_-]?secret|clientsecret|secrets?|token|access[_-]?token|refresh[_-]?token|csrf[_-]?token|csrftoken|password|passwd|proxy[_-]?password|proxy[_-]?username|verification[_-]?token|encrypt(?:ion)?[_-]?key|authorization|credentials?)(?=$|[_-])/i;
const SENSITIVE_TEXT_KEY_PATTERN = '(?:api[_-]?key|apikey|app[_-]?secret|appsecret|client[_-]?secret|clientsecret|secret|token|access[_-]?token|refresh[_-]?token|csrf[_-]?token|csrftoken|password|passwd|proxy[_-]?password|verification[_-]?token|encrypt[_-]?key)';

export function maskSecret(value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) return '';
  return MASKED_SECRET;
}

export function isMaskedSecret(value: unknown): boolean {
  return typeof value === 'string' && (value === MASKED_SECRET || value.trim().length === 0);
}

/**
 * Keeps resolved/imported secret values eligible for log, error and response
 * redaction. Values are never serialized and are retained for the lifetime of
 * the daemon process so an active credential is never silently evicted after
 * later secrets are registered.
 */
export function registerSecretForRedaction(value: string): void {
  if (typeof value !== 'string') return;
  const normalized = value.trim();
  if (normalized.length < 4 || isMaskedSecret(normalized)) return;
  rememberedSecrets.add(normalized);
}

export function clearRememberedSecretsForTests(): void {
  rememberedSecrets.clear();
}

function collectEnvironmentSecrets(): string[] {
  if (typeof process === 'undefined' || !process.env) return [];
  const secrets: string[] = [];
  for (const [key, raw] of Object.entries(process.env)) {
    if (!raw || NON_SECRET_ENV_SUFFIX.test(key) || !SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    const value = raw.trim();
    if (value.length >= 8 && !isMaskedSecret(value)) secrets.push(value);
  }
  return secrets;
}

export function redactSecretsInText(input: string, knownSecrets?: Iterable<string>): string {
  if (typeof input !== 'string' || input.length === 0) return input;

  let output = redactKnownSecretsInText(input, knownSecrets);
  output = output.replace(
    new RegExp(`("${SENSITIVE_TEXT_KEY_PATTERN}"\\s*:\\s*")([^"]*)(")`, 'gi'),
    `$1${REDACTED_SECRET}$3`,
  );
  output = output.replace(
    new RegExp(`((?:${SENSITIVE_TEXT_KEY_PATTERN})\\s*[=:]\\s*)([^\\s&;,"'}]+)`, 'gi'),
    `$1${REDACTED_SECRET}`,
  );
  output = output.replace(
    new RegExp(`(--${SENSITIVE_TEXT_KEY_PATTERN}(?:=|\\s+))(["']?)([^\\s"']+)\\2`, 'gi'),
    `$1$2${REDACTED_SECRET}$2`,
  );
  return output;
}

/**
 * Redacts only credential values already known to the process plus standard
 * bearer/API-key shapes. Use this for transport payloads where field names such
 * as `csrfToken` or a one-time hook token are intentionally returned.
 */
export function redactKnownSecretsInText(input: string, knownSecrets?: Iterable<string>): string {
  if (typeof input !== 'string' || input.length === 0) return input;

  let output = input;
  const known = [...new Set(
    [...rememberedSecrets, ...collectEnvironmentSecrets(), ...(knownSecrets ?? [])]
      .filter((secret): secret is string => typeof secret === 'string' && secret.length > 0 && !isMaskedSecret(secret)),
  )].sort((left, right) => right.length - left.length);

  if (known.length > 0) {
    const pattern = new RegExp(known.map(escapeRegExp).join('|'), 'g');
    output = output.replace(pattern, REDACTED_SECRET);
  }

  output = output.replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED_SECRET}`);
  output = output.replace(/\bsk-[A-Za-z0-9][A-Za-z0-9._-]{3,}/gi, REDACTED_SECRET);
  return output;
}

export function redactSecretsInValue<T>(value: T, knownSecrets?: Iterable<string>): T {
  return redactValue(value, new Set(knownSecrets ?? []), new WeakSet(), 0) as T;
}

function redactValue(
  value: unknown,
  knownSecrets: Set<string>,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    return redactSecretsInText(value, knownSecrets);
  }
  if (value === null || typeof value !== 'object' || depth >= 12) {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, knownSecrets, seen, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_VALUE_KEY_PATTERN.test(key) && typeof entry !== 'object') {
      result[key] = entry ? REDACTED_SECRET : entry;
      continue;
    }
    if (SENSITIVE_VALUE_KEY_PATTERN.test(key) && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      result[key] = REDACTED_SECRET;
      continue;
    }
    result[key] = redactValue(entry, knownSecrets, seen, depth + 1);
  }
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
