# Core PG time-trigger and owner pilot

Core v3 adds two tables under the existing migration lock to the same dedicated PG Core schema: immutable time-trigger definitions with a durable cursor, and evaluation slots with separate Owner Run and Core Run identities. v2 fixture rows remain intact. No production SQLite migration or production scheduler is enabled.

Provision only synthetic definitions using the trusted internal `PgScheduleStore.create({id,threadId,ownerKind,boundary,definition})` entry with a `PgExecutionStore` or the paired `PgPiExecutionPilot.store`. The boundary is `pilotBoundary(config)`; thread and workspace must match. The definition uses the existing AutomationCreateInput contract:

- `activation`: once (ISO timestamp), interval (>= 1 second), or cron (5 fields, explicit IANA timezone, existing trigger engine).
- `condition: {kind:"always"}`, action agent-prompt with literal promptTemplate, same-thread, direct workflow; `policies.concurrency:"skip-if-running"`, bounded nonnegative cooldown milliseconds.
- `delivery: {platform:"local",route:{type:"local",channelId:"fixture"}}`. No external channel, provider-event, script, expression or side-thread support. Stable definition ID is immutable; conflicting replay fails closed. No edit/delete HTTP mutation yet.

Run the [isolated PG HTTP service](core-pg-http-pilot.md) with private startup config `enableSchedulePilot:true`. Default false prevents both due polling and dispatch of already-admitted scheduled work. Polling uses the database clock, row-level lock with SKIP LOCKED, consumes the latest missed due slot and advances the next cursor. One-time activations are consumed once. A running/pending/unknown earlier owner or cooldown records a skipped evaluation, no new Run. Activation, distinct evaluation/owner, cursor, destination, stable Core submission and user message are one transaction. An exact final result and its local Outbox commit together. Local delivery uses the existing fenced attempt service and a local confirmation only. Expired sending becomes unknown; no blind resend.

With the loopback bearer, existing GET /automations?workspace_id=... and /automations/:id, /evaluations, /runs, /deliveries (workspace query mandatory) return scoped projections. Actual owner and delivery states are derived from Core and Outbox, not mirrored. No POST/check or mutation route, no actual bot or permission execution.

For the test suite provide fresh dedicated Core and Durable private PG configs via AGENTDOCK_TEST_SCHEDULE_PG_CONFIG_FILE and AGENTDOCK_TEST_SCHEDULE_DURABLE_PG_CONFIG_FILE. The first test seeds v2 before migrating to v3, so use a new fixture schema for each run. Keep all provider credentials outside workspace and git. Production cutover still requires migration of actual data/remaining domains, external channel and genuine approval integration, backup/restore and headless restart validation.

## v9 cross-domain hardening

Schedule creation and dedicated channel binding take the same thread row lock and reject any conflicting definition (even a disabled schedule) or binding. Existing v8 conflicting definitions are retained but, when due, atomically marked `health: blocked` with `blockedReason` and a null due cursor; no Core run/owner is created and no automatic retry occurs. Other healthy definitions can run on subsequent polls. The local outbox recovery step still runs when activation throws, so existing committed receipts are not stranded by an unrelated admission failure. The v9 migration only adds the nullable blocked reason and consistency constraint; old slot IDs, cursors and history are otherwise preserved. Do not re-enable a blocked definition by manually editing storage; repair/re-provision through an explicitly supported operation.
