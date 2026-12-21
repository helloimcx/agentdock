import fs from 'node:fs';
import path from 'node:path';
import type { DesktopConnectConfig } from '@cc/superai-contracts';
import { collectPlatformOptions, type PreparedPlatformOption } from '../shared/collect-platform-options.js';
import {
  loadWeixinCredentials,
  WeixinCredentialManager,
  type WeixinLegacyMigrationResult,
} from './credentials.js';
import type {
  WeixinCredentialContext,
  WeixinCredentialResolver,
  WeixinCredentials,
  WeixinSecretStore,
  WeixinWorkspaceBinding,
} from './types.js';

export {
  saveWeixinCredentials,
} from './credentials.js';

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const LONG_POLL_TIMEOUT_MS = 35_000;

function getDefaultWeixinStateDir() {
  return path.join(process.cwd(), 'weixin-monitor');
}

export function getWeixinBufPath(binding: WeixinWorkspaceBinding): string {
  return path.join(binding.stateDir, `${binding.accountId}.buf`);
}

export function loadWeixinBuf(binding: WeixinWorkspaceBinding): string {
  try {
    return fs.readFileSync(getWeixinBufPath(binding), 'utf-8');
  } catch {
    return '';
  }
}

export function saveWeixinBuf(binding: WeixinWorkspaceBinding, buf: string): void {
  const dir = binding.stateDir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getWeixinBufPath(binding), buf, 'utf-8');
}

function resolveWeixinStateDir(options: Record<string, unknown>): string {
  const configured = String(options.state_dir || '').trim();
  return configured || getDefaultWeixinStateDir();
}

function trimOption(value: unknown): string {
  return String(value ?? '').trim();
}

function firstNonEmptyText(...values: unknown[]): string {
  for (const value of values) {
    const text = trimOption(value);
    if (text) return text;
  }
  return '';
}

function resolveLongPollTimeout(value: unknown): number {
  return Number(value || LONG_POLL_TIMEOUT_MS) || LONG_POLL_TIMEOUT_MS;
}

function resolveWeixinBindingCredentials(
  context: WeixinCredentialContext,
  resolveCredentials?: WeixinCredentialResolver,
): WeixinCredentials | null {
  if (!resolveCredentials) {
    return loadWeixinCredentials(context.workspaceId, context.stateDir, context.instanceId);
  }
  try {
    return resolveCredentials(context);
  } catch {
    return null;
  }
}

export function migrateWeixinLegacyCredentials(
  config: DesktopConnectConfig | null | undefined,
  secretStore: WeixinSecretStore,
  log?: (message: string) => void,
): WeixinLegacyMigrationResult[] {
  const manager = new WeixinCredentialManager({ secretStore, log });
  return collectPlatformOptions(config, 'weixin').map((entry) => manager.importLegacy({
    workspaceId: entry.workspaceId,
    instanceId: entry.instanceId,
    stateDir: resolveWeixinStateDir(entry.options),
  }));
}

export function collectWeixinWorkspaceBindings(
  config: DesktopConnectConfig | null | undefined,
  resolveCredentials?: WeixinCredentialResolver,
): WeixinWorkspaceBinding[] {
  return collectPlatformOptions(config, 'weixin')
    .map((entry) => createWeixinWorkspaceBinding(entry, resolveCredentials));
}

function createWeixinWorkspaceBinding(
  entry: PreparedPlatformOption,
  resolveCredentials?: WeixinCredentialResolver,
): WeixinWorkspaceBinding {
  const { project, options: p, instanceId, workspaceId, platformKey, displayName } = entry;
  const stateDir = resolveWeixinStateDir(p);
  const credentials = resolveWeixinBindingCredentials({
    workspaceId,
    instanceId,
    stateDir,
  }, resolveCredentials);
  return {
    workspaceId,
    instanceId,
    displayName,
    platformKey,
    token: firstNonEmptyText(p.token, credentials?.token),
    accountId: firstNonEmptyText(p.account_id, credentials?.botId, 'qr-login'),
    baseUrl: firstNonEmptyText(p.base_url, credentials?.baseUrl, DEFAULT_BASE_URL),
    cdnBaseUrl: trimOption(p.cdn_base_url || DEFAULT_CDN_BASE_URL),
    allowFrom: trimOption(p.allow_from || '*'),
    routeTag: trimOption(p.route_tag),
    longPollTimeoutMs: resolveLongPollTimeout(p.long_poll_timeout_ms),
    stateDir,
    proxy: trimOption(p.proxy),
    proxyUsername: trimOption(p.proxy_username),
    proxyPassword: trimOption(p.proxy_password),
    enabled: true,
    project,
  };
}
