import type { RouteHandler } from '../server-helpers.js';
import { json, readJsonBody } from '../server-helpers.js';
import type { LocalCoreAuthService } from '../auth/auth-service.js';

function sendAuthJson(
  res: Parameters<RouteHandler>[2],
  status: number,
  payload: Record<string, unknown>,
) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

type AuthSessionResult = {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  setCookie?: string;
};

function acceptSessionResult(
  res: Parameters<RouteHandler>[2],
  result: AuthSessionResult,
): boolean {
  if (!result.ok) {
    sendAuthJson(res, result.status || 401, { ok: false, code: result.code, error: result.error });
    return false;
  }
  if (result.setCookie) {
    res.setHeader('Set-Cookie', result.setCookie);
  }
  return true;
}

export function registerAuthHandlers(
  map: Map<string, RouteHandler>,
  authService: LocalCoreAuthService,
) {
  map.set('auth.session.get', async (_route, req, res) => {
    sendAuthJson(res, 200, { ok: true, data: authService.describeSession(req) });
  });
  map.set('auth.session.create', async (_route, req, res) => {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, 4096);
    } catch {
      sendAuthJson(res, 400, { ok: false, code: 'invalid_request', error: 'Request body must be a JSON object.' });
      return;
    }
    const token = typeof body.token === 'string' ? body.token : '';
    const result = authService.createSession(token, req);
    if (!acceptSessionResult(res, result)) return;
    sendAuthJson(res, 200, {
      ok: true,
      data: {
        authenticated: true,
        csrfToken: result.session?.csrfToken,
        expiresAt: result.session?.expiresAt,
      },
    });
  });
  map.set('auth.session.delete', async (_route, req, res) => {
    const result = authService.clearSession(req);
    if (!acceptSessionResult(res, result)) return;
    sendAuthJson(res, 200, { ok: true, data: { authenticated: false } });
  });
}
