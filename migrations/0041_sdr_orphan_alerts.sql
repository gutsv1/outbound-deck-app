-- Orphan check (2026-11-05, branch pedro/sdr-orphan-check): one row per
-- orphan candidate so each is posted to the no-deal Slack channel ONCE.
--   key         reply:<workspace>:<lead email> | booking:<sdr_booking_events.id>
--   status      posting  claimed by a tick, Slack call in flight
--               posted   Slack 2xx -- never posted again
--               retry    Slack retryable failure -- the next tick tries again
--               dead     Slack unconfigured / 403/404/410 -- never retried
--               has_deal an open deal existed at checked_at (rechecked later)
-- Additive only.
CREATE TABLE IF NOT EXISTS sdr_orphan_alerts (
  key            TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  workspace      TEXT NOT NULL,
  lead_email     TEXT NOT NULL,
  ref            TEXT,
  status         TEXT NOT NULL,
  slack_result   TEXT,
  first_seen_at  TEXT NOT NULL,
  checked_at     TEXT NOT NULL,
  posted_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_sdr_orphan_alerts_status ON sdr_orphan_alerts (status, checked_at);
