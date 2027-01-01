# Workspace memory provider selection

Base `7639ed6`. Architecture impact: Required; no change to native memory storage or plugin protocol.

```mermaid
flowchart LR
  workspace[Workspace provider config] --> validation[Named enabled MCP validation]
  validation --> policy[Turn instructions + managed skill exclusion]
  validation --> context[Trusted env + session fingerprint]
  context --> lac[LAC native memory gate; other domains remain]
  policy --> memory[Selected memory MCP]
```

- `workspace-memory-provider.ts` resolves native default, rejects malformed or unavailable external selections, and derives trusted env and a secret-safe selected-server fingerprint.
- Save and routing use the same validation. External selection removes native LAC memory discovery and rejects direct CLI/tool execution in managed agent context; manual admin/native REST interfaces and old data are preserved.
- The ACP coordinator refuses stale persisted session identities on provider/server changes or keyless legacy external launch. Local/mesh context binds the provider after caller overrides; managed mesh shadow mount metadata carries the exclusion across refresh.
- Other scheduler/monitor/automation tools and arbitrary MCP servers retain their existing registration. The policy is not physical isolation; user-authored files or arbitrary API calls are outside this managed-tool selection.
- See [spec](../../specs/2027-01-01-workspace-memory-provider.md) and [plan](../../plans/2027-01-01-workspace-memory-provider.md).

## Verification

- `pnpm verify` in isolated Mac mini worktree: typecheck and static gates passed (existing complexity warnings within threshold), 13 architecture specs passed, 25 tooling tests, 1,343 compiled tests (1,342 passed, 1 skipped, 0 failed), 80 BDD scenarios / 286 steps passed.
- Compiled CLI external `lac memory list` returned exit 2; actual stdio JSON-RPC `tools/list` returned five native tools versus three external non-memory tools; direct old `memory_list` returned `isError` without dispatch. Mesh fixture observed managed memory mount removal, remount exclusion and native restore; coordinator fixture observed external fresh session instead of stale load and trusted env override prevention.
- System architecture, private memory diagram and ACP sequence regenerated with pinned Archify; validate/deliver/check/browser-check and 1440/2048 light/dark visual-check passed. Current screenshots inspected. Existing shared user-level skills are not removed across workspaces; managed helper scripts and prompt are scoped to the launch provider.
- No production workspace, agent credentials or native/external memory data changed. A real model-powered conversation and live configuration activation remain outside this branch acceptance.
