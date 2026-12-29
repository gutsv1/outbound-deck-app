-- The admin Status page: a cache for Pipedrive's rate-limit
-- headers, and the two columns that make a deal's OWNER explicable after the
-- fact.

-- ── Why the quota is cached, and why in D1 ──────────────────────────────────
--
-- Pipedrive publishes the daily token budget ONLY in response headers, so the
-- only way to read it is to make a call. At the last check the budget was
-- 1.28M of 5.09M -- already 75% consumed -- which makes an uncached read a
-- genuinely bad idea: a status page polled by one admin, or a health check on
-- a timer, would spend budget to report that the budget is low.
--
-- So the numbers are written here by whatever call last saw them and READ from
-- here by the page. A single row, refreshed at most once per
-- QUOTA_TTL_SECONDS (src/quota.ts), and refreshed by the CHEAPEST call in the
-- API (GET /users/me) only when nothing fresher is on hand.
--
-- D1 rather than KV: DB is already bound, KV would be a new binding and a new
-- namespace to provision, and this is one row that is written at most once a
-- minute. KV's edge-cached reads would buy nothing at that rate.
CREATE TABLE IF NOT EXISTS sdr_pipedrive_quota (
  -- One row, 'current'. A PK rather than a bare table so the write is an
  -- upsert and cannot ever accumulate history nobody reads.
  name             TEXT PRIMARY KEY,
  -- x-daily-ratelimit-token-limit / -remaining: the budget that matters.
  daily_limit      INTEGER,
  daily_remaining  INTEGER,
  -- x-ratelimit-limit / -remaining: the short burst window. Useful for "am I
  -- being throttled right now", useless for "will I run out today".
  window_limit     INTEGER,
  window_remaining INTEGER,
  -- When the NUMBERS above were read. NULL until a call has seen them.
  observed_at      TEXT,
  -- When a refresh was last ATTEMPTED, successfully or not. This is what the
  -- TTL is measured against, and the two are deliberately separate: a failed
  -- probe must still hold the TTL open (or a bad token would be probed on
  -- every page load) without pretending the stale numbers are fresh.
  checked_at       TEXT NOT NULL,
  -- Why the last attempt failed, or NULL when it succeeded. Never the request
  -- URL -- that carries the api_token (see src/pipedrive.ts).
  last_error       TEXT
);

-- ── The deal's owner, recorded at creation ──────────────────────────────────
--
-- THE DISTINCTION THIS FEATURE EXISTS TO SHOW is "the AE who actually took the
-- call" versus "round-robin, because nobody joined". src/deals.ts already
-- decides it -- resolveOwner() returns `via` -- but 0006 stored only the deal
-- id, so the answer lived in a log line and nowhere else. The detail page
-- cannot re-derive it: an `ae_email` that was absent from the roster ALSO
-- falls back to round-robin, and the roster may have changed since.
--
-- So it is recorded, in the same guarded UPDATE that records the deal id.
ALTER TABLE sdr_conversations ADD COLUMN pipedrive_owner_id INTEGER;

-- 'ae_email' or 'round_robin'. Deliberately NOT a CHECK: widening one later
-- needs a table rebuild (see 0006's header), and a third resolution rule is
-- plausible where a third conversation status is not.
--
-- NULL on the two deals that exist in production today, which predate this
-- column. The UI renders that as "not recorded" rather than guessing.
ALTER TABLE sdr_conversations ADD COLUMN pipedrive_owner_via TEXT;
