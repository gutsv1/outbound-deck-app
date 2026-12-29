-- 0033: lead quality gate state per NEW campaign (pedro/lead-quality-gate, 2026-11-02).
--
-- Additive only: two new tables, no existing table touched.
-- The leadgen host runs the gate every 30 minutes (ELV verify sweep and the
-- bounce stop-rule) and POSTs its whole state to
-- /api/ingest/lead-gate, which replaces these rows. The Outbound campaign
-- board reads them. The host decides everything, the Worker only stores,
-- shows and alerts.
--
-- gate_state: PAUSED-BY-GATE (the gate paused it, a human resumes) or WARN
--   (bounce at 2 percent or more, or a sweep problem) or OK.
-- body_json: the host's row as sent (pending, verified, catch-alls, bounce).
-- alerted_state: the last state a Slack alert went out for, so an alert
--   fires once per transition.
-- No semicolon and no double dash inside any comment (the test harness splits on them).

CREATE TABLE IF NOT EXISTS lg_lead_gate (
  campaign_id   TEXT PRIMARY KEY,
  workspace     TEXT NOT NULL,
  name          TEXT NOT NULL,
  gate_state    TEXT NOT NULL CHECK (gate_state IN ('PAUSED-BY-GATE', 'WARN', 'OK')),
  body_json     TEXT NOT NULL,
  reported_at   TEXT NOT NULL,
  alerted_state TEXT,
  alerted_at    TEXT
);
CREATE TABLE IF NOT EXISTS lg_lead_gate_buckets (
  bucket      TEXT PRIMARY KEY,
  body_json   TEXT NOT NULL,
  reported_at TEXT NOT NULL
);
