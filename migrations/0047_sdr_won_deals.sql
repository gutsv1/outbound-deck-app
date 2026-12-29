-- Won deals on Demos over time (2026-11-10). Additive only.
-- sdr_won_deals: one row per Pipedrive deal seen with status=won, mirrored by
-- src/demotrend.ts from GET /api/v2/deals?status=won&updated_since=<watermark>
-- (all pipelines, sorted by update_time). won_day = won_time as a PT day.
-- source = classification by the deal's pipeline at sync time
-- (cold_call / cold_email / other); the read path still lets
-- sdr_cold_call_deals win for cold_call. A deal that is later reopened or
-- lost is not seen again and stays counted (accepted, Pedro 2026-11-10).
CREATE TABLE IF NOT EXISTS sdr_won_deals (
  deal_id      INTEGER PRIMARY KEY,
  pipeline_id  INTEGER,
  source       TEXT NOT NULL DEFAULT 'other',
  won_day      TEXT NOT NULL,
  won_time     TEXT NOT NULL,
  value        REAL,
  currency     TEXT,
  update_time  TEXT,
  synced_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_won_deals_day ON sdr_won_deals (won_day);

-- Single row (id = 1): update_time watermark (ISO), the cursor of an
-- unfinished pass, whether the first pass (the backfill) has finished.
CREATE TABLE IF NOT EXISTS sdr_won_sync (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  watermark      TEXT,
  cursor         TEXT,
  backfill_done  INTEGER NOT NULL DEFAULT 0,
  last_run_at    TEXT,
  last_status    TEXT
);
