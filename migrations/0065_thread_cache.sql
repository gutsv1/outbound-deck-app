-- Persistent thread cache. The in-memory Map lived per Worker isolate, so in
-- practice every "open conversation" hit Instantly again (measured 2026-12-04:
-- cached=false on repeat calls, 400-630 ms each, and 7-10 s whenever the shared
-- key was rate-limited). This table makes a revisit instant and lets a stale
-- copy paint while a background refresh runs.
CREATE TABLE IF NOT EXISTS sdr_thread_cache (
  workspace  TEXT NOT NULL,
  lead_email TEXT NOT NULL,
  payload    TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (workspace, lead_email)
);
CREATE INDEX IF NOT EXISTS ix_thread_cache_fetched ON sdr_thread_cache(fetched_at);
