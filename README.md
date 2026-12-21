# AgentDock

[官网](https://helloimcx.github.io/agentdock/) · [下载桌面版](https://helloimcx.github.io/agentdock/#get) · [更新日志](CHANGELOG.md)

**English:** [README](README.en.md) · [Architecture](docs/architecture/public-overview.md) · [Agent Session recovery](docs/guides/agent-session-recovery.md) · [Cloud Sandbox demo](docs/demos/cloud-sandbox.md)

AgentDock 是一个多 Agent 协作平台。你可以在飞书里向管家交代目标，由它把任务分给不同工作区的 Agent，跟进执行进度并汇总结果。

## 运行模式

- **桌面模式** — Electron 作为壳进程启动本地 AgentDock Daemon，并加载桌面 UI
- **Daemon 模式** — 通过本地 `127.0.0.1:9831` 提供 runtime、chat、知识库与 Lark 网关能力

## 技术栈

React 19 · Electron 35 · Vite · TypeScript · Tailwind CSS · Zustand · i18next · react-markdown

## 系统架构

AgentDock 由 Electron 桌面壳 (`apps/desktop`)、React/Web 渲染入口 (`apps/web`)、AgentDock Daemon (`apps/daemon`)、OpenSandbox 云端运行层和外部 Agent API 组成。Electron 只负责桌面生命周期、窗口、本地 daemon 启动和仅对精确 Core 源注入的本地凭证，并在启动前预生成/校验 owner-only `runtime/secrets.key` 与 `0600` api-token；React/Web 通过 SDK (`@agentdock/sdk`) 访问需要认证的 AgentDock Daemon；AgentDock Daemon 统一管理 workspace、thread、run、ACP 流式事件、channel 网关、定时调度、durable sandbox 生命周期与 operator GC、加密 SecretStore 引用、workspace evidence 与外部系统映射。受管外部 Run 以 Run/Attempt/Event 账本、幂等接纳、路由所有权守卫与显式外层→内层身份映射、活跃租约续租、游标 SSE（无游标初连 snapshot、`Last-Event-ID` 直接续传、越界/溢出发对齐快照的 `resync_required` 与慢客户端有界缓冲）以及重启/优雅关闭停泊（`core_shutdown`）提供持久执行语义，兼容模式仍为默认写路径；managed 请求可声明 `acceptance.required_verifications` 并在完成前校验最新验证与钉选工件，终态在同一事务结算 usage reservations。云端 sandbox 模式通过 OpenSandbox 创建隔离容器，配置 `AGENTDOCK_SANDBOX_DB_PATH` 迁移数据库时由 durable controller 跟踪资源与未确认删除，支持 `per_thread` 线程级复用（串行租约、跨 Workspace/principal 拒绝），Operation 通过 `sandbox_resource_id`（migration 010）绑定 Sandbox 资源以保护销毁与 GC；OpenSandbox create 写入 `agentdockProviderInstance` 供观测对账，缺失 marker 或 foreign instance/provider 均 fail-closed 停泊为 `unknown`（不删除、不释放容量），能力报告 `confirmedDestroy=true` / `detectsProviderReplacement=false`，operator HTTP 提供审计化的 list/get/reconcile 与默认 dry-run 的 GC；managed/durable 启动边界会剥离 model-provider 与配置的控制面凭证并拒绝字面凭据参数，legacy non-durable OpenSandbox 仍可能 materialize provider key，`credentialIsolation=false`（无 run-scoped model proxy，managed sandbox 模型调用 fail closed）。外部系统可通过 `/api/local/v1/external/*` 创建或复用项目、发起 agent run，并通过 per-run SSE、快照、Operation/reconciliation HTTP 订阅或对账；并发显式 ACP permission 在短窗口内合并为一个 fenced Operation 批次并在发卡前持久化审批意图，审批卡按序展示、展示/解析写入均需权威 Run/Attempt/epoch/owner/boot/lease 围栏，且仅在整批决定完成并通过校验后于 `dispatchBatch` provider 回调内释放 transport，`bypassPermissions`/remembered allow-all/自动审批与 Mesh lookup 保持 observed Operations（`toolReplaySafe=false`），完成/失败/取消屏障同样阻断未决 observed Operations（取消同事务先关闭活跃 observed 投影），重启取消未派发审批并将已派发/运行转 `unknown → needs_reconciliation`，不存在自主多工具派发/重放或自动批准。`GET /api/local/v1/diagnostics/metrics` 提供不含 Run/principal 标签的聚合指标与 SLO；`ContextProjection` 已作为 fenced checkpoint 仅在匹配 active Attempt 时注入 live ACP prompt，`RunOrchestrator` 已接入子 Run 结算/父唤醒/启动补偿/递归取消/child budget（write child 需 validated merge 与 serial，无 merge validator 时 fail-closed；无自主 child-spawn 生产调用方），managed dispatch 创建请求键控 usage reservation，确定性评估仍为独立 harness；无 PostgreSQL 适配器。公共外部入口拒绝调用方注入 `runtime_env`。管家是用户对接的 Channel Bot；Core transport 通过受限的 `lac butler` 调用受管 Bot 绑定的工作区 Agent，并持久跟踪外部任务，旧的 Channel Bot 间消息委派仍可用。

<!-- project-setup:architecture-diagram:start -->
```mermaid
flowchart LR
  electron[Electron desktop shell] -->|Start| api[AgentDock Daemon API]
  electron -.->|Owner-only token · exact-origin Authorization| auth[Auth and route policy]
  renderer[React / Web and Core SDK] -->|Bearer or cookie + CSRF| auth
  auth -->|Authenticated principal| api
  api -->|SSE drain-aware revision updates| renderer
  channels[Lark / Weixin] --> api
  external[External clients] -->|External bearer principal| auth
  api -->|Workspace listing resolves routes per entry| kernel[Daemon kernel and workspace router]
  api --> butler[Butler orchestration]
  butler -->|Core: run-scoped noninteractive worker| acp
  butler -->|Pending approval: ID · reason · 5m reminder| sqlite
  butler -->|Legacy Channel: bot mentions / callbacks| channels
  butler -->|Task, report, checkpoint, next check and lease| sqlite
  kernel --> sqlite[(SQLite · migrations 001–010)]
  kernel --> secrets[(SecretStore · encrypted refs)]
  kernel --> ledger[(Run / Attempt / Event authority · lease heartbeat)]
  ledger --> sqlite
  kernel --> evidence[(Workspace evidence · migration 008 + HTTP)]
  evidence --> sqlite
  api -->|Managed external: snapshot or Last-Event-ID seq SSE| ledger
  api -->|Operations / reconciliation / approvals HTTP| ledger
  ledger -.->|diagnostics/metrics · 终态 usage 结算| api
  kernel --> acp[ACP session runtime]
  acp -->|fenced projection · NON-AUTHORITATIVE checkpoint| ctx[(ContextProjection / RunOrchestrator)]
  ctx -->|migration 009 · child settle · parent wake · startup reconcile| ledger
  acp -->|Operation 批次先于审批卡 · 重启取消/停泊| ledger
  kernel --> scheduler[Scheduler / Automation]
  scheduler -->|Admit run · register outbox ownership before dispatch| acp
  acp --> agents[Local Pi / Codex / Claude / Hermes]
  acp -->|durable lifecycle · managed/durable 去凭证 · NDJSON| sandboxctl[SandboxManager · durable resource controller]
  sandboxctl -->|per_thread 复用 · Operation 绑定 / GC 保护| sqlite
  sandboxctl --> sandbox[OpenSandbox]
  api -->|Sandbox operator · reconcile / GC · 审计| sandboxctl
  scheduler -->|Persist final report after ACP completion| outbox[(Delivery outbox · fixed destination)]
  outbox -->|Single final send · confirmed receipt| channels
  kernel -->|Typed submissions| durable[Pi Durable worker - optional]
  durable --> pidb[(One pi-durable.sqlite per Core data directory)]
  durable -->|Per-write approval request| kernel
  kernel -->|Approved atomic write| workspace[(Workspace files)]
  durable -->|OpenAI-compatible HTTPS| provider[Configured model provider]
  acp -.->|Remote Shell Proxy: node-scoped token / ACP fs bridge| mesh
  agents -->|Standalone lac / structured MCP over stdio| lac[LAC Host Dispatcher]
  lac -->|Allowlisted CLI handlers · host workspace/thread context| api
  api -->|Read-only nodes · admin / scoped Shell auth| mesh[Mesh Gateway / Dispatcher]
  mesh -->|Stable Peer.ID + current tailnet address| onboarding[Tailscale Onboarding Manager]
  onboarding -->|Strict host key · Node 22 bundle| ssh[Supervised OpenSSH]
  ssh -->|Loopback-only reverse forward| bridge[Expected-node Enrollment Bridge]
  bridge -->|One-time pairing · authenticated WebSocket| mesh
  mesh --> kernel
  nodes[Mac / Linux / Windows / Android A11y nodes] -->|Outbound WebSocket: result / saved receipt| mesh
  mesh -->|Execute / cancel / receipt query| nodes
  nodes --> receipt[(Private bounded receipt SQLite)]
  nodes -.->|Run-owned screen lease| screen[Visible status and target feedback]
```

当前架构提供交互式 [HTML 全景图](docs/architecture/system-architecture.html)、[管家 Bot 委托流程](docs/architecture/butler-orchestration.html)、[Android 亮屏流程](docs/architecture/mobile-screen.workflow.html)与 Mermaid 视图。架构视图同时标明管家任务和 Agent run 的归属、Core SQLite 与 Pi Durable 全局 SQLite 的边界，以及 Mesh 设备本地回执库。Mesh 的 [回执恢复时序](docs/architecture/changes/2026-10-25-mesh-operation-recovery.html)记录了按稳定 `operationId` 查询已保存结果的流程。Pi Durable 是可选运行时，一个 worker 为所有 Durable threads 复用一个 `pi-durable.sqlite`；能力探测要求可用的 Node.js 与 SQLite。

工作区列表由 Daemon 逐项解析路由：某个工作区配置有误时，API 仍返回其他工作区，并在受影响条目中附上不可用原因。

[架构事实](docs/architecture.md) · [架构全景矩阵](docs/architecture/overview.md) · [聊天会话切换变更](docs/architecture/changes/2026-10-31-chat-detail-flicker.md) · [Mesh 设计与使用](docs/architecture/mesh.md) · [Mesh 回执恢复变更记录](docs/architecture/changes/2026-10-25-mesh-operation-recovery.md) · [Android 手机接入指南](docs/operations/android-termux-mesh-guide.md) · [架构变更历史](docs/architecture/changes/)
持久执行工作流：[交互式图](docs/architecture/durable-execution-workflow.html) · [浅色图](docs/architecture/durable-execution-workflow.light.png) · [深色图](docs/architecture/durable-execution-workflow.dark.png)
受管外部执行流程：[交互式图](docs/architecture/managed-external-execution.html) · [浅色图](docs/architecture/managed-external-execution.light.png) · [深色图](docs/architecture/managed-external-execution.dark.png)
管家工作流：[交互式图](docs/architecture/butler-orchestration.html)
Tailscale 安全接入：[发现与 SSH 预检](docs/architecture/tailscale-onboarding-discovery.html) · [部署与身份认证](docs/architecture/tailscale-onboarding-enrollment.html) · [能力验证与工作区目标](docs/architecture/tailscale-onboarding-readiness.html)
并发显式 managed ACP permission 在短窗口内合并为一个 fenced Operation 批次并在发卡前持久化审批意图，审批卡按序展示，展示/解析写入需过权威 Run/Attempt/epoch/owner/boot/lease 围栏，整批决定完成并通过校验后仅在 `dispatchBatch` provider 回调内释放 transport；`bypassPermissions`/remembered allow-all/自动审批与 Mesh lookup 保持 observed Operations（`toolReplaySafe=false`），completed/failed/canceled 屏障同时阻断未决 observed Operations，取消同事务先关闭活跃 observed 投影，重启取消未派发审批并将已派发/运行转 `unknown → needs_reconciliation`，无自主多工具派发/重放或自动批准。managed external 可声明 `acceptance.required_verifications`，完成时要求最新验证 passed、Workspace manifest 对齐且有工件绑定。终态事务结算 usage reservations，managed dispatch 创建请求键控 prompt reservation，orchestrator 依据 `cost_events` 事务创建/结算 child budget（无通用公开创建路由），write child 缺 merge validator 或非 serial 时 fail-closed。Sandbox 在配置 `AGENTDOCK_SANDBOX_DB_PATH` 时接入 durable controller，operator HTTP 提供审计化 list/get/reconcile 与默认 dry-run 的 GC；`per_thread` 复用串行排他且拒绝跨 Workspace/principal，Operation 通过 `sandbox_resource_id`（migration 010）绑定 Sandbox 资源并保护销毁/GC；OpenSandbox create 标记 `agentdockProviderInstance`，缺失 marker 或 foreign instance/provider 均 fail-closed 停泊为 `unknown`（不删除、不释放容量），报告 `confirmedDestroy=true` / `detectsProviderReplacement=false`；managed/durable 启动边界剥离 provider 与控制面凭证并拒绝字面凭据参数，legacy non-durable 仍可能 materialize provider key，`credentialIsolation=false`（无 run-scoped model proxy，managed sandbox 模型调用 fail closed），`warm_pool_size` 有效容量为 0。Workspace evidence 已接入完成捕获、证据 HTTP 与交付证据门禁，stale Workspace 仅允许显式非空且钉选到该版本的 `artifact_ids`；自动验证/工件生产者仍为后续项。`GET /diagnostics/metrics` 暴露无 Run/principal 标签的聚合指标；`ContextProjection` 已作为 fenced checkpoint 仅在匹配 active Attempt 时注入 live ACP prompt，`RunOrchestrator` 已接入子 Run 结算/父唤醒/启动补偿/递归取消/child budget（无自主 child-spawn 生产调用方），确定性评估仍为独立 harness；无 PostgreSQL 适配器。
<!-- project-setup:architecture-diagram:end -->

后台关键模块说明：

- [架构总览](docs/architecture/overview.md)
- [云端 Sandbox 与外部 Agent API](docs/architecture/cloud-sandbox-and-external-api.md)
- [Local AI Core Kernel 与插件装配](docs/architecture/local-core-kernel.md)
- [Workspace Router 路由层](docs/architecture/workspace-router.md)
- [ACP 会话运行时](docs/architecture/acp-protocol.md)
- [Channel Gateway 通道网关](docs/architecture/channel-gateways.md)
- [Scheduler 定时投递](docs/architecture/scheduled-delivery.md)
- [Conditional Automation 条件自动化](docs/architecture/conditional-automation.md)
- [Knowledge Runtime 知识库运行时](docs/architecture/knowledge-runtime.md)
- [管家任务协调](docs/architecture/butler-orchestration.md)

## New

### 2026-12-20

- 新增默认控制面认证、加密 SecretStore 引用与日志脱敏（Desktop 首次启动预生成/校验 owner-only `secrets.key`），以及按路由/运行时开关的 managed 所有权守卫（`RouteOwnershipGuard`）、显式外层→内层身份映射与公共 `runtime_env` 拒绝；受管外部 Run 支持幂等接纳、Attempt 租约续租与围栏、`acceptance.required_verifications` 完成证据门禁、重启与优雅关闭停泊 `needs_reconciliation`（`core_shutdown`）和游标 SSE（无游标 snapshot、`Last-Event-ID` 直放、对齐 `resync_required` / 慢客户端有界缓冲）。并发显式 managed ACP permission 在短窗口内合并为一个 fenced Operation 批次并在发卡前持久化审批意图，审批卡按序展示，展示/解析写入需过权威 fence，整批决定完成并通过校验后仅在 `dispatchBatch` provider 回调内释放 transport；completed/failed/canceled 屏障同时阻断未决 observed Operations，取消同事务关闭活跃 observed 投影；重启取消未派发审批，已派发/运行转 `unknown → needs_reconciliation`，`bypassPermissions`/remembered allow-all/自动审批与 Mesh lookup 保持 observed Operations（`toolReplaySafe=false`），无自主多工具派发/重放或自动批准。Sandbox 启动在配置 `AGENTDOCK_SANDBOX_DB_PATH` 时接入 durable controller，支持 `per_thread` 线程级复用（串行租约、跨 Workspace/principal 拒绝），Operation 通过 `sandbox_resource_id`（migration 010）绑定资源并保护销毁/GC；OpenSandbox create 标记 `agentdockProviderInstance`，缺失 marker 或 foreign instance/provider 均 fail-closed 停泊为 `unknown`（不删除、不释放容量），operator HTTP 提供审计化 list/get/reconcile 与默认 dry-run 的 GC（`confirmedDestroy=true` / `detectsProviderReplacement=false`）；managed/durable 启动边界剥离 model-provider 与控制面凭证并拒绝字面凭据参数，legacy non-durable 仍可能 materialize provider key，`credentialIsolation=false`（无 run-scoped model proxy，managed sandbox 模型调用 fail closed）。Workspace evidence 支持完成快照捕获、证据 HTTP 与交付证据门禁（stale Workspace 仅接受显式钉选 `artifact_ids`）；`GET /diagnostics/metrics` 提供无 Run/principal 标签的聚合指标与 SLO，managed dispatch 创建请求键控 usage reservation，终态事务结算并支持 orchestrator child budget（write child 缺 merge validator 时 fail-closed）。`ContextProjection` 已作为 fenced checkpoint 仅在匹配 active Attempt 时注入 live ACP prompt，`RunOrchestrator` 已接入子 Run 结算/父唤醒/启动补偿/递归取消/child budget（无自主 child-spawn 生产调用方）；确定性评估仍为独立 harness。兼容模式保持默认，旧数据库按 `001`–`010` 有序迁移升级并覆盖真实锁竞争；无 PostgreSQL 适配器。

### 2026-12-13

- [AgentDock 官网](https://helloimcx.github.io/agentdock/)提供管家协作和跨设备执行的交互示例，以及 macOS 和 Windows 安装包下载。

[查看完整更新日志](CHANGELOG.md)

## 快速开始

```bash
pnpm install
pnpm dev          # 启动开发环境（Vite + Electron）
pnpm start:core   # 启动已构建的 Local AI Core
```

## Docker Compose

```bash
docker compose up --build
```

默认会启动 AgentDock Web、Local AI Core 和 OpenSandbox：

| 服务 | 地址 |
|---|---|
| AgentDock Web | `http://127.0.0.1:14173` |
| Local AI Core | `http://127.0.0.1:9831/api/local/v1` |
| OpenSandbox | `http://127.0.0.1:8080` |

Compose 模式下 Core 容器通过 `http://opensandbox-server:8080` 访问 OpenSandbox；桌面本地模式仍默认使用 `http://127.0.0.1:8080`。Core 数据默认保存在 Docker volume `agentdock-core-data`。

## macOS 打开应用

如果安装后提示应用无法打开，可先清除隔离属性再启动：

```bash
xattr -cr /Applications/AgentDock.app
```

## 常用命令

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 启动开发环境 |
| `pnpm dev:web` | 仅启动 Web 开发服务器 |
| `pnpm dev:daemon` | 构建并启动 AgentDock Daemon（兼容 `pnpm dev:core`） |
| `pnpm build` | 完整生产构建 |
| `pnpm build:renderer` | 仅构建 React 前端 |
| `pnpm build:electron` | 仅构建 Electron 主进程与后台 |
| `pnpm build:daemon` | 构建 AgentDock Daemon 产物（兼容 `pnpm build:core`） |
| `pnpm start:daemon` | 运行已构建的 AgentDock Daemon（兼容 `pnpm start:core`） |
| `pnpm start:prod` | 运行已构建的 Electron 应用 |
| `pnpm e2e:smoke` | E2E 冒烟测试 |
| `pnpm test` | 类型检查、构建一次，并运行 Node 测试及 BDD |
| `pnpm test:ci` | 构建一次，运行完整 Node 测试与覆盖率，再运行 BDD |
| `pnpm test:compiled` | 不重建，运行已编译 Node 测试；须确认产物对应当前源码 |
| `pnpm test:tooling` | 验证测试发现、构建流程和命令编排 |
| `pnpm test:bdd` | 运行 Gherkin 行为测试（`tests/bdd/`） |
| `pnpm lint:complexity` | 圈复杂度报告（信息性，不阻断 CI） |
| `pnpm lint:circular` | 循环依赖报告（强连通分量，信息性，不阻断 CI） |
| `pnpm lint:duplicate` | 重复代码率报告（copy/paste，信息性，不阻断 CI） |
| `pnpm verify` | 完整类型、静态、架构、覆盖率及 BDD 检查，每个阶段只运行一次 |

日常低风险改动按影响范围运行测试和适用检查；公共协议、持久化/迁移、安全/权限、并发、依赖、构建/测试/CI 基础设施、核心架构或影响不明确时运行 `pnpm verify`。PR CI 执行完整检查。CI workflow 的定义不代表远端分支保护一定已将检查设为合并必需项。`pnpm lint:arch` 本地需设置 `ARCHIFY_BIN` 指向 Archify CLI；CI 使用固定版本。

## 环境变量

| 变量 | 说明 |
|---|---|
| `AI_WORKSTATION_USER_DATA_DIR` | 用户数据目录 |
| `AI_WORKSTATION_SMOKE_OUTPUT` | 冒烟测试输出路径 |
| `AI_WORKSTATION_SMOKE_SCENARIO` | 冒烟测试场景 |
| `AI_WORKSTATION_FORCE_RUNTIME_STATUS_ERROR` | 强制触发运行时状态错误，用于测试 |
| `AI_WORKSTATION_DEV_SERVER_URL` | Electron 开发模式连接的前端地址 |
| `OPEN_SANDBOX_API_KEY` | OpenSandbox API key，compose 默认 `agentdock-local` |
| `AGENTDOCK_OPENSANDBOX_SERVER_URL` | OpenSandbox server 地址，容器内默认可设为 `http://opensandbox-server:8080` |
| `AGENTDOCK_LOG_DIR` | 日志目录，默认 `~/.agentdock/logs` |
| `AGENTDOCK_LOG_MAX_BYTES` | 单个日志文件轮动大小，默认 10MB |
| `AGENTDOCK_LOG_MAX_FILES` | 单个日志保留的轮动文件数，默认 5 |

## 项目结构

```
├── apps/            # 应用外壳与独立服务
│   ├── daemon/      # AgentDock Daemon 核心后台（原 Local AI Core）
│   ├── desktop/     # Electron 桌面外壳
│   └── web/         # React 19 Web/桌面前端渲染进程
├── packages/        # 共享库与 SDK
│   ├── contracts/   # 跨进程契约、桌面模型与共享类型（@agentdock/contracts）
│   ├── sdk/         # Daemon HTTP/WebSocket/SSE 客户端（@agentdock/sdk）
│   ├── plugin-sdk/  # 插件规范与扩展接口（@agentdock/plugin-sdk）
│   └── knowledge/   # 知识库引擎与向量抽象（@agentdock/knowledge）
├── tests/           # 跨层测试（contracts, electron, integration, bdd）
└── scripts/         # 构建、启动与质量门禁脚本
```

## 运维排查

### 日志位置

服务日志统一在 `~/.agentdock/logs/`（可通过 `AGENTDOCK_LOG_DIR` 覆盖），按级别分文件，单文件 10MB 轮动，保留 5 份：

| 文件 | 内容 | 排查时用途 |
|---|---|---|
| `sys.log` | ACP session 生命周期、run 启停、bridge 事件 | 追踪任务执行时间线、确认 run 是否完成 |
| `info.log` | 业务逻辑日志、插件注册、inbound message | 查看 cron 触发、任务投递过程 |
| `error.log` | 错误和异常 | **排查定时任务失败时首先看这里** |
| `warn.log` | 警告（工具调用失败、API 重试等） | 查看非致命性问题 |

轮动后的历史文件按 `.1`、`.2` … 编号，`.1` 是最近的。跨天排查时注意同时检查当前文件和轮转文件。

### 数据库

运行时数据在 `/var/lib/agentdock/runtime/local-core.db`（SQLite）。关键表：

| 表 | 用途 |
|---|---|
| `scheduled_jobs` | cron 定时任务配置（cron 表达式、prompt、启用状态） |
| `scheduled_job_runs` | 定时任务执行记录（触发时间、完成时间、状态） |
| `automations` | 自动化任务配置（含从 scheduled_jobs 迁移过来的） |
| `automation_runs` | 自动化任务执行记录（含超时错误信息） |

> 注意：同一张 cron 任务可能同时存在于 `scheduled_jobs` 和 `automations` 两张表中。7.14 之后的执行走 automation 路径，报错前缀为 `automation action failed`；之前走 scheduler 路径，报错前缀为 `scheduler job failed`。

### 排查定时任务失败的推荐步骤

1. `grep 'scheduler job failed\|automation action failed' ~/.agentdock/logs/error.log` — 确认失败时间和错误类型
2. `grep '<run_id>' ~/.agentdock/logs/sys.log` — 追踪该次执行的完整时间线（prompt sent → completed）
3. `sqlite3 /var/lib/agentdock/runtime/local-core.db "SELECT * FROM automation_runs WHERE id='...'"` — 查看具体错误信息
4. 如果错误含 `Timed out`：任务实际可能仍在运行并最终完成，检查 `sys.log` 中是否有后续的 `prompt completed`

## License

AgentDock is source-available under the [PolyForm Noncommercial License 1.0.0](./LICENSE.md). Commercial use requires a separate commercial license.
