import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { LocalAiCoreRoute } from './server-routes.js';
import type { AuthPrincipal } from './auth/auth-service.js';
import type { LocalCoreEvent } from '@cc/superai-contracts';
import type { OpenAiChatCompletionChunk } from '@cc/superai-contracts';
import { toLocalCoreErrorInfo, errorInfoToHttpBody } from '../kernel/local-core-errors.js';
import { assertJsonObject, RequestValidationError } from './request-validation.js';
import {
  redactKnownSecretsInText,
  redactSecretsInText,
  redactSecretsInValue,
} from '../security/secret-redaction.js';

export interface RouteHandlerContext {
  readonly principal?: AuthPrincipal;
}

export type RouteHandler = (
  route: LocalAiCoreRoute,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context?: RouteHandlerContext,
) => Promise<void>;

function sendJsonPayload(
  res: ServerResponse,
  statusCode: number,
  payload: string,
  req?: IncomingMessage,
) {
  payload = redactKnownSecretsInText(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const incoming = req || (res as unknown as { req?: IncomingMessage }).req;
  const acceptEncoding = incoming?.headers?.['accept-encoding'];
  const supportsGzip = typeof acceptEncoding === 'string' && acceptEncoding.includes('gzip');

  if (supportsGzip && payload.length > 1024) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.end(gzipSync(Buffer.from(payload, 'utf-8')));
  } else {
    res.end(payload);
  }
}

export function json<T>(res: ServerResponse, statusCode: number, data: T, ok = true, error?: string, req?: IncomingMessage) {
  sendJsonPayload(
    res,
    statusCode,
    JSON.stringify(ok ? { ok: true, data } : { ok: false, error: error ? redactSecretsInText(error) : error }),
    req,
  );
}

export function rawJson<T>(res: ServerResponse, statusCode: number, data: T, req?: IncomingMessage) {
  sendJsonPayload(res, statusCode, JSON.stringify(data), req);
}

export function openAiJsonError(res: ServerResponse, statusCode: number, message: string, code = 'invalid_request_error') {
  rawJson(res, statusCode, {
    error: {
      message: redactSecretsInText(message),
      type: code,
      code,
    },
  });
}

export function jsonError(res: ServerResponse, statusCode: number, error: unknown) {
  const info = toLocalCoreErrorInfo(error);
  const body = redactSecretsInValue(errorInfoToHttpBody(info));
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(redactKnownSecretsInText(JSON.stringify(body)));
}

export async function readJsonBody(req: IncomingMessage, maxBytes?: number) {
  const body = await readRawBody(req, maxBytes);
  if (!body.length) {
    return {};
  }
  try {
    return assertJsonObject(JSON.parse(Buffer.from(body).toString('utf8')));
  } catch (error) {
    if (error instanceof RequestValidationError) {
      throw error;
    }
    throw new RequestValidationError('Request body must contain valid JSON.');
  }
}

export async function readRawBody(req: IncomingMessage, maxBytes?: number) {
  const contentLength = Number(req.headers?.['content-length'] || '');
  if (maxBytes !== undefined && Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new RequestValidationError(`Request body exceeds ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (maxBytes !== undefined && total > maxBytes) {
      throw new RequestValidationError(`Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export interface CorsOptions {
  allowedOrigins?: Iterable<string>;
  desktopMode?: boolean;
}

const FALLBACK_CORS_ORIGINS = ['http://127.0.0.1:5173', 'http://localhost:5173'];

export function setCorsHeaders(req: IncomingMessage, res: ServerResponse, options: CorsOptions = {}) {
  const origin = String(req.headers.origin || '');
  const allowed = new Set(options.allowedOrigins || FALLBACK_CORS_ORIGINS);
  const allowNullOrigin = Boolean(options.desktopMode) && origin === 'null';
  if (origin && (allowed.has(origin) || allowNullOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-AgentDock-CSRF, Last-Event-ID, X-Hook-Token, X-AgentDock-Butler-Capability',
  );
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Last-Event-ID');
}

export function createSseEvent(name: LocalCoreEvent['type'], payload: LocalCoreEvent, id?: string | number) {
  const idLine = id === undefined ? '' : `id: ${id}\n`;
  return `event: ${name}\n${idLine}data: ${redactKnownSecretsInText(JSON.stringify(payload))}\n\n`;
}

export function createOpenAiSseData(payload: OpenAiChatCompletionChunk) {
  return `data: ${redactKnownSecretsInText(JSON.stringify(payload))}\n\n`;
}

export function createOpenAiDone() {
  return 'data: [DONE]\n\n';
}

export function sanitizeOpenAiId(value: string) {
  return String(value || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 120) || 'run';
}

export function diffAccumulatedText(previous: string, next: string) {
  if (!next) {
    return '';
  }
  if (!previous) {
    return next;
  }
  if (next.startsWith(previous)) {
    return next.slice(previous.length);
  }
  if (previous === next) {
    return '';
  }
  return next;
}

export function isTerminalAgentTaskStatus(status?: string) {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}
