-- Daily Lead Responses audit (2026-12-24): one row per run.
CREATE TABLE IF NOT EXISTS sdr_ld_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  summary TEXT,
  details TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS ix_ld_audit_run_at ON sdr_ld_audit(run_at);
