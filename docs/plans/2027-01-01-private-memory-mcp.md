# Plan: private memory MCP

1. Isolate checkout; lock Python dependencies under tools/memory-mcp.
2. RED contracts for scoped CRUD, dedupe, bounded worker and HTTP authorization.
3. Implement Mem0 adapter (in-process FastEmbed / Qdrant Local); forbid LLM use.
4. Implement stateless Streamable HTTP MCP with workspace-token configuration,
   safe default listener, deadline handling and startup/shutdown. Document the
   existing workspace MCP configuration and locally generated credentials.
5. Run contract and genuine-model integration, fresh-process persistence, and
   authenticated requests through the existing Tailscale network; only synthetic
   data. Add standalone CI gate. Update architecture facts/diagram index.
6. Review diff, run quality checks, create PR; production config changes only
   after verified rollout. No auto-merge/public release.
