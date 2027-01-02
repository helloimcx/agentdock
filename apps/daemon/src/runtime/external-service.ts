import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentTask,
  DesktopBridgeEvent,
  DesktopConnectConfig,
  DesktopProjectConfig,
  ExternalProject,
  ExternalProjectEnsureInput,
  ExternalRunCreateInput,
  ExternalRunCreateResponse,
  ExternalRunSnapshot,
  ExternalThread,
  RuntimeConfigState,
  ThreadDetail,
} from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';
import type { WorkspaceRouter } from '../router/workspace-router.js';
import type { ModelProviderAuthority } from '../storage/model-provider-authority.js';

export interface ExternalRunReplayFeedMessage {
  readonly id: string;
  readonly role?: 'user' | 'assistant' | 'system';
  readonly kind?: 'final' | 'progress' | 'system';
  readonly content: string;
  readonly bridgeKind?: DesktopBridgeEvent['bridgeKind'];
  readonly bridgeStatus?: DesktopBridgeEvent['bridgeStatus'];
  readonly timestamp: string;
}

export interface ExternalRunReplayFeed {
  readonly startedAtMs: number;
  readonly bridgeSessionKey?: string;
  readonly messages: readonly ExternalRunReplayFeedMessage[];
}

/** Single parse for the run-start cutoff, shared by the attach-time snapshot,
 *  the per-tick replay feed, and the OpenAI handler. NaN when the run never
 *  recorded a parseable start. */
export function runStartedAtMs(task: AgentTask | undefined): number {
  return Date.parse(task?.startedAt || task?.createdAt || '');
}

/** Shared shape for the connect-time snapshot replay and the per-tick feed
 *  poll, so both paths apply identical cutoff/role semantics. */
export function replayFeedFromSnapshot(snapshot: ExternalRunSnapshot): ExternalRunReplayFeed {
  return {
    startedAtMs: runStartedAtMs(snapshot.task),
    bridgeSessionKey: snapshot.thread?.bridgeSessionKey,
    messages: snapshot.thread?.messages || [],
  };
}

export interface ExternalServiceDeps {
  readRuntimeConfig: () => Promise<RuntimeConfigState>;
  saveRuntimeConfig: (config: DesktopConnectConfig) => Promise<RuntimeConfigState>;
  providerAuthority?:ModelProviderAuthority;
}

export class ExternalService {
  private readonly admissionLocks = new Map<string, Promise<unknown>>();
  constructor(
    private readonly store: LocalCoreAcpStore,
    private readonly workspaceRouter: WorkspaceRouter,
    private readonly deps: ExternalServiceDeps,
    private readonly userDataPath: string,
  ) {}

  async ensureProject(input: ExternalProjectEnsureInput): Promise<ExternalProject> {
    const userId = normalizeExternalId(input.user_id, 'user_id');
    const externalProjectId = normalizeExternalId(input.external_project_id, 'external_project_id');
    const agentType = normalizeExternalSegment(input.agent_type || 'pi', 'pi');
    const existing = this.store.getExternalProject(userId, externalProjectId);
    const provider = await this.resolveProvider(input.provider_id || existing?.providerId);
    const workspaceId = externalWorkspaceId(userId, externalProjectId);
    const workspacePath = this.projectBasePath(userId, externalProjectId);
    const displayName = String(input.display_name || externalProjectId).trim() || externalProjectId;
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 });

    const now = new Date().toISOString();
    const project = this.store.upsertExternalProject({
      userId,
      externalProjectId,
      workspaceId,
      workspacePath,
      displayName,
      agentType,
      providerId: provider.id,
      metadata: input.metadata || existing?.metadata || {},
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    await this.ensureWorkspaceConfig(project, input.model);
    this.store.upsertWorkspaceRegistryEntry({
      workspaceId: project.workspaceId,
      displayName: project.displayName,
      path: project.workspacePath,
      deviceId: 'external',
      defaultRuntimeId: project.agentType,
      health: { status: 'healthy', summary: 'External workspace is available.', issues: [], checkedAt: now },
      metadata: {
        ...(this.store.getWorkspaceRegistryEntry(project.workspaceId)?.metadata || {}),
        external: true,
        userId: project.userId,
        externalProjectId: project.externalProjectId,
      },
    });
    return project;
  }

  async createRun(input: ExternalRunCreateInput): Promise<ExternalRunCreateResponse> {
    if (!input.request_id) return this.admitRun(input);
    const key = JSON.stringify([input.user_id, input.external_project_id, input.external_thread_id, input.request_id]);
    const prior = this.admissionLocks.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => this.admitRun(input));
    this.admissionLocks.set(key, next);
    try { return await next; }
    finally { if (this.admissionLocks.get(key) === next) this.admissionLocks.delete(key); }
  }

  private async admitRun(input: ExternalRunCreateInput): Promise<ExternalRunCreateResponse> {
    if (!String(input.prompt || '').trim()) throw new Error('prompt is required.');
    const identity = externalSubmissionIdentity(input);
    const requestId = input.request_id ? `external:${createHash('sha256').update(JSON.stringify([input.user_id, input.external_project_id, input.external_thread_id, input.request_id])).digest('hex')}` : undefined;
    const externalThreadId = input.external_thread_id || (input.request_id ? `request:${input.request_id}` : undefined);
    const savedProject = this.store.getExternalProject(input.user_id, input.external_project_id);
    const savedThread = externalThreadId ? this.store.getExternalThread(input.user_id, input.external_project_id, externalThreadId) : undefined;
    if (requestId && savedProject && savedThread) {
      // Check the original caller intent before ensureProject can mutate provider/model configuration.
      const previous = this.store.submissions.lookup({ threadId: savedThread.threadId, requestId, identity });
      if (previous) {
        if (previous.status !== 'pending') return this.runResponse(savedProject, savedThread, previous.runId);
        return this.submitRun(savedProject, savedThread, input, requestId, identity);
      }
    }
    const project = await this.ensureProject(input);
    const thread = await this.ensureThread(project, { ...input, external_thread_id: externalThreadId });
    return this.submitRun(project, thread, input, requestId, identity);
  }

  private async submitRun(project: ExternalProject, thread: ExternalThread, input: ExternalRunCreateInput, requestId: string | undefined, identity: unknown) {
    const sent = await this.workspaceRouter.sendThreadMessage(thread.threadId, input.prompt, {
      requestId, submissionIdentity: identity,
      permissionMode: input.permission_mode,
      runtimeEnv: input.runtime_env,
    });
    return this.runResponse(project, thread, sent.runId);
  }

  private runResponse(project: ExternalProject, thread: ExternalThread, runId: string): ExternalRunCreateResponse {
    const task = this.store.getAgentTaskByRunId(runId);
    return { project, thread, workspace_id: project.workspaceId, thread_id: thread.threadId,
      run_id: runId, task_id: task?.taskId,
      events_url: `/api/local/v1/external/runs/${encodeURIComponent(runId)}/events` };
  }

  private resolveRunThread(runId: string): { task?: AgentTask; threadId: string } {
    const task = this.store.getAgentTaskByRunId(runId);
    const run = this.store.getRun(runId);
    return { task, threadId: task?.threadId || run?.thread_id || '' };
  }

  async getRunSnapshot(runId: string): Promise<ExternalRunSnapshot> {
    const { task, threadId } = this.resolveRunThread(runId);
    const thread = threadId
      ? await this.getRunThreadDetail(threadId, task).catch(() => undefined)
      : undefined;
    return {
      runId,
      task,
      thread,
    };
  }

  /** Run-scoped thread detail: hydrates O(run assistant messages) instead of
   *  the whole thread. Every snapshot consumer (external SSE attach replay,
   *  OpenAI streaming/non-streaming) filters to assistant rows at/after the
   *  run start, so this window is exact; hydrating a 16k-message whale thread
   *  per attach aborted the prod daemon at 90% heap (2026-11-19 10:48 death
   *  #8). Threads with no parseable run start keep a bounded newest window
   *  via the store default limit. */
  private async getRunThreadDetail(threadId: string, task: AgentTask | undefined): Promise<ThreadDetail> {
    const startedAtMs = runStartedAtMs(task);
    if (!Number.isFinite(startedAtMs)) {
      return this.workspaceRouter.getThread(threadId);
    }
    const [thread, runMessages] = await Promise.all([
      this.workspaceRouter.getThread(threadId, { limit: 1 }),
      this.workspaceRouter.listAssistantRunMessagesSince(threadId, new Date(startedAtMs).toISOString(), { includeToolCall: true }),
    ]);
    const { firstSeq: _windowFirstSeq, lastSeq: _windowLastSeq, ...threadMeta } = thread;
    return {
      ...threadMeta,
      messages: runMessages.map((message) => ({ ...message, role: 'assistant' as const })),
      hasMore: runMessages.length < threadMeta.historyCount,
    };
  }

  /** Polling feed for external-run SSE replay: O(run messages) per tick instead
   *  of a full ThreadDetail hydration (the OpenAI polling path made the same
   *  trade). startedAtMs keeps the snapshot cutoff semantics — NaN when the run
   *  has no parseable start, and callers skip replay in that case. `sinceIso`
   *  optionally advances the window to a caller-tracked high-water mark so
   *  steady-state ticks only read new messages; message ids already dedupe. */
  async getRunReplayFeed(runId: string, sinceIso?: string): Promise<ExternalRunReplayFeed> {
    const { task, threadId } = this.resolveRunThread(runId);
    const startedAtMs = runStartedAtMs(task);
    if (!threadId || !Number.isFinite(startedAtMs)) {
      return { startedAtMs: Number.NaN, bridgeSessionKey: undefined, messages: [] };
    }
    const cutoffIso = sinceIso ?? new Date(startedAtMs).toISOString();
    const bridgeSessionKey = this.workspaceRouter.getThreadSessionKey(threadId) || undefined;
    const messages = await this.workspaceRouter.listAssistantRunMessagesSince(threadId, cutoffIso);
    return { startedAtMs, bridgeSessionKey, messages };
  }

  async getRunStatus(runId: string): Promise<AgentTask | undefined> {
    return this.store.getAgentTaskByRunId(runId);
  }

  private async resolveProvider(providerId?: string) {
    const requested = String(providerId || '').trim();
    if (requested) {
      const provider=this.deps.providerAuthority?await this.deps.providerAuthority.get(requested):this.store.getModelProvider(requested);
      if (!provider) {
        throw new Error(`Provider not found: ${requested}`);
      }
      return provider;
    }
    const provider=(this.deps.providerAuthority?await this.deps.providerAuthority.list():this.store.listModelProviders())[0];
    if (!provider) {
      throw new Error('No model provider is configured. Create a provider before starting an external run.');
    }
    return provider;
  }

  private async ensureWorkspaceConfig(project: ExternalProject, model?: string) {
    const current = await this.readAndMigrateConfigFile();
    const config: DesktopConnectConfig = {
      ...(current.config || {}),
      projects: Array.isArray(current.config?.projects) ? [...current.config.projects] : [],
    };
    const existingIndex = config.projects!.findIndex((item) =>
      item?.workspace_id === project.workspaceId || item?.name === project.workspaceId
    );
    const existing = existingIndex >= 0 ? config.projects![existingIndex] : undefined;
    const defaultRuntimeImageId = Array.isArray(config.sandbox_runtime_images)
      ? config.sandbox_runtime_images.find((image) => image?.agent_type === project.agentType)?.id
      : undefined;
    const options = {
      ...(existing?.agent?.options || {}),
      work_dir: project.workspacePath,
      user_id: project.userId,
      provider_id: project.providerId,
      ...(model ? { model } : {}),
      sandbox: {
        ...(existing?.agent?.options?.sandbox || {}),
        enabled: true,
        ...(defaultRuntimeImageId ? { runtime_image_id: defaultRuntimeImageId } : {}),
        state_scope: 'project' as const,
        sandbox_lifecycle: 'per_thread' as const,
      },
    };
    const nextProject: DesktopProjectConfig = {
      workspace_id: project.workspaceId,
      name: project.workspaceId,
      agent: {
        ...(existing?.agent || {}),
        type: project.agentType,
        options,
      },
      platforms: Array.isArray(existing?.platforms) ? existing!.platforms : [],
      admin_from: existing?.admin_from,
      disabled_commands: existing?.disabled_commands,
    };
    if (existingIndex >= 0) {
      // External run creation calls this on every request; persisting the
      // identical project would also trigger refreshBindings + emitRuntime in
      // the controller save path, so keep repeats write-free.
      if (JSON.stringify(config.projects![existingIndex]) === JSON.stringify(nextProject)) {
        return;
      }
      config.projects![existingIndex] = nextProject;
    } else {
      config.projects!.push(nextProject);
    }
    await this.deps.saveRuntimeConfig(config);
  }

  private async ensureThread(project: ExternalProject, input: ExternalRunCreateInput): Promise<ExternalThread> {
    const externalThreadId = normalizeExternalId(input.external_thread_id || `thread-${randomUUID()}`, 'external_thread_id');
    const existing = this.store.getExternalThread(project.userId, project.externalProjectId, externalThreadId);
    if (existing) {
      const thread = await this.workspaceRouter.getThread(existing.threadId).catch(() => undefined);
      if (thread) {
        return existing;
      }
    }
    const workspacePath = this.threadWorkspacePath(project.userId, project.externalProjectId, externalThreadId);
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
    const title = String(input.title || externalThreadId).trim() || externalThreadId;
    const thread = await this.workspaceRouter.createThread(project.workspaceId, title);
    const now = new Date().toISOString();
    return this.store.upsertExternalThread({
      userId: project.userId,
      externalProjectId: project.externalProjectId,
      externalThreadId,
      workspaceId: project.workspaceId,
      threadId: thread.id,
      workspacePath,
      metadata: input.metadata || {},
      createdAt: now,
      updatedAt: now,
    });
  }

  private async readAndMigrateConfigFile(): Promise<RuntimeConfigState> {
    return this.deps.readRuntimeConfig();
  }

  private projectBasePath(userId: string, externalProjectId: string) {
    return join(
      this.workspaceRoot(),
      'users',
      normalizeExternalSegment(userId, 'user'),
      'projects',
      normalizeExternalSegment(externalProjectId, 'project'),
    );
  }

  private threadWorkspacePath(userId: string, externalProjectId: string, externalThreadId: string) {
    return join(
      this.projectBasePath(userId, externalProjectId),
      'threads',
      normalizeExternalSegment(externalThreadId, 'thread'),
      'workspace',
    );
  }

  private workspaceRoot() {
    return String(process.env.AGENTDOCK_EXTERNAL_WORKSPACE_ROOT || '').trim()
      || join(this.userDataPath, 'external-workspaces');
  }
}

function normalizeExternalId(value: string | undefined, label: string) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }
  return normalized;
}

function normalizeExternalSegment(value: string | undefined, fallback: string) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || fallback;
}

function externalWorkspaceId(userId: string, externalProjectId: string) {
  const base = [
    'external',
    normalizeExternalSegment(userId, 'user'),
    normalizeExternalSegment(externalProjectId, 'project'),
  ].join('-');
  const digest = createHash('sha256')
    .update(`${userId}\0${externalProjectId}`)
    .digest('hex')
    .slice(0, 8);
  return `${base}-${digest}`;
}

function externalSubmissionIdentity(input: ExternalRunCreateInput) {
  return { prompt: input.prompt, provider_id: input.provider_id, model: input.model,
    agent_type: input.agent_type, permission_mode: input.permission_mode, runtime_env: input.runtime_env };
}
