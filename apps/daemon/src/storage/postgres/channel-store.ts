import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalSubmissionJson, SubmissionConflictError } from '../../acp/store/submission-store.js';
import { channelDestination } from './channel-delivery-intent.js';
import type { PgExecutionStore } from './execution-store.js';
import { nativeBoundaryBlock, nativeBoundaryMessage } from './native-admission-boundary.js';

interface Route {
  instanceId: string;
  chatId: string;
  userId: string;
}
type Event = Route & { messageId: string; text: string };
type Receipt =
  | { kind: 'message'; submissionId: string; runId: string; deduplicated: boolean }
  | { kind: 'blocked-command'; deduplicated: boolean };
function identifier(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9:_-]{1,256}$/.test(value))
    throw Error('Invalid channel identity.');
}
function key(parts: string[]) {
  return createHash('sha256').update(canonicalSubmissionJson(parts)).digest('hex');
}
export class PgChannelStore {
  constructor(
    private readonly store: PgExecutionStore,
    private readonly workspaceId: string,
  ) {
    identifier(workspaceId);
  }
  private scope(route: Route) {
    identifier(route.instanceId);
    identifier(route.chatId);
    identifier(route.userId);
    return [this.workspaceId, route.instanceId, route.chatId, route.userId];
  }
  requestPairing(route: Route, ttlSeconds = 300) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 600)
      throw Error('Invalid pairing TTL.');
    const scope = this.scope(route);
    return this.store.transaction(async (c) => {
      const code = randomUUID();
      await c.query(
        "INSERT INTO platform_pairings(code,workspace_id,instance_id,chat_id,platform_user_id,status,expires_at) VALUES($1,$2,$3,$4,$5,'pending',clock_timestamp()+($6::int*interval '1 second'))",
        [code, ...scope, ttlSeconds],
      );
      return code;
    });
  }
  /** Local administrative approval, never called from a channel event. */
  async approvePairing(code: string) {
    const approved = await this.store.transaction(async (c) => {
      const r = await c.query(
        "UPDATE platform_pairings SET status='approved' WHERE code=$1 AND workspace_id=$2 AND status='pending' AND expires_at>clock_timestamp() RETURNING *",
        [code, this.workspaceId],
      );
      if (!r.rowCount) {
        await c.query(
          "UPDATE platform_pairings SET status='expired' WHERE code=$1 AND workspace_id=$2 AND status='pending' AND expires_at<=clock_timestamp()",
          [code, this.workspaceId],
        );
        return false;
      }
      const p = r.rows[0];
      await c.query(
        'INSERT INTO platform_users(workspace_id,instance_id,chat_id,platform_user_id,pairing_code) VALUES($1,$2,$3,$4,$5)',
        [this.workspaceId, p.instance_id, p.chat_id, p.platform_user_id, code],
      );
      return true;
    });
    if (!approved) throw Error('Pairing not eligible.');
  }
  bind(route: Route, threadId: string) {
    const scope = this.scope(route);
    return this.store.transaction(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,6))', [
        key(scope.slice(0, 3)),
      ]);
      if (
        (
          await c.query(
            'SELECT 1 FROM platform_thread_bindings WHERE workspace_id=$1 AND instance_id=$2 AND chat_id=$3 LIMIT 1',
            scope.slice(0, 3),
          )
        ).rowCount
      )
        throw Error('Private channel chat already bound.');
      const r = await c.query(
        "SELECT 1 FROM threads WHERE id=$1 AND workspace_id=$2 AND agent_type='pi-durable' FOR UPDATE",
        [threadId, this.workspaceId],
      );
      if (!r.rowCount) throw Error('Channel thread not found.');
      const nativeBlock=await nativeBoundaryBlock(c,threadId);
      if(nativeBlock)throw Error(nativeBoundaryMessage(nativeBlock));
      if (
        (await c.query('SELECT 1 FROM automation_monitors WHERE thread_id=$1 LIMIT 1', [threadId])).rowCount
      )
        throw Error('Monitor thread cannot bind a channel.');
      if ((await c.query('SELECT 1 FROM pg_schedule_definitions WHERE thread_id=$1 LIMIT 1', [threadId])).rowCount)
        throw Error('Scheduled thread cannot bind a channel.');
      // A dedicated thread cannot already contain unrelated messages.
      if (
        (
          await c.query(
            'SELECT 1 FROM messages WHERE thread_id=$1 UNION ALL SELECT 1 FROM runs WHERE thread_id=$1 LIMIT 1',
            [threadId],
          )
        ).rowCount
      )
        throw Error('Channel requires unused thread.');
      await c.query(
        'INSERT INTO platform_thread_bindings(workspace_id,instance_id,chat_id,platform_user_id,thread_id) VALUES($1,$2,$3,$4,$5)',
        [...scope, threadId],
      );
    });
  }
  private async binding(c: PoolClient, scope: string[]) {
    const r = await c.query(
      'SELECT b.thread_id,r.boundary FROM platform_thread_bindings b JOIN runtime_config r ON r.workspace_id=b.workspace_id JOIN threads t ON t.id=b.thread_id AND t.workspace_id=b.workspace_id WHERE b.workspace_id=$1 AND b.instance_id=$2 AND b.chat_id=$3 AND b.platform_user_id=$4 AND NOT EXISTS(SELECT 1 FROM platform_thread_bindings other WHERE other.workspace_id=b.workspace_id AND other.instance_id=b.instance_id AND other.chat_id=b.chat_id AND other.platform_user_id<>b.platform_user_id)',
      scope,
    );
    if (!r.rowCount) throw Error('Channel route not authorized.');
    return r.rows[0] as { thread_id: string; boundary: string };
  }
  /** Event and Core admission commit together. Message ID domain is bot instance, never thread. */
  async admit(event: Event): Promise<Receipt> {
    const scope = this.scope(event);
    identifier(event.messageId);
    if (!event.text.trim() || event.text.length > 1000000) throw Error('Invalid channel text.');
    const requestKey = 'channel:' + key([this.workspaceId, event.instanceId, event.messageId]);
    const digest = key([...scope, event.messageId, event.text]);
    return this.store.transaction(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,5))', [requestKey]);
      const binding = await this.binding(c, scope);
      const prior = await c.query(
        `SELECT m.digest,m.submission_id,s.run_id FROM channel_message_admissions m JOIN thread_submissions s ON s.id=m.submission_id WHERE m.request_key=$1
        UNION ALL SELECT digest,NULL,NULL FROM channel_command_admissions WHERE request_key=$1`,
        [requestKey],
      );
      if (prior.rowCount) {
        const p = prior.rows[0];
        if (p.digest !== digest) throw new SubmissionConflictError();
        return p.submission_id
          ? { kind: 'message', submissionId: p.submission_id, runId: p.run_id, deduplicated: true }
          : { kind: 'blocked-command', deduplicated: true };
      }
      const params = [requestKey, ...scope, event.messageId, digest];
      if (event.text.trimStart().startsWith('/')) {
        await c.query(
          "INSERT INTO channel_command_admissions(request_key,workspace_id,instance_id,chat_id,platform_user_id,message_id,digest,status) VALUES($1,$2,$3,$4,$5,$6,$7,'blocked')",
          params,
        );
        return { kind: 'blocked-command', deduplicated: false };
      }
      const result = await this.store.admitIn(c, {
        threadId: binding.thread_id,
        requestId: requestKey,
        prompt: event.text,
        boundaryFingerprint: binding.boundary,
      });
      if (result.deduplicated) throw Error('Channel receipt absent for existing submission.');
      const s = result.submission;
      await c.query(
        'INSERT INTO channel_message_admissions(request_key,workspace_id,instance_id,chat_id,platform_user_id,message_id,digest,submission_id,deliver_final) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true)',
        [...params, s.id],
      );
      await c.query('INSERT INTO execution_delivery_destinations VALUES($1,$2)', [
        s.runId,
        JSON.stringify(
          channelDestination(
            this.workspaceId,
            binding.thread_id,
            event.instanceId,
            event.chatId,
            event.userId,
          ),
        ),
      ]);
      return { kind: 'message', submissionId: s.id, runId: s.runId, deduplicated: false };
    });
  }
}
