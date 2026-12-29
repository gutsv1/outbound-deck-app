-- Reports center (2026-11-03). Additive: two new tables.
--
-- sdr_daily_report: the daily "Lead Contacted" numbers per company, POSTed by
-- the leadgen host (/api/ingest/daily-report) from BigQuery
-- sync. Upsert by (day, company). `day` is the UTC calendar day.
-- Main rows: company in PLQ, Westpeak, Inlume, SC, Bryt, Wayback, BigShelf
-- (is_sub = 0). Sub-rows (is_sub = 1): the "NEW · <bucket>" campaigns grouped
-- by bucket, company = 'NEW · <bucket>', parent = the main company they are
-- already counted in. Sub-rows never enter totals or the Slack text.
CREATE TABLE IF NOT EXISTS sdr_daily_report (
  day        TEXT NOT NULL,
  company    TEXT NOT NULL,
  is_sub     INTEGER NOT NULL DEFAULT 0,
  parent     TEXT,
  contacted  INTEGER NOT NULL DEFAULT 0,
  replies    INTEGER NOT NULL DEFAULT 0,
  old_pos    INTEGER NOT NULL DEFAULT 0,
  -- NULL for SC (no lead-level interest data): shown as n/a.
  new_pos    INTEGER,
  sent       INTEGER,
  bounced    INTEGER,
  source     TEXT NOT NULL DEFAULT 'bq',
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (day, company)
);

-- Once-only Slack posting: one row per (report, day) the moment a poster
-- claims it. The PRIMARY KEY is the guard; a second claim is refused.
CREATE TABLE IF NOT EXISTS sdr_report_posts (
  report      TEXT NOT NULL,
  day         TEXT NOT NULL,
  claimed_at  TEXT NOT NULL,
  claimed_by  TEXT,
  PRIMARY KEY (report, day)
);
