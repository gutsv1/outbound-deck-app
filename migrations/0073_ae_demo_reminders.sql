-- AE demo reminders (2026-12-10): a 24h and a 1h reminder for each booked
-- demo, sent FROM the assigned AE's own Gmail via Google Workspace
-- domain-wide delegation (src/aereminders.ts).
--
-- Additive only: one new table. Bookings are read from sdr_booking_events,
-- which the Calendly webhook already fills; nothing there is touched.
--
-- One row per (booking, reminder, mode). A row is claimed (status 'sending')
-- BEFORE Gmail is called and marked 'sent' only after Gmail answers 200, so
-- an overlapping or repeated tick never sends twice. A row left in
-- 'sending' (the Worker died mid-call) is never retried: a missed reminder
-- is cheaper than a duplicate one from an AE's mailbox.
--
-- mode is part of the key so a week of 'shadow' rows never blocks the live
-- send for the same booking once the switch is flipped.
CREATE TABLE IF NOT EXISTS ae_demo_reminders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  event_uri        TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('24h', '1h')),
  mode             TEXT NOT NULL CHECK (mode IN ('shadow', 'live')),
  booking_event_id INTEGER NOT NULL,
  route_key        TEXT,
  -- Lower-cased. The mailbox the reminder is sent as.
  ae_email         TEXT NOT NULL,
  invitee_email    TEXT NOT NULL,
  start_time       TEXT NOT NULL,
  subject          TEXT,
  -- sending -> sent | failed ; shadow and skipped are terminal on insert.
  status           TEXT NOT NULL
                   CHECK (status IN ('sending', 'sent', 'failed', 'shadow', 'skipped')),
  -- other_domain | ae_not_allowed | internal_invitee | bad_invitee_email | booked_late
  skip_reason      TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  -- 1 once a failure is final (no more retries) and alerted.
  dead             INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0, 1)),
  gmail_id         TEXT,
  -- Scrubbed. Never a token or key.
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  sent_at          TEXT,
  UNIQUE (event_uri, kind, mode)
);

CREATE INDEX IF NOT EXISTS idx_ae_demo_reminders_retry ON ae_demo_reminders (status, dead, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_ae_demo_reminders_start ON ae_demo_reminders (start_time);

-- The reminder tick reads created bookings by start_time every minute.
CREATE INDEX IF NOT EXISTS idx_sdr_booking_events_kind_start ON sdr_booking_events (kind, start_time);
