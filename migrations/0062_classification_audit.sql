-- Manual classification: a marker so automation cannot silently undo a human
-- decision, plus an audit trail of every manual change (2026-12-01).
ALTER TABLE sdr_reply_deadlines ADD COLUMN state_manual INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sdr_class_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  row_id      INTEGER NOT NULL,
  lead_email  TEXT,
  workspace   TEXT,
  field       TEXT NOT NULL,          -- tag | response_type | state
  from_value  TEXT,
  to_value    TEXT,
  actor       TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sdr_class_audit_row ON sdr_class_audit (row_id, created_at DESC);
