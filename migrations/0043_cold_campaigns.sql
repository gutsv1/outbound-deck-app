-- Cold Emailing Campaigns (2026-11-06, Pedro): per-campaign funnel for the
-- "NEW · <Brand> · <Kind>" and "LEGACY · <Brand> · <Source>" Instantly
-- campaigns (Westpeak + PelicanIQ workspaces). Written by the hourly sync in
-- src/coldcampaigns.ts (Instantly read-only); the page reads D1 only.

-- Latest lifetime numbers per campaign.
CREATE TABLE IF NOT EXISTS sdr_cold_campaigns (
  campaign_id       TEXT PRIMARY KEY,
  workspace         TEXT NOT NULL,
  name              TEXT NOT NULL,
  family            TEXT NOT NULL,          -- NEW | LEGACY
  brand             TEXT NOT NULL,          -- as in the name: CloudPeak | Inlume | Pelican
  kind              TEXT NOT NULL,          -- Store Leads | BuiltWith | Generic | Decision-maker
  status            INTEGER,
  leads             INTEGER NOT NULL DEFAULT 0,
  contacted         INTEGER NOT NULL DEFAULT 0,
  bounced           INTEGER NOT NULL DEFAULT 0,
  leads_left        INTEGER,                -- NULL = not counted yet
  leads_left_capped INTEGER NOT NULL DEFAULT 0,
  fetched_at        TEXT NOT NULL
);

-- Per campaign per UTC day (Instantly analytics/daily).
CREATE TABLE IF NOT EXISTS sdr_cold_daily (
  campaign_id   TEXT NOT NULL,
  day           TEXT NOT NULL,
  sent          INTEGER NOT NULL DEFAULT 0,
  new_contacted INTEGER NOT NULL DEFAULT 0,
  replies       INTEGER NOT NULL DEFAULT 0,
  auto_replies  INTEGER NOT NULL DEFAULT 0,
  positive      INTEGER NOT NULL DEFAULT 0,
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (campaign_id, day)
);

-- Deal ids behind the Full Funnel held/won counts, so a deal can be traced
-- to its campaign (sdr_ac_deal_rollup.campaign). Same window as sdr_funnel_pd.
CREATE TABLE IF NOT EXISTS sdr_funnel_pd_deals (
  metric    TEXT NOT NULL,                  -- held | won
  deal_id   INTEGER NOT NULL,
  day       TEXT NOT NULL,                  -- PT day
  synced_at TEXT NOT NULL,
  PRIMARY KEY (metric, deal_id, day)
);
CREATE INDEX IF NOT EXISTS idx_sdr_funnel_pd_deals_day ON sdr_funnel_pd_deals (day);
