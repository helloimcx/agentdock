# Plan
1. Add v8 monitor definition and durable event/evaluation receipt relation. Strict input allowlist, scope, freshness, dedup and explicit enable.
2. Poll one due receipt per scoped monitor under row lock, defer while thread busy/cooldown; atomic admission + immutable local destination.
3. Integrate owner receipt, reserved namespace, opt-in Core worker, local delivery, cost origin and read-only monitor projections.
4. Real PG/native fixture including restart and fault cases; actual model canary, full quality gates and architecture.
