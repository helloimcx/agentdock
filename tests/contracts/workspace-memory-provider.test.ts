import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWorkspaceMemoryProvider, memoryProviderEnvironment } from '../../apps/daemon/src/router/workspace-memory-provider.js';
import { dispatchLacCommand, listLacControlTools, invokeLacControlTool } from '../../apps/daemon/src/execution/remote-mesh/lac-control.js';
import { composeAgentMessage } from '../../apps/daemon/src/thread/agent-message-policy.js';
import { runCli } from '../../apps/daemon/src/cli/lac.js';

const server = { name: 'memory', type: 'http' as const, url: 'https://memory.invalid/mcp', enabled: true };
const external = { type: 'mcp' as const, server: 'memory' };

test('workspace memory provider is explicit, validates server name, and defaults to native', () => {
  assert.deepEqual(resolveWorkspaceMemoryProvider(undefined, []), { type: 'native' });
  assert.deepEqual(resolveWorkspaceMemoryProvider(external, [server]), external);
  assert.throws(() => resolveWorkspaceMemoryProvider(external, []), /enabled MCP/);
  assert.throws(() => resolveWorkspaceMemoryProvider(external, [{ ...server, enabled: false }]), /enabled MCP/);
  assert.throws(() => resolveWorkspaceMemoryProvider({ type: 'mcp', server: 'agentdock-lac-control' }, [{...server, name: 'agentdock-lac-control'}]), /reserved/);
  assert.throws(() => resolveWorkspaceMemoryProvider({ type: 'bad' }, []), /memory_provider/);
  for (const type of ['http', 'sse'] as const) {
    for (const url of ['not-a-url', 'ftp://host/memory', 'https://']) {
      assert.throws(() => resolveWorkspaceMemoryProvider(external, [{ ...server, type, url }]), /HTTP/);
    }
    assert.deepEqual(resolveWorkspaceMemoryProvider(external, [{ ...server, type, url: 'http://localhost:8080/mcp' }]), external);
  }
});

test('external memory policy removes old managed memory instructions but retains scheduling guidance', () => {
  const message = composeAgentMessage('Remember my preference.', [], undefined, undefined, undefined, external);
  assert.match(message, /\[Memory Provider\]/);
  assert.match(message, /memory.*search/s);
  assert.match(message, /receipt/i);
  assert.match(message, /\[Scheduler Tools\]/);
  assert.doesNotMatch(message, /lac memory write|scripts\/write-memory/);
  assert.doesNotMatch(composeAgentMessage('Hello'), /\[Memory Provider\]/);
  assert.equal(composeAgentMessage('/agent use pi', [], undefined, undefined, undefined, external), '/agent use pi');
});

test('external memory filters LAC discovery and directly rejects old tool calls and CLI dispatch', async () => {
  const env = memoryProviderEnvironment(external);
  assert.deepEqual(listLacControlTools(env).map(x => x.name), ['scheduler_list', 'monitor_list', 'automation_list']);
  assert.equal(listLacControlTools({}).length, 5);
  let called = false;
  const run = async () => { called = true; return 0; };
  assert.equal((await dispatchLacCommand(['lac', 'memory', 'list'], env, run)).exitCode, 2);
  assert.equal((await invokeLacControlTool('memory_query', {query:'x'}, env, run)).isError, true);
  assert.equal(called, false);
  assert.equal((await dispatchLacCommand(['lac', 'scheduler', 'list'], env, run)).exitCode, 0);
  assert.equal(called, true);
  const io = { stdout: { write: () => true }, stderr: { write: () => true } };
  assert.equal(await runCli(['memory', 'list'], env, io as any), 2);
});
