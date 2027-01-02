# Managed Agent V2: production PostgreSQL cutover

## Goal
One authoritative Core business-data database on the home PostgreSQL host, with native Pi Durable in a distinct schema. Preserve existing ACP history and compatibility, Web, channel, scheduler and device behavior. This follows the opt-in pilot accepted in #352; do not treat merging that pilot as a production migration.

## Scope and invariants
- Formal asynchronous Core repository ports for all 54 relational source tables. Preserve existing stable IDs, workspace/user scoping, message order, runtime and provider selection, audit, identity, approvals, jobs, deliveries, Butler and mesh facts. Derived FTS objects are rebuilt, not copied. Existing ACP runtime adapters remain compatible; no silent conversion of stored ACP session IDs into Pi conversation IDs. New native Pi work uses PostgreSQL Durable. Separate role and schema ownership; no credential retrieval from chat, no public database listener.
- One authoritative writer, no dual-write or fallback to stale SQLite. Each migration step must be idempotent, deterministic, explicit named-column mapping and checked by streamed per-key hashes/counts/refs. Keep provider/channel credentials and encryption keys in a separately controlled lifecycle; never dump raw secrets into logs or repo. No historical effects replay; active/unknown work is reconciled or blocked explicitly.
- Core colocated with loopback PostgreSQL. Existing Seoul ingress/relay may forward scoped API/Web traffic over an authenticated private link once routing equivalence is verified. Preserve current device/channel connectivity and existing runtime workspace locations; do not move or overwrite agent files implicitly.
- Live cutover requires a fenced maintenance window, validated full-size backup/restore, service startup without GUI login, and verified failover behavior. Existing SQLite stays immutable after cutover and is not a rollback target after new PG writes without a tested reverse reconciliation process.

## Acceptance criteria
1. Each of the 54 relational source tables has an explicit tested mapping, representative real-data shadow import, row/key/hash reconciliation including production schema drift, and independently reviewed domain behavior. Six derived FTS objects rebuilt with search QA. No unresolved rows silently discarded.
2. Actual regular production server entry point runs against PG and supports the existing Web API, ACP and native Pi, Feishu/channel ingress + delivery, approvals, scheduler, automation, Butler, mesh, observability, and memory contracts. Pg pilot entry point is not a substitute. Existing default SQLite behavior remains unchanged until activation.
3. Restart/replay and concurrent ownership tests include unknown/active and legacy delivery states; no duplicated model inference or channel effects. No production effect in shadow staging.
4. Remote-device resume, private ingress, managed memory and proxy/egress paths work with representative approved real tasks. New native Pi sessions persist across Core restarts without SQLite fallback; historical ACP sessions remain accessible or an explicitly reconciled state.
5. PostgreSQL is loopback-only; distinct least-privilege roles deny cross-schema access. No-login boot and independent full-volume off-device backup/restore are demonstrated. Recovery timing and disk headroom recorded.
6. Final frozen source checksum and target comparison verified before one-writer routing switch. Web, configured gateways, health, data totals and error rates verified after startup. Rollback before new PG mutation is rehearsed; after mutation require reverse reconciliation, never blindly activate old SQLite.

## Non-goals
Do not fork Pi Roam, rewrite ACP as a first-class harness, introduce a compatibility SQLite replica pretending to be PG, or publish/ship production credentials and backup contents.
