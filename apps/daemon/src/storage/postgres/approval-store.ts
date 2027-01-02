import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  ApprovalRequest,
  ApprovalRequestCreateInput,
  ApprovalRequestResolveInput,
} from '@cc/superai-contracts';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import { redactSecrets } from '../../acp/store/utils.js';
import { bumpEffectRevision as bump, type PgEffectsPort, type EffectClaim } from './effects-port.js';
const now = () => new Date().toISOString();
const clean = (x: string) => redactSecrets(x).slice(0, 8000);
export function projectApproval(row: any): ApprovalRequest {
  return {
    ...row.request_json,
    approvalId: row.id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: new Date(row.expires_at).toISOString(),
    resolvedBy: row.resolved_by ?? undefined,
    resolution: row.resolution ?? undefined,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

async function audit(c: PoolClient, id: string, action: string, actor: string, reason: string, ts: string) {
  await c.query(
    'INSERT INTO audit_events(id,approval_id,action,actor,reason,created_at) VALUES($1,$2,$3,$4,$5,$6)',
    ['audit:' + randomUUID(), id, action, clean(actor), clean(reason), ts],
  );
}
async function expire(c: PoolClient, where: string, value: string) {
  const ts = now();
  const rows = (
    await c.query(
      `UPDATE approval_requests SET status='expired',resolved_by='core',resolution='Run no longer holds its approval boundary.',resolved_at=$2,updated_at=$2 WHERE ${where}=$1 AND status='pending' RETURNING *`,
      [value, ts],
    )
  ).rows;
  for (const row of rows) {
    await audit(c, row.id, 'expired', 'core', row.resolution, ts);
    await bump(c, row.thread_id);
  }
  return rows;
}
/** Used within the Core terminal/requeue transaction, while the thread row is locked. */
export async function expireRunApprovals(c: PoolClient, runId: string) {
  await expire(c, 'run_id', runId);
}
function requestDto(input: ApprovalRequestCreateInput) {
  const { workspaceId, threadId, runId, taskId, kind, riskLevel } = input;
  return {
    workspaceId,
    threadId,
    runId,
    taskId,
    kind,
    riskLevel,
    deviceId: input.deviceId || 'local',
    title: clean(input.title),
    description: clean(input.description),
    requestedAction: clean(input.requestedAction),
    command: input.command ? clean(input.command) : undefined,
    requestedBy: clean(input.requestedBy || 'agent'),
    scopes: input.scopes ?? [],
    options: (input.options ?? []).map((o) => ({
      optionId: clean(o.optionId),
      label: clean(o.label),
      action: clean(o.action),
    })),
  };
}
function validate(input: ApprovalRequestCreateInput, requestKey: string) {
  if (
    !requestKey.trim() ||
    requestKey.length > 512 ||
    !input.title.trim() ||
    !input.description.trim() ||
    !input.requestedAction.trim()
  )
    throw Error('Invalid approval request.');
  if (!input.expiresAt || !Number.isFinite(Date.parse(input.expiresAt)))
    throw Error('Explicit approval expiry required.');
  const allowedRisks = ['low', 'medium', 'high'];
  if (!allowedRisks.includes(input.riskLevel)) throw Error('Invalid approval risk.');
}
async function checkClaim(c: PoolClient, claim: EffectClaim, input: ApprovalRequestCreateInput) {
  await c.query('SELECT id FROM threads WHERE id=$1 FOR UPDATE', [claim.submission.threadId]);
  const binding = (
    await c.query(
      `SELECT s.*,s.lease_until>clock_timestamp() AS valid,t.workspace_id FROM thread_submissions s
    JOIN threads t ON t.id=s.thread_id WHERE s.id=$1 AND s.thread_id=$2`,
      [claim.submission.id, claim.submission.threadId],
    )
  ).rows[0];
  if (
    !binding ||
    binding.status !== 'running' ||
    !binding.valid ||
    binding.claim_token !== claim.token ||
    binding.claim_epoch !== claim.epoch
  )
    throw Error('Approval claim fenced.');
  if (
    binding.workspace_id !== input.workspaceId ||
    binding.thread_id !== input.threadId ||
    binding.run_id !== input.runId ||
    binding.task_id !== input.taskId
  )
    throw Error('Approval binding mismatch.');
}
export class PgApprovalStore {
  constructor(private readonly store: PgEffectsPort) {}
  async request(claim: EffectClaim, key: string, input: ApprovalRequestCreateInput) {
    validate(input, key);
    const dto = requestDto(input);
    const digest = createHash('sha256').update(canonicalSubmissionJson(input)).digest('hex');
    return this.store.transaction(async (c) => {
      await checkClaim(c, claim, input);
      const prior = (
        await c.query(
          'SELECT * FROM approval_requests WHERE submission_id=$1 AND claim_epoch=$2 AND request_key=$3',
          [claim.submission.id, claim.epoch, key],
        )
      ).rows[0];
      if (prior) {
        if (prior.digest !== digest) throw Error('Approval request conflict.');
        return projectApproval(prior);
      }
      const ts = now();
      const row = (
        await c.query(
          `INSERT INTO approval_requests(id,workspace_id,thread_id,run_id,task_id,submission_id,claim_epoch,request_key,digest,request_json,status,expires_at,created_at,updated_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$12 WHERE $11::timestamptz>clock_timestamp() AND $11::timestamptz<clock_timestamp()+interval '24 hours' RETURNING *`,
          [
            'approval:' + randomUUID(),
            dto.workspaceId,
            dto.threadId,
            dto.runId,
            dto.taskId,
            claim.submission.id,
            claim.epoch,
            key,
            digest,
            JSON.stringify(dto),
            input.expiresAt,
            ts,
          ],
        )
      ).rows[0];
      if (!row) throw Error('Approval expiry must be in the next 24 hours.');
      await audit(c, row.id, 'requested', dto.requestedBy, dto.title, ts);
      // Keep the existing task association in the same transaction.
      await c.query(
        'UPDATE agent_tasks SET approval_ids_json=(approval_ids_json::jsonb || jsonb_build_array($2::text))::text WHERE id=$1',
        [row.task_id, row.id],
      );
      await bump(c, row.thread_id);
      return projectApproval(row);
    });
  }
  async resolve(id: string, workspaceId: string, input: ApprovalRequestResolveInput) {
    if (!['approved', 'rejected', 'cancelled'].includes(input.status) || !input.resolvedBy?.trim())
      throw Error('Explicit approval decision and actor required.');
    return this.store.transaction(async (c) => {
      const first = (
        await c.query('SELECT thread_id FROM approval_requests WHERE id=$1 AND workspace_id=$2', [
          id,
          workspaceId,
        ])
      ).rows[0];
      if (!first) throw Error('Approval not found.');
      await c.query('SELECT id FROM threads WHERE id=$1 FOR UPDATE', [first.thread_id]);
      const row = (
        await c.query(
          `SELECT a.*, a.expires_at>clock_timestamp() AND s.status='running' AND s.claim_epoch=a.claim_epoch AND s.lease_until>clock_timestamp() AS actionable
        FROM approval_requests a JOIN thread_submissions s ON s.id=a.submission_id WHERE a.id=$1 FOR UPDATE OF a`,
          [id],
        )
      ).rows[0];
      if (row.status !== 'pending') throw Error('Approval is no longer pending.');
      if (!row.actionable) return projectApproval((await expire(c, 'id', id))[0]);
      const ts = now();
      const result = (
        await c.query(
          `UPDATE approval_requests SET status=$2,resolved_by=$3,resolution=$4,resolved_at=$5,updated_at=$5
        WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() AND EXISTS(SELECT 1 FROM thread_submissions s WHERE s.id=approval_requests.submission_id AND s.claim_epoch=approval_requests.claim_epoch AND s.status='running' AND s.lease_until>clock_timestamp()) RETURNING *`,
          [id, input.status, clean(input.resolvedBy!), clean(input.resolution || input.status), ts],
        )
      ).rows[0];
      if (!result) return projectApproval((await expire(c, 'id', id))[0]);
      await audit(c, id, input.status, result.resolved_by, result.resolution, ts);
      await bump(c, row.thread_id);
      return projectApproval(result);
    });
  }
  get(id: string) {
    return this.store.transaction(async (c) => {
      const r = (await c.query('SELECT * FROM approval_requests WHERE id=$1', [id])).rows[0];
      return r ? projectApproval(r) : undefined;
    }, 'snapshot');
  }
  audits(id: string) {
    return this.store.transaction(
      async (c) =>
        (
          await c.query(
            'SELECT action,actor,reason,created_at FROM audit_events WHERE approval_id=$1 ORDER BY created_at,id',
            [id],
          )
        ).rows,
      'snapshot',
    );
  }
}
