-- Leadgen loader snapshots (2026-10-27). The processing host pushes one JSON
-- snapshot every run (loads, campaign backlog, held files, workspace storage)
-- to POST /api/ingest/leadgen; the Leadgen screen reads the latest row. Only
-- the newest rows are kept: history lives in the host's loads.jsonl.
CREATE TABLE IF NOT EXISTS leadgen_snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  body        TEXT NOT NULL
);
