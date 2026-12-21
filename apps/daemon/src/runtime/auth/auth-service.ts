import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { LocalAiCoreRoute } from '../server-routes.js';
import type { ResolvedLocalCoreAuthConfig } from './auth-config.js';
import { classifyRouteAuth } from './route-policy.js';
import {
  runCapabilityAllowsRoute,
  verifyRunCapability,
  type RunCapabilityPayload,
} from './run-capability.js';
import { registerSecretForRedaction } from '../../security/secret-redaction.js';

const SESSION_COOKIE_NAME = 'agentdock_session';
const CSRF_HEADER_NAME = 'x-agentdock-csrf';
const SESSION_COOKIE_PATH = '/api/local/v1';
const MAX_ACTIVE_SESSIONS = 256;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type AuthPrincipal =
  | { readonly kind: 'public'; readonly principalId: string }
  | { readonly kind: 'control'; readonly via: 'bearer' | 'session'; readonly principalId: string }
  | { readonly kind: 'external'; readonly via: 'bearer'; readonly principalId: string }
  | { readonly kind: 'run-capability'; readonly payload: RunCapabilityPayload; readonly principalId: string }
  | { readonly kind: 'harness'; readonly principalId: string }
  | { readonly kind: 'anonymous'; readonly principalId: string };

export interface AuthDecision {
  readonly allowed: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly code?: string;
  readonly principal?: AuthPrincipal;
  readonly observedFailure?: boolean;
  readonly challenge?: boolean;
}

interface SessionRecord {
  readonly csrfToken: string;
  readonly expiresAt: number;
  lastSeenAt: number;
}

interface LoginAttemptWindow {
  count: number;
  resetAt: number;
}

export interface SessionInfo {
  readonly authenticated: boolean;
  readonly csrfToken?: string;
  readonly expiresAt?: string;
}

export interface LoginResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly code?: string;
  readonly setCookie?: string;
  readonly session?: {
    readonly csrfToken: string;
    readonly expiresAt: string;
  };
}

function hashToken(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function constantTimeTokenEquals(supplied: string, expected: string): boolean {
  if (!supplied || !expected) {
    return false;
  }
  const suppliedHash = hashToken(supplied);
  const expectedHash = hashToken(expected);
  return timingSafeEqual(suppliedHash, expectedHash);
}

function headerValue(req: Pick<IncomingMessage, 'headers'>, name: string): string {
  const raw = req.headers?.[name];
  if (Array.isArray(raw)) {
    return String(raw[0] || '').trim();
  }
  return String(raw || '').trim();
}

function extractBearerToken(req: Pick<IncomingMessage, 'headers'>): string {
  const authorization = headerValue(req, 'authorization');
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match ? match[1].trim() : '';
}

function parseCookieHeader(raw: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of String(raw || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name && value) {
      cookies.set(name, decodeURIComponent(value));
    }
  }
  return cookies;
}

function remoteAddressOf(req: Pick<IncomingMessage, 'socket'> & { ip?: string }): string {
  return String((req as { ip?: string }).ip || req.socket?.remoteAddress || 'unknown');
}

function isSecureRequest(req: Pick<IncomingMessage, 'headers'> & { socket?: { encrypted?: boolean } }): boolean {
  if (req.socket?.encrypted) {
    return true;
  }
  const forwarded = headerValue(req, 'x-forwarded-proto').split(',')[0]?.trim().toLowerCase();
  if (forwarded === 'https') {
    return true;
  }
  return /^(?:1|true)$/i.test(String(process.env.AGENTDOCK_COOKIE_SECURE || '').trim());
}

export class LocalCoreAuthService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly loginAttempts = new Map<string, LoginAttemptWindow>();

  constructor(private readonly config: ResolvedLocalCoreAuthConfig) {
    registerSecretForRedaction(config.controlToken);
    registerSecretForRedaction(config.externalToken);
    registerSecretForRedaction(config.runTokenSecret);
  }

  get settings(): ResolvedLocalCoreAuthConfig {
    return this.config;
  }

  private originAllowed(req: Pick<IncomingMessage, 'headers'>, allowDesktopNull: boolean): boolean {
    const origin = headerValue(req, 'origin');
    if (!origin) {
      return true;
    }
    if (allowDesktopNull && origin === 'null' && this.config.desktopMode) {
      return true;
    }
    return this.config.allowedOrigins.has(origin);
  }

  private sessionKeyFromRequest(req: Pick<IncomingMessage, 'headers'>): string | null {
    const cookie = parseCookieHeader(headerValue(req, 'cookie')).get(SESSION_COOKIE_NAME);
    return cookie ? hashToken(cookie).toString('hex') : null;
  }

  private findSession(req: Pick<IncomingMessage, 'headers'>): SessionRecord | null {
    const key = this.sessionKeyFromRequest(req);
    if (!key) {
      return null;
    }
    const session = this.sessions.get(key);
    if (!session) {
      return null;
    }
    const now = Date.now();
    if (session.expiresAt <= now) {
      this.sessions.delete(key);
      return null;
    }
    session.lastSeenAt = now;
    return session;
  }

  private pruneSessions(now = Date.now()): void {
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size <= MAX_ACTIVE_SESSIONS) {
      return;
    }
    const oldest = [...this.sessions.entries()]
      .sort((left, right) => left[1].lastSeenAt - right[1].lastSeenAt)
      .slice(0, this.sessions.size - MAX_ACTIVE_SESSIONS);
    for (const [key] of oldest) {
      this.sessions.delete(key);
    }
  }

  private buildSetCookie(req: Pick<IncomingMessage, 'headers'>, sessionId: string, maxAgeSeconds: number): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
      'HttpOnly',
      'SameSite=Strict',
      `Path=${SESSION_COOKIE_PATH}`,
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (isSecureRequest(req)) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  private attemptWindow(remoteAddress: string, now: number): LoginAttemptWindow {
    const existing = this.loginAttempts.get(remoteAddress);
    if (existing && existing.resetAt > now) {
      return existing;
    }
    const fresh: LoginAttemptWindow = { count: 0, resetAt: now + this.config.loginWindowMs };
    this.loginAttempts.set(remoteAddress, fresh);
    if (this.loginAttempts.size > 512) {
      for (const [key, window] of this.loginAttempts) {
        if (window.resetAt <= now) {
          this.loginAttempts.delete(key);
        }
      }
    }
    return fresh;
  }

  createSession(
    token: string,
    req: Pick<IncomingMessage, 'headers' | 'socket'> & { ip?: string },
  ): LoginResult {
    if (!this.config.controlToken) {
      return { ok: false, status: 503, code: 'auth_unconfigured', error: 'Authentication is required but no control token is configured.' };
    }
    if (!this.originAllowed(req, true)) {
      return { ok: false, status: 403, code: 'origin_not_allowed', error: 'Origin is not allowed to create a session.' };
    }
    const now = Date.now();
    const remoteAddress = remoteAddressOf(req);
    const window = this.attemptWindow(remoteAddress, now);
    if (window.count >= this.config.maxLoginAttempts) {
      return { ok: false, status: 429, code: 'too_many_attempts', error: 'Too many failed login attempts. Try again later.' };
    }
    if (!constantTimeTokenEquals(String(token || '').trim(), this.config.controlToken)) {
      window.count += 1;
      return { ok: false, status: 401, code: 'invalid_token', error: 'Invalid API token.' };
    }
    this.loginAttempts.delete(remoteAddress);
    this.pruneSessions(now);
    const sessionId = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    const expiresAt = now + this.config.sessionTtlMs;
    this.sessions.set(hashToken(sessionId).toString('hex'), { csrfToken, expiresAt, lastSeenAt: now });
    return {
      ok: true,
      setCookie: this.buildSetCookie(req, sessionId, Math.floor(this.config.sessionTtlMs / 1000)),
      session: { csrfToken, expiresAt: new Date(expiresAt).toISOString() },
    };
  }

  describeSession(req: Pick<IncomingMessage, 'headers'>): SessionInfo {
    const session = this.findSession(req);
    if (!session) {
      return { authenticated: false };
    }
    if (!this.originAllowed(req, true)) {
      return { authenticated: false };
    }
    return {
      authenticated: true,
      csrfToken: session.csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  }

  clearSession(
    req: Pick<IncomingMessage, 'headers' | 'method'>,
  ): { ok: boolean; status?: number; code?: string; error?: string; setCookie?: string } {
    const session = this.findSession(req);
    if (!session) {
      return { ok: false, status: 401, code: 'not_authenticated', error: 'No active session.' };
    }
    const mutationError = this.validateCookieMutation(req, session);
    if (mutationError) {
      return mutationError;
    }
    const key = this.sessionKeyFromRequest(req);
    if (key) {
      this.sessions.delete(key);
    }
    const expired = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'SameSite=Strict',
      `Path=${SESSION_COOKIE_PATH}`,
      'Max-Age=0',
    ];
    if (isSecureRequest(req)) {
      expired.push('Secure');
    }
    return { ok: true, setCookie: expired.join('; ') };
  }

  private validateCookieMutation(
    req: Pick<IncomingMessage, 'headers' | 'method'>,
    session: SessionRecord,
  ): { ok: false; status: number; code: string; error: string } | null {
    if (!this.originAllowed(req, true)) {
      return { ok: false, status: 403, code: 'origin_not_allowed', error: 'Origin is not allowed for cookie-authenticated requests.' };
    }
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      return { ok: false, status: 403, code: 'cross_site_request', error: 'Cross-site cookie-authenticated requests are not allowed.' };
    }
    if (SAFE_METHODS.has(String(req.method || 'GET').toUpperCase())) {
      return null;
    }
    const supplied = headerValue(req, CSRF_HEADER_NAME);
    if (!supplied || !constantTimeTokenEquals(supplied, session.csrfToken)) {
      return { ok: false, status: 403, code: 'csrf_failed', error: 'Missing or invalid X-AgentDock-CSRF header.' };
    }
    return null;
  }

  private authenticateControl(req: IncomingMessage, route: LocalAiCoreRoute): AuthDecision {
    const bearer = extractBearerToken(req);
    if (bearer) {
      if (this.config.controlToken && constantTimeTokenEquals(bearer, this.config.controlToken)) {
        return {
          allowed: true,
          principal: {
            kind: 'control',
            via: 'bearer',
            principalId: 'principal:control',
          },
        };
      }
      const runPayload = this.config.runTokenSecret
        ? verifyRunCapability(bearer, this.config.runTokenSecret)
        : null;
      if (runPayload) {
        if (runCapabilityAllowsRoute(runPayload, route)) {
          return {
            allowed: true,
            principal: {
              kind: 'run-capability',
              payload: runPayload,
              principalId: `principal:capability:${runPayload.runId}`,
            },
          };
        }
        return { allowed: false, status: 403, code: 'capability_denied', error: 'Run capability does not allow this route.' };
      }
      return {
        allowed: false,
        status: 401,
        code: 'invalid_token',
        error: 'Invalid bearer token.',
        challenge: true,
      };
    }
    const session = this.findSession(req);
    if (session) {
      const mutationError = this.validateCookieMutation(req, session);
      if (mutationError) {
        return { allowed: false, ...mutationError };
      }
      return {
        allowed: true,
        principal: {
          kind: 'control',
          via: 'session',
            principalId: 'principal:control',
        },
      };
    }
    if (!this.config.controlToken) {
      return {
        allowed: false,
        status: 503,
        code: 'auth_unconfigured',
        error: 'Authentication is required but no control token is configured.',
      };
    }
    return { allowed: false, status: 401, code: 'authentication_required', error: 'Authentication required.', challenge: true };
  }

  private authenticateExternal(req: IncomingMessage): AuthDecision {
    const bearer = extractBearerToken(req);
    const candidates = [this.config.externalToken, this.config.controlToken].filter(Boolean);
    const matched = bearer && candidates.find((candidate) => constantTimeTokenEquals(bearer, candidate));
    if (matched) {
      return {
        allowed: true,
        principal: {
          kind: 'external',
          via: 'bearer',
          principalId: 'principal:external',
        },
      };
    }
    if (!this.config.externalToken && !this.config.controlToken) {
      return {
        allowed: false,
        status: 503,
        code: 'auth_unconfigured',
        error: 'External API authentication is required but no token is configured.',
      };
    }
    return { allowed: false, status: 401, code: 'external_auth_required', error: 'External bearer authorization required.', challenge: true };
  }

  authenticate(req: IncomingMessage, route: LocalAiCoreRoute): AuthDecision {
    const category = classifyRouteAuth(route);
    if (category === 'public') {
      return { allowed: true, principal: { kind: 'public', principalId: 'principal:public' } };
    }
    if (category === 'hook' || category === 'capability') {
      return { allowed: true, principal: { kind: 'harness', principalId: 'principal:harness' } };
    }
    if (this.config.mode === 'off') {
      return { allowed: true, principal: { kind: 'anonymous', principalId: 'principal:anonymous' } };
    }
    if (this.config.mode === 'observe') {
      const attempt = category === 'external'
        ? this.authenticateExternal(req)
        : this.authenticateControl(req, route);
      if (attempt.allowed) {
        return attempt;
      }
      return {
        allowed: true,
        observedFailure: true,
        principal: { kind: 'anonymous', principalId: 'principal:anonymous' },
      };
    }
    return category === 'external'
      ? this.authenticateExternal(req)
      : this.authenticateControl(req, route);
  }
}
