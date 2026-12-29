-- "Run orchestrator": who poked which agent, when, and what
-- happened. The first table in this repo that records an ACTION rather than an
-- observation, and the reasons it exists are all about two admins in a room.
--
-- ── WHY THIS IS PERSISTED AND NOT A MODULE VARIABLE ─────────────────────────
--
-- A Worker isolate is per-colo, short-lived and replicated. An in-memory "last
-- nudged at" would be empty on the next request as often as not, so the
-- cooldown would not hold and the row would forget. Both of the things this
-- table is for are exactly the things an isolate cannot remember.
--
-- ── THE TWO JOBS ────────────────────────────────────────────────────────────
--
--   1. SAY WHO. "nudged by toby@ 4m ago" on the row. Starting the
--      orchestrator runs real work against production deals; a second admin
--      arriving thirty seconds later has to be able to see that it has
--      already been done rather than doing it again.
--   2. THE COOLDOWN. NUDGE_COOLDOWN_MINUTES in src/nudge.ts is enforced
--      against the newest SUCCESSFUL row here. Enforced on the SERVER, not by
--      the disabled button: the button is one browser's opinion, and the race
--      this guards is two browsers.
--
-- ── HISTORY, NOT ONE ROW PER AGENT ──────────────────────────────────────────
--
-- An upsert keyed on agent_id would answer both questions above and would be
-- smaller. It is rejected because this is the only table in the product that
-- records a human causing something to happen to production, and "who has been
-- poking Saleout all morning" is a question somebody will eventually ask. The
-- rows are tiny and the writer prunes to NUDGE_KEEP per agent, so the history
-- is bounded exactly the way 0009's samples are.
CREATE TABLE IF NOT EXISTS sdr_agent_nudges (
  -- The JetHatch agent. Not a foreign key, for the reason 0009 gives: agents
  -- live in somebody else's database and this table must survive one being
  -- deleted upstream.
  agent_id   TEXT NOT NULL,
  -- When WE sent it. The cooldown is measured against this and our own clock,
  -- never against an upstream timestamp.
  nudged_at  TEXT NOT NULL,
  -- The admin's email. The POINT of the row -- a user id would make the page
  -- join sdr_users to render one line, and this is written at most once per
  -- agent per cooldown window so denormalising costs nothing.
  nudged_by  TEXT NOT NULL,
  -- Which message was sent: 'stalled' for the recovery instruction, 'idle' for
  -- the plain nudge. Stored rather than re-derived, because the run state that
  -- chose it has usually changed by the time anybody reads the row back, and a
  -- record of an action has to say what the action WAS.
  variant    TEXT NOT NULL,
  -- The orchestrator session the message went into. Stored so a human can open
  -- the actual thread, and so a nudge is auditable against the conversation it
  -- appears in. NULL is not expected -- the handler refuses to post without an
  -- orchestrator session -- but the column is nullable rather than the write
  -- failing on an upstream shape nobody predicted.
  session_id TEXT,
  -- 1 when JetHatch accepted it, 0 when it did not.
  --
  -- FAILURES ARE RECORDED TOO, and this column is why. A rejected post is the
  -- thing the page has to show on the row, and it must NOT start a cooldown:
  -- nothing was delivered, so locking the button for ten minutes would punish
  -- the admin for an upstream outage. src/nudge.ts reads `ok = 1` for the
  -- cooldown and every row for the display.
  ok         INTEGER NOT NULL,
  -- Why it failed, in the words src/jethatch.ts produces ("the API key was
  -- rejected", not "401"). NULL on success. Rendered to whoever is looking.
  error      TEXT,
  -- One nudge per agent per instant. Also the read path -- the only queries
  -- are "the newest row for this agent" and "the newest row per agent" -- so
  -- no second index is created; SQLite walks this one backwards.
  PRIMARY KEY (agent_id, nudged_at)
);
