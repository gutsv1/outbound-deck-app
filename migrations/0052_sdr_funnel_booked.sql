-- Full Funnel Demos Booked from Pipedrive (2026-11-25, Pedro). Additive.
--
-- Pipedrive is the source of truth for the Full Funnel's Demos Booked
-- (src/funnelbooked.ts). Membership = the SDR manager's saved filter per
-- brand, re-applied through an Outbound Deck-owned shadow filter. Day = PT day
-- of the deal's entry into the Demo Booked stage (deal flow).
--
-- sdr_funnel_booked: per PT day counts per brand. metric booked_email (Deal
-- Source = Cold Emailing Campaign) or booked_call (Cold Calling Campaign).
-- A successful sync of a brand REPLACES that brand's rows in its window.
CREATE TABLE IF NOT EXISTS sdr_funnel_booked (
  day        TEXT NOT NULL,
  brand      TEXT NOT NULL,
  metric     TEXT NOT NULL CHECK (metric IN ('booked_email', 'booked_call')),
  n          INTEGER NOT NULL DEFAULT 0,
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (day, brand, metric)
);

-- The deals behind those counts (one row per deal per brand). source is
-- email / call / other (other = a Deal Source the two rows do not show).
CREATE TABLE IF NOT EXISTS sdr_funnel_booked_deals (
  brand      TEXT NOT NULL,
  deal_id    INTEGER NOT NULL,
  day        TEXT NOT NULL,
  source     TEXT NOT NULL,
  entered_at TEXT NOT NULL,
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (brand, deal_id)
);
CREATE INDEX IF NOT EXISTS idx_sdr_funnel_booked_deals_day ON sdr_funnel_booked_deals (day);

-- Cached stage history per deal (GET /deals/{id}/flow, stage_id changes
-- only) so the flow is read once per deal. changes_json is
-- [[iso, old_stage, new_stage], ...] oldest first. through = the deal's
-- stage_change_time when it was read: a newer one means a re-read.
CREATE TABLE IF NOT EXISTS sdr_deal_stage_flow (
  deal_id      INTEGER PRIMARY KEY,
  add_time     TEXT,
  changes_json TEXT NOT NULL,
  through      TEXT,
  fetched_at   TEXT NOT NULL
);
