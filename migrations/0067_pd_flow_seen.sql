-- Pipedrive Demo sync: the stage_change_time at which each deal's flow was
-- last read. GET /deals/{id}/flow costs 40 tokens; a deal whose
-- stage_change_time has not moved has no new stage entry, so its flow is
-- not read again (2026-12-03, the sync drained the daily Pipedrive budget).
CREATE TABLE IF NOT EXISTS sdr_pd_flow_seen (
  deal_id INTEGER PRIMARY KEY,
  stage_change_time TEXT NOT NULL,
  read_at TEXT NOT NULL
);
