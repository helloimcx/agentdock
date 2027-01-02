# AgentDock Architecture

## Summary

AgentDock now runs as a Local AI Core-first desktop app:

- Electron is only the desktop shell
- Local AI Core owns runtime, threads, streaming, knowledge, scheduler state, native channel ingress, sandbox launch, and external run mappings
- The renderer talks to Local AI Core APIs directly or through the Electron shell
- External systems can use Local AI Core APIs directly without driving renderer or Electron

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
  renderer[React / Web and Core SDK] -->|REST / SSE| api
  channels[Lark / Weixin] --> api
  external[External clients] --> api
  api --> kernel[Core kernel and workspace router]
  api --> butler[Butler orchestration]
  butler -->|Persist goals, progress, priority and queue age| sqlite
  butler -->|Owner task info: queue reason, blocker and position| sqlite
  butler -->|Core: run-scoped noninteractive worker| acp
  butler -->|Pending approval: ID · reason · 5m reminder| sqlite
  butler -->|Legacy Channel: bot mentions / callbacks| channels
  butler -->|Task, report, checkpoint, next check and lease| sqlite
  kernel --> sqlite[(SQLite)]
  kernel --> acp[ACP session runtime]
  agents -.->|Hermes stderr 400/402 → run.failed| acp
  kernel --> scheduler[Scheduler / Automation]
  scheduler --> acp
  acp --> agents[Local Pi / Codex / Claude / Hermes]
  agents -.->|Explicit workspace memory provider (MCP)| memory[Private Memory MCP · local embedding and vector storage]
  agents -->|Standalone lac / structured MCP over stdio| lac[LAC Host Dispatcher]
  lac -->|Allowlisted CLI handlers · host workspace/thread context| api
  kernel -->|稳定提交身份| durable[可选 Pi Durable worker]
  durable --> pidb[(SQLite 默认 / 本机 PG 专用 schema)]
  durable -->|OpenAI 兼容 HTTPS| provider[已配置模型服务]
  acp --> sandbox[OpenSandbox]
  api -->|Read-only nodes · admin / scoped Shell auth| mesh[Mesh Gateway / Dispatcher]
  acp -.->|Remote Shell: signed node-scoped token| mesh
  mesh --> kernel
  nodes[Mac / Linux / Windows / Android A11y nodes] -->|Outbound WebSocket: result / saved receipt| mesh
  mesh -->|Execute / cancel / receipt query| nodes
  nodes --> receipt[(Private bounded receipt SQLite)]
  nodes -.->|Run-owned screen lease| screen[Visible status and target feedback]
```

Pi Durable 通过 Local AI Core 的单一 worker 接入；所有 Durable threads 共用一个 Harness，默认 `runtime/pi-durable.sqlite`；新隔离 Core 可显式选择本机 PostgreSQL 专用 schema，单写者与拒绝回退保持不变。每个 thread 保持独立 Conversation。工作区写入经 Core 的逐次审批、路径与基线校验后由 Core 原子落盘；shell、文件删除、任意 MCP、sandbox 仍不可用；显式选择私有记忆 HTTP MCP 时，Pi Native 试验开放 search/list/get/add。详细边界见[架构事实](../architecture.md)、[持久执行记录](changes/2026-10-03-durable-execution.md)和[写入审批变更](changes/2026-10-04-pi-durable-write-approval.md)。

工作区列表由 Daemon 逐项解析路由。某工作区引用缺失的模型服务商时，列表仍返回其他工作区，并在受影响条目的 API 响应中附上不可用原因。管家页面独立加载已保存配置和 Bot 列表。见 [#236 架构变更](changes/2026-11-06-workspace-list-degradation.md)。

## 架构资产矩阵 (Architecture-as-Code Matrix)

AgentDock 采用 Archify 建立多层活文档架构资产矩阵，并通过 `pnpm lint:arch` 在持续集成中严格校验：

| 层级 | 领域 / 模块 | 图表类型 | 交付物 (HTML / 图像) | 规范源文件 (JSON) | 对应设计文档 |
|---|---|---|---|---|---|
| **L1 全局系统** | 端到端系统架构、工作区列表错误隔离与 Mesh | `architecture` | [交互全景图](system-architecture.html) · [浅色图](system-architecture.light.png) · [深色图](system-architecture.dark.png) | [`system-architecture.json`](system-architecture.json) | [架构总览](overview.md) |
| **L2 可选记忆插件** | 工作区选择与授权、单进程 Mem0 / FastEmbed / Qdrant Local | `architecture` | [交互图](private-memory-mcp.html) · [浅色图](private-memory-mcp.light.png) · [深色图](private-memory-mcp.dark.png) | [规范](private-memory-mcp.architecture.json) | [插件部署指南](../../tools/memory-mcp/README.md) |
| **L2 Mesh 接入 1/3** | 发现、权限与 SSH 预检 | `sequence` | [交互时序图](tailscale-onboarding-discovery.html) · [浅色图](tailscale-onboarding-discovery.light.png) · [深色图](tailscale-onboarding-discovery.dark.png) | [`tailscale-onboarding-discovery.sequence.json`](tailscale-onboarding-discovery.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 Mesh 接入 2/3** | Bridge、部署与身份认证 | `sequence` | [交互时序图](tailscale-onboarding-enrollment.html) · [浅色图](tailscale-onboarding-enrollment.light.png) · [深色图](tailscale-onboarding-enrollment.dark.png) | [`tailscale-onboarding-enrollment.sequence.json`](tailscale-onboarding-enrollment.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 Mesh 接入 3/3** | 能力验证与工作区目标 | `sequence` | [交互时序图](tailscale-onboarding-readiness.html) · [浅色图](tailscale-onboarding-readiness.light.png) · [深色图](tailscale-onboarding-readiness.dark.png) | [`tailscale-onboarding-readiness.sequence.json`](tailscale-onboarding-readiness.sequence.json) | [Mesh 接入边界](mesh.md) · [接入变更](changes/2026-10-25-tailscale-one-click-onboarding.md) |
| **L2 核心流程** | 定时调度与渠道主动投递（ACP 接纳时先登记 outbox 所有权，最终回复由 outbox 独占投递） | `workflow` | [调度工作流](scheduled-delivery-workflow.html) · [浅色图](scheduled-delivery-workflow.light.png) · [深色图](scheduled-delivery-workflow.dark.png) | [`scheduled-delivery-workflow.json`](scheduled-delivery-workflow.json) | [定时投递架构](scheduled-delivery.md) · [2026-11-05 去重时序变更](changes/2026-11-05-scheduled-delivery-admission.md) |
| **L2 核心流程** | ACP 会话、沙箱桥接与 Hermes 400/402 失败回传及会话隔离 | `sequence` | [通信时序图](acp-session-flow.html) · [浅色图](acp-session-flow.light.png) · [深色图](acp-session-flow.dark.png) | [`acp-session-flow.sequence.json`](acp-session-flow.sequence.json) | [ACP 协议运行时](acp-protocol.md) · [Hermes 会话隔离变更](changes/2026-12-25-hermes-acp-session-quarantine.md) |
| **L2 核心流程** | 确定性技能路由与工具索引 | `workflow` | [路由工作流](skill-router.html) · [浅色图](skill-router.light.png) · [深色图](skill-router.dark.png) | [`skill-router.workflow.json`](skill-router.workflow.json) | [Core 内核与插件](local-core-kernel.md) |
| **L2 核心流程** | 管家 Channel 入口、按运行授权的 LAC 工作区委派、并发优先队列、排队原因/阻塞者/位置/时间、审批诊断与提醒、持久跟踪及验收 | `workflow` | [管家工作流](butler-orchestration.html) · [浅色图](butler-orchestration.light.png) · [深色图](butler-orchestration.dark.png) | [`butler-orchestration.workflow.json`](butler-orchestration.workflow.json) | [管家模块与 API](butler-orchestration.md) |
| **L3 状态模型** | Agent Run 执行状态机 | `lifecycle` | [状态转移图](agent-run-lifecycle.html) · [浅色图](agent-run-lifecycle.light.png) · [深色图](agent-run-lifecycle.dark.png) | [`agent-run.lifecycle.json`](agent-run.lifecycle.json) | [状态所有权](state-ownership.md) |
| **L2 持久执行** | 提交、历史分页、窗口化运行快照、SSE 背压、Pi Durable SQLite / 本机 PG 与逐次写入审批 | `workflow` | [持久执行流程](durable-execution-workflow.html) · [浅色图](durable-execution-workflow.light.png) · [深色图](durable-execution-workflow.dark.png) | [`durable-execution.workflow.json`](durable-execution.workflow.json) | [持久执行记录](changes/2026-10-03-durable-execution.md) · [聊天会话切换变更](changes/2026-10-31-chat-detail-flicker.md) · [写入审批变更](changes/2026-10-04-pi-durable-write-approval.md) · [PG 试验变更](changes/2027-01-02-pi-durable-postgres.md) |
| **L2 Core PG 试验** | 隔离 HTTP / SSE、事务准入、FIFO租约、回执恢复、终态合成迁移 | `workflow` | [交互式图](core-pg-execution-pilot.html) · [浅色图](core-pg-execution-pilot.light.png) · [深色图](core-pg-execution-pilot.dark.png) | [`core-pg-execution-pilot.workflow.json`](core-pg-execution-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-execution-pilot.md) |
| **L2 Core PG 审批与投递** | 审批 epoch、审计、原子 final/outbox、attempt fencing、未知回执核对 | `workflow` | [交互式图](core-pg-effects-pilot.html) · [浅色图](core-pg-effects-pilot.light.png) · [深色图](core-pg-effects-pilot.dark.png) | [JSON](core-pg-effects-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-effects-pilot.md) |
| **L2 Core PG 调度** | 到期游标、Thread 归属互斥 / 冲突隔离、评估和 Owner、Core 准入、final/outbox、本地确认 | `workflow` | [交互式图](core-pg-scheduler-pilot.html) · [浅色图](core-pg-scheduler-pilot.light.png) · [深色图](core-pg-scheduler-pilot.dark.png) | [JSON](core-pg-scheduler-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-scheduler-pilot.md) |
| **L2 Core PG Event Monitor** | 可信事件准入、持久收件箱、唤醒与续聊 | `workflow` | [交互式图](core-pg-event-monitor-pilot.html) · [浅色图](core-pg-event-monitor-pilot.light.png) · [深色图](core-pg-event-monitor-pilot.dark.png) | [JSON](core-pg-event-monitor-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-event-monitor-pilot.md) |
| **L2 Core PG Observability** | 原生执行 Trace、提交级 Token 和预算估算 | `workflow` | [交互式图](core-pg-observability-pilot.html) · [浅色图](core-pg-observability-pilot.light.png) · [深色图](core-pg-observability-pilot.dark.png) | [JSON](core-pg-observability-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-observability-pilot.md) |
| **L2 Core PG Channel Delivery** | 最终回复、原子 Outbox、可靠回执与人工恢复 | `workflow` | [交互式图](core-pg-channel-delivery-pilot.html) · [浅色图](core-pg-channel-delivery-pilot.light.png) · [深色图](core-pg-channel-delivery-pilot.dark.png) | [JSON](core-pg-channel-delivery-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-channel-delivery-pilot.md) |
| **L2 Core PG Channel** | 私聊准入、配对、专属会话与原子消息去重 | `workflow` | [交互式图](core-pg-channel-pilot.html) · [浅色图](core-pg-channel-pilot.light.png) · [深色图](core-pg-channel-pilot.dark.png) | [JSON](core-pg-channel-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-channel-pilot.md) |
| **L2 Core PG Identity** | Workspace 固定路由、Provider 加密与版本、只读权限、元数据投影 | `workflow` | [交互式图](core-pg-identity-pilot.html) · [浅色图](core-pg-identity-pilot.light.png) · [深色图](core-pg-identity-pilot.dark.png) | [JSON](core-pg-identity-pilot.workflow.json) | [试验变更](changes/2027-01-02-core-pg-identity-pilot.md) |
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

AgentDock Daemon exposes external run APIs under `/api/local/v1/external/*`:

- `POST /external/projects` creates or reuses an external workspace mapping.
- `POST /external/runs` ensures the workspace/thread, sends the prompt, and returns the run id and per-run SSE URL.
- `GET /external/runs/:runId/events` streams the run snapshot and bridge updates for that run.

Cloud sandbox mode is configured on projects and materialized at runtime:

- sandbox providers select OpenSandbox connection details and auth env.
- runtime images select the agent ACP image, bridge transport, ports, and mount paths.
- AgentDock Daemon mounts workspace and agent state, starts the sandbox through OpenSandbox, and communicates with the container through HTTP NDJSON ACP.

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
