import type { OperationProviderAdapter } from './operation-contracts.js';

/**
 * Trusted capability-to-provider bindings. Callers may reference a
 * capability, but they never supply a provider implementation to the
 * reconciliation API.
 */
export class OperationProviderRegistry {
  private readonly adapters = new Map<string, OperationProviderAdapter>();

  register(capabilityId: string, adapter: OperationProviderAdapter): void {
    const normalized = String(capabilityId || '').trim();
    if (!normalized) {
      throw new Error('Operation provider capabilityId must be a non-empty string.');
    }
    if (!adapter || typeof adapter.dispatch !== 'function') {
      throw new Error('Operation provider adapter must implement dispatch().');
    }
    this.adapters.set(normalized, adapter);
  }

  get(capabilityId: string): OperationProviderAdapter | undefined {
    return this.adapters.get(capabilityId);
  }

  listCapabilityIds(): readonly string[] {
    return [...this.adapters.keys()].sort();
  }
}
