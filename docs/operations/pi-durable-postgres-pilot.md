# Pi Durable local PostgreSQL pilot

Use a new isolated Core data directory only. Do not select PG for an existing SQLite data directory. PostgreSQL 17 with loopback binding and SCRAM auth was validated; Pi/Chord/Pi AI 1.0.3 and the Alpha PG adapter 0.1.1 are pinned. Configure a dedicated database role (not superuser) and its own schema. Store the config **outside all agent workspaces** in a permission-0600 JSON file owned by the Core OS user. Do not put its content in Git, shell command arguments or tool prompts. Example shape (replace placeholder with credential via protected file):

```json
{"host":"127.0.0.1","port":5432,"database":"agentdock_lab","user":"agentdock_lab_durable","password":"<secret>","schema":"durable"}
```

Set Core process environment `AGENTDOCK_DURABLE_POSTGRES_CONFIG_FILE` to the absolute path to that file. Only local loopback connections are allowed for this pilot; Windows is not supported for private-file validation. The default stays SQLite. The worker opens the dedicated schema under its PG advisory lock. Do not use transaction pooling or grant a second Harness write access to the same schema. The local Core identity marker is recorded under the owner lock before the adapter can connect or mutate PostgreSQL. The worker revalidates the private config target and role before opening the adapter or recovering the Harness. An existing mismatched or malformed marker refuses startup without touching the target; a first-start connection failure leaves the marker pinned, so retry with the same target. The marker also refuses backend fallback. Stop/reopen to recover from lost connection. Do not manually delete markers or existing SQLite data; migrate explicitly with backup and reconciliation. No Core business DB migration in this change.
