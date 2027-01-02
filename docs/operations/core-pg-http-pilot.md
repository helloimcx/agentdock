# Run the isolated Core PG HTTP pilot

This service is **not the default AgentDock daemon**. It reuses the public thread REST and SSE contracts but loads only a private Core+Pi PostgreSQL pair. It binds to 127.0.0.1 and a separately selected port. Do not reverse-proxy it, send production Bot traffic to it, or attach a production SQLite data directory.

1. Follow [Core PG execution pilot](core-pg-execution-pilot.md) for dedicated roles/schemas, and retain owner-only PG JSON files.
2. Build with `pnpm build:electron`. Write a separate absolute JSON path, outside the agent workspace, mode 0600. Set `coreFile`, `durableFile`, `userDataPath` to private absolute paths, `port` to 0 (ephemeral) or a free local port, and `token` to a random private bearer token of at least 32 printable characters. Set `config` to a single fixed native Pi Durable workspace: `workspaceId`, `agentType: "pi-durable"`, `command: "unused"`, `args: []`, absolute `workDir`, `model`, provider `env`. Use a synthetic workspace and private provider key; no sandbox, arbitrary MCP or write side effects.
Managed identity mode is also available via [PG identity pilot](core-pg-identity-pilot.md): replace inline config with a workspaceId/keyFile selection.

3. Run `node dist-electron/apps/daemon/src/runtime/pg-http-standalone.js /absolute/private/pilot.json`. Startup prints only the loopback API URL; keep the config and token private.
4. Use `Authorization: Bearer <token>` on all calls. Under `/api/local/v1`, the isolated routes are:

| Method | Route | Notes |
| --- | --- | --- |
| GET | /threads?workspace_id=... | fixed workspace only |
| POST | /threads | workspaceId/title |
| GET | /threads/:id?limit=...&before_seq=... | committed history |
| POST | /threads/:id/messages | content and mandatory stable requestId; committed IDs immediately; 409 if intent differs |
| GET | /threads/:id/runtime-snapshot | revisioned committed facts and current partial |
| GET | /threads/:id/runtime-watch | SSE full snapshots; up to 16 live watches |

The serial poller executes eligible pending submissions, including after restart. An active or unknown predecessor quarantines that thread; other threads remain eligible. Expired running claims are not automatically replayed. Only an operator who has reconciled the original native owner and binding may add `recover: [{threadId, submissionId}]` to the private startup config; failed eligibility blocks startup. Remove the recovery instruction after use. Unknown outcomes require further reconciliation rather than automatic retry.

This service has no approval/delivery mutation, production scheduling, provider management, cost, or other production routes. A separate explicitly enabled [local scheduling pilot](core-pg-scheduler-pilot.md) adds time activation and scoped read-only Automation routes. Core PG v2 exposes read-only approval and delivery facts with approvals non-actionable; see [effects pilot](core-pg-effects-pilot.md). Usage is not tracked (zero); it does not imply production usage is zero. No SQLite fallback. SIGTERM stops accepting new work and attempts graceful closure; a hard interruption may leave a lease requiring explicit reconciliation. Before production, integrate all required domain ports, validate coordinated restore and headless startup, then execute a separately approved cutover.
