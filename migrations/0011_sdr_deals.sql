-- SDR process state (Layer 1 + Layer 2): what the six SDR
-- agents report about each Pipedrive deal, the derived per-deal row the Deals
-- tab reads, and the nightly reconcile that checks the derived rows against
-- Pipedrive itself.
--
-- ── Events are the source of truth; deals are a cache of them ───────────────
--
-- sdr_deal_events is APPEND-ONLY. Every POST /api/ingest/sdr-event that
-- passes auth and names a known lane lands here exactly once, keyed on
-- `event_id` (UNIQUE): a retried POST inserts nothing, and the derived row
-- therefore moves nothing -- exactly-once is a property of this index, not of
-- a read-before-write. sdr_deals is derived from the applied events by
-- deriveDeal() in src/sdrevents.ts and can be rebuilt from this table.
--
-- ── Why the lanes are rows, not constants ───────────────────────────────────
--
-- Same reason as sdr_pipedrive_users: adding or pausing an agent is an
-- UPDATE against the live database, not a redeploy. `active = 0` makes the
-- lane's events 202 `unknown_agent` (counted) and hides it from the tab.
CREATE TABLE IF NOT EXISTS sdr_lanes (
  -- The value the agent sends as `agent`. NOCASE so `WESTI` finds `westi`.
  key         TEXT PRIMARY KEY COLLATE NOCASE,
  label       TEXT    NOT NULL,
  -- A label on the lane, never a key (clarifications.md).
  brand       TEXT,
  -- The Pipedrive pipeline this lane works, where known. Used by the
  -- reconcile to attribute an untouched deal to a lane; NULL = unconfirmed.
  pipeline_id INTEGER,
  stage_id    INTEGER,
  active      INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL
);

INSERT INTO sdr_lanes (key, label, brand, pipeline_id, stage_id, active, sort_order) VALUES
  ('westi',   'Westi',   'Westpeak',                     12, NULL, 1, 1),
  ('saleout', 'Saleout', 'SalesCanyon outbound',         63, 431,  1, 2),
  ('salein',  'Salein',  'SalesCanyon inbound (Gmail)',  63, NULL, 1, 3),
  ('plqi',    'plqi',    'plqi',                         NULL, NULL, 1, 4),
  ('inlu',    'Inlu',    'Inlu',                         NULL, NULL, 1, 5),
  ('bry',     'Bry',     'Bry',                          NULL, NULL, 1, 6)
ON CONFLICT(key) DO NOTHING;

CREATE TABLE IF NOT EXISTS sdr_deal_events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Caller-supplied, or derived server-side from
  -- agent|kind|deal_id|action|occurred_at. THE EXACTLY-ONCE INDEX.
  event_id          TEXT    NOT NULL UNIQUE,
  -- Lane key, lowercased.
  agent             TEXT    NOT NULL,
  kind              TEXT    NOT NULL CHECK (kind IN ('deal', 'cycle')),
  -- NULL for a cycle summary.
  deal_id           INTEGER,
  -- One of ACTIONS in src/sdrevents.ts, or 'other' with the original string
  -- kept in `raw`. NULL for a cycle.
  action            TEXT,
  phase             TEXT,
  fu_count          INTEGER,
  -- The explicit status the event carried, if any. Explicit wins over the
  -- action-implied one in deriveDeal().
  status            TEXT,
  hold_reason       TEXT,
  lost_reason       TEXT,
  instantly_send_id TEXT,
  person_email      TEXT,
  note              TEXT,
  -- Cycle only: the orchestrator's prose, and the counters as JSON.
  summary           TEXT,
  cycle_json        TEXT,
  session_id        TEXT,
  run_id            TEXT,
  -- The caller's clock (or receipt time when absent); ours.
  occurred_at       TEXT    NOT NULL,
  received_at       TEXT    NOT NULL,
  -- 1 when this event moved sdr_deals; 0 for a cycle or an out-of-order event.
  applied           INTEGER NOT NULL DEFAULT 0,
  -- The body as received, truncated to RAW_MAX_CHARS. NEVER the bearer.
  raw               TEXT
);

CREATE INDEX IF NOT EXISTS idx_sdr_ev_deal     ON sdr_deal_events (deal_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sdr_ev_kind     ON sdr_deal_events (kind, agent, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sdr_ev_received ON sdr_deal_events (received_at);

-- One row per Pipedrive deal. Written ONLY by the applied-event upsert in
-- src/sdrevents.ts and the reconcile's pd_* refresh in src/reconcile.ts. No
-- FK from the events table: the two are written in one batch and a replayed
-- event must not fail on a missing parent.
CREATE TABLE IF NOT EXISTS sdr_deals (
  deal_id         INTEGER PRIMARY KEY,
  -- The agent that last reported. A second lane reporting the same deal
  -- takes over and stamps lane_changed_at, so the hand-off is visible.
  lane            TEXT    NOT NULL,
  lane_changed_at TEXT,
  phase           TEXT,
  fu_count        INTEGER NOT NULL DEFAULT 0 CHECK (fu_count BETWEEN 0 AND 5),
  status          TEXT    NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'lost', 'won', 'handoff')),
  last_action     TEXT,
  -- Sub-flags on an open deal, orthogonal to status (spec 7.1).
  hold_reason     TEXT,
  raised_at       TEXT,
  lost_reason     TEXT,
  failed_at       TEXT,
  person_email    TEXT,
  -- Applied events only.
  event_count     INTEGER NOT NULL DEFAULT 0,
  first_seen_at   TEXT,
  last_event_at   TEXT,
  -- The replay guard: the upsert is refused in SQL when this already equals
  -- the incoming event_id.
  last_event_id   TEXT,
  updated_at      TEXT,
  -- What Pipedrive said at the last reconcile. NULL until the first sweep
  -- has seen the deal.
  pd_status       TEXT,
  pd_stage_id     INTEGER,
  pd_pipeline_id  INTEGER,
  pd_owner_id     INTEGER,
  pd_title        TEXT,
  pd_updated_at   TEXT,
  pd_seen_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_sdr_deals_lane_status ON sdr_deals (lane, status);
CREATE INDEX IF NOT EXISTS idx_sdr_deals_raised ON sdr_deals (raised_at) WHERE raised_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sdr_deals_last ON sdr_deals (last_event_at);

-- One row per reconcile attempt, INCLUDING the skipped ones: a budget skip is
-- news the tab has to show ("not checked since Tuesday, quota amber"), and a
-- run that was never recorded reads as a run that never happened. Pruned to
-- RECONCILE_RUNS_KEEP by the writer.
CREATE TABLE IF NOT EXISTS sdr_reconcile_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT    NOT NULL,
  finished_at   TEXT,
  outcome       TEXT    NOT NULL CHECK (outcome IN ('done', 'skipped', 'failed')),
  -- quota_amber / quota_red / quota_unknown / too_soon / unconfigured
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
  -- Never the request URL: it carries the api_token (src/pipedrive.ts).
  last_error    TEXT
);

-- Rebuilt in full by every DONE run, inside the same batch as the run row, so
-- a reader never sees half a rebuild. A skipped or failed run leaves the
-- previous findings in place, with their age visible via the run row.
CREATE TABLE IF NOT EXISTS sdr_deal_drift (
  deal_id         INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('status', 'stage', 'untouched', 'orphan')),
  lane            TEXT,
  -- The human-readable pair the page renders verbatim.
  bot_value       TEXT,
  pipedrive_value TEXT,
  pd_title        TEXT,
  pd_stage_id     INTEGER,
  detected_at     TEXT    NOT NULL
);

-- ── The one rebuild: sdr_ingest_rejections loses its route CHECK (GAP-1) ────
--
-- 0005 pinned `route IN ('conversion', 'transcript')`. The new route counts
-- its drops through the same recordRejection(), and with the CHECK in place
-- that INSERT throws, the counter swallows it, and an unknown_agent flood is
-- invisible on /api/health -- for exactly the caller most likely to be
-- misconfigured. SQLite cannot drop a CHECK in place, hence copy-swap. Same
-- columns, same PK; the 48h prune and the 24h SUM are unchanged.
CREATE TABLE IF NOT EXISTS sdr_ingest_rejections_new (
  hour_bucket TEXT    NOT NULL,
  route       TEXT    NOT NULL,
  code        TEXT    NOT NULL,
  hits        INTEGER NOT NULL DEFAULT 0,
  last_at     TEXT    NOT NULL,
  last_detail TEXT,
  PRIMARY KEY (hour_bucket, route, code)
);

INSERT INTO sdr_ingest_rejections_new (hour_bucket, route, code, hits, last_at, last_detail)
  SELECT hour_bucket, route, code, hits, last_at, last_detail FROM sdr_ingest_rejections;

DROP TABLE sdr_ingest_rejections;

ALTER TABLE sdr_ingest_rejections_new RENAME TO sdr_ingest_rejections;
