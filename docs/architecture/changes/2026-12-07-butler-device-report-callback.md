# Butler Device Report Callback

- **Base revision:** `95a09fdb856a9f72840449b9854b00db12210f95` (`origin/main` fetched for Issue #301).
- **Architecture Impact:** Required. Adds a public local HTTP callback route, durable bearer-capability ownership, and a device-process-to-Core report path that can outlive one ACP run.
- **Affected components:** Butler service/store, ACP environment construction, remote Mesh Shell relay and node child environment, Core runtime route registry, Butler skill and architecture provider assets.

## Semantic delta

Each Core Butler worker operation receives a random opaque callback token. SQLite stores only its SHA-256 digest and the exact task, delegation, operation, thread, and expiry. The worker may submit a validated checkpoint or final report through `POST /api/local/v1/butler/report` after its ACP run ends. For remote Mesh shell execution, Core attaches the token and Core API base to the single authenticated execution envelope, the node provides them only to that child process, and the Core Mesh execution history deliberately omits them. The callback body has no ownership selectors; Core resolves identity from the token and rejects it when expired, cancelled, closed, or no longer the delegation's current operation. Identical report request IDs remain idempotent; conflicting payloads are rejected. Reports remain untrusted claims and require ordinary Butler review/acceptance.

The expiry is bounded by the existing Butler tracking policy deadline (or the existing seven-day default) and a persisted check deadline when one is already set. The implementation does not create a general async-job protocol or authorize worker task creation, recipient choice, ownership changes, or acceptance.

## Rationale and compatibility

Issue #301 identifies that device background processes cannot invoke the host-provided `lac` command after the ACP run exits. The new callback route provides its requested HTTP option while preserving the existing in-run `/butler/agent` capability path. Existing CLI reports automatically use the callback when that environment token is present; channel transport and management routes are unchanged. Remote Mesh LAC context forwards the trusted callback token and rejects runtime overrides.

The token is a bearer credential within the existing same-user Core HTTP trust boundary. It is not an OS sandbox against arbitrary shell or raw local HTTP access. This distinction is documented in the Butler architecture and skill.

## Evidence

- Token issuance, SHA-256 persistence, expiry, and active-operation validation: `apps/daemon/src/acp/store/butler-store.ts`.
- Trusted process environment and remote Mesh context: `apps/daemon/src/acp/local-core-acp-session-coordinator.ts`, `apps/daemon/src/execution/remote-mesh/agentdock-mesh-shell.ts`, `apps/daemon/src/mesh/mesh-gateway.ts`, `apps/daemon/src/mesh/node-capabilities.ts`.
- Callback route and report validation/settlement: `apps/daemon/src/runtime/butler-routes.ts`, `apps/daemon/src/runtime/handlers/butler-handler.ts`, `apps/daemon/src/butler/butler-service.ts`, `apps/daemon/src/butler/butler-dispatcher.ts`.
- User guidance: `apps/daemon/src/skills/builtin/butler/SKILL.md`.
- Regression evidence: `tests/integration/butler-http.test.ts`, `tests/integration/mesh.test.ts`, `tests/electron/lac-cli-butler.test.ts`, `tests/electron/remote-lac-control.test.ts`, `tests/electron/workspace-task-store.test.ts`.

## Provider artifacts and validation

- Active provider: Archify (`docs/architecture/diagram-provider.yaml`).
- Updated sources: `docs/architecture/system-architecture.json`, `docs/architecture/butler-orchestration.workflow.json`.
- Updated remote-shell workflow source: `docs/architecture/remote-lac-control.workflow.json`.
- Interactive and dual-theme static artifacts are regenerated from those sources.
- Focused callback/Mesh regression suite: 27 tests passed. Architecture validation: `node scripts/lint-architecture.mjs` passed all 12 provider specs; no gate is weakened.
- The bound Control Plane execution runs the full configured `pnpm verify` on the committed revision before report and publish; its result and log digest are retained by that execution.
