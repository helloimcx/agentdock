# Managed PG consolidated review hardening

Approved scope: resolve the independent cloud review's two P1s and one P2 on #352, keep production SQLite and channel/PG cutover unchanged. No new user-facing capability. Preserve existing immutable admission and delivery IDs, exact scope, owner/lease fencing and no blind replay.

- P1 schedule/channel exclusion: time-trigger definitions and dedicated channel bindings cannot share the same thread, including disabled definitions. Serialize both provisioning paths on the existing thread row lock; competing requests permit exactly one. Legacy v8 conflicting definitions are durably blocked with a reason and a null due cursor, no new Run; healthy tasks and existing local outbox receipts continue. Keep historical rows and immutable definition digest. Additive Core v9 quarantine metadata, no production migration.
- P1 storage target: Durable startup validates the configured identity against the bound data directory *before* opening the PG adapter/Harness. Wrong target must receive zero DDL or recovery writes. Preserve exclusive owner and SQLite default.
- P2 old data directory: before PG pilot marker or any PG opening, reject existing Core or Durable SQLite state (including sidecars). No silent migration or fallback.

Acceptance: real separate PG clients prove exclusion in both directions and concurrent races, legacy conflict quarantine and healthy dispatch/local receipt, and exact wrong-target no writes; old data files/marker remain unchanged. Full local verify and exact-main CI; independent reviewer re-checks fixes and any remaining blocking findings.

Re-review delta: public Core admission must require a committed slot receipt for reserved `schedule:` request IDs (legitimate exact replays allowed). If a historical conflicting request already occupies a due slot, block that definition durably without touching the existing submission, then allow later healthy definitions to proceed. Unexpected transaction failures still roll back slot, admission and cursor atomically; local outbox recovery runs regardless.

Dispatch invariant: an orphaned reserved namespace submission is not eligible for `nextPending` or `claim`; never execute it as ordinary manual work. Preserve orphan history and thread FIFO pending explicit reconciliation, and allow other threads to dispatch normally.
