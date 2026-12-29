-- Reply-SLA "send now" re-ping (2026-11-25, Abe: SalesCanyon replies in
-- 15-20 min). When the minute tick delivered the second ping for a reply
-- (the lane's cue to send the draft it already wrote), or NULL.
ALTER TABLE sdr_reply_deadlines ADD COLUMN send_pinged_at TEXT;
