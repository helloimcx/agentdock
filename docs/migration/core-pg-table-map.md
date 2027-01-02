# Core PostgreSQL migration coverage matrix

This is a schema-only inventory and forward plan, not an authorization to migrate live data. Source: 2027-01-02 production metadata audit, 60 tables / 127 indexes / 500 columns. [Machine-readable column inventory](core-pg-table-map.json).

| Domain | SQLite source | PG target / planned | Status | Migration invariant |
| --- | --- | --- | --- | --- |
| identity | `workspace_registry` | workspace_registry (planned logical relation) | not_implemented | Preserve IDs, device/runtime/paths and routing. Real PG identity repository needed; compare existing workspace list. |
| identity | `workspace_security_settings` | workspace_security_settings (planned logical relation) | not_implemented | Preserve policy, allow/deny paths and actor; default deny on missing or unrecognized policy; no wider grants. |
| identity | `runtime_config` | runtime_config (planned logical relation) | not_implemented | Separate portable settings from machine paths and credentials; keep secrets private and validate dependency references. Preserve production-only migrated_from_path as private migration provenance. |
| identity | `model_providers` | model_providers (planned logical relation) | not_implemented | Credential migration requires encryption and scoped access; preserve provider IDs, model routing, disabled states; no secret export in current phase. |
| identity | `skill_sources` | skill_sources (planned logical relation) | not_implemented | Preserve source IDs and source trust; do not implicitly enable/install skills during import. |
| identity | `platform_users` | platform_users (planned logical relation) | not_implemented | Preserve paired channel-scoped identity; reviewed authorization mapping, no cross-account merges. |
| identity | `platform_pairings` | platform_pairings (planned logical relation) | not_implemented | Preserve pairing state, expiry and identity; expired/unknown pairing must not become approved. |
| identity | `platform_thread_bindings` | platform_thread_bindings (planned logical relation) | not_implemented | Preserve instance/channel/thread IDs, verify real routing without sending a message. |
| identity | `external_projects` | external_projects (planned logical relation) | not_implemented | Preserve project IDs, names and scoped ownership; cross-check member/route permissions. |
| identity | `external_threads` | external_threads (planned logical relation) | not_implemented | Preserve external thread/Core links; validate ownership and no duplicate bindings. |
| execution | `threads` | threads | terminal_fixture_import | Preserve IDs, workspace/session binding and metadata; only supported native terminal fixture; unmatched ACP/session history needs explicit conversion. |
| execution | `messages` | messages | terminal_fixture_import | Preserve ID/thread/seq/role/kind/content and original timestamps; test canonical hash, historical tool/bridge fields and pagination. |
| execution | `runs` | runs | terminal_fixture_import | Preserve Run IDs/status/order. Any queued/running/awaiting/unknown state must be reconciled, not replayed. |
| execution | `run_final_results` | run_final_results | terminal_fixture_import | Preserve exact final content, message ID and terminal run identity; cross-check final message. |
| execution | `thread_submissions` | thread_submissions | terminal_fixture_import | Preserve request IDs, digest, payload, original order; terminal-only v1 importer supplies admission sequence. Unknown and active work blocked. |
| execution | `thread_runtime_partials` | thread_runtime_partials | pilot_contract_only | Drain/reconcile in-flight work; partials are display facts only, cannot turn partial into final. Terminal-only importer rejects nonempty source partials. |
| execution | `thread_runtime_revisions` | thread_runtime_revisions | terminal_fixture_import | Preserve stable revision baseline; publish a new runtime epoch upon restart and verify monotonic reads. |
| execution | `approval_requests` | approval_requests | pilot_contract_only | PG v2 uses submission/claim epoch and expiry; retain historical resolved IDs and metadata, map legacy pending to explicitly reconciled/expired, never invent live grants. Actual execution permission port missing. |
| execution | `session_handoffs` | session_handoffs (planned logical relation) | not_implemented | Preserve old IDs/transitions and pending handoff; reconcile before activation. |
| execution | `agent_tasks` | agent_tasks | terminal_fixture_import | Preserve task/run/thread associations and JSON timeline, logs, approvals, artifacts. Validate logical references. |
| execution | `audit_events` | audit_events + general audit domain (TBD) | pilot_contract_only | PG v2 approval-specific audit is narrower than production general audit; preserve every audit ID, actor, type, metadata; do not drop non-approval events. |
| automation | `scheduled_jobs` | pg_schedule_definitions | pilot_contract_only | Legacy job and unified automation may alias; classify canonical owner once. Map only supported once/cron local same-thread/always subset; provider/route/side-thread require adapters. Preserve original IDs and enabled/due cursor. |
| automation | `scheduled_job_runs` | pg_schedule_slots + run history mapping (TBD) | pilot_contract_only | Preserve job/owner/Core Run IDs and outcome; archive legacy history if slot not reconstructible, never synthesize a trigger. |
| automation | `automations` | pg_schedule_definitions | pilot_contract_only | PG v3 supports immutable once/interval/cron, always, same-thread, local only; unsupported condition/action/external route remains blocked; preserve owner ID/cursor and avoid double scheduling legacy alias. |
| automation | `automation_runs` | pg_schedule_slots + run history mapping (TBD) | pilot_contract_only | Preserve evaluation/owner/Core IDs and terminal/delivery status; derive from authoritative facts, do not recreate delivered work. |
| automation | `automation_evaluations` | pg_schedule_slots + evaluation history mapping (TBD) | pilot_contract_only | Preserve evaluation IDs, decisions, payloads and timestamps; v3 slot projection is narrower, retain non-time/script evaluation history as inactive records. |
| automation | `automation_monitors` | automation_monitors (planned logical relation) | not_implemented | Map existing provider/source config/conditions and disabled states; scripts/event support absent in pilot. No activation on import. |
| automation | `automation_monitor_runs` | automation_monitor_runs (planned logical relation) | not_implemented | Preserve decision history, timestamps, source freshness and owner links; no task backfill from historical records. |
| automation | `automation_scripts` | automation_scripts (planned logical relation) | not_implemented | Preserve artifact IDs and provenance; script content not executed on import. |
| automation | `automation_script_versions` | automation_script_versions (planned logical relation) | not_implemented | Preserve version/hash/approval and artifact reference; historical approval does not automatically permit changed script execution. |
| delivery | `channel_command_admissions` | channel_command_admissions (planned logical relation) | not_implemented | Preserve platform event/idempotency keys and owner mapping; prevent duplicate command execution after cutover. |
| delivery | `channel_message_admissions` | channel_message_admissions (planned logical relation) | not_implemented | Preserve message admission ID and stable request linkage, no duplicate replies. |
| delivery | `execution_delivery_destinations` | execution_delivery_destinations | pilot_contract_only | Map legacy owner_run_id to actual Core run identity, verify workspace/thread/channel/account binding; keep destination immutable. |
| delivery | `delivery_outbox` | delivery_outbox | pilot_contract_only | Preserve owner IDs, run IDs, intent and receipt; PG pilot one delivery per Core run may conflict with legacy owners, flag collisions; never enqueue old delivered/unknown again. |
| delivery | `delivery_attempts` | delivery_attempts | pilot_contract_only | Preserve attempt number, status, receipt, error and timestamps; sending becomes unknown with evidence; no stale settle. |
| delivery | `delivery_audit` | delivery_audit | pilot_contract_only | Preserve actor/reason/action/time and historical attempt binding; do not infer acknowledgement or retry authorization. |
| butler | `butler_profile` | butler_profile (planned logical relation) | not_implemented | Preserve profile and configured agent relationships; verify ownership. |
| butler | `butler_tasks` | butler_tasks (planned logical relation) | not_implemented | Preserve task IDs, state, parent thread/run links; reconcile active tasks before enabling. |
| butler | `butler_task_requests` | butler_task_requests (planned logical relation) | not_implemented | Preserve request identity/idempotency and target binding; no redispatch. |
| butler | `butler_delegations` | butler_delegations (planned logical relation) | not_implemented | Preserve parent/child identity, permissions and state; no automatic re-delegation. |
| butler | `butler_operations` | butler_operations (planned logical relation) | not_implemented | Preserve operation IDs and external-effect outcomes, quarantine uncertain operations. |
| butler | `butler_notifications` | butler_notifications (planned logical relation) | not_implemented | Preserve dedupe keys and delivery status, never resend historical/unknown notifications. |
| butler | `butler_bot_inbox` | butler_bot_inbox (planned logical relation) | not_implemented | Preserve message IDs, workspace/channel scope and processed markers. |
| mesh | `mesh_nodes` | mesh_nodes (planned logical relation) | not_implemented | Preserve stable node IDs, enrollment, workspace trust and heartbeat state; credentials/private keys separate. |
| mesh | `mesh_executions` | mesh_executions (planned logical relation) | not_implemented | Preserve execution IDs and remote receipt references; reconcile underway; no replay. |
| mesh | `mesh_operations` | mesh_operations (planned logical relation) | not_implemented | Preserve immutable remote intent, operation IDs and ack/unknown state; use device-local receipt journal for reconciliation. |
| mesh | `mesh_recovery_cursors` | mesh_recovery_cursors (planned logical relation) | not_implemented | Preserve bounded per-node cursor and remote receipt progress without skipping unacked records. |
| mesh | `mesh_onboarding_meta` | mesh_onboarding_meta (planned logical relation) | not_implemented | Preserve enrollment metadata, avoid automatically activating unknown or expired enrollments. |
| mesh | `mesh_tailscale_connections` | mesh_tailscale_connections (planned logical relation) | not_implemented | Preserve connection IDs and authorization, private auth keys separately; do not modify tailnet during import. |
| mesh | `mesh_tailscale_operations` | mesh_tailscale_operations (planned logical relation) | not_implemented | Preserve operation outcomes and IDs; never retry unknown network changes. |
| observability | `run_spans` | run_spans (planned logical relation) | not_implemented | Preserve span/run/parent IDs and ordering/timestamps; distinguish trace gap from missing execution. |
| observability | `cost_events` | cost_events (planned logical relation) | not_implemented | Preserve event/run IDs, units/currency, idempotency and precision. Check totals by workspace/day. |
| observability | `budgets` | budgets (planned logical relation) | not_implemented | Preserve limits, scope and thresholds; validate cost semantics without triggering alerts. |
| memory | `workspace_memory_pages` | workspace_memory_pages (planned logical relation) | not_implemented | Preserve IDs, scope, content and revision. Build PG search with validated Chinese/tokenizer semantics; do not copy FTS shadow state. |
| memory | `workspace_memory_fts` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |
| memory | `workspace_memory_fts_config` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |
| memory | `workspace_memory_fts_content` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |
| memory | `workspace_memory_fts_data` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |
| memory | `workspace_memory_fts_docsize` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |
| memory | `workspace_memory_fts_idx` | PG search index (TBD) | derived_rebuild | Derived FTS virtual/shadow object; rebuild from workspace_memory_pages, never import raw shadow table. Validate search relevance and freshness. |

## Meaning of status
- terminal_fixture_import: seven-table synthetic offline terminal importer proved; not full production conversion.
- pilot_contract_only: PG pilot contracts or state tables exist but historical import/real execution is not implemented.
- not_implemented: actual async PG repository and verified legacy importer required.
- derived_rebuild: FTS virtual and auxiliary objects rebuild, never copy shadows.

Production migration cannot be approved until every relational source has a destination schema, transformation, stable-ID/row/hash/ref checks, and an explicit policy for incomplete effects. Do not count a pilot schema as migrated data.

## Verified schema drift
Fresh current LocalCoreAcpStore and the metadata audit have exactly the same 60 table names. Four tables differ in physical column order or shape: messages, model_providers, platform_thread_bindings (same named columns; different order), and runtime_config (production-only migrated_from_path). Use explicit named columns, never SELECT * positional import, and preserve or deliberately transform legacy provenance. See knownSchemaDrift in the JSON manifest.
