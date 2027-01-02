import type { PgScheduleStore } from '../storage/postgres/schedule-store.js';
import { json, type RouteHandler } from './server-helpers.js';
import { PgPilotNotFound } from './pg-thread-api.js';
/** Existing automation read contracts; no mutation/check/send entry point. */
export function registerPgScheduleReads(
  map: Map<string, RouteHandler>,
  schedules: PgScheduleStore,
  workspaceId: string,
) {
  const scope = (url: URL) => {
    if (url.searchParams.get('workspace_id') !== workspaceId)
      throw new PgPilotNotFound('Workspace not found.');
  };
  const get = async (url: URL, id: string) => {
    scope(url);
    const item = (await schedules.list(workspaceId)).find((x) => x.id === id);
    if (!item) throw new PgPilotNotFound('Automation not found.');
    return item;
  };
  map.set('automations.list', async (_route, _req, res, url) => {
    scope(url);
    json(res, 200, { automations: await schedules.list(workspaceId) });
  });
  map.set('automation.get', async (route, _req, res, url) => {
    json(res, 200, await get(url, (route as { automationId: string }).automationId));
  });
  map.set('automation.evaluations', async (route, _req, res, url) => {
    const a = await get(url, (route as { automationId: string }).automationId);
    json(res, 200, { evaluations: await schedules.evaluations(workspaceId, a.id) });
  });
  map.set('automation.runs', async (route, _req, res, url) => {
    const a = await get(url, (route as { automationId: string }).automationId);
    json(res, 200, { runs: await schedules.runs(workspaceId, a.id) });
  });
  map.set('automation.deliveries', async (route, _req, res, url) => {
    const a = await get(url, (route as { automationId: string }).automationId);
    json(res, 200, { deliveries: await schedules.deliveries(workspaceId, a.id) });
  });
}
