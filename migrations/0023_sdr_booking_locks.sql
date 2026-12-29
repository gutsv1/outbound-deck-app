-- One in-flight Calendly booking per deal (2026-10-20, Westi 802155).
-- A send-reply that timed out client-side was retried while the first
-- request was still booking; each call created its own Calendly invitee
-- (three hosts, one lead). performBooking claims this row before calling
-- Calendly; a second caller within the lock window gets booking_in_progress.
CREATE TABLE IF NOT EXISTS sdr_booking_locks (
  deal_id INTEGER PRIMARY KEY,
  start_time TEXT,
  agent TEXT,
  created_at TEXT NOT NULL
);
