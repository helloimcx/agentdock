# Core PG HTTP pilot plan
1. Extract narrow shared thread HTTP registration contract without changing normal Core handlers.
2. Add scoped asynchronous PostgreSQL projections and oldest dispatchable pending lookup, using existing admission/claim/terminal commit and durable binding. Keep the queue in PG; no in-memory intent as authority.
3. Wire loopback-only authenticated pilot listener using existing parser/response and snapshot watch. Support clean stop and restart; no fallback to SQLite or unsupported routes.
4. TDD via real HTTP/PG and a deterministic delayed model, plus actual model canary on Mini where available. Verify full suite and architecture artifacts before proposing PR. No production merge/deploy.
