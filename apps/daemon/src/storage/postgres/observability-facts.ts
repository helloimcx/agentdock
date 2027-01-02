import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DurableMetering, DurableModelUsage } from '../../agents/pi-durable/protocol.js';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';

const attempt = (runId: string, epoch: string) => 'trace:' + runId + ':' + epoch;
export async function beginMetering(c: PoolClient, runId: string, threadId: string, epoch: string) {
  await c.query(
    `INSERT INTO pg_run_metering(run_id,workspace_id,tariff_id,provider_id,model_id,status)
    SELECT $1,t.workspace_id,p.id,r.provider_id,m.model,'pending' FROM threads t
    LEFT JOIN runtime_config r ON r.workspace_id=t.workspace_id
    LEFT JOIN model_providers m ON m.id=r.provider_id AND m.revision=r.provider_revision
    LEFT JOIN pg_metering_tariffs p ON p.workspace_id=t.workspace_id AND p.provider_id=r.provider_id AND p.provider_revision=r.provider_revision
    WHERE t.id=$2 ON CONFLICT(run_id) DO NOTHING`,
    [runId, threadId],
  );
  await c.query(
    "INSERT INTO run_spans(id,run_id,kind,name,status,started_at) VALUES($1,$2,'plan','Pi Durable dispatch','running',clock_timestamp())",
    [attempt(runId, epoch), runId],
  );
}
export async function endAttempt(
  c: PoolClient,
  runId: string,
  epoch: string,
  status: 'completed' | 'failed',
) {
  await c.query(
    "UPDATE run_spans SET status=$3,ended_at=clock_timestamp(),duration_ms=GREATEST(0,EXTRACT(EPOCH FROM clock_timestamp()-started_at)*1000)::bigint WHERE id=$1 AND run_id=$2 AND status='running'",
    [attempt(runId, epoch), runId, status],
  );
}
function validUsage(u: DurableModelUsage['usage']) {
  if (!u) return false;
  const vals = [u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens];
  return (
    vals.every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000) &&
    u.totalTokens > 0 &&
    u.totalTokens === u.input + u.output + u.cacheRead + u.cacheWrite
  );
}
function boundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}
function sanitize(m: DurableMetering | undefined) {
  if (!m || !boundedId(m.submissionId) || !Array.isArray(m.entries) || m.entries.length > 1000)
    return undefined;
  const seen = new Set<string>(),
    entries: DurableModelUsage[] = [];
  for (const e of m.entries) {
    if (!e || !boundedId(e.entryId) || seen.has(e.entryId)) return undefined;
    seen.add(e.entryId);
    entries.push({
      entryId: e.entryId,
      modelId: typeof e.modelId === 'string' && e.modelId.length <= 256 ? e.modelId : undefined,
      usage: validUsage(e.usage) ? e.usage : null,
    });
  }
  return { submissionId: m.submissionId, complete: m.complete === true, entries };
}
function totals(entries: DurableModelUsage[]) {
  return entries.reduce(
    (s, e) =>
      e.usage
        ? {
            input: s.input + e.usage.input,
            output: s.output + e.usage.output,
            read: s.read + e.usage.cacheRead,
            write: s.write + e.usage.cacheWrite,
            total: s.total + e.usage.totalTokens,
            known: s.known + 1,
          }
        : s,
    { input: 0, output: 0, read: 0, write: 0, total: 0, known: 0 },
  );
}
async function appendModelSpans(c: PoolClient, runId: string, epoch: string, entries: DurableModelUsage[]) {
  for (const e of entries)
    await c.query(
      `INSERT INTO run_spans(id,run_id,parent_span_id,kind,name,status,started_at,usage_json,output_json)
    VALUES($1,$2,$3,'model_call','Durable model entry','completed',clock_timestamp(),$4,$5)`,
      [
        'entry:' + runId + ':' + e.entryId,
        runId,
        attempt(runId, epoch),
        e.usage
          ? JSON.stringify({
              inputTokens: e.usage.input,
              outputTokens: e.usage.output,
              cacheTokens: e.usage.cacheRead + e.usage.cacheWrite,
              totalTokens: e.usage.totalTokens,
            })
          : null,
        JSON.stringify({
          entryId: e.entryId,
          modelId: e.modelId,
          timing: 'observed_at',
          usageKnown: !!e.usage,
        }),
      ],
    );
}
interface CostFacts {
  runId: string;
  threadId: string;
  meter: any;
  m: ReturnType<typeof sanitize>;
  entries: DurableModelUsage[];
  s: ReturnType<typeof totals>;
  known: boolean;
  status: string;
}
async function recordCostIn(
  c: PoolClient,
  { runId, threadId, meter, m, entries, s, known, status }: CostFacts,
) {
  // Only a fully covered, matching-model, explicitly priced transcript may have an estimated monetary cost.
  const price =
    known && meter.model_id && entries.every((e) => e.modelId === meter.model_id) ? meter.tariff_id : null;
  const origin = (
    await c.query(
      `SELECT
    (SELECT d.owner_kind FROM pg_schedule_slots s JOIN pg_schedule_definitions d ON d.id=s.definition_id WHERE s.acp_run_id=$1) AS schedule_kind,
    (SELECT e.id FROM automation_monitor_runs e WHERE e.acp_run_id=$1) AS monitor_event,
    (SELECT m.chat_id FROM channel_message_admissions m JOIN thread_submissions s ON s.id=m.submission_id WHERE s.run_id=$1) AS chat_id`,
      [runId],
    )
  ).rows[0];
  const source = origin.monitor_event
    ? 'monitor'
    : origin.chat_id
      ? 'external'
      : origin.schedule_kind === 'scheduler'
        ? 'cron'
        : origin.schedule_kind === 'automation'
          ? 'automation'
          : 'manual';
  await c.query(
    `INSERT INTO cost_events(id,workspace_id,thread_id,run_id,agent_type,provider_id,model_id,source_kind,source_id,channel_id,tokens_in,tokens_out,tokens_cache,tokens_total,usage_status,cost_usd)
    SELECT $1,$2,$3,$4,'pi-durable',$5,$6,$16,$7,$17,$8,$9,$10,$11,$12,
    (SELECT ($8::bigint*input_rate+$9::bigint*output_rate+$13::numeric*cache_read_rate+$14::numeric*cache_write_rate)/1000000 FROM pg_metering_tariffs WHERE id=$15)
    `,
    [
      'cost:' + runId,
      meter.workspace_id,
      threadId,
      runId,
      meter.provider_id,
      meter.model_id,
      m?.submissionId ?? null,
      s.input,
      s.output,
      s.read + s.write,
      s.total,
      status,
      s.read,
      s.write,
      price,
      source,
      origin.chat_id,
    ],
  );
}
export async function finalizeMetering(
  c: PoolClient,
  runId: string,
  threadId: string,
  epoch: string,
  raw?: DurableMetering,
) {
  const m = sanitize(raw),
    meter = (await c.query('SELECT * FROM pg_run_metering WHERE run_id=$1 FOR UPDATE', [runId])).rows[0];
  if (!meter) return; // pre-v7 historical running work: no fabricated meter.
  const entries = m?.entries ?? [],
    s = totals(entries);
  const known = m?.complete && s.known === entries.length && entries.length > 0;
  const status = known ? 'known' : s.known ? 'partial' : 'unknown';
  const digest = createHash('sha256')
    .update(canonicalSubmissionJson(m ?? null))
    .digest('hex');
  if (meter.status !== 'pending') {
    if (meter.digest !== digest) throw Error('Metering replay conflicts.');
    return;
  }
  await endAttempt(c, runId, epoch, 'completed');
  await appendModelSpans(c, runId, epoch, entries);
  await recordCostIn(c, { runId, threadId, meter, m, entries, s, known: !!known, status });
  await c.query('UPDATE pg_run_metering SET durable_submission_id=$2,digest=$3,status=$4 WHERE run_id=$1', [
    runId,
    m?.submissionId ?? null,
    digest,
    status,
  ]);
}
export async function markMeteringUnknown(c: PoolClient, runId: string, epoch: string) {
  await endAttempt(c, runId, epoch, 'failed');
  await c.query("UPDATE pg_run_metering SET status='unknown' WHERE run_id=$1 AND status='pending'", [runId]);
}
