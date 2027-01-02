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

AgentDock 由 Electron 桌面壳 (`apps/desktop`)、React/Web 渲染入口 (`apps/web`)、AgentDock Daemon (`apps/daemon`)、OpenSandbox 云端运行层和外部 Agent API 组成。Electron 只负责桌面生命周期、窗口和本地 daemon 启动；React/Web 通过 SDK (`@agentdock/sdk`) 访问 AgentDock Daemon；AgentDock Daemon 统一管理 workspace、thread、run、ACP 流式事件、channel 网关、定时调度、sandbox 启动与外部系统映射。云端 sandbox 模式通过 OpenSandbox 创建隔离容器，容器内 agent runtime 通过 HTTP NDJSON ACP bridge 与 Daemon 通信。外部系统可通过 `/api/local/v1/external/*` 创建或复用项目、发起 agent run，并通过 per-run SSE 订阅过程。管家是用户对接的 Channel Bot；Core transport 通过受限的 `lac butler` 调用受管 Bot 绑定的工作区 Agent，并持久跟踪外部任务，旧的 Channel Bot 间消息委派仍可用。

<!-- project-setup:architecture-diagram:start -->
```mermaid
flowchart LR
  electron[Electron desktop shell] -->|Start| api[AgentDock Daemon API]
  renderer[React / Web and Core SDK] -->|REST history pages · bounded SSE snapshots| api
  api -->|SSE drain-aware revision updates| renderer
  channels[Lark / Weixin] --> api
  external[External clients] --> api
  api -->|Workspace listing resolves routes per entry| kernel[Daemon kernel and workspace router]
  api --> butler[Butler orchestration]
  butler -->|Core: run-scoped noninteractive worker| acp
  butler -->|Pending approval: ID · reason · 5m reminder| sqlite
  butler -->|Legacy Channel: bot mentions / callbacks| channels
  butler -->|Priority queue · blocker / position / queued time| sqlite
  butler -->|Task, report, checkpoint, next check and lease| sqlite
  kernel --> sqlite[(SQLite)]
  kernel --> acp[ACP session runtime]
  agents -.->|Hermes 400/402 → quarantine session → failed reply| acp
  kernel --> scheduler[Scheduler / Automation]
  scheduler -->|Admit run · register outbox ownership before dispatch| acp
  acp --> agents[Local Pi / Codex / Claude / Hermes]
  agents -.->|Optional workspace-scoped HTTP MCP| memory[Private Memory MCP · local embedding and vector storage]
  scheduler -->|Persist final report after ACP completion| outbox[(Delivery outbox · fixed destination)]
  outbox -->|Single final send · confirmed receipt| channels
  kernel -->|Typed submissions| durable[Pi Durable worker - optional]
  durable --> pidb[(Pi Durable store: SQLite or opt-in local PostgreSQL)]
  durable -->|Per-write approval request| kernel
  kernel -->|Approved atomic write| workspace[(Workspace files)]
  durable -->|OpenAI-compatible HTTPS| provider[Configured model provider]
  acp --> sandbox[OpenSandbox]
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

当前架构提供交互式 [HTML 全景图](docs/architecture/system-architecture.html)、[管家 Bot 委托流程](docs/architecture/butler-orchestration.html)、[Android 亮屏流程](docs/architecture/mobile-screen.workflow.html)与 Mermaid 视图。架构视图同时标明管家任务和 Agent run 的归属、Core SQLite 与 Pi Durable 存储（SQLite / 显式本机 PostgreSQL）的边界，以及 Mesh 设备本地回执库。Mesh 的 [回执恢复时序](docs/architecture/changes/2026-10-25-mesh-operation-recovery.html)记录了按稳定 `operationId` 查询已保存结果的流程。Pi Durable 是可选运行时，默认一个 worker 为所有 Durable threads 复用一个 `pi-durable.sqlite`；隔离试验目录可显式选择本机 PostgreSQL 专用 schema，不自动迁移或回退。能力探测要求可用的 Node.js 与 SQLite。

工作区列表由 Daemon 逐项解析路由：某个工作区配置有误时，API 仍返回其他工作区，并在受影响条目中附上不可用原因。

[架构事实](docs/architecture.md) · [架构全景矩阵](docs/architecture/overview.md) · [聊天会话切换变更](docs/architecture/changes/2026-10-31-chat-detail-flicker.md) · [Mesh 设计与使用](docs/architecture/mesh.md) · [Mesh 回执恢复变更记录](docs/architecture/changes/2026-10-25-mesh-operation-recovery.md) · [Android 手机接入指南](docs/operations/android-termux-mesh-guide.md) · [架构变更历史](docs/architecture/changes/)
Core PG Event Monitor：[事件监控、可靠唤醒与续聊](docs/architecture/core-pg-event-monitor-pilot.html)（隔离 PG v8 事件能力，v9 调度归属硬化，可信内部事件）。

Core PG Observability：[Run Trace、Token 与预算估算](docs/architecture/core-pg-observability-pilot.html)（隔离 PG v7，预算仅监测）。

Core PG Channel Delivery：[可靠投递与回执恢复](docs/architecture/core-pg-channel-delivery-pilot.html)（隔离 PG v6，受控 SDK，不发送真实飞书）。

Core PG Channel：[飞书私聊准入与原子去重](docs/architecture/core-pg-channel-pilot.html)（隔离 PG v5，无真实飞书发送）。

Core PG Workspace / Provider：[凭据隔离与固定边界](docs/architecture/core-pg-identity-pilot.html)（隔离 PG v4，生产未切换）。
Core PG 生产迁移准备：[60 表映射](docs/migration/core-pg-table-map.md) · [联合备份恢复与切换门禁](docs/operations/core-pg-migration-readiness.md)。
Core PG 调度隔离试验：[触发、Owner 与本地投递](docs/architecture/core-pg-scheduler-pilot.html)（默认关闭，生产未切换，v9 渠道/调度冲突隔离）。
Core PG 审批和投递隔离试验：[审批、Outbox 与故障边界](docs/architecture/core-pg-effects-pilot.html)（仅受控测试，不执行生产副作用）。
Core PG 业务执行隔离试验：[事务、租约与恢复](docs/architecture/core-pg-execution-pilot.html)（隔离 HTTP 现有线程契约已验证，生产路由未切换）。
持久执行工作流：[交互式图](docs/architecture/durable-execution-workflow.html) · [浅色图](docs/architecture/durable-execution-workflow.light.png) · [深色图](docs/architecture/durable-execution-workflow.dark.png)
管家工作流：[交互式图](docs/architecture/butler-orchestration.html)
Tailscale 安全接入：[发现与 SSH 预检](docs/architecture/tailscale-onboarding-discovery.html) · [部署与身份认证](docs/architecture/tailscale-onboarding-enrollment.html) · [能力验证与工作区目标](docs/architecture/tailscale-onboarding-readiness.html)
可选私有记忆 MCP：[交互架构图](docs/architecture/private-memory-mcp.html) · [插件部署指南](tools/memory-mcp/README.md)。默认 native；可按工作区显式选择 MCP 记忆提供方，原生存量数据不迁移。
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

### 2027-01-02 Core PG

- 新增隔离的原生 Agent 业务执行 PG 试验与终态 SQLite 快照导入验证，现有生产 SQLite 不变。详见 [Core PG 试验指南](docs/operations/core-pg-execution-pilot.md)。

### 2027-01-02

- Pi Durable 新增显式本机 PostgreSQL 存储试验选项（默认 SQLite 不变）。详见 [PG 隔离试运行](docs/operations/pi-durable-postgres-pilot.md)。
- Pi Native 可按工作区显式使用私有记忆 MCP 的 search/list/get/add，其他任意 MCP 与危险工具仍不可用。

### 2027-01-01

- 工作区可显式选择 `agent.options.memory_provider` 为 `native` 或 `{ type: "mcp", server: "memory" }`，使用外部 MCP 时只开放对应记忆路径，保留调度、监控与旧数据。

### 2026-12-25

- Hermes 遇到 Provider HTTP 400/402 时，run 会明确失败并回传脱敏提示；失效会话会被隔离，避免延迟事件串入下一轮。

### 2026-12-14

- **Butler 队列可见与优先级（#298）**：`lac butler info` 显示排队原因、阻塞委派、队列位置和排队时间；`lac butler delegate --priority <0-100>` 可让高优先级待执行任务先使用空出的工作区槽位，不会打断正在运行的任务。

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
