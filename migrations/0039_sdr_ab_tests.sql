-- A/B Tests (sc-00001, 2026-11-04, Pedro): outbound A/B tests run WITHOUT
-- Instantly's A/B feature. Each arm is its own Instantly campaign and
-- Outbound Deck is the record (no spreadsheets). Additive only.
--   sdr_ab_tests     one row per test; status active|ended
--   sdr_ab_arms      the arms: a label + exactly one campaign each
--   sdr_ab_snapshots one row per (test, campaign, UTC day), upserted hourly
--                    by the */10 cron; numbers are campaign-lifetime totals,
--                    so a day's row IS the cumulative value for the trend.
-- positive = unique leads with lt_interest_status 1..4 (leads/list paging);
-- positive_complete = 0 when the paging stopped early (cap, budget, error).
CREATE TABLE IF NOT EXISTS sdr_ab_tests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  hypothesis  TEXT,
  workspace   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  created_by  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sdr_ab_arms (
  test_id     INTEGER NOT NULL REFERENCES sdr_ab_tests(id),
  position    INTEGER NOT NULL,
  label       TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  PRIMARY KEY (test_id, campaign_id)
);

CREATE TABLE IF NOT EXISTS sdr_ab_snapshots (
  test_id           INTEGER NOT NULL,
  campaign_id       TEXT NOT NULL,
  day               TEXT NOT NULL,
  leads             INTEGER NOT NULL DEFAULT 0,
  contacted         INTEGER NOT NULL DEFAULT 0,
  sent              INTEGER NOT NULL DEFAULT 0,
  replies           INTEGER NOT NULL DEFAULT 0,
  positive          INTEGER,
  bounced           INTEGER NOT NULL DEFAULT 0,
  opportunities     INTEGER,
  positive_complete INTEGER NOT NULL DEFAULT 0,
  status            INTEGER,
  fetched_at        TEXT NOT NULL,
  PRIMARY KEY (test_id, campaign_id, day)
);

INSERT OR IGNORE INTO sdr_ab_tests (id, name, hypothesis, workspace, status, started_at, created_by) VALUES
  (1, 'PLQ source test: BuiltWith vs StoreLeads (old personalisation)',
   'Same copy (old personalisation), 1,000 leads per arm: does the lead source change reply rate and positive rate?',
   'pelicaniq', 'active', '2026-11-04T00:00:00Z', 'pedro.owner@gmail.com');

INSERT OR IGNORE INTO sdr_ab_arms (test_id, position, label, campaign_id) VALUES
  (1, 0, 'BuiltWith', '5a8d4c6a-ad88-4007-a5c9-c71d06147431'),
  (1, 1, 'StoreLeads', 'bce9c58e-d087-4d29-ae19-56d9c56ffff8');
