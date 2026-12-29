-- Demos over time (2026-11-10). Additive only.
-- sdr_demo_activities: one row per Pipedrive VIP DEMO activity (type
-- vip_demo), mirrored by src/demotrend.ts from GET /v1/activities (backfill,
-- by due-date month) and GET /v1/activities/collection (incremental, by
-- update_time). The report counts these; Pipedrive is the source of truth.
-- booked_day = add_time as a PT day; due_day = due_date/due_time as a PT day.
-- pipeline_id = the deal's CURRENT pipeline from GET /v2/deals?ids=,
-- NULL until resolved or when the deal is gone (resolved = 1 then).
-- source = classification at resolve time (cold_call / cold_email / other);
-- the read path still lets sdr_cold_call_deals win for cold_call.
CREATE TABLE IF NOT EXISTS sdr_demo_activities (
  activity_id  INTEGER PRIMARY KEY,
  deal_id      INTEGER,
  pipeline_id  INTEGER,
  resolved     INTEGER NOT NULL DEFAULT 0,
  source       TEXT NOT NULL DEFAULT 'other',
  booked_day   TEXT NOT NULL,
  due_day      TEXT NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0,
  update_time  TEXT,
  synced_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_demo_activities_booked ON sdr_demo_activities (booked_day);
CREATE INDEX IF NOT EXISTS idx_sdr_demo_activities_due ON sdr_demo_activities (due_day);
CREATE INDEX IF NOT EXISTS idx_sdr_demo_activities_unresolved ON sdr_demo_activities (resolved, deal_id);

-- Single row (id = 1): backfill position (due-date month + offset), the
-- incremental watermark (newest update_time applied, Pipedrive UTC format)
-- and cursor, the last run, and the last run's outcome for the UI.
CREATE TABLE IF NOT EXISTS sdr_demo_sync (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  backfill_month    TEXT,
  backfill_start    INTEGER NOT NULL DEFAULT 0,
  backfill_done     INTEGER NOT NULL DEFAULT 0,
  watermark         TEXT,
  inc_cursor        TEXT,
  last_run_at       TEXT,
  last_status       TEXT
);
