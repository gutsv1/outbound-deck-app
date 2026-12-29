-- One row per web-demo call, plus the retry ledger that fills it in (spec §5).
--
-- THE SHAPE-DETERMINING FACT: this table is written by TWO independent ingest
-- events -- the conversion funnel POST (§4.1) and the transcript-ready POST
-- (§4.2) -- joined only on `demo_uuid`. They ride the same Laravel queue with
-- separate retry budgets, so either can arrive first and either can be
-- re-delivered (§7, out-of-order note). Consequences, all load bearing:
--
--   * `demo_uuid` is the PK, so both writers can use one idempotent
--     `INSERT ... ON CONFLICT(demo_uuid) DO UPDATE` and neither needs to know
--     whether the row exists.
--   * Only the columns BOTH writers carry -- client_id, status, timestamps --
--     are NOT NULL. Everything either one owns alone is nullable, because the
--     other one has to be able to create the row without it.
--   * A conversation with no AE (AI-only call), no summary, no recording and
--     no transcript yet is a NORMAL row at every stage of §7, not a defect.
--     Do not tighten these to NOT NULL later without re-reading §7.
CREATE TABLE IF NOT EXISTS sdr_conversations (
  -- `visitor_id` on the conversion, `demo_uuid` on the transcript. The join
  -- key, the upsert key, and the public id in every /api/conversations route.
  demo_uuid         TEXT PRIMARY KEY,
  -- The tenant boundary. Every read query filters on it (§1.8), so it is the
  -- one payload field whose absence is a 400 on both endpoints.
  client_id         INTEGER NOT NULL,
  demo_id           INTEGER,
  -- NULL when the AI handled the whole call and no AE was ever escalated to.
  escalation_id     INTEGER,
  -- Transcript idempotency key. Unique via the partial index below, not a
  -- column constraint: NULL is the normal state until the transcript POST
  -- lands, and a column-level UNIQUE would build a second, redundant index.
  demo_recording_id INTEGER,
  lead_name         TEXT,
  -- Lowercased by the app; an empty string is stored as NULL, never ''.
  lead_email        TEXT,
  company_website   TEXT,
  lead_phone        TEXT,
  -- Written by `lead_type = call_joined` ONLY, and never by the transcript
  -- POST, which does not carry one. NULL on AI-only calls, by design.
  ae_email          TEXT,
  page_url          TEXT,
  -- `call_ended` only; last non-empty write wins (GAP-1). NULL until the call
  -- ends, and still NULL afterwards if the dashboard had no summary to send.
  ai_call_summary   TEXT,
  -- Provisional from the conversion's `call_ended`; the transcript POST's
  -- `call_duration_seconds` supersedes it.
  duration_seconds  INTEGER,
  started_at        TEXT,
  ended_at          TEXT,
  recorded_at       TEXT,
  -- The copied body, capped at MAX_TRANSCRIPT_CHARS (102400). A body above the
  -- cap is stored here as its capped PREFIX -- not NULL -- with the whole
  -- thing in R2 at transcripts/<demo_uuid>.txt and transcript_truncated = 1
  -- below. (Spec §8.3 and FETCH-U-005 both read that way; the earlier "stays
  -- NULL" note here contradicted the column beneath it.)
  transcript_text   TEXT,
  -- As reported by the dashboard, for a post-fetch size sanity check.
  transcript_bytes  INTEGER,
  -- Of the fetched body: makes a re-fetch a cheap no-op.
  transcript_sha256 TEXT,
  -- 1 when the body exceeded MAX_TRANSCRIPT_CHARS (102400): `transcript_text`
  -- then holds the capped prefix and R2 holds the whole thing at
  -- transcripts/<demo_uuid>.txt. ORTHOGONAL TO `status` -- a truncated
  -- transcript is still fully `ready` (spec 8.3 sets both on the same success
  -- path), which is why this is a column and not a sixth state. Written by the
  -- fetch queue only; FETCH-U-005 asserts 1, FETCH-U-017 asserts 0.
  transcript_truncated INTEGER NOT NULL DEFAULT 0,
  -- R2 object key for the call recording, recordings/<demo_uuid>. NULL until
  -- the recording fetch job lands, and NULL forever for a call that was never
  -- recorded -- a normal row, not a defect. (Gate A put recording playback in
  -- v1 and the transcript payload carries `recording_url`; the old "NULL while
  -- GAP-3 is open" note here is superseded.)
  recording_key     TEXT,
  -- §7. Forward-only; a fetch job never walks a row back to 'pending'. The
  -- default covers the conversion path's first insert; the transcript-first
  -- path writes 'fetching' explicitly.
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                      'pending', 'awaiting_transcript', 'fetching',
                      'ready', 'transcript_unavailable')),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The list view's default: client-scoped, newest call first (§4.3).
CREATE INDEX IF NOT EXISTS idx_sdr_conv_client_ended
  ON sdr_conversations (client_id, ended_at DESC);

-- "Which calls did this AE take?" -- client_id leads so the index is still
-- usable for a scoped scan when no AE filter is supplied.
CREATE INDEX IF NOT EXISTS idx_sdr_conv_ae
  ON sdr_conversations (client_id, ae_email);

-- Transcript ingest idempotency: the dashboard listener retries, and a retry
-- after a write whose response was lost must not enqueue a second fetch.
-- Partial, because NULL is the normal pre-transcript state and SQLite would
-- otherwise still index every one of those rows.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sdr_conv_recording
  ON sdr_conversations (demo_recording_id)
  WHERE demo_recording_id IS NOT NULL;

-- The retry ledger for copying bodies out of S3 before the signature dies.
-- Outbound Deck has no S3 credentials and cannot re-mint a URL, so `url_expires_at`
-- is a hard wall: past it the job is marked `expired` WITHOUT a fetch attempt,
-- and the conversation goes to `transcript_unavailable` (§7, FETCH-U-002).
CREATE TABLE IF NOT EXISTS sdr_fetch_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  -- No FK to sdr_conversations: the enqueue and the row upsert are separate
  -- statements on a database with no transactions across them, and a job that
  -- outlives its row should surface as a drain no-op, not a write failure.
  demo_uuid       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('transcript', 'recording')),
  -- The signed S3 URL exactly as received. Never logged in full.
  source_url      TEXT NOT NULL,
  url_expires_at  TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  -- Exponential backoff, FETCH_BACKOFF_MINUTES: 1m, 5m, 15m, 1h, 6h, 24h. A
  -- job that runs off the end of the ladder is `failed`, not retried forever.
  next_attempt_at TEXT NOT NULL,
  last_error      TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'done', 'expired', 'failed')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The per-minute cron drain's only query: due pending jobs, oldest first.
CREATE INDEX IF NOT EXISTS idx_sdr_fetch_due
  ON sdr_fetch_queue (status, next_attempt_at);

-- A re-delivered transcript POST re-enqueues for a demo that may already have
-- a dead job (§7, the transcript_unavailable -> fetching edge), and the drain
-- writes back to the conversation by demo_uuid. Both look up this way.
CREATE INDEX IF NOT EXISTS idx_sdr_fetch_demo
  ON sdr_fetch_queue (demo_uuid, kind);
