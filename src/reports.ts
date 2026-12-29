// Reports center (2026-11-03).
// - POST /api/ingest/daily-report: bearer LEADGEN_INGEST_TOKEN (leadgen host,
//   same principal as /api/ingest/mh-dbl), above the session gate, 403
//   fail-closed. Upsert by (day, company). An all-zero day is REFUSED (the BQ
//   sync has not landed): nothing stored, 409 zero_day when nothing else was,
//   so the host retries later.
// - GET /api/reports/{daily,trend,bookings}: admin session, D1 only.
// - GET /api/reports/lead-contacted?day=&format=slack: the exact fmt.py text.
//   Admin session, or the same bearer (for the 07:30 Slack poster).
// - POST /api/reports/lead-contacted/claim?day=: bearer only. Returns the text
//   ONCE per day (sdr_report_posts PK); a second claim is 409 already_posted.
//   The Worker has no Slack sink for C0EXAMPL017, so the poster claims first.

import { timingSafeEqual } from "./crypto";
import { addDaysUtc, isSlackVariant, isZeroDay, parseIngestRow, slackText, validDay, type ReportRow } from "./dailyreport";
import { GRAINS, buildDaily, buildGrainTrend, trendWindow, type Grain } from "./dailyview";
import { addDays, ptDate, ptInstant } from "./aecore";
import { buildBookings, type LedgerRow } from "./reportbookings";
import { json } from "./obshared";
import { loadColdCallBookings, loadColdCallSet } from "./coldcalldeals";
import { loadDials } from "./callstats";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_reports";
export const REPORT_KEY = "lead_contacted";
export const INGEST_MAX_ROWS = 1000;
export const INGEST_MAX_BYTES = 256 * 1024;
const COLS = "day, company, is_sub, parent, contacted, replies, old_pos, new_pos, sent, bounced";

export function bearerOk(request: Request, env: Env): boolean {
  const secret = env.LEADGEN_INGEST_TOKEN;
  const h = request.headers.get("Authorization");
  if (!secret || !h || !h.startsWith("Bearer ")) return false;
  return timingSafeEqual(h.slice("Bearer ".length), secret);
}

async function guard(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
}

export async function readRows(env: Env, from: string, to: string): Promise<ReportRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${COLS} FROM sdr_daily_report WHERE day >= ? AND day <= ? ORDER BY day, is_sub, company`,
  ).bind(from, to).all<ReportRow>();
  return results ?? [];
}

async function latestDay(env: Env): Promise<string | null> {
  const r = await env.DB.prepare("SELECT max(day) AS d FROM sdr_daily_report WHERE is_sub = 0").first<{ d: string | null }>();
  return r?.d ?? null;
}

const UPSERT = `INSERT INTO sdr_daily_report (${COLS}, source, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(day, company) DO UPDATE SET is_sub = excluded.is_sub, parent = excluded.parent,
  contacted = excluded.contacted, replies = excluded.replies, old_pos = excluded.old_pos, new_pos = excluded.new_pos,
  sent = excluded.sent, bounced = excluded.bounced, source = excluded.source, synced_at = excluded.synced_at`;
/** Intraday feed (source 'live', 2026-11-05): a PARTIAL current day from Instantly. It may only replace
 *  other live rows; the final next-morning ingest (any other source) always wins and is never touched. */
export const LIVE_SOURCE = "live";
const UPSERT_LIVE = UPSERT + " WHERE sdr_daily_report.source = 'live'";

/** Days in [from, to] that still hold a partial (live) main row. */
export async function partialDays(env: Env, from: string, to: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT day FROM sdr_daily_report WHERE is_sub = 0 AND source = 'live' AND day >= ? AND day <= ? ORDER BY day",
  ).bind(from, to).all<{ day: string }>();
  return (results ?? []).map((r) => r.day);
}

export async function handleDailyReportIngest(request: Request, env: Env, now = new Date()): Promise<Response> {
  if (!bearerOk(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const raw = await request.text();
  if (raw.length > INGEST_MAX_BYTES) return json({ ok: false, error: "too_large" }, 413);
  let body: { rows?: unknown; source?: unknown };
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  if (!Array.isArray(body?.rows) || !body.rows.length) return json({ ok: false, error: "no_rows" }, 400);
  if (body.rows.length > INGEST_MAX_ROWS) return json({ ok: false, error: "too_many_rows" }, 413);
  const source = typeof body.source === "string" && /^[\w.-]{1,32}$/.test(body.source) ? body.source : "bq";
  const byDay = new Map<string, ReportRow[]>();
  for (let i = 0; i < body.rows.length; i++) {
    const r = parseIngestRow(body.rows[i]);
    if (typeof r === "string") return json({ ok: false, error: r, index: i }, 400);
    byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  }
  const stored: string[] = [];
  const refused: { day: string; reason: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  const at = now.toISOString();
  for (const [day, rows] of [...byDay.entries()].sort()) {
    if (isZeroDay(rows)) {
      console.warn(`${LOG} zero_day_refused`, day);
      refused.push({ day, reason: "zero_day" });
      continue;
    }
    stored.push(day);
    for (const r of rows) stmts.push(env.DB.prepare(source === LIVE_SOURCE ? UPSERT_LIVE : UPSERT).bind(r.day, r.company, r.is_sub, r.parent, r.contacted,
      r.replies, r.old_pos, r.new_pos, r.sent, r.bounced, source, at));
  }
  try {
    if (stmts.length) await env.DB.batch(stmts);
  } catch (err) {
    console.warn(`${LOG} ingest_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
  const status = stored.length === 0 ? 409 : 200;
  return json({ ok: stored.length > 0, error: stored.length ? undefined : "zero_day", received: body.rows.length,
    applied: stmts.length, stored, refused }, status);
}

async function postedAt(env: Env, day: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT claimed_at FROM sdr_report_posts WHERE report = ? AND day = ?")
    .bind(REPORT_KEY, day).first<{ claimed_at: string }>();
  return r?.claimed_at ?? null;
}

export async function handleReportsDaily(env: Env, user: SdrUser, url: URL): Promise<Response> {
  return guard(user, "daily", async () => {
    const q = url.searchParams.get("day");
    const latest = await latestDay(env);
    const day = validDay(q) ? q : latest;
    if (!day) return json({ ok: true, day: null, latest, has_data: false });
    const rows = await readRows(env, addDaysUtc(day, -7), day);
    const synced = await env.DB.prepare("SELECT max(synced_at) AS s FROM sdr_daily_report WHERE day = ?").bind(day).first<{ s: string | null }>();
    const partial = (await partialDays(env, day, day)).length > 0;
    return json({ ok: true, latest, synced_at: synced?.s ?? null, posted_at: await postedAt(env, day), partial, ...buildDaily(day, rows) });
  });
}

// Grain defaults and caps (2026-11-30). `days` still wins when present so the
// 2026-11-03 callers and links keep working; with any other grain it is read
// as a bucket count. Day grain is capped at 180 days, not 90: a quarter of
// daily points is still readable at the new chart width.
const TREND_DEFAULT: Record<Grain, number> = { day: 30, week: 12, month: 13 };
const TREND_MIN: Record<Grain, number> = { day: 7, week: 4, month: 3 };
const TREND_MAX: Record<Grain, number> = { day: 180, week: 52, month: 24 };

export async function handleReportsTrend(env: Env, user: SdrUser, url: URL): Promise<Response> {
  return guard(user, "trend", async () => {
    const g = url.searchParams.get("grain");
    const grain: Grain = (GRAINS as readonly string[]).includes(g ?? "") ? (g as Grain) : "day";
    const want = Number(url.searchParams.get("n") ?? url.searchParams.get("days")) || TREND_DEFAULT[grain];
    const n = Math.min(TREND_MAX[grain], Math.max(TREND_MIN[grain], Math.trunc(want)));
    const q = url.searchParams.get("to");
    const to = validDay(q) ? q : (await latestDay(env)) ?? new Date().toISOString().slice(0, 10);
    const w = trendWindow(to, n, grain);
    const rows = await readRows(env, w.from, w.to);
    const partial = await partialDays(env, w.from, to);
    // `partial_days` keeps the 2026-11-03 shape for callers that read it.
    return json({ ok: true, ...buildGrainTrend(to, n, rows.filter((r) => !r.is_sub), grain, partial), partial_days: partial });
  });
}

const BK_COLS = "kind, event_uri, invitee_uri, old_invitee_uri, rescheduled, route_key, start_time, end_time, ae_email, host_email, host_name, received_at, status, deal_id";

export async function handleReportsBookings(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guard(user, "bookings", async () => {
    const q = url.searchParams.get("day");
    const day = validDay(q) ? q : addDays(ptDate(now), -1);
    const from = new Date(ptInstant(day, 0)).toISOString();
    const to = new Date(ptInstant(addDays(day, 1), 0)).toISOString();
    const { results } = await env.DB.prepare(
      `SELECT ${BK_COLS} FROM sdr_booking_events WHERE (received_at >= ?1 AND received_at < ?2)
         OR (kind = 'created' AND event_uri IN (SELECT event_uri FROM sdr_booking_events
             WHERE kind = 'canceled' AND received_at >= ?1 AND received_at < ?2)) ORDER BY id`,
    ).bind(from, to).all<LedgerRow>();
    const ph = await loadColdCallSet(env);
    const callDeals = await loadColdCallBookings(env, from, to);
    const dl = await loadDials(env, [day]).catch(() => ({ rows: [], updated_at: null }));
    const dials = dl.rows.length
      ? { available: true, dialed: dl.rows.reduce((n, r) => n + r.dialed, 0), connected: dl.rows.reduce((n, r) => n + r.connected, 0), updated_at: dl.updated_at }
      : { available: false, dialed: null, connected: null, updated_at: dl.updated_at };
    return json({ ok: true, ...buildBookings(day, results ?? [], ph, callDeals), dials });
  });
}

async function dayText(env: Env, q: string | null, vq: string | null = null): Promise<{ day: string; variant: string; text: string } | null> {
  const variant = isSlackVariant(vq) ? vq : "current";
  const day = validDay(q) ? q : await latestDay(env);
  if (!day) return null;
  if ((await partialDays(env, day, day)).length) return null;   // never post (or claim) a partial day
  const rows = (await readRows(env, day, day)).filter((r) => !r.is_sub);
  return rows.length ? { day, variant, text: slackText(day, rows, variant) } : null;
}

/** GET text. The caller has authenticated it (admin session or bearer). */
export async function handleLeadContactedText(env: Env, url: URL): Promise<Response> {
  try {
    const t = await dayText(env, url.searchParams.get("day"), url.searchParams.get("variant"));
    if (!t) return json({ ok: false, error: "no_data" }, 404);
    if (url.searchParams.get("format") === "slack") {
      return new Response(t.text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return json({ ok: true, ...t, posted_at: await postedAt(env, t.day) });
  } catch (err) {
    console.warn(`${LOG} text_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
}

/** POST claims the day's post (once ever) and returns the text; DELETE
 *  releases a claim when the Slack post itself failed. Bearer only. */
export async function handleLeadContactedClaim(request: Request, env: Env, url: URL, now = new Date()): Promise<Response> {
  if (!bearerOk(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const day = url.searchParams.get("day");
  if (!validDay(day)) return json({ ok: false, error: "invalid_day" }, 400);
  try {
    if (request.method === "DELETE") {
      const r = await env.DB.prepare("DELETE FROM sdr_report_posts WHERE report = ? AND day = ?").bind(REPORT_KEY, day).run();
      console.warn(`${LOG} claim_released`, day);
      return json({ ok: true, released: (r.meta?.changes ?? 0) === 1 });
    }
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    const t = await dayText(env, day, url.searchParams.get("variant"));
    if (!t) return json({ ok: false, error: "no_data" }, 404);
    const by = (request.headers.get("X-Poster") ?? "bearer").slice(0, 40);
    const r = await env.DB.prepare("INSERT OR IGNORE INTO sdr_report_posts (report, day, claimed_at, claimed_by) VALUES (?, ?, ?, ?)")
      .bind(REPORT_KEY, day, now.toISOString(), by).run();
    if ((r.meta?.changes ?? 0) !== 1) {
      return json({ ok: false, error: "already_posted", day, claimed_at: await postedAt(env, day) }, 409);
    }
    return json({ ok: true, claimed: true, day, text: t.text });
  } catch (err) {
    console.warn(`${LOG} claim_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
}
