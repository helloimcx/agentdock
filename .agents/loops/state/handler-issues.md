# Handler Issues Ledger

Refreshed: 2026-12-05T18:26:06+08:00 (Asia/Shanghai)

## 快照表
| # | Issue | State |
|---:|---|---|
| 326 | [为飞书 Bot 实例配置默认 Agent，已有会话沿用创建时的运行时](https://github.com/helloimcx/agentdock/issues/326) | Open |
| 322 | [&#91;P1&#93;&#91;Hermes/ACP&#93; Hermes 遇到 400/402 等非重试客户端错误时静默中止：渠道无错误提示且 runs 误标 completed](https://github.com/helloimcx/agentdock/issues/322) | Open; local fix implemented; final verify/publish pending |
| 314 | [&#91;P2&#93;&#91;Observability&#93; DreamCoder：Run Event Graph 只读因果导航与证据回溯](https://github.com/helloimcx/agentdock/issues/314) | Open |
| 313 | [&#91;P2&#93;&#91;Product&#93; DreamCoder：Task Objectives 树与可追溯验收证据（目标不等于 Run 状态）](https://github.com/helloimcx/agentdock/issues/313) | Open |
| 312 | [&#91;P1&#93;&#91;UX&#93; DreamCoder：跨 Workspace Agent Cockpit + attention-first minimap（先聚合状态，再做平铺工作台）](https://github.com/helloimcx/agentdock/issues/312) | Open |
| 301 | [&#91;P2&#93;&#91;Butler&#93; 设备侧后台进程无法调用 lac：长外部等待只能靠活跃 run 空转维持，占设备+烧 token](https://github.com/helloimcx/agentdock/issues/301) | Open |
| 300 | [&#91;P2&#93;&#91;Butler&#93; 报告模型没有“部分完成”表达能力：29/30 成功也只能全等或全丢](https://github.com/helloimcx/agentdock/issues/300) | Open |
| 299 | [&#91;P1&#93;&#91;Butler&#93; lac butler info 缺执行观测：无 run 心跳/最后 worker 消息，blockedReason 通道为空实现](https://github.com/helloimcx/agentdock/issues/299) | Open |
| 298 | [&#91;P1&#93;&#91;Butler&#93; workspace 级串行：一个长任务饿死同 workspace 的所有后续 delegation，排队原因在 info 中不可见](https://github.com/helloimcx/agentdock/issues/298) | Open |
| 297 | [&#91;P1&#93;&#91;Butler&#93; 用户已确认完成却无法验收：lac butler complete 强制所有 delegation 为 completed，只能退化为 cancel](https://github.com/helloimcx/agentdock/issues/297) | Open |
| 296 | [&#91;P1&#93;&#91;Butler&#93; Core 重启后 delegation 永久停在 waiting_for_user：pending submission 被标记 unknown 但不重放、无接管入口](https://github.com/helloimcx/agentdock/issues/296) | Open |
| 295 | [&#91;Inspiration&#93; Declarative SOP workflow engine: typed agent/script/human-gate nodes with rework edges and per-node artifacts (Tencent/LoopForge)](https://github.com/helloimcx/agentdock/issues/295) | Open |
| 284 | [&#91;P2&#93;&#91;Runtime&#93; Cumora：事件唤醒合并、双层并发配额与自适应模型调用节流](https://github.com/helloimcx/agentdock/issues/284) | Open |
| 283 | [&#91;P1&#93;&#91;Coordination&#93; Cumora：共享任务的 Freshness Gate + 原子 Work Claim，防止多 Agent 重复交付](https://github.com/helloimcx/agentdock/issues/283) | Open |
| 282 | [&#91;P2&#93;&#91;Reliability&#93; Super-agent：独立 Progress Watchdog（停滞检测、有限恢复、人工升级）](https://github.com/helloimcx/agentdock/issues/282) | Open |
| 281 | [&#91;P2&#93;&#91;Runtime&#93; Super-agent：Async Job Handle 与完成事件唤醒（长任务不占用 ACP Run）](https://github.com/helloimcx/agentdock/issues/281) | Open |
| 280 | [&#91;P1&#93;&#91;Architecture&#93; Super-agent：持久化 Event Subscription + Worker Fast Path（绕过重复 Router 决策）](https://github.com/helloimcx/agentdock/issues/280) | Open |
| 275 | [&#91;Inspiration&#93; 个人信息每日简报工作流：多源聚合 → AI 策展 → 定时投递渠道](https://github.com/helloimcx/agentdock/issues/275) | Open; PR #306 BLOCKED — current main and PR head fail sandbox public-egress verification |
| 267 | [&#91;Inspiration&#93; Declarative pre-execution policy gateway for unattended runs: one action choke point, deny-before-allow CEL rules, audit-before-execute (CopilotKit/OpenBot)](https://github.com/helloimcx/agentdock/issues/267) | Open |
| 265 | [&#91;Inspiration&#93; Structured read-only platform-data access for managed agents: login-wall reads, video subtitles, Chinese platforms behind one stable CLI (Panniantong/Agent-Reach)](https://github.com/helloimcx/agentdock/issues/265) | Open |
| 262 | [&#91;Inspiration&#93; Containerless OS-level sandbox provider: filesystem write fences + network allowlists for local runs without Docker (anthropics/sandbox-runtime)](https://github.com/helloimcx/agentdock/issues/262) | Open |
| 260 | [&#91;P3&#93;&#91;UI-18&#93; 成本页与表单的布局层级需要收敛](https://github.com/helloimcx/agentdock/issues/260) | Open |
| 259 | [&#91;P2&#93;&#91;UI-16&#93; 窄屏沿用桌面信息结构，主任务被列表与固定列挤压](https://github.com/helloimcx/agentdock/issues/259) | Open |
| 258 | [&#91;P2&#93;&#91;UI-15&#93; 原型中的关键任务入口没有对应到当前页面](https://github.com/helloimcx/agentdock/issues/258) | Open |
| 257 | [&#91;P2&#93;&#91;UI-14&#93; 自动化启用状态、运行状态和投递健康混在一起](https://github.com/helloimcx/agentdock/issues/257) | Open |
| 256 | [&#91;P2&#93;&#91;UI-13&#93; 首页待处理任务无法直接处理，标题还混入内部指令](https://github.com/helloimcx/agentdock/issues/256) | Open |
| 255 | [&#91;P2&#93;&#91;UI-12&#93; 预算空表单保存没有可见反馈](https://github.com/helloimcx/agentdock/issues/255) | Open |
| 254 | [&#91;P2&#93;&#91;UI-11&#93; 服务商未保存编辑在导航后静默丢失](https://github.com/helloimcx/agentdock/issues/254) | Open |
| 253 | [&#91;P2&#93;&#91;UI-10&#93; 弹层关闭后的焦点恢复与手机会话抽屉键盘行为不完整](https://github.com/helloimcx/agentdock/issues/253) | Open |
| 252 | [&#91;P2&#93;&#91;UI-09&#93; 折叠导航和技能开关缺少可访问名称](https://github.com/helloimcx/agentdock/issues/252) | Open |
| 251 | [&#91;P2&#93;&#91;UI-08&#93; 可见表单标签没有关联控件](https://github.com/helloimcx/agentdock/issues/251) | Open |
| 250 | [&#91;P1&#93;&#91;UI-07&#93; 窄屏把关键操作挤到屏幕外](https://github.com/helloimcx/agentdock/issues/250) | Open |
| 249 | [&#91;P1&#93;&#91;UI-06&#93; 手机聊天页缺少离开聊天的站内入口](https://github.com/helloimcx/agentdock/issues/249) | Open |
| 248 | [&#91;P1&#93;&#91;UI-05&#93; 成本查询失败被呈现为“零花费、无预算”](https://github.com/helloimcx/agentdock/issues/248) | Open |
| 247 | [&#91;P1&#93;&#91;UI-04&#93; 预算表单写着“当前工作区”，却没有选择真实工作区的入口](https://github.com/helloimcx/agentdock/issues/247) | Open |
| 246 | [&#91;P1&#93;&#91;UI-03&#93; 服务商删除没有确认或撤销](https://github.com/helloimcx/agentdock/issues/246) | Open |
| 245 | [&#91;P1&#93;&#91;UI-02&#93; “立即检查”可能触发真正执行，操作预期不清楚](https://github.com/helloimcx/agentdock/issues/245) | Open |
| 244 | [&#91;P1&#93;&#91;UI-01&#93; “重载配置”实际绑定重启行为](https://github.com/helloimcx/agentdock/issues/244) | Open |
| 243 | [&#91;UX&#93; Show last-seen time for offline mesh devices](https://github.com/helloimcx/agentdock/issues/243) | Open |
| 242 | [&#91;i18n&#93; Localize remaining English labels in the Chinese interface](https://github.com/helloimcx/agentdock/issues/242) | Open |
| 241 | [&#91;Performance&#93; Reduce cold-start latency for the chat route](https://github.com/helloimcx/agentdock/issues/241) | Open |
| 240 | [&#91;Bug&#93; Distinguish zero spend from missing usage or pricing data](https://github.com/helloimcx/agentdock/issues/240) | Open |
| 239 | [&#91;Bug&#93; Make runtime-probe and plugin-health status scopes explicit](https://github.com/helloimcx/agentdock/issues/239) | Open |
| 238 | [&#91;Bug&#93; Reconcile stale running and waiting agent tasks](https://github.com/helloimcx/agentdock/issues/238) | Open |
| 237 | [&#91;Bug&#93; Prevent deleting providers that are still referenced by workspaces](https://github.com/helloimcx/agentdock/issues/237) | Open; PR #266 aa0adf3 verified; CP report cancelled STALE_INPUT; re-claim updated version next run |
| 231 | [&#91;Inspiration&#93; Workspace code-graph: managed agents query the project structure (explain/path/communities) instead of grep+read](https://github.com/helloimcx/agentdock/issues/231) | Open |
| 229 | [Investigate provider request timeouts during scheduled automation runs](https://github.com/helloimcx/agentdock/issues/229) | Open |
| 219 | [&#91;Inspiration&#93; Reference coding: agents reuse indexed OSS solutions before writing, via local autoindex search](https://github.com/helloimcx/agentdock/issues/219) | Open |
| 217 | [&#91;Inspiration&#93; Run-trajectory auditing: independent policy/judge passes over real automation runs for authority alignment](https://github.com/helloimcx/agentdock/issues/217) | Open |
| 212 | [&#91;Inspiration&#93; Shared live agent sessions: teammates spectate, co-drive, and take over approvals on a running run](https://github.com/helloimcx/agentdock/issues/212) | Open |
| 210 | [&#91;Inspiration&#93; Record-once, replay-model-free automation runs for agent-driven UI tasks](https://github.com/helloimcx/agentdock/issues/210) | Open |
| 205 | [&#91;Inspiration&#93; Hybrid code-review automation: deterministic diff pipeline + line-anchored agent findings](https://github.com/helloimcx/agentdock/issues/205) | Open |
| 198 | [&#91;Inspiration&#93; Skill output contracts: schema-validated machine-readable deliverables rendered as native views (cloudflare/security-audit-skill)](https://github.com/helloimcx/agentdock/issues/198) | Open |
| 197 | [&#91;Inspiration&#93; Desktop computer-use surface: a11y-driven control of native apps, VM Spaces sandbox, and logged-in app teleport (trycua/cua)](https://github.com/helloimcx/agentdock/issues/197) | Open |
| 196 | [&#91;Inspiration&#93; PII / sensitive-data redaction layer at system boundaries: channel in/out, provider egress, traces, knowledge ingestion](https://github.com/helloimcx/agentdock/issues/196) | Open |
| 194 | [&#91;Inspiration&#93; Agent preset roster: browsable gallery + one-click install of community agent definitions (lac agent add owner/repo)](https://github.com/helloimcx/agentdock/issues/194) | Open |
| 193 | [&#91;Inspiration&#93; Agent-built gadgets: persistent, sandboxed mini-apps users keep and iterate on, beyond one-shot run artifacts](https://github.com/helloimcx/agentdock/issues/193) | Open |
| 190 | [&#91;Inspiration&#93; Agent teams: persistent role-based team topology with lead-agent delegation and cross-agent task handoff](https://github.com/helloimcx/agentdock/issues/190) | Open |
| 186 | [Bug: Overview keeps long-stale tasks marked as running](https://github.com/helloimcx/agentdock/issues/186) | Open |
| 172 | [&#91;Inspiration&#93; Speculative permission gates: simulate blocked actions so unattended runs keep working, reconcile on approval](https://github.com/helloimcx/agentdock/issues/172) | Open |
| 165 | [&#91;Inspiration&#93; Tool-output compression layer: type-aware lossy compression of agent input with originals-on-demand retrieval](https://github.com/helloimcx/agentdock/issues/165) | Open |
| 163 | [&#91;Inspiration&#93; Workspace pack format: bundle skills + standards rules + MCP servers into one declarative, installable unit](https://github.com/helloimcx/agentdock/issues/163) | Open |
| 159 | [&#91;Inspiration&#93; Vectorless tree-index retrieval: reasoning-based document navigation as a second knowledge retrieval provider](https://github.com/helloimcx/agentdock/issues/159) | Open |
| 158 | [&#91;Inspiration&#93; Secrets gateway for sandboxed runs: egress proxy injects credentials to approved endpoints so agent processes never hold raw keys](https://github.com/helloimcx/agentdock/issues/158) | Open |
| 149 | [&#91;Inspiration&#93; Workspace action catalog: define each capability once, consumed identically by renderer and managed agents](https://github.com/helloimcx/agentdock/issues/149) | Open |
| 136 | [&#91;Inspiration&#93; Knowledge compilation layer: distill ingested sources into an interlinked, Obsidian-compatible wiki alongside ai-vector retrieval](https://github.com/helloimcx/agentdock/issues/136) | Open |
| 126 | [&#91;Inspiration&#93; Local speech-to-text fallback for inbound channel voice messages: weixin drops untranscribed voice, lark ignores audio](https://github.com/helloimcx/agentdock/issues/126) | Open |
| 121 | [&#91;Inspiration&#93; Web ingestion for knowledge bases: URL sources cleaned to markdown into the ai-vector pipeline (crawl4ai-style fetch-and-clean primitive)](https://github.com/helloimcx/agentdock/issues/121) | Open |
| 119 | [&#91;Inspiration&#93; Token-based P2P tunnel mode for cross-device core access: connection tokens instead of exposed ports (tailcat model)](https://github.com/helloimcx/agentdock/issues/119) | Open |
| 109 | [&#91;Inspiration&#93; Companion device capabilities: paired phone (or browser) as the agent camera/screen/canvas, gated by device permissions](https://github.com/helloimcx/agentdock/issues/109) | Open |
| 108 | [&#91;Inspiration&#93; Telegram channel adapter first: international entry channel for the gateway (declared platform types still unimplemented)](https://github.com/helloimcx/agentdock/issues/108) | Open |
| 107 | [&#91;Inspiration&#93; Agent eval harness: reproducible benchmark specs (task suite × agents × models) with persisted, cost-aware comparison results](https://github.com/helloimcx/agentdock/issues/107) | Open |
| 106 | [&#91;Inspiration&#93; Event-sourced run log as source of truth: interrupted-turn resume, session branching, and evidence-preserving context tiering](https://github.com/helloimcx/agentdock/issues/106) | Open |
| 99 | [&#91;Inspiration&#93; Local model routing layer: weak/strong tiers, fallback chain and escalation so unattended automations run on cheaper models](https://github.com/helloimcx/agentdock/issues/99) | Open |
| 93 | [&#91;Inspiration&#93; Skill supply-chain security gate: scan third-party SKILL.md (T01-T09) before install + local AI stack CVE check](https://github.com/helloimcx/agentdock/issues/93) | Open |
| 88 | [&#91;Inspiration&#93; Tiered context loading (L0/L1/L2) and a unified context namespace across knowledge/skills/memory](https://github.com/helloimcx/agentdock/issues/88) | Open |
| 79 | [&#91;Inspiration&#93; Agent capability expansion via CLI-Anything harnesses: let agents drive Blender/LibreOffice/FreeCAD etc. as skills](https://github.com/helloimcx/agentdock/issues/79) | Open |
| 76 | [&#91;Inspiration&#93; Spec-driven project mode: native spec-kit workflow (constitution/spec/plan/tasks) with task dispatch to agents and scheduler](https://github.com/helloimcx/agentdock/issues/76) | Open |
| 70 | [&#91;Inspiration&#93; Parallel agent fan-out: same prompt to N agents in isolated worktrees, compare and pick winner](https://github.com/helloimcx/agentdock/issues/70) | Open |
| 64 | [&#91;Inspiration&#93; Self-refining automations: distill recurring run patterns into Skills/prompt updates with evidence](https://github.com/helloimcx/agentdock/issues/64) | Open |

| # | Issue | State |
|---:|---|---|
| 326 | [为飞书 Bot 实例配置默认 Agent，已有会话沿用创建时的运行时](https://github.com/helloimcx/agentdock/issues/326) | Open |
| 322 | [&#91;P1&#93;&#91;Hermes/ACP&#93; Hermes 遇到 400/402 等非重试客户端错误时静默中止：渠道无错误提示且 runs 误标 completed](https://github.com/helloimcx/agentdock/issues/322) | Open |
| 314 | [&#91;P2&#93;&#91;Observability&#93; DreamCoder：Run Event Graph 只读因果导航与证据回溯](https://github.com/helloimcx/agentdock/issues/314) | Open |
| 313 | [&#91;P2&#93;&#91;Product&#93; DreamCoder：Task Objectives 树与可追溯验收证据（目标不等于 Run 状态）](https://github.com/helloimcx/agentdock/issues/313) | Open |
| 312 | [&#91;P1&#93;&#91;UX&#93; DreamCoder：跨 Workspace Agent Cockpit + attention-first minimap（先聚合状态，再做平铺工作台）](https://github.com/helloimcx/agentdock/issues/312) | Open |
| 301 | [&#91;P2&#93;&#91;Butler&#93; 设备侧后台进程无法调用 lac：长外部等待只能靠活跃 run 空转维持，占设备+烧 token](https://github.com/helloimcx/agentdock/issues/301) | Open |
| 300 | [&#91;P2&#93;&#91;Butler&#93; 报告模型没有“部分完成”表达能力：29/30 成功也只能全等或全丢](https://github.com/helloimcx/agentdock/issues/300) | Open |
| 299 | [&#91;P1&#93;&#91;Butler&#93; lac butler info 缺执行观测：无 run 心跳/最后 worker 消息，blockedReason 通道为空实现](https://github.com/helloimcx/agentdock/issues/299) | Open |
| 298 | [&#91;P1&#93;&#91;Butler&#93; workspace 级串行：一个长任务饿死同 workspace 的所有后续 delegation，排队原因在 info 中不可见](https://github.com/helloimcx/agentdock/issues/298) | Open |
| 297 | [&#91;P1&#93;&#91;Butler&#93; 用户已确认完成却无法验收：lac butler complete 强制所有 delegation 为 completed，只能退化为 cancel](https://github.com/helloimcx/agentdock/issues/297) | Open |
| 296 | [&#91;P1&#93;&#91;Butler&#93; Core 重启后 delegation 永久停在 waiting_for_user：pending submission 被标记 unknown 但不重放、无接管入口](https://github.com/helloimcx/agentdock/issues/296) | Open |
| 295 | [&#91;Inspiration&#93; Declarative SOP workflow engine: typed agent/script/human-gate nodes with rework edges and per-node artifacts (Tencent/LoopForge)](https://github.com/helloimcx/agentdock/issues/295) | Open |
| 284 | [&#91;P2&#93;&#91;Runtime&#93; Cumora：事件唤醒合并、双层并发配额与自适应模型调用节流](https://github.com/helloimcx/agentdock/issues/284) | Open |
| 283 | [&#91;P1&#93;&#91;Coordination&#93; Cumora：共享任务的 Freshness Gate + 原子 Work Claim，防止多 Agent 重复交付](https://github.com/helloimcx/agentdock/issues/283) | Open |
| 282 | [&#91;P2&#93;&#91;Reliability&#93; Super-agent：独立 Progress Watchdog（停滞检测、有限恢复、人工升级）](https://github.com/helloimcx/agentdock/issues/282) | Open |
| 281 | [&#91;P2&#93;&#91;Runtime&#93; Super-agent：Async Job Handle 与完成事件唤醒（长任务不占用 ACP Run）](https://github.com/helloimcx/agentdock/issues/281) | Open |
| 280 | [&#91;P1&#93;&#91;Architecture&#93; Super-agent：持久化 Event Subscription + Worker Fast Path（绕过重复 Router 决策）](https://github.com/helloimcx/agentdock/issues/280) | Open |
| 279 | [&#91;P1&#93;&#91;Architecture&#93; Super-agent：以 Task 为中心建立跨 ACP / Butler / Automation 的统一关联视图](https://github.com/helloimcx/agentdock/issues/279) | Open; PR #285 BLOCKED — head and current main fail sandbox public-egress verification |
| 275 | [&#91;Inspiration&#93; 个人信息每日简报工作流：多源聚合 → AI 策展 → 定时投递渠道](https://github.com/helloimcx/agentdock/issues/275) | Open; PR #306 BLOCKED — current main and PR head fail sandbox public-egress verification |
| 267 | [&#91;Inspiration&#93; Declarative pre-execution policy gateway for unattended runs: one action choke point, deny-before-allow CEL rules, audit-before-execute (CopilotKit/OpenBot)](https://github.com/helloimcx/agentdock/issues/267) | Open |
| 265 | [&#91;Inspiration&#93; Structured read-only platform-data access for managed agents: login-wall reads, video subtitles, Chinese platforms behind one stable CLI (Panniantong/Agent-Reach)](https://github.com/helloimcx/agentdock/issues/265) | Open |
| 262 | [&#91;Inspiration&#93; Containerless OS-level sandbox provider: filesystem write fences + network allowlists for local runs without Docker (anthropics/sandbox-runtime)](https://github.com/helloimcx/agentdock/issues/262) | Open |
| 260 | [&#91;P3&#93;&#91;UI-18&#93; 成本页与表单的布局层级需要收敛](https://github.com/helloimcx/agentdock/issues/260) | Open |
| 259 | [&#91;P2&#93;&#91;UI-16&#93; 窄屏沿用桌面信息结构，主任务被列表与固定列挤压](https://github.com/helloimcx/agentdock/issues/259) | Open |
| 258 | [&#91;P2&#93;&#91;UI-15&#93; 原型中的关键任务入口没有对应到当前页面](https://github.com/helloimcx/agentdock/issues/258) | Open |
| 257 | [&#91;P2&#93;&#91;UI-14&#93; 自动化启用状态、运行状态和投递健康混在一起](https://github.com/helloimcx/agentdock/issues/257) | Open |
| 256 | [&#91;P2&#93;&#91;UI-13&#93; 首页待处理任务无法直接处理，标题还混入内部指令](https://github.com/helloimcx/agentdock/issues/256) | Open |
| 255 | [&#91;P2&#93;&#91;UI-12&#93; 预算空表单保存没有可见反馈](https://github.com/helloimcx/agentdock/issues/255) | Open |
| 254 | [&#91;P2&#93;&#91;UI-11&#93; 服务商未保存编辑在导航后静默丢失](https://github.com/helloimcx/agentdock/issues/254) | Open |
| 253 | [&#91;P2&#93;&#91;UI-10&#93; 弹层关闭后的焦点恢复与手机会话抽屉键盘行为不完整](https://github.com/helloimcx/agentdock/issues/253) | Open |
| 252 | [&#91;P2&#93;&#91;UI-09&#93; 折叠导航和技能开关缺少可访问名称](https://github.com/helloimcx/agentdock/issues/252) | Open |
| 251 | [&#91;P2&#93;&#91;UI-08&#93; 可见表单标签没有关联控件](https://github.com/helloimcx/agentdock/issues/251) | Open |
| 250 | [&#91;P1&#93;&#91;UI-07&#93; 窄屏把关键操作挤到屏幕外](https://github.com/helloimcx/agentdock/issues/250) | Open |
| 249 | [&#91;P1&#93;&#91;UI-06&#93; 手机聊天页缺少离开聊天的站内入口](https://github.com/helloimcx/agentdock/issues/249) | Open |
| 248 | [&#91;P1&#93;&#91;UI-05&#93; 成本查询失败被呈现为“零花费、无预算”](https://github.com/helloimcx/agentdock/issues/248) | Open |
| 247 | [&#91;P1&#93;&#91;UI-04&#93; 预算表单写着“当前工作区”，却没有选择真实工作区的入口](https://github.com/helloimcx/agentdock/issues/247) | Open |
| 246 | [&#91;P1&#93;&#91;UI-03&#93; 服务商删除没有确认或撤销](https://github.com/helloimcx/agentdock/issues/246) | Open |
| 245 | [&#91;P1&#93;&#91;UI-02&#93; “立即检查”可能触发真正执行，操作预期不清楚](https://github.com/helloimcx/agentdock/issues/245) | Open |
| 244 | [&#91;P1&#93;&#91;UI-01&#93; “重载配置”实际绑定重启行为](https://github.com/helloimcx/agentdock/issues/244) | Open |
| 243 | [&#91;UX&#93; Show last-seen time for offline mesh devices](https://github.com/helloimcx/agentdock/issues/243) | Open |
| 242 | [&#91;i18n&#93; Localize remaining English labels in the Chinese interface](https://github.com/helloimcx/agentdock/issues/242) | Open |
| 241 | [&#91;Performance&#93; Reduce cold-start latency for the chat route](https://github.com/helloimcx/agentdock/issues/241) | Open |
| 240 | [&#91;Bug&#93; Distinguish zero spend from missing usage or pricing data](https://github.com/helloimcx/agentdock/issues/240) | Open |
| 239 | [&#91;Bug&#93; Make runtime-probe and plugin-health status scopes explicit](https://github.com/helloimcx/agentdock/issues/239) | Open |
| 238 | [&#91;Bug&#93; Reconcile stale running and waiting agent tasks](https://github.com/helloimcx/agentdock/issues/238) | Open |
| 237 | [&#91;Bug&#93; Prevent deleting providers that are still referenced by workspaces](https://github.com/helloimcx/agentdock/issues/237) | Open; PR #266 aa0adf3 verified; CP report cancelled STALE_INPUT; re-claim updated version next run |
| 231 | [&#91;Inspiration&#93; Workspace code-graph: managed agents query the project structure (explain/path/communities) instead of grep+read](https://github.com/helloimcx/agentdock/issues/231) | Open |
| 229 | [Investigate provider request timeouts during scheduled automation runs](https://github.com/helloimcx/agentdock/issues/229) | Open |
| 219 | [&#91;Inspiration&#93; Reference coding: agents reuse indexed OSS solutions before writing, via local autoindex search](https://github.com/helloimcx/agentdock/issues/219) | Open |
| 217 | [&#91;Inspiration&#93; Run-trajectory auditing: independent policy/judge passes over real automation runs for authority alignment](https://github.com/helloimcx/agentdock/issues/217) | Open |
| 212 | [&#91;Inspiration&#93; Shared live agent sessions: teammates spectate, co-drive, and take over approvals on a running run](https://github.com/helloimcx/agentdock/issues/212) | Open |
| 210 | [&#91;Inspiration&#93; Record-once, replay-model-free automation runs for agent-driven UI tasks](https://github.com/helloimcx/agentdock/issues/210) | Open |
| 205 | [&#91;Inspiration&#93; Hybrid code-review automation: deterministic diff pipeline + line-anchored agent findings](https://github.com/helloimcx/agentdock/issues/205) | Open |
| 198 | [&#91;Inspiration&#93; Skill output contracts: schema-validated machine-readable deliverables rendered as native views (cloudflare/security-audit-skill)](https://github.com/helloimcx/agentdock/issues/198) | Open |
| 197 | [&#91;Inspiration&#93; Desktop computer-use surface: a11y-driven control of native apps, VM Spaces sandbox, and logged-in app teleport (trycua/cua)](https://github.com/helloimcx/agentdock/issues/197) | Open |
| 196 | [&#91;Inspiration&#93; PII / sensitive-data redaction layer at system boundaries: channel in/out, provider egress, traces, knowledge ingestion](https://github.com/helloimcx/agentdock/issues/196) | Open |
| 194 | [&#91;Inspiration&#93; Agent preset roster: browsable gallery + one-click install of community agent definitions (lac agent add owner/repo)](https://github.com/helloimcx/agentdock/issues/194) | Open |
| 193 | [&#91;Inspiration&#93; Agent-built gadgets: persistent, sandboxed mini-apps users keep and iterate on, beyond one-shot run artifacts](https://github.com/helloimcx/agentdock/issues/193) | Open |
| 190 | [&#91;Inspiration&#93; Agent teams: persistent role-based team topology with lead-agent delegation and cross-agent task handoff](https://github.com/helloimcx/agentdock/issues/190) | Open |
| 186 | [Bug: Overview keeps long-stale tasks marked as running](https://github.com/helloimcx/agentdock/issues/186) | Open |
| 172 | [&#91;Inspiration&#93; Speculative permission gates: simulate blocked actions so unattended runs keep working, reconcile on approval](https://github.com/helloimcx/agentdock/issues/172) | Open |
| 165 | [&#91;Inspiration&#93; Tool-output compression layer: type-aware lossy compression of agent input with originals-on-demand retrieval](https://github.com/helloimcx/agentdock/issues/165) | Open |
| 163 | [&#91;Inspiration&#93; Workspace pack format: bundle skills + standards rules + MCP servers into one declarative, installable unit](https://github.com/helloimcx/agentdock/issues/163) | Open |
| 159 | [&#91;Inspiration&#93; Vectorless tree-index retrieval: reasoning-based document navigation as a second knowledge retrieval provider](https://github.com/helloimcx/agentdock/issues/159) | Open |
| 158 | [&#91;Inspiration&#93; Secrets gateway for sandboxed runs: egress proxy injects credentials to approved endpoints so agent processes never hold raw keys](https://github.com/helloimcx/agentdock/issues/158) | Open |
| 149 | [&#91;Inspiration&#93; Workspace action catalog: define each capability once, consumed identically by renderer and managed agents](https://github.com/helloimcx/agentdock/issues/149) | Open |
| 136 | [&#91;Inspiration&#93; Knowledge compilation layer: distill ingested sources into an interlinked, Obsidian-compatible wiki alongside ai-vector retrieval](https://github.com/helloimcx/agentdock/issues/136) | Open |
| 126 | [&#91;Inspiration&#93; Local speech-to-text fallback for inbound channel voice messages: weixin drops untranscribed voice, lark ignores audio](https://github.com/helloimcx/agentdock/issues/126) | Open |
| 121 | [&#91;Inspiration&#93; Web ingestion for knowledge bases: URL sources cleaned to markdown into the ai-vector pipeline (crawl4ai-style fetch-and-clean primitive)](https://github.com/helloimcx/agentdock/issues/121) | Open |
| 119 | [&#91;Inspiration&#93; Token-based P2P tunnel mode for cross-device core access: connection tokens instead of exposed ports (tailcat model)](https://github.com/helloimcx/agentdock/issues/119) | Open |
| 109 | [&#91;Inspiration&#93; Companion device capabilities: paired phone (or browser) as the agent camera/screen/canvas, gated by device permissions](https://github.com/helloimcx/agentdock/issues/109) | Open |
| 108 | [&#91;Inspiration&#93; Telegram channel adapter first: international entry channel for the gateway (declared platform types still unimplemented)](https://github.com/helloimcx/agentdock/issues/108) | Open |
| 107 | [&#91;Inspiration&#93; Agent eval harness: reproducible benchmark specs (task suite × agents × models) with persisted, cost-aware comparison results](https://github.com/helloimcx/agentdock/issues/107) | Open |
| 106 | [&#91;Inspiration&#93; Event-sourced run log as source of truth: interrupted-turn resume, session branching, and evidence-preserving context tiering](https://github.com/helloimcx/agentdock/issues/106) | Open |
| 99 | [&#91;Inspiration&#93; Local model routing layer: weak/strong tiers, fallback chain and escalation so unattended automations run on cheaper models](https://github.com/helloimcx/agentdock/issues/99) | Open |
| 93 | [&#91;Inspiration&#93; Skill supply-chain security gate: scan third-party SKILL.md (T01-T09) before install + local AI stack CVE check](https://github.com/helloimcx/agentdock/issues/93) | Open |
| 88 | [&#91;Inspiration&#93; Tiered context loading (L0/L1/L2) and a unified context namespace across knowledge/skills/memory](https://github.com/helloimcx/agentdock/issues/88) | Open |
| 79 | [&#91;Inspiration&#93; Agent capability expansion via CLI-Anything harnesses: let agents drive Blender/LibreOffice/FreeCAD etc. as skills](https://github.com/helloimcx/agentdock/issues/79) | Open |
| 76 | [&#91;Inspiration&#93; Spec-driven project mode: native spec-kit workflow (constitution/spec/plan/tasks) with task dispatch to agents and scheduler](https://github.com/helloimcx/agentdock/issues/76) | Open |
| 70 | [&#91;Inspiration&#93; Parallel agent fan-out: same prompt to N agents in isolated worktrees, compare and pick winner](https://github.com/helloimcx/agentdock/issues/70) | Open |
| 64 | [&#91;Inspiration&#93; Self-refining automations: distill recurring run patterns into Skills/prompt updates with evidence](https://github.com/helloimcx/agentdock/issues/64) | Open |
