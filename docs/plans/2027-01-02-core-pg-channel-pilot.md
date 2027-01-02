# Plan
1. Add v5 relations and schema migration; use FK-backed exact binding and stable channel receipt.
2. Reuse Feishu normalization for trusted P2P text, reject unsupported/missing ID, keep administrative provisioning separate.
3. Wire opt-in internal ingress to managed HTTP pilot, filter pending channel work when disabled.
4. Test actual PG transactions, replay, wrong tenant/bot/chat, expiry, native worker and restart; document remaining delivery and migration gates.
