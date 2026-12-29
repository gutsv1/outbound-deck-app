-- Lead Dashboard: per-reply response type (the team's classification).
-- (deployer: run this migration BEFORE deploying the Worker — see the PR body).
-- NULL = not yet classified; the UI falls back to the ledger verdict's
-- default (human_signal/blank -> needs_review, auto_or_no_or_bulk -> auto_reply,
-- denylist -> do_not_contact) until someone picks one.
ALTER TABLE sdr_reply_deadlines ADD COLUMN response_type TEXT;
