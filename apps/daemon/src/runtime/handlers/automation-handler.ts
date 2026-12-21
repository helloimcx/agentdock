import type { RouteHandler } from '../server-helpers.js';
import { json, rawJson, readJsonBody, readRawBody } from '../server-helpers.js';
import { WebhookTriggerError, type AutomationMonitorService } from '../../automation/automation-monitor-service.js';
import type { DecisionLogService } from '../../automation/decision-log-service.js';
import type { AutomationMonitorCreateInput, AutomationMonitorUpdateInput } from '@cc/superai-contracts';
import { validateBody } from '../request-validation.js';

function firstHeaderValue(
  headers: Parameters<RouteHandler>[1]['headers'],
  name: string,
): string {
  const value = headers?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first.trim() : '';
}

function extractWebhookToken(req: Parameters<RouteHandler>[1]): string {
  const authHeader = firstHeaderValue(req.headers, 'authorization');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return firstHeaderValue(req.headers, 'x-hook-token');
}

const WEBHOOK_CREDENTIAL_QUERY_KEY_PATTERN =
  /(?:^|_)(?:token|tokens|access_?token|auth_?token|hook_?token|api_?key|apikey|key|secrets?|client_?secret|password|passwd|credentials?|signature|sig|authorization|auth|bearer|jwt)(?:_|$)/;

function hasWebhookCredentialQueryParam(url: URL): boolean {
  for (const rawKey of url.searchParams.keys()) {
    const normalized = rawKey
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (normalized && WEBHOOK_CREDENTIAL_QUERY_KEY_PATTERN.test(normalized)) {
      return true;
    }
  }
  return false;
}

async function readWebhookPayload(req: Parameters<RouteHandler>[1]): Promise<unknown> {
  const raw = await readRawBody(req, 1 << 20);
  if (!raw.length) {
    return {};
  }
  const text = Buffer.from(raw).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return { raw: parsed };
  } catch {
    return { raw: text };
  }
}

function handleWebhookError(res: Parameters<RouteHandler>[2], error: unknown): void {
  const status = error instanceof WebhookTriggerError ? error.status : 500;
  rawJson(res, status, { error: error instanceof Error ? error.message : String(error) });
}

function assertMonitorWorkspace(
  automationMonitors: AutomationMonitorService,
  monitorId: string,
  url: URL,
): void {
  const workspaceId = String(url.searchParams.get('workspace_id') || '').trim();
  if (!workspaceId) return;
  const identity = automationMonitors.getMonitorIdentity(monitorId);
  if (!identity || identity.workspaceId !== workspaceId) {
    throw new Error(`Automation monitor not found in this workspace: ${monitorId}`);
  }
}

function registerMonitorRoutes(
  map: Map<string, RouteHandler>,
  automationMonitors: AutomationMonitorService,
  decisionLogService?: DecisionLogService,
) {
  map.set('automation.monitors.list', async (_route, _req, res, url) => {
    const workspaceId = String(url.searchParams.get('workspace_id') || '');
    json(res, 200, { monitors: await automationMonitors.listMonitors(workspaceId || undefined) });
  });
  map.set('automation.monitors.create', async (_route, req, res) => {
    const body = validateBody<AutomationMonitorCreateInput>(await readJsonBody(req), {
      workspaceId: { kind: 'string', required: true }, title: { kind: 'string', required: true },
      sourceType: { kind: 'string', required: true }, sourceConfig: 'object', condition: { kind: 'object', required: true },
      promptTemplate: { kind: 'string', required: true }, platform: 'string', route: 'object', threadId: 'string',
      executionMode: 'string', enabled: 'boolean', cooldownMs: 'number',
      workflowTemplate: { kind: 'string', allowedValues: ['direct', 'deep-analysis'] },
      retrospectiveDelayHours: 'number',
    });
    json(res, 200, await automationMonitors.createMonitor(body));
  });
  map.set('automation.monitor.get', async (route, _req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    const monitor = automationMonitors.getMonitor(monitorId);
    if (!monitor) {
      throw new Error(`Automation monitor not found: ${(route as { monitorId: string }).monitorId}`);
    }
    json(res, 200, monitor);
  });
  map.set('automation.monitor.runs', async (route, _req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    json(res, 200, { runs: await automationMonitors.listRuns(monitorId) });
  });
  map.set('automation.monitor.run', async (route, _req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    json(res, 200, await automationMonitors.runMonitorNow(monitorId));
  });
  map.set('automation.monitor.update', async (route, req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    const body = validateBody<AutomationMonitorUpdateInput>(await readJsonBody(req), {
      title: 'string', sourceConfig: 'object', condition: 'object', promptTemplate: 'string', route: 'object',
      executionMode: 'string', enabled: 'boolean', cooldownMs: 'number',
      workflowTemplate: { kind: 'string', allowedValues: ['direct', 'deep-analysis'] },
      retrospectiveDelayHours: 'number',
    });
    json(res, 200, await automationMonitors.updateMonitor(monitorId, body));
  });
  map.set('automation.monitor.delete', async (route, _req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    const internalId = automationMonitors.resolveRequiredMonitorId(monitorId);
    const result = await automationMonitors.deleteMonitor(internalId);
    decisionLogService?.forgetMonitor(internalId);
    json(res, 200, result);
  });
  map.set('automation.monitor.decisions', async (route, _req, res, url) => {
    const monitorId = (route as { monitorId: string }).monitorId;
    assertMonitorWorkspace(automationMonitors, monitorId, url);
    if (!decisionLogService) {
      json(res, 200, { decisions: [] });
      return;
    }
    // Decisions are keyed under the internal monitor id; the API accepts the
    // public short id (or the internal id). Identity-only resolution avoids
    // getMonitor's eager evaluation/run/state queries.
    const identity = automationMonitors.getMonitorIdentity(monitorId);
    if (!identity) {
      throw new Error(`Automation monitor not found: ${monitorId}`);
    }
    json(res, 200, { decisions: await decisionLogService.listDecisions(identity.id, identity.workspaceId) });
  });
}

export function registerAutomationHandlers(
  map: Map<string, RouteHandler>,
  automationMonitors: AutomationMonitorService,
  decisionLogService?: DecisionLogService,
) {
  registerMonitorRoutes(map, automationMonitors, decisionLogService);
  map.set('automation.hooks.trigger', async (route, req, res, url) => {
    const hookId = (route as { hookId: string }).hookId;
    if (hasWebhookCredentialQueryParam(url)) {
      rawJson(res, 401, {
        error: 'Invalid or missing webhook token. Provide it only in the Authorization or X-Hook-Token header.',
      });
      return;
    }
    const token = extractWebhookToken(req);

    // Authenticate before consuming the request body so unauthenticated
    // requests never pay (or abuse) the full 1 MiB buffering cost. The body
    // read stays outside the catch: RequestValidationError must still reach
    // the central handler for its 400 mapping.
    let monitor: ReturnType<typeof automationMonitors.authenticateWebhook>;
    try {
      monitor = automationMonitors.authenticateWebhook(hookId, token);
    } catch (error) {
      handleWebhookError(res, error);
      return;
    }

    const payload = await readWebhookPayload(req);

    try {
      const result = await automationMonitors.triggerWebhook(hookId, payload, token, monitor);
      rawJson(res, 200, result);
    } catch (error) {
      handleWebhookError(res, error);
    }
  });
}
