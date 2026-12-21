import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import {
  coreClient,
  createCoreClient,
  setCoreCsrfTokenProvider,
  type CoreEventSource,
} from '../../packages/sdk/src/client.js';

type FetchCall = {
  url: string;
  init?: RequestInit;
};

type JsonResult = {
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
};

const originalFetch = globalThis.fetch;
const originalRunToken = process.env.AGENTDOCK_RUN_TOKEN;
const originalApiToken = process.env.AGENTDOCK_API_TOKEN;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalEventSource = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');

afterEach(() => {
  restoreEnv('AGENTDOCK_RUN_TOKEN', originalRunToken);
  restoreEnv('AGENTDOCK_API_TOKEN', originalApiToken);
  restoreGlobal('window', originalWindow);
  restoreGlobal('EventSource', originalEventSource);
  globalThis.fetch = originalFetch;
  setCoreCsrfTokenProvider(undefined);
});

function clearRuntimeTokens() {
  delete process.env.AGENTDOCK_RUN_TOKEN;
  delete process.env.AGENTDOCK_API_TOKEN;
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    Reflect.deleteProperty(globalThis, name);
  }
}

function setGlobal(name: string, value: unknown) {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

function jsonResponse(data: unknown, status = 200): JsonResult {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ ok: status >= 200 && status < 300, data }),
  };
}

function eventStreamResponse(
  onStart: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): JsonResult {
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({ start: onStart }),
    json: async () => ({ ok: true, data: null }),
  };
}

function getHeader(headers: HeadersInit | undefined, name: string): string | null {
  return new Headers(headers).get(name);
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

class FakeNativeEventSource implements CoreEventSource {
  static instances: FakeNativeEventSource[] = [];

  readonly url: string;
  readonly options?: EventSourceInit;
  readonly listeners = new Map<string, Set<(event: { data: string }) => void>>();
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;

  constructor(url: string, options?: EventSourceInit) {
    this.url = url;
    this.options = options;
    FakeNativeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    const listeners = this.listeners.get(type) || new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  close() {
    this.closed = true;
  }
}

test('core client sends a bearer token on REST requests without putting it in the URL', async () => {
  clearRuntimeTokens();
  const calls: FetchCall[] = [];
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1:19601/api/local/v1',
    authToken: 'rest-token-19601',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ready: true });
    },
  });

  const result = await client.request<{ ready: boolean }>('POST', '/runtime/echo', { hello: 'world' });

  assert.deepEqual(result, { ready: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:19601/api/local/v1/runtime/echo');
  assert.equal(getHeader(calls[0].init?.headers, 'authorization'), 'Bearer rest-token-19601');
  assert.equal(getHeader(calls[0].init?.headers, 'content-type'), 'application/json');
  assert.equal(calls[0].url.includes('rest-token-19601'), false);
});

test('core client resolves dynamic synchronous and asynchronous auth providers for each request', async () => {
  clearRuntimeTokens();
  process.env.AGENTDOCK_RUN_TOKEN = 'env-must-not-override-explicit-provider';
  let currentToken = 'dynamic-first';
  const observed: Array<string | null> = [];
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1:19602/api/local/v1',
    authToken: () => currentToken,
    fetchImpl: async (_url, init) => {
      observed.push(getHeader(init?.headers, 'authorization'));
      return jsonResponse(null);
    },
  });

  await client.request('GET', '/runtime');
  currentToken = 'dynamic-second';
  await client.request('GET', '/runtime');

  const asyncClient = createCoreClient({
    baseUrl: 'http://127.0.0.1:19602/api/local/v1',
    authToken: async () => {
      await Promise.resolve();
      return 'async-token';
    },
    fetchImpl: async (_url, init) => {
      observed.push(getHeader(init?.headers, 'authorization'));
      return jsonResponse(null);
    },
  });
  await asyncClient.request('GET', '/runtime');

  const explicitUndefinedClient = createCoreClient({
    baseUrl: 'http://127.0.0.1:19602/api/local/v1',
    authToken: async () => undefined,
    fetchImpl: async (_url, init) => {
      observed.push(getHeader(init?.headers, 'authorization'));
      return jsonResponse(null);
    },
  });
  await explicitUndefinedClient.request('GET', '/runtime');

  assert.deepEqual(observed, [
    'Bearer dynamic-first',
    'Bearer dynamic-second',
    'Bearer async-token',
    null,
  ]);
});

test('an explicit Authorization header takes priority without invoking the token provider', async () => {
  clearRuntimeTokens();
  let providerCalls = 0;
  let observed: string | null = null;
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1:19603/api/local/v1',
    authToken: () => {
      providerCalls += 1;
      return 'provider-token';
    },
    fetchImpl: async (_url, init) => {
      observed = getHeader(init?.headers, 'authorization');
      return jsonResponse(null);
    },
  });

  await client.request('GET', '/runtime', undefined, { authorization: 'Bearer caller-header' });

  assert.equal(providerCalls, 0);
  assert.equal(observed, 'Bearer caller-header');
});

test('default coreClient reads runtime Node tokens dynamically and falls back from run to API token', async () => {
  clearRuntimeTokens();
  const observed: Array<string | null> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), `${coreClient.baseUrl}/runtime`);
    observed.push(getHeader(init?.headers, 'authorization'));
    return jsonResponse(null) as unknown as Response;
  }) as typeof fetch;

  process.env.AGENTDOCK_RUN_TOKEN = 'runtime-run-token';
  process.env.AGENTDOCK_API_TOKEN = 'runtime-api-token';
  await coreClient.request('GET', '/runtime');
  delete process.env.AGENTDOCK_RUN_TOKEN;
  await coreClient.request('GET', '/runtime');
  delete process.env.AGENTDOCK_API_TOKEN;
  await coreClient.request('GET', '/runtime');

  assert.deepEqual(observed, [
    'Bearer runtime-run-token',
    'Bearer runtime-api-token',
    null,
  ]);
});

test('browser-like runtime ignores Node token env and keeps same-origin cookie auth on native EventSource', async () => {
  clearRuntimeTokens();
  process.env.AGENTDOCK_RUN_TOKEN = 'node-only-token';
  setGlobal('window', {});
  FakeNativeEventSource.instances = [];
  setGlobal('EventSource', FakeNativeEventSource);
  let observedAuth: string | null = 'not-requested';
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1:19604/api/local/v1',
    fetchImpl: async (_url, init) => {
      observedAuth = getHeader(init?.headers, 'authorization');
      return jsonResponse(null);
    },
  });

  await client.request('GET', '/runtime');
  const stop = client.events.subscribe(() => {});

  assert.equal(observedAuth, null);
  assert.equal(FakeNativeEventSource.instances.length, 1);
  assert.equal(FakeNativeEventSource.instances[0].url, `${client.baseUrl}/events`);
  assert.equal(FakeNativeEventSource.instances[0].options?.withCredentials, true);
  assert.equal(FakeNativeEventSource.instances[0].url.includes('node-only-token'), false);
  stop();
  assert.equal(FakeNativeEventSource.instances[0].closed, true);
});

test('browser default fetch includes session cookies for cross-origin Web mode', async () => {
  clearRuntimeTokens();
  setGlobal('window', {});
  let observedInit: RequestInit | undefined;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    observedInit = init;
    return jsonResponse(null) as unknown as Response;
  }) as typeof fetch;
  const client = createCoreClient({ baseUrl: 'http://127.0.0.1:19607/api/local/v1' });

  await client.request('GET', '/runtime');
  assert.equal(observedInit?.credentials, 'include');
});

test('cookie-authenticated browser mutations attach an in-memory CSRF token', async () => {
  clearRuntimeTokens();
  setGlobal('window', {});
  setCoreCsrfTokenProvider(async () => 'csrf-memory-token');
  const observed: Array<{ method: string; csrf: string | null }> = [];
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1:19608/api/local/v1',
    fetchImpl: async (_url, init) => {
      observed.push({
        method: String(init?.method || 'GET'),
        csrf: getHeader(init?.headers, 'x-agentdock-csrf'),
      });
      return jsonResponse(null);
    },
  });

  await client.request('GET', '/runtime');
  await client.request('POST', '/runtime/echo', { value: 1 });
  await client.request('POST', '/runtime/echo', {}, { 'X-AgentDock-CSRF': 'explicit-header' });

  assert.deepEqual(observed, [
    { method: 'GET', csrf: null },
    { method: 'POST', csrf: 'csrf-memory-token' },
    { method: 'POST', csrf: 'explicit-header' },
  ]);
});

test('unauthenticated Native EventSource behavior remains the default when no tokens are configured', async () => {
  clearRuntimeTokens();
  FakeNativeEventSource.instances = [];
  setGlobal('EventSource', FakeNativeEventSource);
  const client = createCoreClient({ baseUrl: 'http://127.0.0.1:19605/api/local/v1' });

  const stopFirst = client.events.subscribe(() => {});
  const stopSecond = client.events.subscribe(() => {});

  assert.equal(FakeNativeEventSource.instances.length, 1);
  assert.equal(FakeNativeEventSource.instances[0].url, 'http://127.0.0.1:19605/api/local/v1/events');
  stopFirst();
  assert.equal(FakeNativeEventSource.instances[0].closed, false);
  stopSecond();
  assert.equal(FakeNativeEventSource.instances[0].closed, true);
});

test('authenticated browsers use fetch SSE with framed multiline events, onopen, and close abort', async () => {
  clearRuntimeTokens();
  setGlobal('window', {});
  FakeNativeEventSource.instances = [];
  setGlobal('EventSource', FakeNativeEventSource);
  const baseUrl = 'http://127.0.0.1:19606/api/local/v1';
  const token = 'browser-fetch-sse-secret';
  let providerCalls = 0;
  let fetchUrl = '';
  let fetchInit: RequestInit | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let reconnectCalls = 0;
  const events: string[] = [];
  const states: string[] = [];
  const client = createCoreClient({
    baseUrl,
    authToken: async () => {
      providerCalls += 1;
      await Promise.resolve();
      return token;
    },
    fetchImpl: async (url, init) => {
      fetchUrl = url;
      fetchInit = init;
      return eventStreamResponse((controller) => {
        streamController = controller;
      });
    },
    scheduleReconnect: () => {
      reconnectCalls += 1;
      return reconnectCalls;
    },
    cancelReconnect: () => {},
  });

  const stopEvents = client.events.subscribe((event) => events.push(event.type));
  const stopState = client.events.subscribeConnectionState((state) => states.push(state));

  await waitFor(() => fetchInit !== undefined, 'authenticated SSE fetch');
  await waitFor(() => states.includes('connected'), 'SSE onopen');
  assert.ok(streamController);
  assert.equal(fetchUrl, `${baseUrl}/events`);
  assert.equal(fetchUrl.includes(token), false);
  assert.equal(getHeader(fetchInit?.headers, 'authorization'), `Bearer ${token}`);
  assert.equal(getHeader(fetchInit?.headers, 'accept'), 'text/event-stream');
  assert.equal(FakeNativeEventSource.instances.length, 0);
  assert.ok(providerCalls >= 1);

  const presence = JSON.stringify({ type: 'presence.updated', live: true });
  const streamUpdated = JSON.stringify({
    type: 'stream.updated',
    stream: { type: 'reply', sessionKey: 'workspace:thread', content: '分块完成' },
  });
  const frames = [
    ': keepalive\r\n',
    `event: presence.updated\r\ndata: ${presence.slice(0, 1)}\r\ndata:${presence.slice(1)}\r\n\r\n`,
    `event: stream.updated\ndata: ${streamUpdated}\n\n`,
  ].join('');
  const encoded = new TextEncoder().encode(frames);
  for (let offset = 0; offset < encoded.length; offset += 7) {
    streamController.enqueue(encoded.slice(offset, offset + 7));
  }

  await waitFor(() => events.length === 2, 'SSE events');
  assert.deepEqual(events, ['presence.updated', 'stream.updated']);
  assert.equal(reconnectCalls, 0);

  stopEvents();
  assert.equal(fetchInit?.signal?.aborted, false);
  stopState();
  assert.equal(fetchInit?.signal?.aborted, true);
  assert.equal(reconnectCalls, 0);
});

test('fetch SSE reports HTTP and network errors so the shared client can reconnect', async () => {
  clearRuntimeTokens();
  const baseUrl = 'http://127.0.0.1:19607/api/local/v1';
  const token = 'retry-secret';
  const reconnects: Array<() => void> = [];
  let attempts = 0;
  const states: string[] = [];
  const client = createCoreClient({
    baseUrl,
    authToken: token,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 401, body: null, json: async () => ({ ok: false, error: 'unauthorized' }) };
      }
      throw new Error('stream unavailable');
    },
    scheduleReconnect: (callback) => {
      reconnects.push(callback);
      return reconnects.length;
    },
    cancelReconnect: () => {},
  });

  const stop = client.events.subscribeConnectionState((state) => states.push(state));

  await waitFor(() => reconnects.length === 1, 'HTTP error reconnect');
  assert.equal(attempts, 1);
  assert.deepEqual(states, ['disconnected']);

  reconnects[0]();
  await waitFor(() => reconnects.length === 2, 'network error reconnect');
  assert.equal(attempts, 2);
  assert.equal(states.join(',').includes(token), false);
  stop();
});

test('shared event connections separate auth modes and token fingerprints without exposing tokens in URLs', async () => {
  clearRuntimeTokens();
  FakeNativeEventSource.instances = [];
  setGlobal('EventSource', FakeNativeEventSource);
  const baseUrl = 'http://127.0.0.1:19608/api/local/v1';
  const tokenA = 'shared-token-a';
  const tokenB = 'shared-token-b';
  const calls: FetchCall[] = [];
  const signals: AbortSignal[] = [];
  const createBearerClient = (authToken: string) => createCoreClient({
    baseUrl,
    authToken,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init?.signal) {
        signals.push(init.signal);
      }
      return eventStreamResponse(() => {});
    },
  });
  const firstA = createBearerClient(tokenA);
  const secondA = createBearerClient(tokenA);
  const clientB = createBearerClient(tokenB);
  const cookieClient = createCoreClient({ baseUrl });

  const stopFirstA = firstA.events.subscribe(() => {});
  const stopSecondA = secondA.events.subscribe(() => {});
  const stopB = clientB.events.subscribe(() => {});
  const stopCookie = cookieClient.events.subscribe(() => {});

  await waitFor(() => calls.length === 2, 'separate bearer event connections');
  const authHeaders = calls.map((call) => getHeader(call.init?.headers, 'authorization')).sort();
  assert.deepEqual(authHeaders, [`Bearer ${tokenA}`, `Bearer ${tokenB}`]);
  assert.ok(calls.every((call) => call.url === `${baseUrl}/events`));
  assert.ok(calls.every((call) => !call.url.includes(tokenA) && !call.url.includes(tokenB)));
  assert.equal(FakeNativeEventSource.instances.length, 1);
  assert.equal(FakeNativeEventSource.instances[0].url, `${baseUrl}/events`);
  assert.equal(FakeNativeEventSource.instances[0].url.includes(tokenA), false);

  stopFirstA();
  stopSecondA();
  stopB();
  stopCookie();
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(FakeNativeEventSource.instances[0].closed, true);
});

test('thread runtime watch uses bearer-authenticated fetch SSE and aborts on stop', async () => {
  clearRuntimeTokens();
  const baseUrl = 'http://127.0.0.1:19609/api/local/v1';
  const token = 'runtime-watch-secret';
  const threadId = 'thread:workspace-auth::11111111-1111-4111-8111-111111111111';
  let fetchUrl = '';
  let fetchInit: RequestInit | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const snapshots: Array<{ revision: number }> = [];
  const client = createCoreClient({
    baseUrl,
    authToken: token,
    fetchImpl: async (url, init) => {
      fetchUrl = url;
      fetchInit = init;
      return eventStreamResponse((controller) => {
        streamController = controller;
      });
    },
  });

  const stop = client.watchThreadRuntime(threadId, (snapshot) => snapshots.push(snapshot));
  await waitFor(() => fetchInit !== undefined && streamController !== undefined, 'runtime watch SSE');
  assert.ok(streamController);
  assert.equal(getHeader(fetchInit?.headers, 'authorization'), `Bearer ${token}`);
  assert.equal(fetchUrl.includes(token), false);
  assert.equal(
    fetchUrl,
    `${baseUrl}/threads/${encodeURIComponent(threadId)}/runtime-watch`,
  );

  const payload = JSON.stringify({
    type: 'thread.runtime.snapshot',
    snapshot: {
      schemaVersion: 1,
      threadId,
      runtimeEpoch: '11111111-1111-4111-8111-111111111111',
      revision: 1,
      thread: { id: threadId },
      permissions: [],
    },
  });
  streamController.enqueue(new TextEncoder().encode(`event: thread.runtime.snapshot\ndata: ${payload}\n\n`));

  await waitFor(() => snapshots.length === 1, 'runtime watch snapshot');
  assert.equal(snapshots[0].revision, 1);
  stop();
  assert.equal(fetchInit?.signal?.aborted, true);
});
