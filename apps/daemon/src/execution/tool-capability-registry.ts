import {
  OperationValidationError,
  ToolCapabilityNotFoundError,
  automaticRetryAllowed,
  digestCanonicalJson,
  type RegisteredToolCapability,
  type ToolCapabilityDefinition,
  type ToolCapabilityRegistry,
} from './operation-contracts.js';
import { canonicalJson } from './run-contracts.js';

const TOOL_EFFECT_CLASSES = new Set(['read_only', 'idempotent_write', 'non_idempotent_write']);
const APPROVAL_POLICIES = new Set(['never', 'policy', 'always']);

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OperationValidationError(`Tool capability ${label} must be a non-empty string.`);
  }
  return value;
}

function requirePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OperationValidationError(`Tool capability ${label} must be a positive integer.`);
  }
  return value;
}

function snapshotJson(value: unknown, label: string): unknown {
  const encoded = canonicalJson(value);
  try {
    return JSON.parse(encoded) as unknown;
  } catch {
    throw new OperationValidationError(`Tool capability ${label} must be JSON serializable.`);
  }
}

function requirePolicyObject(
  policy: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (policy === undefined) return {};
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new OperationValidationError('Tool capability policy must be a JSON object.');
  }
  const snapshot = snapshotJson(policy, 'policy');
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new OperationValidationError('Tool capability policy must be a JSON object.');
  }
  return snapshot as Record<string, unknown>;
}

function normalizeDefinition(definition: ToolCapabilityDefinition): {
  capability: RegisteredToolCapability;
} {
  if (!definition || typeof definition !== 'object') {
    throw new OperationValidationError('Tool capability definition is required.');
  }
  const capabilityId = requireText(definition.capabilityId, 'capabilityId');
  const schemaVersion = requirePositiveInteger(definition.schemaVersion, 'schemaVersion');
  const executionTarget = requireText(definition.executionTarget, 'executionTarget');
  if (!TOOL_EFFECT_CLASSES.has(definition.effectClass)) {
    throw new OperationValidationError(`Unsupported tool effectClass: ${String(definition.effectClass)}.`);
  }
  if (!APPROVAL_POLICIES.has(definition.approvalPolicy)) {
    throw new OperationValidationError(`Unsupported approvalPolicy: ${String(definition.approvalPolicy)}.`);
  }
  if (typeof definition.supportsLookup !== 'boolean' || typeof definition.supportsCancel !== 'boolean') {
    throw new OperationValidationError('Tool capability lookup/cancel support must be boolean.');
  }
  const timeoutMs = requirePositiveInteger(definition.timeoutMs, 'timeoutMs');
  const requestedMaxAttempts = definition.maxAttempts === undefined
    ? 1
    : requirePositiveInteger(definition.maxAttempts, 'maxAttempts');
  const idempotencyScope = definition.idempotencyScope === undefined
    ? undefined
    : requireText(definition.idempotencyScope, 'idempotencyScope').trim();
  const maxAttempts = automaticRetryAllowed(
    definition.effectClass,
    idempotencyScope,
    requestedMaxAttempts,
  )
    ? requestedMaxAttempts
    : 1;
  const inputSchema = snapshotJson(definition.inputSchema, 'inputSchema');
  const policy = requirePolicyObject(definition.policy);
  const schemaDigest = digestCanonicalJson({ schemaVersion, inputSchema });
  const policyDigest = digestCanonicalJson({
    protocolVersion: 1,
    capabilityId,
    schemaVersion,
    executionTarget,
    effectClass: definition.effectClass,
    idempotencyScope: idempotencyScope ?? null,
    supportsLookup: definition.supportsLookup,
    supportsCancel: definition.supportsCancel,
    approvalPolicy: definition.approvalPolicy,
    timeoutMs,
    maxAttempts,
    policy,
  });
  const capability: RegisteredToolCapability = Object.freeze({
    capabilityId,
    schemaVersion,
    inputSchema,
    schemaDigest,
    executionTarget,
    effectClass: definition.effectClass,
    ...(idempotencyScope ? { idempotencyScope } : {}),
    supportsLookup: definition.supportsLookup,
    supportsCancel: definition.supportsCancel,
    approvalPolicy: definition.approvalPolicy,
    timeoutMs,
    maxAttempts,
    policy,
    policyDigest,
  });
  return { capability };
}

class DefaultToolCapabilityRegistry implements ToolCapabilityRegistry {
  private readonly capabilities = new Map<string, RegisteredToolCapability>();

  constructor(initial: readonly ToolCapabilityDefinition[] = []) {
    for (const definition of initial) this.register(definition);
  }

  register(definition: ToolCapabilityDefinition): RegisteredToolCapability {
    const { capability } = normalizeDefinition(definition);
    this.capabilities.set(capability.capabilityId, capability);
    return capability;
  }

  get(capabilityId: string): RegisteredToolCapability | undefined {
    return this.capabilities.get(capabilityId);
  }

  require(capabilityId: string): RegisteredToolCapability {
    const capability = this.capabilities.get(capabilityId);
    if (!capability) throw new ToolCapabilityNotFoundError(capabilityId);
    return capability;
  }

  list(): readonly RegisteredToolCapability[] {
    return [...this.capabilities.values()];
  }
}

export function createToolCapabilityRegistry(
  initial: readonly ToolCapabilityDefinition[] = [],
): ToolCapabilityRegistry {
  return new DefaultToolCapabilityRegistry(initial);
}
