-- Resync cursor (2026-12-15): a Resync that gets rate-limited by Instantly parks
-- its position here so the next cron tick resumes from the same place instead
-- of starting over or hammering the API.
CREATE TABLE IF NOT EXISTS sdr_resync_cursor (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  after_id   INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
