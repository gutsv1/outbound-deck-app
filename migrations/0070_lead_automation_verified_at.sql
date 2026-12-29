-- Lead Automation (task 25, ENG-INT-039): lg_la_leads.verified_at = the ELV
-- upload time that verified the lead. A later run of the same rule adopts
-- leftover verified leads up to LA_ADOPT_MAX_AGE_DAYS old and loads them with
-- that ev_date. 0069 is already applied in prod, so this is a separate step.
ALTER TABLE lg_la_leads ADD COLUMN verified_at TEXT;
