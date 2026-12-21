# Durable agent runtime upgrade — Plan

- Date: 2026-12-20 (Asia/Shanghai)
- Status: Implemented and as-built for the control plane, ordered migrations `001`–`010`, managed external/route rollout, parallel explicit-permission managed ACP Operation batching plus observed auto-approved projections, durable per-thread Sandbox reuse and Operation→Sandbox binding/GC protection, sandbox operator/GC and managed/durable credential stripping, workspace evidence, metrics, managed prompt reservation creation and terminal usage settlement. ContextProjection and RunOrchestrator are production-wired for active-Attempt checkpoint injection, child settlement/parent wake, startup reconciliation, cancellation and transactional budget settlement (no autonomous production child-spawn caller yet); deterministic evaluation remains standalone, and there is no generic public reservation-creation route. `credentialIsolation=false` remains because no run-scoped model proxy exists and managed sandbox model calls fail closed; legacy non-durable OpenSandbox may still materialize provider keys. There is no PostgreSQL adapter. See [the consolidated 2026-12-20 change record](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.md).
- Base: `cc6ef5e`
- Authoritative behavior and acceptance criteria: [Spec](../specs/2026-12-20-durable-agent-runtime-upgrade.md).
- Architecture Impact: **Required** — authentication, persistence ownership, Run/Operation contracts, Sandbox lifecycle and external API behavior change.

## Delivery principle

Implement one vertical slice under controlled fault injection before generalizing to every runtime:

`authenticated external admission → canonical Run + Attempt → managed tool Operation → persistent OpenSandbox binding → verified artifact/result → cursor-safe SSE → reconciliation`.

Each work package follows RED → GREEN → REFACTOR. A route has exactly one writer. Compatibility mode continues using the old path; managed mode uses the new path; both are never authoritative at once.

## Work package 0 — migration foundation and security stopgap

### 0.1 Ordered migration framework

1. Add RED tests for fresh install, upgrade from the current SQLite shape, duplicate startup, interrupted migration/backfill, checksum mismatch and newer-database refusal.
2. Introduce `schema_migrations` (`version`, `name`, `checksum`, `applied_at`, `duration_ms`) and a startup write lock. Apply each migration in a transaction and refuse a modified historical checksum. **As-built SQLite locking:** one `BEGIN IMMEDIATE` transaction governed by the connection's `busy_timeout` (not a separate file lock); real two-connection contention either waits and applies once or times out with no `schema_migrations`, migrated table, or `user_version` residue.
3. Move only new schema work into ordered migrations; do not rewrite existing tables in one pass. Keep legacy `ensureColumn` behavior compatible until its owning tables migrate.
4. Verify backups/exports are not required for additive-only steps and document the required backup before any future destructive contract migration.

Primary modules: `apps/daemon/src/acp/store/`, a new kernel migration runner, store initialization, tests in `tests/electron/` and `tests/integration/`.

### 0.2 Control-plane authentication

1. Add a route-name policy layer invoked after `parseLocalAiCoreRoute()` and before handlers; default deny all routes except health/auth session. Cover unprefixed aliases, REST, stream/watch, external/OpenAI, hooks, Butler capabilities and Mesh exemptions.
2. Support `Authorization: Bearer`, `AGENTDOCK_API_TOKEN_FILE` over `_TOKEN`, separate external token, constant-time comparison and bounded login attempts.
3. Add `POST/GET/DELETE /auth/session` with HttpOnly SameSite=Strict cookie and CSRF for cookie mutations. Do not accept tokens in URLs.
4. Add SDK token provider and fetch-based authenticated SSE. Keep browser same-origin EventSource through the session cookie.
5. Desktop main reads/generates `<userData>/runtime/api-token` atomically with 0600 permissions and, before spawning the daemon, pre-creates/loads the owner-only `<userData>/runtime/secrets.key` (`0600` on POSIX, rejecting loose permissions or symlinks; reused across restarts); it starts the daemon with `AGENTDOCK_API_TOKEN_FILE` and `AGENTDOCK_SECRETS_KEY_FILE` and injects Authorization only for the exact Core origin. Verify an attaching daemon before trusting it. Renderer/preload changes remain empty.
6. Tighten CORS: exact configured origins and same-origin Web; reject wildcard localhost reflection. Restrict `Origin: null` to the explicit desktop transport.
7. Remove the OpenAI-compatible implicit `bypassPermissions`; managed external requests use server policy and may only narrow it. Provide a clear failure instead of silently downgrading.

Primary modules: `apps/daemon/src/runtime/server.ts`, `server-routes.ts`, `server-helpers.ts`, new auth modules/handlers, `apps/daemon/src/runtime/standalone.ts`, Desktop main/session setup, `packages/sdk/`, Web session/auth plumbing (no login UI redesign) and tests.

### 0.3 SecretStore and redaction

1. Add `SecretStore` with AES-256-GCM, purpose/key-version AAD, random nonces, owner-only key loading/generation and rotation state. Store only refs/ciphertext/metadata; responses include `hasSecret`, ref and redacted status.
2. Migrate Provider `api_key`/`env`, channel tokens/secrets and runtime-config credentials through an idempotent, progress-tracked import. Remove plaintext only after a verified read-back and preserve old-client masked write behavior.
3. Stop returning Lark `appSecret` through QR confirmation; daemon writes it directly. Import and securely remove legacy Weixin credential files.
4. Treat inbound-only webhook tokens as one-way verifiable secrets where practical; keep existing hook authentication during compatibility.
5. Add canary-secret scans across API responses, logs, errors, audit payloads, snapshots, process arguments and sandbox environment. Keep materialized Pi/Hermes 0600 files as an explicit legacy limitation until their runtime path migrates.

Primary modules: new security/secret store and migrations, provider/channel/runtime-config handlers and stores, logger redaction, Desktop/Web settings, migration tests.

### Gate A

- Fresh and upgraded databases migrate deterministically.
- Protected routes and aliases fail closed; health, hook, Butler and Mesh narrow protocols still pass.
- Desktop first run remains zero-configuration; Web login works; SDK/CLI/SSE authentication tests pass.
- No long-lived provider key appears in normal API reads, logs, errors or external sandbox config.

## Work package 1 — canonical execution authority

### 1.1 Domain contracts and additive schema

Define shared branded/domain types in a new contracts module and describe canonical Run lifecycle, Attempt, Run event, Operation, approval binding, reconciliation and resource references. Public legacy fields remain, with additive detail fields and deterministic projection functions.

Add schema in an ordered migration:

- Extend `runs` with canonical lifecycle/ownership fields: `lifecycle_state`, `workspace_id`, `principal_id`, `kind`, `current_attempt_epoch`, `lease_owner`, `lease_expires_at`, `available_at`, `cancel_requested_at`, `terminal_reason`, `legacy_baseline`.
- Add `run_attempts`, `run_events`, `tool_operations`, `reconciliation_cases` and `usage_reservations`.
- Extend `approval_requests` with optional Operation/attempt/input-digest/policy/approval-digest fields.
- Migration `010-operation-sandbox-binding` adds nullable `tool_operations.sandbox_resource_id` and partial index `idx_tool_operations_sandbox_resource`; `ToolOperationBase`, intent plans and observed-operation records carry the optional binding, `run_events` persists it, and Sandbox destroy/cancellation blockers match it directly or via Run binding filters.
- Add unique/conditional constraints for active Attempt, per-Run event sequence, Operation ID/digest and case version.

Backfill only deterministic Run/thread/principal mappings and legacy lifecycle projection. Do not create Attempts, events, Operation evidence or receipts for old rows. Mark historical Runs as legacy baselines. Migration `002` runs its Run backfill only on first application (missing `lifecycle_state` or canonical execution tables), so direct reapplication does not reclassify later-created Runs while pre-existing canonical columns are still backfilled.

### 1.2 Repository/coordinator and fencing

1. RED: concurrent claim, lease expiry, stale-epoch writes, cancellation/completion race, event gap, transaction rollback and idempotent conflict.
2. Introduce async `RunCoordinator`/`RunStore` service contracts with SQLite implementation. Keep low-level legacy synchronous stores behind adapters.
3. Atomic admission, claim, renew, release, state transition and event append. Validate `(runId, attemptId, epoch, owner, lease, expectedState)` in the writing transaction.
4. Make `thread_submissions` own request identity/digest and command outcome; for managed prompt Runs, its execution status is a transactionally updated projection and its old dispatcher no longer claims ownership.
5. Add explicit capability metadata per runtime/tool: managed Operation support, fencing, lookup, idempotency and approval enforcement. Unsupported ACP runtimes use `observed` Operations and fail honest capability queries. **As-built:** concurrent explicit `session/request_permission` requests on an owned managed/fenced ACP Run coalesce within a short (~10ms) window into one durable fenced Operation batch and approval intents before cards are emitted; cards are presented sequentially, and the ACP transport is released only after every member has a decision and the batch validates inside `dispatchBatch`; auto-approved, remembered allow-all and `bypassPermissions` paths remain observed-only. No autonomous multi-tool dispatcher/replay or automatic approval exists.
6. Add `AGENTDOCK_EXECUTION_LEDGER_MODE=compatibility|managed` and runtime allowlists. Refuse in-flight mode flips for active Runs; managed Runs resume only under managed compatible configuration.

### 1.3 Operation ledger, approvals and reconciliation

1. Add a Tool/Capability registry adapter that maps trusted internal tools and future managed MCP tools to effect class, schema/policy digest, timeout, retry and lookup semantics. Model-supplied names never define policy.
2. Normalize approval records around Operation ID, canonical digest, target/resource generation, approver and expiry; revalidate all fields plus current epoch/state/policy before dispatch.
3. Implement managed batch dispatch with a durable batch barrier. Persist all member intents before the first call; unknown blocks later members and subsequent model work.
4. Add provider lookup/cancel adapter contracts. Automatic retry is limited to declared read-only or proven-idempotent scope; non-idempotent ambiguity opens a reconciliation case.
5. Add authenticated, audited reconciliation commands for lookup, record observed effect, evidence-backed not-executed confirmation and forced Run abandonment. Use optimistic case version checks; no generic unknown retry.
6. Adapt delivery outbox and Mesh operation lookup as references/projections first. Do not copy/mutate their authoritative histories; migrate new managed external actions later by explicit route selection.

**As-built fencing, barriers, and recovery:** approval presentation updates require explicit Run/Attempt/epoch/owner/boot plus active unexpired-lease fencing and pending `waiting_approval` state; resolution revalidates the persisted binding, digests, expiry, approver, Operation state, and Run dispatchability against the authoritative lease (external resolution derives active owner/boot from database state), with managed ACP transport release only inside `dispatchBatch`. Managed ACP coalesces concurrent explicit `session/request_permission` requests into one fenced durable Operation batch, presents approval cards sequentially (one at a time), and releases transport only after every member has a decision and the batch validates; rejection, cancellation, fence loss, transport close or resume failure prevents any allow response from reaching the transport. Operations resolve `sandboxResourceId` explicitly when supplied or from an active non-tombstoned/non-deleted Sandbox bound to the Run first, then matching thread/workspace/principal binding; observed binding is immutable and replay validates explicit binding. Terminal transitions (`completed`, `failed`, `canceled`) block on any non-terminal managed or observed Operation, active batch, or open reconciliation case; `canceled` first closes observed `waiting_approval`/`accepted`/`dispatching`/`running` projections in the same transaction, while observed `unknown`/`needs_reconciliation` and all managed Operations remain blockers. A provider `completed` result whose local commit fails keeps the Operation `dispatching`, rejects duplicate dispatch without re-calling the provider, and parks `needs_reconciliation` with a reconciliation case on restart; scoped idempotent-write retries preserve `operationId`/`idempotencyScope`/`inputDigest` while using a fresh `executionId` and incremented attempt.

Primary modules: new contracts/runtime-store modules under `apps/daemon/src/execution/`, adapters in `acp/`, `automation/`, `mesh/`, `runtime/handlers/`, `packages/contracts`, SDK, tests.

### Gate B

- Deterministic SQLite fault matrix proves admission, claim, fencing, event atomicity, batch barrier, unknown parking and reconciliation.
- Compatibility mode regression suite and managed mode tests both pass; no route has two writers.
- Existing external IDs and legacy snapshots remain readable.

## Work package 2 — External Run + OpenSandbox vertical slice

### 2.1 Persistent Sandbox resource controller

Add `sandbox_resources` and a controller/service with:

- stable resource intent committed before provider I/O;
- provider identity, exact provision-profile digest, observed resource ID, desired/observed states and lifecycle epoch;
- idempotent `findByResourceId` before ambiguous create retry;
- bounded observation/health lease and unknown handling;
- deletion confirmation before capacity release/state cleanup;
- conservative orphan/GC scan that skips active bindings and unknown Operations;
- tombstone preventing reuse of a deleted resource key.

Provider SPI:

```ts
interface SandboxProvider {
  identity(): Promise<ProviderIdentity>;
  findByResourceId(resourceId: string): Promise<ObservedSandbox | null>;
  create(intent: SandboxIntent): Promise<ObservedSandbox>;
  observe(providerResourceId: string): Promise<ObservedSandbox>;
  destroy(providerResourceId: string): Promise<Observation>;
}
```

If OpenSandbox cannot prove `findByResourceId`/destroy observation, the adapter reports that capability and parks ambiguous cases instead of repeating create/delete. Existing `SandboxManager` becomes an adapter invoked by the controller, not the lifecycle owner. Do not delete Run state when provider deletion is unconfirmed.

**As-built:** OpenSandbox create stamps metadata key `agentdockProviderInstance`; observations preserve and compare the recorded marker (`ObservedSandbox.identityMarkerPresent`). Markerless create/lookup/observe/preflight-destroy responses and marked resources from another instance now fail closed and park as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` without deletion or capacity release; a foreign provider ID parks as `SANDBOX_PROVIDER_ID_MISMATCH`. `detectsProviderReplacement=false` and `strongLookupConsistency=false` remain because there is no server-side replacement proof and legacy markerless resources cannot be assumed current; real-provider fault injection remains `[BLOCKED]`. `per_thread` reuse applies when `lifecycle === 'per_thread'` and `stateScope !== 'run'`, excludes `runId` from resource identity/binding/env/metadata, rejects cross-workspace/cross-principal reuse, serializes concurrent Runs through the durable claim lease, and releases the lease without destroying the resource; `per_run` resources remain isolated and tombstoned only after confirmed destroy. Migration `010` Operation→Sandbox bindings plus binding-filter fallback make active/unknown Operations and unconfirmed cancellations block destroy/GC even for per-thread resources without a Run binding.

### 2.2 External admission, permissions and events

1. Route external project/run creation through authenticated principal and workspace ownership. Replace metadata `user_id` trust with authenticated principal binding; legacy metadata may map only under explicit compatibility policy.
2. External admission uses durable idempotency and server permission policy. Input `permission_mode` may narrow; it cannot grant bypass. Remove OpenAI-compatible implicit yolo.
3. Persist Run/Attempt/resource/Operation/event facts and return existing response fields plus `attempt`, `last_event_seq`, snapshot URL and recovery detail.
4. Upgrade external SSE to `run_events` cursor semantics with `Last-Event-ID`, contiguous sequence, continuity watermark and `resync_required`. Keep snapshot and existing event names compatible; remove the per-second replay polling from the authoritative path or retain it only as a bounded wake-up fallback.
5. Add `/openai/*` external-token auth and explicit capability/error mapping. Do not silently accept unsupported tool/n fields or grant tool permission.

**As-built external semantics:** fresh managed SSE without a cursor emits `external.run.snapshot` with `id=snapshot.lastEventSeq` and then events with `seq > lastEventSeq`; valid `Last-Event-ID` skips the snapshot and directly replays `external.run.event` above that cursor (malformed/negative values return 400; empty behaves like no cursor). Retention gaps or non-contiguous history emit `external.run.resync_required` (`cursor_outside_retained_history`) with a fresh snapshot whose event ID, `afterSeq`, `lastEventSeq`, and embedded `snapshot.lastEventSeq` align to the new watermark; slow-client overflow emits the same resync shape with `slow_client_buffer_overflow` and bounded disconnect; compatibility cursors return `compatibility_run_has_no_event_ledger`. Managed admission normalizes `acceptance.required_verifications` before request identity/digest and enforces latest-per-kind passed verification, matching Workspace/manifest digest, and required artifact binding inside the `completed` transition.

### 2.3 Workspace and artifact evidence

1. Add Workspace manifest and artifact metadata/storage abstractions. Capture explicit run artifacts bounded by count/size, hash and store bytes through owner-only filesystem adapter.
2. Bind verified test/tool result to input Workspace version. Require revalidation or artifact-pinned delivery if the Workspace changes after testing.
3. Expose result references and bounded previews in events/API; never expand arbitrary output into unbounded model or SSE payloads.

**As-built:** current Workspace evidence may deliver; stale evidence permits only an explicitly supplied non-empty subset of artifacts pinned to the cited Workspace version (`artifact_ids` over HTTP or `DeliveryIntent.evidence.artifactIds`). Omitted/empty, unpinned, cross-version, missing, non-passed, malformed, or unvalidated bindings fail closed and require renewed verification; outbox delivery rechecks the binding. No production runtime verification/artifact producer populates bindings automatically yet.

### Gate C

Run the real Local Core HTTP server plus SQLite and a controlled OpenSandbox adapter/process fixture. Inject:

- lost admission response and conflicting idempotency key;
- crash before claim, during model work, after intent, after provider accept, after provider completion and after result observation;
- stale Attempt every-write probes;
- create/delete response loss, provider identity replacement, orphan scan and capacity confirmation;
- unknown tool blocking siblings and next turn;
- reconnect before/after snapshot, cursor retention expiry and slow client;
- artifact/workspace mismatch and permission escalation attempts.

Controlled-provider evidence: `[PASS]` Gate C suite 6/6 tests, `duration_ms=948.74`, shell wall `1.001s` (`/tmp/agentdock-controlled-provider.log`), using controlled in-process fixtures rather than live infrastructure. Desktop smoke evidence: `[PASS]` `pnpm e2e:smoke` ran `default`, `bootstrap-error`, and `degraded-plugin` scenarios, all exiting 0, shell wall `11.348s` (`/tmp/agentdock-e2e-smoke.log`). A separately authorized live OpenSandbox check remains `[BLOCKED]` because credentials/network infrastructure are unavailable.

## Work package 3 — route-by-route rollout

Migrate routes only after Gate C:

1. **Pi Durable:** wrap existing global worker and stable submission reconciliation as a managed runtime adapter. Do not merge SQLite schemas or replay write tools; emit canonical Run/Attempt/Operation observations once Core and Durable identities reconcile.
2. **Local ACP:** canonicalize Run/Attempt ownership and terminal projection while preserving `session/load` semantics. Managed Operation support is enabled only for runtimes/tools with reliable interception; others remain observed with `toolReplaySafe=false`. **As-built:** concurrent explicit managed `session/request_permission` requests coalesce within a short (~10ms) window into one fenced durable Operation batch and approval bindings before cards are emitted; cards are presented sequentially, presentation/resolution writes require authoritative Run/Attempt/epoch/owner/boot/active-lease fencing, and transport is released only after every member has a decision and the batch validates inside `dispatchBatch`; rejection/cancel/fence loss/transport close/resume failure prevents release; there is no autonomous multi-tool batch dispatcher/replay or automatic approval.
3. **Automation/Scheduler/Butler:** map outer identities explicitly to Runs; replace process-local in-flight ownership with durable claims where safe; keep outbox as delivery authority and emit referenced events transactionally. Child/delegation work uses the canonical Run graph only after base rollout.
4. **Mesh:** expose Method/Operation adapter views; preserve stable `operationId` and node receipt ownership. Node protocol and receipt retention do not change in this package.
5. Remove obsolete feature flags only after no active managed Run depends on compatibility and rollback behavior has been exercised. No legacy tables are dropped in this upgrade.

## Work package 4 — context, orchestration, evaluation and productionization

1. Add `ContextProjection` contracts/builders and deterministic fixtures: long tool output, unclosed calls, branches, stale memories, cross-principal retrieval and budget exhaustion. Store projection metadata/source ranges; never treat summary as authority.
2. Add persistent parent/child Run graph, budget reservations, depth/fan-out caps, cancellation propagation and Workspace branch/merge policy. Waiting children release worker leases.
3. Add `tests/agent-evals/` or equivalent deterministic harness with scripted models/providers/clock. Include fake-success, duplicate-write, stale-epoch, prompt-injection and workspace-mutation cases. Optional live models pin versions and never replace deterministic gates.
4. Add operational metrics/SLOs derived from Run events and resources: queue duration, active/expired leases, lease loss, unknown operations, oldest parked Run, Sandbox ready/reclaim, orphan count, accepted task success and unit successful-task cost. Do not use Run/principal IDs as metric labels.
5. Implement usage reservation/settlement (`pending`, known, unknown, applied) with request-level uniqueness. Unknown usage stays unknown rather than zero.
6. Specify and separately approve the PostgreSQL adapter if multi-instance Core deployment is required. Test real concurrent claim/fencing, migration upgrade, database-clock leases and dual-worker recovery before claiming support.

**As-built orchestration policy:** write children fail closed unless policy is `validated_merge`, execution is `serial`, and a merge validator is configured.

### As-built notes (2026-12-20)

- `ContextProjection` is live through `prepareManagedRunDispatch` and active-Attempt-gated live ACP checkpoint injection (`NON-AUTHORITATIVE`, bounded, original content parts preserved, raw-prompt fallback on stale/missing/error); raw committed history and explicit approvals remain authoritative.
- `SqliteRunOrchestrator` is live for managed child settlement, parent wake (`waiting_dependency → queued`), startup `reconcileTerminalChildren()` before submission resume, cancellation/descendant interruption and transactional child budget settlement from `cost_events` (malformed/missing usage becomes `unknown`, not zero). Write children require `validated_merge` + `serial` + a merge validator or fail closed; no production autonomous child-spawn/delegation caller invokes `createChildRelationship` yet.
- Managed dispatch creates a request-keyed prompt reservation; the orchestrator creates/settles child-budget reservations; terminal transitions settle unresolved reservations transactionally; there is no generic public reservation-creation route.
- Controlled provider and smoke evidence passed as recorded under Gate C; migration coverage includes real two-connection SQLite lock contention, and Desktop pre-creates/loads the owner-only `secrets.key` before daemon spawn.
- Managed external and Operation evidence covers fresh snapshot / cursor reconnect / aligned resync, `acceptance.required_verifications` admission and completion gates, parallel explicit ACP permission requests coalescing into one fenced Operation batch with sequential cards and batch-validation release, approval presentation/resolution fencing, observed Operation terminal barriers with cancel-first cleanup, provider-completed/local-commit-failure restart parking, scoped idempotent retry identity, Operation→Sandbox persisted binding plus run/binding-filter GC protection, and the OpenSandbox provider-instance marker with `detectsProviderReplacement=false`.
- Deterministic evaluation (`tests/agent-evals/harness.ts`) remains a standalone test harness. Managed ACP explicit permissions batch concurrent requests into one durable Operation batch and present approval cards sequentially, but there is no autonomous multi-tool dispatcher/replay or automatic approval; there is no proactive approval-expiry sweeper, ACP approval bindings remain in-memory, and external non-local approval cannot release live ACP transport.
- Managed/durable sandbox requests strip provider and configured control-plane credentials and reject literal credential arguments; legacy non-durable OpenSandbox may still materialize keys. `per_thread` reuse is exclusive and serialized through the durable claim lease, markerless/foreign observations fail closed as `unknown` without deletion or capacity release, and Operation→Sandbox bindings protect active/unknown Operations from destroy/GC; `detectsProviderReplacement=false` remains because no server-side replacement proof exists. `credentialIsolation=false` remains because no run-scoped model proxy exists, and managed sandbox model calls fail closed. Real provider fault injection remains `[BLOCKED]`; PostgreSQL remains `[N/A]`.

## Data and compatibility summary

- **Extend:** `runs`, `approval_requests`, `tool_operations` (`sandbox_resource_id`, migration `010`), provider/runtime/channel config migrations.
- **Add:** `schema_migrations`, `run_attempts`, `run_events`, `tool_operations`, `reconciliation_cases`, `sandbox_resources`, `workspace_versions`, artifact metadata, `usage_reservations`, `secrets`.
- **Keep authoritative:** `thread_submissions` admission identity, `messages`/thread runtime display projection, `delivery_outbox`, Mesh tables/node receipts, Pi Durable SQLite, diagnostic spans.
- **Preserve APIs:** existing IDs and core response fields, snapshot-first thread watch, compatibility external SSE (`external.run.snapshot` + `external.run.stream`) and managed cursor event names, legacy Run/Task status projection. Add optional canonical fields and cursors.
- **Never backfill:** Attempts, Operations, receipts, delivered acknowledgements, historical events or successful evidence that did not exist.

## Ordered verification and documentation

1. Run focused store/migration/security tests after each RED/GREEN slice.
2. Run real HTTP/SQLite/process fault tests at Gates A–C; use fake time/provider only for deterministic invariants and record that scope honestly.
3. Run affected typecheck/build/static checks, then `pnpm verify` before implementation is declared complete or risk is promoted beyond the initial route.
4. Follow `docs/architecture/maintenance.md`: after code exists, update `docs/architecture.md`, the typed L1–L3 specs, one semantic change record, architecture overview and managed README block. Proposal artifacts must never be labelled as current implemented architecture.
5. Validate proposal and as-built diagrams with the declared Archify provider and record source/artifact hashes and browser checks.
6. Request independent design/implementation review against all Spec acceptance criteria. Fix valid findings and rerun affected gates.

## As-built flow

As-built architecture is recorded in the formal L1–L3 sources and the single consolidated change record:

- [System architecture (L1)](../architecture/system-architecture.json) · [interactive HTML](../architecture/system-architecture.html) · [Archify compare receipt](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.archify-compare.json)
- [Managed external execution workflow (L2)](../architecture/managed-external-execution.workflow.json) · [interactive HTML](../architecture/managed-external-execution.html)
- [Agent run lifecycle (L3)](../architecture/agent-run.lifecycle.json) · [interactive HTML](../architecture/agent-run-lifecycle.html)
- [Consolidated 2026-12-20 durable runtime change record](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.md) · [current architecture facts](../architecture.md) · [architecture overview](../architecture/overview.md)

The earlier proposal workflow and per-slice draft records were uncommitted design drafts; they are superseded by the formal as-built sources above.

Final criterion 30 validation after documentation and provider synchronization passed: `pnpm verify` exited 0 (typecheck, static gates, `pnpm lint:arch` 43 specs / 13 passed / 0 failed, compiled Node 1,698 total with 1,697 passed / 1 skipped, BDD 80 scenarios / 286 steps, coverage 81.18% statements / 75.46% branches / 86.6% functions / 81.18% lines), `architecture-docs.test.ts` passed 13/13, and all Archify L1–L3 finalize/browser/visual receipts are current. Controlled-provider and smoke evidence are recorded above; real OpenSandbox/provider fault injection and live-model checks remain `[BLOCKED]` and PostgreSQL/multi-worker remains `[N/A]`.
