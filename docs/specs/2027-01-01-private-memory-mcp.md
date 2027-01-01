# Spec: optional private memory MCP plugin

Approved 2027-01-01: separate, opt-in MCP service on Mac mini, with Mem0 OSS SDK
`infer=False`, FastEmbed BGE-small-zh-v1.5 (512 dimensions), and persistent
Qdrant Local. AgentDock's existing workspace MCP registry is the integration
point; the daemon, file-based workspace memory, channel visibility and Run
persistence remain unchanged. No automatic capture/recall hooks in this MVP.

- A workspace-bound, independently revocable bearer authenticates every request.
  The server derives scope from the credential, never from a caller argument.
  Lookup, search, list, update and deletion all enforce the same scope; unrelated
  workspaces and unauthenticated clients cannot access the record.
- Tools: add a concise fact (explicit agent-selected content), list core or
  relevant facts, semantic search, get, update and delete. An exact retry of
  the same fact returns the same ID; metadata and scope cannot be overridden.
- No cloud LLM or provider API key; never run Mem0 inference. Model download
  may contact its distribution source only during installation; telemetry off.
- One service process with a serialized model/store worker, bounded input,
  bounded concurrent work, and deadline. Timeout is a potentially unknown
  write outcome, never silently retried. An offline plugin does not terminate
  the Agent; initial client validation is via a non-production test workspace.
- Default listen on loopback. A non-loopback listener must be an explicit
  Tailscale IPv4 address with explicit Host allowlist and bearer authorization.
  No public listener, no global network or firewall changes.
- Existing memories and production bot configuration untouched; test with
  synthetic workspaces and isolated data before opting in to real fnos.
- Acceptance: real Streamable HTTP MCP calls add/search/get/update/delete;
  dedupe, invalid auth, wrong workspace, hostile host/origin, persistent
  restart, inference disabled, bounded deadline, genuine BGE model. Demonstrate
  Tailscale access from Core host; if not reachable, keep local-only and report.
