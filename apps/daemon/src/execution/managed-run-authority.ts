import { createHash, randomUUID } from 'node:crypto';
import type { CanonicalRun, CanonicalRunLifecycle, RunId, RunKind } from '@cc/superai-contracts';
import {
  asPrincipalId,
  asRunId,
  LeaseLostError,
  RunConflictError,
  type AdmitRunInput,
  type RunAdmissionResult,
  type RunCoordinator,
  type RunFence,
} from './run-contracts.js';
import type { OpenRunReconciliationCaseInput } from './operation-contracts.js';

export type ManagedRunBeginInput = {
  readonly runtimeType: string;
  readonly configDigest: string;
  readonly boundaryDigest: string;
  readonly leaseTtlMs?: number;
  readonly expectedState?: CanonicalRunLifecycle;
};

export type ManagedRunAuthorityOptions = {
  readonly defaultLeaseTtlMs?: number;
  readonly leaseRenewalIntervalMs?: number;
  readonly openRunReconciliationCase?: (
    input: OpenRunReconciliationCaseInput,
  ) => Promise<unknown>;
};

type LeaseHeartbeat = {
  readonly fence: RunFence;
  readonly leaseTtlMs: number;
  timer: NodeJS.Timeout;
  renewing: boolean;
  stopped: boolean;
};

const MANAGEMENT_KINDS: readonly RunKind[] = [
  'interactive',
  'external',
  'automation',
  'scheduler',
  'butler',
  'mesh',
  'child',
];

const DEFAULT_LEASE_TTL_MS = 60_000;
const NON_DISPATCHABLE_LIFECYCLES = new Set<CanonicalRunLifecycle>([
  'cancel_requested',
  'needs_reconciliation',
  'completed',
  'failed',
  'canceled',
  'interrupted',
]);

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function bootId(): string {
  return `boot:${process.pid}:${randomUUID()}`;
}

function isManagedRunKind(kind: RunKind): boolean {
  return MANAGEMENT_KINDS.includes(kind);
}

function principalForKind(kind: RunKind): string {
  return kind === 'external' ? 'principal:external' : 'principal:local';
}

/**
 * Translates the managed external execution bridge onto the fenced Run
 * authority. Compatibility Runs use kind "legacy" and are never managed here;
 * every canonical route kind persists its ownership even after rollout flags
 * change, so an in-flight Run is always settled by its original authority.
 */
export class ManagedRunAuthority {
  private readonly fences = new Map<string, RunFence>();
  private readonly managedRunIds = new Set<string>();
  private readonly heartbeats = new Map<string, LeaseHeartbeat>();
  private readonly boot = bootId();
  private readonly worker = 'worker:local-acp';
  private readonly defaultLeaseTtlMs: number;
  private readonly leaseRenewalIntervalMs?: number;
  private readonly openRunCase?: ManagedRunAuthorityOptions['openRunReconciliationCase'];

  constructor(private readonly coordinator: RunCoordinator, options: ManagedRunAuthorityOptions = {}) {
    const defaultLeaseTtlMs = options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isSafeInteger(defaultLeaseTtlMs) || defaultLeaseTtlMs <= 0) {
      throw new RangeError('defaultLeaseTtlMs must be a positive integer.');
    }
    if (
      options.leaseRenewalIntervalMs !== undefined
      && (!Number.isSafeInteger(options.leaseRenewalIntervalMs) || options.leaseRenewalIntervalMs <= 0)
    ) {
      throw new RangeError('leaseRenewalIntervalMs must be a positive integer.');
    }
    this.defaultLeaseTtlMs = defaultLeaseTtlMs;
    this.leaseRenewalIntervalMs = options.leaseRenewalIntervalMs;
    this.openRunCase = options.openRunReconciliationCase;
  }

  async admit(input: Omit<AdmitRunInput, 'kind'> & { readonly kind?: RunKind }): Promise<RunAdmissionResult> {
    const admitted = await this.coordinator.admitRun({
      ...input,
      kind: input.kind ?? 'external',
      runtimeType: input.runtimeType ?? 'localcore-acp',
      principalId: input.principalId ?? asPrincipalId(principalForKind(input.kind ?? 'external')),
    });
    if (isManagedRunKind(admitted.run.kind)) this.managedRunIds.add(String(admitted.run.id));
    return admitted;
  }

  async isManagedRun(runId: string): Promise<boolean> {
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run) return false;
    if (isManagedRunKind(run.kind)) {
      this.managedRunIds.add(runId);
      return true;
    }
    this.managedRunIds.delete(runId);
    return false;
  }

  /**
   * Synchronous routing guard for hot paths that must not fall back to legacy
   * writes when a previously managed Run has lost its active fence.
   */
  isKnownManagedRun(runId: string): boolean {
    return this.managedRunIds.has(runId);
  }

  /**
   * Read-only view of the in-process fence for a Run currently owned by this
   * worker. Callers must still let the Operation/Run stores validate the fence
   * (owner, attempt, epoch, lease and lifecycle) on every authoritative write.
   */
  getFence(runId: string): RunFence | undefined {
    return this.fences.get(runId);
  }

  async begin(runId: string, input: ManagedRunBeginInput): Promise<RunFence | undefined> {
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || !isManagedRunKind(run.kind)) {
      this.managedRunIds.delete(runId);
      return undefined;
    }
    this.managedRunIds.add(runId);
    if (NON_DISPATCHABLE_LIFECYCLES.has(run.lifecycleState)) {
      throw new LeaseLostError(
        'run_state_not_claimable',
        `Managed Run ${runId} cannot begin in state ${run.lifecycleState}.`,
      );
    }
    const leaseTtlMs = input.leaseTtlMs ?? this.defaultLeaseTtlMs;
    const snapshot = await this.coordinator.getSnapshot(run.id);
    if (snapshot?.activeAttempt) {
      if (
        snapshot.activeAttempt.workerId !== this.worker
        || snapshot.activeAttempt.bootId !== this.boot
      ) {
        throw new LeaseLostError(
          'active_attempt_owned_by_another_worker',
          `Managed Run ${runId} already has an active Attempt owned by another worker.`,
        );
      }
      const fence: RunFence = {
        runId: run.id,
        attemptId: snapshot.activeAttempt.id,
        epoch: snapshot.activeAttempt.epoch,
        owner: snapshot.activeAttempt.workerId,
        bootId: this.boot,
      };
      return this.resumeActiveAttempt(run, fence, input, leaseTtlMs);
    }
    const claimed = await this.claimFence(
      run.id,
      input,
      leaseTtlMs,
      input.expectedState ?? run.lifecycleState,
    );
    return this.adoptLease(claimed.fence, claimed.lifecycle, leaseTtlMs);
  }

  async waitForApproval(runId: string, approvalId?: string): Promise<void> {
    const fence = await this.ensureFence(runId);
    if (!fence) {
      throw new LeaseLostError(
        'managed_fence_unavailable',
        `Managed Run ${runId} has no active fence for approval.`,
      );
    }
    const run = await this.coordinator.getRun(asRunId(runId));
    if (run?.lifecycleState !== 'running') {
      throw new LeaseLostError(
        'run_state_invalid',
        `Managed Run ${runId} cannot wait for approval in state ${run?.lifecycleState ?? 'missing'}.`,
      );
    }
    await this.coordinator.transitionRun({
      fence,
      expectedState: 'running',
      nextState: 'waiting_approval',
      approvalId,
      payload: { reason: 'approval_required' },
    });
  }

  async resumeFromApproval(runId: string): Promise<void> {
    const fence = this.fences.get(runId);
    if (!fence) {
      throw new LeaseLostError(
        'managed_fence_unavailable',
        `Managed Run ${runId} has no active fence to resume from approval.`,
      );
    }
    await this.validateAdoptedFence(fence, this.defaultLeaseTtlMs);
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || run.lifecycleState !== 'waiting_approval') {
      throw new LeaseLostError(
        'run_state_invalid',
        `Managed Run ${runId} cannot resume from approval in state ${run?.lifecycleState ?? 'missing'}.`,
      );
    }
    try {
      await this.coordinator.transitionRun({
        fence,
        expectedState: 'waiting_approval',
        nextState: 'running',
        payload: { reason: 'approval_resolved' },
      });
    } catch (error) {
      if (error instanceof LeaseLostError) this.forgetLease(runId);
      throw error;
    }
  }

  async complete(runId: string, payload?: Record<string, unknown>): Promise<void> {
    const fence = await this.ensureFence(runId);
    if (!fence) return;
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || ['completed', 'failed', 'canceled', 'interrupted'].includes(run.lifecycleState)) {
      this.forgetLease(runId);
      return;
    }
    await this.runTerminalTransition(runId, () =>
      this.coordinator.completeRun({
        fence,
        payload,
      }));
  }

  async fail(runId: string, error: unknown): Promise<void> {
    const fence = await this.ensureFence(runId);
    if (!fence) return;
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || ['completed', 'failed', 'canceled', 'interrupted'].includes(run.lifecycleState)) {
      this.forgetLease(runId);
      return;
    }
    const nextState = run.lifecycleState === 'cancel_requested' ? 'canceled' : 'failed';
    const message = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
    await this.runTerminalTransition(runId, () =>
      this.coordinator.transitionRun({
        fence,
        expectedState: run.lifecycleState,
        nextState,
        terminalReason: message,
        payload: { error: message },
      }));
  }

  async cancel(runId: string, reason = 'cancelled_by_user'): Promise<void> {
    await this.requestCancellation(runId, reason);
    await this.finalizeCancellation(runId, reason);
  }

  async requestCancellation(runId: string, reason = 'cancelled_by_user'): Promise<void> {
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || !isManagedRunKind(run.kind)) return;
    if (NON_DISPATCHABLE_LIFECYCLES.has(run.lifecycleState) && run.lifecycleState !== 'cancel_requested') {
      return;
    }
    if (run.lifecycleState === 'cancel_requested') return;
    await this.coordinator.requestCancellation({
      runId: run.id,
      reason,
      requestedBy: asPrincipalId(principalForKind(run.kind)),
    });
  }

  async finalizeCancellation(runId: string, reason = 'cancelled_by_user'): Promise<void> {
    const run = await this.resolveCancellationTarget(runId, reason);
    if (!run) return;
    const { fence, cleanupClaim } = await this.ensureCancellationFence(runId, run);
    try {
      await this.coordinator.transitionRun({
        fence,
        expectedState: 'cancel_requested',
        nextState: 'canceled',
        terminalReason: reason,
        payload: { reason },
      });
      this.forgetLease(runId);
    } catch (error) {
      await this.cleanupFailedCancellation(runId, fence, cleanupClaim, error);
      throw error;
    }
  }

  /**
   * Stops lease renewal and parks locally owned active Runs before the Core
   * process exits. Runs already waiting on durable dependencies keep their
   * waiting state because no worker ownership is held for them.
   */
  async shutdown(reason = 'core_shutdown'): Promise<number> {
    const activeFences = [...this.fences.values()];
    let parked = 0;
    let failure: unknown;
    for (const fence of activeFences) {
      try {
        const run = await this.coordinator.getRun(fence.runId);
        if (
          run
          && !['waiting_dependency', 'queued', 'needs_reconciliation'].includes(run.lifecycleState)
          && !['completed', 'failed', 'canceled', 'interrupted'].includes(run.lifecycleState)
        ) {
          await this.coordinator.transitionRun({
            fence,
            expectedState: run.lifecycleState,
            nextState: 'needs_reconciliation',
            eventType: 'reconciliation.opened',
            terminalReason: reason,
            payload: {
              reason,
              previousLifecycle: run.lifecycleState,
            },
          });
          await this.openRunCase?.({
            runId: fence.runId,
            reason,
            evidence: { previousLifecycle: run.lifecycleState },
          });
          parked += 1;
        }
      } catch (error) {
        if (!(error instanceof LeaseLostError) && !(error instanceof RunConflictError)) {
          failure ??= error;
        }
      } finally {
        this.forgetLease(fence.runId);
      }
    }
    for (const runId of [...this.heartbeats.keys()]) {
      this.stopLeaseHeartbeat(runId);
    }
    this.fences.clear();
    if (failure) throw failure;
    return parked;
  }

  private isCancellationCandidate(run: CanonicalRun | undefined): run is CanonicalRun {
    if (!run || !isManagedRunKind(run.kind)) return false;
    return run.lifecycleState === 'cancel_requested'
      || !NON_DISPATCHABLE_LIFECYCLES.has(run.lifecycleState);
  }

  private async resolveCancellationTarget(runId: string, reason: string): Promise<CanonicalRun | undefined> {
    let run = await this.coordinator.getRun(asRunId(runId));
    if (!this.isCancellationCandidate(run)) return undefined;
    if (run.lifecycleState === 'cancel_requested') return run;
    await this.requestCancellation(runId, reason);
    run = await this.coordinator.getRun(asRunId(runId));
    return run?.lifecycleState === 'cancel_requested' ? run : undefined;
  }

  private async ensureCancellationFence(
    runId: string,
    run: CanonicalRun,
  ): Promise<{ fence: RunFence; cleanupClaim: boolean }> {
    const existing = await this.ensureFence(runId);
    if (existing) return { fence: existing, cleanupClaim: false };
    const claim = await this.coordinator.claimRun({
      runId: run.id,
      owner: this.worker,
      bootId: this.boot,
      runtimeType: (await this.coordinator.getSnapshot(run.id))?.activeAttempt?.runtimeType ?? 'localcore-acp',
      configDigest: sha256('cancel'),
      boundaryDigest: sha256('cancel'),
      leaseTtlMs: this.defaultLeaseTtlMs,
      expectedState: 'cancel_requested',
    });
    const fence: RunFence = {
      runId: claim.run.id,
      attemptId: claim.attempt.id,
      epoch: claim.attempt.epoch,
      owner: claim.attempt.workerId,
      bootId: this.boot,
    };
    this.fences.set(runId, fence);
    this.ensureLeaseHeartbeat(fence, this.defaultLeaseTtlMs);
    return { fence, cleanupClaim: true };
  }

  private async cleanupFailedCancellation(
    runId: string,
    fence: RunFence,
    cleanupClaim: boolean,
    error: unknown,
  ): Promise<void> {
    if (!cleanupClaim) {
      if (error instanceof LeaseLostError) this.forgetLease(runId);
      return;
    }
    try {
      await this.coordinator.releaseAttempt({
        fence,
        expectedState: 'cancel_requested',
        reason: 'cancel blocked',
      });
    } catch {
      // The barrier failure remains the authoritative outcome.
    }
    this.forgetLease(runId);
  }

  /**
   * Startup reconciliation: active managed Runs from a previous Core process
   * are parked in needs_reconciliation instead of being replayed blindly.
   */
  async reconcileInterruptedRuns(): Promise<number> {
    const candidates = await this.coordinator.listRuns({
      lifecycleStates: ['running', 'waiting_approval', 'cancel_requested'],
    });
    const managedCandidates = candidates.filter((run) => isManagedRunKind(run.kind));
    let reconciled = 0;
    for (const run of managedCandidates) {
      const snapshot = await this.coordinator.getSnapshot(run.id);
      const attempt = snapshot?.activeAttempt;
      if (!attempt) continue;
      const fence: RunFence = {
        runId: run.id,
        attemptId: attempt.id,
        epoch: attempt.epoch,
        owner: attempt.workerId,
        bootId: attempt.bootId,
      };
      try {
        await this.coordinator.transitionRun({
          fence,
          expectedState: run.lifecycleState,
          nextState: 'needs_reconciliation',
          eventType: 'reconciliation.opened',
          terminalReason: 'process_restart_uncertain',
          payload: {
            reason: 'process_restart_uncertain',
            previousLifecycle: run.lifecycleState,
          },
        });
        await this.openRunCase?.({
          runId: run.id,
          reason: 'process_restart_uncertain',
          evidence: { previousLifecycle: run.lifecycleState },
        });
        reconciled += 1;
        continue;
      } catch (error) {
        if (!(error instanceof LeaseLostError)) throw error;
      }
      try {
        const claim = await this.coordinator.claimRun({
          runId: run.id,
          owner: this.worker,
          bootId: this.boot,
          runtimeType: attempt.runtimeType,
          configDigest: attempt.configDigest,
          boundaryDigest: attempt.boundaryDigest,
          leaseTtlMs: DEFAULT_LEASE_TTL_MS,
          expectedState: run.lifecycleState,
        });
        await this.coordinator.transitionRun({
          fence: {
            runId: claim.run.id,
            attemptId: claim.attempt.id,
            epoch: claim.attempt.epoch,
            owner: claim.attempt.workerId,
            bootId: claim.attempt.bootId,
          },
          expectedState: claim.run.lifecycleState,
          nextState: 'needs_reconciliation',
          eventType: 'reconciliation.opened',
          terminalReason: 'process_restart_uncertain',
          payload: {
            reason: 'process_restart_uncertain',
            previousAttemptId: attempt.id,
            previousEpoch: attempt.epoch,
            previousLifecycle: run.lifecycleState,
          },
        });
        await this.openRunCase?.({
          runId: run.id,
          reason: 'process_restart_uncertain',
          evidence: { previousLifecycle: run.lifecycleState },
        });
        reconciled += 1;
      } catch (error) {
        if (!(error instanceof LeaseLostError || error instanceof RunConflictError)) {
          throw error;
        }
      }
    }
    const parkedRuns = await this.coordinator.listRuns({
      lifecycleStates: ['needs_reconciliation'],
    });
    for (const run of parkedRuns) {
      if (!isManagedRunKind(run.kind)) continue;
      await this.openRunCase?.({
        runId: run.id,
        reason: 'process_restart_uncertain',
        evidence: { previousLifecycle: 'needs_reconciliation' },
      });
    }
    return reconciled;
  }

  private async ensureFence(runId: string): Promise<RunFence | undefined> {
    const existing = this.fences.get(runId);
    if (existing) {
      await this.validateAdoptedFence(existing, this.defaultLeaseTtlMs);
      this.ensureLeaseHeartbeat(existing, this.defaultLeaseTtlMs);
      return existing;
    }
    const run = await this.coordinator.getRun(asRunId(runId));
    if (!run || !isManagedRunKind(run.kind)) return undefined;
    const snapshot = await this.coordinator.getSnapshot(run.id);
    if (!snapshot?.activeAttempt) return undefined;
    if (
      snapshot.activeAttempt.workerId !== this.worker
      || snapshot.activeAttempt.bootId !== this.boot
    ) {
      throw new LeaseLostError(
        'active_attempt_owned_by_another_worker',
        `Managed Run ${runId} already has an active Attempt owned by another worker or Core boot.`,
      );
    }
    const fence: RunFence = {
      runId: run.id,
      attemptId: snapshot.activeAttempt.id,
      epoch: snapshot.activeAttempt.epoch,
      owner: snapshot.activeAttempt.workerId,
      bootId: this.boot,
    };
    await this.validateAdoptedFence(fence, this.defaultLeaseTtlMs);
    this.fences.set(runId, fence);
    this.ensureLeaseHeartbeat(fence, this.defaultLeaseTtlMs);
    return fence;
  }

  private async validateAdoptedFence(fence: RunFence, leaseTtlMs: number): Promise<void> {
    if (await this.tryRenewFence(fence, leaseTtlMs)) return;
    throw new LeaseLostError(
      'lease_expired',
      `Managed Run ${fence.runId} lost its lease before the operation could proceed.`,
    );
  }

  private async resumeActiveAttempt(
    run: { readonly id: RunId; readonly lifecycleState: CanonicalRunLifecycle },
    fence: RunFence,
    input: ManagedRunBeginInput,
    leaseTtlMs: number,
  ): Promise<RunFence> {
    if (await this.tryRenewFence(fence, leaseTtlMs)) {
      return this.adoptLease(fence, run.lifecycleState, leaseTtlMs);
    }
    const claimed = await this.claimFence(run.id, input, leaseTtlMs, run.lifecycleState);
    return this.adoptLease(claimed.fence, claimed.lifecycle, leaseTtlMs);
  }

  private async tryRenewFence(fence: RunFence, leaseTtlMs: number): Promise<boolean> {
    try {
      await this.coordinator.renewLease({ fence, leaseTtlMs });
      return true;
    } catch (error) {
      if (!(error instanceof LeaseLostError)) throw error;
      this.forgetLease(fence.runId);
      if (error.reason !== 'lease_expired') throw error;
      return false;
    }
  }

  private async claimFence(
    runId: RunId,
    input: ManagedRunBeginInput,
    leaseTtlMs: number,
    expectedState: CanonicalRunLifecycle,
  ): Promise<{ readonly fence: RunFence; readonly lifecycle: CanonicalRunLifecycle }> {
    const claim = await this.coordinator.claimRun({
      runId,
      owner: this.worker,
      bootId: this.boot,
      runtimeType: input.runtimeType,
      configDigest: input.configDigest || sha256(input.runtimeType),
      boundaryDigest: input.boundaryDigest || sha256(input.runtimeType),
      leaseTtlMs,
      expectedState,
    });
    return {
      fence: {
        runId: claim.run.id,
        attemptId: claim.attempt.id,
        epoch: claim.attempt.epoch,
        owner: claim.attempt.workerId,
        bootId: this.boot,
      },
      lifecycle: claim.run.lifecycleState,
    };
  }

  private async adoptLease(
    fence: RunFence,
    lifecycle: CanonicalRunLifecycle,
    leaseTtlMs: number,
  ): Promise<RunFence> {
    this.fences.set(fence.runId, fence);
    this.ensureLeaseHeartbeat(fence, leaseTtlMs);
    if (lifecycle !== 'waiting_approval') return fence;
    try {
      await this.coordinator.transitionRun({
        fence,
        expectedState: 'waiting_approval',
        nextState: 'running',
        payload: { reason: 'execution_resumed' },
      });
    } catch (error) {
      if (error instanceof LeaseLostError) this.forgetLease(fence.runId);
      throw error;
    }
    return fence;
  }

  private async runTerminalTransition(
    runId: string,
    transition: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await transition();
      this.forgetLease(runId);
    } catch (error) {
      if (error instanceof LeaseLostError) this.forgetLease(runId);
      throw error;
    }
  }

  private ensureLeaseHeartbeat(fence: RunFence, leaseTtlMs: number): void {
    const existing = this.heartbeats.get(fence.runId);
    if (existing && !existing.stopped && sameFence(existing.fence, fence)) {
      return;
    }
    this.stopLeaseHeartbeat(fence.runId);
    const intervalMs = this.resolveRenewalIntervalMs(leaseTtlMs);
    const heartbeat: LeaseHeartbeat = {
      fence,
      leaseTtlMs,
      timer: setInterval(() => {
        void this.renewLeaseHeartbeat(heartbeat);
      }, intervalMs),
      renewing: false,
      stopped: false,
    };
    heartbeat.timer.unref?.();
    this.heartbeats.set(fence.runId, heartbeat);
  }

  private resolveRenewalIntervalMs(leaseTtlMs: number): number {
    const target = this.leaseRenewalIntervalMs ?? Math.max(50, Math.floor(leaseTtlMs / 3));
    return Math.max(1, Math.min(target, Math.max(1, Math.floor(leaseTtlMs / 2))));
  }

  private async renewLeaseHeartbeat(heartbeat: LeaseHeartbeat): Promise<void> {
    if (
      heartbeat.stopped
      || heartbeat.renewing
      || this.heartbeats.get(heartbeat.fence.runId) !== heartbeat
    ) {
      return;
    }
    heartbeat.renewing = true;
    try {
      await this.coordinator.renewLease({
        fence: heartbeat.fence,
        leaseTtlMs: heartbeat.leaseTtlMs,
      });
    } catch (error) {
      if (
        error instanceof LeaseLostError
        && this.heartbeats.get(heartbeat.fence.runId) === heartbeat
      ) {
        this.stopLeaseHeartbeat(heartbeat.fence.runId);
        this.fences.delete(heartbeat.fence.runId);
      }
    } finally {
      heartbeat.renewing = false;
    }
  }

  private stopLeaseHeartbeat(runId: string): void {
    const heartbeat = this.heartbeats.get(runId);
    if (!heartbeat) return;
    heartbeat.stopped = true;
    clearInterval(heartbeat.timer);
    this.heartbeats.delete(runId);
  }

  private forgetLease(runId: string): void {
    this.stopLeaseHeartbeat(runId);
    this.fences.delete(runId);
  }
}

function sameFence(left: RunFence, right: RunFence): boolean {
  return left.runId === right.runId
    && left.attemptId === right.attemptId
    && left.epoch === right.epoch
    && left.owner === right.owner
    && left.bootId === right.bootId;
}

