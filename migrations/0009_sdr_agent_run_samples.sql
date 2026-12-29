-- Orchestrator run state: a short history of CPU readings, so
-- "stalled" can be decided across SAMPLES rather than from one of them.
--
-- ── WHY THERE HAS TO BE HISTORY AT ALL ───────────────────────────────────────
--
-- GET /agents/{id}/metrics answers a POINT SAMPLE. A single `cpu_usage` of 0.0
-- proves nothing: an SDR orchestrator spends most of its life idle between
-- cycles, and Saleout (3fe49ab2) and plqi (962b7ae6) both read exactly 0.0
-- while perfectly healthy. Calling that a fault would make the panel cry wolf
-- on its two busiest agents within a minute of shipping.
--
-- But 0.0 is also the ONLY honest signal from the incident this exists for:
-- for twelve hours the orchestrator reported "mid-generation, last activity
-- 13s ago" while the box sat at 0.0. The message counts said progress; the CPU
-- said nothing was running. The difference between the healthy 0.0 and the
-- broken 0.0 is not in any one reading -- it is in how many of them there were
-- in a row, and whether the session kept claiming to be active throughout.
--
-- That is a question about a SEQUENCE, and a sequence has to be written down.
-- 0008's cache holds one row and is overwritten every minute; it cannot answer
-- it. Hence this table.
--
-- ── RAW SAMPLES, NOT A STREAK COUNTER ────────────────────────────────────────
--
-- The obvious cheaper design is an integer column that increments on a zero
-- reading and resets otherwise. It is rejected for the reason 0008 gives about
-- caching derived states: a counter bakes today's thresholds into stored data.
-- Change CPU_IDLE_PERCENT or RUN_ACTIVE_MINUTES and every historical row is
-- silently wrong, with nothing to recompute from.
--
-- These rows are raw readings with absolute timestamps, so the run state is a
-- pure function of (rows, thresholds, now) and is re-derived on every read --
-- the same rule the fleet cache follows, for the same reason.
CREATE TABLE IF NOT EXISTS sdr_agent_run_samples (
  -- The JetHatch agent this reading is about. Not a foreign key: agents live
  -- in somebody else's database and this table must survive one disappearing.
  agent_id           TEXT NOT NULL,
  -- When WE took the reading, not upstream's `timestamp`. The streak rule
  -- measures the gap between our own observations, and using a third party's
  -- clock for that would make a skewed host look like a missed sample.
  sampled_at         TEXT NOT NULL,
  -- Percent, 0-100. NULL means the metrics call FAILED -- which is distinct
  -- from 0.0, and must be, or an unreachable metrics endpoint would look
  -- exactly like an idle box and manufacture a stall out of an outage.
  cpu_usage          REAL,
  -- The orchestrator session's `updated_at` AS IT WAS at `sampled_at`. Stored
  -- per sample rather than read live, because the stall rule needs to know
  -- whether the session claimed to be active AT THE MOMENT the CPU was read.
  -- A session touched once, five samples ago, must not make five samples look
  -- active. NULL when the agent had no session.
  session_updated_at TEXT,
  -- Which session the reading was paired with. A new session id breaks the
  -- streak: a fresh orchestrator run is not a continuation of the old one's
  -- silence.
  session_id         TEXT,
  -- One reading per agent per instant. The PK is also the read path -- the
  -- only query is "the newest N rows for this agent" -- so no second index is
  -- created; SQLite walks this one backwards for ORDER BY sampled_at DESC.
  PRIMARY KEY (agent_id, sampled_at)
);

-- Bounded by the writer (RUN_SAMPLE_KEEP in src/runstate.ts), which deletes
-- everything older than the newest few rows per agent on each write. Six
-- agents x a handful of rows is the steady state; nothing here accumulates.
--
-- Writes happen ONLY on a real upstream refresh, never on a cache hit, which
-- is what makes consecutive rows at least one TTL apart. You cannot count a
-- sample you did not take.
