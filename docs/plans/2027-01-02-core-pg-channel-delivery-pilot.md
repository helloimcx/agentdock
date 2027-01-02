# Plan
1. Extend shared delivery owner vocabulary, v6 check migration and admission intent marker, preserving no-send v5 history.
2. Atomically bind route and enqueue final using existing outbox, verify owner/source/destination; fence manual channel creation.
3. Add scoped worker with injected trusted runtime, opt-in internal lifecycle and existing delivery service. Preserve pending when disabled.
4. Real PG integration with controlled fixture using actual Lark outbound transport and ambiguous result/recovery tests; verify full suite and architecture.
