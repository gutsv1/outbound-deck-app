-- Persisted classifier opinion, so the review view can query the WHOLE set
-- instead of filtering one page of 200. NULL = not flagged; a value is the
-- reason ("customer_service", "bulk_links", ...). Informational only: the row
-- stays in the human set until a person changes its Response Type.
ALTER TABLE sdr_reply_deadlines ADD COLUMN review_flag TEXT;
CREATE INDEX IF NOT EXISTS ix_reply_review ON sdr_reply_deadlines(review_flag);
