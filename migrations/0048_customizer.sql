-- Outbound Deck Customizer (2026-11-12): admins upload a BuiltWith or StoreLeads
-- export, the leadgen host pulls it, runs the legacy personalization pipeline
-- and posts the rows back for review, then a load drain sends the approved
-- rows to Instantly. Four tables, all prefixed lg_cz_.
--
-- lg_cz_jobs: one row per upload. state = queued, running, ready, failed,
-- cancelled, loaded, loaded_partial. The load lifecycle lives only in
-- load_state (queued, running, done, partial, failed). load_run numbers each
-- load request so a retried Instantly chunk rebuilds the same row set.
-- complete_mismatches counts host complete calls whose row count did not
-- match, the second one fails the job.
CREATE TABLE IF NOT EXISTS lg_cz_jobs (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  profile TEXT NOT NULL,
  source TEXT NOT NULL,
  workspace TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  stage TEXT,
  stage_done INTEGER NOT NULL DEFAULT 0,
  stage_total INTEGER NOT NULL DEFAULT 0,
  input_rows INTEGER NOT NULL DEFAULT 0,
  result_rows INTEGER,
  attempt INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  heartbeat_at TEXT,
  ready_at TEXT,
  complete_mismatches INTEGER NOT NULL DEFAULT 0,
  load_state TEXT,
  load_run INTEGER NOT NULL DEFAULT 0,
  load_attempts INTEGER NOT NULL DEFAULT 0,
  load_campaign_id TEXT,
  load_campaign_name TEXT,
  load_requested_by TEXT,
  load_requested_at TEXT,
  load_lease_until TEXT,
  load_finished_at TEXT,
  load_uploaded INTEGER NOT NULL DEFAULT 0,
  load_skipped INTEGER NOT NULL DEFAULT 0,
  load_failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS lg_cz_jobs_state ON lg_cz_jobs (state, created_at);

-- lg_cz_rows: one row per personalized lead. (job_id, seq, idx) is the host's
-- chunk number plus row index, so a retried chunk POST inserts nothing.
-- domain is the normalized website, used for the one-lead-per-company rule.
-- exclude_reason = dnc, elv_catch_all, elv_invalid, elv_unknown,
-- nothing_extracted, bad_examples, bad_email, duplicate_email or
-- duplicate_domain. load_status = NULL, queued, uploaded, skipped or failed.
CREATE TABLE IF NOT EXISTS lg_cz_rows (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  services TEXT NOT NULL DEFAULT '',
  examples TEXT NOT NULL DEFAULT '',
  elv_result TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}',
  dnc INTEGER NOT NULL DEFAULT 0,
  loadable INTEGER NOT NULL DEFAULT 0,
  exclude_reason TEXT,
  review TEXT NOT NULL DEFAULT 'pending',
  edited INTEGER NOT NULL DEFAULT 0,
  edited_by TEXT,
  edited_at TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  load_status TEXT,
  load_run INTEGER NOT NULL DEFAULT 0,
  loaded_at TEXT,
  UNIQUE (job_id, seq, idx)
);
CREATE INDEX IF NOT EXISTS lg_cz_rows_review ON lg_cz_rows (job_id, loadable, review);
CREATE INDEX IF NOT EXISTS lg_cz_rows_load ON lg_cz_rows (job_id, load_status);

-- lg_cz_events: the audit trail (uploaded, claimed, stage, ready, failed,
-- approved, load_requested, loaded). actor is an admin email or host.
CREATE TABLE IF NOT EXISTS lg_cz_events (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lg_cz_events_job ON lg_cz_events (job_id, id);

-- lg_cz_host: the single row the host stamps on every call.
CREATE TABLE IF NOT EXISTS lg_cz_host (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_at TEXT,
  running INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO lg_cz_host (id, running) VALUES (1, 0);
