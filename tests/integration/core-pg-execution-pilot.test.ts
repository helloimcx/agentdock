import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
const file = process.env.AGENTDOCK_TEST_BUSINESS_PG_CONFIG_FILE;
const boundary = 'a'.repeat(64);
test(
  'PG execution admission is atomic and idempotent across two independent clients; FIFO, terminal fence and snapshot',
  { skip: !file },
  async () => {
    const a = await PgExecutionStore.open(file!),
      b = await PgExecutionStore.open(file!);
    try {
      const th = await a.createThread('synthetic-' + randomUUID(), 'pilot');
      const input = {
        threadId: th.id,
        requestId: randomUUID(),
        prompt: 'one',
        boundaryFingerprint: boundary,
      };
      const [first, duplicate] = await Promise.all([a.admit(input), b.admit(input)]);
      assert.equal(first.submission.id, duplicate.submission.id);
      assert.equal(Number(first.deduplicated) + Number(duplicate.deduplicated), 1);
      await assert.rejects(a.admit({ ...input, prompt: 'different' }), /different.*submission|conflict/i);
      const second = await a.admit({ ...input, requestId: randomUUID(), prompt: 'two' });
      assert.equal(await b.claim(second.submission.id), undefined);
      const [c1, c2] = await Promise.all([a.claim(first.submission.id), b.claim(first.submission.id)]);
      const lease = c1 ?? c2;
      assert.ok(lease);
      assert.equal(Number(!!c1) + Number(!!c2), 1);
      assert.equal(await b.claim(second.submission.id), undefined);
      await assert.rejects(b.complete({ ...lease, token: 'stale' }, 'bad'), /lease|fence/i);
      const result = await a.complete(lease, 'answer');
      const again = await b.complete(lease, 'answer');
      assert.equal(result.id, again.id);
      await assert.rejects(b.complete(lease, 'conflicting answer'), /different.*final|conflict/i);
      const snapshot = await a.snapshot(th.id);
      assert.equal(snapshot.messages.length, 3);
      assert.deepEqual(
        snapshot.messages.map((x) => x.content),
        ['one', 'two', 'answer'],
      );
      assert.equal(snapshot.finals.length, 1);
      assert.equal(snapshot.tasks.length, 2);
      assert.equal(snapshot.submissions.filter((x) => x.status === 'completed').length, 1);
      assert.ok(await b.claim(second.submission.id));
    } finally {
      await a.close();
      await b.close();
    }
  },
);
test(
  'Expired leases reject stale final writes and require explicit durable requeue',
  { skip: !file },
  async () => {
    const a = await PgExecutionStore.open(file!),
      b = await PgExecutionStore.open(file!);
    try {
      const th = await a.createThread('synthetic-' + randomUUID(), 'expiry');
      const first = await a.admit({
        threadId: th.id,
        requestId: randomUUID(),
        prompt: 'lease',
        boundaryFingerprint: boundary,
      });
      const old = await a.claim(first.submission.id, 20);
      assert.ok(old);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(await b.claim(first.submission.id), undefined);
      await assert.rejects(a.complete(old, 'stale'), /lease|fence/i);
      await assert.rejects(b.requeueExpiredDurable(first.submission.id, 'b'.repeat(64)), /boundary/i);
      assert.equal(await b.requeueExpiredDurable(first.submission.id, boundary), true);
      const fresh = await b.claim(first.submission.id);
      assert.ok(fresh);
      assert.notEqual(fresh.token, old.token);
      await assert.rejects(a.complete(old, 'stale'), /lease|fence/i);
      await b.complete(fresh, 'recovered');
      assert.equal((await b.snapshot(th.id)).finals.length, 1);
    } finally {
      await a.close();
      await b.close();
    }
  },
);
test('Admission failure rolls back message, run, task and submission together', { skip: !file }, async () => {
  const a = await PgExecutionStore.open(file!);
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `test_fail_${suffix}`,
    trigger = `test_trigger_${suffix}`,
    prompt = `fail-${suffix}`;
  try {
    const th = await a.createThread('synthetic-' + randomUUID(), 'rollback');
    await a.transaction(async (c) => {
      await c.query(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.prompt='${prompt}' THEN RAISE EXCEPTION 'synthetic rollback'; END IF; RETURN NEW; END $$`,
      );
      await c.query(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON agent_tasks FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      );
    });
    await assert.rejects(
      a.admit({ threadId: th.id, requestId: randomUUID(), prompt, boundaryFingerprint: boundary }),
      /synthetic rollback/,
    );
    const state = await a.snapshot(th.id);
    assert.equal(state.messages.length, 0);
    assert.equal(state.runs.length, 0);
    assert.equal(state.tasks.length, 0);
    assert.equal(state.submissions.length, 0);
    assert.equal(state.thread.history_count, 0);
  } finally {
    await a.transaction(async (c) => {
      await c.query(`DROP TRIGGER IF EXISTS ${trigger} ON agent_tasks`);
      await c.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    });
    await a.close();
  }
});

test(
  'Uncertain outcome terminates authority, clears stale partials and refuses automatic replay',
  { skip: !file },
  async () => {
    const a = await PgExecutionStore.open(file!);
    try {
      const thread = await a.createThread('synthetic-' + randomUUID(), 'uncertain');
      const admitted = await a.admit({
        threadId: thread.id,
        requestId: randomUUID(),
        prompt: 'uncertain',
        boundaryFingerprint: boundary,
      });
      const claim = await a.claim(admitted.submission.id);
      assert.ok(claim);
      await a.savePartial(claim, 'in progress');
      assert.equal((await a.snapshot(thread.id)).partial.content, 'in progress');
      await a.markUncertain(claim);
      const snap = await a.snapshot(thread.id);
      assert.equal(snap.submissions[0].status, 'unknown');
      assert.equal(snap.runs[0].status, 'interrupted');
      assert.equal(snap.tasks[0].status, 'cancelled');
      assert.equal(snap.partial, undefined);
      assert.equal(await a.claim(admitted.submission.id), undefined);
      assert.equal(await a.requeueExpiredDurable(admitted.submission.id, boundary), false);
      await assert.rejects(a.complete(claim, 'stale'), /lease|fence/i);
    } finally {
      await a.close();
    }
  },
);
