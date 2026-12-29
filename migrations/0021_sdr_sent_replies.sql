-- Every prospect reply the agents ask Outbound Deck to send (2026-10-08).
-- Outbound Deck holds the only Instantly keys that can send, so this is the
-- complete record: guard decision, and Instantly's email id when sent. No
-- body is stored (PII); body_sha only dedupes an identical double send.
CREATE TABLE IF NOT EXISTS sdr_sent_replies (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id            INTEGER,
  agent              TEXT,
  workspace          TEXT NOT NULL,
  reply_to_uuid      TEXT NOT NULL,
  eaccount           TEXT NOT NULL,
  body_sha           TEXT NOT NULL,
  guard_action       TEXT NOT NULL,
  sent               INTEGER NOT NULL DEFAULT 0,
  instantly_email_id TEXT,
  error              TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_sent_replies_thread ON sdr_sent_replies (reply_to_uuid, body_sha);
CREATE INDEX IF NOT EXISTS idx_sdr_sent_replies_created ON sdr_sent_replies (created_at);
