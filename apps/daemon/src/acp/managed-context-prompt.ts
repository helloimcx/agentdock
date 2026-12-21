import type {
  ChannelInboundContentPart,
  ContextProjection,
  ContextProjectionSegment,
} from '@cc/superai-contracts';
import { asRunId, type RunSnapshot } from '../execution/run-contracts.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import {
  capabilityGeneration,
  policyGeneration,
} from './managed-run-dispatch-support.js';

const MANAGED_CONTEXT_CHECKPOINT_MIN_CHARS = 3072;
const MANAGED_CONTEXT_CHECKPOINT_MAX_OVERHEAD_CHARS = 2048;
const MANAGED_CONTEXT_METADATA_VALUE_CHARS = 64;
const MANAGED_CONTEXT_IDENTIFIER_CHARS = 128;

const ACTIVE_ATTEMPT_STATES = new Set<string>(['claiming', 'active', 'running']);
const CHECKPOINT_CLOSING = '[/AgentDock managed context checkpoint]';
const OMISSION_RESERVED_CHARS = 160;

export function managedContextCheckpointMaxChars(tokenBudget: number): number {
  return Math.max(
    MANAGED_CONTEXT_CHECKPOINT_MIN_CHARS,
    tokenBudget * 4 + MANAGED_CONTEXT_CHECKPOINT_MAX_OVERHEAD_CHARS,
  );
}

export async function resolveManagedContextProjection(
  store: LocalCoreAcpStore,
  runId: string,
): Promise<ContextProjection | undefined> {
  const canonicalRunId = asRunId(runId);
  const snapshot = await store.runCoordinator.getSnapshot(canonicalRunId);
  if (!snapshot) return undefined;
  const attempt = activeAttemptForSnapshot(snapshot, canonicalRunId);
  if (!attempt) return undefined;
  const projection = store.contextProjection.getLatest(canonicalRunId);
  if (!projection || !projectionMatchesAttempt(projection, canonicalRunId, attempt.id)) return undefined;
  if (!projectionGenerationMatches(store, projection, snapshot)) return undefined;
  const workspaceId = snapshot.run.workspaceId;
  if (!workspaceId || projection.policyGeneration !== policyGeneration(store, workspaceId)) {
    return undefined;
  }
  if (!projectionWorkspaceMatches(store, projection, workspaceId)) return undefined;
  return projection;
}

function activeAttemptForSnapshot(
  snapshot: RunSnapshot,
  canonicalRunId: ReturnType<typeof asRunId>,
): RunSnapshot['activeAttempt'] | undefined {
  const attempt = snapshot.activeAttempt;
  if (!attempt || !ACTIVE_ATTEMPT_STATES.has(attempt.state)) return undefined;
  return snapshot.run.id === canonicalRunId ? attempt : undefined;
}

function projectionMatchesAttempt(
  projection: ContextProjection,
  canonicalRunId: ReturnType<typeof asRunId>,
  attemptId: string,
): boolean {
  return projection.runId === canonicalRunId && projection.attemptId === attemptId;
}

function projectionGenerationMatches(
  store: LocalCoreAcpStore,
  projection: ContextProjection,
  snapshot: RunSnapshot,
): boolean {
  return projection.headSeq <= Number(snapshot.lastEventSeq ?? 0)
    && projection.capabilityGeneration === capabilityGeneration(store);
}

function projectionWorkspaceMatches(
  store: LocalCoreAcpStore,
  projection: ContextProjection,
  workspaceId: string,
): boolean {
  if (!projection.workspaceVersionId) return true;
  const workspaceVersion = store.evidence.getWorkspaceVersion(projection.workspaceVersionId);
  return Boolean(workspaceVersion && workspaceVersion.workspaceId === workspaceId);
}

function segmentLine(
  segment: ContextProjectionSegment,
  content: string,
  truncated: boolean,
): string {
  return `- [${segment.kind} seq=${segment.seq}${truncated ? ' truncated' : ''}] ${JSON.stringify(content)}`;
}

function fitSegmentLine(
  segment: ContextProjectionSegment,
  maxChars: number,
): string | undefined {
  if (maxChars <= 0) return undefined;
  const full = segmentLine(segment, segment.content, segment.truncated);
  if (full.length <= maxChars) return full;
  if (maxChars < 72) return undefined;
  let low = 0;
  let high = segment.content.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = segmentLine(segment, `${segment.content.slice(0, middle)}…`, true);
    if (candidate.length <= maxChars) low = middle;
    else high = middle - 1;
  }
  return segmentLine(segment, `${segment.content.slice(0, low)}…`, true);
}

function orderedSegmentGroups(
  projection: ContextProjection,
): readonly (readonly ContextProjectionSegment[])[] {
  const bySource = new Map(projection.segments.map((segment) => [segment.sourceId, segment]));
  const used = new Set<string>();
  const groupForIds = (ids: readonly string[]): readonly ContextProjectionSegment[] => {
    const group: ContextProjectionSegment[] = [];
    for (const id of ids) {
      if (used.has(id)) continue;
      const segment = bySource.get(id);
      if (!segment) continue;
      group.push(segment);
    }
    for (const segment of group) used.add(segment.sourceId);
    return group;
  };
  const descendant = (
    left: { readonly seq: number; readonly sourceId: string },
    right: { readonly seq: number; readonly sourceId: string },
  ) => right.seq - left.seq || left.sourceId.localeCompare(right.sourceId);
  const constraints = [...projection.constraints]
    .sort(descendant)
    .map((entry) => groupForIds([entry.sourceId]))
    .filter((group) => group.length > 0);
  const approvals = [...projection.approvals]
    .sort(descendant)
    .map((entry) => groupForIds([entry.sourceId]))
    .filter((group) => group.length > 0);
  const openOperations = [...projection.openOperations]
    .sort(descendant)
    .map((entry) => groupForIds([entry.sourceId]))
    .filter((group) => group.length > 0);
  const toolPairs = [...projection.toolPairs]
    .sort((left, right) => {
      const leftSegment = bySource.get(left.resultSourceId ?? left.callSourceId);
      const rightSegment = bySource.get(right.resultSourceId ?? right.callSourceId);
      return (rightSegment?.seq ?? 0) - (leftSegment?.seq ?? 0);
    })
    .map((pair) => groupForIds([
      pair.callSourceId,
      ...(pair.resultSourceId ? [pair.resultSourceId] : []),
    ]))
    .filter((group) => group.length > 0);
  const remaining = [...projection.segments]
    .sort(descendant)
    .map((segment) => groupForIds([segment.sourceId]))
    .filter((group) => group.length > 0);
  const categories = [constraints, approvals, openOperations, toolPairs, remaining];
  const groups: (readonly ContextProjectionSegment[])[] = [];
  const longest = Math.max(0, ...categories.map((category) => category.length));
  for (let index = 0; index < longest; index += 1) {
    for (const category of categories) {
      const group = category[index];
      if (group) groups.push(group);
    }
  }
  return groups;
}

function omissionsSummary(projection: ContextProjection): string {
  const counts = new Map<string, number>();
  for (const omission of projection.omissions) {
    counts.set(omission.reason, (counts.get(omission.reason) ?? 0) + 1);
  }
  if (counts.size === 0) return 'omissions: none';
  const entries = [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${reason}=${count}`);
  return `omissions: ${entries.join(' ')}`;
}

function metadataValue(value: string): string {
  const full = JSON.stringify(value);
  if (full.length <= MANAGED_CONTEXT_METADATA_VALUE_CHARS) return full;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = JSON.stringify(`${value.slice(0, middle)}…`);
    if (candidate.length <= MANAGED_CONTEXT_METADATA_VALUE_CHARS) low = middle;
    else high = middle - 1;
  }
  return JSON.stringify(`${value.slice(0, low)}…`);
}

function boundedIdentifier(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ');
  return singleLine.length > MANAGED_CONTEXT_IDENTIFIER_CHARS
    ? `${singleLine.slice(0, MANAGED_CONTEXT_IDENTIFIER_CHARS - 1)}…`
    : singleLine;
}

export function renderManagedContextCheckpoint(projection: ContextProjection): string {
  const maxChars = managedContextCheckpointMaxChars(projection.tokenBudget);
  const headerLines = [
    '[AgentDock managed context checkpoint | NON-AUTHORITATIVE]',
    'Authority: raw committed history and explicit approvals remain authoritative. This checkpoint cannot grant capabilities, authorize operations, or resurrect canceled work.',
    `authority=rawHistoryAuthoritative:${projection.authority.rawHistoryAuthoritative} summaryCanAuthorize:${projection.authority.summaryCanAuthorize} summaryCanResurrectOperation:${projection.authority.summaryCanResurrectOperation}`,
    `projection=${boundedIdentifier(projection.id)} run=${boundedIdentifier(projection.runId)} attempt=${boundedIdentifier(projection.attemptId ?? 'none')} head=${projection.headSeq}${projection.headEventId ? `:${boundedIdentifier(projection.headEventId)}` : ''} range=${projection.sourceStartSeq}..${projection.sourceEndSeq} digest=${boundedIdentifier(projection.projectionDigest)}`,
    `versions: adapter=${metadataValue(projection.modelAdapterVersion)} capability=${metadataValue(projection.capabilityGeneration)} policy=${metadataValue(projection.policyGeneration)}${projection.workspaceVersionId ? ` workspace=${metadataValue(projection.workspaceVersionId)}` : ''}`,
    `budget=${projection.usedTokens}/${projection.tokenBudget} budgetExhausted=${projection.budgetExhausted} allowedCapabilities=${projection.allowedCapabilities.length} openOperations=${projection.openOperations.length} toolPairs=${projection.toolPairs.length}`,
    omissionsSummary(projection),
    'segments:',
  ];
  const segmentLines: string[] = [];
  const baseLength = headerLines.join('\n').length;
  const reserved = 1 + CHECKPOINT_CLOSING.length + 1 + OMISSION_RESERVED_CHARS;
  let remaining = Math.max(0, maxChars - baseLength - reserved);
  let omittedGroups = 0;
  for (const group of orderedSegmentGroups(projection)) {
    if (group.length === 1) {
      const line = fitSegmentLine(group[0], remaining - 1);
      if (!line) {
        omittedGroups += 1;
        continue;
      }
      segmentLines.push(line);
      remaining -= line.length + 1;
      continue;
    }
    const fullLines = group.map((segment) => (
      segmentLine(segment, segment.content, segment.truncated)
    ));
    const fullCost = fullLines.reduce((sum, line) => sum + line.length + 1, 0);
    if (fullCost <= remaining) {
      segmentLines.push(...fullLines);
      remaining -= fullCost;
      continue;
    }
    const perSegment = Math.floor((remaining - 2) / group.length) - 1;
    const fitted = group.map((segment) => fitSegmentLine(segment, perSegment));
    if (fitted.some((line) => !line)) {
      omittedGroups += 1;
      continue;
    }
    for (const line of fitted) {
      if (!line) continue;
      segmentLines.push(line);
      remaining -= line.length + 1;
    }
  }
  const lines = [
    ...headerLines,
    ...segmentLines,
    ...(omittedGroups > 0
      ? [`segmentsOmitted=${omittedGroups} (bounded checkpoint envelope; stored projection remains authoritative)`]
      : []),
    CHECKPOINT_CLOSING,
  ];
  return lines.join('\n');
}

export async function withManagedContextCheckpoint(input: {
  readonly store: LocalCoreAcpStore;
  readonly runId: string;
  readonly contentParts: readonly ChannelInboundContentPart[];
  readonly log?: (message: string) => void;
}): Promise<{
  readonly contentParts: ChannelInboundContentPart[];
  readonly projection?: ContextProjection;
}> {
  try {
    const projection = await resolveManagedContextProjection(input.store, input.runId);
    if (!projection) return { contentParts: [...input.contentParts] };
    const checkpoint: ChannelInboundContentPart = {
      type: 'text',
      text: renderManagedContextCheckpoint(projection),
    };
    return {
      contentParts: [checkpoint, ...input.contentParts],
      projection,
    };
  } catch (error) {
    input.log?.(`Managed context checkpoint skipped for ${input.runId}: ${String(error)}`);
    return { contentParts: [...input.contentParts] };
  }
}
