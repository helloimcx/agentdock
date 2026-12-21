import type { RouteHandler } from '../server-helpers.js';
import { json, readJsonBody } from '../server-helpers.js';
import type { LocalCoreAcpStore } from '../../acp/local-core-acp-store.js';
import type { DesktopModelProviderInput } from '@cc/superai-contracts';
import { validateBody } from '../request-validation.js';

const providerSchema = {
  id: 'string', name: { kind: 'string', required: true }, api_key: 'string', base_url: 'string', model: 'string',
  models: 'array', thinking: 'string', env: 'object',
  unit_price_in: 'number', unit_price_out: 'number', unit_price_cache: 'number',
} as const;

export function registerProviderHandlers(
  map: Map<string, RouteHandler>,
  store: LocalCoreAcpStore,
) {
  map.set('providers.list', async (_route, _req, res) => {
    json(res, 200, { providers: store.listModelProvidersPublic() });
  });
  map.set('providers.create', async (_route, req, res) => {
    const body = validateBody<DesktopModelProviderInput>(await readJsonBody(req), providerSchema);
    const provider = await store.upsertModelProvider(body);
    json(res, 200, store.getModelProviderPublic(provider.id));
  });
  map.set('provider.update', async (route, req, res) => {
    const body = validateBody<DesktopModelProviderInput>(await readJsonBody(req), providerSchema);
    const existing = store.getModelProviderPublic((route as { providerId: string }).providerId);
    if (!existing) {
      throw new Error(`Provider not found: ${(route as { providerId: string }).providerId}`);
    }
    const provider = store.upsertModelProvider({ ...body, id: (route as { providerId: string }).providerId });
    json(res, 200, store.getModelProviderPublic(provider.id));
  });
  map.set('provider.delete', async (route, _req, res) => {
    json(res, 200, store.deleteModelProvider((route as { providerId: string }).providerId));
  });
}
