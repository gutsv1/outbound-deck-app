-- The Agents view: a cache for the JetHatch fleet read.
--
-- ── Why this is cached, and why the RAW snapshot ─────────────────────────────
--
-- Reading the fleet costs 1 + N upstream calls: GET /agents, then GET
-- /chat/sessions?agent_id= once per agent. With six agents that is seven
-- round trips to a third party on EVERY page load, against an API that rate
-- limits at 100 requests/minute. A panel polled by two people would spend a
-- quarter of that budget doing nothing but looking.
--
-- So the snapshot is written here by whichever read last succeeded and served
-- from here until it ages out (FLEET_TTL_SECONDS, src/agents.ts).
--
-- `payload` holds the RAW upstream reading, NOT the derived health states.
-- This matters: "stalled" and "quiet" are functions of how long ago a session
-- was touched, so they keep changing while the cache sits still. Caching the
-- derived answer would freeze an agent at "ok" for a full TTL after it stopped
-- moving -- a monitor lagging the thing it monitors. Storing the absolute
-- timestamps and re-deriving against the current clock on every read costs one
-- JSON parse and is always right.
--
-- D1 rather than KV, for the reason 0007 gives about sdr_pipedrive_quota: DB
-- is already bound, KV would be a new binding and a new namespace, and this is
-- one row written at most once a minute.
CREATE TABLE IF NOT EXISTS sdr_agent_fleet_cache (
  -- One row, 'current'. A PK rather than a bare table so the write is an
  -- upsert and cannot accumulate history nobody reads.
  name        TEXT PRIMARY KEY,
  -- The upstream reading as JSON: {agents:[{agent, session}]}. NULL until a
  -- read has succeeded, which is distinct from "read, found no agents".
  payload     TEXT,
  -- When the PAYLOAD was read. NULL while payload is NULL.
  observed_at TEXT,
  -- When a refresh was last ATTEMPTED, successfully or not. The TTL is
  -- measured against this, and the two are deliberately separate for the
  -- reason 0007 spells out: a failed attempt must still hold the TTL open (or
  -- a rejected key would be retried on every page load) without pretending
  -- the stale payload is fresh.
  checked_at  TEXT NOT NULL,
  -- Why the last attempt failed, or NULL when it succeeded. Never the API key
  -- and never a request header -- see src/jethatch.ts.
  last_error  TEXT
);
