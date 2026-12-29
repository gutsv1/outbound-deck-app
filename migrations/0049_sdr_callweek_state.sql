-- Cold Calling weekly table (2026-11-13, src/callweek.ts): resumable scan state
-- per week. One Worker request may make at most 50 subrequests, and the
-- 2026-11-09 pipeline consolidation touched every deal (61 v2 pages for that
-- week), so a scan runs in steps of <= 40 Pipedrive calls and persists here.
-- state_json holds the cursor, pending deal ids and per-deal stage events.
-- Additive; nothing else reads it.
CREATE TABLE IF NOT EXISTS sdr_callweek_state (
  week       TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
