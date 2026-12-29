-- The Lead Responses list orders by received_at DESC with LIMIT/OFFSET, but no
-- index covered it: every page load scanned all 22k rows and built a temp
-- B-tree (measured 147-246 ms, 2026-12-04). This makes the newest-N read an
-- index walk. Behaviour is identical; only the plan changes.
CREATE INDEX IF NOT EXISTS ix_reply_received ON sdr_reply_deadlines(received_at DESC);
