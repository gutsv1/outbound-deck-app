-- AE Load board (2026-11-02): the editable AE roster behind /ae-load.
--
-- WHY: "who can take more demos" needs each AE's capacity, and Pedro's rule
-- is no spreadsheets -- the roster lives here and is edited in Outbound Deck.
-- Additive only: one new table, nothing existing is touched. The live Worker
-- that predates it never reads it.
--
-- Seeding is NOT done here: GET /api/ae-roster seeds an empty table from the
-- SDR-route bookings of the last 30 days (src/aeroster.ts, exclusions in
-- code), and "Add missing from bookings" re-runs it (INSERT OR IGNORE).
-- Deactivate is active = 0, never a DELETE.

CREATE TABLE IF NOT EXISTS ae_roster (
  -- Lower-cased. Matched against sdr_booking_events.ae_email OR host_email.
  email           TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  daily_capacity  INTEGER NOT NULL DEFAULT 6 CHECK (daily_capacity BETWEEN 0 AND 50),
  weekly_capacity INTEGER NOT NULL DEFAULT 25 CHECK (weekly_capacity BETWEEN 0 AND 250),
  slack_user_id   TEXT,
  notes           TEXT,
  -- seed_bookings | manual
  source          TEXT NOT NULL DEFAULT 'manual',
  updated_by      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ae_roster_active ON ae_roster (active, name);
