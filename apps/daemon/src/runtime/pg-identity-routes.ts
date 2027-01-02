import type { PgIdentityReads } from '../storage/postgres/identity-store.js';
import { PgPilotNotFound } from './pg-thread-api.js';
import { json, type RouteHandler } from './server-helpers.js';
export function registerPgIdentityReads(map: Map<string, RouteHandler>, reads: PgIdentityReads, id: string) {
  const scope = (route: { workspaceId: string }) => {
    if (route.workspaceId !== id) throw new PgPilotNotFound('Workspace not found.');
  };
  map.set('workspaces.list', async (_route, _req, res) =>
    json(res, 200, { workspaces: [await reads.summary()] }),
  );
  map.set('workspace-registry.list', async (_route, _req, res) =>
    json(res, 200, { workspaces: [await reads.registry()] }),
  );
  map.set('workspace-registry.get', async (route, _req, res) => {
    scope(route as { workspaceId: string });
    json(res, 200, await reads.registry());
  });
  map.set('providers.list', async (_route, _req, res) =>
    json(res, 200, { providers: [await reads.provider()] }),
  );
  map.set('workspace-security.get', async (route, _req, res) => {
    scope(route as { workspaceId: string });
    json(res, 200, await reads.security());
  });
  map.set('runtime.runtime-config.read', async (_route, _req, res) => json(res, 200, await reads.runtime()));
}
