-- Dialer stats (2026-11-13, src/callstats.ts): daily aggregates
-- pushed every 15 min by the dialer to
-- POST /api/ingest/call-stats (bearer CALL_STATS_TOKEN). The pusher sends
-- full-day totals for the last 14 days, so rows are REPLACED, not summed.
-- day is the Pacific date; co is WP | PLQ | INV | OTHER. Additive.
CREATE TABLE IF NOT EXISTS sdr_call_stats (
  day        TEXT NOT NULL,
  co         TEXT NOT NULL,
  dialed     INTEGER NOT NULL DEFAULT 0,
  connected  INTEGER NOT NULL DEFAULT 0,
  booked     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, co)
);
