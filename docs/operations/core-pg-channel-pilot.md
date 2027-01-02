# Core PG channel ingress (v5)

The isolated managed Core pilot accepts trusted private Feishu/Lark text through the in-process `admitLarkText(instanceId,event)` method, only with `enableChannelPilot: true` and a PG-managed identity. It is not a public webhook and does not authenticate a raw external payload. The caller must be a trusted verified transport, and supply bot instance from transport configuration, not payload. Existing production gateway, SQLite routing and outbound Feishu are unchanged.

An administrator explicitly requests/approves a scoped pairing and binds an unused Pi native thread. Pending pairing expiration uses database time; approval cannot be replayed or used across workspaces. All admission requires exact workspace/instance/chat/user. IDs are stable, no synthesized message/chat identity. Groups, bots, media and slash-command execution are excluded; slash-command receipts are quarantined permanently as blocked. Binding cannot move or share a thread. Web and scheduler cannot append new ordinary requests to a dedicated channel thread.

The channel receipt and native user message/run/task/submission commit together. Per-instance message ID locks serialize redeliveries. A changed payload is a conflict; an identical replay returns the original run. Disabled pilots do not consume pending channel work. Re-enable after restart to execute the existing PG queue; final remains queryable from the Core thread, not delivered to Feishu.

Missing: production verified Feishu gateway integration, outbound final delivery with immutable destination and reconciliation, revocation/rebinding and legacy route/receipt import, actual slash commands, group/card/media support, production cutover. No real Feishu message is sent by this pilot.

v9 hardening: binding a dedicated channel thread serializes with scheduling/monitor provisioning on the thread row and rejects any existing time-trigger definition, including disabled ones. Conversely, schedule creation rejects a channel-bound thread. Historical v8 conflicts are blocked by the scheduler without replaying them; existing channel binding and history are retained.
