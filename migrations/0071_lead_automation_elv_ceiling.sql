-- Lead Automation P2 fixes (code review P2 items M1 and m5).
-- 0069 and 0070 are applied in prod, so this is a separate, additive step.
-- Apply it before the Worker that reads it.
--
-- lg_la_elv_sends: addresses each rule sent to EmailListVerify per Pacific
-- day (lacore laDayKey). The engine adds a list's size in the same batch as
-- the upload marker and gives it back only when ELV answered 429, 503 or
-- 408 (no list was made). Preflight, Run now, the rule check and the upload
-- itself refuse once the day reaches the ceiling (daily_cap x 3 by default,
-- sdr_settings lead_automation.elv_ceiling_x overrides the multiplier).
-- One row per rule per day, so it stays tiny.
CREATE TABLE IF NOT EXISTS lg_la_elv_sends (
  rule_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (rule_id, day)
);

-- The auto-disable Slack card of a rule is retried like a run alert: the
-- card text is stored with the alert state, and the minute sweep re-posts
-- pending cards on the same back-off ladder (dead after the same number of
-- tries, unconfigured when no webhook is set).
ALTER TABLE lg_la_rules ADD COLUMN alert_state TEXT;
ALTER TABLE lg_la_rules ADD COLUMN alert_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lg_la_rules ADD COLUMN alert_claimed_until TEXT;
ALTER TABLE lg_la_rules ADD COLUMN alert_text TEXT;
CREATE INDEX IF NOT EXISTS idx_lg_la_rules_alert_due ON lg_la_rules (alert_state, alert_claimed_until)
  WHERE alert_state = 'pending';
