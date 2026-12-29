-- Cold Calling vs Cold Email bookings (2026-11-09). Additive only.
-- sdr_cold_call_deals: every deal seen in the Cold Calling pipelines (72
-- Westpeak, 75 Inlume), synced from the Pipedrive v2 deal list by
-- src/coldcalldeals.ts. Any deal_id here is a Cold Calling deal (the classifier).
-- booked_at = stage_change_time when the deal is first seen at Demo Booked
-- (500/526); NULL when first seen at a later stage (backfill unknown).
CREATE TABLE IF NOT EXISTS sdr_cold_call_deals (
  deal_id       INTEGER PRIMARY KEY,
  pipeline_id   INTEGER NOT NULL,
  stage_id      INTEGER NOT NULL,
  owner_id      INTEGER,
  title         TEXT,
  booked_at     TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_cold_call_deals_booked ON sdr_cold_call_deals (booked_at);

-- One row per pipeline: the newest update_time already applied (the sync
-- pages only while update_time > this) and the last run, for the 15 min gate.
CREATE TABLE IF NOT EXISTS sdr_cold_call_sync (
  pipeline_id      INTEGER PRIMARY KEY,
  last_update_time TEXT,
  last_run_at      TEXT
);
