import { PgObservabilityStore } from '../storage/postgres/observability-store.js';
import { PgPilotNotFound } from './pg-thread-api.js';
import { json, type RouteHandler } from './server-helpers.js';
import { RequestValidationError } from './request-validation.js';
/** Pilot-only projections: monetary values can be null, and known subtotals carry coverage explicitly. */
export function registerPgObservabilityReads(
  map: Map<string, RouteHandler>,
  reads: PgObservabilityStore,
  workspaceId: string,
) {
  const scope = (url: URL) => {
    const id = url.searchParams.get('workspaceId');
    if (id !== null && id !== workspaceId) throw new PgPilotNotFound('Workspace not found.');
  };
  const trace = async (route: { runId: string }) => {
    const result = await reads.trace(route.runId);
    if (!result) throw new PgPilotNotFound('Run not found.');
    return result;
  };
  map.set('runs.trace.get', async (route, _req, res) =>
    json(res, 200, await trace(route as { runId: string })),
  );
  map.set('runs.spans.list', async (route, _req, res) =>
    json(res, 200, { spans: (await trace(route as { runId: string })).spans }),
  );
  map.set('costs.summary', async (_route, _req, res, url) => {
    scope(url);
    if ([...url.searchParams.keys()].some((k) => k !== 'workspaceId'))
      throw new RequestValidationError('Pilot supports workspace totals only.');
    json(res, 200, await reads.summary());
  });
  map.set('costs.events', async (_route, _req, res, url) => {
    scope(url);
    if (
      [...url.searchParams.keys()].some(
        (k) => !['workspaceId', 'limit', 'offset', 'runId', 'threadId'].includes(k),
      )
    )
      throw new RequestValidationError('Unsupported pilot filter.');
    json(
      res,
      200,
      await reads.events(
        Number(url.searchParams.get('limit') ?? 50),
        Number(url.searchParams.get('offset') ?? 0),
        url.searchParams.get('runId') ?? undefined,
        url.searchParams.get('threadId') ?? undefined,
      ),
    );
  });
  map.set('budgets.list', async (_route, _req, res, url) => {
    scope(url);
    json(res, 200, { budgets: await reads.budgets() });
  });
  map.set('budget.get', async (route, _req, res) => {
    const budget = (await reads.budgets((route as { id: string }).id))[0];
    if (!budget) throw new PgPilotNotFound('Budget not found.');
    json(res, 200, budget);
  });
}
