-- Last pipeline seen per deal (2026-10-22). The reply guard reads a deal's
-- pipeline live from Pipedrive; when the daily budget is spent (429) the
-- lookup fails, the pipeline is unknown, and link flow, autobook and the
-- AC-SEQ sequence all switch off for pipelines 12/59. The guard writes this
-- row on every successful lookup and reads it when Pipedrive is unavailable.
CREATE TABLE IF NOT EXISTS sdr_deal_pipeline_cache (
  deal_id     INTEGER PRIMARY KEY,
  pipeline_id INTEGER NOT NULL,
  seen_at     TEXT NOT NULL
);
