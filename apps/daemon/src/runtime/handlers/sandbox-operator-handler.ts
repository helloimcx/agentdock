import type { SandboxResourceId } from '@cc/superai-contracts';
import type { SandboxResourceOperator } from '../../sandbox/sandbox-resource-operator.js';
import type { RouteHandler } from '../server-helpers.js';
import { json, readJsonBody } from '../server-helpers.js';
import { RequestValidationError, validateBody } from '../request-validation.js';

export interface SandboxOperatorHandlerDependencies {
  readonly getOperator: () => Promise<SandboxResourceOperator> | SandboxResourceOperator;
}

export function registerSandboxOperatorHandlers(
  map: Map<string, RouteHandler>,
  deps: SandboxOperatorHandlerDependencies,
) {
  map.set('sandbox.resources.list', async (_route, _req, res, url, context) => {
    const operator = await deps.getOperator();
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? undefined : parsePositiveInteger(rawLimit, 'limit');
    const includeTombstones = url.searchParams.get('include_tombstones') !== 'false';
    const providerId = url.searchParams.get('provider_id') || undefined;
    json(res, 200, await operator.list({
      ...(limit !== undefined ? { limit } : {}),
      includeTombstones,
      ...(providerId ? { providerId } : {}),
    }));
  });

  map.set('sandbox.resource.get', async (route, _req, res) => {
    const operator = await deps.getOperator();
    const resourceId = decodeURIComponent((route as { resourceId: string }).resourceId);
    const resource = await operator.inspect(resourceId as SandboxResourceId);
    if (!resource) {
      json(res, 404, null, false, 'Sandbox resource not found.');
      return;
    }
    json(res, 200, resource);
  });

  map.set('sandbox.resource.reconcile', async (route, req, res, _url, context) => {
    const body = validateBody<{ lease_ttl_ms?: number }>(
      await readJsonBody(req, 64 * 1024),
      { lease_ttl_ms: 'number' },
    );
    const leaseTtlMs = parseOptionalLeaseTtl(body.lease_ttl_ms);
    const operator = await deps.getOperator();
    const resourceId = decodeURIComponent(
      (route as { resourceId: string }).resourceId,
    ) as SandboxResourceId;
    json(res, 200, await operator.reconcile({
      resourceId,
      operatorId: operatorId(context?.principal?.principalId),
      ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
    }));
  });

  map.set('sandbox.garbage-collect', async (_route, req, res, _url, context) => {
    const body = validateBody<{ apply?: boolean; lease_ttl_ms?: number }>(
      await readJsonBody(req, 64 * 1024),
      { apply: 'boolean', lease_ttl_ms: 'number' },
    );
    const leaseTtlMs = parseOptionalLeaseTtl(body.lease_ttl_ms);
    const operator = await deps.getOperator();
    json(res, 200, await operator.garbageCollect({
      operatorId: operatorId(context?.principal?.principalId),
      apply: body.apply === true,
      ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
    }));
  });
}

function operatorId(principalId: string | undefined): string {
  const normalized = String(principalId || '').trim();
  if (!normalized) throw new RequestValidationError('Authenticated principal is required.');
  return normalized;
}

function parsePositiveInteger(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RequestValidationError(`${label} must be a positive integer.`);
  }
  return value;
}

function parseOptionalLeaseTtl(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RequestValidationError('lease_ttl_ms must be a positive integer.');
  }
  return value;
}
