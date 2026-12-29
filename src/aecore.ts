// AE Load board (2026-11-02): the pure rules behind /ae-load. No D1, no fetch,
// so every judgement is unit-tested (src/__tests__/aeload.test.ts).
//
// Rules:
// - An SDR demo is a `created` sdr_booking_events row with route_key in
//   SDR_ROUTES. NULL (unrouted) and any other team are not SDR demos.
// - Net-cancelled: a `canceled` row exists for the same event_uri, or for
//   the same invitee_uri. Whatever the canceled row's own route_key (the
//   drain leaves some NULL).
// - Reschedule: Calendly sends `canceled` (rescheduled=1) for the old
//   booking and `created` (old_invitee_uri = the old invitee) for the new
//   one. The old booking is dropped even if its cancel has not arrived yet;
//   the new one counts. A rescheduled cancel is not a cancellation.
// - Days are America/Los_Angeles calendar days (AE hours 8-5 PT).
// - Capacity level: green < 60%, yellow 60-90%, red >= 90% of capacity.

export const SDR_ROUTES = ["outbound", "plq", "inlume"] as const;
export const PT = "America/Los_Angeles";
export const WORK_START_H = 8;
export const WORK_END_H = 17;

export interface BookingRow {
  kind: string;
  event_uri: string;
  invitee_uri: string | null;
  old_invitee_uri: string | null;
  rescheduled: number | null;
  route_key: string | null;
  start_time: string;
  end_time: string | null;
  ae_email: string | null;
  host_email: string | null;
  host_name: string | null;
  received_at: string;
  /** Pipedrive deal (Cold Calling classifier); absent on older callers. */
  deal_id?: number | null;
}

export interface Demo {
  event_uri: string;
  start: string;
  ae: string;
  host_email: string | null;
  host_name: string | null;
  received_at: string;
  reschedule: boolean;
  route_key: string;
  deal_id: number | null;
}

export const isSdrRoute = (r: string | null | undefined): boolean =>
  typeof r === "string" && (SDR_ROUTES as readonly string[]).includes(r);

const low = (s: string | null | undefined) => (typeof s === "string" && s.trim() ? s.trim().toLowerCase() : null);

/** The AE a booking belongs to: the Pipedrive-resolved ae_email, else the Calendly host. */
export const aeOf = (r: { ae_email: string | null; host_email: string | null }) => low(r.ae_email) ?? low(r.host_email);

/** Live SDR demos: created, SDR route, not cancelled, not superseded by a
 *  reschedule; one per event_uri (the earliest-received row wins). */
export function netDemos(rows: BookingRow[]): Demo[] {
  const cancelEvent = new Set<string>();
  const cancelInvitee = new Set<string>();
  const superseded = new Set<string>();
  for (const r of rows) {
    if (r.kind === "canceled") {
      cancelEvent.add(r.event_uri);
      if (r.invitee_uri) cancelInvitee.add(r.invitee_uri);
    } else if (r.kind === "created" && r.old_invitee_uri) {
      superseded.add(r.old_invitee_uri);
    }
  }
  const out = new Map<string, Demo>();
  for (const r of rows) {
    if (r.kind !== "created" || !isSdrRoute(r.route_key)) continue;
    if (cancelEvent.has(r.event_uri)) continue;
    if (r.invitee_uri && (cancelInvitee.has(r.invitee_uri) || superseded.has(r.invitee_uri))) continue;
    const ae = aeOf(r);
    if (!ae) continue;
    const prev = out.get(r.event_uri);
    if (prev && prev.received_at <= r.received_at) continue;
    out.set(r.event_uri, {
      event_uri: r.event_uri, start: r.start_time, ae, host_email: low(r.host_email), host_name: r.host_name,
      received_at: r.received_at, reschedule: !!r.old_invitee_uri, route_key: r.route_key as string,
      deal_id: typeof r.deal_id === "number" ? r.deal_id : null,
    });
  }
  return [...out.values()].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** Real cancellations of SDR demos (rescheduled cancels excluded), one per
 *  event_uri, attributed to the AE and route of the created row. */
export function sdrCancellations(rows: BookingRow[]): { event_uri: string; start: string; ae: string; host_email: string | null }[] {
  const created = new Map<string, BookingRow>();
  for (const r of rows) if (r.kind === "created" && !created.has(r.event_uri)) created.set(r.event_uri, r);
  const out = new Map<string, { event_uri: string; start: string; ae: string; host_email: string | null }>();
  for (const r of rows) {
    if (r.kind !== "canceled" || r.rescheduled === 1) continue;
    const c = created.get(r.event_uri);
    const route = c?.route_key ?? r.route_key;
    if (!isSdrRoute(route)) continue;
    const ae = aeOf(c ?? r);
    if (!ae || out.has(r.event_uri)) continue;
    out.set(r.event_uri, { event_uri: r.event_uri, start: r.start_time, ae, host_email: low((c ?? r).host_email) });
  }
  return [...out.values()];
}

// -- PT calendar -------------------------------------------------------------

const PT_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: PT, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function ptParts(ms: number): { y: number; m: number; d: number; h: number; min: number } {
  const p: Record<string, number> = {};
  for (const x of PT_PARTS.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute };
}
const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" of the PT calendar day an instant falls on. */
export function ptDate(iso: string | number | Date): string {
  const p = ptParts(new Date(iso).getTime());
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** 0 = Sunday ... 6 = Saturday. */
export const weekday = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
export const isBusinessDay = (ymd: string) => weekday(ymd) >= 1 && weekday(ymd) <= 5;

/** The UTC instant of `hour`:00 PT on `ymd` (DST-correct). */
export function ptInstant(ymd: string, hour: number): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d, hour);
  let guess = wall + 8 * 3_600_000;
  for (let i = 0; i < 2; i++) {
    const p = ptParts(guess);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    guess += wall - shown;
  }
  return guess;
}

/** today, tomorrow, then business days until 7 business days after today are listed. */
export function dayList(today: string): string[] {
  const out = [today];
  let biz = 0;
  for (let i = 1; biz < 7 && i < 30; i++) {
    const d = addDays(today, i);
    const b = isBusinessDay(d);
    if (b) biz++;
    if (i === 1 || b) out.push(d);
  }
  return out;
}

/** Monday..Sunday of the PT week containing `ymd`. */
export function weekOf(ymd: string): { from: string; to: string } {
  const back = (weekday(ymd) + 6) % 7;
  const from = addDays(ymd, -back);
  return { from, to: addDays(from, 6) };
}

// Week view (2026-11-19): /api/ae-load?week=YYYY-MM-DD shows one Monday..Sunday
// week, from WEEKS_BACK weeks before the current one to WEEKS_AHEAD after it.
export const WEEKS_AHEAD = 12;
export const WEEKS_BACK = 8;

/** A real calendar day written exactly "YYYY-MM-DD", else null (2026-02-30 is null). */
export const parseYmd = (v: string | null | undefined): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && addDays(v, 0) === v ? v : null;

/** All seven days, Monday..Sunday, of the week that starts on `from`. */
export const weekDays = (from: string): string[] => Array.from({ length: 7 }, (_, i) => addDays(from, i));

/** Whole weeks from Monday `a` to Monday `b` (negative when `b` is earlier). */
export const weeksBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / (7 * 86_400_000));

export type CapLevel = "green" | "yellow" | "red" | "none";

/** green < 60%, yellow 60-90%, red >= 90% of capacity. Capacity 0: red when anything is booked. */
export function capLevel(booked: number, capacity: number): CapLevel {
  if (!(capacity > 0)) return booked > 0 ? "red" : "none";
  const pct = (booked / capacity) * 100;
  if (pct >= 90) return "red";
  if (pct >= 60) return "yellow";
  return "green";
}
export const capPct = (booked: number, capacity: number) => (capacity > 0 ? Math.round((booked / capacity) * 100) : null);
