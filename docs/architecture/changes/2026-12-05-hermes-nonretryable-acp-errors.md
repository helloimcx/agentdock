# Hermes non-retryable ACP provider errors

## Change

- **Base revision:** `95a09fdb856a9f72840449b9854b00db12210f95` (`origin/main`).
- **Implementation revision:** `c88dcb19b28f3549e5d78b62090d48d42258f2d7`.
- **Architecture impact:** Required. Hermes child stderr now supplies a bounded diagnostic input to its active ACP prompt; a recognized failure changes the existing run/submission outcome and user-visible reply.
- **Affected components:** Hermes ACP behavior, ACP stdio transport, `LocalCoreAcpBackend`, and the existing run/submission/error event path.
- **Boundaries:** No component, process, trust, deployment, storage, or public protocol boundary was added or moved. The existing ACP stdio process and failed-run path retain ownership.

## Current behavior and evidence

`LocalCoreAcpTransport` frames child stderr and delegates it to the selected runtime behavior. Hermes recognizes only its explicit `Non-retryable client error` HTTP 400/402 form, suppresses the original stderr, and returns a bounded error summary. The transport rejects the pending `session/prompt`; `LocalCoreAcpBackend.handleRunFailure` records the run and submission as failed, emits `run.failed` and `localcore.error`, appends a readable assistant error, and sends the safe summary through the existing bridge. Other runtimes do not opt into this classifier.

The previous failure happened when Hermes ended the prompt without a current answer after tool activity or restored history: output heuristics treated the tool activity as handled and completed the run. The regression fixture now reproduces this with a prior assistant message, an ACP tool call, a synthetic HTTP 402 stderr diagnostic, and a normal prompt result. It asserts failed run/submission state, a non-retryable `run.failed` error, a channel bridge reply, and absence of raw log text or a fixture credential from emitted output.

Code evidence: [`agents/hermes/behavior.ts`](../../apps/daemon/src/agents/hermes/behavior.ts), [`local-core-acp-transport.ts`](../../apps/daemon/src/acp/local-core-acp-transport.ts), [`local-core-acp-backend.ts`](../../apps/daemon/src/acp/local-core-acp-backend.ts), and [`hermes-nonretryable-error.test.ts`](../../tests/integration/hermes-nonretryable-error.test.ts).

## Compatibility and limits

Only exact non-retryable HTTP 400 and 402 diagnostics from Hermes trigger this behavior. HTTP statuses outside this mapping, unrecognized Hermes stderr, ACP JSON-RPC failures, and other runtimes keep their existing handling. User-facing text contains the status and an actionable summary; it does not copy provider text, original logs, or credentials.

## Architecture provider artifacts

- Updated the L1 system source and its HTML / light / dark / default PNG artifacts to show the Hermes stderr-to-ACP failure edge.
- Updated the L2 ACP sequence source and its HTML / light / dark / default PNG artifacts to show the conditional diagnostic and failed-run reply.
- Updated `docs/architecture.md`, `docs/architecture/acp-protocol.md`, `docs/architecture/overview.md`, and the managed README diagram block.
- Archify compare receipt: [`2026-12-05-hermes-nonretryable-acp-errors.compare.json`](2026-12-05-hermes-nonretryable-acp-errors.compare.json); it reports one added L1 relationship and evidence updates to the existing ACP/agent components.
- Final provider receipts: [L1 system diagram](../system-architecture.review-3/system-architecture.finalize-summary.json) and [L2 ACP sequence](../acp-session-flow.review-2/acp-session-flow.finalize-summary.json). Automated captures used for the static images are retained with the [system diagram](../system-architecture.review-2/visual-check/system-architecture.visual-check.json) and [ACP sequence](../acp-session-flow.review-2/visual-check/acp-session-flow.visual-check.json).
- Archify validation passed for both diagrams, including browser-check. The L1 receipt retains two route-crossing recommendations after its one permitted position-only review attempt; automated delivery is valid, and this record does not claim a crossover-free visual review.

## Validation

- Focused Hermes regression: **PASS** (2/2).
- TypeScript typecheck: **PASS**.
- Architecture lint: **PASS** (`node scripts/lint-architecture.mjs`, 12 typed specifications passed, 0 failures).
- Full repository verification is run by the bound Control Plane execution on the final local commit; its verification evidence is authoritative for the remaining project gates.
