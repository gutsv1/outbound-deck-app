-- 0037: retire the Conversations archive (approved by Pedro, 2026-11-03:
-- "Remove the page and the call ingest, export the 55 calls, then drop the
-- table").
--
-- Apply ONLY AFTER the Worker that no longer reads or writes
-- sdr_conversations is deployed and verified (the call ingest answers 410,
-- the page and its API are gone). An older Worker against this schema 500s.
--
-- Export taken before the drop (55 rows, 30 columns, plus the schema with
-- its indexes and triggers): /srv/.outbound-deck/backups/
-- sdr_conversations-20261103.json and sdr_conversations-schema-20261103.json.
--
-- There is no FTS / shadow table: search (0004) was the `search_norm` column
-- on the table itself, kept current by the two triggers below. Nothing else
-- references the table (no FK, view or other trigger). The fetch and
-- Pipedrive Demo Held queues (0003, 0006) are left in place, inert.
--
-- The recordings referenced by `recording_key` stay in R2 (outbound-deck-media)
-- until Pedro decides; this migration touches D1 only.

DROP TRIGGER IF EXISTS trg_sdr_conv_search_insert;
DROP TRIGGER IF EXISTS trg_sdr_conv_search_update;

DROP INDEX IF EXISTS idx_sdr_conv_ae;
DROP INDEX IF EXISTS idx_sdr_conv_client_duration;
DROP INDEX IF EXISTS idx_sdr_conv_client_ended;
DROP INDEX IF EXISTS idx_sdr_conv_client_recent;
DROP INDEX IF EXISTS idx_sdr_conv_pipedrive_deal_id;
DROP INDEX IF EXISTS idx_sdr_conv_recording;

DROP TABLE IF EXISTS sdr_conversations;
