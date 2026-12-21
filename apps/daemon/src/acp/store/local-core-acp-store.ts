import { ChannelCommandStore } from './channel-command-store.js';
import { DeliveryOutboxStore } from './delivery-outbox-store.js';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type {
  LocalCoreAuthorizedUser,
  LocalCorePairingRequest,
  AutomationCreateInput,
  AutomationDefinition,
  AutomationEvaluation,
  AutomationEvaluationCreateInput,
  AutomationEvaluationFinishInput,
  AutomationScript,
  AutomationScriptCreateInput,
  AutomationScriptTestReport,
  AutomationScriptUpdateInput,
  AutomationScriptVersion,
  AutomationMonitor,
  AutomationMonitorCreateInput,
  AutomationMonitorRun,
  AutomationMonitorStatus,
  AutomationMonitorUpdateInput,
  AutomationRun,
  AutomationUpdateInput,
  ScheduledJob,
  ScheduledJobCreateInput,
  ScheduledJobRun,
  ScheduledJobUpdateInput,
  ThreadDetail,
  ThreadGetOptions,
  ThreadSummary,
  AgentTask,
  AgentTaskCreateInput,
  AgentTaskListQuery,
  AgentTaskListResponse,
  AgentTaskStatus,
  AgentTaskUpdateInput,
  ApprovalRequest,
  ApprovalRequestCreateInput,
  ApprovalRequestListQuery,
  ApprovalRequestListResponse,
  ApprovalRequestResolveInput,
  AuditEvent,
  AuditEventListQuery,
  AuditEventListResponse,
  AuditEventType,
  WorkspaceSecuritySettings,
  WorkspaceSecuritySettingsUpdateInput,
  WorkspaceGitSummary,
  WorkspaceHealthSummary,
  WorkspaceRegistryCreateInput,
  WorkspaceRegistryEntry,
  DesktopModelProvider,
  DesktopModelProviderInput,
  DesktopConnectConfig,
  ExternalProject,
  ExternalThread,
  WorkspaceEvidencePolicy,
} from '@cc/superai-contracts';
import { LOCALCORE_ACP_AGENT_TYPE } from '@cc/superai-contracts';
import { LocalCoreTraceStore } from './trace-store.js';
import { LocalCoreCostStore } from './cost-store.js';
import { LocalCoreBudgetStore } from './budget-store.js';
import type { DesktopBridgeEvent, DesktopBridgeEventKind, DesktopBridgeToolCall } from '@cc/superai-contracts';
import type {
  LocalPlatformPairingRow,
  LocalPlatformThreadBindingRow,
  LocalPlatformUserRow,
  LocalRunRow,
  MessageContentArgs,
} from './acp-store-types.js';
import { LocalAgentTaskStore } from './agent-task-store.js';
import { LocalAutomationMonitorStore } from './automation-monitor-store.js';
import {
  LocalAutomationScriptStore,
  type AutomationScriptVersionPackageInput,
  type AutomationScriptVersionSourceInput,
} from './automation-script-store.js';
import type { StagedScriptPackage } from '../../automation/scripts/script-package.js';
import { AutomationScriptService } from '../../automation/automation-script-service.js';
import {
  LocalAutomationStore,
  type AutomationRunCreateInput,
  type AutomationRunUpdateInput,
  type AutomationStateUpdateInput,
} from './automation-store.js';
import { configureSqlitePragmas, ensureLocalCoreAcpSchema } from './schema.js';
import { runInImmediateTransaction } from './sqlite-transaction.js';
import { runLocalCoreMigrations } from './migrations/index.js';
import { LocalPlatformStore } from './platform-store.js';
import { LocalSchedulerStore } from './scheduler-store.js';
import { LocalSecurityStore } from './security-store.js';
import { LocalThreadStore } from './thread-store.js';
import { LocalThreadRuntimeStore, type ExpiredAcpPermission } from './thread-runtime-store.js';
import { readThreadExecutionSnapshot } from './thread-execution-snapshot.js';
import { LocalWorkspaceRegistryStore } from './workspace-registry-store.js';
import { LocalModelProviderStore } from './model-provider-store.js';
import { LocalExternalStore } from './external-store.js';
import { DefaultRunCoordinator } from '../../execution/run-coordinator.js';
import { SqliteRunStore } from '../../execution/sqlite-run-store.js';
import { ManagedRunAuthority } from '../../execution/managed-run-authority.js';
import { SqliteUsageReservationService } from '../../execution/sqlite-usage-reservation-service.js';
import type { RunCoordinator } from '../../execution/run-contracts.js';
import { SqliteContextProjectionService } from '../../context/sqlite-context-projection-store.js';
import { SqliteRunOrchestrator } from '../../orchestration/run-orchestrator.js';
import { LocalCoreOperationRuntime } from './local-core-operation-runtime.js';
import {
  appendLocalCoreRunFinalMessage,
  readLocalCoreRunSnapshotState,
  type LocalCoreRunSnapshotState,
} from './local-core-acp-store-run-access.js';
import { LocalRuntimeConfigStore } from './runtime-config-store.js';
import { LocalSkillSourceStore } from './skill-source-store.js';
import { LocalCoreSessionHandoffStore } from './session-handoff-store.js';
import { LocalCoreWorkspaceMemoryStore } from './workspace-memory-store.js';
import { LocalSubmissionStore } from './submission-store.js';
import { ButlerStore } from './butler-store.js';
import { ButlerApprovalLifecycle } from './butler-approval-lifecycle.js';
import { MeshStore } from '../../mesh/mesh-store.js';
import { SecretStore } from '../../security/secret-store.js';
import { SecretStoreRepository } from './secret-store-repository.js';
import { handleDeliveryOutboxUpdate } from './local-core-acp-delivery-handlers.js';
import { prepareLocalCoreAcpRuntime } from './local-core-acp-store-bootstrap.js';
import { FileSystemArtifactStore } from '../../evidence/artifact-store.js';
import { resolveWorkspaceEvidencePolicy } from '../../evidence/workspace-manifest.js';
import { SqliteWorkspaceEvidenceStore } from '../../evidence/workspace-evidence-store.js';
import { WorkspaceEvidenceService } from '../../evidence/workspace-evidence-service.js';
import { SqliteSandboxResourceStore } from '../../sandbox/sandbox-resource-store.js';
import { deriveRuntimeMetricsReport } from '../../observability/runtime-metrics.js';
import type { SkillSource, SkillScope } from '@cc/superai-contracts/skills';

export type { LocalCoreRunSnapshotState } from './local-core-acp-store-run-access.js';

export class LocalCoreAcpStore {
  private readonly db: DatabaseSync;
  private readonly runStore: SqliteRunStore;
  private readonly threads: LocalThreadStore;
  private readonly workspaceRegistry: LocalWorkspaceRegistryStore;
  private readonly security: LocalSecurityStore;
  private readonly agentTasks: LocalAgentTaskStore;
  private readonly scheduler: LocalSchedulerStore;
  private readonly automationMonitors: LocalAutomationMonitorStore;
  private readonly automationScripts: LocalAutomationScriptStore;
  private readonly automationScriptLifecycle: AutomationScriptService;
  private readonly automations: LocalAutomationStore;
  private readonly platform: LocalPlatformStore;
  private readonly modelProviders: LocalModelProviderStore;
  private readonly external: LocalExternalStore;
  readonly runCoordinator: RunCoordinator;
  readonly managedRuns: ManagedRunAuthority;
  readonly contextProjection: SqliteContextProjectionService;
  readonly usageReservations: SqliteUsageReservationService;
  readonly runOrchestrator: SqliteRunOrchestrator;
  readonly operations: LocalCoreOperationRuntime;
  private readonly runtimeConfig: LocalRuntimeConfigStore;
  readonly trace: LocalCoreTraceStore;
  readonly cost: LocalCoreCostStore;
  readonly budgets: LocalCoreBudgetStore;
  readonly skillSources: LocalSkillSourceStore;
  readonly sessionHandoffs: LocalCoreSessionHandoffStore;
  readonly workspaceMemory: LocalCoreWorkspaceMemoryStore;
  readonly threadRuntime: LocalThreadRuntimeStore;
  readonly userDataPath: string;
  readonly secrets: SecretStore;
  readonly mesh: MeshStore;
  readonly deliveries: DeliveryOutboxStore;
  readonly channelCommands: ChannelCommandStore;
  readonly submissions: LocalSubmissionStore;
  readonly butler: ButlerStore;
  readonly evidence: WorkspaceEvidenceService;
  readonly evidenceStore: SqliteWorkspaceEvidenceStore;
  readonly artifactStore: FileSystemArtifactStore;
  readonly sandboxResources: SqliteSandboxResourceStore;
  private readonly butlerApprovalLifecycle: ButlerApprovalLifecycle;

  constructor(userDataPath: string, options: { readonly evidencePolicy?: Partial<WorkspaceEvidencePolicy> } = {}) {
    this.userDataPath = userDataPath;
    const { dbPath, keyProvider } = prepareLocalCoreAcpRuntime(userDataPath);
    this.db = new DatabaseSync(dbPath);
    configureSqlitePragmas(this.db);
    this.mesh = new MeshStore(this.db);
    this.threads = new LocalThreadStore(this.db);
    this.trace = new LocalCoreTraceStore(this.db);
    this.cost = new LocalCoreCostStore(this.db);
    this.budgets = new LocalCoreBudgetStore(this.db);
    this.skillSources = new LocalSkillSourceStore(this.db);
    this.workspaceRegistry = new LocalWorkspaceRegistryStore(this.db);
    this.security = new LocalSecurityStore(this.db, (taskId, input) => {
      this.agentTasks.update(taskId, input);
    });
    this.agentTasks = new LocalAgentTaskStore(this.db, (input) => {
      this.security.createAuditEvent(input);
    });
    this.scheduler = new LocalSchedulerStore(this.db);
    this.automationMonitors = new LocalAutomationMonitorStore(this.db);
    this.automationScripts = new LocalAutomationScriptStore(this.db, userDataPath);
    this.automationScriptLifecycle = new AutomationScriptService({ db: this.db, security: this.security });
    this.automations = new LocalAutomationStore(this.db);
    this.platform = new LocalPlatformStore(this.db);
    this.external = new LocalExternalStore(this.db);
    this.sessionHandoffs = new LocalCoreSessionHandoffStore(this.db);
    this.workspaceMemory = new LocalCoreWorkspaceMemoryStore(this.db);
    ensureLocalCoreAcpSchema(this.db);
    runLocalCoreMigrations(this.db);
    this.sandboxResources = new SqliteSandboxResourceStore(this.db);
    try {
      const evidencePolicy = resolveWorkspaceEvidencePolicy(options.evidencePolicy);
      this.evidenceStore = new SqliteWorkspaceEvidenceStore(this.db);
      this.artifactStore = new FileSystemArtifactStore({
        rootDir: join(userDataPath, 'artifacts'),
        maxArtifactBytes: evidencePolicy.maxArtifactBytes,
        maxPreviewBytes: evidencePolicy.maxPreviewBytes,
      });
      this.evidence = new WorkspaceEvidenceService({
        store: this.evidenceStore,
        artifactStore: this.artifactStore,
        policy: evidencePolicy,
        getWorkspaceRootPath: (workspaceId) => this.workspaceRegistry.get(workspaceId)?.path,
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.runStore = new SqliteRunStore(this.db, {
      verifyArtifactBlob: (sha256) => this.artifactStore.verifySync(sha256),
    });
    this.runCoordinator = new DefaultRunCoordinator(this.runStore);
    this.managedRuns = new ManagedRunAuthority(this.runCoordinator, {
      openRunReconciliationCase: (input) => this.operations.coordinator.openRunReconciliationCase(input),
    });
    this.contextProjection = new SqliteContextProjectionService(this.db);
    this.usageReservations = new SqliteUsageReservationService(this.db);
    this.runOrchestrator = new SqliteRunOrchestrator(this.db, {
      coordinator: this.runCoordinator,
    });
    this.operations = new LocalCoreOperationRuntime(this.security, this.db);
    this.secrets = new SecretStore(new SecretStoreRepository(this.db), keyProvider);
    try {
      this.modelProviders = new LocalModelProviderStore(this.db, this.secrets);
      this.runtimeConfig = new LocalRuntimeConfigStore(this.db, dbPath, this.secrets);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.channelCommands = new ChannelCommandStore(this.db);
    this.deliveries = new DeliveryOutboxStore(this.db, (record) => {
      handleDeliveryOutboxUpdate(this.db, this.automations, this.scheduler, record);
    });
    this.submissions = new LocalSubmissionStore(this.db);
    this.butler = new ButlerStore(this.db);
    let startupExpired: ExpiredAcpPermission[] = [];
    this.threadRuntime = new LocalThreadRuntimeStore(this.db, (expired) => { startupExpired = expired; });
    this.butlerApprovalLifecycle = new ButlerApprovalLifecycle({ butler: this.butler, security: this.security,
      submissions: this.submissions, threadRuntime: this.threadRuntime, threads: this.threads });
    this.butlerApprovalLifecycle.handleExpiredAcpPermissions(startupExpired, 'Core restarted');
    this.reconcileButlerApprovalReminders();
  }

  getThreadExecutionSnapshot(threadId: string, knowledgeBaseIds: string[] = [], options?: ThreadGetOptions) {
    return readThreadExecutionSnapshot(this.db, this.threadRuntime, threadId, () => this.getThread(threadId, knowledgeBaseIds, options));
  }

  readRunSnapshotState<T>(
    runId: string,
    readAdditional: (threadId: string) => T,
  ): LocalCoreRunSnapshotState<T> {
    return readLocalCoreRunSnapshotState(
      {
        db: this.db,
        runStore: this.runStore,
        threads: this.threads,
        agentTasks: this.agentTasks,
      },
      runId,
      readAdditional,
    );
  }

  close() {
    this.db.close();
  }

  listThreadSummaries(workspaceId: string): ThreadSummary[] {
    return this.threads.listSummaries(workspaceId);
  }

  countThreadsByWorkspace(workspaceIds: ReadonlyArray<string>): Map<string, number> {
    return this.threads.countByWorkspace(workspaceIds);
  }

  createThread(workspaceId: string, title: string, agentType = LOCALCORE_ACP_AGENT_TYPE, agentMode = 'default'): ThreadDetail {
    return this.threads.create(workspaceId, title, agentType, agentMode);
  }

  getThread(threadId: string, selectedKnowledgeBaseIds: string[], options?: ThreadGetOptions): ThreadDetail {
    return this.threads.get(threadId, selectedKnowledgeBaseIds, options);
  }

  listAssistantFinalMessages(threadId: string) {
    return this.threads.listAssistantFinalMessages(threadId);
  }

  listAssistantProgressMessages(threadId: string) {
    return this.threads.listAssistantProgressMessages(threadId);
  }

  hasAssistantToolCallMessage(threadId: string, needle: string, beforeIso: string) {
    return this.threads.hasAssistantToolCallMessage(threadId, needle, beforeIso);
  }

  listAssistantRunMessagesSince(threadId: string, sinceIso: string, options?: { includeToolCall?: boolean }) {
    return this.threads.listAssistantRunMessagesSince(threadId, sinceIso, options);
  }

  renameThread(threadId: string, title: string) {
    this.threads.rename(threadId, title);
  }

  deleteThread(threadId: string) {
    this.platform.clearAuthorizedUserThreadByThreadId(threadId);
    this.platform.deletePlatformThreadBindingsByThreadId(threadId);
    this.submissions.deleteThread(threadId);
    this.threadRuntime.clearPartial(threadId);
    this.threads.delete(threadId);
  }

  appendMessage(threadId: string, ...args: MessageContentArgs) {
    return this.threads.appendMessage(threadId, ...args);
  }

  upsertMessage(threadId: string, id: string, ...args: MessageContentArgs) {
    return this.threads.upsertMessage(threadId, id, ...args);
  }

  appendMessageInTransaction(threadId: string, ...args: MessageContentArgs) {
    return this.threads.appendMessageInTransaction(threadId, ...args);
  }

  appendRunFinalMessage(runId: string, threadId: string, content: string) {
    return appendLocalCoreRunFinalMessage(
      {
        db: this.db,
        submissions: this.submissions,
        threads: this.threads,
        threadRuntime: this.threadRuntime,
      },
      runId,
      threadId,
      content,
    );
  }

  getActiveRunForThread(threadId: string) {
    return this.threads.getActiveRunForThread(threadId);
  }

  findSubmissionsByRequestId(requestId: string, operationKind = 'message') {
    return this.submissions.byRequestId(requestId, operationKind);
  }

  getRunFinalResult(runId: string) {
    return this.submissions.getFinal(runId);
  }

  updateRun(runId: string, threadId: string, status: LocalRunRow['status']) {
    this.threads.updateRun(runId, threadId, status);
    if (status === 'completed' || status === 'failed' || status === 'interrupted') {
      const expired = this.threadRuntime.expireAcpPermissions(threadId, runId, 'ACP run ended while this approval was pending.');
      this.butlerApprovalLifecycle.handleExpiredAcpPermissions(expired, 'Run ended');
      return expired;
    }
    return [];
  }

  getLatestRunForThread(threadId: string) {
    return this.threads.getLatestRunForThread(threadId);
  }

  getRun(runId: string) {
    return this.threads.getRun(runId);
  }

  listWorkspaceRegistry(): WorkspaceRegistryEntry[] {
    return this.workspaceRegistry.list();
  }

  getWorkspaceRegistryEntry(workspaceId: string): WorkspaceRegistryEntry | undefined {
    return this.workspaceRegistry.get(workspaceId);
  }

  upsertWorkspaceRegistryEntry(input: WorkspaceRegistryCreateInput & {
    workspaceId?: string;
    deviceId: string;
    git?: WorkspaceGitSummary;
    health?: WorkspaceHealthSummary;
  }): WorkspaceRegistryEntry {
    return this.workspaceRegistry.upsert(input);
  }

  deleteWorkspaceRegistryEntry(workspaceId: string) {
    return this.workspaceRegistry.delete(workspaceId);
  }

  touchWorkspaceRegistryEntry(workspaceId: string) {
    this.workspaceRegistry.touch(workspaceId);
  }

  listModelProviders(): DesktopModelProvider[] {
    return this.modelProviders.list();
  }

  listModelProvidersPublic(): DesktopModelProvider[] {
    return this.modelProviders.listPublic();
  }

  getModelProvider(providerId: string): DesktopModelProvider | undefined {
    return this.modelProviders.get(providerId);
  }

  getModelProviderPublic(providerId: string): DesktopModelProvider | undefined {
    return this.modelProviders.getPublic(providerId);
  }

  upsertModelProvider(input: DesktopModelProviderInput): DesktopModelProvider {
    const existing = input.id ? this.modelProviders.get(input.id) : undefined;
    const result = this.modelProviders.upsert(input);
    if (existing && (existing.base_url !== result.base_url || existing.api_key !== result.api_key)) {
      this.threads.clearAllSessions();
    }
    return result;
  }

  clearAllThreadSessions() {
    this.threads.clearAllSessions();
  }

  deleteModelProvider(providerId: string) {
    this.threads.clearAllSessions();
    return this.modelProviders.delete(providerId);
  }

  readRuntimeConfig() {
    return this.runtimeConfig.read();
  }

  getRuntimeMetricsReport() { return deriveRuntimeMetricsReport(this.db); }
  recordAuditEvent(input: Parameters<LocalSecurityStore['createAuditEvent']>[0]) {
    return this.security.createAuditEvent(input);
  }

  readRuntimeConfigPublic() {
    return this.runtimeConfig.readPublic();
  }

  saveRuntimeConfig(config: DesktopConnectConfig) {
    return this.runtimeConfig.save(config);
  }

  getExternalProject(userId: string, externalProjectId: string): ExternalProject | undefined {
    return this.external.getProject(userId, externalProjectId);
  }

  upsertExternalProject(input: ExternalProject): ExternalProject {
    return this.external.upsertProject(input);
  }

  getExternalThread(userId: string, externalProjectId: string, externalThreadId: string): ExternalThread | undefined {
    return this.external.getThread(userId, externalProjectId, externalThreadId);
  }

  getExternalThreadByThreadId(threadId: string): ExternalThread | undefined {
    return this.external.getThreadByThreadId(threadId);
  }

  upsertExternalThread(input: ExternalThread): ExternalThread {
    return this.external.upsertThread(input);
  }

  getWorkspaceSecuritySettings(workspaceId: string): WorkspaceSecuritySettings {
    return this.security.getWorkspaceSecuritySettings(workspaceId);
  }

  updateWorkspaceSecuritySettings(workspaceId: string, input: WorkspaceSecuritySettingsUpdateInput): WorkspaceSecuritySettings {
    return this.security.updateWorkspaceSecuritySettings(workspaceId, input);
  }

  createApprovalRequest(input: ApprovalRequestCreateInput): ApprovalRequest {
    return this.security.createApprovalRequest(input);
  }

  listApprovalRequests(query: ApprovalRequestListQuery = {}): ApprovalRequestListResponse {
    return this.security.listApprovalRequests(query);
  }

  getApprovalRequest(approvalId: string): ApprovalRequest | undefined {
    return this.security.getApprovalRequest(approvalId);
  }

  listRunApprovals(threadId: string, runId: string): ApprovalRequest[] {
    return this.security.listRunApprovals(threadId, runId);
  }

  reconcileButlerApprovalReminders() {
    this.butlerApprovalLifecycle.reconcileReminders();
  }

  resolveApprovalRequest = (approvalId: string, input: ApprovalRequestResolveInput): ApprovalRequest =>
    this.operations.resolveApprovalRequest(approvalId, input);

  createAuditEvent(input: {
    type: AuditEventType;
    workspaceId?: string;
    taskId?: string;
    approvalId?: string;
    actor?: string;
    summary: string;
    riskLevel?: AuditEvent['riskLevel'];
    metadata?: Record<string, unknown>;
  }): AuditEvent {
    return this.security.createAuditEvent(input);
  }

  listAuditEvents(query: AuditEventListQuery = {}): AuditEventListResponse {
    return this.security.listAuditEvents(query);
  }

  createAgentTask(input: AgentTaskCreateInput & { deviceId: string; runId?: string; status?: AgentTaskStatus }): AgentTask {
    return this.agentTasks.create(input);
  }

  listAgentTasks(query: AgentTaskListQuery = {}): AgentTaskListResponse {
    return this.agentTasks.list(query);
  }

  getAgentTask(taskId: string): AgentTask | undefined {
    return this.agentTasks.get(taskId);
  }

  getAgentTaskByRunId(runId: string): AgentTask | undefined {
    return this.agentTasks.getByRunId(runId);
  }

  updateAgentTask(taskId: string, input: AgentTaskUpdateInput): AgentTask {
    return this.agentTasks.update(taskId, input);
  }

  listScheduledJobs(workspaceId?: string, channelId?: string, platform?: string): ScheduledJob[] {
    return this.scheduler.listJobs(workspaceId, channelId, platform);
  }

  getScheduledJob(jobId: string): ScheduledJob | undefined {
    return this.scheduler.getJob(jobId);
  }

  createScheduledJob(input: ScheduledJobCreateInput): ScheduledJob {
    return this.scheduler.createJob(input);
  }

  updateScheduledJob(jobId: string, input: ScheduledJobUpdateInput): ScheduledJob {
    return this.scheduler.updateJob(jobId, input);
  }

  deleteScheduledJob(jobId: string) {
    return this.scheduler.deleteJob(jobId);
  }

  listScheduledJobRuns(jobId: string): ScheduledJobRun[] {
    return this.scheduler.listRuns(jobId);
  }

  createScheduledJobRun(jobId: string, status: ScheduledJobRun['status'], input: Partial<ScheduledJobRun> = {}): ScheduledJobRun {
    return this.scheduler.createRun(jobId, status, input);
  }

  getScheduledJobRun(runId: string): ScheduledJobRun | undefined {
    return this.scheduler.getRun(runId);
  }

  updateScheduledJobRun(runId: string, input: Partial<ScheduledJobRun>) {
    return this.scheduler.updateRun(runId, input);
  }

  updateScheduledJobStatus(jobId: string, input: {
    lastRunAt?: string;
    lastStatus?: ScheduledJobRun['status'];
    lastError?: string;
    enabled?: boolean;
  }) {
    this.scheduler.updateJobStatus(jobId, input);
  }

  listAutomationMonitors(workspaceId?: string): AutomationMonitor[] {
    return this.automationMonitors.list(workspaceId);
  }

  getAutomationMonitor(monitorId: string): AutomationMonitor | undefined {
    return this.automationMonitors.get(monitorId);
  }

  createAutomationMonitor(input: AutomationMonitorCreateInput & { platform: NonNullable<AutomationMonitorCreateInput['platform']>; route: NonNullable<AutomationMonitorCreateInput['route']> }): AutomationMonitor {
    return this.automationMonitors.create(input);
  }

  updateAutomationMonitor(monitorId: string, input: AutomationMonitorUpdateInput): AutomationMonitor {
    return this.automationMonitors.update(monitorId, input);
  }

  updateAutomationMonitorState(monitorId: string, input: {
    lastState?: Record<string, unknown>;
    lastTriggeredAt?: string;
    lastStatus?: AutomationMonitorStatus;
    lastError?: string;
    enabled?: boolean;
  }) {
    this.automationMonitors.updateState(monitorId, input);
  }

  deleteAutomationMonitor(monitorId: string) {
    return this.automationMonitors.delete(monitorId);
  }

  listAutomationMonitorRuns(monitorId: string): AutomationMonitorRun[] {
    return this.automationMonitors.listRuns(monitorId);
  }

  createAutomationMonitorRun(monitorId: string, status: AutomationMonitorStatus, input: Partial<AutomationMonitorRun> = {}): AutomationMonitorRun {
    return this.automationMonitors.createRun(monitorId, status, input);
  }

  getAutomationMonitorRun(runId: string): AutomationMonitorRun | undefined {
    return this.automationMonitors.getRun(runId);
  }

  updateAutomationMonitorRun(runId: string, input: Partial<AutomationMonitorRun>): AutomationMonitorRun {
    return this.automationMonitors.updateRun(runId, input);
  }

  listAutomations(
    workspaceId?: string,
    originKind?: NonNullable<AutomationDefinition['originKind']>,
    channelId?: string,
    platform?: string,
  ): AutomationDefinition[] {
    return this.automations.list(workspaceId, originKind, channelId, platform);
  }

  getAutomation(automationId: string): AutomationDefinition | undefined {
    return this.automations.get(automationId);
  }

  hasFinishedAutomationEvaluation(automationId: string): boolean {
    return this.automations.hasFinishedEvaluation(automationId);
  }

  getLatestFinishedAutomationEvaluation(automationId: string): AutomationEvaluation | undefined {
    return this.automations.getLatestFinishedEvaluation(automationId);
  }

  findAutomationMonitorIdByHookId(hookId: string): string | undefined {
    return this.automations.findMonitorIdByHookId(hookId);
  }

  getAutomationNextCheckAt(automationId: string): string | null {
    return this.automations.getNextCheckAt(automationId);
  }

  listAutomationIdsMissingNextCheckAt(): Set<string> {
    return this.automations.listIdsMissingNextCheckAt();
  }

  listDueAutomationIds(now: Date): Set<string> {
    return this.automations.listDueAutomationIds(now);
  }

  createAutomation(input: AutomationCreateInput): AutomationDefinition {
    return this.automations.create(input);
  }

  createTrustedAutomation(input: import('./automation-store.js').TrustedAutomationCreateInput): AutomationDefinition {
    return this.automations.createTrusted(input);
  }

  createAutomationAtomically(
    input: AutomationCreateInput,
    initialize: (automation: AutomationDefinition) => AutomationStateUpdateInput,
  ): AutomationDefinition {
    return runInImmediateTransaction(this.db, () => {
      const created = this.automations.create(input);
      return this.automations.updateState(created.id, initialize(created));
    });
  }

  createTrustedAutomationAtomically(
    input: import('./automation-store.js').TrustedAutomationCreateInput,
    initialize: (automation: AutomationDefinition) => AutomationStateUpdateInput,
  ): AutomationDefinition {
    return runInImmediateTransaction(this.db, () => {
      const created = this.automations.createTrusted(input);
      return this.automations.updateState(created.id, initialize(created));
    });
  }

  updateAutomation(automationId: string, input: AutomationUpdateInput): AutomationDefinition {
    return this.automations.update(automationId, input);
  }

  updateTrustedAutomation(
    automationId: string,
    input: import('./automation-store.js').TrustedAutomationUpdateInput,
  ): AutomationDefinition {
    return this.automations.updateTrusted(automationId, input);
  }

  updateAutomationAtomically(
    automationId: string,
    input: AutomationUpdateInput,
    initialize?: (automation: AutomationDefinition) => AutomationStateUpdateInput | undefined,
  ): AutomationDefinition {
    return runInImmediateTransaction(this.db, () => {
      const updated = this.automations.update(automationId, input);
      const state = initialize?.(updated);
      return state ? this.automations.updateState(automationId, state) : updated;
    });
  }

  updateTrustedAutomationAtomically(
    automationId: string,
    input: import('./automation-store.js').TrustedAutomationUpdateInput,
    initialize?: (automation: AutomationDefinition) => AutomationStateUpdateInput | undefined,
  ): AutomationDefinition {
    return runInImmediateTransaction(this.db, () => {
      const updated = this.automations.updateTrusted(automationId, input);
      const state = initialize?.(updated);
      return state ? this.automations.updateState(automationId, state) : updated;
    });
  }

  updateAutomationState(automationId: string, input: AutomationStateUpdateInput): AutomationDefinition {
    return this.automations.updateState(automationId, input);
  }

  deleteAutomation(automationId: string) {
    return this.automations.delete(automationId);
  }

  listAutomationScripts(workspaceId?: string): AutomationScript[] {
    return this.automationScripts.listScripts(workspaceId);
  }

  getAutomationScript(scriptId: string): AutomationScript | undefined {
    return this.automationScripts.getScript(scriptId);
  }

  createAutomationScript(input: AutomationScriptCreateInput): AutomationScript {
    return this.automationScripts.createScript(input);
  }

  updateAutomationScript(scriptId: string, input: AutomationScriptUpdateInput): AutomationScript {
    return this.automationScripts.updateScript(scriptId, input);
  }

  createAutomationScriptVersionFromPackage(input: AutomationScriptVersionPackageInput): AutomationScriptVersion {
    return this.automationScripts.createVersionFromPackage(input);
  }

  stageAutomationScriptSource(input: AutomationScriptVersionSourceInput): StagedScriptPackage {
    return this.automationScripts.stageSource(input);
  }

  createAutomationScriptVersionFromStaged(input: {
    scriptId: string;
    staged: StagedScriptPackage;
    interpreterPath: string;
    interpreterVersion: string;
  }): AutomationScriptVersion {
    return this.automationScripts.createVersionFromStaged(
      input.scriptId,
      input.staged,
      input.interpreterPath,
      input.interpreterVersion,
    );
  }

  discardUnreferencedAutomationScriptPackage(scriptId: string, staged: StagedScriptPackage): void {
    this.automationScripts.discardUnreferencedPackage(scriptId, staged);
  }

  listAutomationScriptVersions(scriptId: string): AutomationScriptVersion[] {
    return this.automationScripts.listVersions(scriptId);
  }

  getAutomationScriptVersion(versionId: string): AutomationScriptVersion | undefined {
    return this.automationScripts.getVersion(versionId);
  }

  requestAutomationScriptTestApproval(versionId: string, actor: string): ApprovalRequest {
    return this.automationScriptLifecycle.requestTestApproval(versionId, actor);
  }

  authorizeAutomationScriptTest(versionId: string, approvalId: string, actor: string): AutomationScriptVersion {
    return this.automationScriptLifecycle.authorizeTest(versionId, approvalId, actor);
  }

  recordAutomationScriptTestResult(versionId: string, result: AutomationScriptTestReport): AutomationScriptVersion {
    return this.automationScriptLifecycle.recordTestResult(versionId, result);
  }

  claimAutomationScriptTestExecution(versionId: string): AutomationScriptVersion {
    return this.automationScriptLifecycle.claimTestExecution(versionId);
  }

  failClaimedAutomationScriptTestExecution(versionId: string): AutomationScriptVersion {
    return this.automationScriptLifecycle.failClaimedTestExecution(versionId);
  }

  requestAutomationScriptEnableApproval(versionId: string, actor: string): ApprovalRequest {
    return this.automationScriptLifecycle.requestEnableApproval(versionId, actor);
  }

  approveAutomationScriptVersion(versionId: string, approvalId: string, actor: string): AutomationScriptVersion {
    return this.automationScriptLifecycle.approveVersion(versionId, approvalId, actor);
  }

  revokeAutomationScriptVersion(versionId: string, actor: string): AutomationScriptVersion {
    return this.automationScriptLifecycle.revokeVersion(versionId, actor);
  }

  createAutomationEvaluation(
    automationId: string,
    input: AutomationEvaluationCreateInput,
  ): AutomationEvaluation {
    return this.automations.createEvaluation(automationId, input);
  }

  finishAutomationEvaluation(
    evaluationId: string,
    input: AutomationEvaluationFinishInput,
  ): AutomationEvaluation {
    return this.automations.finishEvaluation(evaluationId, input);
  }

  listAutomationEvaluations(automationId: string): AutomationEvaluation[] {
    return this.automations.listEvaluations(automationId);
  }

  getLatestAutomationEvaluation(automationId: string): AutomationEvaluation | undefined {
    return this.automations.getLatestEvaluation(automationId);
  }

  getAutomationEvaluation(evaluationId: string): AutomationEvaluation | undefined {
    return this.automations.getEvaluation(evaluationId);
  }

  getAutomationRunByEvaluation(evaluationId: string): AutomationRun | undefined {
    return this.automations.getRunByEvaluation(evaluationId);
  }

  hasActiveAutomationRun(automationId: string): boolean {
    return this.automations.hasActiveRun(automationId);
  }

  getLatestAutomationEvaluationWithState(automationId: string): AutomationEvaluation | undefined {
    return this.automations.getLatestEvaluationWithState(automationId);
  }

  listLatestFinishedAutomationEvaluationByOrigin(
    originKind: Exclude<NonNullable<AutomationDefinition['originKind']>, 'native'>,
    workspaceId?: string,
  ): Map<string, AutomationEvaluation> {
    return this.automations.listLatestFinishedEvaluationByOrigin(originKind, workspaceId);
  }

  listLatestAutomationEvaluationWithStateByOrigin(
    originKind: Exclude<NonNullable<AutomationDefinition['originKind']>, 'native'>,
    workspaceId?: string,
  ): Map<string, AutomationEvaluation> {
    return this.automations.listLatestEvaluationWithStateByOrigin(originKind, workspaceId);
  }

  listLatestAutomationRunByOrigin(
    originKind: Exclude<NonNullable<AutomationDefinition['originKind']>, 'native'>,
    workspaceId?: string,
  ): Map<string, AutomationRun> {
    return this.automations.listLatestRunByOrigin(originKind, workspaceId);
  }

  createAutomationRun(
    automationId: string,
    evaluationId: string,
    input: AutomationRunCreateInput = {},
  ): AutomationRun {
    return this.automations.createRun(automationId, evaluationId, input);
  }

  updateAutomationRun(runId: string, input: AutomationRunUpdateInput): AutomationRun {
    return this.automations.updateRun(runId, input);
  }

  listAutomationRuns(automationId: string): AutomationRun[] {
    return this.automations.listRuns(automationId);
  }

  getLatestAutomationRun(automationId: string): AutomationRun | undefined {
    return this.automations.getLatestRun(automationId);
  }

  getAutomationRun(runId: string) { return this.automations.getRun(runId); }

  reconcileInterruptedAutomationRuns(reason: string, finishedAt: string): AutomationRun[] {
    return this.automations.reconcileInterruptedRuns(reason, finishedAt);
  }

  importLegacyAutomations() {
    return this.automations.importLegacyRecords();
  }

  pruneAutomationEvaluations(now: Date): number {
    return this.automations.pruneEvaluations(now);
  }

  getThreadRow(threadId: string) {
    return this.threads.getRow(threadId);
  }

  updateThreadAgentMode(threadId: string, mode: string) {
    this.threads.updateAgentMode(threadId, mode);
  }

  updateThreadAgentType(threadId: string, agentType: string) {
    this.threads.updateAgentType(threadId, agentType);
  }

  updateThreadSession(threadId: string, sessionId: string, supportsLoad: boolean, launchConfigKey?: string | null) {
    this.threads.updateSession(threadId, sessionId, supportsLoad, launchConfigKey);
  }

  clearThreadSession(threadId: string) {
    this.threads.clearSession(threadId);
  }

  clearWorkspaceThreadSessions(workspaceId: string) {
    this.threads.clearWorkspaceSessions(workspaceId);
  }

  createPairingRequest(input: Omit<LocalPlatformPairingRow, 'platform'> & { platform?: string }) { this.platform.createPairingRequest(input); }

  listPendingPairings(workspaceId?: string) {
    return this.platform.listPendingPairings(workspaceId);
  }

  getPairingRequest(code: string) {
    return this.platform.getPairingRequest(code);
  }

  updatePairingStatus(code: string, status: LocalPlatformPairingRow['status']) { this.platform.updatePairingStatus(code, status); }

  expirePendingPairings(nowIso = new Date().toISOString()) { this.platform.expirePendingPairings(nowIso); }

  getAuthorizedUser(workspaceId: string, platformUserId: string, platform = 'lark') {
    return this.platform.getAuthorizedUser(workspaceId, platformUserId, platform);
  }

  listAuthorizedUsers(workspaceId?: string, platform?: string): LocalCoreAuthorizedUser[] {
    return this.platform.listAuthorizedUsers(workspaceId, platform);
  }

  createAuthorizedUser(input: Omit<LocalPlatformUserRow, 'platform'> & { platform?: string }) { this.platform.createAuthorizedUser(input); }

  updateAuthorizedUserThread(workspaceId: string, platformUserId: string, threadId: string, platform = 'lark') { this.platform.updateAuthorizedUserThread(workspaceId, platformUserId, threadId, platform); }

  clearAuthorizedUserThreadByThreadId(threadId: string) { this.platform.clearAuthorizedUserThreadByThreadId(threadId); }

  getPlatformThreadBinding(workspaceId: string, chatId: string, platformUserId: string, platform = 'lark') {
    return this.platform.getPlatformThreadBinding(workspaceId, chatId, platformUserId, platform);
  }

  getPlatformThreadBindingByThreadId(threadId: string) {
    return this.platform.getPlatformThreadBindingByThreadId(threadId);
  }

  deletePlatformThreadBindingsByThreadId(threadId: string) { this.platform.deletePlatformThreadBindingsByThreadId(threadId); }

  upsertPlatformThreadBinding(input: Omit<LocalPlatformThreadBindingRow, 'platform'> & { platform?: string }) { this.platform.upsertPlatformThreadBinding(input); }

  updatePlatformThreadPreferredAgent(workspaceId: string, chatId: string, platformUserId: string, agentType: string | null, platform = 'lark') { this.platform.updatePlatformThreadPreferredAgent(workspaceId, chatId, platformUserId, agentType, platform); }

  updatePlatformThreadPreferredProvider(workspaceId: string, chatId: string, platformUserId: string, providerId: string | null, platform = 'lark') { this.platform.updatePlatformThreadPreferredProvider(workspaceId, chatId, platformUserId, providerId, platform); }

  updatePlatformThreadMessageId(workspaceId: string, chatId: string, platformUserId: string, messageId: string, platform = 'lark') {
    this.platform.updatePlatformThreadMessageId(workspaceId, chatId, platformUserId, messageId, platform);
  }

  clearPlatformThreadMessageId(workspaceId: string, chatId: string, platformUserId: string, platform = 'lark') { this.platform.clearPlatformThreadMessageId(workspaceId, chatId, platformUserId, platform); }

  listPairingRequests(workspaceId?: string, platform?: string): LocalCorePairingRequest[] { return this.platform.listPairingRequests(workspaceId, platform); }
}
