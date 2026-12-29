-- Leadgen loader settings (2026-10-27). One row, edited on the Leadgen screen
-- (PUT /api/leadgen/settings) and read by the processing host before every
-- loader run (GET /api/ingest/leadgen/settings, bearer LEADGEN_INGEST_TOKEN).
CREATE TABLE IF NOT EXISTS leadgen_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  body       TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
