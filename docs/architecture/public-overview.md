# AgentDock public architecture

An English-language entry point for the architecture implemented in this repository. The canonical architecture facts remain [docs/architecture.md](../architecture.md) and the [L1–L3 matrix](overview.md). This page introduces no new services, protocols or design commitments.

## Three boundaries

```mermaid
flowchart TB
  UI["Electron / React Web / Channel / API caller"] --> Core
  subgraph Control["Control plane"]
    Core["AgentDock Daemon HTTP + SSE"]
    DB[("Core SQLite")]
    Router["Workspace / thread router"]
    ACP["ACP session coordinator"]
    Jobs["Scheduler / Automation / Butler"]
    Mesh["Mesh gateway"]
    Core --> Router
    Router --> DB
    Router --> ACP
    Jobs --> ACP
    Jobs --> DB
    Core --> Mesh
  end
  subgraph Execution["Execution plane"]
    Agent["Local ACP runtime"]
    Proxy["HTTP-NDJSON sandbox proxy"]
    Sandbox["OpenSandbox container + ACP agent"]
    Durable["Optional Pi Durable worker + own SQLite"]
    ACP --> Agent
    ACP --> Proxy
    Proxy --> Sandbox
    Router -. "opt-in" .-> Durable
  end
  subgraph Device["Device plane"]
    Node["agentdock-node / Android A11y"]
    Receipts[("Device receipt journal")]
    Node --> Receipts
  end
  Node -->|"Outbound authenticated WebSocket"| Mesh
```

**Daemon:** `apps/daemon/` owns workspace configuration, threads, messages, run and submission state, approval state, API streams, external identities, scheduling, delivery and Mesh management. Requests are authenticated by default: control/external/external-API callers use bearer tokens, external/OpenAI callers bind to an authenticated principal, browsers use an HttpOnly cookie session plus CSRF, and CORS allows exact configured origins. Desktop main pre-creates/loads owner-only `<userData>/runtime/secrets.key` (`0600` on POSIX) and `api-token` before daemon spawn, passes both `AGENTDOCK_API_TOKEN_FILE` and `AGENTDOCK_SECRETS_KEY_FILE`, reuses them on restart, rejects loose permissions or symlinks, and injects `Authorization` only for the exact Core origin; Electron still only starts/manages the desktop shell and the renderer/preload receive no credential. `apps/web/` uses the Daemon API through `@agentdock/sdk`. Long-lived provider/channel/runtime credentials are encrypted behind SecretStore references; public API reads return masked descriptors.

**Agent execution:** the daemon's ACP coordinator chooses an existing compatible session or starts a new runtime. Local ACP processes and OpenSandbox containers are execution boundaries, not independent Core instances. Sandbox transport is HTTP-NDJSON. Workspace/state host mounts can survive container replacement if correctly configured; that does not imply an in-progress tool can be resumed.

**Devices:** Mesh nodes initiate outbound connections. Core maintains identity/history and dispatches scoped operations. Nodes enforce local permissions and can keep bounded operation receipts. A Mesh operation ID is **not** an ACP run ID.

## External cloud execution, end to end

```mermaid
sequenceDiagram
  participant App as External app
  participant Core as AgentDock Daemon
  participant DB as Core SQLite
  participant OS as OpenSandbox
  participant ACP as Sandboxed agent
  App->>Core: POST /external/runs (Bearer principal, request_id, prompt)
  Core->>DB: Verify principal; idempotent admission; map external IDs
  Core->>OS: Launch sandbox with workspace/state volumes
  OS->>ACP: Start agent + HTTP-NDJSON bridge
  Core->>ACP: ACP session and prompt via proxy
  ACP-->>Core: Updates, final reply
  Core->>DB: Persist output; managed mode appends run_events + Attempt fence + terminal usage settlement
  Core->>DB: Managed explicit permissions: coalesced fenced Operation batch + approval intents before cards; auto-approved calls observed
  Core->>DB: Fenced context checkpoint; child settlement wakes parent / startup reconciliation
  Core-->>App: Snapshot URL + per-run SSE (seq cursor in managed mode)
  App->>Core: GET operations / reconciliation-cases · resolve approvals
```

The actual API endpoints are under `/api/local/v1`. `POST /external/runs` returns workspace/thread/run IDs, `events_url`, `snapshot_url`, `last_event_seq`, and optional attempt/recovery data; it rejects caller-supplied `runtime_env` so untrusted callers cannot inject process environment. Managed requests may declare `acceptance.required_verifications`; the normalized declaration is part of idempotent admission identity, and successful completion requires each required kind's latest verification to pass with an aligned Workspace manifest/digest and bound artifacts, otherwise the completion transaction rolls back with `RUN_ACCEPTANCE_NOT_SATISFIED`. `GET /external/runs/:runId/events` has explicit cursor semantics: a fresh managed connection without `Last-Event-ID` emits `external.run.snapshot` with SSE `id=lastEventSeq`; a valid cursor skips the snapshot and directly replays `external.run.event` entries after the cursor; out-of-retention/non-contiguous history or slow-client buffer overflow emits `external.run.resync_required` with a fresh snapshot whose event `id`, `afterSeq`, `lastEventSeq` and embedded snapshot watermark are aligned to the new watermark (`afterSeq` is that new watermark), while permanently stalled clients are disconnected after a bounded window. Malformed or negative cursors return HTTP 400. Compatibility mode stays the default legacy projection path and reports `compatibility_run_has_no_event_ledger` for cursor requests. Managed route ownership is gated per route/runtime and serialized per thread by `RouteOwnershipGuard`; each route maps its outer identity to the canonical Run/Operation through an explicit mapper. `GET /external/runs/:runId/operations`, `GET /external/runs/:runId/reconciliation-cases`, and the audited resolve routes expose operation/reconciliation state.

Concurrent explicit `session/request_permission` requests on managed ACP coalesce within a short window into one fenced Operation batch with an approval intent per member before cards are emitted; cards are presented sequentially, approval presentation and resolution writes require an authoritative Run/Attempt/epoch/owner/boot/lease fence, resolution revalidates fence/session/binding, and approval releases transport only inside `dispatchBatch` after every batch member has a decision and batch validation passes. `tool_operations.sandbox_resource_id` (migration `010`) binds managed and observed Operations to an explicit resource or the Run's active resource or matching per-thread/workspace/principal binding; observed bindings are immutable, explicit bindings are validated on replay, `operation.intent`/`operation.state_changed` events persist the binding, and destroy/cancellation blockers match the column directly or matching Runs. Auto-approved paths (`bypassPermissions`, remembered allow-all, other non-explicit calls) and Mesh lookup stay observed-only (`toolReplaySafe=false`). `completed`/`failed`/`canceled` barriers reject any non-terminal `tool_operations` (including observed), active/blocked batches and open/in-progress reconciliation cases; `canceled` first closes active observed projections in the same transaction while `unknown`/`needs_reconciliation` and managed Operations remain blockers. Provider completion with a failed local commit stays `dispatching` and restarts into `needs_reconciliation` without a second dispatch; scoped idempotent retries reuse `operationId`/`idempotencyScope`/`inputDigest` with a fresh `executionId`, while provider honoring of that stable effect identity remains a boundary. Restart cancels undispatched managed `waiting_approval`/`accepted` Operations with `process_restart_before_dispatch` and pending approvals while `dispatching`/`running` and graceful-shutdown active Runs park in `needs_reconciliation`; startup runs `recoverAfterRestart`, `reconcileInterruptedRuns` and `reconcileTerminalChildren()` before resume so terminal children wake waiting parents. Managed dispatch persists a fenced context projection; live ACP prompts prepend a bounded `NON-AUTHORITATIVE` checkpoint only when projection run/attempt matches the active Attempt, preserve original content parts, and fall back to the raw prompt on stale/missing/error paths; raw committed history and explicit approvals remain authoritative. Write children require `mergePolicy=validated_merge`, `serialization=serial` and a configured merge validator, otherwise creation fails closed. Workspace evidence permits current-version delivery or stale delivery only with an explicitly supplied non-empty pinned `artifact_ids` subset; omitted, unpinned or cross-version bindings fail closed. Managed dispatch creates a request-keyed prompt reservation and the orchestrator creates/settles child-budget reservations from `cost_events` (unknown usage stays unknown; no generic public reservation-creation route). Terminal Run transitions and reconciliation abandonment settle `usage_reservations` in the same transaction; `GET /diagnostics/metrics` returns aggregate metrics/SLOs with no Run or principal labels. Migrations 1–10 run in one immediate SQLite transaction; real two-connection lock contention waits within `busy_timeout` or fails closed with no migration ledger, DDL or `user_version` residue. No autonomous approval, multi-tool batch dispatcher/replay or production autonomous child-spawn caller exists; limits are sequential explicit approval decisions, no proactive approval-expiry sweeper, in-memory ACP approval bindings, and external non-local approval resolution cannot release a live ACP transport. See the [API and sandbox details](cloud-sandbox-and-external-api.md), [managed external execution workflow](managed-external-execution.html), and [working demo](../demos/cloud-sandbox.md).

## Durable state vs replay safety

| State | Owner | What survives |
| --- | --- | --- |
| Workspace/thread/run, submissions, messages | Core SQLite | Product history and state |
| Canonical managed Run lifecycle, Attempts/leases/epochs, append-only events | Core SQLite (`runs`, `run_attempts`, `run_events`) | Fenced ownership and ordered semantic history; legacy status fields are projections |
| SQLite schema migrations | Core SQLite (`schema_migrations`, ordered migrations `001`–`010`) | One immediate SQLite transaction with checksum/`user_version` validation; real two-connection lock contention waits within `busy_timeout` or fails closed with no migration ledger, DDL or `user_version` residue; additive upgrades never invent historical Attempts/Operations/evidence. Migration `010` adds `tool_operations.sandbox_resource_id` with partial index `idx_tool_operations_sandbox_resource`; migration `002` backfills legacy Run fields only on first application |
| Long-lived model/channel/runtime credentials | SecretStore (AES-256-GCM ciphertext in SQLite; master key outside SQLite) | Encrypted references + metadata; plaintext is resolved only in the daemon. Desktop pre-creates/loads owner-only `<userData>/runtime/secrets.key` (`0600` on POSIX) and `api-token` before daemon spawn, passes both credential paths, reuses them, and rejects loose permissions or symlinks |
| Sandbox resources | Core SQLite (`sandbox_resources`) through `SandboxResourceController` used by `SandboxManager` when `AGENTDOCK_SANDBOX_DB_PATH` is configured, plus audited operator HTTP (list/get/reconcile/GC) | `per_thread` reuse (when `lifecycle === 'per_thread'` and `stateScope !== 'run'`) uses one stable thread-scoped resource with `runId` excluded from the resource ID/binding, create env and metadata; exclusive thread binding rejects cross-workspace/cross-principal reuse, concurrent Runs serialize on the durable claim lease and wait or fail closed on timeout, and cleanup reconciles and releases the lease instead of destroying; `per_run` remains isolated and tombstoned after confirmed destroy. OpenSandbox create stamps `agentdockProviderInstance`; markerless create/lookup/observe/preflight-destroy responses and marked foreign instances fail closed, parking as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` (foreign provider ID parks `SANDBOX_PROVIDER_ID_MISMATCH`) without deletion or capacity release. `lookupByResourceId=true`, `strongLookupConsistency=false`, `confirmedDestroy=true` and `detectsProviderReplacement=false` remain because there is no server-side replacement proof; unconfirmed deletes fail closed; GC skips unknown/unresolved/active/unconfirmed resources. Destroy/cancellation blockers match `tool_operations.sandbox_resource_id` directly or Runs matching the resource's run/thread/workspace/principal binding |
| Workspace versions, artifacts and verification evidence | Core SQLite (`workspace_versions`, `artifacts`, `workspace_verifications`) plus `<userData>/artifacts/sha256`; authenticated evidence HTTP | Immutable manifests, bounded artifact bytes, explicit verification and delivery evidence gate. Current evidence may deliver; stale evidence allows only an explicitly supplied non-empty subset of artifacts pinned to the cited Workspace version (`artifact_ids` / `DeliveryIntent.evidence.artifactIds`), while omitted/empty, unpinned or cross-version bindings fail closed; automatic verification binding producer is not yet wired |
| Operations, managed/observed projections and reconciliation | Core tables (`tool_operations`, `operation_*`, `reconciliation_cases`); concurrent explicit managed ACP permissions coalesce within a short window into one fenced Operation batch with an approval intent per member before cards, cards are presented sequentially, presentation/resolution writes require authoritative Run/Attempt/epoch/owner/boot/lease fencing, and transport is released only through `dispatchBatch` after every member has a decision and batch validation passes; auto-approved/allow-all/bypass ACP Operations (`observationMode=observed`, `toolReplaySafe=false`) and Mesh `observedOperation` projection; authenticated list/resolve HTTP | `completed`/`failed`/`canceled` barriers reject any non-terminal `tool_operations` (including observed), active/blocked batches and open/in-progress cases; `canceled` first closes active observed projections (`waiting_approval`/`accepted`/`dispatching`/`running`) while `unknown`/`needs_reconciliation` and managed Operations remain blockers. Provider completion with failed local commit parks on restart without a second dispatch; scoped idempotent retry preserves effect identity with a fresh execution ID. Restart cancels undispatched `waiting_approval`/`accepted` Operations with `process_restart_before_dispatch` while `dispatching`/`running` park as unknown; limits are sequential explicit approval decisions, no autonomous approval or multi-tool dispatcher/replay, no proactive approval-expiry sweeper, in-memory ACP bindings, no external non-local live transport release, and provider-dependent stable-effect honoring |
| Usage reservations and settlement | Core SQLite (`usage_reservations`) | Terminal Run completion and reconciliation abandonment settle transactionally (`known→applied`; pending→`unknown` with `run_terminal_without_usage_settlement`); managed dispatch creates a request-keyed prompt reservation; orchestrator transactionally creates/settles child-budget reservations from `cost_events`; no generic public reservation-creation route |
| Runtime metrics and SLOs | Derived read-only from authoritative Run events, Operations, sandbox resources and reservations (`GET /diagnostics/metrics`) | Queue duration, active/expired leases, lease loss, unknown Operations, oldest parked Run, sandbox ready/reclaim/orphan, accepted-task success and cost per successful task; no Run/principal labels |
| Context projections and parent/child Runs | Core SQLite (`context_projections`, `run_relationships`, migration `009`); fenced per-dispatch projection and live ACP `NON-AUTHORITATIVE` checkpoint injected only for the active Attempt (raw history/approvals authoritative); orchestrator live for child settlement, parent wake (`waiting_dependency → queued`), startup `reconcileTerminalChildren()`, cancellation/descendant interruption and transactional child budget settlement from `cost_events` | Write children require `validated_merge`, `serial` and a configured merge validator (otherwise fail closed); no autonomous production child-spawn caller; deterministic evaluation harness remains standalone |
| Traditional ACP session | Thread stores session ID; runtime owns private context | Conditional `session/load` if capability/provider/state match |
| Pi Durable checkpoints | Opt-in singleton worker with separate `pi-durable.sqlite` | Supported reconciliation keyed by stable submission IDs, not a cross-DB transaction |
| Sandbox files/state | Configured host mounts | Files subject to mount scope and host persistence |
| Mesh receipt | Device's bounded local journal | Saved result lookup; not guaranteed receipt of an effect during every crash window |

Read [Agent Session recovery](../guides/agent-session-recovery.md). Recovering messages does not mean restoring an in-flight process. Duplicate external effects must not be silently replayed. Managed restart cancels undispatched `waiting_approval`/`accepted` Operations and pending approvals with `process_restart_before_dispatch`, parks delivered/running ambiguity in `needs_reconciliation`, and reconciles terminal children before resuming submissions so waiting parents can wake.

## Trust and deployment

The Compose development example publishes ports on `127.0.0.1` and mounts the host Docker socket. That socket is a privileged capability; this configuration is **not** a hardened multi-tenant cloud service. Control-plane authentication is required by default (non-loopback binds require `AGENTDOCK_API_AUTH_MODE=required` plus a token); external/OpenAI permission requests may only narrow the server policy. Desktop pre-creates/loads its owner-only `runtime/secrets.key` and token before daemon spawn, reuses them, and rejects loose permissions or symlinks; migration execution uses one immediate SQLite transaction whose lock contention waits within `busy_timeout` or fails closed without residue. Keep API/control endpoints private, protect model credentials and configure approvals/permission modes and Mesh capabilities explicitly. Managed/durable boundaries strip model-provider and configured control-plane credentials from launch/create env and reject literal credential args; legacy non-durable OpenSandbox may still materialize provider keys, and `credentialIsolation=false` remains because no run-scoped model proxy exists (managed sandbox model calls fail closed). `warm_pool_size` remains reserved with effective capacity 0. There is no PostgreSQL adapter (`[N/A]`).

## Code and evidence map

- ACP session state and `session/load`: `apps/daemon/src/acp/local-core-acp-session-coordinator.ts`
- Snapshot capability flags: `apps/daemon/src/acp/store/thread-execution-snapshot.ts`
- OpenSandbox and managed credential boundary: `apps/daemon/src/sandbox/`
- Workspace evidence and delivery gate: `apps/daemon/src/evidence/`
- Managed/observed Operations, managed permission approval flow and reconciliation HTTP: `apps/daemon/src/acp/local-core-acp-managed-operations.ts`, `apps/daemon/src/acp/local-core-acp-observed-operations.ts`, `apps/daemon/src/execution/operation-*.ts`, `apps/daemon/src/runtime/external-operation-ledger.ts`
- Route ownership and identity mapping: `apps/daemon/src/execution/route-execution.ts`
- Sandbox controller and operator GC: `apps/daemon/src/sandbox/sandbox-resource-controller.ts`, `sandbox-resource-operator.ts`
- Metrics and terminal usage settlement: `apps/daemon/src/observability/runtime-metrics.ts`, `apps/daemon/src/execution/run-usage-settlement.ts`
- Context projection, orchestration, cancellation and shutdown: `apps/daemon/src/context/`, `apps/daemon/src/acp/managed-context-prompt.ts`, `apps/daemon/src/orchestration/`, `apps/daemon/src/acp/local-core-acp-cancellation.ts`, `apps/daemon/src/acp/local-core-acp-shutdown.ts`; deterministic evaluation harness only: `tests/agent-evals/`
- Mesh gateway and receipts: `apps/daemon/src/mesh/`
- External API and SSE: `apps/daemon/src/runtime/`
- Compose end-to-end integration: `scripts/e2e-compose.mjs`
- Rendered [system architecture](system-architecture.html), [ACP sequence](acp-session-flow.html), [run lifecycle](agent-run-lifecycle.html)
- Rendered [managed external execution](managed-external-execution.html) · [consolidated 2026-12-20 durable runtime change record](changes/2026-12-20-durable-agent-runtime-upgrade.md) · [Archify compare receipt](changes/2026-12-20-durable-agent-runtime-upgrade.archify-compare.json)

**Architecture Impact: None** — this is a documentation-only view of existing boundaries.
