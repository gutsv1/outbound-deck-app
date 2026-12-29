// AE Load board (2026-11-02): GET /api/ae-load -- how busy each AE is, so
// Pedro can see at a glance who can take more demos.
//
// Rules: admin only, D1 only (two reads: roster, booking rows), 503
// ae_load_unavailable on a D1 error, Cache-Control: no-store. Every
// judgement (net demos, levels, badges) is made server-side in
// src/aeboard.ts + src/aecore.ts; the screen only draws it.
// Window read: start_time from Monday 00:00 PT of this week to the last
// board day + 1, plus anything received in the last 24 h (velocity).
// Week view (2026-11-19): ?week=YYYY-MM-DD (any day of the wanted week, PT)
// shows that Monday..Sunday week. No param = the live board, unchanged. A
// malformed date is 400 invalid_week; further than WEEKS_AHEAD ahead or
// WEEKS_BACK back is 400 week_out_of_range. With the param the body carries
// is_current_week; the current week is the live board, any other week is
// buildWeekBoard (no 24 h velocity, no tomorrow, no "can take more").

import { buildBoard, buildWeekBoard } from "./aeboard";
import { addDays, dayList, parseYmd, ptDate, ptInstant, weekOf, weeksBetween, WEEKS_AHEAD, WEEKS_BACK, type BookingRow } from "./aecore";
import { aeGuarded, loadRoster } from "./aeroster";
import { bad, json } from "./obshared";
import { loadColdCallSet } from "./coldcalldeals";
import type { Env, SdrUser } from "./types";

const COLS = "kind, event_uri, invitee_uri, old_invitee_uri, rescheduled, route_key, start_time, end_time, ae_email, host_email, host_name, received_at, deal_id";

export async function readBookingWindow(env: Env, now: Date): Promise<BookingRow[]> {
  const today = ptDate(now);
  const days = dayList(today);
  const from = new Date(ptInstant(weekOf(today).from, 0)).toISOString();
  const last = days[days.length - 1] > weekOf(today).to ? days[days.length - 1] : weekOf(today).to;
  const to = new Date(ptInstant(addDays(last, 1), 0)).toISOString();
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT ${COLS} FROM sdr_booking_events
      WHERE (start_time >= ? AND start_time < ?) OR received_at >= ?
      ORDER BY id`,
  ).bind(from, to, since).all<BookingRow>();
  return results ?? [];
}

/** Rows of one Monday..Sunday week (start_time inside it), plus any booking that
 *  reschedules one of them to another week, so the old one is dropped (aecore rule). */
export async function readWeekWindow(env: Env, weekFrom: string): Promise<BookingRow[]> {
  const from = new Date(ptInstant(weekFrom, 0)).toISOString();
  const to = new Date(ptInstant(addDays(weekFrom, 7), 0)).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT ${COLS} FROM sdr_booking_events
      WHERE (start_time >= ?1 AND start_time < ?2)
         OR (kind = 'created' AND old_invitee_uri IN (
              SELECT invitee_uri FROM sdr_booking_events WHERE start_time >= ?1 AND start_time < ?2 AND invitee_uri IS NOT NULL))
      ORDER BY id`,
  ).bind(from, to).all<BookingRow>();
  return results ?? [];
}

export async function handleAeLoad(env: Env, user: SdrUser, url?: URL, now = new Date()): Promise<Response> {
  return aeGuarded(user, "board", async () => {
    const asked = url?.searchParams.get("week") ?? null;
    const thisWeek = weekOf(ptDate(now)).from;
    let wanted: string | null = null;
    if (asked !== null) {
      const day = parseYmd(asked);
      if (!day) return bad("invalid_week");
      wanted = weekOf(day).from;
      const off = weeksBetween(thisWeek, wanted);
      if (off > WEEKS_AHEAD || off < -WEEKS_BACK) return bad("week_out_of_range", { min: addDays(thisWeek, -7 * WEEKS_BACK), max: addDays(thisWeek, 7 * WEEKS_AHEAD) });
    }
    const { rows: roster, seeded } = await loadRoster(env, now);
    const ph = await loadColdCallSet(env);
    if (wanted && wanted !== thisWeek) return json({ ok: true, seeded, ...buildWeekBoard(roster, await readWeekWindow(env, wanted), wanted, now, ph) });
    const rows = await readBookingWindow(env, now);
    return json({ ok: true, seeded, ...buildBoard(roster, rows, now, ph), ...(wanted ? { is_current_week: true } : {}) });
  });
}
