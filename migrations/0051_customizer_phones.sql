-- Outbound Deck Customizer -- phones (2026-11-16).
--
-- Additive only. Rows keep a normalized E.164 phone (or '' + phone_flag
-- 'invalid' when the list had junk) so review and the reviewed CSV can show
-- it. Apply BEFORE deploying the Worker: ingest writes lg_cz_rows.phone.
ALTER TABLE lg_cz_rows ADD COLUMN phone TEXT NOT NULL DEFAULT '';
ALTER TABLE lg_cz_rows ADD COLUMN phone_flag TEXT;
