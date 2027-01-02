import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  AutomationCreateInput,
  AutomationDefinition,
  AutomationEvaluation,
  AutomationRun,
  DeliveryIntent,
  DeliveryRecord,
} from '@cc/superai-contracts';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import { nextActivationAt, missedActivationAt } from '../../automation/automation-trigger-engine.js';
import type { PgEffectsPort } from './effects-port.js';
import { projectDelivery } from './delivery-store.js';
import { compatibilityRequestExists, nativeBoundaryBlock, nativeBoundaryMessage } from './native-admission-boundary.js';
interface SchedulePort extends PgEffectsPort {
  admitIn(
    c: PoolClient,
    input: { threadId: string; requestId: string; prompt: string; boundaryFingerprint: string },
  ): Promise<{ submission: { id: string; runId: string }; deduplicated: boolean }>;
}
interface ScheduleInput {
  id: string;
  threadId: string;
  ownerKind: DeliveryIntent['ownerKind'];
  boundary: string;
  definition: AutomationCreateInput;
}
interface DefinitionRow {
  id: string;
  workspace_id: string;
  thread_id: string;
  owner_kind: DeliveryIntent['ownerKind'];
  boundary: string;
  definition_json: AutomationCreateInput;
  digest: string;
  next_at: Date | null;
  blocked_reason: string | null;
  last_evaluated_at: Date | null;
  last_triggered_at: Date | null;
  created_at: Date;
}
interface SlotRow {
  id: string;
  definition_id: string;
  slot_at: Date;
  evaluated_at: Date;
  decision: 'triggered' | 'skipped_action_running' | 'skipped_cooldown';
  owner_run_id: string | null;
  submission_id: string | null;
  acp_run_id: string | null;
  status?: string;
  thread_id?: string;
  updated_at?: string;
  run_started_at?: string;
  error?: string;
  delivery_status?: string;
  delivery_error?: string;
  activation_kind: string;
}
const iso = (d: Date | null) => d?.toISOString();
function definition(row: DefinitionRow): AutomationDefinition {
  return {
    ...row.definition_json,
    id: row.id,
    health: row.blocked_reason ? 'blocked' : 'healthy',
    blockedReason: row.blocked_reason ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: iso(row.last_evaluated_at) ?? row.created_at.toISOString(),
    lastEvaluationAt: iso(row.last_evaluated_at),
    lastTriggeredAt: iso(row.last_triggered_at),
    lastSuccessfulMatch: row.last_triggered_at ? true : undefined,
    consecutiveEvaluationFailures: 0,
    originKind: row.owner_kind === 'scheduler' ? 'scheduled-job' : 'native',
  };
}
function validate(input: ScheduleInput) {
  const d = input.definition;
  if (
    !/^[a-zA-Z0-9:_-]{1,100}$/.test(input.id) ||
    !input.threadId ||
    !d.workspaceId ||
    !d.title.trim() ||
    !d.action.promptTemplate.trim() ||
    d.action.promptTemplate.length > 1000000
  )
    throw Error('Invalid schedule definition.');
  if (!['scheduler', 'automation'].includes(input.ownerKind) || !/^[a-f0-9]{64}$/.test(input.boundary))
    throw Error('Invalid schedule identity.');
  validateBehavior(d);
}
function validateBehavior(d: AutomationCreateInput) {
  if (
    d.activation.kind === 'provider-event' ||
    d.condition.kind !== 'always' ||
    d.action.kind !== 'agent-prompt' ||
    d.action.executionMode !== 'same-thread'
  )
    throw Error('Pilot only supports time activation, always condition, same-thread agent prompt.');
  if (
    (d.action.workflowTemplate && d.action.workflowTemplate !== 'direct') ||
    d.action.retrospectiveTarget ||
    d.action.retrospectiveDelayHours
  )
    throw Error('Unsupported automation workflow.');
  validateDeliveryPolicy(d);
}
function validateDeliveryPolicy(d: AutomationCreateInput) {
  if (
    d.delivery.platform !== 'local' ||
    !d.delivery.route.channelId ||
    d.policies.concurrency !== 'skip-if-running' ||
    !Number.isSafeInteger(d.policies.cooldownMs) ||
    d.policies.cooldownMs < 0
  )
    throw Error('Only local delivery and skip-if-running supported.');
  if (d.activation.kind === 'interval' && d.activation.intervalMs < 1000)
    throw Error('Pilot interval must be at least one second.');
}
function initial(d: AutomationCreateInput, at: Date) {
  const next = nextActivationAt(d.activation, at);
  return d.enabled ? (d.activation.kind === 'once' ? new Date(d.activation.runAt) : next) : null;
}
async function hasChannelBinding(c: PoolClient, threadId: string) {
  return Boolean((await c.query('SELECT 1 FROM platform_thread_bindings WHERE thread_id=$1', [threadId])).rowCount);
}
async function blockSchedule(c: PoolClient, row: DefinitionRow, at: Date, reason: string) {
  await c.query(
    'UPDATE pg_schedule_definitions SET next_at=NULL,last_evaluated_at=$2,blocked_reason=$3 WHERE id=$1',
    [row.id, at, reason],
  );
}
async function databaseNow(c: PoolClient): Promise<Date> {
  return (await c.query('SELECT clock_timestamp() AS now')).rows[0].now;
}
function destination(row: DefinitionRow) {
  return {
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    platform: row.definition_json.delivery.platform,
    route: row.definition_json.delivery.route,
  };
}
function slotId(row: DefinitionRow, at: Date) {
  return 'schedule:' + row.id + ':' + at.toISOString();
}
async function decide(c: PoolClient, row: DefinitionRow, at: Date): Promise<SlotRow['decision']> {
  const active = await c.query(
    `SELECT 1 FROM pg_schedule_slots p JOIN thread_submissions s ON s.id=p.submission_id
  WHERE p.definition_id=$1 AND s.status IN ('pending','dispatching','running','unknown') LIMIT 1`,
    [row.id],
  );
  if (active.rowCount) return 'skipped_action_running';
  if (
    row.last_triggered_at &&
    at.getTime() - row.last_triggered_at.getTime() < row.definition_json.policies.cooldownMs
  )
    return 'skipped_cooldown';
  return 'triggered';
}
export async function scheduleDeliveryForRun(
  c: PoolClient,
  runId: string,
  content: string,
): Promise<DeliveryIntent | undefined> {
  const row = (
    await c.query(
      `SELECT d.*,s.owner_run_id AS owner_id FROM pg_schedule_slots s JOIN pg_schedule_definitions d ON d.id=s.definition_id WHERE s.acp_run_id=$1`,
      [runId],
    )
  ).rows[0];
  if (!row) return undefined;
  return {
    ...destination(row),
    ownerRunId: row.owner_id,
    ownerKind: row.owner_kind,
    acpRunId: runId,
    content,
  };
}
function evaluation(row: SlotRow): AutomationEvaluation {
  const basic = {
    id: row.id,
    automationId: row.definition_id,
    activationKind: row.activation_kind as AutomationEvaluation['activationKind'],
    startedAt: row.evaluated_at.toISOString(),
    finishedAt: row.evaluated_at.toISOString(),
    status: 'finished' as const,
  };
  return row.decision === 'triggered'
    ? {
        ...basic,
        conditionOutcome: 'matched',
        triggerDecision: 'triggered',
        triggeredAt: row.slot_at.toISOString(),
      }
    : { ...basic, conditionOutcome: 'skipped', triggerDecision: row.decision };
}
function run(row: SlotRow): AutomationRun {
  const status: AutomationRun['status'] =
    row.status === 'completed'
      ? 'succeeded'
      : row.status === 'unknown'
        ? 'failed'
        : row.status === 'failed' || row.status === 'interrupted'
          ? 'failed'
          : row.status === 'running' || row.status === 'dispatching'
            ? 'running'
            : 'queued';
  return {
    id: row.owner_run_id!,
    automationId: row.definition_id,
    evaluationId: row.id,
    status,
    threadId: row.thread_id,
    acpRunId: row.acp_run_id ?? undefined,
    executionMode: 'same-thread',
    deliveryStatus: (row.delivery_status === 'sending'
      ? 'delivering'
      : row.delivery_status) as AutomationRun['deliveryStatus'],
    deliveryError: row.delivery_error ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.evaluated_at.toISOString(),
    startedAt: status === 'queued' ? undefined : row.run_started_at,
    finishedAt: status === 'succeeded' || status === 'failed' ? row.updated_at : undefined,
  };
}
export class PgScheduleStore {
  constructor(private readonly store: SchedulePort) {}
  async create(input: ScheduleInput) {
    validate(input);
    const digest = createHash('sha256').update(canonicalSubmissionJson(input)).digest('hex');
    return this.store.transaction(async (c) => {
      const prior = (
        await c.query<DefinitionRow>('SELECT * FROM pg_schedule_definitions WHERE id=$1', [input.id])
      ).rows[0];
      if (prior) {
        if (prior.digest !== digest) throw Error('Schedule identity conflict.');
        return definition(prior);
      }
      if (
        !(
          await c.query('SELECT 1 FROM threads WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [
            input.threadId,
            input.definition.workspaceId,
          ])
        ).rowCount
      )
        throw Error('Schedule workspace/thread mismatch.');
      const nativeBlock=await nativeBoundaryBlock(c,input.threadId);
      if(nativeBlock)throw Error(nativeBoundaryMessage(nativeBlock));
      if (await hasChannelBinding(c, input.threadId)) throw Error('Dedicated channel thread cannot be scheduled.');
      const at = await databaseNow(c),
        next = initial(input.definition, at);
      await c.query(
        'INSERT INTO pg_schedule_definitions(id,workspace_id,thread_id,owner_kind,boundary,definition_json,digest,next_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING',
        [
          input.id,
          input.definition.workspaceId,
          input.threadId,
          input.ownerKind,
          input.boundary,
          JSON.stringify(input.definition),
          digest,
          next,
        ],
      );
      const row = (
        await c.query<DefinitionRow>('SELECT * FROM pg_schedule_definitions WHERE id=$1', [input.id])
      ).rows[0];
      if (row.digest !== digest) throw Error('Schedule identity conflict.');
      return definition(row);
    });
  }
  async activateDue(workspaceId: string, boundary: string) {
    return this.store.transaction(async (c) => {
      const row = (
        await c.query<DefinitionRow>(
          'SELECT * FROM pg_schedule_definitions WHERE workspace_id=$1 AND boundary=$2 AND next_at<=clock_timestamp() ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED',
          [workspaceId, boundary],
        )
      ).rows[0];
      if (!row || !row.next_at) return undefined;
      const at = await databaseNow(c);
      // Serialize with channel provisioning, including legacy v8 conflicts.
      await c.query('SELECT 1 FROM threads WHERE id=$1 FOR UPDATE', [row.thread_id]);
      const nativeBlock=await nativeBoundaryBlock(c,row.thread_id);
      if(nativeBlock){await blockSchedule(c,row,at,nativeBoundaryMessage(nativeBlock));return undefined;}
      if (await hasChannelBinding(c, row.thread_id)) {
        await blockSchedule(c, row, at, 'Dedicated channel thread cannot be scheduled.');
        return undefined;
      }
      const activation = row.definition_json.activation;
      const slot =
        missedActivationAt(activation, new Date(row.next_at.getTime() - 1).toISOString(), at) ?? row.next_at;
      const existing = await c.query('SELECT 1 FROM thread_submissions WHERE thread_id=$1 AND request_id=$2', [row.thread_id, slotId(row, slot)]);
      if (existing.rowCount||await compatibilityRequestExists(c,row.thread_id,'message',slotId(row,slot))) {
        await blockSchedule(c, row, at, 'Schedule request identity already exists; explicit reconciliation required.');
        return undefined;
      }
      const next = nextActivationAt(activation, at);
      const decision = await decide(c, row, at),
        evaluationId = 'evaluation:' + randomUUID(),
        owner = decision === 'triggered' ? 'owner:' + randomUUID() : null;
      const admission = decision === 'triggered' ? await this.admitSlot(c, row, slot) : undefined;
      const result = (
        await c.query<SlotRow>(
          'INSERT INTO pg_schedule_slots(id,definition_id,slot_at,evaluated_at,decision,owner_run_id,submission_id,acp_run_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
          [evaluationId, row.id, slot, at, decision, owner, admission?.id ?? null, admission?.runId ?? null],
        )
      ).rows[0];
      await c.query(
        "UPDATE pg_schedule_definitions SET next_at=$2,last_evaluated_at=$3,last_triggered_at=CASE WHEN $4='triggered' THEN $3 ELSE last_triggered_at END WHERE id=$1",
        [row.id, next, at, decision],
      );
      return { ...result, activation_kind: activation.kind };
    });
  }
  private async admitSlot(c: PoolClient, row: DefinitionRow, slot: Date) {
    const admitted = await this.store.admitIn(c, {
      threadId: row.thread_id,
      requestId: slotId(row, slot),
      prompt: row.definition_json.action.promptTemplate,
      boundaryFingerprint: row.boundary,
    });
    if (admitted.deduplicated) throw Error('Existing request conflicts with new schedule slot.');
    await c.query('INSERT INTO execution_delivery_destinations VALUES($1,$2)', [
      admitted.submission.runId,
      JSON.stringify(destination(row)),
    ]);
    return admitted.submission;
  }
  list(workspaceId: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query<DefinitionRow>(
            'SELECT * FROM pg_schedule_definitions WHERE workspace_id=$1 ORDER BY created_at,id',
            [workspaceId],
          )
        ).rows.map(definition),
      'snapshot',
    );
  }
  private readSlots(workspaceId: string, id: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query<SlotRow>(
            `SELECT p.*, d.definition_json->'activation'->>'kind' AS activation_kind, s.status,s.error,s.updated_at,r.started_at AS run_started_at,d.thread_id,o.status AS delivery_status,o.error AS delivery_error
   FROM pg_schedule_slots p JOIN pg_schedule_definitions d ON d.id=p.definition_id LEFT JOIN thread_submissions s ON s.id=p.submission_id LEFT JOIN runs r ON r.id=p.acp_run_id LEFT JOIN delivery_outbox o ON o.acp_run_id=p.acp_run_id
   WHERE d.workspace_id=$1 AND d.id=$2 ORDER BY slot_at DESC LIMIT 100`,
            [workspaceId, id],
          )
        ).rows,
      'snapshot',
    );
  }
  async evaluations(workspaceId: string, id: string) {
    return (await this.readSlots(workspaceId, id)).map(evaluation);
  }
  async runs(workspaceId: string, id: string) {
    return (await this.readSlots(workspaceId, id)).filter((r) => r.acp_run_id).map(run);
  }
  deliveries(workspaceId: string, id: string): Promise<DeliveryRecord[]> {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT o.* FROM delivery_outbox o JOIN pg_schedule_slots s ON s.acp_run_id=o.acp_run_id JOIN pg_schedule_definitions d ON d.id=s.definition_id WHERE d.workspace_id=$1 AND d.id=$2 ORDER BY o.created_at DESC',
            [workspaceId, id],
          )
        ).rows.map(projectDelivery),
      'snapshot',
    );
  }
  pendingLocal(workspaceId: string): Promise<string[]> {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            "SELECT o.id FROM delivery_outbox o JOIN pg_schedule_slots s ON s.acp_run_id=o.acp_run_id JOIN pg_schedule_definitions d ON d.id=s.definition_id WHERE d.workspace_id=$1 AND o.status='pending' AND o.intent_json->>'platform'='local' ORDER BY o.created_at LIMIT 16",
            [workspaceId],
          )
        ).rows.map((r) => r.id),
      'snapshot',
    );
  }
}
