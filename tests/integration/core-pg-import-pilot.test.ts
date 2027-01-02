import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { importTerminalSnapshot } from '../../apps/daemon/src/storage/postgres/terminal-snapshot-import.js';
const file = process.env.AGENTDOCK_TEST_BUSINESS_IMPORT_PG_CONFIG_FILE;
const boundary = 'f'.repeat(64);
function fixture(dir: string, terminal: boolean) {
  const source = new LocalCoreAcpStore(dir);
  const thread = source.createThread('fixture', 'fixture', 'pi-durable');
  const requestId = randomUUID();
  const admitted = source.submissions.admit(
    {
      threadId: thread.id,
      requestId,
      runtimeType: 'pi-durable',
      identity: { input: 'historical' },
      payload: { input: 'historical', boundaryFingerprint: boundary },
    },
    (s) => {
      const user = source.appendMessageInTransaction(thread.id, 'user', 'historical', 'final');
      source.updateRun(s.runId, thread.id, 'queued');
      const task = source.createAgentTask({
        workspaceId: 'fixture',
        threadId: thread.id,
        runId: s.runId,
        deviceId: 'local',
        runtimeId: 'pi-durable',
        title: 'fixture',
        prompt: 'historical',
        status: 'queued',
      });
      return { messageId: user.id, taskId: task.taskId };
    },
  );
  if (terminal) {
    source.appendRunFinalMessage(admitted.submission.runId, thread.id, 'historical answer');
    source.updateRun(admitted.submission.runId, thread.id, 'completed');
    source.updateAgentTask(admitted.submission.taskId!, { status: 'completed' });
    source.submissions.finish(admitted.submission.id, 'completed', { runId: admitted.submission.runId });
  }
  const old = source.getThread(thread.id, []);
  source.close();
  const path = join(dir, 'fixture.snapshot.sqlite');
  copyFileSync(join(dir, 'runtime', 'local-core.db'), path);
  const original = createHash('sha256').update(readFileSync(path)).digest('hex');

  return { thread, requestId, admitted, old, path, original };
}
test(
  'Read-only terminal legacy SQLite snapshot imports exact row IDs, hashes and next sequence into isolated PG',
  { skip: !file },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad-core-import-'));
    const { thread, requestId, admitted, old, path, original } = fixture(dir, true);
    const activeDir = mkdtempSync(join(tmpdir(), 'ad-core-import-active-'));
    const active = fixture(activeDir, false);
    const pg = await PgExecutionStore.open(file!);
    try {
      await assert.rejects(importTerminalSnapshot(pg, active.path), /non-terminal/i);
      assert.equal(
        (await pg.transaction((c) => c.query('SELECT count(*)::int AS n FROM threads'))).rows[0].n,
        0,
      );
      const report = await importTerminalSnapshot(pg, path);
      assert.equal(Object.keys(report).length, 7);
      assert.equal(report.messages.rows, 2);
      assert.equal(report.thread_submissions.rows, 1);
      const imported = await pg.snapshot(thread.id);
      assert.deepEqual(
        imported.messages.map((m) => [m.id, m.content]),
        old.messages.map((m) => [m.id, m.content]),
      );
      assert.equal(imported.submissions[0].id, admitted.submission.id);
      assert.equal(imported.finals[0].run_id, admitted.submission.runId);
      assert.equal(
        (
          await pg.admit({
            threadId: thread.id,
            requestId,
            prompt: 'historical',
            boundaryFingerprint: boundary,
          })
        ).deduplicated,
        true,
      );
      const newAdmission = await pg.admit({
        threadId: thread.id,
        requestId: randomUUID(),
        prompt: 'next',
        boundaryFingerprint: boundary,
      });
      assert.ok(await pg.claim(newAdmission.submission.id));
      assert.equal((await pg.snapshot(thread.id)).messages.length, 3);
      await assert.rejects(importTerminalSnapshot(pg, path), /empty dedicated/i);
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), original);
    } finally {
      await pg.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(activeDir, { recursive: true, force: true });
    }
  },
);
