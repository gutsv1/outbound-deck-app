-- Lead Automation, Phase 2 engine (2026-12-04, spec 5.1, plan AD-1, task 11).
-- Additive, except the lg_la_runs copy-rebuild at the end (source CHECK
-- gains lead411 and recycled). Ships dark: nothing reads these tables until the rules
-- routes and the engine land, and the engine stays off unless
-- sdr_settings lead_automation.engine is the literal on (no seed row here).
-- Engine runs live in the 0068 ledger lg_la_runs with origin engine,
-- trigger stock_low or manual, source builtwith, and started_at set at
-- creation (the run log keyset pages on started_at, id).
-- Enum columns carry CHECKs in the 0068 style. brand matches the 0068
-- vocabulary (cloudpeak, inlume, pelicaniq). Codes that may grow
-- (rule_log action, exclude_reason, last_check_result) stay free text.
--
-- lg_la_rules: one top-up rule per campaign among non-deleted rules
-- (soft delete keeps past runs pointing at rule_id). require_first_name
-- defaults to 0 (AD-4, leads without a first name load). notices_json holds
-- the preflight notices shown on the rule (plan section 3, rule notices).
CREATE TABLE IF NOT EXISTS lg_la_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  campaign_name TEXT,
  workspace TEXT NOT NULL,
  brand TEXT NOT NULL CHECK (brand IN ('cloudpeak', 'inlume', 'pelicaniq')),
  technologies_json TEXT NOT NULL DEFAULT '[]',
  countries_json TEXT NOT NULL DEFAULT '[]',
  min_unsent INTEGER NOT NULL,
  daily_cap INTEGER NOT NULL,
  require_first_name INTEGER NOT NULL DEFAULT 0 CHECK (require_first_name IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'enabled', 'auto_disabled')),
  disabled_reason TEXT CHECK (disabled_reason IS NULL OR disabled_reason IN ('campaign_auto_paused', 'bounce_rate', 'consecutive_failures')),
  disabled_detail TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  notices_json TEXT NOT NULL DEFAULT '[]',
  last_check_at TEXT,
  last_check_result TEXT,
  last_run_id INTEGER,
  created_by TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_lg_la_rules_campaign ON lg_la_rules (campaign_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_lg_la_rules_state ON lg_la_rules (state, deleted_at);

-- lg_la_rule_log: every rule change and the engine switch (rule_id NULL).
-- actor is an email or system. detail_json carries before and after.
CREATE TABLE IF NOT EXISTS lg_la_rule_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lg_la_rule_log_rule ON lg_la_rule_log (rule_id, id);

-- lg_la_leads: candidates that survived the cheap filters, and the load
-- history. Records dropped by the cheap filters are counted, not stored.
-- One live lead per domain per workspace (partial unique index). Non
-- uploaded rows are pruned after 90 days by created_at, uploaded rows stay
-- as dedupe history. mx_class NULL means not checked (Inlume).
CREATE TABLE IF NOT EXISTS lg_la_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  rule_id INTEGER NOT NULL,
  workspace TEXT NOT NULL,
  brand TEXT NOT NULL CHECK (brand IN ('cloudpeak', 'inlume', 'pelicaniq')),
  campaign_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  country TEXT,
  vertical TEXT,
  tech TEXT,
  vars_json TEXT NOT NULL DEFAULT '{}',
  mx_class TEXT CHECK (mx_class IS NULL OR mx_class IN ('microsoft', 'other', 'unknown')),
  elv_result TEXT,
  state TEXT NOT NULL DEFAULT 'candidate' CHECK (state IN ('candidate', 'excluded', 'verified', 'queued', 'uploaded', 'skipped_existing', 'load_failed')),
  exclude_reason TEXT,
  created_at TEXT NOT NULL,
  loaded_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_lg_la_leads_live_domain ON lg_la_leads (workspace, domain) WHERE state IN ('candidate', 'verified', 'queued', 'uploaded');
CREATE INDEX IF NOT EXISTS idx_lg_la_leads_run ON lg_la_leads (run_id, state, id);
CREATE INDEX IF NOT EXISTS idx_lg_la_leads_email ON lg_la_leads (email);
CREATE INDEX IF NOT EXISTS idx_lg_la_leads_created ON lg_la_leads (created_at);

-- lg_la_cursors: where each rule's BuiltWith paging stopped, per technology
-- and country. next_offset is the exact NextOffset string. exhausted_at is
-- set when BuiltWith answered END.
CREATE TABLE IF NOT EXISTS lg_la_cursors (
  rule_id INTEGER NOT NULL,
  tech TEXT NOT NULL,
  country TEXT NOT NULL,
  next_offset TEXT,
  exhausted_at TEXT,
  pulled_total INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (rule_id, tech, country)
);

-- lg_la_bounce_24h: last 24h Instantly analytics per campaign (AD-2, AD-3),
-- upserted by the engine evaluation. Judged only from 300 sends.
CREATE TABLE IF NOT EXISTS lg_la_bounce_24h (
  campaign_id TEXT PRIMARY KEY,
  sent_24h INTEGER NOT NULL DEFAULT 0,
  bounced_24h INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT NOT NULL
);

-- Index on an existing table so the history check against Customizer loads
-- is an index read, not a scan. The only statement outside lg_la_.
CREATE INDEX IF NOT EXISTS lg_cz_rows_domain ON lg_cz_rows (domain);

-- Follow-up TASK-004-024 (code review P1, items 4, 6 and 7).
--
-- lg_la_runs is rebuilt (not altered) to widen the source CHECK with
-- lead411 and recycled: SQLite cannot change a CHECK in place. It is a
-- clean 1:1 copy (same columns, same order, ids kept so lg_la_run_events
-- still point at their runs). New ids continue after MAX(id), not after
-- the old AUTOINCREMENT high-water: the id of a run deleted above MAX(id)
-- can be reused. That is harmless because a run is only ever deleted
-- together with its events and tech-meter rows (prune, and the manual
-- test-row cleanup of 2026-12-04), so nothing points at a freed id. Nothing
-- references lg_la_runs by foreign key and it has no triggers or views.
-- Prod holds a handful of rows.
-- Safe with the live Worker running (it never sends lead411 or recycled).
-- As for the rest of 0069: apply it before the Worker that reads it.
CREATE TABLE lg_la_runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL CHECK (origin IN ('engine', 'script', 'agent')),
  reporter TEXT,
  "trigger" TEXT NOT NULL CHECK ("trigger" IN ('stock_low', 'manual', 'external')),
  rule_id INTEGER,
  campaign_id TEXT,
  campaign_name TEXT,
  workspace TEXT,
  brand TEXT,
  source TEXT NOT NULL CHECK (source IN ('builtwith', 'storeleads', 'lead411', 'recycled', 'other')),
  technologies_json TEXT NOT NULL DEFAULT '[]',
  countries_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'partial', 'failed', 'skipped')),
  stage TEXT CHECK (stage IS NULL OR stage IN ('preflight', 'pulling', 'filtering', 'verifying', 'loading')),
  goal INTEGER,
  pulled INTEGER,
  filtered_out INTEGER,
  eligible INTEGER,
  verified INTEGER,
  loaded INTEGER,
  skipped_existing INTEGER,
  load_failed INTEGER,
  filter_json TEXT,
  verify_json TEXT,
  load_json TEXT,
  stock_before INTEGER,
  stock_after INTEGER,
  failure_code TEXT,
  failure_reason TEXT,
  cursor_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  next_attempt_at TEXT,
  started_at TEXT,
  heartbeat_at TEXT,
  finished_at TEXT,
  alert_state TEXT CHECK (alert_state IS NULL OR alert_state IN ('pending', 'sent', 'dead', 'unconfigured')),
  alert_attempts INTEGER NOT NULL DEFAULT 0,
  alert_claimed_until TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO lg_la_runs_new (id, run_key, origin, reporter, "trigger", rule_id, campaign_id, campaign_name, workspace, brand,
  source, technologies_json, countries_json, status, stage, goal, pulled, filtered_out, eligible,
  verified, loaded, skipped_existing, load_failed, filter_json, verify_json, load_json,
  stock_before, stock_after, failure_code, failure_reason, cursor_json, attempts, lease_until,
  next_attempt_at, started_at, heartbeat_at, finished_at, alert_state, alert_attempts,
  alert_claimed_until, created_at)
  SELECT id, run_key, origin, reporter, "trigger", rule_id, campaign_id, campaign_name, workspace, brand,
  source, technologies_json, countries_json, status, stage, goal, pulled, filtered_out, eligible,
  verified, loaded, skipped_existing, load_failed, filter_json, verify_json, load_json,
  stock_before, stock_after, failure_code, failure_reason, cursor_json, attempts, lease_until,
  next_attempt_at, started_at, heartbeat_at, finished_at, alert_state, alert_attempts,
  alert_claimed_until, created_at
  FROM lg_la_runs;
DROP TABLE lg_la_runs;
ALTER TABLE lg_la_runs_new RENAME TO lg_la_runs;
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_started ON lg_la_runs (started_at, id);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_due ON lg_la_runs (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_rule ON lg_la_runs (rule_id, started_at);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_campaign ON lg_la_runs (campaign_id, started_at);
-- The minute sweep reads pending alerts (laruns DUE_ALERTS_SQL). Partial so
-- it stays tiny: almost every run is NULL, sent or dead.
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_alert_due ON lg_la_runs (alert_state, alert_claimed_until)
  WHERE alert_state = 'pending';

-- lg_la_tech_runs: which run already counted which technology in a
-- BuiltWith period, so any report of a run can meter its technologies
-- (not only the first) and a run is counted once per tech per period.
-- Pruned with its run by the 180-day retention sweep.
CREATE TABLE IF NOT EXISTS lg_la_tech_runs (
  period_start TEXT NOT NULL,
  tech TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  PRIMARY KEY (period_start, tech, run_id)
);
CREATE INDEX IF NOT EXISTS idx_lg_la_tech_runs_run ON lg_la_tech_runs (run_id);
