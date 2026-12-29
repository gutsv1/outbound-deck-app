-- 0057: Lead Responses — TAG (positive/neutral/negative) + the new Response
-- Type vocabulary. Manual classifications keep their meaning via the remap
-- below; content classification then fills the NULLs (backfill + ingest).
ALTER TABLE sdr_reply_deadlines ADD COLUMN tag TEXT;

UPDATE sdr_reply_deadlines SET response_type = 'demo_request'     WHERE response_type = 'demo_available';
UPDATE sdr_reply_deadlines SET response_type = 'meeting_request'  WHERE response_type = 'call_requested';
UPDATE sdr_reply_deadlines SET response_type = 'interested'       WHERE response_type = 'vague_interest';
UPDATE sdr_reply_deadlines SET response_type = 'info_request'     WHERE response_type IN ('needs_info', 'asking_proof');
UPDATE sdr_reply_deadlines SET response_type = 'pricing_inquiry'  WHERE response_type IN ('asking_budget', 'counter_offer');
UPDATE sdr_reply_deadlines SET response_type = 'future_interest'  WHERE response_type = 'neutral';
UPDATE sdr_reply_deadlines SET response_type = 'not_interested'   WHERE response_type = 'false_positive';
UPDATE sdr_reply_deadlines SET response_type = NULL               WHERE response_type = 'unclear';

UPDATE sdr_reply_deadlines SET tag = 'negative' WHERE tag IS NULL AND response_type IN ('not_interested', 'dnc');
UPDATE sdr_reply_deadlines SET tag = 'positive' WHERE tag IS NULL AND response_type IN ('demo_request', 'meeting_request', 'info_request', 'pricing_inquiry');
UPDATE sdr_reply_deadlines SET tag = 'neutral'  WHERE tag IS NULL AND response_type IN ('interested', 'follow_up', 'referral', 'future_interest', 'other_relevant', 'needs_review');
