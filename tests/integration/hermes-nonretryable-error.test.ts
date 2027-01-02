import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalCoreAcpBackend } from '../../apps/daemon/src/acp/local-core-acp-backend.js';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { hermesAcpBehavior } from '../../apps/daemon/src/agents/hermes/behavior.js';
import { resolveAgentAcpBehavior } from '../../apps/daemon/src/agents/index.js';

const HERMES_ACP_FIXTURE = `
import { createInterface } from 'node:readline';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  if (input.method === 'initialize') send({ jsonrpc: '2.0', id: input.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (input.method === 'session/new') send({ jsonrpc: '2.0', id: input.id, result: { sessionId: 'hermes-error-session' } });
  else if (input.method === 'session/prompt') {
    if (process.env.HERMES_FIXTURE_LONG_DIAGNOSTIC === '1') {
      process.stderr.write('ERROR Non-retryable client error: Error code: 402 ' + 'x'.repeat(9000));
      setTimeout(() => {
        process.stderr.write(' api_key=sk-fixture-secret\\n');
        process.stderr.write('WARN Retryable client error: Error code: 429 provider temporarily unavailable\\n');
      }, 10);
    } else {
      // The fatal diagnostic intentionally quarantines/kills this process. Emit
      // the ordinary retryable warning first; asserting delivery of a later
      // write races the legitimate process teardown on loaded CI runners.
      process.stderr.write('WARN Retryable client error: Error code: 429 provider temporarily unavailable\\n');
      process.stderr.write('ERROR Non-retryable client error: Error code: 402 api_key=sk-fixture-secret\\n');
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: input.params.sessionId, update: {
      sessionUpdate: 'tool_call', id: 'call-1', title: 'Read', rawInput: { path: 'notes.md' }
    } } });
    send({ jsonrpc: '2.0', id: input.id, result: { stopReason: 'end_turn' } });
  }
}
`;

const HERMES_SESSION_REUSE_FIXTURE = `
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  if (input.method === 'initialize') send({ jsonrpc: '2.0', id: input.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (input.method === 'session/new') send({ jsonrpc: '2.0', id: input.id, result: { sessionId: 'hermes-session-reuse-fixture' } });
  else if (input.method === 'session/prompt') {
    const counterPath = process.env.HERMES_FIXTURE_COUNTER;
    const promptNumber = Number(readFileSync(counterPath, 'utf8')) + 1;
    writeFileSync(counterPath, String(promptNumber));
    if (promptNumber === 1) {
      process.stderr.write('ERROR Non-retryable client error: Error code: 402 api_key=sk-fixture-secret\\n');
      setTimeout(() => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: input.params.sessionId, update: {
        sessionUpdate: 'tool_call', id: 'late-old-turn', title: 'Read', rawInput: { path: 'old-run.md' }
      } } }), 250);
    } else {
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: input.params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second run answer.' }
        } } });
        send({ jsonrpc: '2.0', id: input.id, result: { stopReason: 'end_turn' } });
      }, 700);
    }
  }
}
`;

async function waitForTerminalRun(store: LocalCoreAcpStore, runId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const run = store.getRun(runId);
    if (run?.status === 'completed' || run?.status === 'failed') return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return store.getRun(runId);
}

test('Hermes non-retryable provider errors fail tool-active turns with prior history and hide raw stderr', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-hermes-nonretryable-'));
  const agentPath = join(directory, 'hermes-acp-fixture.mjs');
  writeFileSync(agentPath, HERMES_ACP_FIXTURE);
  const store = new LocalCoreAcpStore(directory);
  const thread = store.createThread('agentdock', 'Hermes provider error', 'hermes');
  store.appendMessage(thread.id, 'assistant', 'A previous answer remains in the transcript.', 'final');
  const emitted: Array<{ type: string; payload?: any }> = [];
  const bridgeReplies: string[] = [];
  const logs: string[] = [];
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap: new Map(),
    emitBridge: (event) => {
      emitted.push(event as { type: string; payload?: any });
      if (event.type === 'reply') bridgeReplies.push(String(event.content || ''));
    },
    eventBus: { emit: (event: { type: string; payload?: any }) => emitted.push(event), on: () => () => {} } as any,
    scheduler: { createJob: async () => { throw new Error('unused'); }, listJobsForThread: async () => [], deleteJob: async () => {} },
    log: (message) => logs.push(message),
  });
  const config = {
    workspaceId: 'agentdock', agentType: 'hermes', command: process.execPath, args: [agentPath], workDir: directory,
    model: 'fixture-model', env: {},
  };

  try {
    const accepted = await backend.sendThreadMessage(thread.id, 'Continue from the previous work.', config, {
      requestId: 'request:hermes-nonretryable:402',
    });
    const run = await waitForTerminalRun(store, accepted.runId);
    const submission = store.submissions.get(accepted.submissionId!);
    const failureReply = store.getThread(thread.id, []).messages
      .find((message) => message.kind === 'final' && message.role === 'assistant' && /HTTP 402/i.test(message.content))?.content;

    assert.equal(run?.status, 'failed');
    assert.equal(submission?.status, 'failed');
    const runFailedEvent = emitted.find((event) => event.type === 'run.failed');
    assert.ok(runFailedEvent);
    assert.equal(runFailedEvent.payload.errorInfo.retryable, false);
    assert.equal(runFailedEvent.payload.errorInfo.details.httpStatus, 402);
    assert.doesNotMatch(JSON.stringify(runFailedEvent), /sk-fixture-secret|Non-retryable client error/);
    assert.match(String(failureReply), /HTTP 402/i);
    assert.match(bridgeReplies.join('\n'), /HTTP 402/i);
    assert.doesNotMatch(JSON.stringify({ failureReply, bridgeReplies, logs }), /sk-fixture-secret/);
    assert.doesNotMatch(JSON.stringify({ failureReply, bridgeReplies }), /Non-retryable client error/);
    assert.ok(logs.some((line) => line.includes('Retryable client error: Error code: 429')));
    assert.ok(logs.every((line) => !line.includes('Non-retryable client error: Error code: 402')));
  } finally {
    await backend.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Hermes classifies only non-retryable HTTP 400 and 402 diagnostics without copying provider output', () => {
  const badRequest = hermesAcpBehavior.classifyDiagnosticOutput?.('Non-retryable client error: Error code: 400 MissingSessionID');
  const paymentRequired = hermesAcpBehavior.classifyDiagnosticOutput?.('Non-retryable client error: Error code: 402 Insufficient balance');

  assert.equal(badRequest?.details?.httpStatus, 400);
  assert.equal(paymentRequired?.details?.httpStatus, 402);
  assert.equal(badRequest?.retryable, false);
  assert.equal(paymentRequired?.retryable, false);
  assert.equal(hermesAcpBehavior.classifyDiagnosticOutput?.('Retryable client error: Error code: 429'), undefined);
  assert.equal(hermesAcpBehavior.classifyDiagnosticOutput?.('Non-retryable client error: Error code: 403 token=secret'), undefined);
  assert.equal(resolveAgentAcpBehavior('codex').classifyDiagnosticOutput, undefined);
  assert.doesNotMatch(JSON.stringify([badRequest, paymentRequired]), /MissingSessionID|Insufficient balance|secret/);
});

test('Hermes suppresses oversized non-retryable diagnostics without logging their retained suffix', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-hermes-oversized-diagnostic-'));
  const agentPath = join(directory, 'hermes-acp-fixture.mjs');
  writeFileSync(agentPath, HERMES_ACP_FIXTURE);
  const store = new LocalCoreAcpStore(directory);
  const thread = store.createThread('agentdock', 'Hermes oversized diagnostic', 'hermes');
  const logs: string[] = [];
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap: new Map(),
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} } as any,
    scheduler: { createJob: async () => { throw new Error('unused'); }, listJobsForThread: async () => [], deleteJob: async () => {} },
    log: (message) => logs.push(message),
  });
  const config = {
    workspaceId: 'agentdock', agentType: 'hermes', command: process.execPath, args: [agentPath], workDir: directory,
    model: 'fixture-model', env: { HERMES_FIXTURE_LONG_DIAGNOSTIC: '1' },
  };

  try {
    const accepted = await backend.sendThreadMessage(thread.id, 'Continue with a long provider error.', config, {
      requestId: 'request:hermes-oversized-diagnostic:402',
    });
    const run = await waitForTerminalRun(store, accepted.runId);

    assert.equal(run?.status, 'failed');
    assert.ok(logs.every((line) => !line.includes('sk-fixture-secret')));
    assert.ok(logs.every((line) => !line.includes('x'.repeat(100))));
  } finally {
    await backend.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Hermes terminal diagnostics quarantine the session before the next queued prompt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agentdock-hermes-session-quarantine-'));
  const agentPath = join(directory, 'hermes-acp-fixture.mjs');
  const counterPath = join(directory, 'prompt-count.txt');
  writeFileSync(agentPath, HERMES_SESSION_REUSE_FIXTURE);
  writeFileSync(counterPath, '0');
  const store = new LocalCoreAcpStore(directory);
  const thread = store.createThread('agentdock', 'Hermes session quarantine', 'hermes');
  const backend = new LocalCoreAcpBackend({
    store,
    runThreadMap: new Map(),
    emitBridge: () => {},
    eventBus: { emit: () => {}, on: () => () => {} } as any,
    scheduler: { createJob: async () => { throw new Error('unused'); }, listJobsForThread: async () => [], deleteJob: async () => {} },
  });
  const config = {
    workspaceId: 'agentdock', agentType: 'hermes', command: process.execPath, args: [agentPath], workDir: directory,
    model: 'fixture-model', env: { HERMES_FIXTURE_COUNTER: counterPath },
  };

  try {
    const first = await backend.sendThreadMessage(thread.id, 'First prompt fails.', config, {
      requestId: 'request:hermes-session-quarantine:first',
    });
    const second = await backend.sendThreadMessage(thread.id, 'Second prompt succeeds.', config, {
      requestId: 'request:hermes-session-quarantine:second',
    });
    const [firstRun, secondRun] = await Promise.all([
      waitForTerminalRun(store, first.runId),
      waitForTerminalRun(store, second.runId),
    ]);

    assert.equal(firstRun?.status, 'failed');
    assert.equal(secondRun?.status, 'completed');
    assert.ok(store.trace.listRunSpans(second.runId).every((span) => span.kind !== 'tool_call' || span.name !== 'Read'));
  } finally {
    await backend.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
