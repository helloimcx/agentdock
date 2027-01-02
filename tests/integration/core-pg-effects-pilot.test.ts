import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  CORE_EXECUTION_DDL,
  CORE_EXECUTION_SCHEMA_VERSION,
} from '../../apps/daemon/src/storage/postgres/execution-schema.js';
import { readCorePgConfig } from '../../apps/daemon/src/storage/postgres/core-config.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgDeliveryOutboxStore } from '../../apps/daemon/src/storage/postgres/delivery-store.js';
import { PgApprovalStore } from '../../apps/daemon/src/storage/postgres/approval-store.js';
import { DeliveryOutboxService } from '../../apps/daemon/src/automation/delivery-outbox-service.js';
import type { DeliveryIntent } from '@cc/superai-contracts';
const file = process.env.AGENTDOCK_TEST_EFFECTS_PG_CONFIG_FILE;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function setup(store: PgExecutionStore) {
  const workspaceId = 'effects-' + randomUUID();
  const thread = await store.createThread(workspaceId, 'Effects');
  const admitted = await store.admit({
    threadId: thread.id,
    requestId: randomUUID(),
    prompt: 'synthetic',
    boundaryFingerprint: 'a'.repeat(64),
  });
  const claim = await store.claim(admitted.submission.id, 30000);
  assert.ok(claim);
  const intent: DeliveryIntent = {
    ownerRunId: 'owner:' + randomUUID(),
    ownerKind: 'automation',
    workspaceId,
    platform: 'lark',
    route: { type: 'chat', channelId: 'fixture-chat', instanceId: 'fixture-instance' },
    threadId: thread.id,
    acpRunId: claim.submission.runId,
    content: 'exact final',
  };
  return { workspaceId, thread, claim, intent };
}
test(
  'fresh fixture upgrades Core v1 to current version transactionally, retaining existing thread',
  { skip: !file },
  async () => {
    const cfg = await readCorePgConfig(file!);
    const db = new Pool(cfg.pool);
    const id = 'upgrade-' + randomUUID();
    // The fixture must be a new dedicated schema, never production.
    try {
      assert.equal((await db.query("SELECT to_regclass('core_execution_meta') AS meta")).rows[0].meta, null);
      await db.query(CORE_EXECUTION_DDL);
      const ts = new Date().toISOString();
      await db.query(
        "INSERT INTO threads(id,workspace_id,session_id,bridge_session_key,title,agent_type,created_at,updated_at) VALUES($1,$2,$1,$1,'old row','pi-durable',$3,$3)",
        [id, 'upgrade-fixture', ts],
      );
      await db.query('INSERT INTO thread_runtime_revisions VALUES($1,1)', [id]);
      const [a, b] = await Promise.all([PgExecutionStore.open(file!), PgExecutionStore.open(file!)]);
      try {
        assert.equal((await a.snapshot(id)).thread.title, 'old row');
        assert.equal((await b.snapshot(id)).approvals.length, 0);
        assert.equal(
          (await db.query('SELECT version FROM core_execution_meta')).rows[0].version,
          CORE_EXECUTION_SCHEMA_VERSION,
        );
      } finally {
        await a.close();
        await b.close();
      }
    } finally {
      await db.end();
    }
  },
);
test(
  'real PG effects: final+outbox atomically commits, channel send claims once, uncertainty fences and requires audited reconciliation',
  { skip: !file },
  async () => {
    const a = await PgExecutionStore.open(file!),
      b = await PgExecutionStore.open(file!);
    const da = new PgDeliveryOutboxStore(a),
      db = new PgDeliveryOutboxStore(b);
    try {
      const { claim, intent, thread } = await setup(a);
      await da.rememberDestination(intent.acpRunId, intent);
      await assert.rejects(() =>
        a.complete(claim, intent.content, { ...intent, route: { ...intent.route, channelId: 'wrong' } }),
      );
      assert.equal((await a.snapshot(thread.id)).finals.length, 0);
      const msg = await a.complete(claim, intent.content, intent);
      assert.equal(msg.content, intent.content);
      await a.complete(claim, intent.content, intent);
      const rec = await da.forRun(intent.ownerRunId, intent.ownerKind);
      assert.ok(rec);
      assert.equal((await a.snapshot(thread.id)).deliveries[0].id, rec.id);
      assert.equal(rec.status, 'pending');
      await assert.rejects(() => db.enqueue({ ...intent, content: 'different' }));
      await assert.rejects(() => db.enqueue({ ...intent, ownerRunId: 'different-owner' }));
      let sends = 0;
      const runtime = {
        platform: 'lark',
        getStatus: async () => ({ connected: true }),
        sendOutboundMessage: async () => {
          sends++;
          await sleep(40);
          return { deliveryAcknowledgement: 'confirmed', messageIds: ['fixture-message'] };
        },
      } as any;
      await Promise.all([
        new DeliveryOutboxService(da, () => runtime).deliver(rec.id),
        new DeliveryOutboxService(db, () => runtime).deliver(rec.id),
      ]);
      assert.equal(sends, 1);
      assert.equal((await db.get(rec.id))?.status, 'delivered');
      assert.deepEqual((await db.attempts(rec.id))[0].messageIds, ['fixture-message']);
      const lost = await setup(a);
      await da.rememberDestination(lost.intent.acpRunId, lost.intent);
      await a.complete(lost.claim, lost.intent.content, lost.intent);
      const pending = (await da.forRun(lost.intent.ownerRunId, lost.intent.ownerKind))!;
      const first = await da.claim(pending.id, 500);
      assert.ok(first);
      assert.equal(
        (await db.recover()).some((r) => r.id === pending.id),
        false,
      );
      await sleep(550);
      assert.equal((await db.recover()).find((r) => r.id === pending.id)?.status, 'unknown');
      await assert.rejects(() => da.settle(pending.id, first.attempt, 'delivered', ['late']));
      await new DeliveryOutboxService(db, () => runtime).recover();
      assert.equal(sends, 1);
      await assert.rejects(() =>
        db.reconcile(pending.id, first.attempt, { action: 'retry', reason: 'verify uncertain' }, 'operator'),
      );
      await db.reconcile(
        pending.id,
        first.attempt,
        { action: 'retry', reason: 'verified', acknowledgeDuplicateRisk: true },
        'operator',
      );
      await new DeliveryOutboxService(db, () => runtime).deliver(pending.id);
      assert.equal(sends, 2);
      assert.equal((await db.get(pending.id))?.attempt, 2);
      assert.equal((await db.audits(pending.id)).length, 1);
      assert.deepEqual(
        (await db.attempts(pending.id)).map((r) => r.status),
        ['unknown', 'delivered'],
      );
    } finally {
      await a.close();
      await b.close();
    }
  },
);
test(
  'approval is a fenced, immutable request with one audited decision; stale and expired approvals cannot authorize',
  { skip: !file },
  async () => {
    const a = await PgExecutionStore.open(file!),
      b = await PgExecutionStore.open(file!);
    const aa = new PgApprovalStore(a),
      ab = new PgApprovalStore(b);
    try {
      const { claim, workspaceId, thread } = await setup(a);
      const request = {
        workspaceId,
        threadId: thread.id,
        runId: claim.submission.runId,
        taskId: claim.submission.taskId,
        kind: 'file_change' as const,
        riskLevel: 'high' as const,
        title: 'Synthetic approval',
        description: 'TOKEN=not-real-secret',
        requestedAction: 'write example',
        expiresAt: new Date(Date.now() + 10000).toISOString(),
      };
      const [one, two] = await Promise.all([
        aa.request(claim, 'tool-key', request),
        ab.request(claim, 'tool-key', request),
      ]);
      assert.equal(one.approvalId, two.approvalId);
      assert.match(one.description, /REDACTED/);
      await assert.rejects(() => ab.request(claim, 'tool-key', { ...request, title: 'changed' }));
      const decisions = await Promise.allSettled([
        aa.resolve(one.approvalId, workspaceId, { status: 'approved', resolvedBy: 'fixture' }),
        ab.resolve(one.approvalId, workspaceId, { status: 'rejected', resolvedBy: 'fixture' }),
      ]);
      assert.equal(decisions.filter((x) => x.status === 'fulfilled').length, 1);
      assert.equal((await aa.audits(one.approvalId)).length, 2);
      const pending = await aa.request(claim, 'second', {
        ...request,
        expiresAt: new Date(Date.now() + 10000).toISOString(),
      });
      await a.complete(claim, 'completed without side effects');
      assert.equal((await aa.get(pending.approvalId))?.status, 'expired');
      await assert.rejects(() =>
        ab.resolve(pending.approvalId, workspaceId, { status: 'approved', resolvedBy: 'fixture' }),
      );
      assert.equal((await a.snapshot(thread.id)).approvals.length, 2);
      const stale = await setup(a);
      const short = await aa.request(stale.claim, 'short', {
        ...request,
        workspaceId: stale.workspaceId,
        threadId: stale.thread.id,
        runId: stale.claim.submission.runId,
        taskId: stale.claim.submission.taskId,
        expiresAt: new Date(Date.now() + 500).toISOString(),
      });
      await sleep(550);
      const expired = await ab.resolve(short.approvalId, stale.workspaceId, {
        status: 'approved',
        resolvedBy: 'fixture',
      });
      assert.equal(expired.status, 'expired');
      assert.equal((await aa.audits(short.approvalId)).length, 2);
    } finally {
      await a.close();
      await b.close();
    }
  },
);
