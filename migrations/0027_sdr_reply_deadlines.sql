-- Reply-SLA deadlines (2026-10-28, Abe's reply-speed escalation).
--
-- ── WHY A TABLE, NOT A LOG ───────────────────────────────────────────────────
--
-- The promise Abe asked for is per-REPLY, not per-workspace: every interested
-- reply gets an answer within the SLA, and any reply that passes 30 min
-- unanswered alerts. That is a deadline that must survive until it is met or
-- alerted -- the sdr_sent_replies log records what we SENT, but nothing in it
-- says "this specific reply is now overdue". A deadline row per reply does.
--
-- One row per inbound reply (deduped on the workspace + lead + email id):
--   open      the reply is waiting; the lane was pinged at recorded_at
--   answered  a send-reply went out on that thread after the reply arrived;
--             latency_min holds the SLA measurement
--   overdue   the */10 SLA tick found it past deadline and alerted; the row
--             stays overdue until answered (re-alerts are suppressed in code,
--             not by deleting the row)
--   skipped   classified NOT warm (auto-reply / bounce / no / newsletter) --
--             kept so the classifier's verdicts are auditable and a re-webhook
--             of the same email cannot re-run classification from scratch
CREATE TABLE IF NOT EXISTS sdr_reply_deadlines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace    TEXT NOT NULL,
  lead_email   TEXT NOT NULL,
  email_id     TEXT,
  received_at  TEXT NOT NULL,
  deadline_at  TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'open',
  lane         TEXT,
  preview      TEXT,
  -- When the lane ping was delivered (JetHatch postSessionMessage ok), or NULL.
  pinged_at    TEXT,
  ping_error   TEXT,
  -- Minutes from received_at to the answering send; set only on 'answered'.
  latency_min  REAL,
  answered_at  TEXT,
  created_at   TEXT NOT NULL
);
-- The dedupe lookup and the tick's scan both go through here.
CREATE INDEX IF NOT EXISTS idx_sdr_reply_deadlines_state ON sdr_reply_deadlines (workspace, state, deadline_at);
CREATE INDEX IF NOT EXISTS idx_sdr_reply_deadlines_lead ON sdr_reply_deadlines (workspace, lead_email, received_at);
