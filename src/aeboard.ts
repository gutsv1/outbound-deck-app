// AE Load board (2026-11-02): builds the /api/ae-load body from roster +
// booking rows. Pure (no D1, no fetch); tested in src/__tests__/aeload.test.ts.
// "Can take more": the least-loaded active AEs over the next 7 business
// days (load < 90%, a free slot tomorrow, under weekly capacity), at most
// ceil(active / 3) and never more than 3.

import {
  addDays, aeOf, capLevel, capPct, dayList, isBusinessDay, isSdrRoute, netDemos, ptDate, sdrCancellations, weekDays, weekOf,
  type BookingRow, type CapLevel,
} from "./aecore";
import { sourceOf } from "./callcore";

export interface RosterRow {
  email: string;
  name: string;
  active: number;
  daily_capacity: number;
  weekly_capacity: number;
  slack_user_id: string | null;
  notes: string | null;
}

/** n = all demos (capacity math unchanged); n_call / n_ce = Cold Calling / cold email split of n (2026-11-09). */
export interface DayCell { date: string; n: number; n_call: number; n_ce: number; cap: number; pct: number | null; level: CapLevel }

export interface AeCard {
  email: string;
  name: string;
  daily_capacity: number;
  weekly_capacity: number;
  days: DayCell[];
  week: { n: number; cap: number; pct: number | null; level: CapLevel };
  tomorrow: { n: number; free: number; level: CapLevel };
  next_demo: string | null;
  booked_24h: number;
  cancels_7d: number;
  load_pct: number | null;
  can_take_more: boolean;
}

export interface Board {
  generated_at: string;
  today: string;
  tomorrow: string;
  days: { date: string; weekday: string; business: boolean }[];
  week: { from: string; to: string };
  summary: { tomorrow_total: number; tomorrow_on_roster: number; at_capacity: number; free_slots_tomorrow: number; active_aes: number };
  off_roster: { email: string; name: string | null; upcoming: number }[];
  aes: AeCard[];
}

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HOUR = 3_600_000;

export function buildBoard(roster: RosterRow[], rows: BookingRow[], now = new Date(), ph: ReadonlySet<number> = new Set()): Board {
  const nowMs = now.getTime();
  const today = ptDate(nowMs);
  const tomorrow = addDays(today, 1);
  const days = dayList(today);
  const week = weekOf(today);
  const demos = netDemos(rows);
  const cancels = sdrCancellations(rows).filter((c) => {
    const t = Date.parse(c.start);
    return t >= nowMs && t < nowMs + 7 * 24 * HOUR;
  });
  const booked24 = rows.filter((r) => r.kind === "created" && isSdrRoute(r.route_key) && !r.old_invitee_uri &&
    Date.parse(r.received_at) > nowMs - 24 * HOUR && Date.parse(r.received_at) <= nowMs);
  const seen24 = new Set<string>();

  // Roster lookup by email; ae_email OR host_email may match (jarvis@bryt.example hosts as jarvis@westpeak.example).
  const active = roster.filter((r) => r.active === 1);
  const byEmail = new Map(active.map((r) => [r.email.toLowerCase(), r]));
  // Deactivated roster AEs are excluded everywhere (no card, no totals, no "not on the roster" mention).
  const inactive = new Set(roster.filter((r) => r.active !== 1).map((r) => r.email.toLowerCase()));
  const keyOf = (ae: string, host: string | null) => (byEmail.has(ae) ? ae : host && byEmail.has(host) ? host : null);

  const perAe = new Map<string, { byDay: Map<string, number>; callDay: Map<string, number>; week: number; next: string | null; b24: number; c7: number }>();
  for (const r of active) perAe.set(r.email.toLowerCase(), { byDay: new Map(), callDay: new Map(), week: 0, next: null, b24: 0, c7: 0 });
  const off = new Map<string, { email: string; name: string | null; upcoming: number }>();
  let tomorrowTotal = 0;

  for (const d of demos) {
    const day = ptDate(d.start);
    if (inactive.has(d.ae) || (d.host_email && inactive.has(d.host_email))) continue;
    if (day === tomorrow) tomorrowTotal++;
    const k = keyOf(d.ae, d.host_email);
    if (!k) {
      if (Date.parse(d.start) >= nowMs) {
        const o = off.get(d.ae) ?? { email: d.ae, name: d.host_name, upcoming: 0 };
        o.upcoming++;
        off.set(d.ae, o);
      }
      continue;
    }
    const a = perAe.get(k)!;
    a.byDay.set(day, (a.byDay.get(day) ?? 0) + 1);
    if (sourceOf(d.deal_id, ph) === "cold_call") a.callDay.set(day, (a.callDay.get(day) ?? 0) + 1);
    if (day >= week.from && day <= week.to) a.week++;
    if (Date.parse(d.start) >= nowMs && (!a.next || Date.parse(d.start) < Date.parse(a.next))) a.next = d.start;
  }
  for (const r of booked24) {
    if (seen24.has(r.event_uri)) continue;
    seen24.add(r.event_uri);
    const k = keyOf(aeOf(r) ?? "", (r.host_email ?? "").toLowerCase() || null);
    if (k) perAe.get(k)!.b24++;
  }
  for (const c of cancels) {
    const k = keyOf(c.ae, c.host_email);
    if (k) perAe.get(k)!.c7++;
  }

  const biz7 = days.filter((d) => d !== today && isBusinessDay(d)).slice(0, 7);
  const cards: AeCard[] = active.map((r) => {
    const a = perAe.get(r.email.toLowerCase())!;
    const cap = r.daily_capacity;
    const cells = days.map((date) => {
      const n = a.byDay.get(date) ?? 0;
      const c = isBusinessDay(date) ? cap : 0;
      const nPh = a.callDay.get(date) ?? 0;
      return { date, n, n_call: nPh, n_ce: n - nPh, cap: c, pct: capPct(n, c), level: capLevel(n, c) };
    });
    const tn = a.byDay.get(tomorrow) ?? 0;
    const tCap = isBusinessDay(tomorrow) ? cap : 0;
    const load = biz7.reduce((s, d) => s + (a.byDay.get(d) ?? 0), 0);
    return {
      email: r.email, name: r.name, daily_capacity: cap, weekly_capacity: r.weekly_capacity,
      days: cells,
      week: { n: a.week, cap: r.weekly_capacity, pct: capPct(a.week, r.weekly_capacity), level: capLevel(a.week, r.weekly_capacity) },
      tomorrow: { n: tn, free: Math.max(0, tCap - tn), level: capLevel(tn, tCap) },
      next_demo: a.next, booked_24h: a.b24, cancels_7d: a.c7,
      load_pct: capPct(load, cap * biz7.length), can_take_more: false,
    };
  });

  const eligible = cards
    .filter((c) => c.load_pct !== null && c.load_pct < 90 && c.week.n < c.weekly_capacity && (c.tomorrow.free > 0 || !isBusinessDay(tomorrow)))
    .sort((x, y) => (x.load_pct! - y.load_pct!) || (x.tomorrow.n - y.tomorrow.n) || x.name.localeCompare(y.name));
  const take = Math.min(3, Math.ceil(cards.length / 3));
  for (const c of eligible.slice(0, take)) c.can_take_more = true;

  // Pedro 2026-11-03: busiest today first, then busiest tomorrow, then name.
  const nOn = (c: AeCard, d: string) => c.days.find((x) => x.date === d)?.n ?? 0;
  cards.sort((x, y) => (nOn(y, today) - nOn(x, today)) || (y.tomorrow.n - x.tomorrow.n) || x.name.localeCompare(y.name));
  return {
    generated_at: now.toISOString(), today, tomorrow,
    days: days.map((d) => ({ date: d, weekday: WD[new Date(`${d}T12:00:00Z`).getUTCDay()], business: isBusinessDay(d) })),
    week,
    summary: {
      tomorrow_total: tomorrowTotal,
      tomorrow_on_roster: cards.reduce((s, c) => s + c.tomorrow.n, 0),
      at_capacity: cards.filter((c) => c.daily_capacity > 0 && isBusinessDay(tomorrow) && c.tomorrow.n >= c.daily_capacity).length,
      free_slots_tomorrow: cards.reduce((s, c) => s + c.tomorrow.free, 0),
      active_aes: cards.length,
    },
    off_roster: [...off.values()].sort((x, y) => y.upcoming - x.upcoming),
    aes: cards,
  };
}

// -- Week view (2026-11-19) ---------------------------------------------------
// One Monday..Sunday week that is not the current one (?week=YYYY-MM-DD).
// Same net-demo rules, per-day cells and week total as the live board. What
// only means something "now" is null rather than a misleading number:
// tomorrow, next_demo, booked_24h, cancels_7d, load_pct; can_take_more is
// always false. All seven days are listed so the cells add up to the week.
// Capacities are the roster's current ones (no history is kept).

export interface WeekCard {
  email: string;
  name: string;
  daily_capacity: number;
  weekly_capacity: number;
  days: DayCell[];
  week: AeCard["week"];
  tomorrow: null;
  next_demo: null;
  booked_24h: null;
  cancels_7d: null;
  load_pct: null;
  can_take_more: false;
}

export interface WeekBoard {
  generated_at: string;
  today: string;
  tomorrow: string;
  days: Board["days"];
  week: { from: string; to: string };
  is_current_week: false;
  /** week_total = every SDR demo of the week (off-roster included); week_full = AEs at or over weekly capacity. */
  summary: { week_total: number; week_on_roster: number; week_full: number; free_slots_week: number; active_aes: number };
  /** `upcoming` here = that AE's demos in the shown week. */
  off_roster: Board["off_roster"];
  aes: WeekCard[];
}

export function buildWeekBoard(roster: RosterRow[], rows: BookingRow[], weekFrom: string, now = new Date(), ph: ReadonlySet<number> = new Set()): WeekBoard {
  const today = ptDate(now.getTime());
  const days = weekDays(weekFrom);
  const week = { from: days[0], to: days[6] };
  const active = roster.filter((r) => r.active === 1);
  const byEmail = new Map(active.map((r) => [r.email.toLowerCase(), r]));
  const inactive = new Set(roster.filter((r) => r.active !== 1).map((r) => r.email.toLowerCase()));
  const perAe = new Map(active.map((r) => [r.email.toLowerCase(), { byDay: new Map<string, number>(), callDay: new Map<string, number>(), week: 0 }]));
  const off = new Map<string, { email: string; name: string | null; upcoming: number }>();
  let total = 0;

  for (const d of netDemos(rows)) {
    const day = ptDate(d.start);
    // The read may carry rows of other weeks (the new half of a reschedule): only this week counts.
    if (day < week.from || day > week.to) continue;
    if (inactive.has(d.ae) || (d.host_email && inactive.has(d.host_email))) continue;
    total++;
    const k = byEmail.has(d.ae) ? d.ae : d.host_email && byEmail.has(d.host_email) ? d.host_email : null;
    if (!k) {
      const o = off.get(d.ae) ?? { email: d.ae, name: d.host_name, upcoming: 0 };
      o.upcoming++;
      off.set(d.ae, o);
      continue;
    }
    const a = perAe.get(k)!;
    a.byDay.set(day, (a.byDay.get(day) ?? 0) + 1);
    if (sourceOf(d.deal_id, ph) === "cold_call") a.callDay.set(day, (a.callDay.get(day) ?? 0) + 1);
    a.week++;
  }

  const cards: WeekCard[] = active.map((r) => {
    const a = perAe.get(r.email.toLowerCase())!;
    const cells = days.map((date) => {
      const n = a.byDay.get(date) ?? 0;
      const c = isBusinessDay(date) ? r.daily_capacity : 0;
      const nPh = a.callDay.get(date) ?? 0;
      return { date, n, n_call: nPh, n_ce: n - nPh, cap: c, pct: capPct(n, c), level: capLevel(n, c) };
    });
    return {
      email: r.email, name: r.name, daily_capacity: r.daily_capacity, weekly_capacity: r.weekly_capacity,
      days: cells,
      week: { n: a.week, cap: r.weekly_capacity, pct: capPct(a.week, r.weekly_capacity), level: capLevel(a.week, r.weekly_capacity) },
      tomorrow: null, next_demo: null, booked_24h: null, cancels_7d: null, load_pct: null, can_take_more: false,
    };
  });
  // Busiest week first, then name (the live board sorts on today, which this week does not have).
  cards.sort((x, y) => (y.week.n - x.week.n) || x.name.localeCompare(y.name));
  return {
    generated_at: now.toISOString(), today, tomorrow: addDays(today, 1),
    days: days.map((d) => ({ date: d, weekday: WD[new Date(`${d}T12:00:00Z`).getUTCDay()], business: isBusinessDay(d) })),
    week, is_current_week: false,
    summary: {
      week_total: total,
      week_on_roster: cards.reduce((s, c) => s + c.week.n, 0),
      week_full: cards.filter((c) => c.weekly_capacity > 0 && c.week.n >= c.weekly_capacity).length,
      free_slots_week: cards.reduce((s, c) => s + Math.max(0, c.weekly_capacity - c.week.n), 0),
      active_aes: cards.length,
    },
    off_roster: [...off.values()].sort((x, y) => y.upcoming - x.upcoming),
    aes: cards,
  };
}
