-- 0059: Lead Responses — files shared from the reply composer.
-- Instantly's reply API cannot carry attachments (verified against the v2
-- OpenAPI spec: /emails/reply has no attachment field, /emails/forward only
-- accepts CDN metadata for the original email's files, and there is no upload
-- endpoint). Files are therefore stored in R2 and shared as unguessable
-- capability links, which the composer states explicitly in the message.
CREATE TABLE IF NOT EXISTS sdr_lead_attachments (
  token        TEXT PRIMARY KEY,
  filename     TEXT NOT NULL,
  size         INTEGER NOT NULL,
  content_type TEXT,
  lead_email   TEXT,
  row_id       INTEGER,
  uploaded_by  TEXT,
  r2_key       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  downloads    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ldattach_expiry ON sdr_lead_attachments (expires_at);
