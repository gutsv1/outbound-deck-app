-- Mailbox Health: inlume and bryt are NOT Instantly workspaces (2026-11-02,
-- Pedro). Their mailboxes live in the westpeak workspace; the inlu / bry
-- agents send with workspace=westpeak. The code now watches only westpeak,
-- salescanyon, pelicaniq, salescanyon_ws2 (MH_WORKSPACES) and gives each
-- westpeak mailbox its lane by domain (src/mhlane.ts mhLaneFor):
--   domain contains 'inlume' -> inlu; contains 'bryt' -> bry; else westi.
--
-- This file only BACKFILLS that lane on existing westpeak rows, so the
-- Inlu / Bry lanes show before the next sweep rewrites them. Idempotent;
-- touches no other workspace. No DELETE: prod had no sdr_mh_* row with
-- workspace inlume / bryt (checked 2026-11-02); old sweep cursors that name
-- them are ignored by the code (only MH_WORKSPACES are read). The CASE must
-- stay identical to mhLaneFor.

UPDATE sdr_mh_mailboxes SET lane = CASE
    WHEN instr(lower(domain), 'inlume') > 0 THEN 'inlu'
    WHEN instr(lower(domain), 'bryt') > 0 THEN 'bry'
    ELSE 'westi' END
  WHERE workspace = 'westpeak';

UPDATE sdr_mh_domains SET lane = CASE
    WHEN instr(lower(domain), 'inlume') > 0 THEN 'inlu'
    WHEN instr(lower(domain), 'bryt') > 0 THEN 'bry'
    ELSE 'westi' END
  WHERE workspace = 'westpeak';

-- Events about one domain / mailbox; workspace-level events (no domain) stay
-- westi.
UPDATE sdr_mh_events SET lane = CASE
    WHEN instr(lower(domain), 'inlume') > 0 THEN 'inlu'
    WHEN instr(lower(domain), 'bryt') > 0 THEN 'bry'
    ELSE 'westi' END
  WHERE workspace = 'westpeak' AND domain IS NOT NULL;

-- Send guards: the lane of the mailbox that sent (eaccount's domain).
UPDATE sdr_mh_guard_events SET lane = CASE
    WHEN instr(lower(substr(eaccount, instr(eaccount, '@') + 1)), 'inlume') > 0 THEN 'inlu'
    WHEN instr(lower(substr(eaccount, instr(eaccount, '@') + 1)), 'bryt') > 0 THEN 'bry'
    ELSE 'westi' END
  WHERE workspace = 'westpeak' AND eaccount IS NOT NULL;
