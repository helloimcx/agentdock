import { createHmac, timingSafeEqual } from 'node:crypto';
import type { LocalAiCoreRoute } from '../server-routes.js';
import { resolveRunCapabilitySecret } from './auth-config.js';

const CAPABILITY_PREFIX = 'agentdock-run-v1';
const DEFAULT_TTL_MS = 30 * 60 * 1000;

export interface RunCapabilityInput {
  runId: string;
  threadId: string;
  workspaceId?: string;
  allowedRoutes?: readonly string[];
  ttlMs?: number;
  now?: number;
  secret?: string;
}

export interface RunCapabilityPayload {
  readonly v: 1;
  readonly runId: string;
  readonly threadId: string;
  readonly workspaceId?: string;
  readonly routes: readonly string[];
  readonly iat: number;
  readonly exp: number;
}

/**
 * Routes an agent runtime may reach with a short-lived Run capability. Resource
 * carrying routes are additionally bound to the Run/Thread/Workspace encoded in
 * the token; administrative control-plane routes are never included.
 */
const RUN_CAPABILITY_ROUTES = [
  'thread.get',
  'thread.runtime.snapshot',
  'thread.runtime.watch',
  'thread.messages.send',
  'thread.actions.send',
  'thread.handoffs.list',
  'thread.handoffs.pending',
  'run.interrupt',
  'runs.trace.get',
  'runs.spans.list',
  'workspace.memory.pages.list',
  'workspace.memory.pages.get',
  'workspace.memory.pages.write',
  'workspace.memory.pages.delete',
  'workspace.memory.query',
  'workspace.memory.sync',
] as const;

function base64UrlEncode(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function signPayload(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(`${CAPABILITY_PREFIX}.${encodedPayload}`)
    .digest();
}

function signatureMatches(expected: Buffer, supplied: Buffer): boolean {
  const expectedHash = createHmac('sha256', 'agentdock-run-capability-compare').update(expected).digest();
  const suppliedHash = createHmac('sha256', 'agentdock-run-capability-compare').update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash);
}

export function issueRunCapability(input: RunCapabilityInput): string {
  const secret = input.secret || resolveRunCapabilitySecret();
  if (!secret) {
    throw new Error('Run capability signing secret is not configured.');
  }
  if (!input.runId || !input.threadId) {
    throw new Error('Run capability requires runId and threadId.');
  }
  const now = input.now ?? Date.now();
  const ttlMs = Math.min(Math.max(1_000, input.ttlMs ?? DEFAULT_TTL_MS), 24 * 60 * 60 * 1000);
  const payload: RunCapabilityPayload = {
    v: 1,
    runId: input.runId,
    threadId: input.threadId,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    routes: input.allowedRoutes ? [...input.allowedRoutes] : [...RUN_CAPABILITY_ROUTES],
    iat: now,
    exp: now + ttlMs,
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const signature = base64UrlEncode(signPayload(encoded, secret));
  return `${CAPABILITY_PREFIX}.${encoded}.${signature}`;
}

function decodeSuppliedSignature(signature: string): Buffer | null {
  try {
    return Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
}

function decodeCapabilityPayloadRecord(encoded: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function isValidCapabilityPayloadRecord(record: Record<string, unknown>, now: number): boolean {
  if (record.v !== 1 || typeof record.runId !== 'string' || typeof record.threadId !== 'string') {
    return false;
  }
  if (typeof record.exp !== 'number' || record.exp <= now) {
    return false;
  }
  if (!Array.isArray(record.routes) || record.routes.some((entry) => typeof entry !== 'string')) {
    return false;
  }
  return true;
}

function mapCapabilityPayload(record: Record<string, unknown>): RunCapabilityPayload {
  return {
    v: 1,
    runId: record.runId as string,
    threadId: record.threadId as string,
    ...(typeof record.workspaceId === 'string' ? { workspaceId: record.workspaceId } : {}),
    routes: record.routes as string[],
    iat: typeof record.iat === 'number' ? record.iat : 0,
    exp: record.exp as number,
  };
}

export function verifyRunCapability(
  token: string,
  secret: string,
  now = Date.now(),
): RunCapabilityPayload | null {
  if (!token.startsWith(`${CAPABILITY_PREFIX}.`) || !secret) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [, encoded, signature] = parts;
  const supplied = decodeSuppliedSignature(signature);
  if (!supplied) {
    return null;
  }
  const expected = signPayload(encoded, secret);
  if (supplied.length !== expected.length || !signatureMatches(expected, supplied)) {
    return null;
  }
  const record = decodeCapabilityPayloadRecord(encoded);
  if (!record || !isValidCapabilityPayloadRecord(record, now)) {
    return null;
  }
  return mapCapabilityPayload(record);
}

export function runCapabilityAllowsRoute(payload: RunCapabilityPayload, route: LocalAiCoreRoute): boolean {
  if (!payload.routes.includes(route.name)) {
    return false;
  }
  const record = route as unknown as Record<string, unknown>;
  if (typeof record.threadId === 'string' && record.threadId !== payload.threadId) {
    return false;
  }
  if (typeof record.runId === 'string' && record.runId !== payload.runId) {
    return false;
  }
  if (typeof record.workspaceId === 'string') {
    return Boolean(payload.workspaceId) && record.workspaceId === payload.workspaceId;
  }
  return true;
}
