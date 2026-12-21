import type { CoreEventSource } from './event-source.js';
import { createFetchEventSource } from './fetch-event-source.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
}>;

export type CoreEventConnectionDeps = {
  eventSourceFactory: (url: string) => CoreEventSource;
  scheduleReconnect: (callback: () => void, delayMs: number) => unknown;
  cancelReconnect: (handle: unknown) => void;
};

type AuthTokenProvider = () => string | undefined | Promise<string | undefined>;

let opaqueAuthFingerprintCounter = 0;
const authProviderScopeIds = new WeakMap<AuthTokenProvider, number>();
let nextAuthProviderScopeId = 0;

export function normalizeAuthToken(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function isBrowserLikeRuntime() {
  return typeof window !== 'undefined';
}

function createNativeEventSource(url: string): EventSource {
  return isBrowserLikeRuntime()
    ? new EventSource(url, { withCredentials: true })
    : new EventSource(url);
}

export function readNodeRuntimeAuthToken(): string | undefined {
  const globalScope = globalThis as { window?: unknown };
  if (
    typeof globalScope.window !== 'undefined' ||
    typeof process === 'undefined' ||
    typeof process.versions !== 'object' ||
    typeof process.versions?.node !== 'string'
  ) {
    return undefined;
  }
  return normalizeAuthToken(process.env.AGENTDOCK_RUN_TOKEN) ||
    normalizeAuthToken(process.env.AGENTDOCK_API_TOKEN);
}

export function hasHeader(headers: Record<string, string> | undefined, name: string) {
  return Object.keys(headers || {}).some((key) => key.toLowerCase() === name);
}

function createOpaqueAuthFingerprint() {
  opaqueAuthFingerprintCounter += 1;
  return `opaque-${opaqueAuthFingerprintCounter}`;
}

async function fingerprintAuthToken(token: string | undefined): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    // Without Web Crypto we safely disable auth-scope sharing rather than expose a token.
    return createOpaqueAuthFingerprint();
  }
  try {
    const digest = await subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`agentdock-auth-token:${token ?? ''}`),
    );
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return createOpaqueAuthFingerprint();
  }
}

function getAuthProviderScopeId(provider: AuthTokenProvider) {
  const existing = authProviderScopeIds.get(provider);
  if (existing !== undefined) {
    return existing;
  }
  nextAuthProviderScopeId += 1;
  authProviderScopeIds.set(provider, nextAuthProviderScopeId);
  return nextAuthProviderScopeId;
}

export type CoreEventTransportContext = {
  baseUrl: string;
  fetchImpl: FetchLike;
  customEventSourceFactory?: (url: string) => CoreEventSource;
  explicitAuthToken?: string | AuthTokenProvider;
  hasExplicitAuthToken: boolean;
  resolveAuthToken: () => Promise<string | undefined>;
  scheduleReconnect: (callback: () => void, delayMs: number) => unknown;
  cancelReconnect: (handle: unknown) => void;
};

export type CoreEventTransportPlan = {
  connectionKey: string;
  deps: CoreEventConnectionDeps;
};

type ResolvedInitialAuthToken = { value: string | undefined };

function createConnectionPlan(
  context: CoreEventTransportContext,
  connectionKey: string,
  eventSourceFactory: (url: string) => CoreEventSource,
): CoreEventTransportPlan {
  return {
    connectionKey,
    deps: {
      eventSourceFactory,
      scheduleReconnect: context.scheduleReconnect,
      cancelReconnect: context.cancelReconnect,
    },
  };
}

function createFetchSourceFactory(
  fetchImpl: FetchLike,
  resolveAuthToken: () => Promise<string | undefined>,
  initialToken?: ResolvedInitialAuthToken,
) {
  let pendingInitialToken = initialToken;
  return (url: string): CoreEventSource => createFetchEventSource({
    url,
    fetchImpl,
    getAuthToken: () => {
      if (pendingInitialToken) {
        const token = pendingInitialToken.value;
        pendingInitialToken = undefined;
        return token;
      }
      return resolveAuthToken();
    },
  });
}

function prepareCustomEventTransport(
  context: CoreEventTransportContext,
  factory: (url: string) => CoreEventSource,
): CoreEventTransportPlan | Promise<CoreEventTransportPlan> {
  if (!context.hasExplicitAuthToken) {
    return createConnectionPlan(context, `${context.baseUrl}\u0000custom`, factory);
  }
  if (typeof context.explicitAuthToken === 'function') {
    const scopeId = getAuthProviderScopeId(context.explicitAuthToken);
    return createConnectionPlan(context, `${context.baseUrl}\u0000custom-provider:${scopeId}`, factory);
  }
  return fingerprintAuthToken(normalizeAuthToken(context.explicitAuthToken)).then((fingerprint) =>
    createConnectionPlan(context, `${context.baseUrl}\u0000custom-token:${fingerprint}`, factory),
  );
}

async function prepareExplicitAuthTransport(
  context: CoreEventTransportContext,
): Promise<CoreEventTransportPlan> {
  let initialToken: ResolvedInitialAuthToken | undefined;
  let fingerprint: string;
  try {
    const token = await context.resolveAuthToken();
    initialToken = { value: token };
    fingerprint = await fingerprintAuthToken(token);
  } catch {
    fingerprint = createOpaqueAuthFingerprint();
  }
  return createConnectionPlan(
    context,
    `${context.baseUrl}\u0000fetch-token:${fingerprint}`,
    createFetchSourceFactory(context.fetchImpl, context.resolveAuthToken, initialToken),
  );
}

export function prepareCoreEventTransport(
  context: CoreEventTransportContext,
): CoreEventTransportPlan | Promise<CoreEventTransportPlan> {
  if (context.customEventSourceFactory) {
    return prepareCustomEventTransport(context, context.customEventSourceFactory);
  }
  if (!context.hasExplicitAuthToken) {
    const runtimeToken = readNodeRuntimeAuthToken();
    if (runtimeToken === undefined) {
      return createConnectionPlan(
        context,
        `${context.baseUrl}\u0000cookie`,
        createNativeEventSource,
      );
    }
    return fingerprintAuthToken(runtimeToken).then((fingerprint) =>
      createConnectionPlan(
        context,
        `${context.baseUrl}\u0000fetch-token:${fingerprint}`,
        createFetchSourceFactory(context.fetchImpl, context.resolveAuthToken, { value: runtimeToken }),
      ),
    );
  }
  return prepareExplicitAuthTransport(context);
}

export function selectCoreEventSourceFactory(context: CoreEventTransportContext) {
  if (context.customEventSourceFactory) {
    return context.customEventSourceFactory;
  }
  if (context.hasExplicitAuthToken || readNodeRuntimeAuthToken() !== undefined) {
    return createFetchSourceFactory(context.fetchImpl, context.resolveAuthToken);
  }
  return createNativeEventSource;
}
