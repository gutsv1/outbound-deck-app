// Full Funnel Performance routes (2026-11-03). Admin session, D1 only on the
// read path (Pipedrive is read by the cron, src/funnelsync.ts).
// - GET  /api/reports/funnel?week=YYYY-MM-DD  -> three brand tables, Sun..Sat,
//        plus weekly targets and the Store Leads / BuiltWith mix (sdr_lead_sources)
// - PUT  /api/reports/funnel/override {brand, day, metric, value}
//        value null or "" clears (falls back to the computed value). Every
//        change is logged in sdr_funnel_override_log (who / when / old / new).
// - POST /api/reports/funnel/sync -> run the Pipedrive sync now (budget-gated)
// Sources per count (computed values; any count cell can be overridden):
//   contacted / replies / positive(= New Positives, unique) <- sdr_daily_report
//     main rows (is_sub = 0; "NEW ·" sub-rows are already in their parent)
//   booked_email / booked_call <- sdr_funnel_booked (Pipedrive, Pedro
//     2026-11-25: the SDR manager's saved "Demo Booked" filter per brand,
//     split by Deal Source, PT day of the stage entry; src/funnelbooked.ts).
//     "Demos Booked (total)" = their sum, derived, not overridable. The
//     Calendly ledger (sdr_booking_events) no longer feeds this page; it
//     still feeds the Bookings report, AE Load, Cold Calling and the drain.
//   held / won <- sdr_funnel_pd (the Pipedrive sync)

import { addDays, ptDate } from "./aecore";
import {
  addCount, aggregateTable, brandForCompany, bucketWeeks, DIAL_CO_BRAND, buildFunnel, buildRollup, buildTargets, isBrand, isOverridable, sundayOf,
  parseOverrideValue, weekDays, type Counts, type Override,
} from "./funnel";
import { runFunnelSync, SYNC_STATUS_KEY } from "./funnelsync";
import { partialDays } from "./reports";
import { json } from "./obshared";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_funnel";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d: unknown): d is string =>
  typeof d === "string" && DAY_RE.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));

async function guard(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "funnel_unavailable" }, 503);
  }
}

export async function readCounts(env: Env, days: string[]): Promise<Counts> {
  const c: Counts = {};
  const from = days[0], to = days[days.length - 1];
  const { results: rep } = await env.DB.prepare(
    "SELECT day, company, contacted, replies, new_pos FROM sdr_daily_report WHERE is_sub = 0 AND day >= ? AND day <= ?",
  ).bind(from, to).all<{ day: string; company: string; contacted: number; replies: number; new_pos: number | null }>();
  for (const r of rep ?? []) {
    const b = brandForCompany(r.company);
    addCount(c, b, "contacted", r.day, r.contacted);
    addCount(c, b, "replies", r.day, r.replies);
    addCount(c, b, "positive", r.day, r.new_pos ?? 0);
  }
  const { results: bk } = await env.DB.prepare(
    "SELECT day, brand, metric, n FROM sdr_funnel_booked WHERE day >= ? AND day <= ?",
  ).bind(from, to).all<{ day: string; brand: string; metric: string; n: number }>();
  for (const r of bk ?? []) if (isBrand(r.brand) && (r.metric === "booked_email" || r.metric === "booked_call")) addCount(c, r.brand, r.metric, r.day, r.n);
  const { results: pd } = await env.DB.prepare(
    "SELECT day, brand, metric, n FROM sdr_funnel_pd WHERE day >= ? AND day <= ?",
  ).bind(from, to).all<{ day: string; brand: string; metric: string; n: number }>();
  for (const r of pd ?? []) if (isBrand(r.brand) && (r.metric === "held" || r.metric === "won")) addCount(c, r.brand, r.metric, r.day, r.n);
  // Cold calling top of funnel (2026-11-26): the dialer feed (src/callstats.ts),
  // PT days. No table yet / no rows -> zeros, never a failed page.
  try {
    const { results: dl } = await env.DB.prepare(
      "SELECT day, co, dialed, connected FROM sdr_call_stats WHERE day >= ? AND day <= ?",
    ).bind(from, to).all<{ day: string; co: string; dialed: number; connected: number }>();
    for (const r of dl ?? []) {
      const b = DIAL_CO_BRAND[r.co] ?? null;
      addCount(c, b, "dialed", r.day, r.dialed);
      addCount(c, b, "connected", r.day, r.connected);
    }
  } catch (err) {
    console.warn(`${LOG} dials_read_failed`, String(err).slice(0, 200));
  }
  return c;
}

async function readOverrides(env: Env, from: string, to: string): Promise<Override[]> {
  const { results } = await env.DB.prepare(
    "SELECT brand, day, metric, value, updated_by, updated_at FROM sdr_funnel_overrides WHERE day >= ? AND day <= ?",
  ).bind(from, to).all<Override>();
  // Retired keys (the old single "booked", 2026-11-25) are ignored.
  return (results ?? []).filter((o) => isBrand(o.brand) && isOverridable(o.metric));
}

async function readSources(env: Env, from: string, to: string) {
  const { results } = await env.DB.prepare(
    "SELECT day, brand, source, added, contacted FROM sdr_lead_sources WHERE day >= ? AND day <= ?",
  ).bind(from, to).all<{ day: string; brand: string; source: string; added: number; contacted: number }>();
  return results ?? [];
}

export const RANGE_MAX_DAYS = 93;
type Range = { ok: true; mode: "week" | "month" | "custom"; days: string[]; prev: Record<string, string>; next: Record<string, string> } | { ok: false; error: string };

/** Pure: the requested range. Week = Sun..Sat containing ?week (default today). */
export function parseRange(url: URL, today: string): Range {
  const span = (a: string, b: string) => { const out: string[] = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push(d); return out; };
  const m = url.searchParams.get("month");
  if (m !== null) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return { ok: false, error: "invalid_month" };
    const first = m + "-01";
    const nextFirst = addDays(first, 32).slice(0, 7) + "-01";
    const prevFirst = addDays(first, -1).slice(0, 7) + "-01";
    return { ok: true, mode: "month", days: span(first, addDays(nextFirst, -1)), prev: { month: prevFirst.slice(0, 7) }, next: { month: nextFirst.slice(0, 7) } };
  }
  const f = url.searchParams.get("from"), t = url.searchParams.get("to");
  if (f !== null || t !== null) {
    if (!validDay(f) || !validDay(t) || f > t) return { ok: false, error: "invalid_range" };
    const days = span(f, t);
    if (days.length > RANGE_MAX_DAYS) return { ok: false, error: "range_too_long" };
    const n = days.length;
    return { ok: true, mode: "custom", days, prev: { from: addDays(f, -n), to: addDays(t, -n) }, next: { from: addDays(f, n), to: addDays(t, n) } };
  }
  const q = url.searchParams.get("week");
  const start = sundayOf(validDay(q) ? q : today);
  return { ok: true, mode: "week", days: weekDays(start), prev: { week: addDays(start, -7) }, next: { week: addDays(start, 7) } };
}

export async function handleFunnel(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guard(user, "read", async () => {
    // Range (2026-11-27): ?week=<day> (default), ?month=YYYY-MM, or ?from=&to= (<= RANGE_MAX_DAYS).
    const range = parseRange(url, ptDate(now));
    if (!range.ok) return json({ ok: false, error: range.error }, 400);
    const { mode, days } = range;
    const monday = days[0];
    const last = days[days.length - 1];
    const [counts, overrides, src] = await Promise.all([readCounts(env, days), readOverrides(env, days[0], last), readSources(env, days[0], last)]);
    const { results: log } = await env.DB.prepare(
      `SELECT brand, day, metric, old_value, new_value, user_email, at FROM sdr_funnel_override_log
         WHERE day >= ? AND day <= ? ORDER BY id DESC LIMIT 50`,
    ).bind(days[0], last).all();
    const st = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(SYNC_STATUS_KEY).first<{ value: string }>();
    let pd_sync: unknown = null;
    try { pd_sync = st ? JSON.parse(st.value) : null; } catch { pd_sync = null; }
    const brands = buildFunnel(days, counts, overrides);
    const rollup = buildRollup(days, brands);
    // Week view: one column per day (editable). Month / custom: one column per
    // Sun..Sat week (read-only sums); the daily tables still feed the charts.
    const buckets = mode === "week" ? null : bucketWeeks(days);
    const dl = await env.DB.prepare("SELECT MAX(updated_at) AS at FROM sdr_call_stats").first<{ at: string | null }>().catch(() => null);
    return json({
      ok: true, mode, week: monday, from: days[0], to: last, days, prev_week: addDays(monday, -7), next_week: addDays(monday, 7),
      prev: range.prev, next: range.next,
      columns: buckets ? buckets.map((b) => ({ start: b.start, end: b.end })) : days.map((d) => ({ start: d, end: d })),
      brands: buckets ? brands.map((t) => aggregateTable(t, days, buckets)) : brands,
      rollup: buckets ? aggregateTable(rollup, days, buckets) : rollup,
      daily: { rollup, brands },
      targets: buildTargets(days, brands, src, ptDate(now)), partial_days: await partialDays(env, days[0], last), log: log ?? [], pd_sync, dials_at: dl?.at ?? null,
    });
  });
}

export async function handleFunnelOverride(request: Request, env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guard(user, "override", async () => {
    let b: Record<string, unknown>;
    try { b = (await request.json()) as Record<string, unknown>; } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    if (!b || typeof b !== "object") return json({ ok: false, error: "invalid_json" }, 400);
    if (!isBrand(b.brand)) return json({ ok: false, error: "invalid_brand" }, 400);
    if (!isOverridable(b.metric)) return json({ ok: false, error: "invalid_metric" }, 400);
    if (!validDay(b.day)) return json({ ok: false, error: "invalid_day" }, 400);
    const value = parseOverrideValue(b.value);
    if (value === undefined) return json({ ok: false, error: "invalid_value" }, 400);
    const { brand, metric, day } = b as { brand: string; metric: string; day: string };
    const prev = await env.DB.prepare("SELECT value FROM sdr_funnel_overrides WHERE brand = ? AND day = ? AND metric = ?")
      .bind(brand, day, metric).first<{ value: number }>();
    const old = prev ? prev.value : null;
    if (old === value) return json({ ok: true, changed: false, brand, day, metric, value });
    const at = now.toISOString();
    const write = value === null
      ? env.DB.prepare("DELETE FROM sdr_funnel_overrides WHERE brand = ? AND day = ? AND metric = ?").bind(brand, day, metric)
      : env.DB.prepare(`INSERT INTO sdr_funnel_overrides (brand, day, metric, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(brand, day, metric) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`).bind(brand, day, metric, value, user.email, at);
    await env.DB.batch([write, env.DB.prepare(
      "INSERT INTO sdr_funnel_override_log (brand, day, metric, old_value, new_value, user_email, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(brand, day, metric, old, value, user.email, at)]);
    console.log(`${LOG} override ${JSON.stringify({ brand, day, metric, old, value, by: user.email })}`);
    return json({ ok: true, changed: true, brand, day, metric, value, old });
  });
}

export async function handleFunnelSync(env: Env, user: SdrUser): Promise<Response> {
  return guard(user, "sync", async () => json({ ok: true, ...(await runFunnelSync(env, new Date(), true)) }));
}
