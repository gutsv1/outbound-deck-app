-- SDR Cold Calling report (2026-11-26, src/callsbysdr.ts): per-SDR daily dialer
-- aggregates pushed every 15 min by the dialer to
-- POST /api/ingest/sdr-call-stats (bearer CALL_STATS_TOKEN). The pusher
-- sends full-day totals, so rows are REPLACED, not summed. day = Pacific
-- date; co = WP | PLQ | INV | OTHER; sdr_id = the dialer's own user id. Additive.
CREATE TABLE IF NOT EXISTS sdr_call_stats_by_sdr (
  day          TEXT NOT NULL,
  sdr_id       INTEGER NOT NULL,
  co           TEXT NOT NULL,
  sdr_name     TEXT NOT NULL,
  dialed       INTEGER NOT NULL DEFAULT 0,
  connected    INTEGER NOT NULL DEFAULT 0,
  booked       INTEGER NOT NULL DEFAULT 0,
  talk_sec     INTEGER NOT NULL DEFAULT 0,
  voicemail    INTEGER NOT NULL DEFAULT 0,
  callback     INTEGER NOT NULL DEFAULT 0,
  dnc          INTEGER NOT NULL DEFAULT 0,
  bad_number   INTEGER NOT NULL DEFAULT 0,
  active_min   INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (day, sdr_id, co)
);
CREATE INDEX IF NOT EXISTS idx_sdr_call_stats_by_sdr_day ON sdr_call_stats_by_sdr (day);
