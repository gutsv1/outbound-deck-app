-- Calendly booking webhook (2026-10-29): replaces the dead Zapier booking zaps.
--
-- ── WHY A LEDGER ROW PER CALENDLY EVENT ─────────────────────────────────
--
-- POST /api/webhooks/calendly is record-then-process: the route verifies the
-- signature, normalises the payload and does ONE insert, then answers 200.
-- All Calendly / Pipedrive / Slack I/O happens later in the minute-cron drain
-- (bookingflow.ts). So the row has to carry everything the drain needs, plus
-- the per-step results that make a retry safe:
--
--   UNIQUE(kind, event_uri)  Calendly redelivers. The second delivery of the
--                            same booking (or the same cancel) is a no-op.
--   stage_result, owner_result, activity_id/activity_result, note_id,
--   slack_posted_at          Written right after each step succeeds, so a
--                            retry after a Slack failure never re-creates a
--                            Pipedrive activity or moves a stage twice.
--
-- status: pending -> done | no_deal | ignored | failed (the claim/lease and
-- the FETCH_BACKOFF_MINUTES ladder are copied from deals.ts / media.ts).
-- payload_json is NULL for ignored rows (personal calendars of the whole org
-- arrive here; keep no PII for them).
CREATE TABLE IF NOT EXISTS sdr_booking_events (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  kind                 TEXT NOT NULL CHECK (kind IN ('created', 'canceled')),
  -- payload.scheduled_event.uri: the booked meeting. With kind, the
  -- idempotency key.
  event_uri            TEXT NOT NULL,
  invitee_uri          TEXT,
  -- payload.old_invitee, on the created half of a reschedule.
  old_invitee_uri      TEXT,
  -- payload.rescheduled, on the canceled half of a reschedule.
  rescheduled          INTEGER NOT NULL DEFAULT 0,
  received_at          TEXT NOT NULL,
  calendly_created_at  TEXT,
  event_type_uri       TEXT NOT NULL,
  event_name           TEXT,
  -- Resolved by the drain from the event type's scheduling_url. NULL until
  -- resolved. route_key NULL means unrouted.
  team_slug            TEXT,
  route_key            TEXT,
  start_time           TEXT NOT NULL,
  end_time             TEXT,
  invitee_name         TEXT,
  -- Lowercased and trimmed by the receiver.
  invitee_email        TEXT NOT NULL,
  invitee_timezone     TEXT,
  phone                TEXT,
  website              TEXT,
  host_email           TEXT,
  host_name            TEXT,
  join_url             TEXT,
  reschedule_url       TEXT,
  cancel_url           TEXT,
  canceled_by          TEXT,
  cancel_reason        TEXT,
  canceler_type        TEXT,
  -- agent when sdr_calendly_bookings already holds this event_uri.
  source               TEXT CHECK (source IN ('self', 'agent')),
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'done', 'no_deal', 'ignored', 'failed')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      TEXT NOT NULL,
  -- Scrubbed. Never a URL carrying a token.
  last_error           TEXT,
  deal_id              INTEGER,
  -- booking_row | reschedule | email | domain | created_row
  match_method         TEXT,
  -- JSON array when the match was ambiguous.
  candidate_deal_ids   TEXT,
  ae_email             TEXT,
  ae_pipedrive_user_id INTEGER,
  ae_slack_user_id     TEXT,
  -- moved | already | skipped_later_stage
  stage_result         TEXT,
  -- set | already | skipped_unknown_ae
  owner_result         TEXT,
  activity_id          INTEGER,
  -- created | upgraded | marked_done | not_found
  activity_result      TEXT,
  note_id              INTEGER,
  slack_channel        TEXT,
  -- Non-NULL means posted. A posted card is never re-posted.
  slack_posted_at      TEXT,
  -- posted | unconfigured | failed_<status>
  slack_result         TEXT,
  -- JSON array, e.g. ["ae_unknown","multiple_open_deals","slack_unconfigured"]
  warnings             TEXT,
  payload_json         TEXT,
  -- First time the row reached a terminal status.
  processed_at         TEXT,
  UNIQUE (kind, event_uri)
);
-- Drain claim, admin list + 180-day prune, reschedule lookup.
CREATE INDEX IF NOT EXISTS idx_sdr_booking_events_due ON sdr_booking_events (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_sdr_booking_events_received ON sdr_booking_events (received_at);
CREATE INDEX IF NOT EXISTS idx_sdr_booking_events_invitee ON sdr_booking_events (invitee_uri);

-- AE Slack user ids, for the "AE: <@U...>" mention on the booking card.
-- IN D1 FOR THE SAME REASON AS THE ROSTER (0006): adding an AE is an INSERT
-- against the live D1, not a redeploy. Values verified 2026-10-29 against
-- Slack users.lookupByEmail. A roster row left NULL gets the AE's name on
-- the card instead of a mention.
ALTER TABLE sdr_pipedrive_users ADD COLUMN slack_user_id TEXT;
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL004' WHERE email = 'aron.klyne@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAM012' WHERE email = 'bob@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL003' WHERE email = 'cameron.nash@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL010' WHERE email = 'devon.sawyer@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL005' WHERE email = 'glen.burton@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL002' WHERE email = 'jarvis@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL007' WHERE email = 'justin.dove@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL008' WHERE email = 'marc.bowers@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL001' WHERE email = 'mark.ratner@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL009' WHERE email = 'remi.lambert@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL011' WHERE email = 'toby@westpeak.example';
UPDATE sdr_pipedrive_users SET slack_user_id = 'U0EXAMPL006' WHERE email = 'william.collins@pelicaniq.example';

-- Calendly host address -> roster address.
--
-- A SEPARATE TABLE, NOT A SECOND ROSTER ROW. Calendly reports Jarvis as
-- jarvis@bryt.example, which misses the roster. A second sdr_pipedrive_users row
-- with active = 1 would also join the deals.ts round-robin (rr_order) and
-- double Jarvis's share of AI-only calls. The drain resolves the host with
--   WHERE u.active = 1 AND u.email = COALESCE(
--     (SELECT email FROM sdr_ae_email_aliases WHERE alias_email = ?1), ?1)
CREATE TABLE IF NOT EXISTS sdr_ae_email_aliases (
  alias_email TEXT PRIMARY KEY COLLATE NOCASE,
  email       TEXT NOT NULL COLLATE NOCASE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO sdr_ae_email_aliases (alias_email, email) VALUES
  ('jarvis@bryt.example', 'jarvis@westpeak.example')
ON CONFLICT(alias_email) DO NOTHING;
