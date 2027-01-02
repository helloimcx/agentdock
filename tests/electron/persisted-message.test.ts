import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToolCallColumn, projectPersistedMessage } from '../../apps/daemon/src/thread/persisted-message.js';

test('legacy tool metadata with malformed JSON shapes cannot break history hydration', () => {
  assert.equal(parseToolCallColumn('"legacy string"'), undefined);
  assert.equal(parseToolCallColumn('[]'), undefined);
  assert.equal(parseToolCallColumn('{broken-json'), undefined);
  assert.equal(parseToolCallColumn(JSON.stringify({ name: 123, status: 'done', output: 'x' })), undefined);
  for (const invalidOutput of [null, {}, [], 42]) {
    const json = JSON.stringify({ id: 'tool-1', name: 'Terminal', status: 'completed', output: invalidOutput, input: { command: 'fixture' }, label: 'fixture label', detail: 'fixture detail' });
    const projected = projectPersistedMessage({id: 'm', role: 'assistant', content: 'event', tool_call_json: json, bridge_kind: 'tool', bridge_status: null, timestamp: '2027-01-01T00:00:00Z', kind: 'progress', seq: '2'});
    assert.deepEqual(projected.toolCall, { id: 'tool-1', name: 'Terminal', status: 'completed', output: '', input: { command: 'fixture' }, label: 'fixture label', detail: 'fixture detail' });
  }
  const valid = parseToolCallColumn(JSON.stringify({ name: 'Terminal', status: 'completed', output: 'x'.repeat(70000), id: 9, label: {}, detail: [] }));
  assert.ok(valid); assert.match(valid.output, /output truncated/);
  assert.equal(valid.output.length, 65536 + '\n... [output truncated for performance]'.length);
  assert.equal(valid.id, undefined); assert.equal(valid.label, undefined); assert.equal(valid.detail, undefined);
});
