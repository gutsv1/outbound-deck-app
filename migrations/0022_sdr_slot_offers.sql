-- 2026-10-15 (Jasper/Toby/Rue): auto-booking + 24h call rule for Westpeak (12)
-- and PelicanIQ (59). Every send that offers real open slots (or the link)
-- is recorded so the lead's next reply can be matched to an offered slot and
-- booked immediately, and so leads who do not book within 24h get a call.
CREATE TABLE IF NOT EXISTS sdr_slot_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL,
  pipeline_id INTEGER,
  lead_tz TEXT,
  slots_json TEXT NOT NULL,          -- JSON array of UTC ISO start times offered
  link_sent INTEGER NOT NULL DEFAULT 0,
  scheduling_url TEXT,
  sent_at TEXT NOT NULL,
  call_task_at TEXT,                   -- set when the 24h call Call task was created
  call_activity_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sdr_slot_offers_deal ON sdr_slot_offers (deal_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_sdr_slot_offers_call ON sdr_slot_offers (call_task_at, sent_at);
