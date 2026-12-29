-- A held call now REUSES the lead's open Pipedrive deal instead of creating a
-- second one next to it (src/deals.ts, findOpenDeal). That makes "two
-- conversations, one deal" the normal shape for a lead who books twice, so
-- the partial UNIQUE index from 0006 has to go. Duplicate-deal protection per
-- call is unchanged: UNIQUE (demo_uuid, kind) on the queue and the
-- `pipedrive_deal_id IS NULL` guard on the write still stand.
DROP INDEX IF EXISTS idx_sdr_conv_pipedrive_deal;

-- Kept as a plain index: the detail panel and the backfill look calls up by
-- deal id.
CREATE INDEX IF NOT EXISTS idx_sdr_conv_pipedrive_deal_id
  ON sdr_conversations (pipedrive_deal_id)
  WHERE pipedrive_deal_id IS NOT NULL;
