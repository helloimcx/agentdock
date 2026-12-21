import type { CoreEventSource } from './event-source.js';

type FetchStreamResponse = {
  ok: boolean;
  status: number;
  body?: ReadableStream<Uint8Array> | null;
};

type FetchEventSourceOptions = {
  url: string;
  fetchImpl: (input: string, init?: RequestInit) => Promise<FetchStreamResponse>;
  getAuthToken: () => string | undefined | Promise<string | undefined>;
};

type SseListener = (...args: any[]) => void;

export function createFetchEventSource(options: FetchEventSourceOptions): CoreEventSource {
  return new FetchEventSource(options);
}

class FetchEventSource implements CoreEventSource {
  onerror: ((...args: any[]) => void) | null = null;
  onopen: ((...args: any[]) => void) | null = null;
  private readonly listeners = new Map<string, Set<SseListener>>();
  private readonly abortController = new AbortController();
  private closed = false;
  private failed = false;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  constructor(private readonly options: FetchEventSourceOptions) {
    void this.start();
  }

  addEventListener(type: string, listener: (...args: any[]) => void) {
    const registered = this.listeners.get(type) || new Set<SseListener>();
    registered.add(listener);
    this.listeners.set(type, registered);
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.abortController.abort();
    this.cancelReader();
  }

  private invokeSafely(listener: SseListener, event: unknown) {
    try {
      listener(event);
    } catch {
      // A consumer callback must not interrupt SSE parsing or cleanup.
    }
  }

  private dispatch(type: string, event: unknown) {
    const handler = type === 'open' ? this.onopen : type === 'error' ? this.onerror : null;
    if (handler) {
      this.invokeSafely(handler, event);
    }
    const registered = this.listeners.get(type);
    if (registered) {
      for (const listener of Array.from(registered)) {
        this.invokeSafely(listener, event);
      }
    }
  }

  private fail(error: unknown) {
    if (this.closed || this.failed) {
      return;
    }
    this.failed = true;
    this.dispatch('error', error);
  }

  private cancelReader() {
    const activeReader = this.reader;
    this.reader = null;
    if (!activeReader) {
      return;
    }
    try {
      void activeReader.cancel().catch(() => {});
    } catch {
      // The stream may already be errored or closed.
    }
  }

  private cancelBody(body: ReadableStream<Uint8Array> | null | undefined) {
    if (!body) {
      return;
    }
    try {
      void body.cancel().catch(() => {});
    } catch {
      // The fetch implementation may not allow cancelling an unused body.
    }
  }

  private async buildHeaders(): Promise<Record<string, string>> {
    const token = normalizeToken(await this.options.getAuthToken());
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  private async start() {
    try {
      const headers = await this.buildHeaders();
      if (this.closed) {
        return;
      }
      const response = await this.options.fetchImpl(this.options.url, {
        method: 'GET',
        headers,
        signal: this.abortController.signal,
      });
      await this.handleResponse(response);
    } catch (error) {
      if (!this.closed) {
        this.fail(error);
      }
    }
  }

  private async handleResponse(response: FetchStreamResponse) {
    if (this.closed) {
      this.cancelBody(response.body);
      return;
    }
    if (!response.ok || !response.body) {
      this.cancelBody(response.body);
      this.fail(new Error(
        response.ok
          ? 'Event stream response did not include a body'
          : `Event stream request failed with status ${response.status}`,
      ));
      return;
    }
    const activeReader = response.body.getReader();
    this.reader = activeReader;
    this.dispatch('open', { type: 'open' });
    if (this.closed) {
      this.releaseReader(activeReader);
      return;
    }
    await this.readStream(activeReader);
  }

  private async readStream(activeReader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder();
    const parser = createSseParser((type, data) => this.dispatch(type, { type, data }));
    try {
      for (;;) {
        const chunk = await activeReader.read();
        if (chunk.done || this.closed) {
          break;
        }
        if (chunk.value) {
          parser.feed(decoder.decode(chunk.value, { stream: true }));
        }
      }
      if (!this.closed) {
        parser.feed(decoder.decode());
        this.fail(new Error('Event stream ended unexpectedly'));
      }
    } catch (error) {
      if (!this.closed) {
        this.fail(error);
      }
    } finally {
      if (this.reader === activeReader) {
        this.reader = null;
      }
      this.releaseReader(activeReader);
    }
  }

  private releaseReader(activeReader: ReadableStreamDefaultReader<Uint8Array>) {
    try {
      activeReader.releaseLock();
    } catch {
      // Releasing an already cancelled or errored reader is best-effort.
    }
  }
}

function normalizeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function createSseParser(dispatch: (type: string, data: string) => void) {
  let pendingLine = '';
  let pendingCarriageReturn = false;
  let pendingDataLines: string[] = [];
  let pendingEventType = '';
  let atStreamStart = true;

  const processLine = (line: string) => {
    if (line === '') {
      if (pendingDataLines.length > 0) {
        const data = pendingDataLines.join('\n');
        const type = pendingEventType || 'message';
        pendingDataLines = [];
        pendingEventType = '';
        dispatch(type, data);
      } else {
        pendingEventType = '';
      }
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      pendingDataLines.push(value);
    } else if (field === 'event') {
      pendingEventType = value;
    }
  };

  return {
    feed(text: string) {
      let input = text;
      if (atStreamStart && input.length > 0) {
        atStreamStart = false;
        if (input.startsWith('\uFEFF')) {
          input = input.slice(1);
        }
      }
      for (let index = 0; index < input.length; index += 1) {
        const character = input[index];
        if (pendingCarriageReturn) {
          pendingCarriageReturn = false;
          if (character === '\n') {
            continue;
          }
        }
        if (character === '\r') {
          processLine(pendingLine);
          pendingLine = '';
          pendingCarriageReturn = true;
        } else if (character === '\n') {
          processLine(pendingLine);
          pendingLine = '';
        } else {
          pendingLine += character;
        }
      }
    },
  };
}
