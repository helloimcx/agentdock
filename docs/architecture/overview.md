# AgentDock Architecture

## Summary

AgentDock now runs as a Local AI Core-first desktop app:

- Electron is only the desktop shell
- Local AI Core owns runtime, threads, streaming, knowledge, scheduler state, native channel ingress, sandbox launch, and external run mappings
- The renderer talks to Local AI Core APIs directly or through the Electron shell
- External systems can use Local AI Core APIs directly without driving renderer or Electron
- Control-plane authentication is required by default: Desktop main injects an owner-only local token, browser clients use HttpOnly cookie sessions with CSRF, and external/OpenAI callers must present an authenticated principal
- Long-lived credentials are encrypted behind SecretStore references (Desktop pre-creates/loads owner-only `runtime/secrets.key` and `api-token` before daemon spawn and reuses them on restart); canonical Run/Attempt/Event authority, route ownership guards, managed explicit-permission Operations plus observed auto-approved Operation projections with reconciliation HTTP, cursor-safe external SSE, durable sandbox lifecycle with operator GC, managed/durable sandbox credential stripping (fail-closed, `credentialIsolation=false`, legacy exposure explicitly marked), workspace evidence HTTP, runtime metrics, managed prompt reservation creation and terminal usage settlement are implemented, with managed execution and sandbox lifecycle gated by explicit configuration. ContextProjection is live as a fenced per-dispatch checkpoint injected only for the active Attempt and RunOrchestrator is live for managed child settlement, parent wake, startup reconciliation, cancellation and transactional budget settlement (no autonomous production child-spawn caller yet); deterministic evaluation remains a standalone test harness, and there is no PostgreSQL adapter.

There is no `cc-connect` runtime, management API, or bridge compatibility path in the active architecture.

架构事实与治理规范：
- 架构事实与系统边界：[docs/architecture.md](../architecture.md)
- 架构维护策略：[docs/architecture/maintenance.md](maintenance.md)
- 图表 Provider 配置：[docs/architecture/diagram-provider.yaml](diagram-provider.yaml)
- 语义变更历史：[docs/architecture/changes/](changes/)

## Top-Level Flow

```mermaid
flowchart LR
  electron[Electron desktop shell] -->|Start| api[Local AI Core API]
  electron -.->|Owner-only token · exact-origin Authorization| auth[Auth and route policy]
  renderer[React / Web and Core SDK] -->|Bearer or session cookie + CSRF| auth
  auth -->|Authenticated principal| api
  channels[Lark / Weixin] --> api
  external[External clients] -->|External bearer principal| auth
  api --> kernel[Core kernel and workspace router]
  api --> butler[Butler orchestration]
  butler -->|Persist goals, progress and acceptance| sqlite
  butler -->|Core: run-scoped noninteractive worker| acp
  butler -->|Pending approval: ID · reason · 5m reminder| sqlite
  butler -->|Legacy Channel: bot mentions / callbacks| channels
  butler -->|Task, report, checkpoint, next check and lease| sqlite
  kernel --> sqlite[(SQLite)]
  kernel --> secrets[(SecretStore · encrypted refs)]
  kernel --> ledger[(Run / Attempt / Event authority)]
  ledger --> sqlite
  kernel --> acp[ACP session runtime]
  kernel --> scheduler[Scheduler / Automation]
  scheduler --> acp
  acp --> agents[Local Pi / Codex / Claude / Hermes]
  agents -->|Standalone lac / structured MCP over stdio| lac[LAC Host Dispatcher]
  lac -->|Allowlisted CLI handlers · host workspace/thread context| api
  kernel -->|稳定提交身份| durable[可选 Pi Durable worker]
  durable --> pidb[(Core 数据目录内的单一 pi-durable.sqlite)]
  durable -->|OpenAI 兼容 HTTPS| provider[已配置模型服务]
  acp --> sandbox[OpenSandbox]
  api -->|Sandbox operator · reconcile / GC · 审计| sandbox
  acp -.->|Managed mode: fenced Attempt + run_events| ledger
  acp -.->|Managed explicit permission Ops · auto-approved observed · no replay| ledger
  ledger -.->|diagnostics/metrics · 终态 usage 结算| api
  api -->|Read-only nodes · admin / scoped Shell auth| mesh[Mesh Gateway / Dispatcher]
  acp -.->|Remote Shell: signed node-scoped token| mesh
  mesh --> kernel
  nodes[Mac / Linux / Windows / Android A11y nodes] -->|Outbound WebSocket: result / saved receipt| mesh
  mesh -->|Execute / cancel / receipt query| nodes
  nodes --> receipt[(Private bounded receipt SQLite)]
  nodes -.->|Run-owned screen lease| screen[Visible status and target feedback]
```

The 2026-12-20 upgrade adds authenticated route policy, encrypted SecretStore references with Desktop pre-creating/validating owner-only `runtime/secrets.key` and `api-token` before daemon spawn and reusing them on restart, and ordered SQLite migrations 1–10 in one immediate transaction (checksum and `user_version` validation; real two-connection lock contention waits within `busy_timeout` or fails closed with no migration ledger, DDL or `user_version` residue). It adds a canonical managed external Run path with fenced Attempts (active lease renewal and graceful-shutdown parking), append-only Run events, route ownership guards with explicit outer→inner identity mapping, and restart parking in `needs_reconciliation`. Managed external admission normalizes optional `acceptance.required_verifications` into idempotent admission identity; successful completion requires each required kind's latest verification to pass with an aligned Workspace manifest/digest and bound artifacts, otherwise the completion transaction rolls back with `RUN_ACCEPTANCE_NOT_SATISFIED`. Compatibility mode remains the default legacy writer. Managed SSE emits a fresh snapshot with `id=lastEventSeq` when no cursor is supplied, directly replays `external.run.event` entries for valid `Last-Event-ID` reconnects, and emits an aligned fresh-snapshot `resync_required` (event id, `afterSeq`, `lastEventSeq` and embedded snapshot watermark all aligned to the new watermark, where `afterSeq` is that new watermark) when the cursor is outside retained history, non-contiguous, or a slow-client buffer overflows; invalid or negative cursors return HTTP 400, stalled clients are disconnected after a bounded window, and compatibility cursor requests report `compatibility_run_has_no_event_ledger`.

`SandboxManager` adopts the durable `SandboxResourceController` when a migrated Core database is configured (`AGENTDOCK_SANDBOX_DB_PATH`), and authenticated operator HTTP exposes list/get/reconcile plus audited dry-run-default GC. `per_thread` reuse (when `lifecycle === 'per_thread'` and `stateScope !== 'run'`) uses one stable thread-scoped resource with `runId` excluded from the resource ID/binding, create env and metadata; exclusive thread binding rejects cross-workspace/cross-principal reuse, concurrent Runs serialize on the durable claim lease and wait or fail closed on timeout, and cleanup reconciles and releases the lease instead of destroying; `per_run` remains isolated and tombstoned after confirmed destroy. OpenSandbox create stamps `agentdockProviderInstance`; markerless create/lookup/observe/preflight-destroy responses and marked foreign instances fail closed, parking as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` (foreign provider ID parks `SANDBOX_PROVIDER_ID_MISMATCH`) without deletion or capacity release. It still reports `lookupByResourceId=true`, `strongLookupConsistency=false`, `confirmedDestroy=true` and `detectsProviderReplacement=false` because there is no server-side replacement proof and legacy markerless resources are no longer inferred to belong to the current instance. `ThreadSubmissionDispatcher` invokes `WorkspaceEvidenceService` (with evidence HTTP endpoints) to capture managed completion manifests; current Workspace evidence may deliver, while stale evidence allows only an explicitly supplied non-empty subset of artifacts pinned to the cited Workspace version (`artifact_ids` / `DeliveryIntent.evidence.artifactIds`), and omitted, empty, unpinned or cross-version bindings fail closed. Concurrent explicit `session/request_permission` requests on managed ACP coalesce within a short window into one fenced Operation batch with an approval intent per member before cards are emitted; cards are presented sequentially, approval presentation and resolution writes require an authoritative Run/Attempt/epoch/owner/boot/lease fence, resolution revalidates fence/session/binding, and transport release happens only inside `dispatchBatch` after every member has a decision and batch validation passes. `tool_operations.sandbox_resource_id` (migration `010`) links managed and observed Operations to their Run's active resource or a matching per-thread/workspace/principal binding; destroy/cancellation blockers match the column directly or matching Runs, so per-thread resources protect active/unknown Operations. Auto-approved paths (`bypassPermissions`, remembered allow-all, other non-explicit calls) and Mesh lookup stay observed-only (`toolReplaySafe=false`). Interrupt/close sweeps undispatched approvals; restart cancels undispatched `waiting_approval`/`accepted` Operations fence-free with `process_restart_before_dispatch` while `dispatching`/`running` park as `unknown → needs_reconciliation`; provider completion with a failed local commit stays `dispatching` without a second dispatch and restarts into `needs_reconciliation`; scoped idempotent retry reuses `operationId`/`idempotencyScope`/`inputDigest` with a fresh `executionId` while external exactly-once depends on providers honoring that stable effect identity; graceful close parks owned active Runs with `core_shutdown` while stopping heartbeats. `completed`/`failed`/`canceled` barriers reject any non-terminal `tool_operations` (including observed), active/blocked batches and open/in-progress reconciliation cases; `canceled` first closes active observed projections (`waiting_approval`/`accepted`/`dispatching`/`running`) in the same transaction while `unknown`/`needs_reconciliation` and managed Operations remain blockers. `GET /diagnostics/metrics` exposes aggregate metrics/SLOs with no Run/principal labels, terminal Run transitions settle usage reservations in the same transaction, managed dispatch creates a request-keyed prompt reservation, and the orchestrator creates/settles child-budget reservations (no generic public reservation-creation route). `warm_pool_size` stays reserved with `effectiveWarmPoolSize=0`; managed/durable sandbox requests strip model-provider and configured control-plane credentials and reject literal credential args, while legacy non-durable OpenSandbox may still materialize keys and `credentialIsolation=false` remains because no run-scoped model proxy exists (managed sandbox model calls fail closed). `ContextProjection` is live as a fenced per-dispatch checkpoint injected only when projection run/attempt matches the active Attempt (bounded, `NON-AUTHORITATIVE`, raw prompt preservation); `SqliteRunOrchestrator` is live for managed child settlement, parent wake, startup `reconcileTerminalChildren()`, cancellation/descendant interruption and transactional budget settlement from `cost_events`, with write children requiring `validated_merge`, `serial` and a configured merge validator or failing closed, and no autonomous production child-spawn caller yet; deterministic evaluation remains a standalone test harness and there is no PostgreSQL adapter. See [architecture facts](../architecture.md) and [the consolidated 2026-12-20 change record](changes/2026-12-20-durable-agent-runtime-upgrade.md).

Pi Durable 通过 Local AI Core 的单一 worker 接入；所有 Durable threads 共用一个 Harness 和 `runtime/pi-durable.sqlite`，每个 thread 保持独立 Conversation。工作区写入经 Core 的逐次审批、路径与基线校验后由 Core 原子落盘；shell、删除、MCP、sandbox 仍不可用。详细边界见[架构事实](../architecture.md)、[持久执行记录](changes/2026-10-03-durable-execution.md)和[写入审批变更](changes/2026-10-04-pi-durable-write-approval.md)。

工作区列表由 Daemon 逐项解析路由。某工作区引用缺失的模型服务商时，列表仍返回其他工作区，并在受影响条目的 API 响应中附上不可用原因。管家页面独立加载已保存配置和 Bot 列表。见 [#236 架构变更](changes/2026-11-06-workspace-list-degradation.md)。

## 架构资产矩阵 (Architecture-as-Code Matrix)

AgentDock 采用 Archify 建立多层活文档架构资产矩阵，并通过 `pnpm lint:arch` 在持续集成中严格校验：

| 层级 | 领域 / 模块 | 图表类型 | 交付物 (HTML / 图像) | 规范源文件 (JSON) | 对应设计文档 |
|---|---|---|---|---|---|
| **L1 全局系统** | 端到端系统架构、工作区列表错误隔离、受管执行/路由守卫、托管显式权限 Operation 与停机停泊、Sandbox operator/GC、工作区证据、指标与 Mesh | `architecture` | [交互全景图](system-architecture.html) · [浅色图](system-architecture.light.png) · [深色图](system-architecture.dark.png) | [`system-architecture.json`](system-architecture.json) | [架构总览](overview.md) · [2026-12-20 升级变更](changes/2026-12-20-durable-agent-runtime-upgrade.md) |
| **L2 Mesh 接入 1/3** | 发现、权限与 SSH 预检 | `sequence` | [交互时序图](tailscale-onboarding-discovery.html) · [浅色图](tailscale-onboarding-discovery.light.png) · [深色图](tailscale-onboarding-discovery.dark.png) | [`tailscale-onboarding-discovery.sequence.json`](tailscale-onboarding-discovery.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 Mesh 接入 2/3** | Bridge、部署与身份认证 | `sequence` | [交互时序图](tailscale-onboarding-enrollment.html) · [浅色图](tailscale-onboarding-enrollment.light.png) · [深色图](tailscale-onboarding-enrollment.dark.png) | [`tailscale-onboarding-enrollment.sequence.json`](tailscale-onboarding-enrollment.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 Mesh 接入 3/3** | 能力验证与工作区目标 | `sequence` | [交互时序图](tailscale-onboarding-readiness.html) · [浅色图](tailscale-onboarding-readiness.light.png) · [深色图](tailscale-onboarding-readiness.dark.png) | [`tailscale-onboarding-readiness.sequence.json`](tailscale-onboarding-readiness.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 核心流程** | 定时调度与渠道主动投递（ACP 接纳时先登记 outbox 所有权，最终回复由 outbox 独占投递） | `workflow` | [调度工作流](scheduled-delivery-workflow.html) · [浅色图](scheduled-delivery-workflow.light.png) · [深色图](scheduled-delivery-workflow.dark.png) | [`scheduled-delivery-workflow.json`](scheduled-delivery-workflow.json) | [定时投递架构](scheduled-delivery.md) · [2026-11-05 去重时序变更](changes/2026-11-05-scheduled-delivery-admission.md) |
| **L2 核心流程** | ACP 会话与沙箱桥接时序 | `sequence` | [通信时序图](acp-session-flow.html) · [浅色图](acp-session-flow.light.png) · [深色图](acp-session-flow.dark.png) | [`acp-session-flow.sequence.json`](acp-session-flow.sequence.json) | [ACP 协议运行时](acp-protocol.md) |
| **L2 核心流程** | 确定性技能路由与工具索引 | `workflow` | [路由工作流](skill-router.html) · [浅色图](skill-router.light.png) · [深色图](skill-router.dark.png) | [`skill-router.workflow.json`](skill-router.workflow.json) | [Core 内核与插件](local-core-kernel.md) |
| **L2 核心流程** | 管家 Channel 入口、按运行授权的 LAC 工作区委派、审批诊断与提醒、持久跟踪及验收（兼容旧 Channel 委派） | `workflow` | [管家工作流](butler-orchestration.html) · [浅色图](butler-orchestration.light.png) · [深色图](butler-orchestration.dark.png) | [`butler-orchestration.workflow.json`](butler-orchestration.workflow.json) | [管家模块与 API](butler-orchestration.md) |
| **L3 状态模型** | Agent Run 执行状态机（旧投影 + 受管 canonical 生命周期、验收完成门禁、租约续租与过期接管、停机/重启停泊与未派发审批取消、父子结算唤醒、终态 usage 结算与 Operation 终止屏障/取消清理） | `lifecycle` | [状态转移图](agent-run-lifecycle.html) · [浅色图](agent-run-lifecycle.light.png) · [深色图](agent-run-lifecycle.dark.png) | [`agent-run.lifecycle.json`](agent-run.lifecycle.json) | [状态所有权](state-ownership.md) · [2026-12-20 升级变更](changes/2026-12-20-durable-agent-runtime-upgrade.md) |
| **L2 受管外部执行** | 外部/OpenAI Run 的认证、幂等接纳（含 acceptance 归一化与完成门禁）、路由守卫/身份映射、Attempt 围栏/续租、托管显式权限 Operation 与 observed 自动审批（审批写入围栏、终止屏障）、reconciliation HTTP、精确事件游标 SSE（含慢客户端背压）、重启/停机停泊、上下文检查点、write child 合并门禁与父子唤醒 | `workflow` | [受管外部执行流程](managed-external-execution.html) · [浅色图](managed-external-execution.light.png) · [深色图](managed-external-execution.dark.png) | [`managed-external-execution.workflow.json`](managed-external-execution.workflow.json) | [2026-12-20 升级变更](changes/2026-12-20-durable-agent-runtime-upgrade.md) · [架构事实](../architecture.md) |
| **L2 持久执行** | 提交、历史分页、窗口化运行快照、SSE 背压、Pi Durable 与逐次写入审批 | `workflow` | [持久执行流程](durable-execution-workflow.html) · [浅色图](durable-execution-workflow.light.png) · [深色图](durable-execution-workflow.dark.png) | [`durable-execution.workflow.json`](durable-execution.workflow.json) | [持久执行记录](changes/2026-10-03-durable-execution.md) · [聊天会话切换变更](changes/2026-10-31-chat-detail-flicker.md) · [写入审批变更](changes/2026-10-04-pi-durable-write-approval.md) |
| **L2 远程调用** | 远程工作区通过 MCP 与独立 CLI 调用主机 LAC | `workflow` | [LAC 控制流程](remote-lac-control.html) · [浅色图](remote-lac-control.light.png) · [深色图](remote-lac-control.dark.png) | [`remote-lac-control.workflow.json`](remote-lac-control.workflow.json) | [远程 LAC 变更记录](changes/2026-10-12-remote-lac-routing.md) |
| **L2 远程调用** | Mesh 稳定 operationId、设备回执与断线恢复 | `sequence` | [回执恢复时序](changes/2026-10-25-mesh-operation-recovery.html) | [`2026-10-25-mesh-operation-recovery.sequence.json`](changes/2026-10-25-mesh-operation-recovery.sequence.json) | [Mesh 操作恢复记录](changes/2026-10-25-mesh-operation-recovery.md) |


## Mesh Device Plane

[Mesh](mesh.md) describes Core-owned device pairing and request history, outbound node connections, read-only file capabilities and explicitly enabled command execution. Stable `operationId` deduplicates caller retries; a negotiated node-local receipt journal lets Core recover saved results after reconnect without replaying effects. The original dispatch status remains visible, and the crash window before a durable receipt stays unknown. The Mesh page reads node metadata without a Mesh admin token; pairing, revocation, execution and operation lookup remain protected. Remote-workspace agents use the host LAC dispatcher through structured MCP queries or standalone allowlisted `lac` commands; ordinary Shell execution remains node-bound. Remote tool requests do not change ACP run routing.

## Main Layers

### Renderer

- lives in `apps/web/`
- renders Dashboard, Workspace, Threads, Knowledge
- consumes AgentDock Daemon runtime and SSE events via `@agentdock/sdk`

### Electron

- lives in `apps/desktop/`
- opens the desktop window
- starts AgentDock Daemon as a local companion process
- does not own chat routing or platform gateway logic

### AgentDock Daemon

- lives in `apps/daemon/`
- exposes `/api/local/v1/*`
- owns thread routing, SQLite persistence, ACP streaming, scheduler execution, channel ingress/delivery, sandbox launch, coding standards materialization, and external API mappings
- provides multi-scope rule pack loading, security scan gates (T01-T04), Ponytail 5-level decision ladder rendering, and non-destructive materialization into target instruction files (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`)

#### Control-Plane Security

- `runtime/auth/*` classifies routes (public/control/external/hook/capability) and enforces default-required authentication: constant-time bearer checks, external principals, HttpOnly `SameSite=Strict` sessions with `X-AgentDock-CSRF`, bounded login attempts, exact-origin CORS, and fail-closed host checks.
- `security/*` owns SecretStore (AES-256-GCM ciphertext with AAD/key versions; master key from env/file or owner-only generated `runtime/secrets.key`), public secret masking, webhook token hashing, log redaction, and daemon-private env stripping.
- Desktop main pre-creates/loads owner-only `<userData>/runtime/secrets.key` (`0600` on POSIX) and `api-token` before daemon spawn, passes both `AGENTDOCK_API_TOKEN_FILE` and `AGENTDOCK_SECRETS_KEY_FILE`, reuses them on restart, rejects loose permissions or symlinks, and injects `Authorization` only for the exact Core origin; renderer/preload receive no credential. The Web login UI itself is unchanged.

#### Canonical Execution Authority and Managed External Runs

- `execution/run-contracts.ts`, `run-coordinator.ts`, `sqlite-run-store.ts`, and `managed-run-authority.ts` provide canonical Run lifecycle, one active fenced Attempt (epoch/owner/lease/boot), append-only `(run_id, seq)` events, idempotent principal/scope admission, and deterministic legacy status projections.
- `AGENTDOCK_EXECUTION_LEDGER_MODE=compatibility` (default) keeps the legacy writer; `managed` enables the canonical path for `AGENTDOCK_MANAGED_RUNTIME_ALLOWLIST` runtimes. Non-external routes additionally require `AGENTDOCK_MANAGED_ROUTE_ALLOWLIST` (default `external`). `RouteOwnershipGuard` serializes per-thread admission and blocks active compatibility↔managed flips, and explicit identity mappers bind external, ACP, Automation, Scheduler, Butler, Pi Durable and Mesh outer identities to canonical Runs/Operations. Active managed Runs are parked in `needs_reconciliation` on restart and graceful shutdown, never blindly replayed; graceful close drains dispatchers/sessions/sweeps, flushes managed Operations, parks owned active Runs with `core_shutdown`, stops lease heartbeats and closes coordinators while preserving `queued`/`waiting_dependency`. Startup runs `recoverAfterRestart`, `reconcileInterruptedRuns` and `reconcileTerminalChildren()` before durable/submission resume so terminal children can wake waiting parents; restart cancels undispatched managed `waiting_approval`/`accepted` Operations fence-free with `process_restart_before_dispatch` and cancels pending approvals, while `dispatching`/`running` become `unknown → needs_reconciliation`. `completed`/`failed`/`canceled` terminal transitions reject any non-terminal `tool_operations` (including observed), active/blocked batches and open/in-progress reconciliation cases and settle usage reservations in the same transaction; `canceled` first closes active observed projections (`waiting_approval`/`accepted`/`dispatching`/`running`) in the same transaction while `unknown`/`needs_reconciliation` and managed Operations remain blockers. Migrations 001–010 run in one immediate SQLite transaction with checksum/`user_version` validation; migration 010 adds `tool_operations.sandbox_resource_id` with partial index `idx_tool_operations_sandbox_resource`; real two-connection lock contention waits within `busy_timeout` or fails closed with no migration ledger, DDL or `user_version` residue.
- External Run creation is principal-scoped and idempotent; managed admission normalizes optional `acceptance.required_verifications` into idempotency identity, and successful completion requires each required kind's latest verification to pass with an aligned Workspace manifest/digest and bound artifacts (otherwise the completion transaction rolls back with `RUN_ACCEPTANCE_NOT_SATISFIED`). `/external/runs/:runId/snapshot` and managed SSE expose `lifecycleState`, `attempt`, `lastEventSeq`, `eventsStartSeq`, `continuity`, `recovery`, sequence-cursor events, and `resync_required`. Exact managed SSE emits a fresh snapshot with `id=lastEventSeq` when no cursor is supplied; a valid `Last-Event-ID` skips the snapshot and directly replays `external.run.event` entries after the cursor; out-of-retention/non-contiguous history or slow-client overflow emits `resync_required` with a fresh snapshot whose event `id`, `afterSeq`, `lastEventSeq` and embedded snapshot watermark are aligned to the new watermark (`afterSeq` is that new watermark). Malformed or negative cursors return 400, stalled clients are bounded/disconnected, and compatibility cursor requests report `compatibility_run_has_no_event_ledger`. See [managed external execution workflow](managed-external-execution.html).
- Managed and observed Operations are wired: concurrent explicit `session/request_permission` requests on managed/fenced ACP Runs coalesce within a short window into one Operation batch with an approval intent per member before cards are emitted; cards are presented sequentially, and missing/mismatched stable call ids or canonicalized input fail closed. Approval presentation and resolution writes require an authoritative Run/Attempt/epoch/owner/boot/lease fence, resolution revalidates fence/session/binding, and transport release happens only inside `dispatchBatch` after every batch member has a decision and batch validation passes. Interrupt/close sweeps undispatched approvals; restart cancels undispatched `waiting_approval`/`accepted` Operations with `process_restart_before_dispatch` and pending approvals, while `dispatching`/`running` park as `unknown → needs_reconciliation`. Provider completion with a failed local commit stays `dispatching` without a second dispatch and restarts into `needs_reconciliation`; scoped idempotent retry reuses `operationId`/`idempotencyScope`/`inputDigest` with a fresh `executionId`, while external exactly-once ultimately depends on provider honoring that effect identity. `tool_operations.sandbox_resource_id` (migration `010`) resolves an explicit non-empty binding first, otherwise an active non-tombstoned/non-deleted resource bound to the Run, then a matching per-thread/workspace/principal binding; observed bindings are immutable, explicit bindings are validated on replay, and `operation.intent`/`operation.state_changed` events persist the binding. Auto-approved paths — `bypassPermissions`, remembered allow-all and other non-explicit calls — plus Mesh lookup remain observed-only (`observationMode=observed`, `toolReplaySafe=false`); startup runs `recoverAfterRestart`, turn dispatch calls `assertTurnAllowed`, and terminal barriers reject unresolved `tool_operations`, active/blocked batches and open/in-progress reconciliation cases with the cancellation cleanup above. Authenticated HTTP lists `/external/runs/:runId/operations` and `/external/runs/:runId/reconciliation-cases`, resolves cases with `expectedVersion`, and resolves operation-bound approvals through the authoritative resolver (unbound approvals keep legacy resolution). Limits: approvals are presented sequentially and each still requires an explicit decision (no autonomous approval, multi-tool dispatcher or replay), no proactive pending-approval expiry sweeper, in-memory ACP approval bindings, and external non-local approval resolution cannot release a live ACP transport.
- `sandbox-manager.ts` + `durable-sandbox-lifecycle.ts` + `sandbox-resource-controller.ts` (migration `003`) are wired into sandbox launches when `AGENTDOCK_SANDBOX_DB_PATH` is configured; unconfirmed deletes preserve state/capacity. `per_thread` reuse (when `lifecycle === 'per_thread'` and `stateScope !== 'run'`) uses one stable thread-scoped resource with `runId` excluded from the resource ID/binding, create env and metadata; exclusive thread binding rejects cross-workspace/cross-principal reuse, concurrent Runs serialize on the durable claim lease and wait or fail closed on timeout, and cleanup reconciles and releases the lease instead of destroying; `per_run` remains isolated and tombstoned after confirmed destroy. OpenSandbox create stamps `agentdockProviderInstance`; markerless create/lookup/observe/preflight-destroy responses and marked foreign instances fail closed, parking as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` (foreign provider ID parks `SANDBOX_PROVIDER_ID_MISMATCH`) without deletion or capacity release. OpenSandbox reports `lookupByResourceId=true`, `strongLookupConsistency=false`, `confirmedDestroy=true`, and `detectsProviderReplacement=false` because there is no server-side replacement proof and legacy markerless resources are no longer inferred to belong to the current instance. Destroy blockers and unconfirmed-cancellation checks match `tool_operations.sandbox_resource_id` directly or Runs matching the resource's run/thread/workspace/principal binding, so per-thread resources protect active/unknown Operations. `sandbox-resource-operator.ts` and `runtime/handlers/sandbox-operator-handler.ts` expose authenticated list/get/reconcile and audited GC (`apply` explicit, default dry-run, skipping unknown state, unresolved create outcomes, active bindings/Operations and unconfirmed destroys). Managed/durable boundaries strip model-provider and configured control-plane credentials from launch/create env and reject literal credential args; legacy non-durable OpenSandbox may still materialize provider keys, and `credentialIsolation=false` remains because no run-scoped model proxy exists (managed sandbox model calls fail closed).
- `ThreadSubmissionDispatcher` invokes `evidence/*` (migration `008`) to capture managed completion workspace versions. Current Workspace evidence may deliver; stale evidence allows only an explicitly supplied non-empty subset of artifacts pinned to the cited Workspace version (`artifact_ids` / `DeliveryIntent.evidence.artifactIds`), while omitted, empty, unpinned or cross-version bindings fail closed pending renewed verification. Authenticated evidence HTTP is wired for `/evidence/workspace-versions`, `/evidence/artifacts`, `/evidence/verifications` (including delivery check), and `/runs/:runId/evidence`; automatic verification/artifact producers are not yet wired.
- `GET /diagnostics/metrics` is authenticated and returns aggregate metrics/SLOs derived from authoritative Run events, Operations, sandbox resources and usage reservations (queue duration, active/expired leases, lease loss, unknown Operations, oldest parked Run, sandbox ready/reclaim/unknown/orphan/lease counts, accepted-task success, successful-task cost, pending/unknown reservations); no Run or principal labels are used. Terminal Run transitions and reconciliation abandonment settle usage reservations transactionally (`known → applied`, pending → `unknown` with `run_terminal_without_usage_settlement`); managed dispatch creates a request-keyed prompt reservation, and the orchestrator transactionally creates/settles child-budget reservations from `cost_events` (no generic public reservation-creation route).
- ContextProjection (`context/*`, `acp/managed-context-prompt.ts`) and `SqliteRunOrchestrator` (`orchestration/run-orchestrator.ts`, parent/child links in migration `009` `run_relationships`, depth/fanout, budget reservation, cancellation propagation, waiting-lease release, workspace branch/serialization policy) are **production-wired**. `prepareManagedRunDispatch` persists a fenced per-Run projection; live ACP prompt injection prepends a bounded `NON-AUTHORITATIVE` checkpoint only when projection run/attempt matches the active Attempt, preserves original content parts, and falls back to the raw prompt on stale/missing/error paths; raw committed history and explicit approvals remain authoritative. Orchestrator paths are live for managed child settlement, parent wake (`waiting_dependency → queued`), startup `reconcileTerminalChildren()` before resume, cancellation/descendant interruption and transactional child budget settlement from `cost_events` (missing/malformed usage becomes `unknown`, not zero). Write children require `mergePolicy=validated_merge`, `serialization=serial`, and a configured merge validator; otherwise creation fails closed. No production autonomous child-spawn/delegation caller invokes `createChildRelationship` yet. The deterministic harness (`tests/agent-evals/harness.ts`) remains standalone; no PostgreSQL adapter exists (`[N/A]`).
- Runtime status reports `sandboxCapabilities` honestly (`credentialIsolation=false`, `warmPool=false`, `effectiveWarmPoolSize=0`). Managed/durable sandbox requests strip model-provider and configured control-plane credentials and reject literal credential args; legacy non-durable OpenSandbox may still materialize provider keys, and `credentialIsolation=false` remains because no run-scoped model proxy exists (managed sandbox model calls fail closed).

AgentDock Daemon exposes external run APIs under `/api/local/v1/external/*`:

- `POST /external/projects` creates or reuses an external workspace mapping.
- `POST /external/runs` ensures the workspace/thread, sends the prompt, and returns the run id, per-run SSE URL, snapshot URL, `last_event_seq`, and optional attempt/recovery detail.
- `GET /external/runs/:runId/snapshot` returns authoritative lifecycle/attempt/event-watermark/recovery state for the Run.
- `GET /external/runs/:runId/events` has exact managed cursor semantics: no cursor emits `external.run.snapshot` with SSE `id=lastEventSeq`; valid `Last-Event-ID` skips the snapshot and directly replays `external.run.event` after the cursor; out-of-retention/non-contiguous history or slow-client overflow emits an aligned fresh-snapshot `external.run.resync_required` (`id`, `afterSeq`, `lastEventSeq` and embedded snapshot watermark all match the new watermark, with `afterSeq` equal to it), and stalled clients are bounded. Compatibility Runs keep legacy `external.run.stream` projection replay and report `compatibility_run_has_no_event_ledger` for supplied cursors.
- `GET /external/runs/:runId/operations` lists Run-scoped managed explicit-permission and observed auto-approved Operations, batches, approvals and reconciliation cases for visibility and audit; `GET /external/runs/:runId/reconciliation-cases`, `POST /external/runs/:runId/reconciliation-cases/:caseId/resolve` (version-checked) and `POST /external/runs/:runId/approvals/:approvalId/resolve` expose reconciliation and operation-bound approval resolution (observed rows carry `toolReplaySafe=false`).

Additional authenticated control surfaces:

- Sandbox operator: `GET /sandboxes`, `GET /sandboxes/:id`, `POST /sandboxes/:id/reconcile`, `POST /sandboxes/gc` (audited; GC requires explicit `apply`, default dry-run).
- Workspace evidence: `GET/POST /evidence/workspace-versions`, `POST /evidence/artifacts`, `GET /evidence/artifacts/:artifactId`, `POST /evidence/verifications`, `GET /evidence/verifications/:verificationId/delivery-check` (repeatable or comma-separated `artifact_ids`; stale Workspace delivery requires an explicit non-empty subset pinned to the cited version), `GET /runs/:runId/evidence`.
- Metrics: `GET /diagnostics/metrics`.

Cloud sandbox mode is configured on projects and materialized at runtime:

- sandbox providers select OpenSandbox connection details and auth env.
- runtime images select the agent ACP image, bridge transport, ports, and mount paths.
- AgentDock Daemon mounts workspace and agent state, starts the sandbox through OpenSandbox, and communicates with the container through HTTP NDJSON ACP.
- `warm_pool_size` is reserved/unsupported (effective 0). `per_thread` reuse (when `lifecycle === 'per_thread'` and `stateScope !== 'run'`) uses one stable thread-scoped resource with `runId` excluded from the resource ID/binding, create env and metadata; exclusive thread binding rejects cross-workspace/cross-principal reuse, concurrent Runs serialize on the durable claim lease and wait or fail closed on timeout, and cleanup reconciles and releases the lease instead of destroying; `per_run` remains isolated and tombstoned after confirmed destroy. OpenSandbox create stamps `agentdockProviderInstance`; markerless create/lookup/observe/preflight-destroy responses and marked foreign instances fail closed, parking as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` (foreign provider ID parks `SANDBOX_PROVIDER_ID_MISMATCH`) without deletion or capacity release, and the provider still reports `confirmedDestroy=true` / `detectsProviderReplacement=false` because server-side replacement proof is absent and markerless resources are no longer inferred to belong to the current instance. `tool_operations.sandbox_resource_id` (migration `010`) and matching Run binding filters protect active/unknown Operations from destroy/GC. Managed/durable boundaries strip model-provider and configured control-plane credentials from launch/create env and reject literal credential args; legacy non-durable OpenSandbox may still materialize provider keys, and `credentialIsolation=false` remains because no run-scoped model proxy exists (managed sandbox model calls fail closed).

AgentDock Daemon keeps scheduler responsibilities split by lifecycle:

- `ScheduledJobApplicationService` resolves scheduled job create/update input and derives channel routes from thread bindings.
- `SchedulerService` owns due polling, run concurrency, and adapter selection.
- `ScheduledConversationExecutor` turns a scheduled job into an ACP conversation and injects the channel runtime environment for the run.
- `channel-execution-policy.ts` resolves same-thread or side-thread targets for channel jobs.
- `ScheduledBridgeSession` binds the scheduled ACP session to the channel route for Lark/Weixin progress and permission cards. When ACP admits a channel automation run, the executor registers its run id before dispatch so the outbox owns final delivery and the gateway suppresses the live final reply.
- Platform scheduler adapters select delivery mode. Local uses `thread-only`; Lark/Weixin use `bridge-stream` while preserving instance ids for delivery.

See [Scheduled Delivery Architecture](scheduled-delivery.md) for the full route and delivery model.

See [Cloud Sandbox And External Agent API](cloud-sandbox-and-external-api.md) for sandbox launch, external workspace mapping, and per-run SSE details.

### Shared Packages

- `packages/contracts`: shared API, desktop models, and cross-process data contracts (`@agentdock/contracts`)
- `packages/sdk`: AgentDock Daemon client SDK (`@agentdock/sdk`)
- `packages/knowledge`: knowledge base abstraction and vector search abstractions (`@agentdock/knowledge`)
- `packages/plugin-sdk`: plugin, agent runtime, channel, scheduler, monitor, and sandbox launch contracts (`@agentdock/plugin-sdk`)

## Runtime Model

The renderer uses one of two local providers:

- `electron`: desktop shell is available
- `local_core`: direct Local AI Core access is available

Both providers target the same Local AI Core API surface.

### Android Mobile Screen Lifecycle

[L2 Android screen flow](mobile-screen.workflow.html) ([typed source](mobile-screen.workflow.json)) records task-owned acquisition, Core heartbeat and device-local cleanup. ACP runPrompt owns the lifecycle through an independent screen coordinator and existing executeMesh transport; this adds no persisted state or scheduler/skill-router changes. [Session change record](changes/2026-10-04-mobile-screen-session.md) records the ownership and visible feedback upgrade.
