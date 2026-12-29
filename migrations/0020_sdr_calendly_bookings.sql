-- Demos the agents booked through Calendly's Scheduling API (2026-10-07,
-- Rue: "book the actual demo and send an actual link"). One row per
-- POST /invitees that succeeded. The reply guard reads it: a draft that
-- confirms a meeting is allowed only when the deal has a real booking.
CREATE TABLE IF NOT EXISTS sdr_calendly_bookings (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id         INTEGER NOT NULL,
  agent           TEXT,
  calendly_org    TEXT NOT NULL,
  event_type_uri  TEXT NOT NULL,
  event_uri       TEXT NOT NULL UNIQUE,
  invitee_uri     TEXT,
  start_time      TEXT NOT NULL,
  host_email      TEXT,
  pipedrive_activity_id INTEGER,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_calendly_bookings_deal ON sdr_calendly_bookings (deal_id, created_at);
