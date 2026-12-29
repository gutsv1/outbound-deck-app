-- Lead Automation: a failed or skipped run gives its BuiltWith
-- pages back. 0068-0071 are applied in prod, so this is a separate, additive
-- step. Apply it before the Worker that reads it.
--
-- held_run_id = the run that last advanced this cursor; held_from_offset =
-- where the cursor stood before that run's first page of this pair (NULL =
-- the start of the list). When that run ends failed / skipped, its unused
-- candidates are released (exclude_reason run_ended, the live-domain index
-- no longer holds them) and the cursor goes back to held_from_offset, so the
-- rule's next run pulls those domains again. A run that ends done / partial
-- leaves the cursor where it is.
ALTER TABLE lg_la_cursors ADD COLUMN held_run_id INTEGER;
ALTER TABLE lg_la_cursors ADD COLUMN held_from_offset TEXT;
