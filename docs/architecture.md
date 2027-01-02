# AgentDock Architecture Facts

This document is the provider-neutral source of truth for AgentDock's system architecture, process boundaries, communication protocols, and data ownership.

For visual diagrams and the interactive L1-L3 Architecture Matrix, see [architecture overview](architecture/overview.md).
For the architecture maintenance policy, see [architecture maintenance policy](architecture/maintenance.md).
For diagram provider settings, see [diagram provider settings](architecture/diagram-provider.yaml).
For semantic architecture change history, see [architecture change history](architecture/changes/).

---

## 1. System Goals & Context

AgentDock is a hybrid Desktop and Web platform designed to orchestrate local and cloud-based autonomous coding and task agents. It integrates desktop workflow acceleration with enterprise collaboration channels (Lark, WeChat Work), secure sandboxing, and background scheduling.

Key capabilities:
- Multi-agent runtime orchestration via Agent Client Protocol (ACP)
- Secure isolation via Docker / OpenSandbox container runtimes
- Channel gateways bridging team messaging to agent sessions
- Butler bot coordination across explicitly configured channel bots
- Background cron scheduling and automation monitors
- Local knowledge base indexing and retrieval

---

## 2. Process Boundaries & Public Entry Points

```
┌────────────────────────────────────────────────────────┐
│            Electron Shell (apps/desktop/)              │
│  - Spawns AgentDock Daemon child process               │
│  - Hosts BrowserWindow / Native menus / App lifecycle  │
└──────────────────────────┬─────────────────────────────┘
                           │ (Spawns & monitors)
                           ▼
┌────────────────────────────────────────────────────────┐
│         React Renderer (apps/web/ - Port 5173)         │
│  - UI views: Threads, Workspaces, Automations, Skills  │
│  - State: Zustand stores (auth, channel, thread)       │
└──────────────────────────┬─────────────────────────────┘
                           │ HTTP REST & WebSocket
                           │ http://127.0.0.1:9831/api/local/v1/*
                           ▼
┌────────────────────────────────────────────────────────┐
│         AgentDock Daemon (apps/daemon/)                │
│  - Port 9831 (HTTP server & WebSocket event bus)       │
│  - Workspace router & thread management                │
│  - ACP session coordinator & agent process spawner     │
│  - Butler Channel entry, LAC dispatch & durable checks │
│  - Cron scheduler & automation triggers                │
│  - Channel gateways: Lark, WeChat                      │
│  - SQLite local storage & knowledge index              │
└────────────┬─────────────────────────────┬─────────────┘
             │                             │
             │ HTTP NDJSON Bridge          │ Docker / OpenSandbox API
             ▼                             ▼
┌──────────────────────────┐  ┌──────────────────────────┐
│ Channel Gateways / Users │  │  Sandbox Container Layer │
│ - Lark Bot Webhooks/WS   │  │  - Agent execution env   │
│ - WeChat Work Inbound    │  │  - Isolated filesystem   │
└──────────────────────────┘  └──────────────────────────┘
```

### Public Entry Points

1. **Desktop App**: Launched via `apps/desktop/src/main.ts`. Spawns `apps/daemon/` using Node.js runtime (`ELECTRON_RUN_AS_NODE=1`), polls `http://127.0.0.1:9831/api/local/v1/health`, then opens the renderer window. Note: `apps/desktop/src/preload.ts` exposes no Electron IPC bridge; all frontend-to-backend communication strictly uses HTTP/WebSocket via `@agentdock/sdk`.
2. **Web Admin UI**: Served via Vite or production bundle from `apps/web/`. Interacts with AgentDock Daemon via `/api/local/v1/*`.
3. **AgentDock Daemon REST & WebSocket API**:
   - `GET /api/local/v1/health`: Daemon health probe
   - `/api/local/v1/workspaces/*`: Workspace configurations and route bindings. `GET /api/local/v1/workspaces` returns healthy summaries unchanged and includes any workspace whose route resolution failed with `unavailable: true` and `unavailableReason` (for example, a missing provider). This tolerance is specific to listing; it does not make the affected workspace runnable.
   - `/api/local/v1/threads/*`: Conversational threads, messages, and permission requests
   - `/api/local/v1/runs/*`: ACP agent execution runs and streaming events
   - `/api/local/v1/scheduler/*`: Recurring cron jobs and automated delivery
   - `/api/local/v1/automation/hooks/:hookId`: External inbound webhook triggers for event-driven monitors
   - `/api/local/v1/standards/*`: Standard packs catalog, AST security scanning, and installation
   - `/api/local/v1/workspaces/:workspaceId/standards/*`: Workspace standards configuration, materialization, and tech stack detection
   - `/api/local/v1/external/*`: External programmatic integration and per-run SSE streaming
   - `/api/local/v1/butler/*`: Lark bot discovery, manager/managed bot profile, owner-scoped task operations, and worker reports protected by Core-issued thread/run capabilities
4. **Channel Gateway Webhooks**: Inbound poller and webhooks for enterprise messaging channels (Lark, WeChat Work).
5. **ACP Inbound Bridge**: `lac acp serve --workspace <id>` (`apps/daemon/src/cli/acp-cli-handlers.ts`, `apps/daemon/src/acp/server/`). An optional local consumer process spawned by ACP clients (e.g. the Zed editor); speaks the Agent Client Protocol agent-side over stdio and drives workspace agents through the existing AgentDock Daemon HTTP+SSE surface (`/threads`, `/threads/:id/messages`, `/runs/:id/interrupt`, `/events`). ACP sessions map to threads in the bound workspace; the daemon itself gains no new route or trust boundary.
6. **Remote Workspace LAC Control**: Remote Mesh workspace launches include a host-side stdio MCP server and a restricted `lac` Shell compatibility route. Both reuse the AgentDock Daemon CLI handlers through one allowlisted dispatcher with launch workspace/thread context. Ordinary Shell commands continue to use the Mesh node. The MCP exposes read queries; the standalone CLI route supports selected no-file memory/scheduler/monitor/automation operations and scoped Butler task actions, including a worker report bound to its active run.
7. **Optional Private Memory MCP**: An independently launched Python service in `tools/memory-mcp/` uses the existing per-workspace HTTP MCP registry (supported ACP adapters and the explicit Pi Native pilot). Bearer token hashes map to server-assigned workspace identity; CRUD and search verify that identity. Mem0 SDK uses `infer=False`, in-process FastEmbed BGE-small-zh-v1.5 and persistent Qdrant Local; one worker owns storage and bounds waiting. Model assets are prepared once and serving is offline. No cloud LLM, separate vector DB server, automatic capture/recall, or replacement of the Markdown workspace memory. See [installation and boundaries](../tools/memory-mcp/README.md) and [change record](architecture/changes/2027-01-01-private-memory-mcp.md).

---

## 3. Component Responsibilities & Module Boundaries

| Component | Path | Responsibilities | Source Evidence |
|---|---|---|---|
| **Electron Shell** | `apps/desktop/` | Native app lifecycle, window creation, background daemon child process lifecycle management. | `apps/desktop/src/main.ts` |
| **Renderer UI** | `apps/web/` | Single-page application rendering threads, workspaces, automations, and settings using React 19, Zustand stores, and TailwindCSS. | `apps/web/src/pages/`, `apps/web/src/store/`, `apps/web/src/components/` |
| **Daemon Kernel** | `apps/daemon/src/kernel/` | Core lifecycle, error domains, configuration management, SQLite database migrations, and telemetry. | `apps/daemon/src/kernel/` |
| **Workspace Router** | `apps/daemon/src/router/` | Resolves target workspace, model provider, and channel bindings for incoming requests. | `apps/daemon/src/router/workspace-router.ts` |
| **Butler Orchestration** | `apps/daemon/src/butler/`, `apps/daemon/src/acp/store/butler-store.ts` | Manages the Butler Channel identity and configured worker bot bindings. New `core` tasks dispatch directly to the saved workspace runtime through WorkspaceRouter; each authorized worker submission records `bypassPermissions` in its durable submission payload and uses a dedicated ACP session that is closed after the run. This grants arbitrary command execution for that worker run; it is not a read-only command allowlist or OS sandbox. Supported Butler agent commands still require a run-scoped Core capability. Terminal runs expire only their still-pending agent approvals, retain sanitized IDs/command summaries in failure diagnostics, and reject late resolution. The optional delegation `blockedReason` reports only an actionable current approval; one durable reminder is queued after five minutes while the approval remains actionable. Workspace execution uses a bounded concurrency cap; queued work persists priority and queued time, while owner-scoped task reads project the current blocker and position from active submissions. Core also persists goal/delegation/operation state, checkpoints, reports, check schedules and leases, owner principals, and task-scoped notifications; orphan recovery is limited to the matching owner principal. Legacy `channel` tasks retain app-scoped bot-to-bot group delivery and interactive permissions. A definite HTTP 400 on an initial Channel submission is stored as failed; ambiguous failures remain unknown. Before a profile change, recovery closes only persisted HTTP 400 submissions with no run or message reference, using local ledger updates only. | `butler/butler-service.ts`, `butler/butler-dispatcher.ts`, `runtime/channel-service.ts`, `acp/store/butler-store.ts` |
| **ACP and Durable Runtime** | `apps/daemon/src/acp/`, `apps/daemon/src/agents/` | Core admits thread submissions and routes ordinary agents through ACP. The Hermes adapter recognizes only explicit non-retryable provider HTTP 400/402 diagnostics on stderr, bounds each buffered line while preserving its prefix and tail, and suppresses the classified raw diagnostic. A recognized terminal diagnostic closes the child session and rejects the active prompt; the transport ignores later stdout from that closed process, so the next prompt starts on a fresh session. Unmatched stderr and other runtimes retain their existing handling. The opt-in Pi Durable path uses one ESM worker/Harness per Core data directory; Core owns approval-gated workspace text writes and the filesystem side effect. | `acp/local-core-acp-transport.ts`, `acp/local-core-acp-backend.ts`, `agents/hermes/behavior.ts`, `agents/pi-durable/host.ts`, `agents/pi-durable/worker.mts` |
| **ACP Inbound Bridge** | `apps/daemon/src/acp/server/` | Optional stdio consumer that exposes workspace agents to external ACP clients (agent-side protocol), translating ACP sessions/prompts onto existing core routes and `stream.updated` bridge events. | `apps/daemon/src/acp/server/acp-stdio-server.ts`, `apps/daemon/src/cli/acp-cli-handlers.ts` |
| **Remote LAC Control** | `apps/daemon/src/execution/remote-mesh/` | Routes allowlisted standalone `lac` commands and structured read-only MCP queries to host CLI handlers for remote-workspace agents; preserves device execution for ordinary Shell commands. | `lac-control.ts`, `lac-control-mcp-server.ts`, `agentdock-mesh-shell.ts` |
| **Channel Gateways** | `apps/daemon/src/channel/` | Inbound message polling, signature verification, sender normalization, and outbound card/text delivery for Lark and WeChat; Lark routes explicitly mentioned bot-authored group messages and resolves each mention from the sender application's group-bot roster. | `apps/daemon/src/channel/lark/outbound-transport.ts`, `apps/daemon/src/channel/lark/local-core-lark-gateway.ts` |
| **Scheduler** | `apps/daemon/src/scheduler/` | Parses cron expressions and triggers scheduled runs. For channel automations, ACP admission synchronously registers the inner run id as outbox-owned before dispatch; gateways suppress its live final reply and the delivery outbox owns the final send. | `apps/daemon/src/scheduler/`, `apps/daemon/src/acp/local-core-acp-backend.ts`, `apps/daemon/src/automation/automation-action-executor.ts`, `apps/daemon/src/channel/shared/base-channel-gateway.ts` |
| **Sandbox Manager**| `apps/daemon/src/sandbox/` | Spawns and manages Docker or OpenSandbox containers for isolated code execution. | `apps/daemon/src/sandbox/` |
| **Shared Contracts**| `packages/contracts/` | Cross-process type definitions, desktop models, shared enums, and API interfaces (`@agentdock/contracts`). | `packages/contracts/src/` |
| **Plugin SDK** | `packages/plugin-sdk/` | Extension contracts and interfaces for AgentDock Daemon plugins (`@agentdock/plugin-sdk`). | `packages/plugin-sdk/src/` |
| **Knowledge Engine** | `packages/knowledge/` | Knowledge base SQLite store, indexing, and vector search abstractions (`@agentdock/knowledge`). | `packages/knowledge/src/` |
| **Client SDK** | `packages/sdk/` | Client SDK for AgentDock Daemon REST, WebSocket, and SSE APIs (`@agentdock/sdk`). | `packages/sdk/src/` |
| **Standards Layer** | `apps/daemon/src/standards/` | Multi-scope rule packs (builtin/user/workspace), AST security scan gate (T01-T04), Ponytail decision ladder, conditional rule rendering, and non-destructive marker materialization into AGENTS.md/CLAUDE.md. | `apps/daemon/src/standards/` |

---

## 4. Dependency Direction & Protocol Contracts

1. **One-Way Inward Dependency**:
   - `apps/web/` (Renderer) depends on `packages/contracts/` and `packages/sdk/`. It does not import Electron main or Daemon internals.
   - `apps/desktop/` depends on `packages/contracts/`. It launches AgentDock Daemon as an isolated Node child process.
   - `apps/daemon/` depends on `packages/*`. It does not import renderer code or desktop shell code.
   - Shared libraries (`packages/*`) have zero dependencies on application shells (`apps/*`).
2. **Communication Protocols**:
   - UI to AgentDock Daemon: HTTP REST + WebSocket (`ws://127.0.0.1:9831/api/local/v1/events`).
   - AgentDock Daemon to Agents: ACP (Agent Client Protocol) over stdio or HTTP NDJSON bridge. Hermes's explicit non-retryable HTTP 400/402 stderr diagnostic is an adapter-owned error input; it rejects the active prompt, closes that child session, and enters the existing failed run/submission and user-reply path without forwarding the raw diagnostic. The next prompt creates a fresh session, while unmatched stderr and other runtime handling remain unchanged.
   - Remote-workspace LAC access: a dedicated stdio MCP server and the transparent Shell proxy call the host LAC dispatcher; dispatcher requests use the host-configured Local AI Core API URL and launch context. Ordinary remote Shell traffic uses `POST /api/local/v1/mesh/shell/execute` with a signed, expiring node-scoped token.
   - Butler `core` transport: Core dispatches an authorized worker operation to the saved workspace thread through WorkspaceRouter with per-submission `bypassPermissions`; the dedicated ACP session closes at run end. During that exact worker run, commands are noninteractive and may have arbitrary side effects. A report is accepted only with a Core-issued capability whose thread/run match an active Butler operation. Terminal runs expire that run's pending agent approvals; owner diagnostics expose `pending_approval` only for an actionable request and queue one reminder after five minutes. `lac` is a command surface into Core, not a host-shell proxy. Selected standalone Butler commands may pass through the remote Mesh LAC dispatcher; ordinary remote Shell remains node-bound. This does not sandbox arbitrary local Shell or raw localhost API calls.
   - Butler legacy `channel` transport: Lark native group text messages with an explicit `<at user_id="ou_…">` mention. Open IDs are app-scoped: Core resolves the exact group-visible bot name under the sending runtime's app credentials before delivery and resolves the expected sender under the receiving runtime's app credentials before accepting a callback. The bot roster lookup is cached by `(appId, chatId)` for 30 seconds and fails closed on missing or ambiguous names. An HTTP 400 response to an initial submission is a definite rejection; other transport failures keep the delivery unknown and are never automatically retried. Profile-save recovery locally closes only an exact persisted HTTP 400 record without a run or platform message ID; it sends no follow-up or cancellation message.
   - Local AI Core to Pi Durable: a private JSON-lines protocol over worker stdio; the worker exclusively owns the selected Pi storage (default SQLite or explicit PG schema). Correlated write requests return through this protocol to Core's per-write approval and filesystem commit path.
   - External Systems to Local AI Core: HTTP REST + Server-Sent Events (SSE).

---

## 5. Data Ownership & Storage

- **Core PostgreSQL execution pilot (isolated, not production routes)**: `apps/daemon/src/storage/postgres/` implements an asynchronous PG-only thread/submission/run/message/task authority, atomic admission/final, FIFO and lease fencing, partial cleanup and terminal-only snapshot import for seven relations. `PgPiExecutionPilot` uses the separate Pi Durable PG schema; explicit expired recovery requires reacquiring the original Harness owner and matching launch fingerprint. No dual writes or production API activation. The separate bearer-authenticated loopback PG HTTP pilot (`runtime/pg-core-http-pilot.ts`) shares the existing thread list/create/get/message handlers and runtime snapshot/SSE contract, commits admission before inference, and polls durable pending work after restart; unknown predecessors quarantine that thread. The normal daemon stays on SQLite. Core PG schema v2 adds immutable destination, delivery intent/attempt/audit and claim-bound approval/audit tables under the same migration transaction. Final and supplied outbox intent can commit atomically, receipt attempts use DB-clock leases and explicit audited reconciliation, and approvals expire with their run/claim. PG HTTP runtime snapshots expose these read-only facts (approvals non-actionable); actual permissions, external channel dispatch, production scheduler and cost domains are not loaded in the standalone pilot. Core PG v3 adds immutable timed definitions and persisted evaluation/owner slots with distinct IDs; explicit loopback pilot flag enables due polling using database clock, row locking, latest missed slot coalescing, skip-if-running/unknown and cooldown. Slot/cursor, Core admission and destination commit atomically; the native completion derives the bound local outbox in its transaction. Owner execution and delivery status are projections, not duplicate mutable state. The pilot supports once/interval/cron, always, same-thread, local-only delivery and read-only automation REST; default off, no real channel or provider-event/script execution.
- **Core SQLite (`runtime/local-core.db`)**: Owns workspaces, thread histories, transactional submissions, permission lifecycle, run results, runtime snapshot revisions/partials, delivery outbox attempts, scheduler/channel state, and Butler task, delegation, operation, worker checkpoint/report, due-check lease, callback-deduplication and acceptance records.
- **Pi Durable store**: Separate from business Core SQLite; defaults to `runtime/pi-durable.sqlite`, one per Core user-data directory. A new isolated Core data directory can explicitly select local PostgreSQL (dedicated schema, private config file); PostgreSQL session advisory lock enforces one Harness owner per schema, and a non-secret local identity marker rejects accidental backend fallback or retargeting. Existing SQLite state blocks PG activation until explicit migration. No Core business data migration. One ESM worker owns one Harness and multiplexes independent thread Conversations. Core submissions remain the business identity and stable upstream request keys reconcile both stores. A kernel-held local socket lock rejects a second owner for the local Core directory. Node executor capability (upstream engine requirement plus `node:sqlite`) is checked before worker startup. The worker requests each workspace text write through a private correlated approval protocol; Core persists/audits the approval, verifies path and file baseline, and performs the atomic filesystem update. Pending write approvals expire on restart and tool side effects are never replayed automatically. Filesystem delete, shell, arbitrary MCP and sandbox remain unavailable. Explicit selected HTTP memory MCP may offer search/list/get/add; bound scoped token, fixed tools, no raw credential output, no automatic write replay, and a durable binding guard before installation. Changing provider identity requires a new thread, not retargeting active work.
- **Runtime snapshots and chat history**: Core exposes an atomic REST baseline and versioned SSE watch. Chat requests a 50-message watch window while older clients keep the full-snapshot default; `GET /threads/:id` supports `limit` / `before_seq` history pages. The renderer rejects stale thread responses, merges snapshots by message sequence, keeps already loaded pages, and fetches across a missing window after reconnect. SSE waits for `drain` when the HTTP response is backpressured and coalesces revisions until writable. Reconnect subscribes before reading the baseline, partial assistant text is coalesced, and stale ACP approvals expire on process recovery.
- **Scheduled final delivery**: On ACP run admission, the automation executor synchronously marks the inner ACP run id as outbox-owned before the thread dispatcher can start execution. Channel gateways suppress that run's live final-reply bridge event, leaving the persisted delivery outbox as the single final-message path; progress events remain bridged. Outbox delivery still requires a confirmed platform acknowledgement, while ambiguous results remain unknown until an audited operator decision. Evidence: `apps/daemon/src/automation/automation-action-executor.ts`, `apps/daemon/src/acp/local-core-acp-backend.ts`, and `apps/daemon/src/channel/shared/base-channel-gateway.ts`.
- **Delivery outbox**: Core stores final report content and immutable destinations separately from Agent execution. A channel send is delivered only after a confirmed platform acknowledgement; ambiguous results remain unknown until an audited operator decision.
- **Renderer Zustand Stores**: Ephemeral presentation and session state (active workspace, current thread, UI theme, connection status).
- **Workspace Repositories**: Source code and local configuration files owned by the user in the host filesystem or mounted inside sandboxes.

---

## 6. Architecture Matrix & Specifications

The L1-L3 Architecture Matrix is defined in typed JSON specifications validated via `pnpm lint:arch` with Archify:

- **L1 System Architecture**: [system architecture spec](architecture/system-architecture.json)
- **L2 ACP Session Flow (Sequence)**: [ACP session flow](architecture/acp-session-flow.sequence.json)
- **L2 Scheduled Delivery (Workflow)**: [scheduled delivery workflow](architecture/scheduled-delivery-workflow.json)
- **L2 Skill Router (Workflow)**: [skill router workflow](architecture/skill-router.workflow.json)
- **L2 Butler Orchestration (Workflow)**: [Butler orchestration workflow](architecture/butler-orchestration.workflow.json)
- **L2 Remote Workspace LAC Control (Workflow)**: [remote LAC control workflow](architecture/remote-lac-control.workflow.json)
- **L3 Agent Run Lifecycle (State Machine)**: [agent run lifecycle](architecture/agent-run.lifecycle.json)

For navigation across specs, dual-theme images, and interactive HTML canvases, visit [architecture overview](architecture/overview.md).

## AgentDock Mesh Device Plane

Local AI Core owns the Mesh device registry and remote operation lifecycle in its existing SQLite database (`mesh_nodes`, `mesh_executions`, the additive `mesh_operations` identity index, and per-node `mesh_recovery_cursors`). `MeshGateway` attaches administrator-authenticated management routes and device-authenticated outbound WebSocket sessions to the Core HTTP server. When Mesh is enabled, `GET /mesh/nodes` is readable without a Mesh admin token; it exposes node IDs, labels, platform, capabilities and presence to callers that can reach the route. `POST /mesh/shell/execute` instead requires a Core-signed, expiring node-scoped token; other management operations remain administrator-authenticated. `agentdock-node` executes bounded file capabilities and optional commands under local policy; receipt-capable nodes also keep a private, bounded SQLite journal of operation intents and terminal observations. React and Core SDK provide the read-only node overview. The bundled web server forwards the Mesh WebSocket upgrade.

Mesh requests have their own identities and terminal history. A caller-supplied `operationId` deduplicates one logical action while `mesh-request:<uuid>` remains the identity of its Mesh history row. Core binds an operation ID to one node and canonical request digest. Receipt-capable nodes persist an intent before invoking a capability and save a bounded terminal receipt before acknowledging it; on reconnect, Core queries the same authenticated node and stores the observation separately from the original `interrupted`, `timed_out`, or `cancelled` status. This recovers saved results after a lost acknowledgement without replaying work. A crash between an external effect and its terminal receipt remains `unknown`. Core prunes resolved execution history and its operation index after seven days, preserving running and still-recoverable requests. Existing protocol-v1 nodes without receipt negotiation retain the existing behavior.

Tailscale identities use the stable peer ID and map to a canonical `node:<uuid>` only after one-time Mesh enrollment and authenticated WebSocket connection; the retired inventory-only `/mesh/tailscale/bind` route returns `410`. Managed onboarding is implemented by `TailscaleOnboardingManager`, `TailscaleOnboardingStore` and the supervised SSH transport. The controller must already trust the remote SSH host key; SSH is constrained to the discovered Tailscale address, and bootstrap uses a verified Node 22 bundle over a loopback-only enrollment bridge. The one-time pairing credential is sent over SSH stdin and is not persisted. The UI only saves a new workspace execution target after file access, and when explicitly allowed, command execution have both been verified. `allowShell` defaults to false; when enabled, commands run with the remote account's OS permissions, so the approved directory is not a command sandbox. The bundled web server forwards the Mesh WebSocket upgrade. Pairing is single-use and expiring, device credentials are retained only as hashes by Core, revocation invalidates active connections, and shell requires server and node opt-in. Remote-workspace shell calls use a Core-signed expiring bearer limited by the gateway to the launch node and `shell.exec`; the global Mesh administrator token is removed from the agent environment. The LAC dispatcher allows only listed no-file CLI operations and never evaluates a raw Shell string on the host. See [Mesh boundaries and usage](architecture/mesh.md), [the original Mesh change record](architecture/changes/2026-10-03-agentdock-mesh.md), [Mesh operation recovery](architecture/changes/2026-10-25-mesh-operation-recovery.md), [the Tailscale onboarding change record](architecture/changes/2026-10-25-tailscale-one-click-onboarding.md), and [the remote LAC change record](architecture/changes/2026-10-12-remote-lac-routing.md).

The README and overview use the configured inline Mermaid mode. Archify L1 validation and interactive/static export replacement were rerun during the Android screen-lease change; the current diagram includes the Device Plane. Detailed screen behavior is captured in the L2 mobile-screen workflow.

Pi Durable defaults to a separate global SQLite per Core directory; new isolated Core directories may opt into local PostgreSQL. See [durable execution](architecture/changes/2026-10-03-durable-execution.md) and [PG pilot](architecture/changes/2027-01-02-pi-durable-postgres.md).

## Android Screen Lease

The Android node operates as an All-in-One native APK (`agentdock-a11y`) embedding a direct outbound WebSocket Mesh client (eliminating device-loopback HTTP and listening ports on 127.0.0.1:19832). Commands (`mobile-ui`, `mobile-apps`, `termux-*`) and screen leases are dispatched in-process. `mobile-ui screen` (or screen API) reports screen/keyguard/owner state and manages acquire/renew/release with an owner. Actual ACP runId owns the lease: Core invokes existing executeMesh before prompt, renews every 30 seconds with a 120-second monotonic device expiry, and stops/releases on finalization, cancellation, transport close and shutdown. Ordinary UI calls validate unlocked state without creating manual holds. Manual CLI commands use a separate default owner. Missing legacy endpoints cannot provide managed keep-awake; other failures stop the managed run. Renewal cannot recreate an expired or cleared owner. Network loss may prevent release delivery; local expiry bounds recovery. Multiple owners prevent cross-run release, not simultaneous UI isolation.

ScreenController owns one non-focusable, non-touchable TYPE_ACCESSIBILITY_OVERLAY with FLAG_KEEP_SCREEN_ON. Canvas status/edge feedback and short target ripples do not generate input or renew leases. Accessibility descendants are excluded; OS screenshots may include the layer. Main-thread dispatch serializes UI effects and ScreenLease owner deadlines. Owner release/expiry preserves remaining owners; screen-off/local user stop/service teardown clear all. Process death removes OS-owned windows. Secure unlock stays user-owned; no global timeout settings, ADB dependency or durable screen state are added. HyperOS touch/focus and display behavior require separate physical-device verification. NodeCatalog indices remain aligned across dump/click/input.

Evidence: `tools/agentdock-a11y/src/main/java/com/agentdock/a11y/`, `apps/daemon/src/mesh/mobile-ui/`, ACP backend lifecycle hooks and remote device instructions. See [screen flow](architecture/mobile-screen.workflow.html) and [session change record](architecture/changes/2026-10-04-android-a11y-mesh-client.md).

## Core PG identity pilot
V4 additive identity tables use owner-only key file with authenticated AES-GCM provider credentials, immutable provider revisions, fixed workspace route and read-only/deny policy. Managed HTTP startup resolves PG identity only; boundary hash and policy gate every native execution. Scoped read-only workspace/provider/security/runtime config projections never contain token or encrypted envelope. Legacy isolated inline config remains available only for unregistered workspaces; existing workspaces with history require explicit migration. No production route, real permission or channel activation.

## Core PG channel pilot
V5 trusted in-process Lark text admission requires explicit scoped pairing and immutable dedicated native thread. Atomic channel receipt and Core admission, stable message ID replay, blocked slash-command receipt, opt-in queue dispatch. No public webhook or live reply. See [workflow](architecture/core-pg-channel-pilot.html) and [operations](operations/core-pg-channel-pilot.md).

## Core PG channel delivery pilot
V6 new channel admission saves fixed destination, final/outbox commits together, scoped trusted injected transport claims and records platform ACK. Historical v5 receipts never auto-send; expired or ambiguous delivery is unknown, explicit audited reconciliation only. See [workflow](architecture/core-pg-channel-delivery-pilot.html) and [operations](operations/core-pg-channel-delivery-pilot.md).

## Core PG observability pilot
V7 native metering scans stable Durable submission entry bounds, pins explicit tariff at claim, atomically commits final/trace/one cost event. Scoped projections expose unknown coverage and configured estimate, not provider bill. Workspace UTC budgets are monitor-only. See [workflow](architecture/core-pg-observability-pilot.html) and [operations](operations/core-pg-observability-pilot.md).

## Core PG event monitor pilot
V8 durable trusted event receipt, exact kind and bounded expiry, FIFO deferral on busy/cooldown; atomic native admission and owner/local destination. Explicit managed pilot flag, no public ingress or external effect; replays do not repeat execution. See [workflow](architecture/core-pg-event-monitor-pilot.html) and [operations](operations/core-pg-event-monitor-pilot.md).

## Core PG migration acceptance evidence
The current isolated PG v8 contracts do not constitute production-data migration. See [60-table schema map](migration/core-pg-table-map.md) and [joint recovery and cutover gates](operations/core-pg-migration-readiness.md).
