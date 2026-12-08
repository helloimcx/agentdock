# Butler execution observation and watch updates (#299)

Date: 2026-12-09. Base revision: `95a09fdb856a9f72840449b9854b00db12210f95`. Implementation commit: `7a38dfe91232f7b2166bb0ca1ef025505f01ffcf`.

## Architecture delta

The existing owner-scoped Butler task response now carries the remaining execution-observation details for `lac butler info`: the latest worker `report.progress`, checkpoint outcome/summary with a Core-owned observation timestamp, and structured metadata for actionable approvals on the exact current thread/run. The shared contract remains additive. Checkpoint JSON written before this change can lack `observedAt`, so the field is optional for legacy records; newly accepted checkpoints receive the timestamp when Core persists them.

The existing read-only `watch` command may now update instructions and interval while a delegation is `waiting_external`, provided it still has a stable external reference. Core recalculates `nextCheckAt` and keeps the current check budget and deadline. The update does not create a new worker operation or repeat the external side effect.

## Affected components and data flow

- `apps/daemon/src/butler/butler-service.ts`: Capability-bound checkpoint/final report handling persists progress; `watchDelegation` validates and updates the persisted read-only check plan.
- `apps/daemon/src/butler/butler-observation.ts`: Reads approval metadata from the existing Security Store only after the execution snapshot identifies an actionable permission for the delegation's exact `threadId + runId`.
- `apps/daemon/src/acp/store/butler-store.ts`: Stores the additive delegation fields in the existing JSON record; no SQLite schema migration is needed.
- `packages/contracts/src/butler.ts`: Adds optional `lastProgress` and the checkpoint observation timestamp shape to the Butler delegation contract.
- `apps/daemon/src/cli/butler-cli-handlers.ts` and the owner task REST route keep returning the existing Butler task response; no new route or process boundary is introduced.

## Compatibility and rationale

All response additions are optional. Existing persisted tasks and older clients remain readable. Approval data continues to be owned by the Security Store and is projected only for the current actionable execution; the Butler record does not duplicate approval lifecycle state. Updating a watch changes scheduling metadata for the same external operation and retains its existing bounded budget/deadline.

## Evidence

- Checkpoint and final report persistence: `apps/daemon/src/butler/butler-service.ts:478-501`.
- Watch eligibility and retained budget/deadline: `apps/daemon/src/butler/butler-service.ts:658-683`.
- Exact run/thread approval projection: `apps/daemon/src/butler/butler-observation.ts:15-26,45-52`.
- Delegation JSON persistence: `apps/daemon/src/acp/store/butler-store.ts:300-306`.
- Owner-scoped response and agent `info` path: `apps/daemon/src/butler/butler-service.ts:186-191,393-401`.
- Architecture provider: [Butler workflow source](../butler-orchestration.workflow.json), pinned to the implementation commit; [interactive workflow](../butler-orchestration.html) and dual-theme static images are refreshed.
- Archify `finalize workflow`: validate, delivery, strict check, and browser check passed. Archify workflow comparison is `[N/A]`; the active compare command supports Architecture specs, not Workflow specs.
- Archify `visual-check`: automated light/dark capture, containment, readability, Viewer Chrome, theme-state, and capture checks passed. The 2048×1320 light/dark captures were inspected and installed as the stable workflow images.
- `tests/integration/butler-service.test.ts`: 52/52 passed; `tsc -p tsconfig.json --noEmit` passed; `node scripts/lint-architecture.mjs` passed all 12 typed specs.
- Control Plane `pnpm verify`: passed on the complete implementation/docs/ledger tree at `799ed6ffa9713d77b96c20b3ca8f8c73a90b7e11` (log SHA-256 `4f0021352798a0e91862655acc2101a2c846b94467783a58fcac2596d27169d6`). The follow-up commit changes only this verification record; handler protocol requires and will retain a fresh final-HEAD verification receipt before report.
- Open-Issue ledger: 81 separate rows; `check_ledger.py --expect 81` passed.
