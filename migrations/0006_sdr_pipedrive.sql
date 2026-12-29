-- Pipedrive deal creation for held calls.
--
-- WHY A SECOND QUEUE TABLE AND NOT A `kind` ON sdr_fetch_queue.
--
-- sdr_fetch_queue is shaped around ONE fact: a signed S3 URL that dies in 7
-- days. `source_url` and `url_expires_at` are NOT NULL, and the drain's very
-- first act is the expiry wall -- past `url_expires_at` it performs ZERO
-- fetches. A Pipedrive job has no URL and no signature, so both columns would
-- have to be filled with placeholder lies and the wall would become dead code
-- guarding nothing.
--
-- Widening that table's `kind` CHECK also means a full SQLite table rebuild
-- (create/copy/drop/rename, since SQLite cannot alter a CHECK) against a LIVE
-- production queue -- the one migration shape worth avoiding on a Worker that
-- is currently taking traffic.
--
-- The two queues also have different throughput needs. The fetch drain claims
-- at most 20 jobs a tick; a Pipedrive backlog sharing that budget would starve
-- transcript copies, which have a hard 7-day deadline. Deals have none.
--
-- Finally, `fetch_queue_depth` and `oldest_unfetched_minutes` on /api/health
-- are DEFINED over sdr_fetch_queue. Putting a second class of work in it
-- silently changes what those two numbers mean to whoever is on call.
--
-- What IS reused is the PATTERN, not the table: the same attempts /
-- next_attempt_at / last_error / status columns, the same
-- FETCH_BACKOFF_MINUTES ladder, and the same claim-with-lease discipline.
-- See src/pipedrive.ts.

-- Note on re-apply: SQLite has no "ADD COLUMN IF NOT EXISTS", so these three
-- lines are not independently re-runnable. That is inherent to every ADD
-- COLUMN migration and is handled by wrangler's d1_migrations ledger, which
-- never runs an applied file twice. Everything below them is re-appliable.

-- The created deal. NON-NULL IS THE DEDUPE: the drain refuses to create a
-- second deal for a row that already has one, and the partial unique index
-- below means the database refuses too.
ALTER TABLE sdr_conversations ADD COLUMN pipedrive_deal_id INTEGER;

-- The person the deal is linked to, matched by `lead_email` and created only
-- when no match exists. Stored so a replay reuses the person instead of
-- re-running the search -- and so a Pipedrive-side merge is traceable.
ALTER TABLE sdr_conversations ADD COLUMN pipedrive_person_id INTEGER;

-- The summary note. Same rule as the deal: non-NULL means "already attached",
-- so a re-delivered transcript adds nothing.
ALTER TABLE sdr_conversations ADD COLUMN pipedrive_note_id INTEGER;

-- Two conversations may never claim one deal. Partial, because NULL is the
-- normal state for every call that has not ended yet.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sdr_conv_pipedrive_deal
  ON sdr_conversations (pipedrive_deal_id)
  WHERE pipedrive_deal_id IS NOT NULL;

-- The AE roster: westpeak.example address -> Pipedrive user id.
--
-- IN D1, NOT IN TYPESCRIPT, BY REQUIREMENT. The roster changes when someone
-- joins or leaves, and that must be an INSERT/UPDATE against the live D1, not
-- an edit-and-redeploy of the Worker.
CREATE TABLE IF NOT EXISTS sdr_pipedrive_users (
  -- The address the dashboard sends as `ae_email`, lowercased. COLLATE NOCASE
  -- so a roster row seeded by hand in mixed case still matches (rule 1's
  -- case-insensitive match is then true of the storage, not just the code).
  email             TEXT PRIMARY KEY COLLATE NOCASE,
  pipedrive_user_id INTEGER NOT NULL,
  -- 0 removes the AE from the round-robin AND from owner matching without
  -- deleting the row, so historical deals stay explicable.
  active            INTEGER NOT NULL DEFAULT 1,
  -- The round-robin order. Explicit rather than implied by `email` or by
  -- rowid: the cursor below indexes into this order, so it has to be stable
  -- when a new AE is added (give them the next free number).
  rr_order          INTEGER NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The twelve verified, active AEs. ON CONFLICT DO NOTHING so a re-apply can
-- never revert an id corrected in place.
--
-- jarvis@westpeak.example maps to 10000135, whose Pipedrive account is registered
-- as jarvis@bryt.example. The dashboard only ever sends the westpeak.example address,
-- so the cross-domain mapping has to live HERE -- there is nothing in the
-- payload to derive it from.
INSERT INTO sdr_pipedrive_users (email, pipedrive_user_id, rr_order) VALUES
  ('aron.klyne@westpeak.example',       10000177,  1),
  ('bob@westpeak.example',               1000121,  2),
  ('cameron.nash@westpeak.example',    10000191,  3),
  ('devon.sawyer@westpeak.example',     10000142,  4),
  ('glen.burton@westpeak.example',      10000163,  5),
  ('jarvis@westpeak.example',           10000135,  6),
  ('justin.dove@westpeak.example',      10000184,  7),
  ('marc.bowers@westpeak.example',     10000170,  8),
  ('mark.ratner@westpeak.example',      10000156,  9),
  ('remi.lambert@westpeak.example',     10000149, 10),
  ('toby@westpeak.example',            10000107, 11),
  ('william.collins@pelicaniq.example', 10000205, 12)
ON CONFLICT(email) DO NOTHING;

-- Round-robin position for AI-only calls (no `ae_email`).
--
-- IN D1 BECAUSE IT HAS TO SURVIVE THE ISOLATE. A module-scope counter resets
-- on every cold start and is per-isolate besides, so on a Worker it would
-- hand most AI-only calls to whoever is first in `rr_order`. A random pick
-- would be unbiased in the limit and visibly lumpy in the small numbers this
-- actually runs at. The cursor is advanced with UPDATE ... RETURNING, so two
-- overlapping ticks get two different numbers.
CREATE TABLE IF NOT EXISTS sdr_pipedrive_cursor (
  name       TEXT PRIMARY KEY,
  -- Monotonic, never reset. The owner is value % (number of active AEs), so
  -- the sequence survives an AE being added or deactivated -- it re-phases
  -- rather than restarting.
  value      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

INSERT INTO sdr_pipedrive_cursor (name, value) VALUES ('deal_owner', 0)
ON CONFLICT(name) DO NOTHING;

-- The retry ledger for the two outbound Pipedrive writes. Same shape as
-- sdr_fetch_queue minus the two S3-specific columns; see the header for why
-- it is not the same table.
CREATE TABLE IF NOT EXISTS sdr_pipedrive_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  -- No FK to sdr_conversations, for the same reason 0002 gives: the enqueue
  -- and the row upsert are separate statements with no transaction across
  -- them, and a job that outlives its row must be a drain no-op.
  demo_uuid       TEXT NOT NULL,
  -- 'deal' is enqueued by the conversion endpoint on `call_ended`; 'note' by
  -- the transcript endpoint once a summary exists to attach.
  kind            TEXT NOT NULL CHECK (kind IN ('deal', 'note')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error      TEXT,
  -- No 'expired': nothing here rides a signature that can die.
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'done', 'failed')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- THE STRUCTURAL HALF OF "EXACTLY ONE DEAL PER CALL".
--
-- sdr_fetch_queue deliberately allows repeat rows per (demo_uuid, kind): its
-- documented recovery path APPENDS a job with a freshly-minted URL and leaves
-- the dead one as history, which is why its drain needs MAX(id). Nothing
-- equivalent exists here -- a Pipedrive job never needs re-minting -- and
-- "one deal per call" is the correctness property this whole feature is
-- judged on. So a replay is made INCAPABLE of inserting a second job rather
-- than merely discouraged from it: the enqueue is
-- INSERT ... ON CONFLICT DO NOTHING against this index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sdr_pd_queue_once
  ON sdr_pipedrive_queue (demo_uuid, kind);

-- The per-minute drain's only query: due pending jobs, oldest first.
CREATE INDEX IF NOT EXISTS idx_sdr_pd_queue_due
  ON sdr_pipedrive_queue (status, next_attempt_at);
