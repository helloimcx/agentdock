import type {
  ExternalRunOperationSummary,
  ExternalRunRecovery,
  ExternalRunSnapshot,
} from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { ExecutionLedgerMode } from '../execution/ledger-mode.js';
import {
  asRunId,
  isTerminalRunLifecycle,
  type RunSnapshot,
} from '../execution/run-contracts.js';
import type { ExternalOperationLedgerService } from './external-operation-ledger.js';

interface ExternalRunExecutionFields {
  lifecycleState?: ExternalRunSnapshot['lifecycleState'];
  attempt?: ExternalRunSnapshot['attempt'];
  lastEventSeq?: number;
  eventsStartSeq?: number;
  continuity?: ExternalRunSnapshot['continuity'];
  recovery?: ExternalRunRecovery;
  operationSummary?: ExternalRunOperationSummary;
}

/**
 * Projects canonical Run/Attempt/event facts and the Operation summary onto
 * the public external snapshot, keeping compatibility Runs explicitly
 * marked with `unavailable` continuity.
 */
export async function loadExternalRunExecutionFields(input: {
  store: LocalCoreAcpStore;
  operationLedger: ExternalOperationLedgerService;
  runId: string;
  fallbackMode: ExecutionLedgerMode;
}): Promise<ExternalRunExecutionFields> {
  const coordinator = input.store.runCoordinator;
  const snapshot = await coordinator?.getSnapshot(asRunId(input.runId));
  const operationSummary = snapshot
    ? await input.operationLedger.summarize(snapshot.run.id, snapshot.run.threadId)
    : undefined;
  return projectExternalRunExecutionFields({
    ...(snapshot ? { snapshot } : {}),
    fallbackMode: input.fallbackMode,
    ...(operationSummary ? { operationSummary } : {}),
  });
}

export function projectExternalRunExecutionFields(input: {
  snapshot?: RunSnapshot;
  fallbackMode: ExecutionLedgerMode;
  operationSummary?: ExternalRunOperationSummary;
}): ExternalRunExecutionFields {
  const snapshot = input.snapshot;
  if (!snapshot) {
    return {
      lastEventSeq: 0,
      eventsStartSeq: 1,
      continuity: 'unavailable',
      recovery: {
        mode: input.fallbackMode,
        state: 'unavailable',
        reason: 'Execution authority record is unavailable.',
      },
    };
  }
  const run = snapshot.run;
  const terminal = isTerminalRunLifecycle(run.lifecycleState);
  const reconciliation = run.lifecycleState === 'needs_reconciliation';
  const mode = run.kind === 'external' ? 'managed' : 'compatibility';
  const continuity: ExternalRunSnapshot['continuity'] = mode !== 'managed'
    ? 'unavailable'
    : snapshot.contiguous === false || snapshot.eventsStartSeq > 1 || snapshot.lastEventSeq === 0
      ? 'gap'
      : 'complete';
  return {
    lifecycleState: run.lifecycleState,
    ...(snapshot.activeAttempt ? { attempt: snapshot.activeAttempt } : {}),
    lastEventSeq: snapshot.lastEventSeq,
    eventsStartSeq: snapshot.eventsStartSeq,
    continuity,
    recovery: {
      mode,
      state: reconciliation ? 'needs_reconciliation' : terminal ? 'terminal' : 'active',
    },
    ...(input.operationSummary ? { operationSummary: input.operationSummary } : {}),
  };
}
