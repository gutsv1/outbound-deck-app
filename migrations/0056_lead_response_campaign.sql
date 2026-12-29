-- 0056: Lead Responses — capture the campaign name on each recorded reply.
-- Nullable: the ingest path may not always provide it; the 30-day sync sets it.
ALTER TABLE sdr_reply_deadlines ADD COLUMN campaign_name TEXT;
