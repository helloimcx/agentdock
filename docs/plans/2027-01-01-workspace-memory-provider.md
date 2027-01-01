# Plan: workspace memory provider

Architecture Impact: Required — workspace configuration chooses one managed memory policy across prompt, launch, skill provisioning and session identity.

```mermaid
flowchart LR
    Config[Workspace config] --> Validate[Resolve provider and enabled MCP]
    Validate --> Route[Workspace routing / per-turn policy]
    Validate --> Launch[Trusted launch / ACP identity]
    Launch --> LAC[Native LAC guard and tool discovery]
    Launch --> Skill[Mesh shadow managed mount filter]
    Route --> External[Selected MCP server]
    LAC --> Native[Existing native store, unchanged]
```

1. Define explicit provider contract, resolve/validate at save and launch; no migration.
2. Add tests for default, invalid selection, native/MCP prompt and LAC controls before implementation.
3. Carry mode through trusted launch and shadow metadata, filter native managed memory mount and baked device guidance, bind control MCP and local/mesh CLI guard; preserve non-memory tools.
4. Include selected provider in warm/stored session identity, hash selected server config and require fresh session on legacy keyless external mode.
5. Verify focused tests and repository checks, update architecture and README; independent review before delivery.
