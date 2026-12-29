-- Lead source mix (2026-11-03, Pedro): Store Leads vs BuiltWith per brand per
-- day, pushed by the leadgen host (POST /api/ingest/lead-sources).
--   added     = leads that first appeared in a live NEW campaign that PT day
--   contacted = leads whose first email went out that PT day
-- Additive only.
CREATE TABLE IF NOT EXISTS sdr_lead_sources (
  day        TEXT NOT NULL,
  brand      TEXT NOT NULL CHECK (brand IN ('plq', 'westpeak', 'inlume')),
  source     TEXT NOT NULL CHECK (source IN ('storeleads', 'builtwith', 'other')),
  added      INTEGER NOT NULL DEFAULT 0,
  contacted  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, brand, source)
);
