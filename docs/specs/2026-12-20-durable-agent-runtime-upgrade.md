# Durable agent runtime upgrade — Spec

- Date: 2026-12-20 (Asia/Shanghai)
- Status: Implemented and as-built for the control plane, ordered migrations `001`–`010`, managed external/route rollout, parallel explicit-permission managed ACP Operation batching plus observed auto-approved projections, durable per-thread Sandbox reuse and Operation→Sandbox binding/GC protection, sandbox operator/GC and managed/durable credential stripping, workspace evidence, runtime metrics, managed prompt reservation creation and terminal usage settlement. ContextProjection and RunOrchestrator are production-wired for active-Attempt checkpoint injection, child settlement/parent wake, startup reconciliation, cancellation and transactional budget settlement (no autonomous production child-spawn caller yet); deterministic evaluation remains a standalone harness, and there is no generic public reservation-creation route. `credentialIsolation=false` remains because no run-scoped model proxy exists and managed sandbox model calls fail closed; legacy non-durable OpenSandbox may still materialize provider keys. There is no PostgreSQL adapter. See [the consolidated 2026-12-20 change record](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.md).
- Base: `cc6ef5e` (working tree verified 2026-12-20)
- Complexity: Very complex — persistence, public protocols, authentication, secrets, execution recovery, Sandbox lifecycle, context and orchestration boundaries.
- Architecture Impact: Required.
- References: [agent-infrastructure-book](https://github.com/helloimcx/agent-infrastructure-book/tree/be2814db7f59b6b70e8acbb26a1a2f2c7367c9df), [maintenance policy](../architecture/maintenance.md).

## Goal

Upgrade AgentDock from a feature-rich single-process Daemon that relies on an implicit local trust boundary into a durable, policy-verifiable Agent runtime while preserving the desktop experience, ACP adapters, Pi Durable, Mesh receipt recovery, delivery outbox and existing public callers.

The first production path is an external Run using OpenSandbox. A compatible runtime must prove the complete lifecycle: authenticated idempotent admission → Run/Attempt ownership → policy-approved Operation → persistent Sandbox binding → verified result and Workspace evidence → reconnectable events → explicit reconciliation of unknown effects.

## Approved defaults

1. External/cloud execution is the first vertical slice.
2. Remote deployment requires authentication; desktop remains zero-configuration through a generated local credential that renderer code never reads.
3. Unsafe implicit permissions are removed from external and OpenAI-compatible entry points; callers may only narrow a server-side policy.
4. SQLite remains the desktop default. The new runtime contracts use an async service boundary so a PostgreSQL adapter can be added for remote/multi-worker deployments without migrating desktop storage.
5. Existing ACP, Pi Durable, Mesh, delivery outbox and thread snapshot protocols remain operational. New invariants are adopted through explicit capability negotiation and staged route migration, not a big-bang rewrite.

## Scope

1. Add ordered database migrations and an execution authority model for Run, Attempt, lease/epoch fencing, append-only Run events and managed tool Operations.
2. Add authentication, route authorization, browser sessions and encrypted secret references to the Core control plane without breaking desktop startup.
3. Add persistent Sandbox resource intent/observation, idempotent provider reconciliation, Workspace manifests and content-addressed artifact metadata.
4. Add explicit capability, approval and credential boundaries for managed runtimes and external APIs.
5. Add cursor-safe event recovery, snapshot reconstruction and an authorized reconciliation workflow for unknown effects.
6. Evolve Context projection, durable parent/child orchestration and deterministic plus optional live Agent evaluation after the execution core is stable.

## Non-goals

- Replacing ACP, Pi Durable, OpenSandbox, Mesh or the Electron/Web topology.
- Copying the book's Python teaching code or adopting its chapter-local schemas.
- Making arbitrary ACP tools replay-safe when the runtime cannot expose committed model/tool intent before execution.
- Guaranteeing exactly-once execution for providers without durable lookup, idempotency or server-side fencing.
- Deploying PostgreSQL, Kafka, Kubernetes or a multi-cluster platform as part of the first slice.
- Claiming that local loopback access or a Sandbox provider protects against a compromised host, kernel or provider.
- Reconstructing history, receipts, attempts or approvals that did not exist before cutover.

## Architecture boundaries and ownership

Logical layers do not require separate OS processes in the desktop build:

- **Control plane:** authenticated admission, Run/Attempt scheduling, policy decisions, approvals, resource intent, outbox and reconciliation commands.
- **Runtime/Harness:** context projection, model access, tool batch barriers, checkpoints and execution adapters.
- **Execution plane:** local ACP processes, the Pi Durable worker, OpenSandbox environments and Mesh nodes. These are not owners of Core business state.
- **State and evidence plane:** Run events, Operation records, provider receipts, Sandbox bindings, Workspace versions, artifacts, usage and audit. Telemetry is not authoritative business state.

Every fact has one authority:

| Fact | Authority | Compatibility or derived view |
| --- | --- | --- |
| Thread prompt admission, request key/digest and command outcome | `thread_submissions` | Run status may be projected into it for legacy readers; managed execution no longer uses it as a lease owner |
| Run lifecycle, ownership and budget eligibility | extended `runs` row | `RunSummary.status` and `AgentTask.status` remain legacy projections with optional canonical fields |
| Attempt, lease and fencing epoch | `run_attempts` | None |
| Authoritative domain events and monotonic Run sequence | `run_events` | External SSE, WebSocket/SDK watchers and snapshots are projections |
| Chat transcript and committed display snapshot | `messages`, `thread_runtime_revisions` | Progress/partial updates remain coalesced projections, not replay instructions |
| Diagnostic traces and spans | `run_spans` | Prunable telemetry; never proves an effect succeeded |
| Managed tool intent/result binding | `tool_operations` | Provider journal/receipt remains authority for raw remote observation |
| Scheduled/channel outbound delivery | `delivery_outbox` | Run events reference delivery IDs; no second mutable delivery copy |
| Mesh request and device receipt recovery | Mesh Core tables and node receipt journal | Exposed through an Operation adapter; existing rows are not renumbered or migrated |
| Pi Durable conversation/checkpoints | `runtime/pi-durable.sqlite` | Core submission/run IDs reconcile across stores; no cross-database transaction |
| Approval lifecycle | extended `approval_requests` | Audit events and UI cards are projections |
| Sandbox desired/observed resource state | `sandbox_resources` | Provider owns the actual Sandbox, process and filesystem |
| Long-lived credentials | SecretStore | Providers, configurations, snapshots and logs hold only redacted metadata and references |

`threads` remains the conversation/workspace association. `agent_tasks` remains a user-facing task projection. `automation_runs`, `scheduled_job_runs` and Butler outer IDs remain stable aliases to their corresponding Run IDs.

## Domain identities and state

Strong domain types must prevent accidental substitution:

```ts
type PrincipalId = string;       // authenticated transport identity, never model/request metadata
type SubmissionId = string;      // stable admitted request/command identity
type RunId = string;             // durable business intent; existing format preserved
type AttemptId = string;         // one execution owner for a Run
type AttemptEpoch = number;      // positive, monotonic per Run
type OperationId = string;       // one logical side-effect intent
type ExecutionId = string;       // one real provider dispatch, never reused for replay
type SandboxResourceId = string; // durable allocation intent and provider identity binding
type WorkspaceVersionId = string;
```

Rules:

- Run IDs keep existing formats, including `run:agentdock::<uuid>:<timestamp>`. Existing outer/inner IDs such as `automation_run.id → acpRunId` and `mesh-request:<uuid> → operationId` remain unchanged.
- A Run may have multiple sequential Attempts. At most one Attempt is active. Each claim increments `attempt_epoch`; every authoritative write checks the current owner, epoch, lease, state and, where applicable, resource binding.
- A logical model call/tool position owns one stable Operation ID before dispatch. Retries, cancellation and lookup reuse it. A new dispatch uses a new Execution ID. Reusing an Operation ID with a different canonical digest returns a conflict.
- Legacy ACP operations observed only through bridge/tool events are marked `observation_mode = observed`. They appear in history but are not presented as replay-safe or managed.
- A Sandbox binding is tied to an exact Workspace, Run/Attempt policy, provider identity and resource generation. Neither provider URL nor image tag alone proves identity.

### Canonical Run lifecycle

Canonical `runs.lifecycle_state` uses:

`queued → running → completed | failed | canceled | interrupted | needs_reconciliation`

plus the explicit intermediate states `waiting_approval`, `waiting_dependency`, `waiting_external` and `cancel_requested`. `needs_reconciliation` is a parked non-terminal uncertainty, not a synonym for failure.

The existing `RunSummary.status` union is preserved. A deterministic projection maps canonical states to legacy values, while additive `lifecycleState`, `attemptEpoch`, `terminalReason` and `recovery` fields preserve the precise state for new clients. Legacy enums must not be widened in place in a way that makes older `normalizeRunStatus` fall back incorrectly.

Transition rules:

- Only a current fenced Attempt can move an active Run or renew its lease.
- `cancel_requested` records intent. The Run becomes `canceled` only when local planning is stopped and every already-dispatched Operation has a confirmed canceled/terminal observation or is explicitly parked for reconciliation.
- Completion wins over a concurrent cancellation if the durable external result is observed as completed; the result is retained and reported as “completed after cancel request”.
- Lease expiry alone is not proof that the previous owner stopped. A new Attempt may reconcile persisted state, but cannot blindly issue an external action.
- A Run cannot be `completed` merely because the model answered; its declared acceptance condition, including required verified artifacts, must pass.
- **As-built acceptance gate:** managed external admission accepts optional `acceptance.required_verifications` only in ledger mode and normalizes it (1–32 requirements, trimmed kinds, duplicate kinds merged with logical OR, sorted, `require_artifact` defaulting to `true`) before computing admission identity/digest; equivalent normalized declarations replay the same Run while changed requirements conflict. Inside the terminal transaction, `completed` requires captured Workspace evidence referencing an existing Workspace version for the same Run/Workspace/digest, the latest verification per required kind (`created_at DESC, rowid DESC`) to be `passed` with matching Workspace identity and manifest digest, and, when artifacts are required, at least one artifact registered to that verification's Workspace version; failure rolls back completion with `RUN_ACCEPTANCE_NOT_SATISFIED`. The gate applies only to `completed`, not failed or canceled transitions.

### Attempt and fencing protocol

`run_attempts` records `id`, `run_id`, unique `epoch`, `worker_id`, `boot_id`, `runtime_type`, `state`, `lease_expires_at`, `heartbeat_at`, boundary/config digest and timestamps. SQLite uses an immediate transaction and a partial unique constraint for an active Attempt; PostgreSQL uses `FOR UPDATE SKIP LOCKED` when that adapter is introduced.

Authoritative database time defines lease validity. Every transition, checkpoint/result commit, event append and cancellation acknowledgement includes `(runId, attemptId, epoch)`. A condition failure returns `LeaseLost` and the worker stops; it must not mutate alternative tables directly.

Database fencing protects Core-owned state. It does not revoke an already-sent HTTP request. A provider or tool broker can reject stale execution only when it validates an epoch/capability; otherwise the Operation remains subject to lookup or reconciliation.

### Operation and reconciliation model

Each managed tool declares:

```ts
interface ToolCapability {
  capabilityId: string;
  schemaVersion: number;
  schemaDigest: string;
  executionTarget: string;
  effectClass: 'read_only' | 'idempotent_write' | 'non_idempotent_write';
  idempotencyScope?: string;
  supportsLookup: boolean;
  supportsCancel: boolean;
  approvalPolicy: 'never' | 'policy' | 'always';
  timeoutMs: number;
}
```

The tool registry's display schema is not authorization. A managed Operation stores capability/schema/policy digests, canonical input digest/reference, effect class, target resource, approval ID, provider identity, Execution ID and bounded result reference:

`proposed → waiting_approval | rejected | accepted → dispatching → running → completed | failed | canceled | unknown → needs_reconciliation`

Dispatch rules:

1. The complete model response and normalized tool batch commit before any member executes.
2. Every member is validated and its stable intent/digest is persisted before the first external call.
3. Read-only work may be retried within the declared bound; idempotent writes may retry only inside the provider's proven deduplication scope; non-idempotent writes never auto-retry.
4. A lost response is looked up by the original Operation ID/provider identity. Missing lookup data is not evidence that execution did not occur.
5. An `unknown` member parks its Run and blocks sibling dispatch and the next model turn. Siblings already dispatched remain independently observable.
6. `completed` means the provider result was observed, even when the command exited non-zero. Business success is a separate `ok`/exit/acceptance field.
7. Manual reconciliation is bound to the case version and authenticated operator. Supported actions are lookup, record observed effect, confirm not executed with evidence, or terminate/abandon the Run. A generic “retry unknown” action is not offered in the first slice.

**As-built dispatch, retry and barrier details:**

- Scoped `idempotent_write` retries require a non-empty `idempotencyScope` and `maxAttempts > 1`. An `unknown` result schedules an in-dispatch retry with the same `operationId`, `idempotencyScope` and `inputDigest` but a fresh `executionId` and incremented attempt, preserving one persisted intent row; unscoped idempotent writes allow one attempt, and non-idempotent `unknown` outcomes never auto-retry. Exactly-once behavior still depends on the provider honoring the stable operation/scope identity.
- If the provider returns `completed` but the local observation commit throws, the Operation remains `dispatching`, a duplicate dispatch is rejected by the barrier without calling the provider again, and restart recovery parks it as `needs_reconciliation` with a reconciliation case rather than assuming the uncommitted response is authoritative.
- Every terminal transition (`completed`, `failed`, `canceled`) blocks on any non-terminal `tool_operations` row regardless of observation mode, active batches, or open reconciliation cases. On `canceled` only, the same transaction first cancels observed Operations in `waiting_approval`, `accepted`, `dispatching` or `running`; observed `unknown`/`needs_reconciliation` Operations and all managed Operations are never auto-canceled and remain blockers.
- **Operation → Sandbox binding:** migration `010-operation-sandbox-binding` adds nullable `tool_operations.sandbox_resource_id` and partial index `idx_tool_operations_sandbox_resource`; `run_events` persists the same reference for `operation.intent`/`operation.state_changed`. Intent and observed-operation inputs accept an optional non-empty explicit `sandboxResourceId`; otherwise the store resolves an active non-tombstoned/non-deleted Sandbox resource bound to the Run first, then a matching thread/workspace/principal binding. Observed binding is immutable on update and explicit binding is validated on replay. Sandbox destroy blockers and unconfirmed-cancellation checks match `sandbox_resource_id` directly or Runs matching the resource's run/thread/workspace/principal filters, so per-thread resources without a Run binding still protect active/unknown Operations of matching Runs.

Delivery outbox and Mesh receipt handling retain their existing domain-specific retry rules and gain Operation references/events rather than being reimplemented. Pi Durable continues to reconcile its own SQLite through stable submission keys; only supported checkpoints can resume.

## Events, snapshots and clients

`run_events` is append-only with a globally unique event ID and a contiguous, unique `(run_id, seq)`. Each row records schema version, type, Attempt epoch, optional Operation/Sandbox/approval reference, bounded payload, timestamp and causation ID. State transition and corresponding event commit in one transaction.

- Semantic facts are persisted: accepted/claimed, state changes, operation intent/result, approval decision, resource transitions, delivery receipt, cancellation and reconciliation.
- Token deltas, thought chunks, heartbeat and diagnostic spans are not authoritative Run events. They may remain in message/trace projections and may be coalesced or lost.
- `GET /runs/:id/snapshot` returns authoritative current state, `lastEventSeq`, `eventsStartSeq`, pending waits, recovery status and result references.
- Event reads return events after a cursor and a continuity watermark. SSE sets the SSE `id` to the Run sequence and accepts `Last-Event-ID`; SDK clients can pass the same cursor. A cursor older than retained contiguous history receives `resync_required` with a fresh snapshot rather than a silent jump. **As-built managed semantics:** a fresh connection without `Last-Event-ID` emits `external.run.snapshot` with SSE `id = snapshot.lastEventSeq` and then tails events with `seq > lastEventSeq`; a valid `Last-Event-ID` skips the snapshot and directly replays `external.run.event` entries above that cursor (an empty header behaves like no cursor; malformed or negative values return HTTP 400). Retention gaps or non-contiguous history emit `external.run.resync_required` with reason `cursor_outside_retained_history` and a fresh snapshot whose SSE `id`, `afterSeq`, `lastEventSeq` and embedded `snapshot.lastEventSeq` all align to the new watermark (`afterSeq` is that new aligned watermark). Slow-client overflow emits resync with reason `slow_client_buffer_overflow`, resets to the fresh watermark and disconnects a permanently stalled client after a bounded window. Managed streams emit only snapshot, event and resync frames while ignoring legacy bridge broadcasts; compatibility-mode cursors return `resync_required` with reason `compatibility_run_has_no_event_ledger`.
- The existing thread snapshot/watch protocol stays snapshot-first and revision-based. Its data may be produced from the canonical ledger plus message/runtime projections, but it is not advertised as a replay log.
- Existing external SSE clients that ignore cursors still receive the current snapshot and subsequent events. New clients can deduplicate by Run sequence.

## Authentication, authorization and secrets

### Control-plane authentication

Authentication is evaluated after parsing the canonical route, including legacy unprefixed aliases:

- Default `AGENTDOCK_API_AUTH_MODE=required`. `observe` is an explicit temporary loopback-only migration mode; `off` requires explicit opt-in and logs a high-severity warning.
- REST/CLI/SDK use `Authorization: Bearer <token>` with constant-time comparison. Token loading prefers `AGENTDOCK_API_TOKEN_FILE` over `AGENTDOCK_API_TOKEN`; external callers can use `AGENTDOCK_EXTERNAL_API_TOKEN[_FILE]`.
- `/health` is public. `/auth/session` establishes an HttpOnly, SameSite=Strict, path-scoped cookie; cookie-authenticated mutations require `X-AgentDock-CSRF`. Tokens never appear in URLs, logs or browser storage.
- Native browser EventSource uses the same-origin session cookie. Desktop, CLI and SDK streaming use fetch-based SSE with Authorization. If an external client cannot send headers, it may request a short-lived, single-Run stream ticket.
- `/external/*` and `/openai/*` require external bearer authorization. During one compatibility window an external token may fall back to the control token. Hook, Butler capability and Mesh device/admin authentication keep their narrower existing protocols: webhook hooks accept only `Authorization: Bearer` or `X-Hook-Token` headers and reject URL query tokens; the browser-entered Mesh administrator token lives only in page JavaScript memory, is sent only in the `Authorization` header, and is cleared on reload or close without touching browser storage.
- CORS allows only configured exact origins and the serving Web origin. Generic `Origin: null` and arbitrary localhost ports are removed outside the explicit desktop mode.
- Desktop main reads or generates `<userData>/runtime/api-token` and, before spawning the daemon, pre-creates/loads the owner-only `<userData>/runtime/secrets.key` (`0600` on POSIX, rejecting loose permissions or symlinks); restarts reuse both files. It starts the daemon with `AGENTDOCK_API_TOKEN_FILE` and `AGENTDOCK_SECRETS_KEY_FILE` and injects Authorization only for the exact Core origin. Renderer/preload code receives no credential and the first-run UX is unchanged.

External request bodies cannot choose an unchallenged permission override or trusted principal. The authenticated principal, workspace ownership and server policy are authoritative. `permission_mode` may only narrow policy; `bypassPermissions` is never inferred for `/openai/*` or external sandboxes. Legacy callers receive a clear 403/409 unless an administrator explicitly configures a compatible policy.

### SecretStore

`SecretStore` exposes create/update/rotate/resolve/delete/describe operations and stores AES-256-GCM ciphertext with a random nonce and AAD bound to secret ID, purpose and key version. The master key comes from `AGENTDOCK_SECRETS_KEY[_FILE]` or an auto-generated owner-only `<userData>/runtime/secrets.key` in desktop mode; it never enters SQLite.

Provider keys, channel secrets, verification/encryption keys and reusable external tokens become secret references. API responses return status/ref and redacted metadata only. Input masking preserves existing secrets; empty input explicitly clears them. Inbound-only webhook tokens may instead be stored as a one-way hash and shown once at creation.

Long-lived model keys stay in a trusted broker/runtime. Managed Sandbox tool execution receives short-lived, Run/resource-scoped capabilities or a model proxy credential, never the provider key. Legacy runtimes that require materialized credentials remain explicitly `credentialIsolation: false` until migrated; they cannot be advertised as hardened credential boundaries.

**As-built status (2026-12-20): request-side boundary implemented, full credential isolation not achieved.** Managed/durable OpenSandbox strips model-provider credentials, provider-owned env values and the configured custom control-plane key from launch/create env, rejects literal credential args/values, and suppresses host-only Pi/Hermes provider materialization; legacy non-durable OpenSandbox may still materialize provider keys and remains explicitly marked. `credentialIsolation=false` remains reported everywhere because no run-scoped model proxy exists, and managed sandbox model calls fail closed. Acceptance criterion 20's managed-request clause is met while full runnable credential isolation is not claimed. See [As-built status](#as-built-status-2026-12-20).

### Approval binding

Approvals bind Operation ID, canonical parameter digest, target/resource generation, policy version, approver/principal and expiry. Execution revalidates current permission, digest, Run state/epoch, cancellation and policy generations. Changed arguments, a restored Run, a new Attempt, revocation or expiry invalidate the old approval. Persisted decisions commit before the transport is released; stale UI cards are non-actionable.

**As-built write fencing:** approval presentation updates require an explicit fence matching Run, Attempt, epoch, owner and boot plus an active unexpired lease, and require the approval to remain pending with its Operation in `waiting_approval`. Resolution revalidates the persisted Operation binding, capability policy digest, approval digest, expiry, approver, Operation state and Run dispatchability against the authoritative lease; external resolution supplies no caller fence and derives the active owner/boot from authoritative rows while still rejecting superseded epochs, expired leases, inactive attempts, cancellation intent and terminal/parked Runs. Managed ACP coalesces concurrent explicit `session/request_permission` requests for an owned managed/fenced Run within a short (~10 ms) window into one durable fenced Operation batch; approval cards are still presented sequentially (one at a time), with each presentation/resolution bound to the authoritative fence, and the transport is released only after every member has a decision and the batch validates inside `dispatchBatch`. Rejection, cancellation, fence loss, transport close or resume failure prevents an allow decision from reaching the transport, and external non-local approval resolution still cannot release a live ACP transport. There is no autonomous multi-tool dispatcher/replay or automatic approval; `bypassPermissions`, remembered allow-all and other non-explicit calls remain observed-only.

## Sandbox resources and Workspace evidence

`sandbox_resources` stores durable ownership: resource ID, optional Run/thread/workspace binding, provider ID and observed provider identity, exact provision profile/digest, provider resource ID, desired state, observed state, lifecycle epoch, claim owner/lease, health timestamp, capacity reservation and terminal tombstone.

States distinguish `requested`, `provisioning`, `ready`, `draining`, `stopped`, `deleted`, `failed` and `unknown`. A controller:

1. Commits the stable resource intent before calling a provider.
2. Queries by the stable resource ID/label before retrying an ambiguous create.
3. Persists provider identity and readiness only after verified observation.
4. Keeps capacity reserved through draining until deletion is confirmed.
5. Never deletes Run/Thread-scoped state after a failed/unconfirmed Sandbox deletion; it records the mismatch and leaves recovery evidence.
6. Does not auto-migrate an existing binding after node/provider loss. Unknown health stops new allocations but does not prove old resources are dead.
7. Does not destroy a resource while it has dispatching/running/unknown Operations, or while cancellation is unconfirmed.

**As-built provider marker:** OpenSandbox create stamps metadata key `agentdockProviderInstance`; observations preserve and compare the recorded marker (`ObservedSandbox.identityMarkerPresent`). Markerless create/lookup/observe/preflight-destroy responses and marked resources observed from another instance now fail closed and park as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` without deletion or capacity release; a foreign provider ID parks as `SANDBOX_PROVIDER_ID_MISMATCH`. `detectsProviderReplacement=false` and `strongLookupConsistency=false` remain because there is no server-side replacement proof and legacy markerless resources cannot be assumed to belong to the current instance; real-provider fault injection remains `[BLOCKED]`.

**As-built `per_thread` reuse and Operation protection:** reuse applies when `lifecycle === 'per_thread'` and `stateScope !== 'run'`; the stable resource key and binding exclude `runId`, launch/create env and metadata strip `AGENTDOCK_SANDBOX_RUN_ID`/`runId`, and the thread binding is exclusive (cross-workspace and cross-principal reuse is rejected; concurrent Runs serialize through the durable claim lease and wait or fail closed on timeout). Releasing a `per_thread` Sandbox reconciles and releases the lease without destroying the resource; `per_run` resources remain isolated and are tombstoned only after confirmed destroy plus state cleanup. Migration `010` Operation→Sandbox bindings plus binding-filter fallback let active/unknown Operations and unconfirmed cancellations block destroy/GC even for per-thread resources that have no Run binding. `warm_pool_size` remains a reserved, unimplemented capability (`warmPool=false`, `effectiveWarmPoolSize=0`) until cleanup/template isolation and capacity accounting are implemented; configuration surfaces that fact instead of silently pretending it works.

Workspace versions are immutable manifests of path/version/size/digest, created at committed execution and delivery boundaries. Large bytes live in an `ArtifactStore` keyed by SHA-256; SQLite/PostgreSQL store metadata and references, not unbounded content. A managed test result binds the exact input manifest; a delivery claim citing that test is valid only while the current Workspace still matches the tested version or the delivery explicitly includes the tested artifacts.

Only explicitly registered artifacts are captured. Runtime output is untrusted, bounded and never used as a policy or command description.

**As-built delivery gate:** current Workspace evidence may deliver; stale evidence allows only an explicitly supplied non-empty subset of artifacts pinned to the cited Workspace version (`artifact_ids` via HTTP or `DeliveryIntent.evidence.artifactIds`). Omitted/empty, unpinned, cross-version, missing, non-passed, malformed or unvalidated bindings fail closed and require renewed verification, including a recheck during outbox delivery. No automatic runtime verification/artifact producer populates bindings yet.

## Context, orchestration and evaluation

These follow the execution core so they build on committed state rather than guessing from messages:

- **Context projection:** Raw committed history remains authoritative. A `ContextProjection` records source sequence range, leaf/head, model/adapter version, Workspace version, capability/policy generations and token budget. It preserves user constraints, open Operations, approvals and legal tool-call/result pairs. Summaries record source ranges and never authorize or resurrect an Operation. Retrieval filters authorization before ranking and carries source/version metadata.
- **Orchestration:** Parent/child tasks are persisted Run/Operation graph nodes with depth, budget reservation, allowed capabilities, input/output contract and acceptance rule. Waiting releases worker ownership. Children receive only a subset of parent permission. Parallel writes require isolated Workspace branches or declared non-conflicting resources; merging triggers fresh validation.
- **Evaluation:** Deterministic scripted models and tool/provider fault fixtures verify software invariants. Task-quality runs pin corpus, prompt, model/adapter, tool schemas, context policy and environment digest in isolated state, never production data. Deterministic acceptance runs before any optional judge; judge failure is `inconclusive`. Record raw output, exit evidence, retries, unknowns, cost and latency; a rerun is not allowed to erase failed/flaky attempts.

**As-built (2026-12-20):** `ContextProjection` is wired through `prepareManagedRunDispatch` and live ACP prompt injection: a fenced per-Run projection drives a bounded `NON-AUTHORITATIVE` checkpoint only when projection run/attempt matches the active Attempt, original content parts are preserved, stale/missing/error paths fall back to the raw prompt, and raw committed history and explicit approvals remain authoritative. `SqliteRunOrchestrator` is wired for managed child settlement, parent wake (`waiting_dependency → queued`), startup `reconcileTerminalChildren()`, cancellation/descendant interruption and transactional child budget settlement from `cost_events` (malformed/missing usage becomes `unknown`, not zero). Write children fail closed unless policy is `validated_merge`, execution is `serial` and a merge validator is configured; no production autonomous child-spawn/delegation caller invokes `createChildRelationship` yet, and deterministic evaluation remains a standalone test harness. Managed ACP explicit permissions coalesce concurrent `session/request_permission` requests within a short (~10ms) window into one fenced durable Operation batch, present approval cards sequentially, and release the ACP transport only after all members have decisions and the batch validates inside `dispatchBatch`; there is no autonomous multi-tool dispatcher/replay or automatic approval.

## Migration design

### Ordered migration framework

Introduce `schema_migrations` with ordered version, name, checksum, applied time and outcome, plus a startup write lock. Each migration is transactional on SQLite and idempotently detects a partially completed prior deployment. Destructive cleanup is a separate later migration and requires explicit release approval.

**As-built SQLite locking:** migration execution uses one `BEGIN IMMEDIATE` transaction governed by the connection's `busy_timeout`, not a separate file lock. With a real second connection holding the write lock, a sufficient timeout waits until release and applies once; a short timeout expires and fails closed with `/database is locked/` and no `schema_migrations`, migrated table or `user_version` residue. Real two-connection contention is covered by `sqlite-migration-runner.test.ts`.

### Expand → backfill → switch → contract

1. **Expand:** add new tables/columns/indices and secret storage without changing existing reads. Extend `runs` with canonical ownership columns, `approval_requests` with Operation binding columns, and `tool_operations` with nullable `sandbox_resource_id` plus partial index `idx_tool_operations_sandbox_resource` (migration `010`). Add `run_attempts`, `run_events`, `tool_operations`, `reconciliation_cases`, `sandbox_resources`, `workspace_versions`, artifact metadata, `usage_reservations` and `secrets`.
2. **Backfill:** derive only facts already present: `runs.workspace_id` from the thread, default principal, canonical lifecycle from legacy status and cutover metadata. Do not invent Attempts, events, Operations, receipts or delivered acknowledgements. Existing Pi/Mesh/outbox rows remain in their authority stores. Migration `002` runs its Run backfill only on first application (missing `lifecycle_state` or canonical execution tables), so direct reapplication does not reclassify later-created Runs while pre-existing canonical columns are still backfilled. Backfill is batched, restarted safely and never assigns a Historical Run to a live Attempt.
3. **Switch:** introduce `AGENTDOCK_EXECUTION_LEDGER_MODE=compatibility|managed` with a route/runtime capability allowlist. In `compatibility`, legacy code remains the sole writer. In `managed`, the new Run authority is the sole writer for that route and projects legacy fields transactionally. Shadow comparison may read both stores in tests but production never double-writes authority.
4. **Contract:** only after all supported writers use the new repositories and migration evidence is retained may an adapter become obsolete. Initial delivery does not drop legacy tables or rewrite old IDs. New event streams for historical Runs begin at cutover with `legacyBaseline: true`.

External/OpenSandbox is enabled in managed mode first. Local ACP, Pi Durable, Automation/Butler and Mesh move one route at a time. Old clients retain their response shapes and snapshot recovery; old ACP nodes/agents without managed Operation capability remain in honest observation/compatibility mode.

### Remote PostgreSQL boundary

The service/repository contract is async and avoids SQLite-specific return types. The first implementation remains SQLite. PostgreSQL is introduced only for a deployment that requires multiple Core instances; it reuses the same state machines, event contract and fencing checks, with database-time leases and row-level claim/fencing. No distributed deployment is claimed before migrations, concurrency and upgrade compatibility pass against that implementation.

## Compatibility and safety rules

- No cross-store transaction is claimed between Core SQLite, Pi Durable SQLite, Mesh device journals or provider journals. Recovery uses stable identities, persisted intent and observation.
- Legacy progress definitions and automation states keep their public semantics. Canonical state and recovery details are additive.
- No silent retry after timeout/disconnect, no cancel-success without effect confirmation, and no success from model text alone.
- Sandbox/process cancellation is not revocation of an already-received request. Provider/server-side fencing is required wherever old requests can still act.
- Logs, errors, traces and snapshots redact credentials and bound tool output; full prompt/file retention is opt-in and policy-scoped.
- Missing capability/provider configuration fails closed or stays explicitly parked. It never falls back to unsandboxed local execution or a different model/target.
- Measured performance and live-provider checks are recorded separately from deterministic tests; unavailable external services are `[BLOCKED]`, not inferred as passing.

## Acceptance criteria

### Identity, state and fencing

1. Realistic External, Automation, Scheduler, Butler, Pi Durable and Mesh IDs survive migration without renumbering; generic `.id` substitution is rejected and every outer/inner mapping is covered by tests.
2. Same principal/scope/idempotency key and canonical payload returns the original Run; different payload returns 409 without writes. Cross-thread/principal key reuse is independent.
3. Concurrent claims produce one active Attempt and strictly increasing epochs. Any stale Attempt write to Run, lease, event, approval, Operation, usage or checkpoint fails with `LeaseLost`.
4. Cancellation/completion and Attempt takeover races produce one authoritative terminal outcome; completed external effects are retained even after cancel intent.
5. Active and unknown Operations keep the Run from claiming terminal success or `canceled`; terminal transitions require the documented evidence.

### Operations and recovery

6. Failure before intent, after intent/before send, after provider acceptance/before response, and after provider completion/before local commit never creates an unintended second external effect.
7. Only declared read-only or proven-idempotent capabilities retry automatically. Parameter changes under the same Operation ID are rejected before dispatch.
8. A tool batch commits and validates as a unit before dispatch; an unknown member parks the Run and prevents sibling dispatch and the next model turn.
9. Reconciliation lookup/termination is authenticated, audited and version-checked; it survives restart and never exposes a generic blind retry.
10. Legacy/observed ACP Operations and unsupported providers remain recoverable only to their actual capability and are never labelled replay-safe.

### Events and clients

11. Every state transition and its semantic event commit atomically; concurrent readers see contiguous Run sequences and unique event IDs.
12. Snapshot/read/subscribe interleavings lose no event and emit no duplicate effect. Reconnection after cursor retention or buffer overflow returns an explicit resync baseline.
13. External SSE works for both cursor-aware clients and legacy clients. Cross-Run frames, stale snapshots and stale approvals cannot overwrite current state.
14. Token deltas/traces remain non-authoritative and bounded; pruning or telemetry failure cannot change Run state or acceptance.

### Authentication, policy and secrets

15. Every protected canonical route and legacy alias rejects missing/wrong credentials; public health/auth exceptions, hook, Butler capability and Mesh scopes remain narrow and tested.
16. Browser cookie sessions enforce origin, SameSite and CSRF rules; bearer/SSE paths never place long-lived tokens in URLs or browser storage; desktop first run remains zero-configuration.
17. External/OpenAI-compatible requests cannot elevate permission or forge principal/tenant identity. Caller override can only narrow server policy.
18. Approval reuse after argument, target, policy, Run epoch, expiry or cancellation change fails closed; decisions persist before transport release.
19. Provider/channel/runtime config secrets are encrypted and redacted through migration, snapshots, errors, logs and API reads; legacy plaintext copies are removed after successful import.
20. Managed Sandbox requests receive no long-lived Provider API key. Legacy credential exposure remains explicitly marked.

### Sandbox, Workspace and artifacts

21. Lost create/delete responses, provider replacement, restart, node loss and duplicate controller claims converge to one resource identity or an explicit unknown; capacity is released only after confirmed deletion.
22. Cleanup failure never deletes the evidence/state needed to recover the Sandbox. Unknown Operations protect their bound resource from GC.
23. Per-thread reuse cannot overlap incompatible/concurrent Runs or cross Workspace/principal boundaries; warm-pool configuration is not advertised until implemented.
24. Artifacts and test evidence bind immutable input digest/version. Delivery fails or requests renewed verification if the Workspace changed after the cited test.

### Migration, context, orchestration and evaluation

25. Migration checksums/ordering/locking and interrupted backfill are tested; repeated upgrade produces no duplicate Run/event and preserves legacy snapshots, outbox, Pi Durable and Mesh histories.
26. Compatibility and managed modes never simultaneously own the same route’s writes. Disabling the feature returns to the compatible path without leaving a half-transitioned Run in flight.
27. Context projection preserves legal tool pairs, open Operations, constraints and source versions under token pressure; summary/retrieval text cannot grant capability or resurrect canceled work.
28. Parent cancellation and budget/depth exhaustion propagate deterministically without double-spend or worker deadlock; parallel writes use isolated versions or conservative serialization.
29. Deterministic Agent evaluations detect duplicate effects, stale writes, recovered results and fake success; pinned-version task evaluations record failures, retries, cost and `inconclusive` judge outcomes without overwriting evidence.
30. After implementation, current facts, one change record, Archify L1–L3 outputs, architecture matrix and README agree; `pnpm verify` and `pnpm lint:arch` pass, while real provider/live-model checks report actual PASS or BLOCKED evidence.

## Delivery gates

- **Gate A — foundation/security:** ordered migrations, auth route policy, secret store and redaction; desktop smoke plus negative authentication tests pass.
- **Gate B — durable core:** Run/Attempt/event/Operation/reconciliation semantics pass deterministic SQLite and crash-injection tests with a fake provider.
- **Gate C — vertical slice:** External Run plus OpenSandbox passes the full lifecycle over real HTTP/SQLite with controlled provider fixtures; authorized live-provider smoke is recorded separately.
- **Gate D — rollout:** adapters migrate route by route; Sandbox controller/Workspace evidence and compatibility rollback pass.
- **Gate E — platform evolution:** context/orchestration/evaluation plus optional PostgreSQL are accepted only with their own specs, migrations and fault matrices.

## Evidence and rationale map

- Current admission, dispatch and recovery: `apps/daemon/src/acp/store/submission-store.ts`, `apps/daemon/src/acp/thread-submission-dispatcher.ts`.
- Current Run/UI/trace split: `apps/daemon/src/acp/store/schema.ts`, `apps/daemon/src/acp/store/thread-runtime-store.ts`, `apps/daemon/src/acp/store/trace-store.ts`.
- Current Sandbox creation/cleanup: `apps/daemon/src/sandbox/sandbox-manager.ts`, `apps/daemon/src/sandbox/sandbox-config.ts`, `apps/daemon/src/sandbox/opensandbox-client.ts`.
- Current external/OpenAI path and SSE: `apps/daemon/src/runtime/external-service.ts`, `apps/daemon/src/runtime/handlers/openai-handler.ts`, `apps/daemon/src/runtime/server.ts`.
- Current auth/CORS/secrets: `apps/daemon/src/runtime/server.ts`, `apps/daemon/src/runtime/server-helpers.ts`, `apps/daemon/src/acp/store/model-provider-store.ts`.
- Current delivery/Mesh/Pi recovery precedents: `apps/daemon/src/acp/store/delivery-outbox-store.ts`, `apps/daemon/src/mesh/mesh-store.ts`, `docs/architecture/changes/2026-10-25-mesh-operation-recovery.md`, `docs/architecture/changes/2026-10-03-durable-execution.md`.
- Prior approved durable baseline: [Durable execution record](../architecture/changes/2026-10-03-durable-execution.md).
- Book rationale: [architecture fundamentals](https://github.com/helloimcx/agent-infrastructure-book/blob/be2814db7f59b6b70e8acbb26a1a2f2c7367c9df/docs/handbook/01-fundamentals/overview.md), [Agent Runtime](https://github.com/helloimcx/agent-infrastructure-book/blob/be2814db7f59b6b70e8acbb26a1a2f2c7367c9df/docs/handbook/03-agent-runtime/index.md), [capability authorization](https://github.com/helloimcx/agent-infrastructure-book/blob/be2814db7f59b6b70e8acbb26a1a2f2c7367c9df/docs/handbook/10-security/capability-authorization.md), and [hands-on control plane](https://github.com/helloimcx/agent-infrastructure-book/blob/be2814db7f59b6b70e8acbb26a1a2f2c7367c9df/docs/handbook/12-hands-on/managed-control-plane.md).

## As-built status (2026-12-20)

This section records the implemented status against the acceptance criteria without changing the design baseline above. Authoritative facts live in [architecture facts](../architecture.md); the single semantic delta is in [the consolidated change record](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.md).

- **Production-wired core:** ordered migrations `001`–`010` (checksum/transaction validation, newer-database refusal, and real two-connection `BEGIN IMMEDIATE`/`busy_timeout` lock-contention coverage); migration `010-operation-sandbox-binding` adds `tool_operations.sandbox_resource_id` and partial index `idx_tool_operations_sandbox_resource`, and migration `002` only backfills Runs on first application (missing `lifecycle_state` or canonical execution tables) so direct reapplication does not reclassify later-created Runs; default-required control-plane authentication, route policy, browser sessions/CSRF, exact-origin CORS, and Desktop pre-generation/loading of owner-only `0600` `<userData>/runtime/secrets.key` before daemon spawn with reuse across restarts; `SecretStore` encryption, masking, webhook hashing, redaction, and env stripping; canonical Run/Attempt/Event authority with lease heartbeat, fencing, restart parking, graceful-shutdown parking (`core_shutdown`), startup Operation recovery, interrupted-Run reconciliation, and `reconcileTerminalChildren()` before durable/submission resume; managed route ownership (`AGENTDOCK_MANAGED_ROUTE_ALLOWLIST` default `external`, runtime allowlist default `localcore-acp,pi,pi-durable`), `RouteOwnershipGuard`, and explicit outer→inner identity mappers; `GET /diagnostics/metrics` and transactional terminal usage settlement.
- **Managed external execution:** managed SSE emits a fresh `external.run.snapshot` with `id=snapshot.lastEventSeq` when no cursor exists, skips the snapshot and directly replays `external.run.event` entries above a valid `Last-Event-ID`, and on retention gaps or buffer overflow emits `external.run.resync_required` with a freshly aligned snapshot, event ID, `afterSeq`, `lastEventSeq`, and snapshot watermark (with compatibility cursors receiving `compatibility_run_has_no_event_ledger`). Managed admission normalizes `acceptance.required_verifications` into request identity and completion requires captured Workspace evidence, the latest passed verification per required kind with matching Workspace/manifest digest, and, where required, an artifact registered to that verification's Workspace version.
- **Operations, approvals, and recovery:** concurrent explicit managed ACP `session/request_permission` requests on an owned fenced Run coalesce within a short (~10ms) window into one durable fenced Operation batch and approval intents before cards are emitted; approval cards are presented sequentially and each presentation/resolution write requires authoritative Run/Attempt/epoch/owner/boot and active lease fencing, with managed transport release occurring only after every member has a decision and the batch validates inside `dispatchBatch`. `ToolOperationBase.sandboxResourceId` (plus intent/observed inputs) binds Operations to active Sandbox resources explicitly or by Run→thread/workspace/principal resolution; observed binding is immutable, explicit binding is validated on replay, and `operation.intent`/`operation.state_changed` run events persist `sandbox_resource_id`. Sandbox destroy blockers and unconfirmed-cancellation checks match `tool_operations.sandbox_resource_id` directly or Runs matching resource binding filters, so per-thread resources protect active/unknown Operations of matching Runs. All terminal transitions block on non-terminal managed or observed Operations, active batches, and open reconciliation cases; `canceled` first closes observed `waiting_approval`/`accepted`/`dispatching`/`running` projections in the same transaction while observed `unknown`/`needs_reconciliation` and managed Operations remain blockers. Provider completion followed by local commit failure parks on restart as `needs_reconciliation` without a second dispatch; scoped idempotent-write retries reuse operation/scope/input identity with a fresh `executionId`. Restart cancels undispatched `waiting_approval`/`accepted` Operations with `process_restart_before_dispatch` and parks `dispatching`/`running` as `unknown → needs_reconciliation`; auto-approved/allow-all/bypass paths and Mesh remain observed-only (`toolReplaySafe=false`). No autonomous multi-tool dispatcher/replay or automatic approval exists.
- **Sandbox, evidence, context, and orchestration:** durable sandbox controller via `AGENTDOCK_SANDBOX_DB_PATH`, audited operator HTTP/GC, and managed/durable credential stripping plus literal-credential argument rejection; `per_thread` reuse applies when `lifecycle === 'per_thread'` and `stateScope !== 'run'`, excludes `runId` from resource identity/binding/env/metadata, rejects cross-workspace/cross-principal reuse, serializes concurrent Runs through the durable claim lease, and releases the lease without destroying the resource; `per_run` resources stay isolated and tombstoned only after confirmed destroy. OpenSandbox create stamps `agentdockProviderInstance`; observations preserve/compare it (`identityMarkerPresent`), markerless create/lookup/observe/preflight-destroy and foreign-instance resources park as `unknown` with `SANDBOX_PROVIDER_IDENTITY_MISMATCH` (foreign provider ID → `SANDBOX_PROVIDER_ID_MISMATCH`) without deletion or capacity release. `confirmedDestroy=true`, `detectsProviderReplacement=false` and `strongLookupConsistency=false` remain factual because server-side replacement proof is absent; `warmPool=false`, `effectiveWarmPoolSize=0`, and `credentialIsolation=false` because no run-scoped model proxy exists. Workspace evidence capture, HTTP, and delivery gates allow current evidence or stale evidence only with an explicit non-empty pinned `artifact_ids` subset; `ContextProjection` provides fenced active-Attempt checkpoints, `SqliteRunOrchestrator` handles managed child settlement/parent wake/startup reconciliation/cancellation/transactional child budgets, and write children fail closed unless policy is `validated_merge`, execution is `serial`, and a merge validator exists.
- **Standalone service:** deterministic evaluation harness `tests/agent-evals/harness.ts` only. Criteria 27 and 28 now have production wiring plus deterministic tests, with no autonomous production child creator; criterion 29 remains verified at the deterministic harness level.
- **Acceptance criteria 15–16 — credential transport:** browser cookie sessions enforce origin, SameSite and CSRF rules; desktop first run remains zero-configuration. The Mesh page keeps the administrator token only in `@agentdock/sdk/runtime` module memory for the current page session, returns it only as a Bearer header, and clears it on reload/close; no SDK path reads or writes it in localStorage/sessionStorage. Inbound webhook triggers accept only `Authorization: Bearer` or `X-Hook-Token` headers, reject `?token=` with `401`, and never echo the supplied token in errors or logs. Mesh management routes retain their separate administrator bearer protocol because the Web login UI is not wired to cookie sessions.
- **Validation evidence:** `[PASS]` controlled-provider Gate C suite: 6/6 tests passed, `duration_ms=948.74`, shell wall `1.001s` (`/tmp/agentdock-controlled-provider.log`), using controlled in-process OpenSandbox fixtures rather than live infrastructure. `[PASS]` `pnpm e2e:smoke`: `default`, `bootstrap-error`, and `degraded-plugin` all exited 0, shell wall `11.348s` (`/tmp/agentdock-e2e-smoke.log`).
- **Staged / not wired:** concurrent explicit `session/request_permission` requests are batched into one fenced Operation batch and approval cards are presented sequentially, but there is no autonomous multi-tool dispatcher/replay or automatic approval; there is no proactive pending-approval expiry sweeper, ACP approval bindings are in-memory, and external non-local approval resolution cannot release a live ACP transport; no autonomous production child-spawn caller exists; observed Operations are not replay-safe (`toolReplaySafe=false`); no automatic runtime verification/artifact producer populates `DeliveryIntent.evidence`; the Web login UI was not redesigned.
- **Acceptance criterion 20 — partial, full isolation not achieved:** the managed-request clause is implemented for managed/durable Sandbox — provider, provider-owned and configured control-plane credentials are stripped from launch/create env, literal credential arguments are rejected, and host-only Pi/Hermes provider materialization is skipped. Legacy non-durable OpenSandbox exposure remains explicitly marked. `credentialIsolation=false` remains because no model proxy exists and managed sandbox model calls fail closed; full runnable credential isolation is not achieved.
- **Blocked / not applicable:** real OpenSandbox/provider fault-injection testing is `[BLOCKED]` by external infrastructure; PostgreSQL adapter/multi-worker behavior is `[N/A]` (not implemented).
- **Criterion 30 evidence:** final post-sync `pnpm verify`, `pnpm lint:arch`, architecture documentation tests and Archify browser/finalize/visual receipts are recorded in [the consolidated change record](../architecture/changes/2026-12-20-durable-agent-runtime-upgrade.md). Real provider fault-injection/live-model checks remain `[BLOCKED]` by unavailable external infrastructure/credentials; PostgreSQL/multi-worker remains `[N/A]`.
