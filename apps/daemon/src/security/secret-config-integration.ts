import {
  normalizeDesktopPlatformType,
  type DesktopConnectConfig,
} from '@cc/superai-contracts';
import { isMaskedSecret, MASKED_SECRET } from './secret-redaction.js';

export const MODEL_PROVIDER_SECRET_PURPOSE = 'model-provider';
export const RUNTIME_CONFIG_SECRET_PURPOSE = 'runtime-config';

export class SecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretConfigError';
  }
}

type RuntimeConfigSecretKind = 'platform-option' | 'agent-env';

export interface RuntimeConfigSecretSlot {
  ref: string;
  purpose: typeof RUNTIME_CONFIG_SECRET_PURPOSE;
  ownerId: string;
  kind: RuntimeConfigSecretKind;
  workspaceId: string;
  platformType?: string;
  instanceId?: string;
  keyPath?: Array<string | number>;
  envKey?: string;
  metadata: Record<string, unknown>;
}

export interface RuntimeConfigSecretField {
  slot: RuntimeConfigSecretSlot;
  value: string;
  setValue(value: string): void;
}

const SENSITIVE_PLATFORM_OPTION_SUFFIXES = [
  'appsecretkey',
  'appsecret',
  'clientsecretkey',
  'clientsecret',
  'encryptkey',
  'encryptionkey',
  'verificationtoken',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'proxypassword',
  'proxycredentials',
  'privatekey',
  'secretkey',
  'apikey',
  'password',
  'passwd',
  'secret',
  'token',
  'credential',
  'credentials',
  'authorization',
];

const SENSITIVE_AGENT_ENV_SUFFIXES = [
  'apikey',
  'accesskey',
  'privatekey',
  'secretkey',
  'encryptionkey',
  'secret',
  'token',
  'password',
  'passwd',
  'credential',
  'credentials',
];

const REFERENCE_KEY_SUFFIX = /(?:env|ref|path|url|uri|file|dir|name|id)$/;
const SENSITIVE_AGENT_ENV_SEGMENT = /(?:^|[_-])(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(?:$|[_-])/i;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function encodeSecretRefSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[.!'()*~]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function providerApiKeySecretRef(providerId: string): string {
  return `provider:${encodeSecretRefSegment(providerId)}:api_key`;
}

export function providerEnvSecretRef(providerId: string, envKey: string): string {
  return `provider:${encodeSecretRefSegment(providerId)}:env:${encodeURIComponent(envKey)}`;
}

export function runtimeConfigAgentEnvSecretRef(workspaceId: string, envKey: string): string {
  return `runtime-config:${encodeSecretRefSegment(workspaceId)}:agent-env:${encodeURIComponent(envKey)}`;
}

export function runtimeConfigPlatformOptionSecretRef(
  workspaceId: string,
  platformType: string,
  instanceId: string,
  keyPath: ReadonlyArray<string | number>,
): string {
  const path = keyPath.map((segment) => encodeSecretRefSegment(String(segment))).join('.');
  return `runtime-config:${encodeSecretRefSegment(workspaceId)}:platform:${encodeSecretRefSegment(platformType)}:${encodeSecretRefSegment(instanceId)}:${path}`;
}

export function isSensitivePlatformOptionKey(key: string): boolean {
  const normalized = normalizeKeyName(key);
  if (!normalized || REFERENCE_KEY_SUFFIX.test(normalized)) return false;
  return SENSITIVE_PLATFORM_OPTION_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function isAgentEnvSecretKey(key: string): boolean {
  const normalized = normalizeKeyName(key);
  if (!normalized || REFERENCE_KEY_SUFFIX.test(normalized)) return false;
  if (SENSITIVE_AGENT_ENV_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  return SENSITIVE_AGENT_ENV_SEGMENT.test(key);
}

export function visitRuntimeConfigSecretFields(
  config: DesktopConnectConfig,
  visitor: (field: RuntimeConfigSecretField) => void,
): void {
  if (!isRecord(config)) return;
  const projects = Array.isArray(config.projects) ? config.projects : [];
  for (const project of projects) {
    if (!isRecord(project)) continue;
    const workspaceId = workspaceIdForProject(project);
    if (!workspaceId) continue;
    visitProjectPlatformSecrets(project, workspaceId, visitor);
    visitProjectAgentEnvSecrets(project, workspaceId, visitor);
  }
}

function visitProjectPlatformSecrets(
  project: Record<string, unknown>,
  workspaceId: string,
  visitor: (field: RuntimeConfigSecretField) => void,
): void {
  const platforms = Array.isArray(project.platforms) ? project.platforms : [];
  for (const platform of platforms) {
    if (!isRecord(platform)) continue;
    const platformType = normalizeDesktopPlatformType(
      typeof platform.type === 'string' ? platform.type : '',
    );
    if (!platformType) continue;
    const options = platform.options;
    if (!isRecord(options)) continue;
    const instanceId = resolvePlatformInstanceId(options, platformType);
    visitPlatformOptions(
      options,
      [],
      platformType,
      workspaceId,
      instanceId,
      visitor,
      new WeakSet(),
      0,
    );
  }
}

function visitProjectAgentEnvSecrets(
  project: Record<string, unknown>,
  workspaceId: string,
  visitor: (field: RuntimeConfigSecretField) => void,
): void {
  const agent = project.agent;
  if (!isRecord(agent)) return;
  const options = agent.options;
  if (!isRecord(options)) return;
  const env = options.env;
  if (!isRecord(env)) return;
  for (const [envKey, rawValue] of Object.entries(env)) {
    if (!isSafeObjectKey(envKey) || !isAgentEnvSecretKey(envKey)) continue;
    if (typeof rawValue !== 'string') continue;
    const ref = runtimeConfigAgentEnvSecretRef(workspaceId, envKey);
    visitor({
      slot: {
        ref,
        purpose: RUNTIME_CONFIG_SECRET_PURPOSE,
        ownerId: workspaceId,
        kind: 'agent-env',
        workspaceId,
        envKey,
        metadata: {
          kind: 'agent-env',
          workspaceId,
          envKey,
        },
      },
      value: rawValue,
      setValue: (next) => {
        env[envKey] = next;
      },
    });
  }
}

export function listRuntimeConfigSecretFields(
  config: DesktopConnectConfig,
): RuntimeConfigSecretField[] {
  const fields: RuntimeConfigSecretField[] = [];
  visitRuntimeConfigSecretFields(config, (field) => fields.push(field));
  return fields;
}

export function hasLegacyRuntimeConfigSecrets(config: DesktopConnectConfig): boolean {
  return listRuntimeConfigSecretFields(config).some((field) =>
    field.value.length > 0 && !isMaskedSecret(field.value),
  );
}

export function maskRuntimeConfigForPublic(input: DesktopConnectConfig): DesktopConnectConfig {
  const clone = cloneConfig(input);
  visitRuntimeConfigSecretFields(clone, (field) => {
    if (field.value.length > 0 && !isMaskedSecret(field.value)) {
      field.setValue(MASKED_SECRET);
    }
  });
  return clone;
}

export function restoreOmittedRuntimeConfigSecrets(
  input: DesktopConnectConfig,
  previous: DesktopConnectConfig,
): DesktopConnectConfig {
  const next = cloneConfig(input);
  const previousFields = listRuntimeConfigSecretFields(previous);
  if (previousFields.length === 0 || !isRecord(next)) return next;
  const projects = Array.isArray(next.projects) ? next.projects : [];

  for (const field of previousFields) {
    if (field.value.length === 0) continue;
    const slot = field.slot;
    const candidates = projects.filter((project) =>
      isRecord(project) && workspaceIdForProject(project) === slot.workspaceId,
    );
    for (const project of candidates) {
      if (!isRecord(project)) continue;
      if (slot.kind === 'agent-env') {
        restoreAgentEnvSlot(project, slot, field.value);
        break;
      }
      if (restorePlatformOptionSlot(project, slot, field.value)) break;
    }
  }

  return next;
}

export function cloneConfig(input: DesktopConnectConfig): DesktopConnectConfig {
  const source = isRecord(input) ? input : {};
  return JSON.parse(JSON.stringify(source)) as DesktopConnectConfig;
}

function visitPlatformOptions(
  container: Record<string, unknown> | unknown[],
  basePath: Array<string | number>,
  platformType: string,
  workspaceId: string,
  instanceId: string,
  visitor: (field: RuntimeConfigSecretField) => void,
  seen: WeakSet<object>,
  depth: number,
): void {
  if (depth > 24 || seen.has(container)) return;
  seen.add(container);

  if (Array.isArray(container)) {
    container.forEach((entry, index) => {
      if (isRecord(entry) || Array.isArray(entry)) {
        visitPlatformOptions(
          entry as Record<string, unknown> | unknown[],
          [...basePath, index],
          platformType,
          workspaceId,
          instanceId,
          visitor,
          seen,
          depth + 1,
        );
      }
    });
    return;
  }

  for (const [key, value] of Object.entries(container)) {
    if (!isSafeObjectKey(key)) continue;
    const keyPath = [...basePath, key];
    if (typeof value === 'string' && isSensitivePlatformOptionKey(key)) {
      const ref = runtimeConfigPlatformOptionSecretRef(
        workspaceId,
        platformType,
        instanceId,
        keyPath,
      );
      visitor({
        slot: {
          ref,
          purpose: RUNTIME_CONFIG_SECRET_PURPOSE,
          ownerId: workspaceId,
          kind: 'platform-option',
          workspaceId,
          platformType,
          instanceId,
          keyPath,
          metadata: {
            kind: 'platform-option',
            workspaceId,
            platformType,
            instanceId,
            path: keyPath,
          },
        },
        value,
        setValue: (next) => {
          container[key] = next;
        },
      });
      continue;
    }
    if (isRecord(value) || Array.isArray(value)) {
      visitPlatformOptions(
        value as Record<string, unknown> | unknown[],
        keyPath,
        platformType,
        workspaceId,
        instanceId,
        visitor,
        seen,
        depth + 1,
      );
    }
  }
}

function restoreAgentEnvSlot(
  project: Record<string, unknown>,
  slot: RuntimeConfigSecretSlot,
  value: string,
): void {
  if (!slot.envKey) return;
  const agent = project.agent;
  if (!isRecord(agent)) return;
  if (agent.options === undefined) {
    agent.options = {};
  }
  const options = agent.options;
  if (!isRecord(options)) return;
  if (options.env === undefined) {
    options.env = {};
  }
  const env = options.env;
  if (!isRecord(env)) return;
  if (env[slot.envKey] === undefined) {
    env[slot.envKey] = value;
  }
}

function restorePlatformOptionSlot(
  project: Record<string, unknown>,
  slot: RuntimeConfigSecretSlot,
  value: string,
): boolean {
  if (!slot.platformType || !slot.instanceId || !slot.keyPath) return false;
  const platforms = Array.isArray(project.platforms) ? project.platforms : [];
  for (const platform of platforms) {
    if (!isRecord(platform)) continue;
    const platformType = normalizeDesktopPlatformType(
      typeof platform.type === 'string' ? platform.type : '',
    );
    if (platformType !== slot.platformType) continue;
    if (platform.options === undefined) {
      if (slot.instanceId !== slot.platformType) continue;
      platform.options = {};
    }
    const options = platform.options;
    if (!isRecord(options)) continue;
    if (resolvePlatformInstanceId(options, platformType) !== slot.instanceId) continue;
    setPathIfMissing(options, slot.keyPath, value);
    return true;
  }
  return false;
}

function setPathIfMissing(
  root: Record<string, unknown> | unknown[],
  path: ReadonlyArray<string | number>,
  value: string,
): boolean {
  if (path.length === 0) return false;
  let current: Record<string, unknown> | unknown[] = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const segment = path[index];
    if (typeof segment === 'string' && !isSafeObjectKey(segment)) return false;
    const nextSegment = path[index + 1];
    let next = readPathSegment(current, segment);
    if (next === undefined) {
      next = typeof nextSegment === 'number' ? [] : {};
      writePathSegment(current, segment, next);
    }
    if (!isRecord(next) && !Array.isArray(next)) return false;
    current = next as Record<string, unknown> | unknown[];
  }
  const last = path[path.length - 1];
  if (typeof last === 'string' && !isSafeObjectKey(last)) return false;
  if (readPathSegment(current, last) !== undefined) return false;
  writePathSegment(current, last, value);
  return true;
}

function readPathSegment(
  container: Record<string, unknown> | unknown[],
  segment: string | number,
): unknown {
  if (Array.isArray(container)) {
    const index = typeof segment === 'number' ? segment : Number(segment);
    return Number.isInteger(index) ? container[index] : undefined;
  }
  return container[String(segment)];
}

function writePathSegment(
  container: Record<string, unknown> | unknown[],
  segment: string | number,
  value: unknown,
): void {
  if (Array.isArray(container)) {
    const index = typeof segment === 'number' ? segment : Number(segment);
    if (Number.isInteger(index) && index >= 0) container[index] = value;
    return;
  }
  container[String(segment)] = value;
}

function resolvePlatformInstanceId(options: Record<string, unknown>, platformType: string): string {
  for (const key of ['instance_id', 'app_id', 'agent_id']) {
    const value = options[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return platformType;
}

function workspaceIdForProject(project: Record<string, unknown>): string {
  const workspaceId = typeof project.workspace_id === 'string' ? project.workspace_id.trim() : '';
  if (workspaceId) return workspaceId;
  return typeof project.name === 'string' ? project.name.trim() : '';
}

function normalizeKeyName(key: string): string {
  return String(key || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeObjectKey(key: string): boolean {
  return !UNSAFE_OBJECT_KEYS.has(key);
}
