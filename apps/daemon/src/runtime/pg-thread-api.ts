import { randomUUID } from 'node:crypto';
import type {
  ThreadDetail,
  ThreadSummary,
  ThreadGetOptions,
  ThreadExecutionSnapshot,
  ThreadSubmissionResponse,
  RunSummary,
} from '@cc/superai-contracts';
import type { DurableConfig } from '../agents/pi-durable/protocol.js';
import { PgPiExecutionPilot, pilotBoundary } from '../storage/postgres/pi-execution-pilot.js';
import type { PgThreadRow } from '../storage/postgres/execution-store.js';
import { RequestValidationError } from './request-validation.js';

export class PgPilotNotFound extends Error {}
const active = (status: string) => ['queued', 'running', 'awaiting_input'].includes(status);
function summary(row: PgThreadRow, runId = row.run_id || undefined): ThreadSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    live: !!runId,
    runId,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    historyCount: row.history_count,
    excerpt: row.excerpt,
    bridgeSessionKey: row.bridge_session_key,
    agentType: row.agent_type,
    agentMode: row.agent_mode,
  };
}
type PgSnapshot = Awaited<ReturnType<PgPiExecutionPilot['store']['snapshot']>>;
function runsOf(snapshot: PgSnapshot): RunSummary[] {
  return snapshot.runs.map((r) => ({
    id: r.id,
    threadId: r.thread_id,
    status: r.status,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
  }));
}
function detail(snapshot: PgSnapshot): ThreadDetail {
  const messages = snapshot.messages.map((m) => ({
    id: m.id,
    role: m.role as ThreadDetail['messages'][number]['role'],
    content: m.content,
    timestamp: m.timestamp,
    kind: m.kind as ThreadDetail['messages'][number]['kind'],
    seq: Number(m.seq),
  }));
  return {
    ...summary(snapshot.thread, runsOf(snapshot).find((r) => active(r.status))?.id),
    messages,
    selectedKnowledgeBaseIds: [],
    pendingPermissionRequest: null,
    hasMore: snapshot.hasMore,
    firstSeq: messages[0]?.seq,
    lastSeq: messages.at(-1)?.seq,
  };
}
/** Async contract adapter. All durable reads and admission use the isolated PG pair. */
export class PgThreadApi {
  private readonly epoch = randomUUID();
  constructor(
    private readonly pilot: PgPiExecutionPilot,
    private readonly config: DurableConfig,
    private readonly includeScheduled = false,
    private readonly includeChannel = false,
    private readonly includeMonitor = false,
  ) {}
  private scope(workspaceId: string) {
    if (workspaceId !== this.config.workspaceId) throw new PgPilotNotFound('Workspace not found.');
  }
  async listThreads(workspaceId: string) {
    this.scope(workspaceId);
    return (await this.pilot.store.listThreads(workspaceId)).map((r) => summary(r));
  }
  async createThread(workspaceId: string, title?: string) {
    this.scope(workspaceId);
    if (title && title.length > 256) throw new RequestValidationError('Title too long.');
    const thread = await this.pilot.createThread(workspaceId, title?.trim() || 'New conversation');
    return this.getThread(thread.id);
  }
  private async read(threadId: string, opts?: ThreadGetOptions) {
    if (!(await this.pilot.store.ownsThread(threadId, this.config.workspaceId)))
      throw new PgPilotNotFound('Thread not found.');
    return this.pilot.store.snapshot(threadId, opts?.limit ?? 200, opts?.beforeSeq);
  }
  async getThread(threadId: string, opts?: ThreadGetOptions) {
    return detail(await this.read(threadId, opts));
  }
  async sendThreadMessage(
    threadId: string,
    content: string,
    options?: { requestId?: string },
  ): Promise<ThreadSubmissionResponse> {
    if (
      !options?.requestId?.trim() ||
      options.requestId.length > 512 ||
      options.requestId.startsWith('schedule:') ||
      options.requestId.startsWith('channel:') ||
      options.requestId.startsWith('monitor:') ||
      !content.trim() ||
      content.length > 1000000
    )
      throw new RequestValidationError('A stable requestId and nonempty bounded content are required.');
    if (!(await this.pilot.store.ownsThread(threadId, this.config.workspaceId)))
      throw new PgPilotNotFound('Thread not found.');
    const admitted = await this.pilot.admit(threadId, options.requestId, content, this.config);
    const s = admitted.submission;
    return {
      runId: s.runId,
      submissionId: s.id,
      status: s.status as ThreadSubmissionResponse['status'],
      deduplicated: admitted.deduplicated,
    };
  }
  async snapshot(threadId: string, opts?: ThreadGetOptions): Promise<ThreadExecutionSnapshot> {
    const snap = await this.read(threadId, opts);
    const thread = detail(snap);
    if (snap.partial)
      thread.messages.push({
        id: snap.partial.message_id,
        role: 'assistant',
        content: snap.partial.content,
        timestamp: snap.partial.updated_at,
        kind: 'progress',
        bridgeKind: 'assistant',
      });
    return {
      schemaVersion: 1,
      threadId,
      runtimeEpoch: this.epoch,
      revision: Number(snap.revision),
      thread,
      runs: runsOf(snap),
      submissions: snap.submissions.map((s) => ({
        submissionId: s.id,
        runId: s.runId,
        status: s.status,
        runtimeType: 'pi-durable',
        error: s.error,
      })),
      permissions: snap.approvals.map((a) => ({
        approvalId: a.approvalId,
        runId: a.runId,
        title: a.title,
        status: a.status,
        actionable: false,
      })),
      deliveries: snap.deliveries.map((d) => ({
        id: d.id,
        ownerRunId: d.ownerRunId,
        acpRunId: d.acpRunId,
        status: d.status,
        error: d.error,
      })),
      usage: snap.usage,
      capabilities: {
        historyResume: true,
        executionResume: false,
        toolReplaySafe: false,
      },
    };
  }
  async dispatchNext() {
    const next = await this.pilot.store.nextPending(
      this.config.workspaceId,
      pilotBoundary(this.config),
      this.includeScheduled,
      this.includeChannel,
      this.includeMonitor,
    );
    if (next) await this.pilot.run(next.threadId, next.requestId, next.prompt, this.config);
  }
}
