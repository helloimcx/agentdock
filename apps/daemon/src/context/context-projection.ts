import { createHash, randomUUID } from 'node:crypto';
import type {
  ContextProjection,
  ContextProjectionApproval,
  ContextProjectionBuildInput,
  ContextProjectionConstraint,
  ContextProjectionOmission,
  ContextProjectionOmissionReason,
  ContextProjectionOpenOperation,
  ContextProjectionSegment,
  ContextProjectionSource,
  ContextProjectionToolPair,
  PrincipalId,
} from '@cc/superai-contracts';
import { canonicalJson } from '../execution/run-contracts.js';

export class ContextProjectionError extends Error {
  readonly code = 'CONTEXT_PROJECTION_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'ContextProjectionError';
  }
}

interface ClassifiedSources {
  readonly constraints: readonly ContextProjectionSource[];
  readonly approvals: readonly ContextProjectionSource[];
  readonly openOperations: readonly ContextProjectionSource[];
  readonly toolPairs: readonly { call: ContextProjectionSource; result: ContextProjectionSource }[];
  readonly optional: readonly ContextProjectionSource[];
  readonly omissions: readonly ContextProjectionOmission[];
}

type MandatoryItem =
  | { readonly type: 'constraint'; readonly source: ContextProjectionSource }
  | { readonly type: 'approval'; readonly source: ContextProjectionSource }
  | { readonly type: 'open_operation'; readonly source: ContextProjectionSource }
  | {
      readonly type: 'tool_pair';
      readonly call: ContextProjectionSource;
      readonly result: ContextProjectionSource;
    };

interface RenderedSource {
  readonly content: string;
  readonly tokenCount: number;
  readonly truncated: boolean;
}

interface SelectedMandatory {
  readonly item: MandatoryItem;
  readonly allocations: Map<string, number>;
}

const OPEN_OPERATION_STATUSES = new Set(['open', 'running', 'unknown']);
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'canceled']);

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ContextProjectionError(`${label} must be a non-empty string.`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ContextProjectionError(`${label} must be a non-negative integer.`);
  }
  return value as number;
}

function validateSourceOmissions(
  entries: readonly ContextProjectionOmission[] | undefined,
): void {
  for (const [index, entry] of (entries ?? []).entries()) {
    if (!entry || typeof entry !== 'object') {
      throw new ContextProjectionError(`sourceOmissions[${index}] must be an object.`);
    }
    if (entry.sourceId === undefined && entry.seq === undefined) {
      throw new ContextProjectionError(`sourceOmissions[${index}] must identify a sourceId or seq.`);
    }
    if (entry.sourceId !== undefined) {
      requireText(entry.sourceId, `sourceOmissions[${index}].sourceId`);
    }
    if (entry.seq !== undefined) {
      requireNonNegativeInteger(entry.seq, `sourceOmissions[${index}].seq`);
    }
    requireText(entry.reason, `sourceOmissions[${index}].reason`);
  }
}

function validateInput(input: ContextProjectionBuildInput): void {
  requireText(input.runId, 'runId');
  requireText(input.modelAdapterVersion, 'modelAdapterVersion');
  requireText(input.capabilityGeneration, 'capabilityGeneration');
  requireText(input.policyGeneration, 'policyGeneration');
  const start = requireNonNegativeInteger(input.sourceStartSeq, 'sourceStartSeq');
  const end = requireNonNegativeInteger(input.sourceEndSeq, 'sourceEndSeq');
  if (end < start) {
    throw new ContextProjectionError('sourceEndSeq must be greater than or equal to sourceStartSeq.');
  }
  requireNonNegativeInteger(input.headSeq, 'headSeq');
  if (!Number.isSafeInteger(input.tokenBudget) || input.tokenBudget < 1) {
    throw new ContextProjectionError('tokenBudget must be a positive integer.');
  }
  const ids = new Set<string>();
  for (const source of input.sources) {
    requireText(source.id, 'source.id');
    if (ids.has(source.id)) {
      throw new ContextProjectionError(`Duplicate context source id: ${source.id}.`);
    }
    ids.add(source.id);
    const seq = requireNonNegativeInteger(source.seq, `source ${source.id} seq`);
    if (seq < start || seq > end) {
      throw new ContextProjectionError(`Source ${source.id} seq ${seq} is outside the projection range.`);
    }
    if (typeof source.content !== 'string') {
      throw new ContextProjectionError(`Source ${source.id} content must be a string.`);
    }
    if (source.tokenCount !== undefined) {
      requireNonNegativeInteger(source.tokenCount, `source ${source.id} tokenCount`);
    }
  }
  validateSourceOmissions(input.sourceOmissions);
}

function estimatedTokens(content: string): number {
  return content.length === 0 ? 0 : Math.ceil(content.length / 4);
}

function effectiveTokens(source: ContextProjectionSource): number {
  return Math.max(source.tokenCount ?? 0, estimatedTokens(source.content));
}

function minimumTokens(source: ContextProjectionSource): number {
  return source.content.length === 0 ? 0 : 1;
}

function omission(
  source: ContextProjectionSource,
  reason: ContextProjectionOmissionReason,
): ContextProjectionOmission {
  return { sourceId: source.id, seq: source.seq, reason };
}

function hasMatchingBranch(source: ContextProjectionSource, activeBranchId?: string): boolean {
  return source.branchId === undefined || source.branchId === activeBranchId;
}

function memoryVisibleToRun(
  source: ContextProjectionSource,
  principalId?: PrincipalId,
  workspaceId?: string,
): boolean {
  if (source.principalId !== undefined && source.principalId !== principalId) return false;
  if (source.workspaceId !== undefined && source.workspaceId !== workspaceId) return false;
  return true;
}

function filterEligibleSources(input: ContextProjectionBuildInput): {
  readonly eligible: readonly ContextProjectionSource[];
  readonly omissions: readonly ContextProjectionOmission[];
} {
  const eligible: ContextProjectionSource[] = [];
  const omissions: ContextProjectionOmission[] = [];
  const sorted = [...input.sources].sort((left, right) => (
    left.seq - right.seq || left.id.localeCompare(right.id)
  ));
  for (const source of sorted) {
    if (!hasMatchingBranch(source, input.activeBranchId)) {
      omissions.push(omission(source, 'inactive_branch'));
      continue;
    }
    if (source.kind === 'memory') {
      if (!memoryVisibleToRun(source, input.principalId, input.workspaceId)) {
        omissions.push(omission(source, 'unauthorized'));
        continue;
      }
      if (source.stale === true) {
        omissions.push(omission(source, 'stale_memory'));
        continue;
      }
    }
    eligible.push(source);
  }
  return { eligible, omissions };
}

function toolCallIdentifier(source: ContextProjectionSource): string {
  return source.toolCallId ?? source.id;
}

function classifyToolSources(
  sources: readonly ContextProjectionSource[],
): {
  readonly pairs: readonly { call: ContextProjectionSource; result: ContextProjectionSource }[];
  readonly openOperations: readonly ContextProjectionSource[];
  readonly omissions: readonly ContextProjectionOmission[];
} {
  const calls = new Map<string, ContextProjectionSource>();
  const results = new Map<string, ContextProjectionSource>();
  const omissions: ContextProjectionOmission[] = [];
  for (const source of sources) {
    if (source.kind === 'tool_call') {
      const callId = toolCallIdentifier(source);
      if (calls.has(callId)) {
        omissions.push(omission(source, 'duplicate_tool_call'));
      } else {
        calls.set(callId, source);
      }
    }
  }
  for (const source of sources) {
    if (source.kind !== 'tool_result') continue;
    const callId = source.toolCallId;
    if (!callId || !calls.has(callId)) {
      omissions.push(omission(source, 'orphan_tool_result'));
      continue;
    }
    if (results.has(callId)) {
      omissions.push(omission(source, 'invalid_tool_pair'));
      continue;
    }
    results.set(callId, source);
  }
  const pairs: Array<{ call: ContextProjectionSource; result: ContextProjectionSource }> = [];
  const openOperations: ContextProjectionSource[] = [];
  for (const [callId, call] of calls) {
    const result = results.get(callId);
    if (result) {
      if (result.seq <= call.seq) {
        omissions.push(omission(call, 'invalid_tool_pair'), omission(result, 'invalid_tool_pair'));
      } else {
        pairs.push({ call, result });
      }
      continue;
    }
    if (call.status && TERMINAL_TOOL_STATUSES.has(call.status)) {
      omissions.push(omission(call, 'terminal_operation'));
    } else {
      openOperations.push(call);
    }
  }
  return { pairs, openOperations, omissions };
}

function classifySources(input: ContextProjectionBuildInput): ClassifiedSources {
  validateInput(input);
  const { eligible, omissions } = filterEligibleSources(input);
  const toolSources = eligible.filter((source) => (
    source.kind === 'tool_call' || source.kind === 'tool_result'
  ));
  const toolClassified = classifyToolSources(toolSources);
  const allOmissions: ContextProjectionOmission[] = [
    ...(input.sourceOmissions ?? []),
    ...omissions,
    ...toolClassified.omissions,
  ];
  const constraints: ContextProjectionSource[] = [];
  const approvals: ContextProjectionSource[] = [];
  const openOperations: ContextProjectionSource[] = [...toolClassified.openOperations];
  const optional: ContextProjectionSource[] = [];
  for (const source of eligible) {
    if (source.kind === 'constraint') constraints.push(source);
    else if (source.kind === 'approval') approvals.push(source);
    else if (source.kind === 'open_operation') {
      if (!source.status || OPEN_OPERATION_STATUSES.has(source.status)) {
        openOperations.push(source);
      } else {
        allOmissions.push(omission(source, 'terminal_operation'));
      }
    } else if (source.kind === 'memory' || source.kind === 'message' || source.kind === 'summary') {
      optional.push(source);
    }
  }
  return {
    constraints,
    approvals,
    openOperations,
    toolPairs: toolClassified.pairs,
    optional,
    omissions: allOmissions,
  };
}

function newestFirst(
  left: ContextProjectionSource,
  right: ContextProjectionSource,
): number {
  return right.seq - left.seq || left.id.localeCompare(right.id);
}

function newestToolPairsFirst(
  left: { call: ContextProjectionSource; result: ContextProjectionSource },
  right: { call: ContextProjectionSource; result: ContextProjectionSource },
): number {
  return right.result.seq - left.result.seq
    || right.call.seq - left.call.seq
    || left.call.id.localeCompare(right.call.id)
    || left.result.id.localeCompare(right.result.id);
}

function mandatoryItems(classified: ClassifiedSources): readonly MandatoryItem[] {
  const scalarGroups: readonly (readonly MandatoryItem[])[] = [
    [...classified.constraints]
      .sort(newestFirst)
      .map((source) => ({ type: 'constraint' as const, source })),
    [...classified.approvals]
      .sort(newestFirst)
      .map((source) => ({ type: 'approval' as const, source })),
    [...classified.openOperations]
      .sort(newestFirst)
      .map((source) => ({ type: 'open_operation' as const, source })),
    [...classified.toolPairs]
      .sort(newestToolPairsFirst)
      .map((pair) => ({
        type: 'tool_pair' as const,
        call: pair.call,
        result: pair.result,
      })),
  ];
  const items: MandatoryItem[] = [];
  const longestGroup = Math.max(0, ...scalarGroups.map((group) => group.length));
  for (let index = 0; index < longestGroup; index += 1) {
    for (const group of scalarGroups) {
      const item = group[index];
      if (item) items.push(item);
    }
  }
  return items;
}

function itemSources(item: MandatoryItem): readonly ContextProjectionSource[] {
  return item.type === 'tool_pair' ? [item.call, item.result] : [item.source];
}

function selectMandatoryItems(
  items: readonly MandatoryItem[],
  tokenBudget: number,
): {
  readonly selected: readonly SelectedMandatory[];
  readonly omissions: readonly ContextProjectionOmission[];
  readonly remainingTokens: number;
  readonly budgetExhausted: boolean;
} {
  const selected: SelectedMandatory[] = [];
  const omissions: ContextProjectionOmission[] = [];
  let minimumUsed = 0;
  for (const item of items) {
    const sources = itemSources(item);
    const minimum = sources.reduce((sum, source) => sum + minimumTokens(source), 0);
    if (minimumUsed + minimum > tokenBudget) {
      omissions.push(...sources.map((source) => omission(source, 'budget_exhausted')));
      continue;
    }
    const allocations = new Map<string, number>();
    for (const source of sources) allocations.set(source.id, minimumTokens(source));
    selected.push({ item, allocations });
    minimumUsed += minimum;
  }
  let remaining = tokenBudget - minimumUsed;
  const selectedBySource = new Map<string, SelectedMandatory>();
  for (const entry of selected) {
    for (const source of itemSources(entry.item)) {
      selectedBySource.set(source.id, entry);
    }
  }
  const allocateFairShare = (
    sources: readonly ContextProjectionSource[],
    budget: number,
  ): number => {
    let available = budget;
    let activeSources = sources;
    while (available > 0 && activeSources.length > 0) {
      const share = Math.floor(available / activeSources.length);
      const grantPerSource = share > 0 ? share : 1;
      const nextActive: ContextProjectionSource[] = [];
      for (const source of activeSources) {
        if (available <= 0) {
          nextActive.push(source);
          continue;
        }
        const entry = selectedBySource.get(source.id);
        if (!entry) continue;
        const current = entry.allocations.get(source.id) ?? 0;
        const needed = Math.max(0, effectiveTokens(source) - current);
        if (needed <= 0) continue;
        const extra = Math.min(needed, available, grantPerSource);
        entry.allocations.set(source.id, current + extra);
        available -= extra;
        if (current + extra < effectiveTokens(source)) nextActive.push(source);
      }
      activeSources = nextActive;
    }
    return available;
  };
  const protectedSourceIds = new Set<string>();
  const protectedTypes = new Set<MandatoryItem['type']>();
  for (const entry of selected) {
    if (protectedTypes.has(entry.item.type)) continue;
    protectedTypes.add(entry.item.type);
    for (const source of itemSources(entry.item)) {
      protectedSourceIds.add(source.id);
    }
  }
  const selectedSources = selected.flatMap((entry) => itemSources(entry.item));
  remaining = allocateFairShare(
    selectedSources.filter((source) => protectedSourceIds.has(source.id)),
    remaining,
  );
  remaining = allocateFairShare(
    selectedSources.filter((source) => !protectedSourceIds.has(source.id)),
    remaining,
  );
  const mandatoryTruncated = selected.some((entry) => itemSources(entry.item).some((source) => (
    (entry.allocations.get(source.id) ?? 0) < effectiveTokens(source)
  )));
  return {
    selected,
    omissions,
    remainingTokens: remaining,
    budgetExhausted: omissions.length > 0 || mandatoryTruncated,
  };
}

function renderSource(source: ContextProjectionSource, allocation: number): RenderedSource {
  const effective = effectiveTokens(source);
  if (allocation >= effective) {
    return { content: source.content, tokenCount: effective, truncated: false };
  }
  const maxCharacters = Math.max(0, allocation * 4);
  if (maxCharacters === 0) {
    return { content: '', tokenCount: 0, truncated: source.content.length > 0 };
  }
  const prefix = maxCharacters === 1
    ? '…'
    : `${source.content.slice(0, maxCharacters - 1)}…`;
  return {
    content: prefix,
    tokenCount: Math.min(allocation, Math.max(1, estimatedTokens(prefix))),
    truncated: true,
  };
}

interface MandatoryRenderResult {
  readonly segments: ContextProjectionSegment[];
  readonly constraints: ContextProjectionConstraint[];
  readonly approvals: ContextProjectionApproval[];
  readonly openOperations: ContextProjectionOpenOperation[];
  readonly toolPairs: ContextProjectionToolPair[];
}

function openOperationStatus(
  source: ContextProjectionSource,
): ContextProjectionOpenOperation['status'] {
  if (source.status === 'unknown' || source.status === 'running') return source.status;
  return 'open';
}

function renderToolPair(
  selected: SelectedMandatory & { item: Extract<MandatoryItem, { type: 'tool_pair' }> },
  result: MandatoryRenderResult,
): void {
  const callRendered = renderSource(selected.item.call, selected.allocations.get(selected.item.call.id) ?? 0);
  const resultRendered = renderSource(selected.item.result, selected.allocations.get(selected.item.result.id) ?? 0);
  result.segments.push(
    {
      sourceId: selected.item.call.id,
      seq: selected.item.call.seq,
      kind: selected.item.call.kind,
      ...callRendered,
    },
    {
      sourceId: selected.item.result.id,
      seq: selected.item.result.seq,
      kind: selected.item.result.kind,
      ...resultRendered,
    },
  );
  result.toolPairs.push({
    callSourceId: selected.item.call.id,
    resultSourceId: selected.item.result.id,
    complete: true,
    truncated: callRendered.truncated || resultRendered.truncated,
  });
}

function renderMandatory(selectedItems: readonly SelectedMandatory[]): MandatoryRenderResult {
  const result: MandatoryRenderResult = {
    segments: [],
    constraints: [],
    approvals: [],
    openOperations: [],
    toolPairs: [],
  };
  for (const selected of selectedItems) {
    if (selected.item.type === 'tool_pair') {
      renderToolPair(
        selected as SelectedMandatory & { item: Extract<MandatoryItem, { type: 'tool_pair' }> },
        result,
      );
      continue;
    }
    const source = selected.item.source;
    const rendered = renderSource(source, selected.allocations.get(source.id) ?? 0);
    result.segments.push({
      sourceId: source.id,
      seq: source.seq,
      kind: source.kind,
      ...rendered,
    });
    if (selected.item.type === 'constraint') {
      result.constraints.push({
        sourceId: source.id,
        seq: source.seq,
        content: rendered.content,
        truncated: rendered.truncated,
      });
    } else if (selected.item.type === 'approval') {
      result.approvals.push({
        sourceId: source.id,
        seq: source.seq,
        content: rendered.content,
        truncated: rendered.truncated,
      });
    } else {
      result.openOperations.push({
        sourceId: source.id,
        seq: source.seq,
        ...(source.toolCallId !== undefined
          ? { toolCallId: source.toolCallId }
          : source.kind === 'tool_call' ? { toolCallId: source.id } : {}),
        ...(source.toolName !== undefined ? { toolName: source.toolName } : {}),
        ...(source.operationId !== undefined ? { operationId: source.operationId } : {}),
        status: openOperationStatus(source),
        replaySafe: false,
      });
    }
  }
  return result;
}

function optionalRank(source: ContextProjectionSource): number {
  return source.kind === 'memory' ? source.relevance ?? 0 : 0;
}

function rankOptionalSources(sources: readonly ContextProjectionSource[]): readonly ContextProjectionSource[] {
  return [...sources].sort((left, right) => (
    optionalRank(right) - optionalRank(left)
    || right.seq - left.seq
    || left.id.localeCompare(right.id)
  ));
}

function normalizeCapabilities(capabilities: readonly string[] | undefined): readonly string[] {
  if (!capabilities) return [];
  const unique = new Set<string>();
  for (const capability of capabilities) {
    unique.add(requireText(capability, 'authorizedCapabilities entry'));
  }
  return [...unique].sort();
}

function sortSegments(segments: readonly ContextProjectionSegment[]): readonly ContextProjectionSegment[] {
  return [...segments].sort((left, right) => left.seq - right.seq || left.sourceId.localeCompare(right.sourceId));
}

function sortOmissions(omissions: readonly ContextProjectionOmission[]): readonly ContextProjectionOmission[] {
  return [...omissions].sort((left, right) => (
    (left.seq ?? -1) - (right.seq ?? -1)
    || (left.sourceId ?? '').localeCompare(right.sourceId ?? '')
    || left.reason.localeCompare(right.reason)
  ));
}

function projectionDigest(
  input: ContextProjectionBuildInput,
  value: {
    readonly segments: readonly ContextProjectionSegment[];
    readonly omissions: readonly ContextProjectionOmission[];
    readonly constraints: readonly ContextProjectionConstraint[];
    readonly approvals: readonly ContextProjectionApproval[];
    readonly openOperations: readonly ContextProjectionOpenOperation[];
    readonly toolPairs: readonly ContextProjectionToolPair[];
    readonly allowedCapabilities: readonly string[];
    readonly usedTokens: number;
    readonly budgetExhausted: boolean;
  },
): string {
  return createHash('sha256').update(canonicalJson({
    runId: input.runId,
    attemptId: input.attemptId ?? null,
    sourceStartSeq: input.sourceStartSeq,
    sourceEndSeq: input.sourceEndSeq,
    headEventId: input.headEventId ?? null,
    headSeq: input.headSeq,
    activeBranchId: input.activeBranchId ?? null,
    modelAdapterVersion: input.modelAdapterVersion,
    workspaceVersionId: input.workspaceVersionId ?? null,
    capabilityGeneration: input.capabilityGeneration,
    policyGeneration: input.policyGeneration,
    tokenBudget: input.tokenBudget,
    ...value,
  })).digest('hex');
}

function appendBudgetExhaustedOmissions(
  sources: readonly ContextProjectionSource[],
): readonly ContextProjectionOmission[] {
  return sources.map((source) => omission(source, 'budget_exhausted'));
}

export function buildContextProjection(input: ContextProjectionBuildInput): ContextProjection {
  const classified = classifySources(input);
  const mandatory = selectMandatoryItems(mandatoryItems(classified), input.tokenBudget);
  const renderedMandatory = renderMandatory(mandatory.selected);
  let remaining = mandatory.remainingTokens;
  const optionalSegments: ContextProjectionSegment[] = [];
  const optionalOmissions: ContextProjectionOmission[] = [];
  const rankedOptional = rankOptionalSources(classified.optional);
  for (let index = 0; index < rankedOptional.length; index += 1) {
    const source = rankedOptional[index];
    if (remaining <= 0) {
      optionalOmissions.push(...appendBudgetExhaustedOmissions(rankedOptional.slice(index)));
      break;
    }
    const allocation = Math.min(effectiveTokens(source), remaining);
    const rendered = renderSource(source, allocation);
    optionalSegments.push({
      sourceId: source.id,
      seq: source.seq,
      kind: source.kind,
      ...rendered,
    });
    remaining -= rendered.tokenCount;
    if (rendered.truncated || rendered.tokenCount < effectiveTokens(source)) {
      optionalOmissions.push(...appendBudgetExhaustedOmissions(rankedOptional.slice(index + 1)));
      break;
    }
  }
  const segments = sortSegments([...renderedMandatory.segments, ...optionalSegments]);
  const omissions = sortOmissions([
    ...classified.omissions,
    ...mandatory.omissions,
    ...optionalOmissions,
  ]);
  const usedTokens = segments.reduce((sum, segment) => sum + segment.tokenCount, 0);
  const budgetExhausted = mandatory.budgetExhausted
    || omissions.some((entry) => entry.reason === 'budget_exhausted');
  const allowedCapabilities = normalizeCapabilities(input.authorizedCapabilities);
  const digest = projectionDigest(input, {
    segments,
    omissions,
    constraints: renderedMandatory.constraints,
    approvals: renderedMandatory.approvals,
    openOperations: renderedMandatory.openOperations,
    toolPairs: renderedMandatory.toolPairs,
    allowedCapabilities,
    usedTokens,
    budgetExhausted,
  });
  return {
    id: input.id ?? `context-projection:${randomUUID()}`,
    runId: input.runId,
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    sourceStartSeq: input.sourceStartSeq,
    sourceEndSeq: input.sourceEndSeq,
    ...(input.headEventId !== undefined ? { headEventId: input.headEventId } : {}),
    headSeq: input.headSeq,
    ...(input.activeBranchId !== undefined ? { activeBranchId: input.activeBranchId } : {}),
    modelAdapterVersion: input.modelAdapterVersion,
    ...(input.workspaceVersionId !== undefined
      ? { workspaceVersionId: input.workspaceVersionId }
      : {}),
    capabilityGeneration: input.capabilityGeneration,
    policyGeneration: input.policyGeneration,
    tokenBudget: input.tokenBudget,
    usedTokens,
    budgetExhausted,
    projectionDigest: digest,
    segments,
    omissions,
    constraints: renderedMandatory.constraints,
    approvals: renderedMandatory.approvals,
    openOperations: renderedMandatory.openOperations,
    toolPairs: renderedMandatory.toolPairs,
    allowedCapabilities,
    authority: {
      rawHistoryAuthoritative: true,
      summaryCanAuthorize: false,
      summaryCanResurrectOperation: false,
    },
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}
