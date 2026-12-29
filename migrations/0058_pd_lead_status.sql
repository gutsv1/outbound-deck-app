-- 0058: Lead Responses — Pipedrive status cache (read-only source).
-- One row per lead email; refreshed on demand, never written back upstream.
CREATE TABLE IF NOT EXISTS sdr_pd_lead_status (
  lead_email   TEXT PRIMARY KEY,
  person_ids   TEXT,            -- json array (Pipedrive holds duplicates)
  person_id    INTEGER,         -- primary person shown / linked
  person_name  TEXT,
  lead_status  TEXT,            -- Pipedrive lead status (New/Contacted/Qualified/Unqualified)
  deal_id      INTEGER,
  deal_title   TEXT,
  deal_status  TEXT,            -- open | won | lost
  deal_value   REAL,
  deal_count   INTEGER NOT NULL DEFAULT 0,
  state        TEXT NOT NULL,   -- synced | not_found | no_deal | error
  error        TEXT,
  synced_at    TEXT NOT NULL
);
