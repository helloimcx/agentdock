# Butler uncertain execution blocker (#299)

Date: 2027-01-02. Base revision: `bc40fb41a0ba7ddd0a34b121933a7493a09c54e3` (current PR branch after syncing `origin/main`).

## Architecture delta

The existing owner-scoped Butler delegation projection now reports `blockedReason: execution_uncertain` when the exact worker submission is missing or has an unknown outcome. The delegation remains `waiting_for_user`; Core does not replay the worker operation. If an actionable approval exists for the exact current thread and run, `pending_approval` keeps precedence.

This completes the `execution_uncertain` state already declared by the shared Butler contract. It adds no component, route, storage field, migration, or trust boundary.

## Affected components and data flow

- `apps/daemon/src/butler/butler-observation.ts` maps missing and unknown records for the delegation's exact `runId` to the owner-visible blocker.
- `apps/daemon/src/butler/butler-dispatcher.ts` persists the observation on the existing delegation and carries it through the existing owner notification path.
- `packages/contracts/src/butler.ts` already declares `execution_uncertain` in `ButlerBlockedReason`; the public response shape is unchanged.
- `tests/integration/butler-service.test.ts` covers unknown submissions after restart and unavailable records.

## Compatibility and rationale

`blockedReason` remains optional. Existing clients that ignore it are unaffected; clients that inspect it can now distinguish an uncertain run from an actionable approval, workspace saturation, or an external wait. The uncertain state requires owner resolution and never authorizes automatic retry.

## Evidence and validation

- `apps/daemon/src/butler/butler-observation.ts`: exact-run lookup, missing-record handling, and unknown-outcome mapping.
- `apps/daemon/src/butler/butler-dispatcher.ts`: observed state persistence and owner progress notification.
- `packages/contracts/src/butler.ts`: existing blocker union.
- The new `execution_uncertain` assertions failed before the mapping was added; the focused Butler regression suite passed after the fix.
- The current Butler workflow source and rendered artifacts are refreshed with this state; final Archify and repository verification receipts are recorded with the handler delivery.
