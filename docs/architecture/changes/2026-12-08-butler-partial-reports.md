# Butler itemized partial reports and acceptance (#300)

Date: 2026-12-08. Base revision: `95a09fdb856a9f72840449b9854b00db12210f95`. Implementation revision: `7461ca336eacdb97403690ff7404f15229f65058`.

## Architecture delta

Butler Core reports now carry optional keyed item results and structured completion-criterion results. A final `partial` report enters the existing review lifecycle. The manager can accept selected `done` or `skipped` item keys against the exact report version; other items remain on the delegation for follow-up. Accepted keys cannot be rewritten by later worker reports. The existing owner-scoped task flow, run-scoped worker capability, Butler SQLite ownership, and ACP execution boundary remain unchanged.

## Affected components and data flow

- `packages/contracts/src/butler.ts`: adds optional task criteria, report items/results, accepted keys, and pending item records.
- `apps/daemon/src/runtime/handlers/butler-handler.ts`: accepts structured completion criteria at task creation.
- `apps/daemon/src/acp/store/butler-store.ts`: persists criteria and delegation item state in the existing JSON data columns; no SQLite migration is introduced.
- `apps/daemon/src/butler/butler-service.ts`: validates item/criterion payloads, binds reports to the live run as before, enforces exact report-version acceptance, and preserves pending items across follow-up turns.
- `apps/daemon/src/butler/butler-dispatcher.ts`: settles `partial` into the existing review state, merges item updates without clearing accepted keys, and includes pending items in follow-up context.
- `apps/daemon/src/cli/butler-cli-handlers.ts`: adds criteria/report item flags, `accept --items`, and a human-readable `info` progress summary.

## Compatibility and boundary effects

All contract additions are optional and remain inside existing Butler Task/Delegation/Operation JSON records. Existing reports without items continue to use whole-delegation `succeeded` acceptance. There is no new service, database, trust boundary, external integration, or dependency direction. Only existing capability-authorized Core workers can submit reports; local owner checks still gate management operations.

## Repository evidence

- Task create route and optional criteria input: `apps/daemon/src/runtime/handlers/butler-handler.ts:50-66`.
- JSON persistence of Task criteria and delegation records: `apps/daemon/src/acp/store/butler-store.ts:184-215`.
- Report validation and active operation binding: `apps/daemon/src/butler/butler-service.ts:486-502`, `601-651`.
- Versioned item acceptance and unresolved-item retention: `apps/daemon/src/butler/butler-service.ts:287-326`.
- Core worker instruction and pending follow-up context: `apps/daemon/src/butler/butler-dispatcher.ts:298-326`, `466-481`.
- Report settlement and pending-item merge: `apps/daemon/src/butler/butler-dispatcher.ts:885-921`.

## Provider and validation

- Active provider: Archify; updated source: `docs/architecture/butler-orchestration.workflow.json`.
- Architecture facts, matrix overview, README diagram, and generated HTML/theme artifacts are synchronized in this revision.
- Focused Butler service and CLI tests: `[PASS]` 65 tests, 0 failures.
- Typecheck and BDD typecheck: `[PASS]`.
- `pnpm lint:arch`: `[PASS]` 12 architecture specifications, 0 failures.
- Control Plane `pnpm verify`: `[PASS]` on final commit `10b1a952a6e12729f0fa3098ef02f7f7fa53507e` (log SHA-256 `522a2c58544231db28a477634a8a4793ad4922624143edb5f4f3e4859ac9a512`). The final record-only commit is reverified before publication.
- Archify workflow validation, delivery, strict check and browser-check: `[PASS]` in `docs/architecture/butler-orchestration.review-5/`. A sandboxed Chrome pipe EOF was resolved by running the local browser check with process permission. `visual-check` passed in `docs/architecture/butler-orchestration.visual-check.issue300-final2/`; light/dark 2048×1320 captures were visually inspected and published to the stable PNG paths.
