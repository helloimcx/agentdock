# Optional private workspace memory MCP

Base: `2bc810e55b810fa9872f6f4880ae2e5cdc2516c6`.
Architecture impact: Required (optional external process, persistence and trust
boundary); no change to the default Core daemon's responsibilities or ACP schema.

## Changed facts

- Optional external service uses the existing workspace HTTP MCP registration.
  No vendor dependency is added to the Node daemon or Agent adapter. Separate
  deployment and credentials; existing workspace Markdown memory is unchanged.
- `tools/memory-mcp/memory_mcp.py`: every HTTP MCP request requires a bearer;
  a configured SHA-256 token hash fixes the workspace. Scoped search/list and
  ownership checks precede get/update/delete. No cross-workspace sharing in MVP.
- Agent selects concise facts and invokes tools. Mem0 `infer=False`; SDK LLM
  client is disabled; FastEmbed BGE-small-zh runs locally, Qdrant Local owns
  durable active memory. Model download is an explicit preparation step;
  service offline and telemetry disabled. No external LLM key.
- Single serialized worker with bounded wait and no implicit retry. The
  deadline does not cancel an already executing native write. Overlarge
  or slow HTTP bodies are rejected before JSON parsing. Failure is reported
  to the caller, and the plugin does not own Agent Run lifecycle.
- Token revocation requires restarting this external service. Deletion
  removes retrieval access, not forensic erasure. Shared CPU/disk is not
  resource isolation. No automatic context injection or background capture.

## Evidence and verification

Code sources and executable contracts:
[plugin](../../../tools/memory-mcp/memory_mcp.py),
[contract tests](../../../tools/memory-mcp/tests/test_plugin.py),
[real HTTP smoke](../../../tools/memory-mcp/tests/smoke_http.py),
[deploy guide](../../../tools/memory-mcp/README.md),
[spec](../../specs/2027-01-01-private-memory-mcp.md).

- Mac mini real-model test: approximately 91 MB model cache; native Python
  3.12, real FastEmbed + Qdrant Local, no provider API key. Contract tests:
  6 passed; cold offline model startup fails without socket connect. Warm cache
  genuine add/search/update/delete also passed with all socket connect calls
  blocked.
- Tailscale real HTTP smoke from the existing cloud Core host to a temporary
  Mac mini test service: initialize and all six tools, authentication,
  Chinese semantic recall, exact dedupe, cross-scope read/update/delete denial,
  correction and core list. Stopped/restarted the service with the same
  test data: persistence, isolated read, delete and no recall after delete.
  No existing production workspace configuration, real memories, agents or
  network firewall changed. This validates HTTP MCP transport, not a live
  fnos conversation or every Agent adapter.
- Archify provider pinned by the existing CI: L1 and L2 finalize validate,
  deliver, strict check, browser-check passed; light/dark capture succeeded and
  visible main paths inspected. [L1 overview](../system-architecture.html),
  [L2 private memory](../private-memory-mcp.html).
