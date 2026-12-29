-- Lead Automation, Phase 1 monitoring (2026-12-04, spec 5.1, plan AD-1).
-- The run ledger every lead-load run writes to, whether the engine started
-- it (Phase 2) or an external loader reported it through
-- POST /api/ingest/lead-load-run. Three tables, all prefixed lg_la_.
-- Phase 2 tables (rules, rule log, leads, cursors, 24h bounce) land in 0069
-- so this file can ship alone and never needs editing.
--
-- lg_la_runs: one row per run. run_key is the reporter idempotency key
-- (or la_ULID for engine runs), unique so a re-POST upserts the same row.
-- Engine-only columns (rule_id, goal, cursor_json, lease_until,
-- next_attempt_at) stay NULL for reported runs. Counters are NULL until
-- reported or reached. alert_state NULL means no alert was claimed yet, the
-- claim is the guarded UPDATE that moves it to pending.
-- No sdr_settings seed: lead_automation.engine absent means off.
CREATE TABLE IF NOT EXISTS lg_la_runs (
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
  source TEXT NOT NULL CHECK (source IN ('builtwith', 'storeleads', 'other')),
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
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_started ON lg_la_runs (started_at, id);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_due ON lg_la_runs (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_rule ON lg_la_runs (rule_id, started_at);
CREATE INDEX IF NOT EXISTS idx_lg_la_runs_campaign ON lg_la_runs (campaign_id, started_at);

-- lg_la_run_events: the timeline of one run, read in id order. At most 60
-- per run (older retry events collapse into a count, enforced in code).
CREATE TABLE IF NOT EXISTS lg_la_run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('created', 'stage', 'retry', 'finished', 'alert', 'reported')),
  stage TEXT,
  detail_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lg_la_run_events_run ON lg_la_run_events (run_id, id);

-- lg_la_tech_usage: BuiltWith technology-slot meter. One row per primary
-- technology first used in a billing period. via says who used it.
CREATE TABLE IF NOT EXISTS lg_la_tech_usage (
  period_start TEXT NOT NULL,
  tech TEXT NOT NULL,
  first_used_at TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  via TEXT NOT NULL CHECK (via IN ('outbound-deck', 'reported')),
  PRIMARY KEY (period_start, tech)
);
