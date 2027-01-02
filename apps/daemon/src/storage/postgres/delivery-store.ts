import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  DeliveryIntent,
  DeliveryRecord,
  DeliveryAudit,
  DeliveryReconcileInput,
} from '@cc/superai-contracts';
import { monitorDeliveryForRun } from './event-monitor-intent.js';
import { channelDeliveryForRun } from './channel-delivery-intent.js';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import { redactSecrets } from '../../acp/store/utils.js';
import { bumpEffectRevision as bump, type PgEffectsPort } from './effects-port.js';

type Destination = Pick<DeliveryIntent, 'workspaceId' | 'platform' | 'route' | 'threadId'>;
const now = () => new Date().toISOString();
function destination(input: Destination): Destination {
  return {
    workspaceId: input.workspaceId,
    platform: input.platform,
    route: input.route,
    threadId: input.threadId,
  };
}
const equal = (a: unknown, b: unknown) => canonicalSubmissionJson(a) === canonicalSubmissionJson(b);
export function projectDelivery(row: any): DeliveryRecord {
  return {
    ...row.intent_json,
    id: row.id,
    status: row.status,
    attempt: row.attempt,
    messageIds: row.receipt_json,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
async function lockRun(c: PoolClient, runId: string, workspaceId: string, threadId: string) {
  const r = await c.query(
    'SELECT r.id FROM runs r JOIN threads t ON t.id=r.thread_id WHERE r.id=$1 AND t.id=$2 AND t.workspace_id=$3 FOR UPDATE OF t',
    [runId, threadId, workspaceId],
  );
  if (!r.rowCount) throw Error('Delivery run binding mismatch.');
}

async function validateIntent(c: PoolClient, input: DeliveryIntent) {
  if (
    !input.content.trim() ||
    !input.ownerRunId ||
    !input.route.channelId ||
    !input.platform ||
    !['automation', 'scheduler', 'channel'].includes(input.ownerKind)
  )
    throw Error('Invalid delivery intent.');
  const bound = (
    await c.query('SELECT destination_json FROM execution_delivery_destinations WHERE run_id=$1', [
      input.acpRunId,
    ])
  ).rows[0];
  if (!bound || !equal(bound.destination_json, destination(input)))
    throw Error('Delivery destination conflict.');
  const result = (
    await c.query(
      "SELECT f.content,f.message_id FROM run_final_results f JOIN runs r ON r.id=f.run_id WHERE f.run_id=$1 AND f.thread_id=$2 AND r.status='completed'",
      [input.acpRunId, input.threadId],
    )
  ).rows[0];
  if (
    !result ||
    result.content !== input.content ||
    (input.sourceMessageId && input.sourceMessageId !== result.message_id)
  )
    throw Error('Delivery must reference the exact final result.');
  await validateChannelOwner(c, input, result.content, result.message_id);
  const monitor = await monitorDeliveryForRun(c, input.acpRunId, result.content, result.message_id);
  if (monitor && !equal(monitor, input)) throw Error('Monitor delivery owner or source mismatch.');
}
async function validateChannelOwner(
  c: PoolClient,
  input: DeliveryIntent,
  content: string,
  messageId: string,
) {
  const channel = await channelDeliveryForRun(c, input.acpRunId, content, messageId);
  if (channel || input.ownerKind === 'channel') {
    if (!channel || !equal(channel, input)) throw Error('Channel delivery owner or source mismatch.');
  }
}
/** Caller owns the thread row lock and terminal commit; no remote effect in this transaction. */
export async function enqueueDelivery(
  c: PoolClient,
  input: DeliveryIntent,
  replayOnly = false,
  expectedRunId?: string,
): Promise<DeliveryRecord> {
  if (expectedRunId && input.acpRunId !== expectedRunId) throw Error('Mismatched terminal delivery run.');
  await lockRun(c, input.acpRunId, input.workspaceId, input.threadId);
  await validateIntent(c, input);
  const prior = (
    await c.query(
      'SELECT * FROM delivery_outbox WHERE acp_run_id=$1 OR (owner_kind=$2 AND owner_run_id=$3) FOR UPDATE',
      [input.acpRunId, input.ownerKind, input.ownerRunId],
    )
  ).rows;
  if (prior.length) {
    if (prior.length !== 1 || !equal(prior[0].intent_json, input)) throw Error('Delivery intent conflict.');
    return projectDelivery(prior[0]);
  }
  if (replayOnly) throw Error('Cannot add delivery through terminal replay.');
  const row = (
    await c.query(
      "INSERT INTO delivery_outbox(id,owner_kind,owner_run_id,workspace_id,thread_id,acp_run_id,intent_json,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$8) RETURNING *",
      [
        'delivery:' + randomUUID(),
        input.ownerKind,
        input.ownerRunId,
        input.workspaceId,
        input.threadId,
        input.acpRunId,
        JSON.stringify(input),
        now(),
      ],
    )
  ).rows[0];
  await bump(c, input.threadId);
  return projectDelivery(row);
}
function channelReconcileReceipt(
  row: any,
  action: DeliveryReconcileInput['action'],
  channel?: { workspaceId: string; instanceId: string; messageIds?: string[] },
) {
  if (row.owner_kind !== 'channel') {
    if (channel) throw Error('Channel delivery scope mismatch.');
    return null;
  }
  if (
    !channel ||
    row.workspace_id !== channel.workspaceId ||
    row.intent_json.route.instanceId !== channel.instanceId
  )
    throw Error('Channel delivery scope mismatch.');
  if (action !== 'confirm-delivered') return null;
  if (!channel.messageIds?.length || channel.messageIds.some((id) => typeof id !== 'string' || !id.trim()))
    throw Error('Explicit platform receipt required.');
  return JSON.stringify(channel.messageIds);
}
export class PgDeliveryOutboxStore {
  constructor(private readonly store: PgEffectsPort) {}
  async rememberDestination(runId: string, input: Destination) {
    await this.store.transaction(async (c) => {
      await lockRun(c, runId, input.workspaceId, input.threadId);
      await c.query('INSERT INTO execution_delivery_destinations VALUES($1,$2) ON CONFLICT DO NOTHING', [
        runId,
        JSON.stringify(destination(input)),
      ]);
      const r = (
        await c.query('SELECT destination_json FROM execution_delivery_destinations WHERE run_id=$1', [runId])
      ).rows[0];
      if (!equal(r.destination_json, destination(input))) throw Error('Delivery destination conflict.');
    });
  }
  enqueue(input: DeliveryIntent) {
    return this.store.transaction((c) => enqueueDelivery(c, input));
  }
  get(id: string) {
    return this.store.transaction(async (c) => {
      const row = (await c.query('SELECT * FROM delivery_outbox WHERE id=$1', [id])).rows[0];
      return row ? projectDelivery(row) : undefined;
    }, 'snapshot');
  }
  forRun(runId: string, kind: DeliveryIntent['ownerKind']) {
    return this.store.transaction(async (c) => {
      const row = (
        await c.query('SELECT * FROM delivery_outbox WHERE owner_run_id=$1 AND owner_kind=$2', [runId, kind])
      ).rows[0];
      return row ? projectDelivery(row) : undefined;
    }, 'snapshot');
  }
  list(workspaceId?: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT * FROM delivery_outbox WHERE ($1::text IS NULL OR workspace_id=$1) ORDER BY created_at,id',
            [workspaceId ?? null],
          )
        ).rows.map(projectDelivery),
      'snapshot',
    );
  }
  async claim(id: string, leaseMs = 30000) {
    if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300000) throw Error('Invalid delivery lease.');
    return this.store.transaction(async (c) => {
      const row = (
        await c.query(
          "UPDATE delivery_outbox SET status='sending',attempt=attempt+1,lease_until=clock_timestamp()+$2::int*interval '1 millisecond',error=NULL,updated_at=$3 WHERE id=$1 AND status='pending' RETURNING *",
          [id, leaseMs, now()],
        )
      ).rows[0];
      if (!row) return undefined;
      await c.query(
        "INSERT INTO delivery_attempts(delivery_id,attempt,status,created_at,updated_at) VALUES($1,$2,'sending',$3,$3)",
        [id, row.attempt, row.updated_at],
      );
      await bump(c, row.thread_id);
      return projectDelivery(row);
    });
  }
  async settle(
    id: string,
    attempt: number,
    status: 'delivered' | 'failed' | 'unknown',
    messageIds: string[] = [],
    error?: string,
  ) {
    return this.store.transaction(async (c) => {
      const row = (await c.query('SELECT intent_json FROM delivery_outbox WHERE id=$1', [id])).rows[0];
      if (
        status === 'delivered' &&
        row?.intent_json.platform !== 'local' &&
        (!messageIds.length || messageIds.some((x) => typeof x !== 'string' || !x.trim()))
      )
        return this.settleIn(c, id, attempt, 'unknown', [], 'Missing platform receipt identifiers.', false);
      return this.settleIn(c, id, attempt, status, messageIds, error, false);
    });
  }
  private async settleIn(
    c: PoolClient,
    id: string,
    attempt: number,
    status: 'delivered' | 'failed' | 'unknown',
    ids: string[],
    error: string | undefined,
    expired: boolean,
  ) {
    const ts = now(),
      safe = error ? redactSecrets(error).slice(0, 2000) : null;
    const row = (
      await c.query(
        `UPDATE delivery_outbox SET status=$3,receipt_json=$4,error=$5,lease_until=NULL,updated_at=$6
      WHERE id=$1 AND attempt=$2 AND status='sending' AND ${expired ? 'lease_until<=clock_timestamp()' : 'lease_until>clock_timestamp()'} RETURNING *`,
        [id, attempt, status, JSON.stringify(ids), safe, ts],
      )
    ).rows[0];
    if (!row) throw Error('Delivery attempt is no longer active.');
    const changed = await c.query(
      "UPDATE delivery_attempts SET status=$3,receipt_json=$4,error=$5,updated_at=$6 WHERE delivery_id=$1 AND attempt=$2 AND status='sending'",
      [id, attempt, status, JSON.stringify(ids), safe, ts],
    );
    if (changed.rowCount !== 1) throw Error('Delivery attempt missing.');
    await bump(c, row.thread_id);
    return projectDelivery(row);
  }
  async recover(workspaceId?: string, scheduleOnly = false, channelInstanceId?: string, monitorOnly = false) {
    return this.store.transaction(async (c) => {
      const rows = (
        await c.query(
          "SELECT id,attempt FROM delivery_outbox WHERE status='sending' AND lease_until<=clock_timestamp() AND ($1::text IS NULL OR workspace_id=$1) AND (NOT $2::boolean OR (intent_json->>'platform'='local' AND EXISTS(SELECT 1 FROM pg_schedule_slots s WHERE s.acp_run_id=delivery_outbox.acp_run_id))) AND ($3::text IS NULL OR (owner_kind='channel' AND intent_json->'route'->>'instanceId'=$3)) AND (NOT $4::boolean OR (intent_json->>'platform'='local' AND EXISTS(SELECT 1 FROM automation_monitor_runs m WHERE m.acp_run_id=delivery_outbox.acp_run_id))) FOR UPDATE SKIP LOCKED",
          [workspaceId ?? null, scheduleOnly, channelInstanceId ?? null, monitorOnly],
        )
      ).rows;
      const result: DeliveryRecord[] = [];
      for (const row of rows)
        result.push(
          await this.settleIn(
            c,
            row.id,
            row.attempt,
            'unknown',
            [],
            'Lease expired before confirmed receipt.',
            true,
          ),
        );
      return result;
    });
  }
  pendingChannel(workspaceId: string, instanceId: string): Promise<string[]> {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            `SELECT o.id FROM delivery_outbox o JOIN thread_submissions s ON s.run_id=o.acp_run_id
      WHERE o.owner_kind='channel' AND o.workspace_id=$1 AND o.intent_json->'route'->>'instanceId'=$2 AND o.status='pending'
      AND NOT EXISTS (SELECT 1 FROM delivery_outbox prior JOIN thread_submissions p ON p.run_id=prior.acp_run_id
        WHERE prior.owner_kind='channel' AND prior.thread_id=o.thread_id AND p.admission_seq<s.admission_seq AND prior.status NOT IN ('delivered','cancelled'))
      ORDER BY s.admission_seq LIMIT 16`,
            [workspaceId, instanceId],
          )
        ).rows.map((r) => r.id),
      'snapshot',
    );
  }
  async reconcile(
    id: string,
    expectedAttempt: number,
    input: DeliveryReconcileInput,
    actor: string,
    channel?: { workspaceId: string; instanceId: string; messageIds?: string[] },
  ) {
    if (
      !actor.trim() ||
      !input.reason.trim() ||
      !['retry', 'cancel', 'confirm-delivered'].includes(input.action)
    )
      throw Error('Explicit reconciliation required.');
    if (input.action === 'retry' && !input.acknowledgeDuplicateRisk)
      throw Error('Acknowledge duplicate risk before retry.');
    const status =
      input.action === 'retry' ? 'pending' : input.action === 'cancel' ? 'cancelled' : 'delivered';
    return this.store.transaction(async (c) => {
      const prior = (await c.query('SELECT * FROM delivery_outbox WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!prior) throw Error('Delivery not found.');
      const receipt = channelReconcileReceipt(prior, input.action, channel);
      const row = (
        await c.query(
          "UPDATE delivery_outbox SET status=$3,error=NULL,updated_at=$4,receipt_json=COALESCE($5::jsonb,receipt_json) WHERE id=$1 AND attempt=$2 AND status IN ('unknown','failed') RETURNING *",
          [id, expectedAttempt, status, now(), receipt],
        )
      ).rows[0];
      if (!row) throw Error('Delivery state or attempt changed.');
      await c.query(
        'INSERT INTO delivery_audit(delivery_id,attempt,action,actor,reason,created_at) VALUES($1,$2,$3,$4,$5,$6)',
        [
          id,
          expectedAttempt,
          input.action,
          redactSecrets(actor),
          redactSecrets(input.reason),
          row.updated_at,
        ],
      );
      await bump(c, row.thread_id);
      return projectDelivery(row);
    });
  }
  audits(id: string): Promise<DeliveryAudit[]> {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT action,actor,reason,created_at AS "createdAt" FROM delivery_audit WHERE delivery_id=$1 ORDER BY id',
            [id],
          )
        ).rows,
      'snapshot',
    );
  }
  attempts(id: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT attempt,status,receipt_json AS "messageIds",error FROM delivery_attempts WHERE delivery_id=$1 ORDER BY attempt',
            [id],
          )
        ).rows,
      'snapshot',
    );
  }
}
