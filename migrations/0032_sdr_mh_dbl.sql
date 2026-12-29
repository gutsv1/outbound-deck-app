-- 0032: Spamhaus DBL state per sending domain (pedro/mh-spamhaus-dbl, 2026-11-02).
--
-- Additive only: one new table and one index, no existing table touched.
-- The leadgen host digs the Spamhaus authoritative servers once a day and
-- POSTs the answers to /api/ingest/mh-dbl, which upserts one row per domain.
-- The sweep reads it when scoring (listed = HP capped at 20, shadow bench
-- trigger) and the read routes show it.
--
-- state: listed | clean | unknown. A refused or failed lookup never changes
--   a known state (it only stamps error and error_at).
-- codes: JSON array of the 127.0.1.x answers while listed, else NULL.
-- listed_since: when the current listing was first seen, NULL when not listed.
-- checked_at: the last ANSWERED lookup (listed or clean).
-- No semicolon and no double dash inside any comment (the test harness splits on them).

CREATE TABLE IF NOT EXISTS sdr_mh_dbl (
  domain       TEXT PRIMARY KEY,
  state        TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('listed', 'clean', 'unknown')),
  codes        TEXT,
  listed_since TEXT,
  checked_at   TEXT,
  error        TEXT,
  error_at     TEXT,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_dbl_state ON sdr_mh_dbl (state);
