import type { RouteHandler } from '../server-helpers.js';
import { json } from '../server-helpers.js';
import type { RuntimeMetricsReport } from '../../observability/runtime-metrics.js';

export interface RuntimeMetricsHandlerDependencies {
  readonly getReport: () => RuntimeMetricsReport | Promise<RuntimeMetricsReport>;
}

export function registerRuntimeMetricsHandlers(
  map: Map<string, RouteHandler>,
  deps: RuntimeMetricsHandlerDependencies,
): void {
  map.set('diagnostics.metrics', async (_route, _req, res) => {
    json(res, 200, await deps.getReport());
  });
}
