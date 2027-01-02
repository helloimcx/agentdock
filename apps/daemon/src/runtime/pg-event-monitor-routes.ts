import type { PgEventMonitorStore } from '../storage/postgres/event-monitor-store.js';
import { PgPilotNotFound } from './pg-thread-api.js';
import { json, type RouteHandler } from './server-helpers.js';
/** Narrow read projections; no public event ingestion, monitor creation or mutation. */
export function registerPgMonitorReads(
  map: Map<string, RouteHandler>,
  monitors: PgEventMonitorStore,
  workspaceId: string,
) {
  const scope = (url: URL) => {
    const ws = url.searchParams.get('workspace_id') ?? url.searchParams.get('workspaceId');
    if (ws !== null && ws !== workspaceId) throw new PgPilotNotFound('Workspace not found.');
  };
  const get = async (url: URL, id: string) => {
    scope(url);
    const m = (await monitors.list()).find((x) => x.id === id);
    if (!m) throw new PgPilotNotFound('Monitor not found.');
    return m;
  };
  map.set('automation.monitors.list', async (_route, _req, res, url) => {
    scope(url);
    json(res, 200, { monitors: await monitors.list() });
  });
  map.set('automation.monitor.get', async (route, _req, res, url) =>
    json(res, 200, await get(url, (route as { monitorId: string }).monitorId)),
  );
  map.set('automation.monitor.runs', async (route, _req, res, url) => {
    const m = await get(url, (route as { monitorId: string }).monitorId);
    json(res, 200, { runs: await monitors.runs(m.id) });
  });
}
