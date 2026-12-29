// AE Load board, optional layer (2026-11-02): GET /api/ae-load/busy -- the
// real calendar busyness from Calendly, as "% of working hours booked"
// (8-5 PT) per AE per board day.
//
// WHY separate from /api/ae-load: it calls Calendly (1 + ~2 per AE), so the
// board paints from D1 first and this fills in after; a Calendly outage
// only blanks this layer. 10-min per-isolate cache; 5 s per call.
// Flow: CALENDLY_PAT -> /organization_memberships (user uri by email) ->
// /user_busy_times per AE in <= 7-day windows (Calendly's cap). Busy
// intervals are merged, clipped to 8:00-17:00 PT and divided by 9 h.

import { aeGuarded, loadRoster } from "./aeroster";
import { dayList, isBusinessDay, ptDate, ptInstant, WORK_END_H, WORK_START_H } from "./aecore";
import { listOrgMembers, userBusyTimes } from "./calendly";
import { json } from "./obshared";
import { CALENDLY_ORGANIZATION_URI, type Env, type SdrUser } from "./types";

const TTL_MS = 10 * 60_000;
const BUSY_CONCURRENCY = 4;
const BUSY_TIMEOUT_MS = 8_000;
let cache: { at: number; key: string; body: unknown } | null = null;
export function clearBusyCache(): void { cache = null; }

/** % (0-100, rounded) of 8-17 PT on `ymd` covered by the merged intervals. */
export function busyPct(intervals: { start: string; end: string }[], ymd: string): number {
  const lo = ptInstant(ymd, WORK_START_H);
  const hi = ptInstant(ymd, WORK_END_H);
  const clipped = intervals
    .map((i) => [Math.max(lo, Date.parse(i.start)), Math.min(hi, Date.parse(i.end))] as [number, number])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const iv of clipped) {
    if (cur && iv[0] <= cur[1]) cur[1] = Math.max(cur[1], iv[1]);
    else { if (cur) total += cur[1] - cur[0]; cur = [iv[0], iv[1]]; }
  }
  if (cur) total += cur[1] - cur[0];
  return Math.round((total / (hi - lo)) * 100);
}

export async function handleAeBusy(env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return aeGuarded(user, "busy", async () => {
    const token = typeof env.CALENDLY_PAT === "string" && env.CALENDLY_PAT ? env.CALENDLY_PAT : null;
    if (!token) return json({ ok: true, status: "unconfigured", aes: {} });
    const days = dayList(ptDate(now)).filter(isBusinessDay);
    const key = days.join(",");
    if (cache && cache.key === key && now.getTime() - cache.at < TTL_MS) return json(cache.body);

    const { rows } = await loadRoster(env, now);
    const active = rows.filter((r) => r.active === 1);
    const members = await listOrgMembers(env, token, CALENDLY_ORGANIZATION_URI);
    if (!members.ok) {
      console.warn("sdr_ae_load busy_members_failed", members.status);
      return json({ ok: true, status: "error", error: `calendly_${members.status}`, aes: {} });
    }
    const uriBy = new Map(members.data.map((m) => [m.email, m.uri]));
    // An AE whose Calendly login differs (jarvis@westpeak.example hosts as
    // jarvis@bryt.example): fall back to the host_email their bookings carry.
    const { results: alias } = await env.DB.prepare(
      `SELECT DISTINCT lower(ae_email) AS ae, lower(host_email) AS host FROM sdr_booking_events
        WHERE ae_email IS NOT NULL AND host_email IS NOT NULL AND lower(ae_email) <> lower(host_email)`,
    ).all<{ ae: string; host: string }>();
    for (const a of alias ?? []) if (!uriBy.has(a.ae) && uriBy.has(a.host)) uriBy.set(a.ae, uriBy.get(a.host)!);
    // Calendly rejects a range in the past, so the window starts now; today's
    // % covers the whole day but only what is still ahead is known.
    const start = new Date(Math.max(now.getTime(), ptInstant(days[0], WORK_START_H)) + 60_000);
    const end = new Date(ptInstant(days[days.length - 1], WORK_END_H));
    const windows: [Date, Date][] = [];
    for (let a = start.getTime(); a < end.getTime(); a += 7 * 86_400_000 - 60_000) {
      windows.push([new Date(a), new Date(Math.min(end.getTime(), a + 7 * 86_400_000 - 60_000))]);
    }
    const aes: Record<string, { matched: boolean; days: Record<string, number | null>; error?: string }> = {};
    let errors = 0;
    // At most BUSY_CONCURRENCY AEs in flight, one retry on a timeout or 429:
    // 26 parallel calls made some time out on the first prod read.
    const fetchOne = async (uri: string, a: Date, b: Date) => {
      const first = await userBusyTimes(env, token, uri, a, b, BUSY_TIMEOUT_MS);
      return !first.ok && (first.status === 0 || first.status === 429) ? userBusyTimes(env, token, uri, a, b, BUSY_TIMEOUT_MS) : first;
    };
    const queue = [...active];
    const worker = async () => { for (let r = queue.shift(); r; r = queue.shift()) await one(r); };
    const one = async (r: (typeof active)[number]) => {
      const uri = uriBy.get(r.email.toLowerCase());
      if (!uri) { aes[r.email] = { matched: false, days: {} }; return; }
      const parts = await Promise.all(windows.map(([a, b]) => fetchOne(uri, a, b)));
      const bad = parts.find((p) => !p.ok);
      if (bad && !bad.ok) { errors++; aes[r.email] = { matched: true, days: {}, error: `calendly_${bad.status}` }; return; }
      const iv = parts.flatMap((p) => (p.ok ? p.data : []));
      const out: Record<string, number | null> = {};
      for (const d of days) out[d] = ptInstant(d, WORK_END_H) <= now.getTime() ? null : busyPct(iv, d);
      aes[r.email] = { matched: true, days: out };
    };
    await Promise.all(Array.from({ length: BUSY_CONCURRENCY }, worker));
    if (errors) console.warn("sdr_ae_load busy_user_failed", errors);
    const body = { ok: true, status: errors === active.length && active.length ? "error" : "ok", fetched_at: now.toISOString(),
      work_hours: `${WORK_START_H}:00-${WORK_END_H}:00 PT`, days, aes };
    if (!errors) cache = { at: now.getTime(), key, body };
    return json(body);
  });
}
