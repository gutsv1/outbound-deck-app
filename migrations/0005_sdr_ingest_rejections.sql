-- Ingest rejection counters -- the storage behind `rejections_24h` on
-- GET /api/health (GAP-5, R-5, INGEST-U-046).
--
-- WHY IT IS STORED AT ALL: both dashboard listeners `report()` a 4xx and do
-- NOT requeue, so every rejection here is permanent data loss. `wrangler tail`
-- shows only what happens WHILE someone is watching; a misconfiguration that
-- started at 3am needs a number you can still read at 9am.
--
-- WHY A COUNTER AND NOT ONE ROW PER REJECTION: `unauthorized` is decided
-- BEFORE the bearer is checked, so it is reachable by anyone who can reach the
-- Worker. A row per rejection turns an anonymous flood into unbounded D1
-- growth and an unbounded bill. Bucketing by (hour, route, code) caps the
-- table at hours x 2 routes x ~12 codes no matter how hard it is hammered,
-- and the drain prunes buckets older than 48h every tick.
CREATE TABLE IF NOT EXISTS sdr_ingest_rejections (
  -- ISO-8601 hour, Zulu: '2026-09-22T14'. Lexicographic order IS chronological
  -- order for this format, so the rolling 24h window is a string comparison
  -- and needs no date arithmetic in SQL.
  hour_bucket TEXT    NOT NULL,
  route       TEXT    NOT NULL CHECK (route IN ('conversion', 'transcript')),
  code        TEXT    NOT NULL,
  -- NOT named `count`: that is a SQL function name, and `SET count = count + 1`
  -- in the upsert below is exactly the expression where that gets confusing.
  hits        INTEGER NOT NULL DEFAULT 0,
  last_at     TEXT    NOT NULL,
  -- The newest occurrence's context as JSON, truncated. Enough to identify the
  -- call after the fact. NEVER the bearer token -- see recordRejection() in
  -- src/ingest.ts, which records only HOW the header failed, not what it was.
  last_detail TEXT,
  PRIMARY KEY (hour_bucket, route, code)
);

-- No separate index on hour_bucket: it is the leftmost column of the PRIMARY
-- KEY, so both the 24h SUM and the prune already scan that index.
