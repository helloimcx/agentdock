import type {
  AttemptId,
  OperationId,
  PrincipalId,
  RunId,
  WorkspaceVersionId,
} from './execution.js';

export type ContextProjectionSourceKind =
  | 'constraint'
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'open_operation'
  | 'approval'
  | 'memory'
  | 'summary';

export type ContextProjectionToolStatus =
  | 'open'
  | 'running'
  | 'unknown'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface ContextProjectionSource {
  readonly id: string;
  readonly seq: number;
  readonly kind: ContextProjectionSourceKind;
  readonly content: string;
  readonly tokenCount?: number;
  readonly principalId?: PrincipalId;
  readonly workspaceId?: string;
  readonly branchId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly operationId?: OperationId;
  readonly status?: ContextProjectionToolStatus;
  readonly stale?: boolean;
  readonly relevance?: number;
}

export type ContextProjectionOmissionReason =
  | 'unauthorized'
  | 'stale_memory'
  | 'inactive_branch'
  | 'orphan_tool_result'
  | 'duplicate_tool_call'
  | 'invalid_tool_pair'
  | 'terminal_operation'
  | 'budget_exhausted'
  | 'context_window_truncated';

export interface ContextProjectionOmission {
  readonly sourceId?: string;
  readonly seq?: number;
  readonly reason: ContextProjectionOmissionReason;
}

export interface ContextProjectionSegment {
  readonly sourceId: string;
  readonly seq: number;
  readonly kind: ContextProjectionSourceKind;
  readonly content: string;
  readonly tokenCount: number;
  readonly truncated: boolean;
}

export interface ContextProjectionConstraint {
  readonly sourceId: string;
  readonly seq: number;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ContextProjectionApproval {
  readonly sourceId: string;
  readonly seq: number;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ContextProjectionOpenOperation {
  readonly sourceId: string;
  readonly seq: number;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly operationId?: OperationId;
  readonly status: 'open' | 'running' | 'unknown';
  readonly replaySafe: false;
}

export interface ContextProjectionToolPair {
  readonly callSourceId: string;
  readonly resultSourceId?: string;
  readonly complete: boolean;
  readonly truncated: boolean;
}

export interface ContextProjectionAuthority {
  readonly rawHistoryAuthoritative: true;
  readonly summaryCanAuthorize: false;
  readonly summaryCanResurrectOperation: false;
}

export interface ContextProjectionSourceRange {
  readonly runId: RunId;
  readonly attemptId?: AttemptId;
  readonly sourceStartSeq: number;
  readonly sourceEndSeq: number;
  readonly headEventId?: string;
  readonly headSeq: number;
  readonly activeBranchId?: string;
  readonly modelAdapterVersion: string;
  readonly workspaceVersionId?: WorkspaceVersionId;
  readonly capabilityGeneration: string;
  readonly policyGeneration: string;
  readonly tokenBudget: number;
}

export interface ContextProjection extends ContextProjectionSourceRange {
  readonly id: string;
  readonly usedTokens: number;
  readonly budgetExhausted: boolean;
  readonly projectionDigest: string;
  readonly segments: readonly ContextProjectionSegment[];
  readonly omissions: readonly ContextProjectionOmission[];
  readonly constraints: readonly ContextProjectionConstraint[];
  readonly approvals: readonly ContextProjectionApproval[];
  readonly openOperations: readonly ContextProjectionOpenOperation[];
  readonly toolPairs: readonly ContextProjectionToolPair[];
  readonly allowedCapabilities: readonly string[];
  readonly authority: ContextProjectionAuthority;
  readonly createdAt: string;
}

export interface ContextProjectionBuildInput extends ContextProjectionSourceRange {
  readonly principalId?: PrincipalId;
  readonly workspaceId?: string;
  readonly authorizedCapabilities?: readonly string[];
  readonly sources: readonly ContextProjectionSource[];
  readonly sourceOmissions?: readonly ContextProjectionOmission[];
  readonly id?: string;
  readonly createdAt?: string;
}

export const RUN_RELATIONSHIP_STATES = [
  'pending',
  'waiting',
  'running',
  'cancel_requested',
  'completed',
  'failed',
  'canceled',
  'blocked',
] as const;

export type RunRelationshipState = (typeof RUN_RELATIONSHIP_STATES)[number];

export type RunWorkspaceMergePolicy = 'none' | 'validated_merge';
export type RunWorkspaceSerialization = 'parallel' | 'serial';

export interface RunRelationship {
  readonly id: string;
  readonly parentRunId: RunId;
  readonly childRunId: RunId;
  readonly requestKey: string;
  readonly depth: number;
  readonly fanoutIndex: number;
  readonly state: RunRelationshipState;
  readonly allowedCapabilities: readonly string[];
  readonly parentCapabilitiesDigest: string;
  readonly inputContractDigest: string;
  readonly outputContractDigest?: string;
  readonly acceptanceRule: string;
  readonly writeAccess: boolean;
  readonly serialization: RunWorkspaceSerialization;
  readonly workspaceBranch?: string;
  readonly mergePolicy: RunWorkspaceMergePolicy;
  readonly budgetReservationId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

