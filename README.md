# AgentDock

**English:** [README](README.en.md) · [Architecture](docs/architecture/public-overview.md) · [Agent Session recovery](docs/guides/agent-session-recovery.md) · [Cloud Sandbox demo](docs/demos/cloud-sandbox.md)

基于 AgentDock Daemon 的本地桌面 AI 工作台，内置原生 Feishu/Lark 网关与本地 ACP 会话运行时。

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
  butler -->|Task, report, checkpoint, next check and lease| sqlite
  kernel --> sqlite[(SQLite)]
  kernel --> acp[ACP session runtime]
  kernel --> scheduler[Scheduler / Automation]
  scheduler -->|Admit run · register outbox ownership before dispatch| acp
  acp --> agents[Local Pi / Codex / Claude / Hermes]
  scheduler -->|Persist final report after ACP completion| outbox[(Delivery outbox · fixed destination)]
  outbox -->|Single final send · confirmed receipt| channels
  kernel -->|Typed submissions| durable[Pi Durable worker - optional]
  durable --> pidb[(One pi-durable.sqlite per Core data directory)]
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

当前架构提供交互式 [HTML 全景图](docs/architecture/system-architecture.html)、[管家 Bot 委托流程](docs/architecture/butler-orchestration.html)、[Android 亮屏流程](docs/architecture/mobile-screen.workflow.html)与 Mermaid 视图。架构视图同时标明管家任务和 Agent run 的归属、Core SQLite 与 Pi Durable 全局 SQLite 的边界，以及 Mesh 设备本地回执库。Mesh 的 [回执恢复时序](docs/architecture/changes/2026-10-25-mesh-operation-recovery.html)记录了按稳定 `operationId` 查询已保存结果的流程。Pi Durable 是可选运行时，一个 worker 为所有 Durable threads 复用一个 `pi-durable.sqlite`；能力探测要求可用的 Node.js 与 SQLite。

工作区列表由 Daemon 逐项解析路由：某个工作区配置有误时，API 仍返回其他工作区，并在受影响条目中附上不可用原因。

[架构事实](docs/architecture.md) · [架构全景矩阵](docs/architecture/overview.md) · [聊天会话切换变更](docs/architecture/changes/2026-10-31-chat-detail-flicker.md) · [Mesh 设计与使用](docs/architecture/mesh.md) · [Mesh 回执恢复变更记录](docs/architecture/changes/2026-10-25-mesh-operation-recovery.md) · [Android 手机接入指南](docs/operations/android-termux-mesh-guide.md) · [架构变更历史](docs/architecture/changes/)
持久执行工作流：[交互式图](docs/architecture/durable-execution-workflow.html) · [浅色图](docs/architecture/durable-execution-workflow.light.png) · [深色图](docs/architecture/durable-execution-workflow.dark.png)
管家工作流：[交互式图](docs/architecture/butler-orchestration.html)
Tailscale 安全接入：[发现与 SSH 预检](docs/architecture/tailscale-onboarding-discovery.html) · [部署与身份认证](docs/architecture/tailscale-onboarding-enrollment.html) · [能力验证与工作区目标](docs/architecture/tailscale-onboarding-readiness.html)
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

### 2026-11-18

- **内建每日简报技能（#275 Phase 1）**：新增 `briefing` 内建技能，把"多源聚合 → 已读去重 → 简报合成 → 定时投递"打包成开箱即用的工作流模板。Phase 1 覆盖三个免 key 来源（RSS/Atom、Hacker News、GitHub Trending），已读状态落盘工作区 `.agentdock/briefing/seen.json`（URL 主键 + 30 天清理），通过 `lac scheduler add --cron` 定时触发、`side-thread` 生成不打扰当前对话，支持 `lac scheduler run` 立即试运行。编辑画像、话题级向量去重与 enrichment 按 issue 分期留作后续。

### 2026-11-16

- **调度器 CLI 支持一次性任务（#263）**：`lac scheduler add` 新增 `--at "<iso-timestamp>"`（与 `--cron` 互斥、二选一），可创建只触发一次的提醒任务；触发成功后自动停用，不再像"用 cron 模拟一次性"那样在明年同日静默重放。`lac scheduler edit <id>` 现可在 cron 与一次性之间互相切换（`--cron` / `--at`）。`--at` 必须是带时区偏移或 `Z` 的未来 ISO 时间，文本输出以 UTC 显示一次性任务并标记 `(once)`。

### 2026-11-15

- **管家多 Agent 长周期执行管道与验收闭环修复（#297, #299, #298）**：
  - **人工裁决验收通道（#297）**：`lac butler complete` 新增 `--manual/--force` 与 `--reason` 选项，支持现场确认成果后手动裁决结案，并将 reviewing 委派级联晋升为 completed，终态锁定防止后台回退。
  - **全链路执行观测透出（#299）**：`lac butler info` 完整透出 worker 动态心跳 (`lastHeartbeatAt`)、最新消息片段 (`lastWorkerMessage`)、细粒度阻断原因 (`blockedReason`) 与结构化待审批详情 (`approvals`)，并在跨进程通道协议中打通。
  - **工作区有界并发调度（#298）**：解除工作区单槽位串行二元锁，过滤非执行类交互并放开有界并发（默认最高 4），长耗时任务不再卡死后续委派，排队委派显式追踪 `queueReason`（`waiting_dependency:<keys>`、`waiting_thread`、`workspace_busy`）。

### 2026-11-12

- **修复 Butler 无人值守 worker 审批阻塞（#289）**：Core transport 的受管 worker 在单次委派运行中使用非交互权限，完成后关闭该会话；终止运行会过期其未决审批，保留审批诊断，并在审批持续五分钟时向管家会话排队一次提醒。该权限允许运行任意命令，不代表只读或沙箱隔离。

### 2026-11-07

- **鲸鱼线程轮次读取瘦身**：每次提问前的轮次状态准备不再加载该线程全部 assistant 消息（ whale 线程约 22MB progress 行），finals 始终窄读，progress 仅在行为声明需要回放抑制时（hermes）才加载；工具回放去重从"全量载入后 JS 子串扫描"改为索引化 SQL 存在性探测（`instr` + LIMIT 1），并以轮次开始时间为界，避免本轮刚落库的工具行误伤本轮真实重复调用。

### 2026-11-05

- **线程运行时监听预算固定**：`thread.runtime.watch` SSE 的多个并发订阅共享每个事件一个派发器监听（bridge/agent-run/automation-run 各 1 个），不再随客户端数量线性增长；此前 8 个并发线程视图即触发 `MaxListenersExceededWarning`（生产日志 10/16 起反复出现，恒为 11/10）。同时补上客户端在建立监视期间已断开时的提前退出，不再为死连接注册轮询定时器与监听。

### 2026-11-03

- **Daemon 子进程堆上限**：`agentdock daemon/serve` 与桌面端拉起 Daemon 子进程时，默认通过 `NODE_OPTIONS` 注入 `--max-old-space-size=1024`（MB），防止内存增长升级为内核全局 OOM 误杀其他进程；该环境变量会随 `process.env` 传递给 Daemon 派生的 ACP agent 子进程（同样受 1024MB 上限约束，单次大上下文运行极端情况下会以堆 OOM 受控失败而非拖垮整机）。可用 `AI_WORKSTATION_DAEMON_MAX_OLD_SPACE_MB` 调整，设为 `0` 关闭；`pnpm dev:daemon` 为同进程启动方式，不适用此上限。部署后与 heap-watch（75%/90% 告警）配合，在该上限尺度上留下增长曲线。

### 2026-11-02

- **外部运行 SSE 回放瘦身**：外部运行事件流的每秒回放轮询从"整线程水合"（每次读取全部消息，万级消息线程单次 ~25MB）改为按运行窗口的窄读取（仅本次运行的 assistant 消息），轮询成本从 O(全线程消息) 降为 O(运行消息)；连接时的首个全量 snapshot 事件保持不变。

### 2026-11-01

- **Daemon 堆内存阈值观测**：AgentDock Daemon 启动后按 30 秒采样 `heapUsed`/RSS，达到 V8 堆上限 75%/90% 时各记录一条 `[heap-watch]` 日志（回落时记录恢复并重新布防），在内存增长演变为 OOM 崩溃前留下增长曲线证据。

### 2026-10-31

- **Mesh 核心侧历史保留策略**：Core 启动时清理超过 7 天的已决 Mesh 执行记录及其 operation 索引（与节点侧回执日志保留窗口对齐）；执行中与仍可恢复回执的请求永不清理。历史 API 只返回保留窗口内的记录。详见 [Mesh 文档](docs/architecture/mesh.md)。

### 2026-10-25

- **Mesh 远程操作回执恢复**：调用方可提供稳定 `operationId`，Core 按节点和参数摘要去重；支持新回执协议的节点会在执行前保存意图、回执后再确认。断线重连后 Core 查询同一节点的已保存结果，不重放 Shell、文件写入等副作用。原始 `interrupted`、`timed_out`、`cancelled` 状态保留；效果发生后、回执写入前崩溃仍显示为未知。新增 SDK `getOperation` 与 CLI `operation` 查询；旧节点继续使用原协议行为。详见 [Mesh 回执恢复设计与边界](docs/architecture/mesh.md)。

- **Tailscale 安全一键接入**：
  - Mesh 发现使用稳定 Tailscale 设备 ID；macOS/Linux 设备可经预先授权且已核验主机密钥的 SSH 自动部署 Node 22 Agent、完成 Mesh 配对并验证连接。
  - 首次接入需确认远端 SSH 账户、批准共享目录和是否开放命令执行；命令权限默认关闭。SSH 凭据不会从浏览器收集，未知主机密钥不会自动接受。只有已认证且验证就绪的真实 Mesh 节点才可保存为工作区执行设备。

### 2026-10-24

- **定时调度与渠道主动投递高可用架构重构（Phase 1 - 3 全链路收敛）**：
  - **投递与会话解耦 (Phase 1)**：Outbox 预检机制彻底移除对 `platform_thread_bindings` 交互会话绑定的硬约束，解决 `side-thread` 模式下定时任务执行线程与主会话线程不一致导致出件箱预检误判被丢弃的历史缺陷。
  - **状态可观测闭环与自愈 (Phase 2)**：出件箱投递失败精准沉淀到 `AutomationRun.deliveryError`，自动将 Automation 健康状态降级为 `degraded` 并在 UI 实时告警；`degraded` 状态保留 Cron 调度轮询以保障环境就绪后自愈，成功投递后自动恢复为 `healthy`。
  - **渠道流式终态收敛与长文本保护 (Phase 3)**：引入固定的 `previewHandle`，在定时任务执行结束时原地将卡片从启动状态 `⏳` 收敛为终态 `✅` / `❌`；飞书网关接入智能 Markdown 分段器（支持代码围栏自动补闭合与重开），彻底避免卡片截断或长文超限丢弃。
- **验证流程提速**：普通低风险改动可按影响范围执行相关测试；高风险变更和 PR CI 保留完整验证。`pnpm verify` 复用一次构建与测试，覆盖率和完整测试共用测试清单；`pnpm test:compiled` 可在当前源码已构建后快速重跑 Node 测试。

### 2026-10-18

- 发布 AgentDock 0.1.95：
  - **Monorepo 平级拓扑与 AgentDock Daemon 规范化重构 (#224)**：
    - **平级目录架构**：消除根目录散落与依赖倒挂，形成清晰的 `apps/`（`daemon`、`desktop`、`web`）与 `packages/`（`contracts`、`sdk`、`knowledge`、`plugin-sdk`）两级规范化结构。
    - **核心服务更名**：服务更名为 `agentdock-daemon`（`@agentdock/daemon`），健康探测支持双向兼容识别，保留 `local-ai-core` 别名与历史包名兼容导出。
    - **执行追踪优化与诊断保留策略 (#225)**：增加 `run_spans` 自动过期清理与窄回合历史消息读取，避免诊断表无限增长。
    - **零回归质量保障**：1090+ 单元测试、80 个 BDD 场景、C8 覆盖率、ESLint 复杂度（108）、Knip 无用符号（171）及 Archify 架构检查全部通过。

### 2026-10-17

- **管家通过 LAC 委派工作区 Agent 并持续跟踪（本分支实现）**：新增 Core 内部委派 transport，沿用受管 Bot 名单绑定目标 workspace，不要求共享群或机器人互相 @；worker 通过 Core 签发的 run 范围凭证提交结构化报告，外部任务 ID 可先以 checkpoint 持久保存。Core 按已登记的只读计划跨重启检查；如果 owner 会话被删除，任务保留并可从新管家会话重新关联。原 Channel transport 保留兼容；明确 HTTP 400 的首次提交会记为失败，管家配置保存时只本地收尾无 runId 和消息 ID 的同类历史记录，不发送机器人消息。

### 2026-10-16

- 发布 AgentDock 0.1.94：
  - **修复管家跨应用机器人委派**：配置双方在群内显示的准确名称，发送时按当前飞书应用解析本应用可用的机器人 ID，回执校验也按接收应用的 ID 视角进行。
- 发布 AgentDock 0.1.93：
  - **管家管理 Channel Bot (#215)**：管家自身是一个飞书机器人，可绑定多个受管 Bot 和共享群聊，通过真实 Bot 间消息委派任务、持续跟踪进展，并支持跟进、取消及用户验收；新增以配置为主的管家页面。

### 2026-10-12

- **远程工作区访问 LAC 能力**：远程 Bash 中的独立 `lac ...` 命令由主机 Local AI Core 处理，普通设备命令继续在远程节点运行；另提供当前 workspace 的 memory、scheduler、monitor 和 automation MCP 查询工具。workspace/thread 上下文由 Core 绑定，Mesh 管理令牌不会进入 Agent 子进程；复合/管道形式的 LAC 调用和依赖远端文件的 LAC 操作暂不支持。
- **管家任务协调基础**：新增持久任务、工作区 Agent 执行观察、进度通知与用户验收能力；当前目标已改为具体 Channel Bot 身份，详见 [管家 Bot 架构](docs/architecture/butler-orchestration.md)。

### 2026-10-11

- 发布 AgentDock 0.1.92：
  - **本地 ACP 会话空闲内存回收与无感恢复 (#200)**：支持本地与非沙箱模式下 ACP 会话在 run 结束后启动空闲回收倒计时（默认 900 秒 / 15 分钟，支持 `AGENTDOCK_ACP_IDLE_SECONDS` 配置），超时自动销毁 Agent 进程释放内存；新交互到达时通过 session/load 无感恢复历史会话上下文，彻底解决长时间多线程运行导致的内存累积和 OOM 风险。
  - **Skills 挂载 Manifest-based GC 与未托管内容保护 (#202)**：挂载机制引入 `.mount-manifest.json` 跟踪记录由 mounter 创建的投影条目（符号链接与 `cpSync` 回退拷贝）。过期清理（GC）只回收 manifest 中记录且已禁用的失效技能，完全保护 Agent 或用户在目标目录（如 `.claude/skills/`）自行创建的真实目录和未托管内容；支持旧版本无 manifest 状态平滑过渡。
  - **Remote Mesh 远程工作区技能挂载与动态同步 (#201)**：远程 Mesh 会话启动时自动挂载工作区级技能（`.agents/skills/` 与 `.agentdock/skills/`），支持按远程节点平台（`platforms`）精确过滤；在 Core 宿主机建立持久化存储 `{baseDir}/workspace-skills/<safeWorkspaceId>/`，核心重启后自动恢复投射；技能保存、删除、启禁用等 API 变更实时刷新对应影子工作区（`remote-shadow/<safeWorkspaceId>/`）的技能挂载。

### 2026-10-10

- 发布 AgentDock 0.1.91：
  - **持久执行恢复与 Pi Durable 运行时**：基于 `requestId` 的幂等去重与单 owner SQLite 崩溃恢复机制，结合 delivery outbox 投递回执重试，并支持工作区文本逐次批准与原子写入。
  - **Mesh 只读节点概览与路由安全加固**：提供免鉴权的只读节点拓扑与状态展示；跨运行时文件系统路径限制与 fail-closed 安全策略。
  - **桌面端导航模型对齐**：桌面侧边栏与能力注册表统一（恢复 Costs 与 Skills 导航项展示），保持多端视图与权限守卫一致。
  - **核心基础设施优化**：抽取 Markdown Frontmatter 通用解析助手；窗口化分页 SQL 逻辑去重；单测登记与覆盖率测试流水线严格对齐。

### 2026-10-04

- **持久执行试接**：thread prompt 以稳定 `requestId` 去重；定时/自动化最终报告通过带平台回执的 delivery outbox 恢复；thread snapshot/watch 支持重连。新增可选 Pi Durable 运行时，每个 Core 数据目录由一个 worker/Harness 共享一个 SQLite，单个 thread 对应独立 Conversation；提供工作区文本读取，以及经现有权限卡逐次批准的文件创建/覆盖。Shell、删除、MCP 和 sandbox 工具仍不可用。
- 发布 AgentDock 0.1.90：Android All-in-One 原生无障碍 Mesh 客户端集成（免 Termux / 零本地端口）：
  - **原生 Mesh 长连接客户端集成**：在无障碍桥接 APK（`agentdock-a11y`）中直接原生集成 RFC 6455 WebSocket 客户端与配对配置界面（`MainActivity`），手机安装单个 APK 开启无障碍即可一键接入 AgentDock 云端。
  - **彻底移除本地 19832 HTTP 监听**：实现纯出站长连接（Zero-Listening-Port），杜绝端口占用与网络攻击面，所有命令通过内存直调无障碍与系统引擎。
  - **全能系统能力与 termux-api 洁净室兼容**：虚拟 Shell 自动拦截并分发 `mobile-ui`（屏幕元素感知与点击、亮屏保活 `cliProtocol: 2`）、`mobile-apps`（微信/支付宝/高德/美团等原生 Intent 宏观跳转）及 `termux-*` 系列常用指令（TTS、电池状态 JSON、剪贴板读写、振动、手电筒、Toast、音量调节、GPS 定位），兼具路径越界防护与超时保护。
  - **保留跨平台 npm 客户端**：`agentdock-node` 完整保留，继续支持 Linux/macOS/Windows 及 Termux 极客模式。
- Android 自动化随任务保持亮屏：Core 每 30 秒续约，任务结束或取消释放；手机展示状态光晕和点击目标反馈。已在小米 Android 16 真机验证亮屏和触控穿透；状态角标位置仍需优化，手动锁屏恢复尚未验证。
- 发布 AgentDock 0.1.89：内置 Managed Skills 体系重构与远程移动端自动注入：
  - **消除跨层倒挂依赖**：内置技能从桌面外壳（`electron/managed-skills`）整体迁入 Local AI Core 服务域（`services/local-ai-core/src/skills/builtin/`），与内置插件体系（`plugins/builtin/`）实现结构对称；`ManagedSkillCatalog` 支持四级探测，纯服务端模式与容器部署可独立自包含加载全部技能。
  - **新增移动端自动化一等公民技能 (`mobile-automation`)**：新增 Android 原生应用导航与 UI 感知交互技能，支持 DeepLink 秒级跳转与免 ADB/免 Root 页面内精准元素点击、文本输入与手势。
  - **远程工作区动态平台感知注入**：彻底杜绝向宿主机全局目录写软链接。远程节点（如小米/Android）启动时，系统自动将适配平台的技能挂载到影子工作区（`shadowDir/.agents/skills/`），由 Agent 原生发现消费，并大幅精简系统提示词。
  - **双向打包与平滑兼容**：构建脚本同时分发至 Core 编译目录与 Electron 镜像目录，存量测试与外部引用 100% 保持兼容。
- 发布 AgentDock 0.1.88：移动端页面内操作与免 ADB 无障碍桥接（`mobile-ui`）：
  - **免 ADB 页面内感知与交互（`mobile-ui`）**：在第一阶段 `mobile-apps` 页面秒级直达基础上，新增针对 Android 端的极简无障碍桥接，使云端 Agent 在免 ADB、免 Root 约束下可实时感知屏幕可见元素（`mobile-ui dump`，按人类视觉流自然排序赋予单调递增 `[1..N]` 序号），并执行精准序号点击（`mobile-ui click <index>`，具备真实手势轻触降级保障）、静默文本输入（`mobile-ui input`）、页面滚动（`mobile-ui scroll`）与物理返回（`mobile-ui back`）。
  - **云端透明代理与双模协同工作流注入**：在远程工作区影子目录自动注入 `mobile-ui` transparent wrapper，并在环境提示词中固化“宏观跳转（`mobile-apps`）-> 等待加载 -> 屏幕感知（`mobile-ui dump`）-> 精准点击/输入（`mobile-ui click/input`）”的最佳协同工作流。
- 发布 AgentDock 0.1.87：移动端快捷指令库（`mobile-apps`）与客户端脱离式自更新守护：
  - **移动端快捷指令库（`mobile-apps`）**：内置微信、支付宝、高德地图、百度地图、美团、淘宝、京东、网易云音乐、Bilibili、抖音等 37 个移动端常用 App 高频操作与系统快捷设置，提供标准化语义 CLI（`mobile-apps open <app> [action] [options]`）与 `--dry-run` 调试；针对绑定的 Android/Termux 远程工作区动态注入详细指令提示与参数模板。
  - **客户端脱离式自更新（`agentdock-node-update` / `run-agentdock.sh update`）**：提供基于脱离父进程的独立 supervisor 自更新机制，支持文件锁防并发与退出自清理，无缝重载客户端守护进程，彻底消除远程 Agent 更新客户端时连接掐断的问题。
- **Mesh 节点概况免凭据查看**：Mesh 页面直接展示节点信息；只有节点列表是免 Mesh 管理令牌的只读接口，配对、撤销、执行与请求历史仍需管理员令牌。
- 发布 AgentDock 0.1.86：修复 Claude Code 远程 Shell 代理环境感知与命令提取：
  - **Claude Code 强校验兼容与专用环境变量注入**：适配 `@anthropic-ai/claude-agent-sdk` 对 Shell 路径名称包含 `bash`/`zsh` 字符的强校验（提供 `mesh-bash` 与软链接），同时注入 `CLAUDE_CODE_SHELL` 并将影子目录 `.bin` 优先置于 `PATH` 前端，确保 Claude Code 100% 命中代理。
  - **已知命令包装安全解构与本地环境快照**：仅解析 Claude Code 已知的 bootstrap + `eval '<CMD>' && pwd -P >| <CWD>` 包装，不丢弃任意条件前缀；普通 Shell 保留远端语义，`SNAPSHOT_FILE=` 初始化也留在目标设备，CWD 标记仅写入该会话的影子工作区临时目录。
- 发布 AgentDock 0.1.85：透明 Shell 代理与多设备自适应远程 Workspace 支持：
  - **透明 Shell 代理（`agentdock-mesh-shell`）**：彻底移除远程工作区的 MCP Stdio 管道与工具前缀污染，改为通过环境变量 `SHELL` 注入跨平台 Shell 代理脚本。Agent 调用原生内置 `Bash` 终端工具时，任何命令自动透传至目标设备（`shell.exec`），并将真实输出与退出码透明返回，Agent 完全无感且天然认为自己就运行在远程目标设备上。
  - **多设备动态感知与规范注入**：根据绑定的 Mesh 设备节点（`mesh_nodes`）动态提取设备名称（`label`）与操作系统平台（`platform`：Android/Termux、Linux、macOS、Windows），在工作区影子目录自适应生成 `CLAUDE.md` 与 ACP `systemPrompt.append`，杜绝任何硬编码，告别 ADB 或外部连接混淆。
  - **宿主机文件工具隔离**：针对远程 Mesh 工作区自动屏蔽宿主机本地 `FileEdit`、`GlobTool` 工具，防止云端服务器本地文件泄漏，引导 Agent 纯粹通过远程终端操作目标设备。
- 发布 AgentDock 0.1.84：
  - **历史消息会话加载全链路性能优化**：
    - **HTTP 传输 Gzip 压缩**：Local AI Core 针对大于 1KB 的 JSON 响应启用 gzip 压缩，在远程 Tailscale 或弱网连接下网络数据传输量减少 80%~90%。
    - **消息历史窗口化分页与工具输出截断防护**：`/api/local/v1/threads/:id` 新增 `limit` 与 `before_seq` 窗口化分页（默认优先返回最新 50 条消息），单次工具输出加入 64KB 性能防护截断，支持平滑向上加载更早历史。
    - **消除前端请求瀑布流与 SWR 缓存**：会话页面初始化并行拉取目标 Thread 与工作区/会话列表，引入容量为 30 的 LRU SWR 缓存和请求竞态消除机制，切换会话秒级直出并避免无谓的工作区遍历。
    - **滚动位置平滑锁定与组件渲染优化**：聊天消息与 Markdown 组件接入 `React.memo`，加载更早历史时通过 `useLayoutEffect` 精确保持视口滚动锚点，抑制自动滚底跳动。
  - **ACP MCP 协议规范对齐**：修复 Local AI Core 向 ACP 运行时（如 Claude Agent ACP、Codex）发送 `session/new` 与 `session/load` 时 `mcpServers` 数据结构未对齐官方规范的缺陷（环境变量与请求头由 Object 规范转换为 `[{ name, value }]` 键值对数组，严格补齐 `args` 与 `env` 默认空数组），消除远程工作区中 Agent 初始化触发 `-32602 Invalid params`（`Agent runtime returned an invalid protocol response`）的问题。
- **ACP 桥工具调用状态修复（Issue #160）**：Zed 等 ACP 客户端现在能看到工具调用的真实名称与状态流转（`tool_call` → `tool_call_update` 直至 completed/failed），不再永远停留在进行中。此前运行态与终态更新共用同一 message id，被桥的消息去重误丢，终态从未送达客户端。

### 2026-10-03

- 发布 AgentDock 0.1.83：工作区目录选择器与远程 Mesh 透明工具调用支持：
  - **工作区目录选择器（支持本地与远程设备）**：创建与编辑工作区项目时支持图形化目录浏览与选择。本地设备通过 `/api/local/v1/fs/directories` 浏览服务端主机目录；远程设备通过 Mesh `filesystem.list` 在节点受控根目录内安全浏览与点选，告别手动输入长路径。
  - **远程 Workspace 支持（Agent 运行在 Server，Toolcall 透明执行在 Client）**：支持在 Server 创建与管理绑定到 Mesh 节点的远程工作区。通过注入内置 `agentdock-remote-mesh` MCP Server 与 ACP 协议底层文件系统桥接，Agent 的文件读写与终端命令自动转发至长连接 Client 执行，对 Agent 完全无感，模型按本地工作区习惯即可无缝操作远程设备。
- 发布 AgentDock 0.1.82：AgentDock Mesh 多设备互联：
  - **AgentDock Mesh 多设备互联**：新增设备配对、在线状态与撤销、`agentdock-node` 出站连接、远程目录浏览/文件读取及双端显式授权的命令执行。支持 UI、CLI 和 SDK 派发、取消与结果查询；断线和重启中断请求且不自动重放。详见 [Mesh](docs/architecture/mesh.md)。

### 2026-09-29

- **入站 ACP 标准协议桥(Issue #155)**:
  - **`lac acp serve --workspace <id>`**:以 ACP(Agent Client Protocol)agent 侧身份在 stdio 上提供服务,Zed 等 ACP 原生编辑器可直接驱动 AgentDock 工作区 Agent,复用既有的 Provider 路由、Skills、规范层与成本追踪。
  - **会话即线程**:每个 ACP session 显式映射为绑定工作区内的一个 thread;`session/prompt` 走既有线程消息链路,权限决策沿用工作区既有策略。
  - **流式协议转译**:将 Local AI Core 桥接事件(`stream.updated`)实时转译为 ACP `session/update`(正文增量、思考、工具调用、计划),支持 `session/cancel` 中断;纯增量能力,Core 守护进程零改动。

### 2026-09-13

- **工作区项目工作记忆与跨 Agent 会话确定性交接（Issue #86）**：
  - **确定性会话提炼与无缝交接（0 额外模型调用、<2ms 提炼）**：在线程内通过 `/agent use <agent>` 切换 Agent 或 `/agent reset` 时，由 Local AI Core 自动从 Trace 与最近会话中提炼结构化交接包（摘要、已做决策、未决疑问、下一步规划、产物文件），写入 `session_handoffs` 并以前置定界符注入新 Agent 首条提示词。
  - **工作区持久化记忆 Wiki (`.agentdock/memory/`)**：纯 Markdown + YAML frontmatter 目录组织（`_rules/`、`decisions/`、`procedures/`、`gotchas/`），与 SQLite FTS5 全文检索引擎双向同步，无缝兼容 Obsidian 与版本控制。
  - **Managed Skill `memory` 与 CLI 套件**：内置 `memory` 技能赋予 Agent 自主 `memory_query` 与 `memory_write_page` 检索和记录项目知识的能力；新增 `lac memory (list|get|write|del|sync)` 命令行套件。
  - **桌面端可视化交互**：会话聊天流内支持结构化 `<SessionHandoffCard />` 折叠卡片，工作区面板新增「工作记忆」标签页，支持分类筛选、全文快速搜索、实时渲染与在线编辑。

### 2026-09-12

- **工作区多 Agent 编码规范层（Issue #117）**：
  - **规范材料化与非破坏性标记保证**：自动将技术栈最佳实践与架构不变式材料化至工作区目标文件（`AGENTS.md`、`CLAUDE.md`、`.cursorrules`），采用唯一标记块 `<!-- agentdock:standards:start/end -->`，100% 保持用户手写指令原样。
  - **Ponytail 决策阶梯与 4 级强度控制 (`off/lite/full/ultra`)**：内置 5 级决策优先级（系统完整性 > 架构边界 > 极简与最小差异 > 实测性能 > 格式风格），支持动态调节规范注入强度与 `<important if>` 条件规则激活。
  - **多范围规范包与供应链安全扫描门禁**：支持内置 (builtin)、用户全局 (`~/.agentdock/standards/`) 与工作区私有 (`.agentdock/standards/`) 三层规范包，内置 T01-T04 AST 恶意指令安全扫描门禁。
  - **全链路 CLI、REST API 与桌面可视化配置**：提供 `lac rules` 命令行套件、全套 REST API 路由，以及桌面项目配置中的「编码规范」可视化面板，支持一键技术栈智能识别与即时材料化。

### 2026-09-06

- **事件触发型监控深度决策工作流（Issue #112）**：
  - **严格事实履约契约 (`[GROUNDED DATA CONTRACT]`)**：事件触发 Agent 研判时自动绑定行情快照与技术指标，强制多空分析引用真实快照数据，严格杜绝虚构价格与财务指标。
  - **单会话多空博弈辩论 (`deep-analysis`)**：在单 ACP 会话内引导 Agent 展开多头论据 (Bull Case)、空头质疑 (Bear Case) 与综合判定 (Final Adjudication)，输出规范化操作建议、置信度、核心逻辑与可证伪假设。
  - **工作区可证伪决策日志与定时闭环复盘**：自动将决策归档至 `<workspace>/.agentdock/decisions/<monitor-id>.md`；在 T+1（默认 24h，可配置 `--retro-delay`）自动发起定向轻量复盘，对比实际行情验证判定准确度，提炼反思心得并自动反哺后续触发分析。
  - **CLI、技能与 UI 统一支持**：`lac monitor add/edit` 支持 `--workflow direct|deep-analysis` 与 `--retro-delay <hours>`；新增 `lac monitor decisions <id>` 命令行查询；更新 `stock-monitor` 技能与前端自动化监控看板。

### 2026-09-05

- 开放式 Monitor 事件总线与 Inbound Webhook 触发器支持（Issue #102）：
  - **Inbound Webhook 接入网关**：在 Local AI Core 新增 `POST /api/local/v1/automation/hooks/:hookId` 端点，支持通过 HTTP 接收外部系统（CI/CD、GitHub、告警中心等）推送的离散事件，并支持 Bearer Token、`X-Hook-Token` 请求头与 Query 参数鉴权。
  - **离散事件语义与通用条件匹配**：支持 `always` 无条件触发与属性匹配表达式（如 `event == "deploy"` 或 `status == "failed"`）；对 Webhook 事件绕过传统轮询的上升沿去重，确保离散事件按需执行，同时完整保留 `cooldownMs` 防雪崩冷却保护。
  - **CLI 与 UI 完整支持**：`lac monitor add --source webhook` 支持自动生成加密安全的 Hook ID 与 Token 并输出直接可用的 curl 调用命令；桌面端自动化监控列表支持 Webhook 监控创建、编辑与一键复制触发命令。
- **下线向量数据库引擎模块并简化系统架构**：
  - **剥离外部向量数据库服务依赖**：彻底移除对外部 `ai_vector` (Qdrant) 服务的网络适配层与分块检索逻辑，删除 500+ 行非核心代码，系统设置中不再要求配置外部向量服务连接。
  - **Local Core 架构自治降维**：知识库插件与运行时收敛为内置轻量 Noop 兜底，系统能力快照明确声明 `knowledge: false`，通过动态能力守卫自然隐藏知识库交互入口，系统架构全景图与拓扑移除独立向量数据库节点。

### 2026-09-03

- 发布 AgentDock 0.1.81：定时任务与渠道会话 LLM Provider 动态继承与会话指纹隔离：
  - **Workspace + Channel Provider 层次继承模型**：定时任务与渠道消息严格跟随当前工作区与渠道绑定的 Provider 配置；支持渠道级独立覆写（`preferred_provider_id`），未单独覆写时严格继承工作区默认配置，确保提供商切换实时生效。
  - **Session 强指纹防污染**：ACP 会话管理器建立模型提供商启动指纹（`buildSessionProviderKey`）；当提供商凭证、Base URL 或 Model 变更时，自动失效并拒绝载入旧 Session，避免跨提供商旧端点残留导致的 401 认证异常。
  - **渠道交互式 `/provider` 指令**：支持在飞书/微信等渠道直接使用 `/provider current`、`/provider list`、`/provider use <id>` 与 `/provider reset` 进行渠道级 Provider 查询、切换与重置。

### 2026-09-01

- 确定性技能路由层与外部工具可用性索引（Issue #122）：
  - **确定性技能路由引擎（Skill Router）**：在 Local AI Core 内置高性能规则意图打分引擎，支持在工作区级集中规则中配置正则模式（`patterns`）、关键词（`keywords`）、否定排他规则（`negativePatterns`）、连词组约束（`requiredGroups`）与优先级（`priority`），杜绝全量提示词膨胀与模型玄学猜测。第三方 Skill frontmatter 元数据（triggers/domains/keywords 等）仅按字面量参与匹配，不作为正则编译，避免提示词注入与 ReDoS 风险。
  - **宿主机外部工具可用性探测（Tool-Index）**：在技能执行前自动探测宿主机 PATH 中的可执行依赖（`requires-tools`），检测结果带缓存与平台兼容；若工具缺失则标记状态并输出指引，防止 Agent 产生幻觉调用。
  - **消息装配策略解耦与全量 CI 回归守护**：重构 `agent-message-policy`，支持命中的多技能动态装配，兼容既有行为（否定式查询不再注入股票技能内容）；配套 19 个典型问答场景（中英文、否定式、复合任务、工具依赖等）的回归测试套件进入持续集成门禁。
  - **REST API 与 UI 路由调试器**：新增 `/skills/route` API 与 Core SDK `skills.route()` 支持；在 Skills 页面新增「路由调试」可视化弹窗，支持实时输入提示词测试技能命中、规则匹配得分与外部工具就绪状态。

### 2026-08-30

- **支持 Agent 产物表面（Artifact Surface）与安全沙箱预览（Issue #114）**：
  - **产物自动发现与登记**：ACP Run 执行收尾时自动扫描工作区 `.agentdock/artifacts/<runId>` 目录，自动识别工件类型（HTML / Markdown / Image / Diff / Code）并持久化至任务的 `artifacts_json`。
  - **安全读取与服务 API**：新增 `/api/local/v1/tasks/:taskId/artifacts` 及 `/api/local/v1/tasks/:taskId/artifacts/:artifactId/content` 端点，读取严格限定在工作区与用户数据目录的 `.agentdock/artifacts` 根内（realpath 解析防符号链接穿越），并带 10MB 大小上限与 403/404/413 语义化错误。
  - **多模态沙箱预览与界面联动**：新增 `ArtifactViewerDrawer` 与 `ArtifactViewer` 组件，提供具有安全隔离能力（`sandbox="allow-scripts"` 禁 same-origin，注入 CSP 禁外联）的自包含 HTML 架构图预览、富文本 Markdown、语法高亮 Diff、图片与代码查看器，并在 ThreadChat 会话顶部状态栏与 Run Trace 轨迹图中无缝联动展示。

### 2026-08-28

- 事件监控支持 cron 时间窗（Issue #115 Phase 1）：
  - **定时评估窗口**：`lac monitor add/edit` 新增 `--cron "<expr>"` 与 `--timezone <tz>`（默认 `Asia/Shanghai`），监控仅在匹配的时间窗内轮询评估（如每交易日 11 点检查、`edit --cron off` 清除窗口），窗口外不再空转轮询，降低行情源限流风险。
  - **向后兼容**：未配置时间窗的监控保持 24×7 轮询行为不变；`monitor info` 输出新增 Schedule 行；交易日历门控留待后续阶段。

### 2026-08-27

- 发布 AgentDock 0.1.80：内置股票与量化盯盘 Skill (`stock-monitor`)：
  - **内置专业盯盘技能**：在 `electron/managed-skills/stock-monitor/` 内置标准化技能定义，支持 A股、港股、美股行情标准化解析，提供周线布林带（`boll_lower`/`boll_upper`/`boll_percent_b`）、动态股息率（`dividend_yield`）、股债利差（`erp_spread`）等量化指标字典与策略模板。
  - **语义识别与动态注入**：在 `agent-message-policy` 中集成智能意图识别（`isStockMonitorRequest`），当用户询问盯盘能力或配置行情监控时自动注入该 Skill，提供流畅的交互引导与一键创建命令。

### 2026-08-23

- 模型提供商多模型配置与工作区模型级联下拉支持：
  - **服务商多模型管理**：在全局「AI 服务商」配置中支持为每个提供商添加并配置多个具体模型（模型 ID、可选别名、Token 输入/输出单价），并可设置任意模型为默认模型；预设模版（OpenAI、DeepSeek、Anthropic、OpenRouter、Minimax、Ollama）自带常用模型清单与实时单价预设。
  - **工作区级联下拉选择**：在项目配置的「AI 服务商」选择面板中，根据所选服务商自动联动展示模型下拉菜单（包含默认模型、已配置模型列表及自定义模型输入），切换服务商即时刷新候选模型，并保留自定义模型覆盖能力。
- 技能供应链安全扫描闸门（Issue #93）：
  - **T01-T09 全规则静态安全扫描引擎**：在 Local AI Core 内置高性能规则引擎，零外部重型依赖，覆盖指令劫持（T01）、记忆投毒（T02）、远程载荷下载执行（T03）、内嵌恶意代码与反弹 Shell（T04）、提权与敏感凭据窃取（T05）、系统持久化注入（T06）、工具链劫持（T07）、不安全依赖（T08）以及不安全编码与明文凭证（T09）共 9 大类风险。
  - **Fail-Closed 安装与更新闸门**：在 `lac skill add`、UI 技能安装与更新时，在 Staging 暂存目录自动执行全量静态分析；命中高危/严重风险默认拦截并输出违规证据，支持 `--force` 显式确认放行。
  - **CLI 与 API 审计支持**：新增 `lac skill scan [<name>] [--all] [--json]` 命令与 `/skills/scan` REST API 接口，支持对单个或全量已安装技能执行安全审计。
  - **技能中心安全状态与体检 UI**：在 Skills 页面新增「安全体检 (Security Scan)」全局扫描操作，在技能卡片与详情弹窗中直观展示安全合规徽标（Clean / Warning / Danger）及详细违规报告。

### 2026-08-22

- 工作区级 MCP Server 注册表（Issue #98，Phase 1）：在工作区设置的「MCP」标签页统一配置 MCP servers（stdio `command`/`args` 或 http/sse `url`，支持启用开关），Local AI Core 会在 ACP `session/new` / `session/load` 时通过协议原生的 `mcpServers` 字段下发给本工作区的所有 agent 会话——一次配置全局生效，无需再为每个 agent CLI 单独维护 MCP 配置。修改 MCP 列表会自动重建 ACP 会话以应用新配置；未配置时行为与此前完全一致。

### 2026-08-21

- 统一技能分发层与生态目录互操作（Issue #91）：
  - **统一 CLI 技能分发**：提供 `lac skill add <owner/repo>[@ref] [--scope user|workspace]`、`list`、`update <name|all> [--force]`、`remove <name>`、`verify` 命令，支持单技能与 monorepo 多技能包安装。
  - **.agents/ 根目录与生态互操作**：原生支持项目根目录 `.agents/` 与 `.agents/skills/` 技能扫描与加载，遵循 `.agentdock/skills/` > `.agents/skills/` > `.agents/` > `~/.agentdock/skills/` > `builtin` 的优先级继承与同名覆盖链条。
  - **来源追踪与自演进指纹保护**：在 SQLite 中内置 `skill_sources` 表追踪来源仓库与 commit/ref，安装时生成全量内容 SHA-256 指纹；在更新或验证时检测本地修改状态（`locally-modified`），默认保护本地自演进（#64）成果不被意外覆盖（支持 `--force` 强制覆盖）。
  - **技能中心发现与推荐 UI**：在 Skills 页面新增「发现与推荐 (Browse)」标签页，内置 Matt Pocock、Superpowers、Anthropic、Obsidian 等高星精选技能包的一键安装；在已安装列表中展示来源徽标与本地修改/丢失状态，并支持一键指纹校验与更新。
- 支持 Token 成本跟踪与预算硬阻断治理（Issue #66）：
  - **用量与费用多维度归集**：在 Local AI Core 内置 `cost_events` 实时流水与价格计算引擎，按模型/渠道/Agent/触发源（手动、Cron、Monitor、External 等）精确核算 Token 花费，支持主流模型预设费率与服务商自定义单价。
  - **预算硬约束与 Preflight 拦截**：支持日/周/月周期及全局/工作区/Agent/自动化作用域预算策略；在触发源执行前进行预算预检（Preflight Check），超额自动阻断无监督任务（`alert_and_skip`）或强杀运行（`alert_and_kill`），并广播 `budget.limit.exceeded` 领域事件。
  - **成本看板与 Trace 关联**：新增 `/costs` 成本治理大盘，展示今日/本周/本月费用、多维度开销占比、策略健康度与 Top 昂贵运行列表，支持从高花费记录一键跳转到 Trace Gantt 甘特图下钻诊断。

### 2026-08-20

- 修复权限卡片「始终允许」不生效的问题：Local AI Core 现按线程（thread）记住用户选择的 "allow all"，即使 ACP agent 会话因空闲超时、按轮次隔离或配置变更而重建，后续 `session/request_permission` 也会自动放行、不再重复弹确认卡。该记忆覆盖本线程的全部工具（线程生命周期内有效，重启 Local AI Core 后失效）；回复 `deny` / `拒绝` / `撤销` 即可撤销（授权时会收到提示），删除线程也会一并清理。对所有渠道（飞书/微信/Desktop/Web）与所有 ACP agent 生效。

### 2026-08-17

- 扩展股票行情监控插件（`stock.quote`）：原生支持**周线布林线（Weekly Bollinger Bands）**与**动态股息率/股债利差（Dividend Yield & ERP Spread）**监控，提供中轨 (`boll_middle`)、上轨 (`boll_upper`)、下轨 (`boll_lower`)、相对位置百分比 (`boll_percent_b`)、买卖信号 (`boll_signal`)、股息率 (`dividend_yield`)、每股分红 (`annual_dividend`) 与股债利差 (`erp_spread`)；条件引擎支持指标动态比对与双重共振策略（如 `latestPrice <= boll_lower && dividend_yield >= 4.0` 周线下轨+高股息共振买点），并在 Monitor UI 中内置红利与周线交易策略预设。

### 2026-08-15

- CI 建立完整质量门禁链：`.github/workflows/ci.yml` 拆分为 lint / test / coverage 三个 job，五个 lint 指标（circular / duplicate / dead-code / file-size / function-length）从"仅报告"升级为可失败门禁（`pnpm lint:gates`），ESLint 以 `--max-warnings 108` 基线把关新增告警，覆盖率以 `.c8rc.json` 的 `check-coverage` 阈值（lines/statements 68、functions 72、branches 66）把关。配套新增 `knip.json`（声明入口提升死代码检测准确性）、拆分 `automation-service.ts` 尾部工具函数到 `automation-event-utils.ts`（文件降至 1000 行内）、提取 security-store 列表查询与 Knowledge 通知横幅的重复代码。

### 2026-08-14

- 配置存储彻底迁移到 SQLite：移除 config.toml 及全部文件兼容层（legacy 导入、settings configPath、内嵌 provider 迁移、registry 备份/合并舞步），`runtime_config` 表成为工作区配置的唯一事实来源，`workspace_registry` 降级为派生镜像。
- 修复定时任务绑定旧 agent runtime 的问题：side-thread 定时任务（Automation/Monitor）复用时校验线程 agent 类型与工作区当前 agent 是否一致，不一致时自动在新 agent 下重建会话线程，任务随工作区 agent 切换自愈。
- 技能中心页面新增「安装 Obsidian 技能包」按钮：一键从 `kepano/obsidian-skills` 克隆并导入 5 个官方维护的 Obsidian 技能（obsidian-markdown、obsidian-bases、json-canvas、obsidian-cli、defuddle）到用户级目录，并通过既有的 skill-mounter 自动挂载到 Claude Code / Codex / opencode / Hermes / Pi 的原生 skills 目录（Issue #72 首批切片）。
- 修复飞书扫码新增机器人后 App ID/Secret 为空的问题：扫码前不再向配置落库空凭据实例（QR 注册接口支持临时实例，凭据确认后才写入配置），轮询改为弹窗关闭后后台继续、出错自动退避重试而非静默停止，并为 QR 注册/轮询全过程补充网关日志便于回溯。
- 修复 Local AI Core 因 `database is locked` 崩溃导致服务不可用的问题：所有 SQLite 存储启用 WAL + `busy_timeout`（写冲突等待而非立即抛错），ACP 传输层对单条事件处理错误做隔离（不再整进程退出），`agentdock serve` 监督 Core 子进程、意外退出时交由 systemd 自动拉起。

### 2026-08-13

- 发布 AgentDock 0.1.74：支持 per-run ACP Trace 轨迹与 Gantt 时间线视图（Issue #63），持久化 `run_spans` 节点树（thought, plan, tool_call, model_call）与 Token 用量，通过 `AcpTraceProjector` 实时投影 ACP 流式事件，并在对话 Header 与 Automations 运行记录中提供全新的 `RunTimelineDrawer` 轨迹甘特图与 JSON 载荷查看器。

### 2026-08-11

- 发布 AgentDock 0.1.73：正式支持 open Agent Skills (SKILL.md) 开放标准与多源技能目录（Builtin、User 全局、Workspace 项目级），在主侧边栏新增独立的技能中心页面 (`/skills`)，支持在线管理、编辑 SKILL.md 与 Git/URL 仓库一键安装，并在 ACP 进程启动时自动挂载/软链激活 Skill 到 Agent 原生 skills 目录。

### 2026-08-08

- 发布 AgentDock 0.1.72：通过独立 `HERMES_HOME` 目录 (`<baseDir>/hermes-homes/<workspaceId>/config.yaml`) 将工作区配置的模型 Provider (base_url, api_key, model) 注入 Hermes ACP 子进程，彻底解决修改工作区服务商对 Hermes 无效的问题。
- 发布 AgentDock 0.1.71：修复工作区 Provider 配置保存后由于 `runtime_config` 缺失 `projects` 导致重新加载恢复旧版 `config.toml` 的问题；扩展 Hermes ACP agent 启动配置，自动注入对应的模型 Provider 环境变量 (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `HERMES_MODEL` 等)。


### 2026-08-16

- 发布 AgentDock 0.1.71：将定时任务（Scheduler / Automation）的归属升级为 Workspace + Channel 联合作用域；支持在 IM 渠道对话内自动按当前群聊隔离任务查询；CLI `lac scheduler add / list` 支持显式 `--platform`、`--channel` 与 `--all-channels`；桌面端 UI 新增渠道选择与多渠道标签过滤。

### 2026-08-05

- 发布 AgentDock 0.1.70：把模型 Provider (服务商) 的全局配置与工作区配置彻底解耦，新增独立的 AI 服务商管理页面 (`/providers`) 与侧边栏导航，简化工作区项目设置中的服务商绑定关联。

### 2026-07-29

- 发布 AgentDock 0.1.69：支持股票行情 Monitor Provider (`stock.quote`) 真实线上行情数据拉取，原生支持美股、A股、港股股票代码标准化解析与双通道行情 API 抓取（支持 GBK/UTF-8 字符解码）；集成显式 Mock 模式与网络异常降级防护。

### 2026-07-28

- 发布 AgentDock 0.1.68：彻底消除 ACP Store 与 Agent Registry 间的循环依赖；完成全项目圈复杂度 (Cyclomatic Complexity) 专项重构，优化 Top 10 高复杂度函数（最高复杂度从 76 降至 39）；降低重复代码率至 4.77%；建立强制 Pre-Commit 全套质量校验流程。

### 2026-07-19

- 发布 AgentDock 0.1.67：统一 Scheduler、Automation 与 Monitor 的后台 Agent 执行超时为 1 小时；超时后会中断对应 ACP run，并避免误取消同一会话中已开始的新任务。

### 2026-07-17

- 发布 AgentDock 0.1.66；当时的发布说明将 Automation 超时标记为已延长至 1 小时，但执行代码仍保留 15 分钟默认值，实际修复见 2026-07-19。

### 2026-07-15

- 定时任务（cron）现在使用服务器本地时区解释表达式——`0 1 * * *` 会在本地凌晨 1 点触发，而不是 UTC。支持任意 IANA 时区（如 `Asia/Shanghai`、`America/New_York`），并正确处理 DST 夏令时跳变。

### 2026-07-13

- 条件自动化现已统一 Scheduler 与 Monitor 的 Activation、Condition、Action 和 Delivery 边界，并提供逐项 macOS/Linux Sandbox 部署诊断、Linux 镜像依赖及 Ubuntu 24.04+ 专用 AppArmor 安全配置指引；Windows 脚本执行保持 fail-closed。

### 2026-07-12

- Approved automation scripts now use a strict JSON condition protocol with environment-only secret injection, bounded streaming output, and fail-closed approval/interpreter checks.
- Agents can now author condition-trigger Automations through managed LAC commands and a staged, two-approval sandbox workflow.

### 2026-07-08

- Automation script packages are staged immutably with manifest-declared permissions, limits, and package-hash validation before approval workflows use them.

### 2026-07-10

- Approved automation scripts now run through a fail-closed macOS/Linux Sandbox Runtime adapter with Windows capability diagnostics and temp-only filesystem policy.

### 2026-06-21

- 桌面端统一通过 Core SDK 访问 Local AI Core，移除旧登录、项目、会话和 renderer API 双轨实现。
- Workspace Registry 成为项目配置权威数据源，并使用不随显示名称变化的稳定 workspace ID。
- Local AI Core HTTP API 增加统一请求校验与 400 错误语义；Agent 工具策略和知识库上下文统一由 Core 注入。
- 简化插件 capability/runtime 装配，拆分 bridge event stream 与知识库 domain contracts，并将类型检查纳入测试门禁。

### 2026-06-20

- 发布 AgentDock 0.1.56。
- 将 ACP `session/prompt` 超时从 15 分钟提高到 180 分钟，避免长任务（如凌晨定时归档）在 Agent 仍在流式输出时被硬切断。
- 修复 LocalCoreError 日志泄漏 `[object Object]` 的问题：`LocalCoreError` 构造器、`toLocalCoreErrorInfo`、`formatLogError` 三处入口都对 message 做了字符串化兜底，后续报错能记录到真实文本。

### 2026-06-19

- Lark/Feishu 与微信 channel 共用流式 inbound 附件存储接口，统一执行安全命名、大小限制、临时文件清理和原子落盘；微信文件下载改为流式 AES 解密，图片同时保留 Agent 可访问的落盘 URI（如适用）与多模态 Base64 数据。
- 发布 AgentDock 0.1.55。
- Lark/Feishu 收到的普通文件改为流式下载到工作区 `.agentdock/channel-uploads/lark/<instanceId>/`，并以本地路径传给 Agent，避免整文件读入内存并转换为 Base64；可通过平台选项 `downloads_dir` 覆盖目录。

### 2026-06-15

- Local AI Core 项目配置迁移到 `runtime/local-core.db` 的 SQLite 持久化存储；旧 TOML 仅在迁移期被导入一次，后续不再回写。自 2026-08-14 起 config.toml 及其导入逻辑已彻底移除，SQLite 为唯一配置来源。

### 2026-06-14

- 聊天输入框下方新增权限模式选择器，可在请求批准和完全访问之间切换，并随当前线程保存。
- 在 channel（Lark/Feishu/WeChat）里执行 `/agent use` 切换 Agent 时，选择会持久化到频道级偏好；后续 `/new` 创建新会话或重启后，新线程会自动继承该偏好。
- 修复定时任务（side-thread 模式）在创建调度线程时忽略频道级 Agent 偏好、总是回退到 workspace 默认 Agent 的问题；现在调度线程也按频道偏好选择 Agent，未设置时仍回退到 workspace 默认。
- 修复 `lac scheduler edit <id> --cron "..."` 只改 cron 时会清空定时任务 message/description 的问题。

### 2026-05-24

- 重构 Local AI Core 控制器：提取 ChannelService 与 ExternalService 为独立领域服务，Controller 缩至约 20 个方法，只保留生命周期、配置和事件编排。
- 拆分 Server 路由：102 路 switch 替换为 Map-based handler 调度，按 domain 提取为 14 个独立 handler 模块（runtime、runtimes、thread、workspace、security、task、scheduler、automation、knowledge、capabilities、provider、channel、external、openai），server.ts 从 1518 行缩减至 396 行。
- 修复 lac-cli 与 knowledge-skill-script 测试在沙箱环境下的兼容性：用全局 fetch mock 替代 TCP server.listen，EPERM 时优雅跳过。

### 2026-05-16

- 优化桌面与 Web 聊天界面视觉层级：统一会话列表、消息气泡、工具结果卡片和输入区样式，降低装饰噪音，提升长对话可读性。
- 统一工作区、概览、知识库、自动化、系统诊断、项目与会话列表页面的轻量面板、列表行、状态摘要和操作按钮样式。

### 2026-05-15

- 删除旧的 sandbox WebSocket proxy 兼容路径，云端 sandbox ACP 通信统一走 HTTP NDJSON bridge。
- 云端模式默认按 thread 复用 sandbox/ACP session，并增加 idle TTL 与阶段耗时日志，降低连续对话的首 token 延迟。
- 新增外部系统 API，可按 `user_id` 创建/复用项目、发起 agent run，并通过 per-run SSE 订阅回答过程；compose 模式下外部 workspace 默认持久化到 `AGENTDOCK_EXTERNAL_WORKSPACE_ROOT`。
- 新增 OpenAI Chat Completions 兼容入口 `/api/local/v1/openai/chat/completions`，通过 `metadata.user_id/project_id/thread_id` 映射外部身份，统一在 sandbox + yolo 模式下运行，并以 OpenAI chunk + `agentdock` 扩展字段流式返回思考、规划和工具进度。

### 2026-05-14

- Docker Compose 支持一键启动 AgentDock Web、Local AI Core 和 OpenSandbox，Core 容器默认通过 compose 内网访问 OpenSandbox。
- 工作区“云端模式”改为选择 Deployment Profile，项目只保存 Sandbox Provider / Runtime Image 引用、state scope 和资源覆盖项。
- Sandbox 模式下工作区路径作为 OpenSandbox host mount 使用，Core 启动代理不再要求该路径在 Core 容器内可见。
- 新增部署诊断接口与 `pnpm e2e:compose`，用于检查 Web/Core/OpenSandbox/Docker socket/工作区挂载和 sandbox 镜像注册。
- Docker Compose 云端模式支持通过 `AGENTDOCK_SANDBOX_STATE_HOST_ROOT` 将 agent state 持久化到 OpenSandbox 可挂载的宿主机路径。
- Sandbox 镜像改为通用 HTTP NDJSON ACP bridge：容器 HTTP 接口只转发标准 ACP JSON-RPC，和具体 agent runtime 解耦。
- 云端模式新增 execution 元数据、user/project/thread/run state scope、配置迁移和 Pi provider 规范化，便于多用户云端部署与运行排障。
- Provider 从工作区配置中独立为共享模块，工作区现在选择 provider，并支持旧项目内嵌 provider 自动迁移。

### 2026-05-12

- 新增 OpenSandbox 沙箱运行基础：提供 `docker-compose.yaml` 手动启动 OpenSandbox server，项目可开启 sandbox 模式后通过一次性容器运行 agent ACP server，并为 Pi sandbox 预留按用户/项目/Agent 持久化的 runtime state 挂载。
- 发布 AgentDock 0.1.44。
- 本地线程与 Lark/微信通道支持 `/help` 查看命令清单，支持 `/stop` 停止当前正在运行的任务。
- Local AI Core 新增结构化错误模型，ACP runtime 与微信通道会把启动失败、会话过期等问题回写为可诊断状态，并提供 diagnostics 错误摘要与 doctor 自检接口。
- 拆分超大测试文件，按 Local Core 路由、ACP 进度、Lark/Weixin channel gateway 等边界组织集成测试。

### 2026-05-11

- 发布 AgentDock 0.1.43。
- Lark channel 支持群聊 @ 机器人触发，默认忽略未 @ 的群消息，并在转发给 Agent 前清理机器人 mention、保留其他被 @ 用户名。
- 新增事件监控任务框架与 `lac monitor` 子命令，支持通过对话创建股票价格监控，触发后在 side-thread 分析并把过程回传到 channel。
- Lark、微信和桌面会话新增 `/new`、`/list`、`/switch`、`/history`、`/name`、`/search`、`/del` 会话命令；Lark 可通过会话卡片按钮切换和删除。
- 会话命令执行路径改为 effects 模型，并抽出 channel 共享 runtime；桌面 `/new`、`/switch` 现在会跟随激活目标会话。
- 发布 AgentDock 0.1.42。
- 线程级 `/mode` 与 `/agent` 命令处理抽取为独立 command service，ACP backend 只负责消息落库、bridge 回复和运行时调度，后续扩展 `/model`、`/knowledge` 等命令更容易复用。

### 2026-05-09

- 发布 AgentDock 0.1.41。
- 支持在线程内使用 `/agent` 命令查看、切换或重置当前 Agent；Lark、微信、桌面会话走同一条线程级配置路径。
- Lark channel 的 Markdown 表格回复改用 schema 2.0 卡片渲染，避免 Post `md` 消息吞掉表格行；超过飞书卡片表格上限时会自动降级为可见列表文本。
- Lark 文本消息发送新增独立渲染层，统一记录 `msgType`、渲染原因和表格数量，便于排查不同飞书消息格式的显示差异。
- 发布 AgentDock 0.1.40。
- Lark channel 的 Post 消息改用 `md` 元素承载 Markdown，避免工具参数代码块显示为灰底富文本块。
- 发布 AgentDock 0.1.39。
- Lark channel 的普通消息改用富文本 Post 发送，Markdown 与工具参数代码块现在会正常渲染。
- 发布 AgentDock 0.1.38。
- Lark channel 的工具调用和最终回答改为发送普通消息，工具参数直接放在 Markdown 代码块中，避免卡片 Markdown 渲染问题。

### 2026-05-08

- 发布 AgentDock 0.1.37。
- 定时任务的 Lark/微信投递现在会回传执行过程、工具进度和最终回答，并记录 delivery 状态便于排查。
- Lark/微信定时任务开始时会先发送任务标题，方便在 channel 中识别当前正在执行的任务。

### 2026-05-07

- 发布 AgentDock 0.1.36。
- 修复 Lark/微信定时任务在 Local AI Core 启动期提前捕获未初始化 workspace router，导致任务触发后无法发送到会话的问题。
- 发布 AgentDock 0.1.35。
- 发布 AgentDock 0.1.33。
- README 新增系统架构简要介绍与 Mermaid 架构图。
- 新增后台关键模块架构文档索引，并补充 kernel、router、channel gateway、knowledge runtime 与 ACP 流程图。
- Local AI Core 日志统一写入 `~/.agentdock/logs`，按 `sys/info/warn/error/debug` 分级文件记录并按文件大小轮动。

### 2026-05-06

- 新增 Hermes 原生 ACP runtime，可通过 `agent.type = "hermes"` 使用 `hermes acp` 对接本地会话运行时。
- Hermes runtime 默认以 YOLO 权限模式启动，先绕开 Hermes ACP 审批回调兼容问题，避免危险命令审批被提前拒绝。
- LAC 定时任务不再固化线程路由，改为按项目和 channel 投递目标动态解析当前线程，避免切换线程后 same-thread 任务失败。
- 收紧公开仓库前的 CI/CD 安全边界：Release 改为 tag-only，部署目标改由 GitHub Secrets 提供，Actions 依赖固定到 commit SHA。
- 项目采用 PolyForm Noncommercial License 1.0.0；商业使用需单独授权。
### 2026-05-04

- LAC 定时任务创建改由 Local Core 根据当前线程绑定解析 Lark/微信路由，agent 仍可直接使用 `lac scheduler add`，避免飞书创建的任务误落到 local route。
- LAC 定时任务运行默认使用 yolo 权限，自动执行工具调用，避免后台任务卡在权限确认上。

### 2026-05-03

- Lark 回传拆分为独立卡片：思考过程按阶段汇总发送，工具调用只发送一次，最终回答使用本轮独立卡片，避免覆盖旧消息。
- 新增内置 Pi Agent runtime，可通过 `agent.type = "pi"` 使用 bundled Pi coding agent 与 ACP adapter，无需额外安装 Claude Code、Codex 或 opencode。
- 新增 Lark 机器人扫码新建/绑定入口，基于官方 Device Flow 自动创建应用，扫码确认后自动感知、写回 App ID/App Secret，并立即激活到可发送消息状态。
- 支持同一个 workspace 绑定多个 Lark/微信 channel 实例，实例级隔离运行时、扫码绑定和消息路由。
- Lark 扫码创建机器人改用官方 OpenClaw 一键配置入口，默认带上 `card.action.trigger` 卡片回传交互回调，并自动启用卡片按钮处理。
- 优化 channel 工具与权限交互：Lark 工具结果默认隐藏详细输出，权限按钮点击完成后移除可重复点击按钮。
- 新增通用 channel outbound 文件回传能力，支持通过当前或指定 Lark/微信会话发送本地文件。
- LAC 定时任务 ID 改为短 ID 展示与操作，`list/info/edit/del/run` 可直接使用列表中的短 ID。
- 调整 Local AI Core channel 目录结构，将 Lark、微信实现隔离到独立模块，并保留公共文件处理能力。
- app、web、Lark/微信 channel 支持线程级 `/mode` 命令，`/mode yolo` 可长期切换为跳过工具权限申请，直到 `/mode default` 恢复。

### 2026-05-02

- 新增通用 channel 图片消息到 ACP 多模态传递。
- 新增 Codex Agent ACP 支持，并接入 runtime 检测与交互权限流程。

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
