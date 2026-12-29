-- SDR Ops: the Intent Audit, the Reply SLA page and Fleet
-- Directives. Eight tables, three seeds, one UPDATE. Everything is IF NOT
-- EXISTS and every seed is ON CONFLICT DO NOTHING, so re-applying the file
-- is a no-op. No `;` inside string literals (the test harness splits on it)
-- and no `--` inside them either (it strips line comments first).
--
-- ── One incremental note index feeds two features ────────────────────────
--
-- sdr_ac_notes is the dedupe store for every Adam Stone note the indexer has
-- seen (PK = Pipedrive note id), holding only the classification results and
-- a 160-char head: the HTML body is never stored (7,000 notes per 3 days
-- would be ~15 MB). sdr_ac_deal_rollup is the per-deal "earliest X" table the
-- SLA page reads, maintained in the same DB.batch() as the note insert.
-- Neither page ever calls Pipedrive: /api/sla and /api/audit are D1-only.
--
-- ── Two cursor rows, one table ───────────────────────────────────────────
--
-- `ac_notes` is the live cursor the */10 cron drives, seeded at TODAY on its
-- first run. `ac_backfill` is created only by POST /api/admin/audit/backfill
-- and advanced only by that route (clarifications.md decision 4: the 14-day
-- backfill is a manual admin trigger, never on cron). Hence the status /
-- seed_day / end_day / started_by / started_at / pages_total columns the
-- spec did not have (implementation-plan.md 3).
--
-- ── Lane is a string, never NULL ─────────────────────────────────────────
--
-- Attribution is pipeline-first (sdr_lanes.pipeline_id, updated at the end
-- of this file), then the bot's own report in sdr_deals.lane, then the
-- campaign-prefix rules, and otherwise the literal lane 'unmapped'
-- (decision 1). The UI filters on it, so it is a value, not an absence:
-- every lane column is NOT NULL DEFAULT 'unmapped'. BigShelf (pipeline 73)
-- is deliberately NOT in the rules.
--
-- ── Shadow mode is the default ───────────────────────────────────────────
--
-- sdr_settings seeds intent_audit.mode = 'shadow' with a NULL updated_by:
-- the audit records what it WOULD create and writes nothing to Pipedrive
-- until an admin flips it. An unreadable value also reads as shadow.

-- Feature toggles. One row per key. Read on every audit tick.
CREATE TABLE IF NOT EXISTS sdr_settings (
  key        TEXT PRIMARY KEY,
  -- 'shadow' | 'active' for intent_audit.mode
  value      TEXT NOT NULL,
  -- Admin email, NULL for the seed.
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO sdr_settings (key, value, updated_by, updated_at)
  VALUES ('intent_audit.mode', 'shadow', NULL, '2026-10-02T00:00:00Z')
  ON CONFLICT(key) DO NOTHING;

-- The note cursors. `name` is 'ac_notes' (live, cron-driven) or
-- 'ac_backfill' (admin-route-driven). `day` is the UTC date being paged and
-- `offset` the next `start` for that day.
CREATE TABLE IF NOT EXISTS sdr_ac_note_cursor (
  name           TEXT PRIMARY KEY,
  day            TEXT NOT NULL,
  offset         INTEGER NOT NULL DEFAULT 0,
  -- paging | caught_up | done (done is the backfill's terminal state)
  status         TEXT NOT NULL DEFAULT 'paging',
  -- The day the cursor was seeded at. The live row's value is the
  -- backfill's exclusive end.
  seed_day       TEXT,
  -- Backfill only.
  end_day        TEXT,
  started_by     TEXT,
  started_at     TEXT,
  pages_total    INTEGER NOT NULL DEFAULT 0,
  -- Newest note id indexed (dedupe aid, display) and its add_time.
  last_note_id   INTEGER,
  last_add_time  TEXT,
  last_run_at    TEXT,
  pages_last_run INTEGER,
  -- Never a URL: Pipedrive URLs carry the api_token.
  last_error     TEXT
);

-- Every Adam Stone note the indexer has seen. PK = Pipedrive note id: THE
-- dedupe key, so an overlapping page or a backfill re-read inserts nothing.
-- Pruned to ACNOTES_RETENTION_DAYS on add_time.
CREATE TABLE IF NOT EXISTS sdr_ac_notes (
  note_id    INTEGER PRIMARY KEY,
  deal_id    INTEGER,
  person_id  INTEGER,
  -- Normalised to ISO 'YYYY-MM-DDTHH:MM:SSZ'.
  add_time   TEXT NOT NULL,
  -- Head matches an inbound marker.
  inbound    INTEGER NOT NULL DEFAULT 0,
  -- A reply marker and NOT inbound.
  reply      INTEGER NOT NULL DEFAULT 0,
  -- cap-final | GATE-HOLD | zero-send
  cap        INTEGER NOT NULL DEFAULT 0,
  -- Inbound only: PHONE_REQUEST | AVAILABILITY | OTHER
  intent     TEXT,
  lane       TEXT NOT NULL DEFAULT 'unmapped',
  -- Inbound only: the Campaign line, at most 120 chars.
  campaign   TEXT,
  -- First 160 chars of the stripped text (rendered on the SLA page).
  head       TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sdr_acn_deal ON sdr_ac_notes (deal_id, add_time);
CREATE INDEX IF NOT EXISTS idx_sdr_acn_add  ON sdr_ac_notes (add_time);

-- One row per deal with any indexed note: the "earliest" columns the SLA
-- computation reads. Notes are applied in add_time order, once each, so the
-- columns are monotone. The pd_* columns cache ONE GET /deals/{id} per deal
-- (lane attribution needs the pipeline, which notes do not carry); the
-- partial index is the "still needs a lookup" work queue, capped per run
-- and given up after 3 attempts. Pruned to ROLLUP_RETENTION_DAYS on
-- first_inbound_at.
CREATE TABLE IF NOT EXISTS sdr_ac_deal_rollup (
  deal_id               INTEGER PRIMARY KEY,
  lane                  TEXT NOT NULL DEFAULT 'unmapped',
  -- pipeline | bot | campaign | unmapped
  lane_source           TEXT,
  campaign              TEXT,
  first_inbound_at      TEXT,
  first_inbound_head    TEXT,
  -- Earliest reply note strictly after first_inbound_at.
  first_reply_at        TEXT,
  first_reply_head      TEXT,
  cap_at                TEXT,
  cap_head              TEXT,
  -- Earliest inbound strictly after cap_at, and the earliest reply after
  -- THAT one.
  inbound_after_cap_at  TEXT,
  reply_after_cap_at    TEXT,
  reply_after_cap_head  TEXT,
  pd_pipeline_id        INTEGER,
  -- open | won | lost | deleted, from the same lookup.
  pd_status             TEXT,
  pd_person_id          INTEGER,
  pd_lookup_attempts    INTEGER NOT NULL DEFAULT 0,
  pd_looked_up_at       TEXT,
  updated_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sdr_acr_inbound ON sdr_ac_deal_rollup (first_inbound_at);
CREATE INDEX IF NOT EXISTS idx_sdr_acr_lookup  ON sdr_ac_deal_rollup (pd_lookup_attempts)
  WHERE pd_pipeline_id IS NULL;

-- One row per (deal, intent): THE dedupe rule. A second inbound note on the
-- same deal with the same intent never produces a second task. `action` is
-- the state machine of spec 7.1; every transition is a single guarded
-- UPDATE on action = 'pending'. 'skipped_stale' (not in the spec) is the
-- active-mode guard: a flagged note older than AUDIT_ACTIVE_BACKFILL_HOURS
-- is never turned into a Pipedrive task.
CREATE TABLE IF NOT EXISTS sdr_intent_audit (
  deal_id              INTEGER NOT NULL,
  intent               TEXT    NOT NULL CHECK (intent IN ('PHONE_REQUEST', 'AVAILABILITY')),
  note_id              INTEGER NOT NULL,
  person_id            INTEGER,
  lane                 TEXT    NOT NULL DEFAULT 'unmapped',
  note_add_time        TEXT    NOT NULL,
  detected_at          TEXT    NOT NULL,
  -- note_add_time + INTENT_GRACE_MINUTES
  check_after          TEXT    NOT NULL,
  checked_at           TEXT,
  action               TEXT    NOT NULL DEFAULT 'pending'
                         CHECK (action IN ('pending', 'exists', 'would_create', 'created',
                                           'skipped_closed', 'skipped_stale', 'failed')),
  created_activity_id  INTEGER,
  existing_activity_id INTEGER,
  -- 'sent' | 'none' at check time
  ac_reply_status      TEXT,
  -- First 300 chars of the cleaned reply body.
  verbatim             TEXT    NOT NULL,
  attempts             INTEGER NOT NULL DEFAULT 0,
  -- Never a URL (token).
  last_error           TEXT,
  PRIMARY KEY (deal_id, intent)
);

CREATE INDEX IF NOT EXISTS idx_sdr_ia_detected ON sdr_intent_audit (detected_at);
CREATE INDEX IF NOT EXISTS idx_sdr_ia_pending  ON sdr_intent_audit (check_after) WHERE action = 'pending';

-- Campaign-prefix fallback for lane attribution, used only while a deal's
-- pipeline is still unknown. Longest matching prefix wins. Rows, not
-- constants: a new campaign is an INSERT, not a redeploy. No BigShelf row:
-- its pipeline (73) belongs to no lane and stays 'unmapped' (decision 1).
CREATE TABLE IF NOT EXISTS sdr_lane_campaign_rules (
  -- Matched against the start of the Campaign line.
  prefix TEXT PRIMARY KEY COLLATE NOCASE,
  -- sdr_lanes.key
  lane   TEXT NOT NULL,
  note   TEXT
);

INSERT INTO sdr_lane_campaign_rules (prefix, lane, note) VALUES
  ('Westpeak ', 'westi',   'Westpeak Wordpress / Ecomm / Recycled campaigns'),
  ('Wayback ',  'westi',   'Wayback eComm, pipeline 12 Westpeak/Wayback'),
  ('SC v17 ',   'saleout', 'SalesCanyon outbound WS-2 campaigns'),
  ('PLQ ',      'plqi',    'PLQ Outbound NV / New B2B mix / b-recycled'),
  ('Inlume',    'inlu',    'Inlume Discover Ways / Consult'),
  ('Bryt ',     'bry',     'Bryt eComm')
ON CONFLICT(prefix) DO NOTHING;

-- A directive is one admin-authored message fanned out to the SDR agents'
-- orchestrator sessions via the one JetHatch write (postSessionMessage).
-- `message` is what was actually sent (header + body), kept verbatim so the
-- history is honest. The per-agent ledger is the cooldown and daily-cap
-- source: cooldown = newest ok = 1 row per agent (a failed or skipped
-- delivery never locks the agent), cap = COUNT(ok = 1) since UTC midnight.
CREATE TABLE IF NOT EXISTS sdr_directives (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Admin email.
  author       TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  target_mode  TEXT    NOT NULL CHECK (target_mode IN ('all', 'selected')),
  -- JSON array of lane keys as requested.
  targets_json TEXT    NOT NULL,
  -- The markdown as typed, at most DIRECTIVE_MAX_BYTES.
  body         TEXT    NOT NULL,
  message      TEXT    NOT NULL,
  delivered    INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sdr_directive_deliveries (
  directive_id INTEGER NOT NULL,
  agent_id     TEXT    NOT NULL,
  agent_name   TEXT,
  lane         TEXT,
  -- NULL when skipped for no session.
  session_id   TEXT,
  -- 1 delivered (2xx), 0 failed or skipped.
  ok           INTEGER NOT NULL,
  -- 1 when not attempted (cooldown / no session).
  skipped      INTEGER NOT NULL DEFAULT 0,
  -- src/jethatch.ts detail, or 'cooldown' / 'no_orchestrator_session'.
  error        TEXT,
  -- Upstream id when the body parsed.
  message_id   TEXT,
  sent_at      TEXT    NOT NULL,
  PRIMARY KEY (directive_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_sdr_dd_agent ON sdr_directive_deliveries (agent_id, sent_at DESC);

-- ── sdr_lanes.pipeline_id: pipeline-first attribution (decision 1) ────────
--
-- 0011 seeded westi = 12 and BOTH saleout and salein = 63, with plqi / inlu
-- / bry NULL, and laneForPipeline() in src/reconcile.ts answers null for a
-- pipeline two lanes claim. Verified against Pipedrive: 63 is SalesCanyon
-- outbound and 66 is SalesCanyon inbound. SIDE EFFECT, intended: the nightly
-- reconcile now attributes an untouched pipeline-63 deal to saleout instead
-- of leaving it unattributed. westi (12) and saleout (63) are not touched.
UPDATE sdr_lanes SET pipeline_id = 37 WHERE key = 'inlu';
UPDATE sdr_lanes SET pipeline_id = 45 WHERE key = 'bry';
UPDATE sdr_lanes SET pipeline_id = 59 WHERE key = 'plqi';
UPDATE sdr_lanes SET pipeline_id = 66 WHERE key = 'salein';
