-- Scheduled replies from the Lead Responses composer (2026-12-01).
-- A scheduled email is a QUEUE ROW, not a send: the cron dispatcher picks due
-- rows up and pushes them through the same send pipeline the Send button uses,
-- so threading, mailbox, dedupe and guards are identical.
CREATE TABLE IF NOT EXISTS sdr_scheduled_replies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id        INTEGER NOT NULL,          -- the ledger row / conversation
  lead_email    TEXT NOT NULL,
  workspace     TEXT,
  subject       TEXT,
  body_text     TEXT NOT NULL,
  cc            TEXT,
  bcc           TEXT,
  agent         TEXT NOT NULL,             -- who scheduled it
  scheduled_at  TEXT NOT NULL,             -- UTC ISO, absolute
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | sent | cancelled | failed
  sent_at       TEXT,
  instantly_email_id TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sched_due  ON sdr_scheduled_replies (status, scheduled_at);
CREATE INDEX IF NOT EXISTS ix_sched_row  ON sdr_scheduled_replies (row_id, status);
