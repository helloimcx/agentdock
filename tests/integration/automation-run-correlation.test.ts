import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { AutomationActionExecutor } from '../../apps/daemon/src/automation/automation-action-executor.js';

const workspaceId = 'agentdock';
const platform = 'local';
const route = { type: 'local.thread' as const, channelId: workspaceId };
const runAt = '2026-11-08T06:00:00.000Z';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'automation-correlation-'));
  let store = new LocalCoreAcpStore(directory);
  const thread = store.createThread(workspaceId, 'Scheduled report');
  const automation = store.createAutomation({
    workspaceId, title: 'Report', enabled: false,
    activation: { kind: 'once', runAt }, condition: { kind: 'always' },
    action: { kind: 'agent-prompt', promptTemplate: 'report', executionMode: 'same-thread' },
    delivery: { platform, route }, policies: { concurrency: 'skip-if-running', cooldownMs: 0 },
  });
  const evaluation = store.createAutomationEvaluation(automation.id, { activationKind: 'once', startedAt: runAt });
  store.finishAutomationEvaluation(evaluation.id, { finishedAt: runAt, conditionOutcome: 'matched', triggerDecision: 'triggered' });
  const run = store.createAutomationRun(automation.id, evaluation.id, { status: 'running' });
  const owner = { kind: 'automation' as const, id: run.id };
  const requestId = `automation:${run.id}`;
  store.deliveries.rememberDestination(run.id, { workspaceId, platform, route, threadId: thread.id });
  function admit(threadId = thread.id, id = requestId) {
    return store.submissions.admit({ threadId, requestId: id, owner, payload: { prompt: 'report' } }, () => ({}));
  }
  function recover() {
    new AutomationActionExecutor({
      store, getWorkspaceRouter: () => assert.fail('Recovery must not redispatch an agent'),
      getChannelRuntime: () => undefined,
    }).recoverCompletedExecutions();
  }
  return {
    get store() { return store; },
    thread, run, owner, requestId, admit, recover,
    restart() { store.close(); store = new LocalCoreAcpStore(directory); },
    close() { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

function assertUnlinked(f: ReturnType<typeof fixture>) {
  assert.equal(f.store.getAutomationRun(f.run.id)?.acpRunId, undefined);
  assert.equal(f.store.deliveries.forRun(f.run.id, 'automation'), undefined);
}

test('admission persists the exact owner across restart and rejects a second claim on the same owner', (context) => {
  const f = fixture();
  context.after(() => f.close());
  const original = f.admit();
  assert.deepEqual(original.submission.owner, f.owner);
  f.restart();
  assert.equal(f.store.submissions.byOwner(f.owner)[0]?.runId, original.submission.runId);
  const repeat = f.admit();
  assert.equal(repeat.deduplicated, true);
  assert.equal(repeat.submission.runId, original.submission.runId);
  const newThread = f.store.createThread(workspaceId, 'Different report thread');
  assert.throws(() => f.admit(newThread.id), /already owns a different thread submission/);
  assert.equal(f.store.submissions.byOwner(f.owner).length, 1);
});

test('restart links the durable owner across the pre-correlation crash window without dispatching or duplicating delivery', (context) => {
  const f = fixture();
  context.after(() => f.close());
  const admitted = f.admit().submission;
  f.store.submissions.saveFinal(admitted.runId, f.thread.id, 'Saved response');
  assertUnlinked(f);
  f.restart();
  f.recover();
  f.recover();
  assert.equal(f.store.getAutomationRun(f.run.id)?.acpRunId, admitted.runId);
  assert.equal(f.store.getAutomationRun(f.run.id)?.status, 'succeeded');
  assert.equal(f.store.deliveries.forRun(f.run.id, 'automation')?.acpRunId, admitted.runId);
  assert.equal(f.store.deliveries.list().length, 1);
});

test('recovery declines an ambiguous provenance result rather than choosing one candidate', (context) => {
  const f = fixture();
  context.after(() => f.close());
  const admitted = f.admit().submission;
  f.store.submissions.saveFinal(admitted.runId, f.thread.id, 'Saved response');
  context.mock.method(f.store.submissions, 'byOwner', () => [
    admitted,
    { ...admitted, runId: 'run:agentdock::22222222-2222-4222-8222-222222222222:1794117600000' },
  ]);
  f.recover();
  assertUnlinked(f);
});

test('recovery rejects inconsistent request identity even if the owner and thread match', (context) => {
  const f = fixture();
  context.after(() => f.close());
  const admitted = f.admit(f.thread.id, 'request:another-scheduled-run').submission;
  f.store.submissions.saveFinal(admitted.runId, f.thread.id, 'Saved response');
  f.recover();
  assertUnlinked(f);
});

test('recovery never links an admission from another workspace', (context) => {
  const f = fixture();
  context.after(() => f.close());
  const foreignThread = f.store.createThread('other-workspace', 'Another workspace report');
  const admitted = f.admit(foreignThread.id).submission;
  f.store.submissions.saveFinal(admitted.runId, foreignThread.id, 'Other workspace response');
  f.recover();
  assertUnlinked(f);
});
