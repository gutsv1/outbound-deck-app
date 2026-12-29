-- Fair rotation for the overdue reconcile. Without it the sweep always took
-- the 80 newest rows, so a lead whose team reply landed outside Outbound Deck could
-- sit in Overdue for 10-20 minutes while the queue drained. Rows never checked
-- jump to the front; the rest rotate least-recently-checked first.
ALTER TABLE sdr_reply_deadlines ADD COLUMN reconciled_at TEXT;
