-- Mailbox Health Bar (2026-11-01, spec section 7).
-- TASK-004-020 folded the former 0030 (alert flush claims) and 0031
-- (scoring-phase state) into this file: none of the three had been applied
-- to any remote D1 (decisions M1). Apply this ONE file before the Worker.
--
-- WHY THESE TABLES
--
-- The sweep reads ~6,200 Instantly mailboxes across six workspaces in pages
-- of at most 25 calls per minute tick, so a sweep spans many ticks and must
-- resume from D1 (sdr_mh_sweeps.cursor_json), never from isolate memory.
-- Every daily-budget claim is one guarded UPDATE on sdr_mh_calls
-- (WHERE calls < cap, changes === 1), never a JS check on a stale read.
--
-- Decisions carried by the columns (run decisions.md):
--   S1/C5  a mailbox is REMOVED only after missing_sweeps reaches 2 COMPLETE
--          sweeps of ITS workspace, and red_streak / level transitions only
--          advance when its workspace finished (last_scored_sweep_id). A
--          failed workspace freezes its mailboxes as they are.
--   S4     budget_exhausted and scope_missing events fire once per workspace
--          per UTC day: sdr_mh_calls.budget_event_at / scope_event_at are
--          claimed with WHERE ... IS NULL.
--   D2     the server sends a level per component: component_levels_json on
--          mailboxes and domains, written by the scorer, never derived in JS.
--   D3     "Would have acted" pages over sdr_mh_guard_events and
--          sdr_mh_events with a combined cursor (occurred_at, source, id):
--          both tables carry (time, id) indexes so the keyset is exact.
--   D1     sdr_mh_events carries lane so the actions feed can filter by lane.
--   C3/A2  sdr_mh_domains.prev_level + level_since let the scorer tell a
--          first sighting (baseline, no Slack) from a real turn to red.
--
-- PII: no reply body is stored anywhere here. Spam reports keep the matched
-- phrase only (<= 120 chars), event detail is <= 300 chars.
--
-- sdr_reply_deadlines gains eaccount (GAP-2: the receiving mailbox, when the
-- listener sends it). sdr_sent_replies gains two indexes for the dead-thread
-- and send-spike queries. sdr_settings gets the scoring weights and the
-- persona name aliases, seeded with ON CONFLICT DO NOTHING so a re-apply
-- never resets an operator's edit.
--
-- Rules: IF NOT EXISTS everywhere, ISO-8601 UTC strings for time, and no
-- semicolon or double dash inside a string literal (the test harness splits
-- on the semicolon).

-- Latest state per mailbox. Raw Instantly columns are written by the
-- accounts/analytics phases (seen_sweep_id marks this sweep's sighting),
-- the score columns by the scoring phase.
CREATE TABLE IF NOT EXISTS sdr_mh_mailboxes (
  email                 TEXT PRIMARY KEY,
  workspace             TEXT NOT NULL,
  domain                TEXT NOT NULL,
  lane                  TEXT NOT NULL DEFAULT 'unmapped',
  first_name            TEXT,
  last_name             TEXT,
  status                INTEGER,
  warmup_status         INTEGER,
  warmup_score          REAL,
  provider_code         INTEGER,
  daily_limit           INTEGER,
  instantly_created_at  TEXT,
  sent_7d               INTEGER,
  bounced_7d            INTEGER,
  spam_14d              INTEGER NOT NULL DEFAULT 0,
  threads_gone_7d       INTEGER NOT NULL DEFAULT 0,
  score                 INTEGER,
  level                 TEXT NOT NULL DEFAULT 'unrated'
                          CHECK (level IN ('green', 'yellow', 'red', 'unrated')),
  level_since           TEXT,
  components_json       TEXT,
  -- D2: {"bounces":"green","spam":"red",...}
  component_levels_json TEXT,
  -- Consecutive scored sweeps in red (shadow bench rule: 2).
  red_streak            INTEGER NOT NULL DEFAULT 0,
  bench                 TEXT NOT NULL DEFAULT 'none'
                          CHECK (bench IN ('none', 'would_bench', 'paused')),
  bench_since           TEXT,
  -- Last would_bench event, for the at-most-once-per-24h rule.
  bench_event_at        TEXT,
  -- Sweep that last saw this mailbox in its workspace's account list.
  seen_sweep_id         INTEGER,
  -- Sweep that last scored it (C5: frozen while its workspace fails).
  last_scored_sweep_id  INTEGER,
  -- Complete sweeps of its workspace without it (S1: removed at 2).
  missing_sweeps        INTEGER NOT NULL DEFAULT 0,
  removed_at            TEXT,
  -- Scoring-phase state (folded from 0031, TASK-004-009/020). The accounts
  -- upsert stores the old workspace in prev_workspace when a later sweep
  -- sees the mailbox elsewhere (L2); the scorer emits moved and clears it.
  -- snapshot_json = the exact MhSnapshot the last scoring wrote (NULL =
  -- never scored = first sighting, C3), because the upsert overwrites the
  -- raw status columns before scoring runs.
  prev_workspace        TEXT,
  prev_level            TEXT,
  snapshot_json         TEXT,
  badges_json           TEXT,
  first_seen_at         TEXT NOT NULL,
  last_seen_at          TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_level ON sdr_mh_mailboxes (level, score);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_domain ON sdr_mh_mailboxes (domain);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_ws_lane ON sdr_mh_mailboxes (workspace, lane);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_seen ON sdr_mh_mailboxes (last_seen_at);
-- Keyset pages of the scorer (folded from 0031).
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_seen_sweep ON sdr_mh_mailboxes (seen_sweep_id, email);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_mailboxes_scored ON sdr_mh_mailboxes (last_scored_sweep_id, domain);

-- Domain roll-up + DNS. workspace/lane = the most common among its mailboxes.
CREATE TABLE IF NOT EXISTS sdr_mh_domains (
  domain                TEXT PRIMARY KEY,
  workspace             TEXT,
  lane                  TEXT NOT NULL DEFAULT 'unmapped',
  mailboxes             INTEGER NOT NULL DEFAULT 0,
  rated                 INTEGER NOT NULL DEFAULT 0,
  score                 INTEGER,
  level                 TEXT NOT NULL DEFAULT 'unrated'
                          CHECK (level IN ('green', 'yellow', 'red', 'unrated')),
  -- Level on the previous scored sweep, NULL on first sighting (C3, A2).
  prev_level            TEXT,
  level_since           TEXT,
  components_json       TEXT,
  component_levels_json TEXT,
  spf                   TEXT NOT NULL DEFAULT 'unknown' CHECK (spf IN ('pass', 'fail', 'unknown')),
  dkim                  TEXT NOT NULL DEFAULT 'unknown' CHECK (dkim IN ('pass', 'fail', 'unknown')),
  dmarc                 TEXT NOT NULL DEFAULT 'unknown' CHECK (dmarc IN ('pass', 'fail', 'unknown')),
  dns_detail            TEXT,
  dns_checked_at        TEXT,
  dns_due_at            TEXT,
  -- Last scored snapshot incl. the last NON-unknown DNS state per record
  -- (H2), and the scorer's badges (folded from 0031).
  snapshot_json         TEXT,
  badges_json           TEXT,
  updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_domains_level ON sdr_mh_domains (level, score);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_domains_dns_due ON sdr_mh_domains (dns_due_at);

-- Last value of each UTC day per mailbox / domain / fleet (ON CONFLICT DO
-- UPDATE). Pruned after MH_HISTORY_DAYS.
CREATE TABLE IF NOT EXISTS sdr_mh_history (
  scope  TEXT NOT NULL CHECK (scope IN ('mailbox', 'domain', 'fleet')),
  key    TEXT NOT NULL,
  day    TEXT NOT NULL,
  score  INTEGER,
  level  TEXT,
  PRIMARY KEY (scope, key, day)
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_history_day ON sdr_mh_history (day);

-- Damage feed + shadow benches. detail <= 300 chars. Pruned after 30 days.
CREATE TABLE IF NOT EXISTS sdr_mh_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL,
  severity   TEXT NOT NULL CHECK (severity IN ('damage', 'heal', 'info')),
  hp_delta   INTEGER,
  workspace  TEXT,
  lane       TEXT,
  domain     TEXT,
  email      TEXT,
  detail     TEXT,
  shadow     INTEGER NOT NULL DEFAULT 0,
  sweep_id   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_events_at ON sdr_mh_events (at, id);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_events_domain ON sdr_mh_events (domain, at);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_events_kind ON sdr_mh_events (kind, at, id);

-- Lead spam reports from the reply-sla hop. eaccount NULL = not resolved yet:
-- the sweep retries MH_SPAM_RESOLVE_ATTEMPTS times, then attributes to the
-- domain when derivable, else 'unattributed'. phrase = the matched phrase only.
CREATE TABLE IF NOT EXISTS sdr_mh_spam_reports (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace        TEXT NOT NULL,
  lead_email       TEXT NOT NULL,
  email_id         TEXT NOT NULL,
  eaccount         TEXT,
  domain           TEXT,
  -- NULL while resolving, then 'mailbox' | 'domain' | 'unattributed'.
  attribution      TEXT CHECK (attribution IS NULL OR attribution IN ('mailbox', 'domain', 'unattributed')),
  phrase           TEXT,
  received_at      TEXT NOT NULL,
  resolve_attempts INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  UNIQUE (workspace, email_id)
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_spam_eaccount ON sdr_mh_spam_reports (eaccount, received_at);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_spam_domain ON sdr_mh_spam_reports (domain, received_at);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_spam_unresolved ON sdr_mh_spam_reports (attribution, resolve_attempts);
-- Code review N3: the sibling-spam count and the 14-day window read by time.
CREATE INDEX IF NOT EXISTS idx_sdr_mh_spam_received ON sdr_mh_spam_reports (received_at);

-- Every guard decision on send-reply. No body text (PII). Pruned > 30 days.
CREATE TABLE IF NOT EXISTS sdr_mh_guard_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL,
  guard         TEXT NOT NULL CHECK (guard IN ('right_mailbox', 'persona_name')),
  mode          TEXT NOT NULL CHECK (mode IN ('shadow', 'active')),
  decision      TEXT NOT NULL
                  CHECK (decision IN ('pass', 'would_block', 'blocked', 'unknown', 'no_signoff')),
  workspace     TEXT,
  agent         TEXT,
  lane          TEXT,
  deal_id       INTEGER,
  reply_to_uuid TEXT,
  eaccount      TEXT,
  expected      TEXT,
  observed      TEXT,
  reason        TEXT,
  lookup_ms     INTEGER,
  sent_reply_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_guard_decision ON sdr_mh_guard_events (decision, created_at, id);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_guard_created ON sdr_mh_guard_events (created_at, id);

-- Batched, deduped Slack queue (INSERT ... ON CONFLICT(dedupe_key) DO NOTHING).
CREATE TABLE IF NOT EXISTS sdr_mh_alerts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key   TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  sent_at      TEXT,
  state        TEXT NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending', 'sent', 'unconfigured', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  -- Flush claim (folded from 0030, GAP-ALERT-7): one guarded UPDATE stamps a
  -- per-flush token + lease so overlapping flushes never post a row twice.
  claimed_by   TEXT,
  claimed_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_alerts_state ON sdr_mh_alerts (state, created_at);

-- One row per sweep. cursor_json holds, per workspace, phase
-- (accounts | analytics | done | stopped), starting_after, batch, batch_size
-- and state (ok | scope_missing | rate_limited | upstream_error |
-- budget_exhausted | unconfigured), plus the scoring page offset. A running
-- sweep older than MH_ABANDON_MINUTES becomes 'abandoned'.
CREATE TABLE IF NOT EXISTS sdr_mh_sweeps (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'complete', 'partial', 'abandoned')),
  cursor_json TEXT NOT NULL DEFAULT '{}',
  calls       INTEGER NOT NULL DEFAULT 0,
  notes       TEXT
);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_sweeps_status ON sdr_mh_sweeps (status, started_at);
CREATE INDEX IF NOT EXISTS idx_sdr_mh_sweeps_started ON sdr_mh_sweeps (started_at);

-- Daily Instantly call budget per workspace (UTC day). The *_event_at
-- columns are the once-per-workspace-per-day claim for the info events (S4).
CREATE TABLE IF NOT EXISTS sdr_mh_calls (
  workspace       TEXT NOT NULL,
  day             TEXT NOT NULL,
  calls           INTEGER NOT NULL DEFAULT 0,
  budget_event_at TEXT,
  scope_event_at  TEXT,
  -- Code review S3: a 200 with an empty account list, once per day.
  empty_event_at  TEXT,
  PRIMARY KEY (workspace, day)
);

-- GAP-2: the receiving mailbox, when the reply-sla listener sends it.
ALTER TABLE sdr_reply_deadlines ADD COLUMN eaccount TEXT;

-- Dead-thread (per mailbox) and send-spike / stall (per workspace) windows.
CREATE INDEX IF NOT EXISTS idx_sdr_sent_replies_eaccount ON sdr_sent_replies (eaccount, created_at);
CREATE INDEX IF NOT EXISTS idx_sdr_sent_replies_workspace ON sdr_sent_replies (workspace, created_at);

-- Weights must equal MH_DEFAULT_WEIGHTS in src/types.ts (pinned by a test).
INSERT INTO sdr_settings (key, value, updated_by, updated_at)
  VALUES ('mailbox_health.weights',
          '{"bounces":30,"spam":25,"warmup":20,"dns":15,"dead_threads":10}',
          NULL, '2026-11-01T00:00:00Z')
  ON CONFLICT(key) DO NOTHING;

-- Persona first-name aliases, symmetric (G4). Empty until an operator adds some.
INSERT INTO sdr_settings (key, value, updated_by, updated_at)
  VALUES ('mailbox_health.name_aliases', '{}', NULL, '2026-11-01T00:00:00Z')
  ON CONFLICT(key) DO NOTHING;
