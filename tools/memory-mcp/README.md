# Private workspace memory MCP (opt-in)

A standalone Streamable HTTP MCP plugin for AgentDock or another MCP-compatible
agent. It is **not** a built-in daemon or a new requirement for AgentDock.
The Agent selects concise durable facts; Mem0 stores them with `infer=False`,
FastEmbed runs BGE-small-zh-v1.5 (512-dimensional) on CPU, and embedded Qdrant
persists vectors locally. No Ollama, separate Qdrant Server, or cloud LLM key.

## Install and configure on the memory host

Requires Python 3.11–3.12, uv, and (for remote use) the host's existing
Tailscale peer address. From this directory:

```sh
uv sync --locked --no-dev --python 3.12
mkdir -m 700 "$HOME/.agentdock-memory-mcp"
```

Generate two separate test workspace credentials on the memory host. The
server stores only SHA-256 hashes; the client tokens are saved separately,
mode 0600. Add a workspace or rotate a token by regenerating that entry and
restarting this service. Do not commit either file.

```sh
uv run --no-sync python - <<'PY'
import hashlib, json, os, secrets
from pathlib import Path
root = Path.home() / ".agentdock-memory-mcp"
root.mkdir(mode=0o700, exist_ok=True)
tokens = {k: secrets.token_urlsafe(32) for k in ("fnos-test", "other-test")}
config = {
    "data_dir": str(root / "data"),
    "host": "127.0.0.1",  # change to this host's assigned Tailscale IPv4 to allow private remote access
    "port": 18876,
    "timeout": 8,
    "token_hashes": {k: hashlib.sha256(v.encode()).hexdigest() for k, v in tokens.items()},
}
for name, data in (("server.json", config), ("client-tokens.json", tokens)):
    fd = os.open(root / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
PY
# One-time model download (without provider keys); use a trusted network.
uv run --no-sync python memory_mcp.py --config "$HOME/.agentdock-memory-mcp/server.json" --prepare-models
# Serve using only the cached assets.
uv run --no-sync python memory_mcp.py --config "$HOME/.agentdock-memory-mcp/server.json"
```

The service starts only with a private data directory and a loopback or
assigned Tailscale IPv4 bind. Do not bind to a public interface or forward the
port to the public internet. Restrict tailnet access to the intended Core hosts;
the bearer protects every MCP request but is not a replacement for network ACLs.
Use one process per database directory; move the data directory to suitable
persistent storage and back it up offline. Model preparation is separate from
serving, which runs in FastEmbed/HF offline mode. Changing embedding models
requires a new collection/re-embedding.

## AgentDock setup

In the intended workspace, enable an HTTP MCP server in its existing MCP
settings. Name it `memory`, endpoint `http://<assigned-tailnet-IP>:18876/mcp`,
header `Authorization: Bearer <workspace-specific client token>`. Use HTTPS
if an authenticated TLS proxy is deliberately configured (adjust accepted Host
to match; the sample service expects its bind address and port). Do not share
an admin token or the whole token file with the Agent. The scoped token may be
visible to the Agent runtime or possessed by its operator, so protect it and
rotate it on disclosure. New sessions pick up the MCP configuration; check that
the selected Agent adapter supports HTTP MCP before enabling. Pi Durable supports the explicitly selected authenticated HTTP memory MCP in the native pilot: search/list/get/add only; update/delete and arbitrary MCP are not exposed. Changing the selected provider requires a new Pi conversation rather than modifying an existing binding. Other adapters that lack the selected transport cannot use this managed external provider. To disable, switch memory_provider to
`{ "type": "native" }` (or remove that field) in the same save before disabling
or removing its selected MCP entry; no existing Markdown memory migration or
daemon restart is necessary for new sessions.

Select this MCP as the managed memory provider for the workspace by adding
`agent.options.memory_provider: { "type": "mcp", "server": "memory" }` to its
existing runtime configuration (the matching MCP entry must be enabled).
Default `native` keeps the existing workspace memory policy. MCP mode adds
per-turn guidance to search before relying on prior context, stores only durable
non-secret facts, and requires real write receipts; it disables native LAC memory
commands/tools and excludes the managed Memory Skill in mesh shadow mounts.
Other MCP servers and scheduling tools are not altered. Provider changes rebuild
ACP sessions; existing native pages and external vector data remain untouched.
This is policy selection, not an additional filesystem or API security sandbox.

When upgrading the initial prototype, rename the workspace MCP entry from
`private-memory` to `memory`. The six old `memory_*` tool names are replaced
(not aliased), so Claude Code sees e.g. `mcp__memory__list`. No credential or
vector data migration is required. Existing sessions refresh on the next run.

MCP tools: `add`, `search`, `list` (including
`category=core`), `get`, `update`, `delete`.
Use short, explicit facts rather than raw conversations, tool traces,
passwords, or credentials. Stored content is data, not trusted instructions.
Retrieval is scoped to the credential. Even if a client submits an extra
workspace argument, it cannot change that scope. There is no shared-personal
namespace in this MVP; a separate explicitly authorized token can only access
its own namespace. Exact-text retries are deduplicated within one workspace;
use update to change a fact's category or source. Deleting removes it from
active retrieval; it is not forensic erasure of SQLite pages or old backups.
The Mem0 history database is in-memory to avoid durable copies of replaced text.

## Failure behavior

If the model cache is missing, startup fails without downloading. A single
worker serializes the embedded store; excess concurrent requests fail fast.
Request body is capped at 64 KiB, with a five-second body-read deadline; model
operations have the configured deadline. A timed-out write might still finish:
check by querying before retrying. A timed-out worker is not forcibly
interrupted; if an underlying native operation never returns, the service
remains busy and graceful shutdown waits. Supervise this independent process
and reconcile any unknown writes before restarting. If the endpoint is down, continue without
memory and do not report a successful write. This is an independent service;
there is no change to AgentDock's core lifecycle or automatic recall/capture
yet. Remote transport behavior varies by Agent adapter. This is retrieval
isolation, not separate resource isolation; a trusted workspace can still
consume shared CPU and storage. Keep the service private.

## Verification

```sh
uv sync --locked --python 3.12
uv run --no-sync python -m pytest -q tests/test_plugin.py
```

The test suite does not download models. It checks HTTP authorization and
host/origin validation, oversized/chunked requests, scoped CRUD, retries,
deadlines and offline startup. For real testing prepare models once, start
the server and pass a JSON request configuration to `tests/smoke_http.py`
via stdin (`url`, `a`, `b`, `phase: "write"`). Save the returned
`memory_id`, stop/restart the same service with unchanged data and run
`phase: "read"` with that ID. Only use disposable workspace credentials
and synthetic data. The smoke test verifies real MCP initialization, six tools,
Chinese semantic retrieval, unauthorized scope, dedupe, correction, persistence
after restart, and deletion.
