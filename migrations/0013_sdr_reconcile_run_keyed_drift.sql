-- Reconcile write protocol (implementation-plan A8, SEC-036, RECON-U-049/050):
-- the run row is inserted FIRST as `running`, the drift rows are written
-- tagged with that run id across as many D1 batches as they need, and the
-- final statement of the LAST batch flips the row to `done`. That UPDATE is
-- the commit point. Readers select drift only for the newest `done` run, so
-- a batch that fails half-way leaves a `failed` run beside the previous
-- run's intact findings -- never a `done` run pointing at half a rebuild.
--
-- Two schema facts stood in the way, both fixed here by copy-swap (SQLite
-- cannot alter a CHECK or a PRIMARY KEY in place; same pattern as 0011):
--
--   1. sdr_reconcile_runs.outcome forbade `running`.
--   2. sdr_deal_drift was keyed on deal_id alone, so a new run's rows could
--      not coexist with the previous done run's rows during the rebuild.
--      The key is now (run_id, deal_id); one finding per deal PER RUN.
--
-- Every existing row is carried over. Ids are preserved (explicit ids into an
-- AUTOINCREMENT table advance sqlite_sequence; RENAME carries the entry).
-- No `;` inside string literals (the test harness splits on it).

CREATE TABLE IF NOT EXISTS sdr_reconcile_runs_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT    NOT NULL,
  finished_at   TEXT,
  -- `running` = inserted, not yet committed. A crashed isolate can leave one
  -- behind: the next run marks it failed(abandoned) before it starts.
  outcome       TEXT    NOT NULL CHECK (outcome IN ('running', 'done', 'skipped', 'failed')),
  skip_reason   TEXT,
  quota_level   TEXT,
  quota_percent INTEGER,
  pages         INTEGER,
  deals_scanned INTEGER,
  in_scope      INTEGER,
  drift_status  INTEGER,
  drift_stage   INTEGER,
  untouched     INTEGER,
  orphans       INTEGER,
  last_error    TEXT,
  scan_complete INTEGER
);

INSERT INTO sdr_reconcile_runs_new (id, started_at, finished_at, outcome, skip_reason, quota_level,
  quota_percent, pages, deals_scanned, in_scope, drift_status, drift_stage, untouched, orphans,
  last_error, scan_complete)
  SELECT id, started_at, finished_at, outcome, skip_reason, quota_level, quota_percent, pages,
    deals_scanned, in_scope, drift_status, drift_stage, untouched, orphans, last_error, scan_complete
  FROM sdr_reconcile_runs;

DROP TABLE sdr_reconcile_runs;

ALTER TABLE sdr_reconcile_runs_new RENAME TO sdr_reconcile_runs;

-- One finding per deal PER RUN. Rows of a run that never reached `done` are
-- invisible to readers and swept by the next done run's prune.
CREATE TABLE IF NOT EXISTS sdr_deal_drift_new (
  run_id          INTEGER NOT NULL,
  deal_id         INTEGER NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('status', 'stage', 'untouched', 'orphan')),
  lane            TEXT,
  bot_value       TEXT,
  pipedrive_value TEXT,
  pd_title        TEXT,
  pd_stage_id     INTEGER,
  detected_at     TEXT    NOT NULL,
  PRIMARY KEY (run_id, deal_id)
);

INSERT INTO sdr_deal_drift_new (run_id, deal_id, kind, lane, bot_value, pipedrive_value, pd_title, pd_stage_id, detected_at)
  SELECT run_id, deal_id, kind, lane, bot_value, pipedrive_value, pd_title, pd_stage_id, detected_at
  FROM sdr_deal_drift;

DROP TABLE sdr_deal_drift;

ALTER TABLE sdr_deal_drift_new RENAME TO sdr_deal_drift;
