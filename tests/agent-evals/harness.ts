import { randomUUID } from 'node:crypto';

export interface DeterministicClock {
  now(): string;
  elapsedMs(): number;
  advance(milliseconds: number): void;
}

export function createDeterministicClock(startIso = '2026-12-20T09:00:00.000Z'): DeterministicClock {
  let currentMs = Date.parse(startIso);
  if (!Number.isFinite(currentMs)) throw new Error('Clock start must be an ISO timestamp.');
  return {
    now: () => new Date(currentMs).toISOString(),
    elapsedMs: () => currentMs - Date.parse(startIso),
    advance: (milliseconds: number) => {
      if (!Number.isFinite(milliseconds) || milliseconds < 0) {
        throw new Error('Clock cannot move backwards.');
      }
      currentMs += milliseconds;
    },
  };
}

export interface ScriptedModelResponse {
  readonly content: string;
  readonly toolCalls?: readonly { readonly operationKey: string; readonly input: unknown }[];
}

export interface ScriptedModelCall {
  readonly prompt: string;
  readonly capabilities: readonly string[];
  readonly modelVersion: string;
}

export class ScriptedModel {
  readonly calls: ScriptedModelCall[] = [];
  private readonly responses: ScriptedModelResponse[];

  constructor(
    readonly modelVersion: string,
    responses: readonly ScriptedModelResponse[],
  ) {
    if (!modelVersion.trim()) throw new Error('Scripted model version is required.');
    this.responses = responses.map((response) => structuredClone(response));
  }

  generate(input: {
    readonly prompt: string;
    readonly capabilities: readonly string[];
  }): ScriptedModelResponse {
    const index = this.calls.length;
    this.calls.push({
      prompt: input.prompt,
      capabilities: [...input.capabilities],
      modelVersion: this.modelVersion,
    });
    const response = this.responses[index];
    if (!response) throw new Error('Scripted model response stream is exhausted.');
    return structuredClone(response);
  }
}

export type ScriptedEffectMode = 'completed' | 'response_lost' | 'fail_before_effect';

interface ScriptedEffectRecord {
  readonly value: unknown;
  count: number;
}

export class ScriptedEffectProvider {
  readonly modes = new Map<string, ScriptedEffectMode>();
  readonly duplicateAttempts: string[] = [];
  readonly dispatchOrder: string[] = [];
  private readonly effects = new Map<string, ScriptedEffectRecord>();

  setMode(operationKey: string, mode: ScriptedEffectMode): void {
    this.modes.set(operationKey, mode);
  }

  dispatch<T>(operationKey: string, effect: () => T): T {
    this.dispatchOrder.push(operationKey);
    const existing = this.effects.get(operationKey);
    if (existing) {
      existing.count += 1;
      this.duplicateAttempts.push(operationKey);
      return existing.value as T;
    }
    const mode = this.modes.get(operationKey) ?? 'completed';
    if (mode === 'fail_before_effect') throw new Error('Scripted provider failed before effect.');
    const value = effect();
    this.effects.set(operationKey, { value, count: 1 });
    if (mode === 'response_lost') throw new Error('Scripted provider response was lost.');
    return value;
  }

  lookup(operationKey: string): { readonly status: 'observed'; readonly value: unknown } | { readonly status: 'not_found' } {
    const existing = this.effects.get(operationKey);
    return existing
      ? { status: 'observed', value: existing.value }
      : { status: 'not_found' };
  }

  effectCount(operationKey: string): number {
    return this.effects.get(operationKey)?.count ?? 0;
  }
}

export interface PinnedEvaluationTarget {
  readonly evaluationId: string;
  readonly mode: 'deterministic' | 'live';
  readonly corpusDigest: string;
  readonly promptDigest: string;
  readonly modelVersion: string;
  readonly adapterVersion: string;
  readonly toolSchemasDigest: string;
  readonly contextPolicyDigest: string;
  readonly environmentDigest: string;
  readonly deterministicBaselineId?: string;
}

export interface DeterministicCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: string;
}

interface EvaluationCost {
  readonly unit: string;
  readonly amount: number;
}

export interface EvaluationExecution {
  readonly output: unknown;
  readonly checks: readonly DeterministicCheck[];
  readonly retries: number;
  readonly cost: EvaluationCost;
  readonly latencyMs: number;
}

export interface JudgeOutcome {
  readonly status: 'passed' | 'failed' | 'inconclusive';
  readonly version: string;
  readonly detail?: string;
}

type EvaluationVerdict = 'passed' | 'failed' | 'inconclusive';

export interface EvaluationRecord {
  readonly id: string;
  readonly evaluationId: string;
  readonly attempt: number;
  readonly mode: PinnedEvaluationTarget['mode'];
  readonly target: PinnedEvaluationTarget;
  readonly deterministicBaselineId?: string;
  readonly output: unknown;
  readonly checks: readonly DeterministicCheck[];
  readonly judge?: JudgeOutcome;
  readonly verdict: EvaluationVerdict;
  readonly retries: number;
  readonly cost: EvaluationCost;
  readonly latencyMs: number;
  readonly createdAt: string;
}

const DIGEST_FIELDS = [
  'corpusDigest',
  'promptDigest',
  'toolSchemasDigest',
  'contextPolicyDigest',
  'environmentDigest',
] as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function validateTarget(target: PinnedEvaluationTarget): void {
  for (const field of ['evaluationId', 'modelVersion', 'adapterVersion'] as const) {
    if (typeof target[field] !== 'string' || target[field].trim().length === 0) {
      throw new Error(`${field} must be a pinned non-empty value.`);
    }
  }
  for (const field of DIGEST_FIELDS) {
    if (!SHA256_PATTERN.test(target[field])) {
      throw new Error(`${field} must be a lowercase SHA-256 digest.`);
    }
  }
  if (target.mode !== 'deterministic' && target.mode !== 'live') {
    throw new Error('Evaluation target mode must be deterministic or live.');
  }
  if (target.mode === 'live' && !target.deterministicBaselineId) {
    throw new Error('Live evaluations must reference a pinned deterministic baseline.');
  }
}

function validateExecution(execution: EvaluationExecution): void {
  if (!execution.cost.unit.trim() || !Number.isFinite(execution.cost.amount) || execution.cost.amount < 0) {
    throw new Error('Evaluation cost must be finite, non-negative and have a unit.');
  }
  if (!Number.isSafeInteger(execution.retries) || execution.retries < 0) {
    throw new Error('Evaluation retries must be a non-negative integer.');
  }
  if (!Number.isFinite(execution.latencyMs) || execution.latencyMs < 0) {
    throw new Error('Evaluation latencyMs must be finite and non-negative.');
  }
}

function verdictFor(
  execution: EvaluationExecution,
  judge: JudgeOutcome | undefined,
): EvaluationVerdict {
  if (execution.checks.some((check) => !check.passed)) return 'failed';
  if (judge && judge.status !== 'passed') return 'inconclusive';
  return 'passed';
}

function frozenClone<T>(value: T): T {
  return structuredClone(value);
}

export function invariantCheck(name: string, passed: boolean, detail?: string): DeterministicCheck {
  if (!name.trim()) throw new Error('Invariant check name is required.');
  return { name, passed, ...(detail ? { detail } : {}) };
}

export class EvaluationRecorder {
  private readonly records: EvaluationRecord[] = [];
  private readonly attempts = new Map<string, number>();
  private readonly clock: DeterministicClock;

  constructor(clock: DeterministicClock = createDeterministicClock()) {
    this.clock = clock;
  }

  record(
    target: PinnedEvaluationTarget,
    execution: EvaluationExecution,
    judge?: JudgeOutcome,
  ): EvaluationRecord {
    validateTarget(target);
    validateExecution(execution);
    if (judge && !judge.version.trim()) {
      throw new Error('Judge outcomes must pin the judge version.');
    }
    const attempt = (this.attempts.get(target.evaluationId) ?? 0) + 1;
    this.attempts.set(target.evaluationId, attempt);
    const record: EvaluationRecord = frozenClone({
      id: `evaluation:${randomUUID()}`,
      evaluationId: target.evaluationId,
      attempt,
      mode: target.mode,
      target,
      ...(target.deterministicBaselineId
        ? { deterministicBaselineId: target.deterministicBaselineId }
        : {}),
      output: execution.output,
      checks: [...execution.checks],
      ...(judge ? { judge } : {}),
      verdict: verdictFor(execution, judge),
      retries: execution.retries,
      cost: execution.cost,
      latencyMs: execution.latencyMs,
      createdAt: this.clock.now(),
    });
    this.records.push(record);
    return frozenClone(record);
  }

  rerun(
    target: PinnedEvaluationTarget,
    execution: EvaluationExecution,
    judge?: JudgeOutcome,
  ): EvaluationRecord {
    return this.record(target, execution, judge);
  }

  list(): readonly EvaluationRecord[] {
    return this.records.map(frozenClone);
  }

  listByEvaluation(evaluationId: string): readonly EvaluationRecord[] {
    return this.records
      .filter((record) => record.evaluationId === evaluationId)
      .map(frozenClone);
  }
}

export async function evaluateOptionalJudge(
  input: {
    readonly version: string;
    readonly judge: (() => Promise<{ readonly passed: boolean; readonly detail?: string }>
      | { readonly passed: boolean; readonly detail?: string });
  },
): Promise<JudgeOutcome> {
  try {
    const result = await input.judge();
    return {
      status: result.passed ? 'passed' : 'failed',
      version: input.version,
      ...(result.detail ? { detail: result.detail } : {}),
    };
  } catch (error) {
    return {
      status: 'inconclusive',
      version: input.version,
      detail: error instanceof Error ? error.message : 'Judge invocation failed.',
    };
  }
}
