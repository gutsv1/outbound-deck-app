-- Send-reply hardening (2026-11-05, Rue sheet rows 2-6).
-- warnings: comma-separated log-only flags for the send (language check,
-- reply_to lookup misses, task-close failures). NULL = none.
-- The index serves the self-send check (reply_to_uuid = one of our own sent
-- instantly_email_id values), run on every send-reply.
ALTER TABLE sdr_sent_replies ADD COLUMN warnings TEXT;
CREATE INDEX IF NOT EXISTS idx_sdr_sent_replies_email_id ON sdr_sent_replies (instantly_email_id);
