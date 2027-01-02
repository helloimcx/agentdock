1. Add additive v3 schema and factor Core admission into transaction-bound operation, maintain stable IDs and existing API behavior.
2. Implement native unified definitions, DB-clock due slot/owner evaluation, same-transaction admission/destination, immutable final owner binding and delivery derived from Core/outbox. Reuse existing activation helpers. No unsupported trigger/execution paths.
3. Opt-in isolated scheduler polling, local-only scoped delivery and read-only automation routes; default production remains SQLite.
4. Real PG integration with independent clients and controlled native Pi provider; validate restart, failure/duplicate and state projection; full quality/architecture gates, submit stacked PR.
