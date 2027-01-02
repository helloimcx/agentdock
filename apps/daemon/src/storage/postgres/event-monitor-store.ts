import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalSubmissionJson, SubmissionConflictError } from '../../acp/store/submission-store.js';
import type { PgEffectsPort } from './effects-port.js';
import { projectDelivery } from './delivery-store.js';
import { monitorDestination } from './event-monitor-intent.js';
import { compatibilityRequestExists, nativeBoundaryBlock, nativeBoundaryMessage, nativeRequestExists } from './native-admission-boundary.js';
interface MonitorPort extends PgEffectsPort {
  admitIn(
    c: PoolClient,
    input: { threadId: string; requestId: string; prompt: string; boundaryFingerprint: string },
  ): Promise<{ submission: { id: string; runId: string }; deduplicated: boolean }>;
}
export interface PgMonitorInput {
  id: string;
  threadId: string;
  sourceId: string;
  expectedKind: string;
  title: string;
  prompt: string;
  enabled?: boolean;
  cooldownMs?: number;
  maxAgeMs?: number;
}
export interface TrustedMonitorEvent {
  eventId: string;
  kind: string;
  occurredAt: string;
}
type Decision = 'pending' | 'triggered' | 'disabled' | 'not_matched' | 'stale';
interface MonitorRow {
  id: string;
  workspace_id: string;
  thread_id: string;
  source_id: string;
  expected_kind: string;
  title: string;
  prompt_template: string;
  boundary: string;
  enabled: boolean;
  cooldown_ms: number;
  max_age_ms: number;
  digest: string;
  last_triggered_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface EventRow {
  id: string;
  monitor_id: string;
  event_id: string;
  event_kind: string;
  occurred_at: Date;
  received_at: Date;
  expires_at: Date;
  next_check_at: Date;
  digest: string;
  request_key: string;
  decision: Decision;
  deferred_reason: string | null;
  evaluated_at: Date | null;
  owner_run_id: string | null;
  submission_id: string | null;
  acp_run_id: string | null;
  status?: string;
  delivery_status?: string;
}
const key = (x: unknown) => createHash('sha256').update(canonicalSubmissionJson(x)).digest('hex');
function id(x: unknown): x is string {
  return typeof x === 'string' && /^[a-zA-Z0-9:._-]{1,256}$/.test(x);
}
function duration(x: number, min: number, max: number) {
  if (!Number.isInteger(x) || x < min || x > max) throw Error('Invalid monitor duration.');
  return x;
}
function validateInput(input: PgMonitorInput) {
  if (!id(input.id) || !id(input.sourceId) || !id(input.expectedKind) || !input.threadId)
    throw Error('Invalid monitor identity.');
  if (
    typeof input.title !== 'string' ||
    !input.title.trim() ||
    input.title.length > 256 ||
    typeof input.prompt !== 'string' ||
    !input.prompt.trim() ||
    input.prompt.length > 1000000
  )
    throw Error('Invalid monitor prompt/title.');
  return {
    ...input,
    enabled: input.enabled === true,
    cooldownMs: duration(input.cooldownMs ?? 0, 0, 86400000),
    maxAgeMs: duration(input.maxAgeMs ?? 3600000, 1000, 86400000),
  };
}
function validatedEvent(event: TrustedMonitorEvent) {
  if (
    !event ||
    typeof event !== 'object' ||
    Object.keys(event).some((k) => !['eventId', 'kind', 'occurredAt'].includes(k))
  )
    throw Error('Only trusted signal fields are accepted.');
  if (!id(event.eventId) || !id(event.kind) || typeof event.occurredAt !== 'string')
    throw Error('Invalid event identity.');
  const time = new Date(event.occurredAt);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== event.occurredAt)
    throw Error('Require canonical UTC event timestamp.');
  return time;
}
const now = async (c: PoolClient): Promise<Date> =>
  (await c.query('SELECT clock_timestamp() AS now')).rows[0].now;
function project(m: MonitorRow) {
  return {
    id: m.id,
    workspaceId: m.workspace_id,
    threadId: m.thread_id,
    title: m.title,
    sourceType: 'trusted-event',
    sourceConfig: { sourceId: m.source_id, maxAgeMs: m.max_age_ms },
    condition: { metric: 'kind', operator: '==', value: m.expected_kind },
    promptTemplate: m.prompt_template,
    platform: 'local',
    route: monitorDestination(m.workspace_id, m.thread_id).route,
    executionMode: 'same-thread',
    enabled: m.enabled,
    cooldownMs: m.cooldown_ms,
    concurrencyPolicy: 'defer-until-idle',
    createdAt: m.created_at.toISOString(),
    updatedAt: m.updated_at.toISOString(),
    lastTriggeredAt: m.last_triggered_at?.toISOString(),
  };
}
function receipt(e: EventRow) {
  return {
    id: e.id,
    monitorId: e.monitor_id,
    eventId: e.event_id,
    eventKind: e.event_kind,
    occurredAt: e.occurred_at.toISOString(),
    receivedAt: e.received_at.toISOString(),
    expiresAt: e.expires_at.toISOString(),
    decision: e.decision,
    deferredReason: e.deferred_reason,
    ownerRunId: e.owner_run_id,
    submissionId: e.submission_id,
    runId: e.acp_run_id,
    status: e.status ?? e.decision,
    deliveryStatus: e.delivery_status,
    evaluatedAt: e.evaluated_at?.toISOString(),
  };
}
function initialDecision(m: MonitorRow, event: TrustedMonitorEvent, expires: Date, at: Date): Decision {
  if (!m.enabled) return 'disabled';
  if (event.kind !== m.expected_kind) return 'not_matched';
  return expires <= at ? 'stale' : 'pending';
}
export class PgEventMonitorStore {
  constructor(
    private readonly store: MonitorPort,
    readonly workspaceId: string,
  ) {}
  /** Local administrative provisioning only; derives boundary from managed workspace. */
  async create(raw: PgMonitorInput) {
    const m = validateInput(raw),
      digest = key(m);
    return this.store.transaction(async (c) => {
      const prior = (await c.query<MonitorRow>('SELECT * FROM automation_monitors WHERE id=$1', [m.id]))
        .rows[0];
      if (prior) {
        if (prior.workspace_id !== this.workspaceId || prior.digest !== digest)
          throw new SubmissionConflictError();
        return project(prior);
      }
      const th = (
        await c.query(
          `SELECT t.id,r.boundary FROM threads t JOIN runtime_config r ON r.workspace_id=t.workspace_id WHERE t.id=$1 AND t.workspace_id=$2 AND t.agent_type='pi-durable' FOR UPDATE OF t`,
          [m.threadId, this.workspaceId],
        )
      ).rows[0];
      if (!th) throw Error('Managed native thread required.');
      const nativeBlock=await nativeBoundaryBlock(c,m.threadId);
      if(nativeBlock)throw Error(nativeBoundaryMessage(nativeBlock));
      if ((await c.query('SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1', [m.threadId])).rowCount)
        throw Error('Dedicated channel thread cannot be a monitor target.');
      const row = (
        await c.query<MonitorRow>(
          'INSERT INTO automation_monitors(id,workspace_id,thread_id,source_id,expected_kind,title,prompt_template,boundary,enabled,cooldown_ms,max_age_ms,digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING RETURNING *',
          [
            m.id,
            this.workspaceId,
            m.threadId,
            m.sourceId,
            m.expectedKind,
            m.title,
            m.prompt,
            th.boundary,
            m.enabled,
            m.cooldownMs,
            m.maxAgeMs,
            digest,
          ],
        )
      ).rows[0];
      if (row) return project(row);
      const winner = (await c.query<MonitorRow>('SELECT * FROM automation_monitors WHERE id=$1', [m.id]))
        .rows[0];
      if (!winner || winner.workspace_id !== this.workspaceId || winner.digest !== digest)
        throw new SubmissionConflictError();
      return project(winner);
    });
  }
  setEnabled(monitorId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw Error('Invalid enabled state.');
    return this.store.transaction(async (c) => {
      const row = (
        await c.query<MonitorRow>(
          'UPDATE automation_monitors SET enabled=$3,updated_at=clock_timestamp() WHERE id=$1 AND workspace_id=$2 RETURNING *',
          [monitorId, this.workspaceId, enabled],
        )
      ).rows[0];
      if (!row) throw Error('Monitor not found.');
      if (!enabled)
        await c.query(
          "UPDATE automation_monitor_runs SET decision='disabled',evaluated_at=clock_timestamp(),deferred_reason=NULL WHERE monitor_id=$1 AND decision='pending'",
          [monitorId],
        );
      return project(row);
    });
  }
  /** Trusted signal ingress only, never interpolate external text into prompts. */
  async ingest(sourceId: string, event: TrustedMonitorEvent) {
    if (!id(sourceId)) throw Error('Invalid source.');
    const occurred = validatedEvent(event),
      digest = key([this.workspaceId, sourceId, event.eventId, event.kind, event.occurredAt]);
    return this.store.transaction(async (c) => {
      const m = (
        await c.query<MonitorRow>(
          'SELECT * FROM automation_monitors WHERE workspace_id=$1 AND source_id=$2 FOR UPDATE',
          [this.workspaceId, sourceId],
        )
      ).rows[0];
      if (!m) throw Error('Monitor source not authorized.');
      const prior = (
        await c.query<EventRow>('SELECT * FROM automation_monitor_runs WHERE monitor_id=$1 AND event_id=$2', [
          m.id,
          event.eventId,
        ])
      ).rows[0];
      if (prior) {
        if (prior.digest !== digest) throw new SubmissionConflictError();
        return { ...receipt(prior), deduplicated: true };
      }
      const at = await now(c);
      if (occurred.getTime() > at.getTime() + 60000) throw Error('Event time too far in future.');
      const expires = new Date(occurred.getTime() + m.max_age_ms);
      const decision = initialDecision(m, event, expires, at);
      if (decision === 'pending') {
        const pending = (
          await c.query(
            "SELECT count(*)::int AS n FROM automation_monitor_runs WHERE monitor_id=$1 AND decision='pending'",
            [m.id],
          )
        ).rows[0].n;
        if (pending >= 256) throw Error('Monitor inbox full; retry later.');
      }
      const row = (
        await c.query<EventRow>(
          `INSERT INTO automation_monitor_runs(id,monitor_id,event_id,event_kind,occurred_at,received_at,next_check_at,expires_at,digest,request_key,decision,evaluated_at)
      VALUES($1,$2,$3,$4,$5,$6::timestamptz,GREATEST($6::timestamptz,$5::timestamptz),$7,$8,$9,$10::text,CASE WHEN $10::text='pending' THEN NULL ELSE $6::timestamptz END) RETURNING *`,
          [
            'monitor-event:' + randomUUID(),
            m.id,
            event.eventId,
            event.kind,
            occurred,
            at,
            expires,
            digest,
            'monitor:' + key([this.workspaceId, sourceId, event.eventId]),
            decision,
          ],
        )
      ).rows[0];
      return { ...receipt(row), deduplicated: false };
    });
  }
  async activateDue(boundary: string) {
    return this.store.transaction(async (c) => {
      const m = (
        await c.query<MonitorRow>(
          `SELECT m.* FROM automation_monitors m WHERE m.workspace_id=$1 AND m.boundary=$2
    AND (SELECT e.next_check_at FROM automation_monitor_runs e WHERE e.monitor_id=m.id AND e.decision='pending' ORDER BY e.received_at,e.id LIMIT 1)<=clock_timestamp()
    ORDER BY (SELECT e.next_check_at FROM automation_monitor_runs e WHERE e.monitor_id=m.id AND e.decision='pending' ORDER BY e.received_at,e.id LIMIT 1),m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED`,
          [this.workspaceId, boundary],
        )
      ).rows[0];
      if (!m) return undefined;
      const e = (
        await c.query<EventRow>(
          "SELECT * FROM automation_monitor_runs WHERE monitor_id=$1 AND decision='pending' ORDER BY received_at,id LIMIT 1 FOR UPDATE",
          [m.id],
        )
      ).rows[0];
      if (!e) return undefined;
      const at = await now(c);
      if (!m.enabled || e.expires_at <= at) return this.finish(c, e.id, !m.enabled ? 'disabled' : 'stale');
      return this.evaluate(c, m, e);
    });
  }
  private async finish(c: PoolClient, eventId: string, decision: Decision) {
    return receipt(
      (
        await c.query<EventRow>(
          'UPDATE automation_monitor_runs SET decision=$2,evaluated_at=clock_timestamp(),deferred_reason=NULL WHERE id=$1 RETURNING *',
          [eventId, decision],
        )
      ).rows[0],
    );
  }
  private async defer(c: PoolClient, e: EventRow, at: Date, reason: string, next: number) {
    return receipt(
      (
        await c.query<EventRow>(
          'UPDATE automation_monitor_runs SET next_check_at=$2,deferred_reason=$3 WHERE id=$1 RETURNING *',
          [e.id, new Date(Math.max(at.getTime() + 50, Math.min(next, e.expires_at.getTime()))), reason],
        )
      ).rows[0],
    );
  }
  private async evaluate(c: PoolClient, m: MonitorRow, e: EventRow) {
    // Same thread lock as ordinary Core admission: no competing event/manual claim can pass the busy check concurrently.
    const thread = (
      await c.query('SELECT 1 FROM threads WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [
        m.thread_id,
        this.workspaceId,
      ])
    ).rowCount;
    if (!thread) throw Error('Monitor thread missing.');
    const at = await now(c);
    if (e.expires_at <= at) return this.finish(c, e.id, 'stale');
    const nativeBlock=await nativeBoundaryBlock(c,m.thread_id);
    if(nativeBlock)return this.defer(c,e,at,nativeBlock,at.getTime()+500);
    if(await compatibilityRequestExists(c,m.thread_id,'message',e.request_key)||await nativeRequestExists(c,m.thread_id,'message',e.request_key))return this.defer(c,e,at,'request-identity-conflict',at.getTime()+500);
    if((await c.query('SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1',[m.thread_id])).rowCount)return this.defer(c,e,at,'channel-bound',at.getTime()+500);
    const busy = await c.query(
      "SELECT 1 FROM thread_submissions WHERE thread_id=$1 AND status IN ('pending','dispatching','running','unknown') LIMIT 1",
      [m.thread_id],
    );
    if (busy.rowCount) return this.defer(c, e, at, 'thread-busy-or-unknown', at.getTime() + 500);
    const next = (m.last_triggered_at?.getTime() ?? 0) + m.cooldown_ms;
    if (next > at.getTime()) return this.defer(c, e, at, 'cooldown', next);
    const a = await this.store.admitIn(c, {
      threadId: m.thread_id,
      requestId: e.request_key,
      prompt: m.prompt_template,
      boundaryFingerprint: m.boundary,
    });
    if (a.deduplicated) throw Error('Monitor receipt missing owner admission.');
    const owner = 'monitor-run:' + randomUUID();
    await c.query('INSERT INTO execution_delivery_destinations VALUES($1,$2)', [
      a.submission.runId,
      JSON.stringify(monitorDestination(this.workspaceId, m.thread_id)),
    ]);
    await c.query('UPDATE automation_monitors SET last_triggered_at=$2,updated_at=$2 WHERE id=$1', [
      m.id,
      at,
    ]);
    return receipt(
      (
        await c.query<EventRow>(
          "UPDATE automation_monitor_runs SET decision='triggered',evaluated_at=$2,deferred_reason=NULL,owner_run_id=$3,submission_id=$4,acp_run_id=$5 WHERE id=$1 RETURNING *",
          [e.id, at, owner, a.submission.id, a.submission.runId],
        )
      ).rows[0],
    );
  }
  list() {
    return this.store.transaction(
      async (c) =>
        (
          await c.query<MonitorRow>(
            'SELECT * FROM automation_monitors WHERE workspace_id=$1 ORDER BY created_at,id',
            [this.workspaceId],
          )
        ).rows.map(project),
      'snapshot',
    );
  }
  runs(monitorId: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query<EventRow>(
            `SELECT e.*,s.status,o.status AS delivery_status FROM automation_monitor_runs e JOIN automation_monitors m ON m.id=e.monitor_id
 LEFT JOIN thread_submissions s ON s.id=e.submission_id LEFT JOIN delivery_outbox o ON o.acp_run_id=e.acp_run_id
 WHERE m.workspace_id=$1 AND m.id=$2 ORDER BY e.received_at DESC,e.id DESC LIMIT 100`,
            [this.workspaceId, monitorId],
          )
        ).rows.map(receipt),
      'snapshot',
    );
  }
  pendingLocal(): Promise<string[]> {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            "SELECT o.id FROM delivery_outbox o JOIN automation_monitor_runs e ON e.acp_run_id=o.acp_run_id JOIN automation_monitors m ON m.id=e.monitor_id WHERE m.workspace_id=$1 AND o.status='pending' AND o.intent_json->>'platform'='local' ORDER BY o.created_at LIMIT 16",
            [this.workspaceId],
          )
        ).rows.map((r) => r.id),
      'snapshot',
    );
  }
  deliveries(monitorId: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT o.* FROM delivery_outbox o JOIN automation_monitor_runs e ON e.acp_run_id=o.acp_run_id JOIN automation_monitors m ON m.id=e.monitor_id WHERE m.workspace_id=$1 AND m.id=$2 ORDER BY o.created_at DESC',
            [this.workspaceId, monitorId],
          )
        ).rows.map(projectDelivery),
      'snapshot',
    );
  }
}
