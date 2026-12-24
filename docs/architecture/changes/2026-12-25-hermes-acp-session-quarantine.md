# Hermes ACP diagnostic session quarantine

## Change

- **Base revision:** `f491fcaaedbffa4ace699242b47ad5263c530c0e` (PR #328 head before this review repair).
- **Implementation revision:** `98f8cb7c6728eb1ab33b77d322b04353c416067c`.
- **Architecture impact:** Required. A recognized Hermes terminal provider diagnostic now closes the current ACP child session before the next prompt can reuse it; the stdio transport also bounds diagnostic buffering while retaining classifier evidence.
- **Affected components:** Hermes ACP behavior, ACP stdio transport, the per-thread ACP session coordinator, and the existing failed run/submission path.
- **Boundaries:** The existing local child process, ACP stdio protocol, run/submission stores, and failed-run reply path retain ownership. No process, trust, deployment, storage, or public protocol boundary was added or moved.

## Current behavior and evidence

The ACP transport retains at most 8192 characters for an unterminated stderr line, preserving its prefix and tail around a truncation marker. This keeps an early Hermes HTTP status available to the classifier without retaining an unbounded line. Only Hermes's explicit non-retryable HTTP 400/402 diagnostic is suppressed and mapped to the existing prompt error.

When a prompt is pending, a classified terminal diagnostic closes the ACP session, rejects pending requests, and sends `SIGTERM` to the child. The stdout handler ignores data from a closed session. `LocalCoreAcpSessionCoordinator.ensureSession` replaces a closed session before the next prompt, so a late `session/update` from the failed child cannot be attributed to the next run. Unmatched stderr continues through the existing log path, and other runtimes do not opt into the Hermes classifier.

Code evidence: [`local-core-acp-transport.ts`](../../../apps/daemon/src/acp/local-core-acp-transport.ts#L12), [`local-core-acp-backend.ts`](../../../apps/daemon/src/acp/local-core-acp-backend.ts#L108), [`local-core-acp-session-coordinator.ts`](../../../apps/daemon/src/acp/local-core-acp-session-coordinator.ts#L308), and [`hermes-nonretryable-error.test.ts`](../../../tests/integration/hermes-nonretryable-error.test.ts#L141).

The TDD regressions cover a long diagnostic split across stderr chunks and a delayed tool update racing a second queued prompt. Both failed before the implementation and pass with the session quarantine and bounded buffer.

## Compatibility and limits

The mapping still applies only to Hermes's explicit non-retryable HTTP 400/402 diagnostic. Unmatched stderr, other HTTP statuses, other runtimes, and the public ACP envelope keep their existing behavior. A provider failure retires only the affected child session; a later prompt uses the ordinary session creation path.

## Architecture provider artifacts

- Updated the L1 system relationship and L2 ACP sequence source to show terminal diagnostic handling and session quarantine.
- Updated the L1 system and L2 ACP sequence interactive HTML and light/dark/default static outputs through the active Archify provider. Stable 1440×900 static files come from the official Archify browser captures.
- Updated [`docs/architecture.md`](../../architecture.md), [`acp-protocol.md`](../acp-protocol.md), [`overview.md`](../overview.md), and the managed README diagram block.
- L1 Archify finalize and browser-check: [`finalize summary`](../system-architecture.review-2026-12-25/review-3/system-architecture.finalize-summary.json) and [`visual capture receipt`](../system-architecture.review-2026-12-25/visual-check-before-layout/system-architecture.visual-check.json).
- L2 ACP finalize and browser-check: [`finalize summary`](../acp-session-flow.review-2026-12-25/acp-session-flow.finalize-summary.json) and [`visual capture receipt`](../acp-session-flow.review-2026-12-25/visual-check/acp-session-flow.visual-check.json).
- L1 Archify source comparison: [`checked delta receipt`](2026-12-25-hermes-acp-session-quarantine.compare.json) and [`comparison artifact`](2026-12-25-hermes-acp-session-quarantine.compare.html); it records the Hermes relationship-label change and pinned base/head revisions.
- The L1 finalizer still recommends one crossover and one four-bend detour near `kernel`. A bounded node-position repair introduced label overlaps, so the prior valid placement was restored; the record does not claim a crossover-free visual review.

## Validation

- Focused Hermes regression: **PASS** (4/4; both new regression cases first reproduced failures on the pre-fix code).
- Archify L1 and L2 validation, delivery, strict artifact check, and browser-check: **PASS** (9 showcase checks per diagram; 0 diagnostics).
- `pnpm lint:arch`: **PASS** (12 typed specifications, 0 failures).
