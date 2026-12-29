-- One physical reply must never occupy two rows (2026-12-01).
-- The same inbound message can reach us with several Instantly message ids:
-- a lead enrolled in N campaigns receives N copies and Instantly logs the
-- reply once per copy, so `email_id` alone cannot be the identity. The
-- workspace + lead + received_at + message text is.
--
-- Backfill/import SQL must therefore guard on the same tuple, not on email_id:
--   INSERT INTO sdr_reply_deadlines (...) SELECT ...
--    WHERE NOT EXISTS (SELECT 1 FROM sdr_reply_deadlines d
--                       WHERE d.workspace = ... AND d.lead_email = ...
--                         AND d.received_at = ...
--                         AND substr(COALESCE(d.preview,''),1,120) = substr(<preview>,1,120));
CREATE UNIQUE INDEX IF NOT EXISTS ux_sdr_reply_dedup
  ON sdr_reply_deadlines (workspace, lead_email, received_at, substr(COALESCE(preview,''),1,120));
