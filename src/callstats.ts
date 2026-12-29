// Dialer stats (2026-11-13). The dialer pushes daily
// aggregates every 15 min; this is the receiving side only.
// - POST /api/ingest/call-stats: bearer CALL_STATS_TOKEN (constant-time),
//   above the session gate, fail closed (unset secret or bad bearer -> 401).
//   Body {rows:[{day,co,dialed,connected,booked}]}, <= CALL_DIALS_MAX_ROWS,
//   whole body validated before any write; each row REPLACES (day, co)
//   because the pusher always sends full-day totals.
// - callStatRows(): the dial rows of the Cold Calling week grid (src/callweek.ts).
//   Days with no pushed row read null (drawn as a dash). Log tag `sdr_callstats`.
import { timingSafeEqual } from "./crypto";
import { validDay } from "./dailyreport";
import { json } from "./obshared";
import type { Env } from "./types";

export const CALL_DIALS_MAX_ROWS = 200;
export const CALL_DIAL_COS = ["WP", "PLQ", "INV", "OTHER"] as const;
type Co = (typeof CALL_DIAL_COS)[number];
export interface DialRow { day: string; co: Co; dialed: number; connected: number; booked: number }

const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1_000_000;

export function parseDialRow(r: unknown): DialRow | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  if (!validDay(o.day) || !CALL_DIAL_COS.includes(o.co as Co)) return null;
  if (!count(o.dialed) || !count(o.connected) || !count(o.booked)) return null;
  return { day: o.day, co: o.co as Co, dialed: o.dialed as number, connected: o.connected as number, booked: o.booked as number };
}

export async function handleCallStatsIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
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
  if (raw.length > CALL_DIALS_MAX_ROWS) return json({ ok: false, error: "too_many_rows" }, 400);
  const rows: DialRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = parseDialRow(raw[i]);
    if (!r) return json({ ok: false, error: "bad_row", index: i }, 400);
    rows.push(r);
  }
  if (rows.length) {
    const at = now.toISOString();
    await env.DB.batch(rows.map((r) => env.DB.prepare(
      `INSERT INTO sdr_call_stats (day, co, dialed, connected, booked, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(day, co) DO UPDATE SET dialed = excluded.dialed, connected = excluded.connected,
         booked = excluded.booked, updated_at = excluded.updated_at`,
    ).bind(r.day, r.co, r.dialed, r.connected, r.booked, at)));
  }
  return json({ ok: true, upserted: rows.length });
}

export interface DialGridRow { label: string; fmt: "int" | "pct" | "ratio"; days: (number | null)[]; total: number | null }

const BRANDS: [Co, string, "wp" | "plq" | "inv"][] = [["WP", "WP", "wp"], ["PLQ", "PLQ", "plq"], ["INV", "INV", "inv"]];

/** Pure: dial rows for `days` from stored rows and the Pipedrive booked
 *  counts per brand ({wp:[..5], plq, inv}). null = no data. */
export function buildDialRows(days: string[], stored: DialRow[], booked: Record<string, number[]>): DialGridRow[] {
  const has = days.map((d) => stored.some((r) => r.day === d));
  const any = has.some(Boolean);
  const sum = (d: string, f: (r: DialRow) => number, co?: Co) =>
    stored.filter((r) => r.day === d && (!co || r.co === co)).reduce((a, r) => a + f(r), 0);
  const series = (f: (r: DialRow) => number, co?: Co) => {
    const v = days.map((d, i) => (has[i] ? sum(d, f, co) : null));
    return { days: v, total: any ? v.reduce<number>((a, x) => a + (x ?? 0), 0) : null };
  };
  const div = (a: number | null, b: number | null, k = 1) => (a === null || b === null || !b ? null : Math.round((a / b) * k * 10) / 10);
  const rows: DialGridRow[] = [];
  const dialed = (co?: Co) => series((r) => r.dialed, co);
  const conn = (co?: Co) => series((r) => r.connected, co);
  rows.push({ label: "Total Dialed", fmt: "int", ...dialed() });
  for (const [co, l] of BRANDS) rows.push({ label: `${l} Dialed`, fmt: "int", ...dialed(co) });
  for (const [co, l] of BRANDS) rows.push({ label: `${l} Connected`, fmt: "int", ...conn(co) });
  const tc = conn(), td = dialed();
  rows.push({ label: "Total Connected", fmt: "int", ...tc });
  rows.push({ label: "Connect rate", fmt: "pct", days: days.map((_, i) => div(tc.days[i], td.days[i], 100)), total: div(tc.total, td.total, 100) });
  for (const [co, l, b] of BRANDS) {
    const d = dialed(co), bk = booked[b] ?? [];
    const bt = bk.reduce((a, x) => a + x, 0);
    rows.push({ label: `${l} Dials per booking`, fmt: "ratio", days: days.map((_, i) => div(d.days[i], bk[i] ?? 0)), total: div(d.total, bt) });
  }
  return rows;
}

/** Stored rows for `days` and max(updated_at). Never throws (no table -> none). */
export async function loadDials(env: Env, days: string[]): Promise<{ rows: DialRow[]; updated_at: string | null }> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT day, co, dialed, connected, booked FROM sdr_call_stats WHERE day >= ? AND day <= ?`,
    ).bind(days[0], days[days.length - 1]).all<DialRow>();
    const m = await env.DB.prepare(`SELECT max(updated_at) AS u FROM sdr_call_stats`).first<{ u: string | null }>();
    return { rows: results ?? [], updated_at: m?.u ?? null };
  } catch (err) {
    console.warn("sdr_callstats", String(err).slice(0, 160));
    return { rows: [], updated_at: null };
  }
}
