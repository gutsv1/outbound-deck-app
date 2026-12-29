-- 0061: AI reply drafts in the Lead Dashboard (2026-11-30).
--
-- DECISION: three NEW tables, and the reply ledger (sdr_reply_deadlines) is
-- not altered. A draft is an attempt ABOUT a reply row, never a property of
-- it: one reply can have up to five attempts (one automatic, then redrafts),
-- each with its own JetHatch card, guard verdict and timeline. Keeping the
-- attempts in their own table means the SLA and send paths that read the
-- ledger see the same columns and the same bytes as before, and switching the
-- feature off leaves nothing behind on the rows people work from.
--
--   sdr_ai_kb         the knowledge base an admin edits (soft delete)
--   sdr_ai_drafts     one row per draft attempt, which is also the card ledger
--   sdr_ai_config_log who changed which setting or knowledge base entry
--
-- UNIQUE (deadline_id, attempt) together with the conditional insert is what
-- guarantees one automatic card per reply (D1 has no multi-statement
-- transactions, so the guard has to live in the schema and the statement).
-- Only the SHA-256 of the per-draft callback token is stored, never the token.
--
-- The master switch ships OFF: ai_responder.enabled is seeded 'off' and only
-- the literal 'on' enables drafting. A missing or unreadable value reads off.
-- Apply this migration BEFORE deploying the Worker that reads these tables.

CREATE TABLE IF NOT EXISTS sdr_ai_kb (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  -- At most 120 characters.
  title      TEXT NOT NULL,
  -- pricing | offer | objections | tone | do_not_say | faq
  category   TEXT NOT NULL,
  -- all | westpeak | inlume | pelicaniq
  scope      TEXT NOT NULL,
  -- Plain text, at most 4000 characters (AIDRAFT_KB_ENTRY_MAX_CHARS).
  content    TEXT NOT NULL,
  -- 0 = kept but not sent on cards.
  active     INTEGER NOT NULL DEFAULT 1,
  -- Admin emails.
  created_by TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- NULL = live.
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_kb_live ON sdr_ai_kb (deleted_at, active, scope);

CREATE TABLE IF NOT EXISTS sdr_ai_drafts (
  -- The draft_id written on the card.
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- sdr_reply_deadlines.id, the Lead Dashboard row.
  deadline_id       INTEGER NOT NULL,
  -- 1 = automatic or first manual, 2..5 = redrafts.
  attempt           INTEGER NOT NULL,
  -- auto | redraft. Quoted because TRIGGER is an SQL keyword.
  "trigger"         TEXT NOT NULL,
  -- User email for a redraft, NULL for auto.
  requested_by      TEXT,
  -- queued | drafting | ready | refused | failed | cancelled
  status            TEXT NOT NULL,
  -- Copied from the reply row at enqueue.
  workspace         TEXT NOT NULL,
  lead_email        TEXT NOT NULL,
  -- The response type the qualification used.
  qualified_type    TEXT,
  -- SHA-256 hex of the per-draft callback token.
  token_hash        TEXT NOT NULL,
  -- Set when the card is created. card_number = JetHatch org_task_number,
  -- card_session_id = chat_session_id when returned.
  board_id          TEXT,
  card_id           TEXT,
  card_number       INTEGER,
  card_session_id   TEXT,
  -- JSON array of {id, title, category} sent on the card.
  kb_sent           TEXT,
  -- JSON array of entry ids the agent reported, filtered to kb_sent.
  kb_used           TEXT,
  -- 1 = the card carried only the stored preview.
  thread_partial    INTEGER NOT NULL DEFAULT 0,
  -- Resolved at drain time.
  campaign_name     TEXT,
  -- Guard instruction of the previous refused attempt, at most 1000 chars.
  prior_feedback    TEXT,
  -- At most 500 and 20000 characters.
  draft_subject     TEXT,
  draft_text        TEXT,
  -- allowed | refused | unchecked
  guard_state       TEXT,
  guard_action      TEXT,
  guard_instruction TEXT,
  -- Failure code, or the reason a row was cancelled.
  error             TEXT,
  -- At most 500 characters.
  agent_notes       TEXT,
  -- Card-creation tries.
  create_attempts   INTEGER NOT NULL DEFAULT 0,
  -- Drain due time, also the claim lease.
  next_attempt_at   TEXT,
  claimed_at        TEXT,
  card_created_at   TEXT,
  drafted_at        TEXT,
  -- Set when a reply was sent with this draft. used_edited 1 = the sent
  -- text differed from the draft.
  used_at           TEXT,
  used_edited       INTEGER,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (deadline_id, attempt)
);
-- Drain claim.
CREATE INDEX IF NOT EXISTS idx_ai_drafts_due ON sdr_ai_drafts (status, next_attempt_at);
-- Newest attempt per reply row.
CREATE INDEX IF NOT EXISTS idx_ai_drafts_deadline ON sdr_ai_drafts (deadline_id, id);
-- Daily cap count.
CREATE INDEX IF NOT EXISTS idx_ai_drafts_card_created ON sdr_ai_drafts (card_created_at);

CREATE TABLE IF NOT EXISTS sdr_ai_config_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_email TEXT,
  -- settings_changed | kb_created | kb_updated | kb_deleted
  action      TEXT NOT NULL,
  -- Setting key, or kb:<id>.
  target      TEXT,
  -- JSON, at most 2000 characters (before and after, content truncated).
  detail      TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_config_log_created ON sdr_ai_config_log (created_at);

INSERT INTO sdr_settings (key, value, updated_by, updated_at)
  VALUES ('ai_responder.enabled', 'off', NULL, '2026-11-30T00:00:00Z')
  ON CONFLICT(key) DO NOTHING;
