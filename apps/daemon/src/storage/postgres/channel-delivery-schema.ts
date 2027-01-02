/** v6: old v5 channel admissions are deliberately excluded from outbound delivery. */
export const CORE_CHANNEL_DELIVERY_DDL = `
ALTER TABLE channel_message_admissions ADD COLUMN deliver_final boolean NOT NULL DEFAULT false;
ALTER TABLE delivery_outbox DROP CONSTRAINT delivery_outbox_owner_kind_check;
ALTER TABLE delivery_outbox ADD CONSTRAINT delivery_outbox_owner_kind_check CHECK(owner_kind IN ('automation','scheduler','channel'));
CREATE INDEX channel_delivery_pending ON delivery_outbox(workspace_id,(intent_json->'route'->>'instanceId'),created_at,id)
  WHERE owner_kind='channel' AND status IN ('pending','sending','unknown','failed');
`;
