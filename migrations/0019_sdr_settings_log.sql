-- Fix round 7b (F112, TASK-005-112 (f)): who switched the intent audit's
-- mode, when, and from what. sdr_settings keeps only the LATEST writer
-- (updated_by / updated_at are overwritten on every switch), so after a
-- rollback to shadow nothing said who had switched it on, or when.
--
-- Append-only, one row per real switch (the same-value no-op writes
-- nothing). `key` is the sdr_settings key, so the table can carry other
-- settings later without a new migration. Written by handleAuditMode()
-- AFTER the mode row: the mode is the safety-critical write and a failed
-- history insert must never block a switch to shadow. Read by GET
-- /api/audit (newest first, a handful of rows).
--
-- Additive and idempotent: IF NOT EXISTS everywhere, no data rewritten.
-- Apply before the Worker (the Worker tolerates its absence: the list
-- reads an empty history and the switch logs a warning).

CREATE TABLE IF NOT EXISTS sdr_settings_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key        TEXT NOT NULL,
  -- The stored value before the switch (NULL when no row existed).
  from_value TEXT,
  to_value   TEXT NOT NULL,
  -- Admin email.
  changed_by TEXT,
  changed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sdr_settings_log_key ON sdr_settings_log (key, changed_at);
