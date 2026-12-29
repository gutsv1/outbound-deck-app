// SDR Cold Calling report (2026-11-26). Per-SDR dialer stats.
// - POST /api/ingest/sdr-call-stats: machine push from the dialer,
//   same bearer as call-stats (CALL_STATS_TOKEN), fail closed. Body
//   {rows:[{day,sdr_id,sdr_name,co,dialed,connected,booked,talk_sec,
//   voicemail,callback,dnc,bad_number,active_min}]}, <= CALL_SDR_MAX_ROWS,
//   validated before any write; each row REPLACES (day, sdr_id, co).
// - GET /api/reports/cold-calling?from=&to=&co=: admin only, D1 only.
//   Leaderboard per SDR, daily series per SDR, team totals.
// Definitions (same as the team feed): connected = Routed/Scheduled/Call
// Back/Do Not Contact with duration > 5 s; booked = Routed/Scheduled.
// Log tag `sdr_callsbysdr`.
import { timingSafeEqual } from "./crypto";
import { parseRange } from "./coldcampaigns";
import { validDay } from "./dailyreport";
import { json } from "./obshared";
import { CALL_DIAL_COS } from "./callstats";
import type { Env, SdrUser } from "./types";

export const CALL_SDR_MAX_ROWS = 2000;
const NUMS = ["dialed", "connected", "booked", "talk_sec", "voicemail", "callback", "dnc", "bad_number", "active_min"] as const;
type Num = (typeof NUMS)[number];
export type SdrRow = { day: string; sdr_id: number; sdr_name: string; co: string } & Record<Num, number>;

const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 100_000_000;

export function parseSdrRow(r: unknown): SdrRow | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  if (!validDay(o.day) || !CALL_DIAL_COS.includes(o.co as (typeof CALL_DIAL_COS)[number])) return null;
  if (!count(o.sdr_id) || typeof o.sdr_name !== "string") return null;
  const name = o.sdr_name.trim().slice(0, 80);
  if (!name) return null;
  const out = { day: o.day, sdr_id: o.sdr_id as number, sdr_name: name, co: o.co as string } as SdrRow;
  for (const k of NUMS) {
    const v = o[k] === undefined ? 0 : o[k];
    if (!count(v)) return null;
    out[k] = v as number;
  }
  return out;
}

export async function handleCallsBySdrIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  const secret = env.CALL_STATS_TOKEN;
  const h = request.headers.get("Authorization");
  if (!secret || !h || !h.startsWith("Bearer ") || !timingSafeEqual(h.slice(7), secret)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const raw = (body as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(raw)) return json({ ok: false, error: "rows_required" }, 400);
  if (raw.length > CALL_SDR_MAX_ROWS) return json({ ok: false, error: "too_many_rows" }, 400);
  const rows: SdrRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = parseSdrRow(raw[i]);
    if (!r) return json({ ok: false, error: "bad_row", index: i }, 400);
    rows.push(r);
  }
  const at = now.toISOString();
  const stmts = rows.map((r) => env.DB.prepare(
    `INSERT INTO sdr_call_stats_by_sdr (day, sdr_id, co, sdr_name, ${NUMS.join(", ")}, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
     ON CONFLICT(day, sdr_id, co) DO UPDATE SET sdr_name = excluded.sdr_name,
       ${NUMS.map((k) => `${k} = excluded.${k}`).join(", ")}, updated_at = excluded.updated_at`,
  ).bind(r.day, r.sdr_id, r.co, r.sdr_name, ...NUMS.map((k) => r[k]), at));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok: true, upserted: rows.length });
}

export type Agg = Record<Num, number>;
/** One day of the series: the full metric set, not just the three counts.
 *  Widened 2026-12-03 for the cost-per-demo reader (Toby): a per-day cost
 *  needs per-day talk_sec / active_min, and an aggregate that cannot be
 *  split by day is the one thing a caller cannot derive on their side. */
export interface DayLine extends Agg { day: string }
export interface SdrLine extends Agg {
  sdr_id: number; name: string; days_active: number;
  connect_pct: number | null; book_pct: number | null; dials_per_booking: number | null;
  avg_talk_sec: number | null; dials_per_hour: number | null;
  daily: DayLine[];
}

const zero = (): Agg => Object.fromEntries(NUMS.map((k) => [k, 0])) as Agg;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 10) / 10 : null);

function rates(a: Agg) {
  return {
    connect_pct: pct(a.connected, a.dialed),
    book_pct: pct(a.booked, a.connected),
    dials_per_booking: ratio(a.dialed, a.booked),
    avg_talk_sec: a.dialed ? Math.round(a.talk_sec / a.dialed) : null,
    dials_per_hour: a.active_min >= 15 ? ratio(a.dialed * 60, a.active_min) : null,
  };
}

/** Pure: stored rows -> leaderboard (sorted by booked, then dials) + totals. */
export function buildColdCalling(rows: SdrRow[], days: string[]) {
  const by = new Map<number, { name: string; agg: Agg; perDay: Map<string, Agg> }>();
  const tot = zero();
  const team = new Map<string, Agg>(days.map((d) => [d, zero()]));
  for (const r of rows) {
    let s = by.get(r.sdr_id);
    if (!s) { s = { name: r.sdr_name, agg: zero(), perDay: new Map() }; by.set(r.sdr_id, s); }
    let pd = s.perDay.get(r.day);
    if (!pd) { pd = zero(); s.perDay.set(r.day, pd); }
    const td = team.get(r.day);
    for (const k of NUMS) { s.agg[k] += r[k]; pd[k] += r[k]; tot[k] += r[k]; if (td) td[k] += r[k]; }
  }
  const sdrs: SdrLine[] = [...by.entries()].map(([id, s]) => ({
    sdr_id: id, name: s.name, ...s.agg, ...rates(s.agg),
    days_active: [...s.perDay.values()].filter((a) => a.dialed > 0).length,
    daily: days.map((d) => ({ day: d, ...(s.perDay.get(d) ?? zero()) })),
  })).filter((s) => s.dialed > 0)
    .sort((a, b) => b.booked - a.booked || b.dialed - a.dialed || a.name.localeCompare(b.name));
  return {
    sdrs,
    totals: { ...tot, ...rates(tot), sdrs_active: sdrs.length },
    team_daily: days.map((d) => ({ day: d, ...team.get(d)! })),
  };
}

export function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from + "T12:00:00Z"); t <= Date.parse(to + "T12:00:00Z"); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** GET /api/reports/cold-calling?from=&to=&co= */
export async function handleColdCalling(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const range = parseRange(url, now);
  if (typeof range === "string") return json({ ok: false, error: range }, 400);
  const co = url.searchParams.get("co") || "";
  if (co && !CALL_DIAL_COS.includes(co as (typeof CALL_DIAL_COS)[number])) return json({ ok: false, error: "bad_co" }, 400);
  try {
    const { results } = await env.DB.prepare(
      `SELECT day, sdr_id, co, sdr_name, ${NUMS.join(", ")} FROM sdr_call_stats_by_sdr
       WHERE day >= ?1 AND day <= ?2 AND (?3 = '' OR co = ?3)`,
    ).bind(range.from, range.to, co).all<SdrRow>();
    const m = await env.DB.prepare(`SELECT max(updated_at) AS u, min(day) AS first_day FROM sdr_call_stats_by_sdr`).first<{ u: string | null; first_day: string | null }>();
    return json({ ok: true, from: range.from, to: range.to, co: co || null, updated_at: m?.u ?? null, first_day: m?.first_day ?? null,
      ...buildColdCalling(results ?? [], dayList(range.from, range.to)) });
  } catch (err) {
    console.warn("sdr_callsbysdr", String(err).slice(0, 200));
    return json({ ok: false, error: "cold_calling_unavailable" }, 503);
  }
}
