# Review-hardening implementation plan

Architecture Impact: Required (thread ownership guard, durable quarantine metadata, pre-open storage identity guard). Reuse consolidated #352 worktree. No provider/channel activation, data migration, merge or deployment.

1. Reproduce cross-domain conflict and wrong-target writes using synthetic PG fixtures; add RED tests before changing behavior.
2. Lock thread in schedule creation and bind; reject competing definitions; add v9 blocked reason and quarantine known invalid legacy due entries. Preserve existing receipts and recover local outbox even when activation fails. Test race, legacy poison and unaffected work.
3. Verify expected storage identity before adapter/Harness open; reject legacy SQLite files/sidecars before initializing paired PG. Test wrong-target schema remains empty and data directory unchanged.
4. Update source-linked workflow/operations docs and backup version support; full Node22 verify against fresh isolated PG schemas, exact candidate CI, independent cloud re-review until no P1/P2 remains.

```text
schedule/create ──┐                    ┌─ schedule owner
                 ├─ thread row lock ───┤   exactly one domain
channel/bind ─────┘                    └─ dedicated channel owner
legacy conflict → blocked_reason + next_at=NULL → no Run; other due/Outbox continue
private config + marker → pre-open identity check → PG adapter/Harness
existing SQLite → reject before pair marker / PG initialization
```

Re-review follow-up: add a public admission receipt check on schedule namespace, detect an occupied reserved slot identity under the thread lock and quarantine it. Replace synthetic reserved-name forgery as the rollback test with a scoped failing PG slot insert trigger; prove zero partial admission and cursor mutation, and recovery of local receipt even while the activation fails. Validate architecture with the exact CI-pinned Archify revision as well as local visual QA.

Extend the receipt invariant to queue selection/direct claim for all three reserved namespaces, regression-test orphaned rows remain unclaimed without starving healthy independent threads.
