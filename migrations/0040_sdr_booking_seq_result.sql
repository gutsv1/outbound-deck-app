-- Booking matcher + AC-SEQ close-out (2026-11-05, branch pedro/sdr-booking-matcher).
-- seq_result: what the created-booking drain did with the deal's open AC-SEQ
-- follow-up activities once the demo was booked, written once:
--   closed:N      N open AC-SEQ activities marked done
--   none          the deal had none open
--   partial:N/M   N of M closed; the rest failed for good (warning ac_seq_partial)
-- NULL = not run yet (pending/no_deal rows, cancels, rows before this).
-- Additive only.
ALTER TABLE sdr_booking_events ADD COLUMN seq_result TEXT;
