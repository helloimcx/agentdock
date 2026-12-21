import type {
  SandboxResource,
  SandboxResourceId,
} from '@cc/superai-contracts';
import type {
  GarbageCollectionResult,
  SandboxResourceController,
} from './sandbox-resource-controller.js';
import { SandboxResourceNotFoundError } from './sandbox-resource-errors.js';
import type {
  SandboxResourceListQuery,
  SandboxResourceStore,
} from './sandbox-resource-store.js';

export interface SandboxOperatorAuditRecord {
  readonly action: 'sandbox.reconcile' | 'sandbox.garbage_collect';
  readonly phase: 'requested' | 'completed' | 'failed';
  readonly operatorId: string;
  readonly resourceId?: SandboxResourceId;
  readonly apply?: boolean;
  readonly outcome?: string;
  readonly errorCode?: string;
}

export interface SandboxResourceOperatorOptions {
  readonly controller: SandboxResourceController;
  readonly store: SandboxResourceStore;
  readonly audit: (record: SandboxOperatorAuditRecord) => void | Promise<void>;
}

export interface SandboxOperatorReconcileInput {
  readonly resourceId: SandboxResourceId;
  readonly operatorId: string;
  readonly leaseTtlMs?: number;
}

export interface SandboxOperatorGarbageCollectionInput {
  readonly operatorId: string;
  readonly apply: boolean;
  readonly leaseTtlMs?: number;
}

export class SandboxResourceOperator {
  private readonly controller: SandboxResourceController;
  private readonly store: SandboxResourceStore;
  private readonly audit: SandboxResourceOperatorOptions['audit'];

  constructor(options: SandboxResourceOperatorOptions) {
    if (!options?.controller) throw new Error('SandboxResourceOperator requires controller.');
    if (!options?.store) throw new Error('SandboxResourceOperator requires store.');
    if (typeof options.audit !== 'function') {
      throw new Error('SandboxResourceOperator requires an audit callback.');
    }
    this.controller = options.controller;
    this.store = options.store;
    this.audit = options.audit;
  }

  async list(query: SandboxResourceListQuery = {}): Promise<readonly SandboxResource[]> {
    return await this.store.listResources(query);
  }

  async inspect(resourceId: SandboxResourceId): Promise<SandboxResource | undefined> {
    return await this.store.getResource(resourceId);
  }

  async reconcile(input: SandboxOperatorReconcileInput): Promise<SandboxResource> {
    const operatorId = requireOperatorId(input?.operatorId);
    const existing = await this.store.getResource(input.resourceId);
    if (!existing) throw new SandboxResourceNotFoundError(input.resourceId);
    await this.audit({
      action: 'sandbox.reconcile',
      phase: 'requested',
      operatorId,
      resourceId: existing.id,
    });
    try {
      const action = existing.desiredState === 'deleted' || existing.destroyAttemptedAt
        ? this.controller.destroy({
          resourceId: existing.id,
          owner: `operator:${operatorId}`,
          ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        })
        : this.controller.reconcile({
          resourceId: existing.id,
          owner: `operator:${operatorId}`,
          ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        });
      const resource = await action;
      await this.audit({
        action: 'sandbox.reconcile',
        phase: 'completed',
        operatorId,
        resourceId: resource.id,
        outcome: resource.tombstone ? 'tombstoned' : resource.observedState,
      });
      return resource;
    } catch (error) {
      await this.audit({
        action: 'sandbox.reconcile',
        phase: 'failed',
        operatorId,
        resourceId: existing.id,
        errorCode: errorCode(error),
      });
      throw error;
    }
  }

  async garbageCollect(
    input: SandboxOperatorGarbageCollectionInput,
  ): Promise<GarbageCollectionResult> {
    const operatorId = requireOperatorId(input?.operatorId);
    if (typeof input.apply !== 'boolean') {
      throw new Error('Sandbox garbage collection requires an explicit apply boolean.');
    }
    await this.audit({
      action: 'sandbox.garbage_collect',
      phase: 'requested',
      operatorId,
      apply: input.apply,
    });
    try {
      const report = await this.controller.garbageCollect({
        owner: `operator:${operatorId}`,
        apply: input.apply,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      });
      await this.audit({
        action: 'sandbox.garbage_collect',
        phase: 'completed',
        operatorId,
        apply: input.apply,
        outcome: `scanned=${report.scanned};candidates=${report.candidates.length};collected=${report.collected.length};skipped=${report.skipped.length}`,
      });
      return report;
    } catch (error) {
      await this.audit({
        action: 'sandbox.garbage_collect',
        phase: 'failed',
        operatorId,
        apply: input.apply,
        errorCode: errorCode(error),
      });
      throw error;
    }
  }
}

function requireOperatorId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Sandbox operator calls require a non-empty operatorId.');
  }
  return value.trim();
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code || '').trim();
    if (code) return code.slice(0, 128);
  }
  return error instanceof Error
    ? error.name.toUpperCase().slice(0, 128)
    : 'UNKNOWN_ERROR';
}
