# Butler queue visibility and priority (#298)

Date: 2026-12-14. Base revision: `95a09fdb856a9f72840449b9854b00db12210f95` (`origin/main`). Implementation branch: `fix/momo/issue-298-handler`.

## Architecture delta

Butler's existing workspace concurrency limit and queue reason remain in place. This change completes queue observability and lets a caller prioritize work that is still waiting for capacity.

- `ButlerAssignmentInput.priority` is an optional integer from 0 through 100. Higher values are dispatched first among ready queued work. The dispatcher does not interrupt an already-running task.
- `ButlerDelegation` persists the priority and `queuedSince` in its existing SQLite JSON record. Existing records remain valid; no table migration is needed.
- Owner-scoped task reads dynamically project `blockingDelegationId` and one-based `queuePosition` for delegations waiting on workspace capacity. The blocker is exposed only when an active submission maps to a Butler delegation owned by the same conversation; other active submissions can still consume capacity without leaking another owner's delegation ID.
- The `lac butler delegate --priority <0-100>` option carries the same field through the existing Butler task API. Existing callers that omit it retain FIFO tie-breaking by queue time.

## Affected components and flow

- `apps/daemon/src/cli/butler-cli-handlers.ts` parses the bounded priority option.
- `packages/contracts/src/butler.ts` adds optional priority and queue metadata fields.
- `apps/daemon/src/acp/store/butler-store.ts` persists priority and queue start time inside the current delegation record.
- `apps/daemon/src/butler/butler-service.ts` orders task sweeps by pending priority and projects current queue status in owner-scoped reads.
- `apps/daemon/src/butler/butler-dispatcher.ts` orders a task's ready delegations by priority and clears queue-only metadata when dispatch begins.
- `tests/integration/butler-service.test.ts` and `tests/electron/lac-cli-butler.test.ts` cover queue diagnostics, ordering, and CLI forwarding.

The data remains owned by the daemon's Butler store. No new process, network boundary, or component is introduced. The provider-neutral architecture facts, Butler orchestration workflow source, overview matrix, and README architecture block describe the queue metadata flow.

## Compatibility and safety

All new contract fields are optional. Existing requests default to priority 0. Priority is advisory among work not yet dispatched: it does not preempt active runs or bypass declared dependencies, workspace concurrency limits, per-thread serialization, owner authorization, or execution permissions.

## Validation

- `tests/integration/butler-service.test.ts`: 53/53 passed.
- `tests/electron/lac-cli-butler.test.ts`: 12/12 passed.
- `pnpm lint:arch`: 12 typed specifications passed; one initial sublabel-width failure was repaired before export.
- Archify workflow delivery: validation, delivery, provenance check, automated browser check, and light/dark capture passed for the current workflow artifact.
- Control Plane full `pnpm verify`: `[PASS]` on the final committed source.
