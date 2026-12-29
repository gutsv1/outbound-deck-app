// Demos over time (2026-11-10): Pipedrive VIP DEMO activities mirrored into
// sdr_demo_activities, served per day / week / month and split Cold Calling vs
// Cold Emailing (rules in src/democore.ts).
//
// Sync (runDemoSync, COLD_CRON slot, own waitUntil; never throws, GET only):
// - Skipped on a red cached Pipedrive quota (no probe), gated to every
//   DEMO_SYNC_EVERY_MIN unless forced from the admin route.
// - Backfill: GET /v1/activities?type=vip_demo by due-date month from
//   2024-12 to now, then "everything due later"; at most
//   DEMO_BACKFILL_PAGES pages of 500 per run, position kept in sdr_demo_sync.
// - Incremental: GET /v1/activities/collection?type=vip_demo&since=<watermark>
//   (update_time, all users), cursor paged, <= DEMO_INC_PAGES per run. The
//   watermark is set when the backfill starts, so nothing changed during the
//   backfill is missed. It only advances when a pass reaches the end.
// - Deal -> pipeline: sdr_cold_call_deals, then sdr_deal_pipeline_cache, then
//   GET /v2/deals?ids= (100 per call, <= DEMO_RESOLVE_CALLS per run). A deal
//   Pipedrive no longer returns is resolved with pipeline NULL ("other").
// Read path (GET /api/reports/demos-trend): D1 only, admin only, soft-fails
// to an empty series with sync.available=false before migration 0046.

import { addDays, ptDate } from "./aecore";
import {
  backfillWindow, buildDemoSeries, DEMO_ACTIVITY_TYPE, DEMO_BACKFILL_FIRST_MONTH, DEMO_FROM, demoSource, GRAINS, METRICS,
  nextBackfillMonth, parseDemoActivity, parseWonDeal, WON_FROM_UPDATED, type DemoActivity, type WonDeal, type DemoMetric, type DemoSource, type Grain,
} from "./democore";
import { CE_PIPELINES } from "./democore";
import { CALL_PIPELINES } from "./callcore";
import { getDealPipelines, listActivitiesByDue, listActivitiesSince, listWonDealsSince } from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";
import { json } from "./obshared";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_demo_trend";
export const DEMO_SYNC_EVERY_MIN = 25;
export const DEMO_BACKFILL_PAGES = 10;
export const DEMO_INC_PAGES = 4;
export const DEMO_RESOLVE_CALLS = 30;
/** Won deals: pages of 500 per run. The whole 2024-12+ backfill was 10 pages
 *  (184 tokens) on 2026-11-10; steady state is 1 call per run. */
export const WON_PAGES = 5;

interface SyncRow {
  backfill_month: string | null; backfill_start: number; backfill_done: number; watermark: string | null;
  inc_cursor: string | null; last_run_at: string | null; last_status: string | null;
}

export interface DemoSyncResult {
  ran: boolean; skipped?: string; backfill?: string; backfill_pages?: number; incremental?: string; inc_pages?: number;
  upserted?: number; resolved?: number; resolve_calls?: number; calls?: number;
  won?: string; won_pages?: number; won_upserted?: number;
}

/** Pipedrive's "YYYY-MM-DD HH:MM:SS" (UTC). */
const pdTime = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

async function upsert(env: Env, rows: DemoActivity[], at: string): Promise<number> {
  if (!rows.length) return 0;
  const stmts = rows.map((r) => env.DB.prepare(
    `INSERT INTO sdr_demo_activities (activity_id, deal_id, pipeline_id, resolved, source, booked_day, due_day, done, update_time, synced_at)
     VALUES (?1, ?2, NULL, ?3, 'other', ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(activity_id) DO UPDATE SET booked_day = excluded.booked_day, due_day = excluded.due_day, done = excluded.done,
       update_time = excluded.update_time, synced_at = excluded.synced_at,
       deal_id = excluded.deal_id,
       resolved = CASE WHEN sdr_demo_activities.deal_id IS excluded.deal_id THEN sdr_demo_activities.resolved ELSE excluded.resolved END,
       pipeline_id = CASE WHEN sdr_demo_activities.deal_id IS excluded.deal_id THEN sdr_demo_activities.pipeline_id ELSE NULL END,
       source = CASE WHEN sdr_demo_activities.deal_id IS excluded.deal_id THEN sdr_demo_activities.source ELSE 'other' END`,
  ).bind(r.activity_id, r.deal_id, r.deal_id === null ? 1 : 0, r.booked_day, r.due_day, r.done, r.update_time, at));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return rows.length;
}

const parseAll = (items: Record<string, unknown>[]) =>
  items.map(parseDemoActivity).filter((r): r is DemoActivity => r !== null);

async function setPipelines(env: Env, m: Map<number, { pipeline: number | null; ph: boolean }>, at: string): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  for (const [deal, v] of m) {
    stmts.push(env.DB.prepare(
      "UPDATE sdr_demo_activities SET pipeline_id = ?, source = ?, resolved = 1, synced_at = ? WHERE deal_id = ? AND resolved = 0",
    ).bind(v.pipeline, demoSource(v.pipeline, v.ph), at, deal));
    if (v.pipeline !== null && !v.ph) stmts.push(env.DB.prepare(
      "INSERT INTO sdr_deal_pipeline_cache (deal_id, pipeline_id, seen_at) VALUES (?, ?, ?) ON CONFLICT(deal_id) DO NOTHING",
    ).bind(deal, v.pipeline, at));
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

async function lookupLocal(env: Env, table: string, ids: number[]): Promise<Map<number, number>> {
  const m = new Map<number, number>();
  try {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const { results } = await env.DB.prepare(
        `SELECT deal_id, pipeline_id FROM ${table} WHERE deal_id IN (${chunk.map(() => "?").join(",")})`,
      ).bind(...chunk).all<{ deal_id: number; pipeline_id: number }>();
      for (const r of results ?? []) m.set(r.deal_id, r.pipeline_id);
    }
  } catch (err) {
    console.warn(LOG, `${table}_unavailable`, String(err).slice(0, 120));
  }
  return m;
}

/** Resolve unresolved deals: local tables first, then /v2/deals?ids=. */
async function resolve(env: Env, at: string, out: DemoSyncResult): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT deal_id FROM sdr_demo_activities WHERE resolved = 0 AND deal_id IS NOT NULL ORDER BY deal_id DESC LIMIT ?",
  ).bind(DEMO_RESOLVE_CALLS * 100 + 1000).all<{ deal_id: number }>();
  const ids = (results ?? []).map((r) => r.deal_id);
  if (!ids.length) return;
  const ph = await lookupLocal(env, "sdr_cold_call_deals", ids);
  const cache = await lookupLocal(env, "sdr_deal_pipeline_cache", ids);
  const done = new Map<number, { pipeline: number | null; ph: boolean }>();
  const remote: number[] = [];
  for (const id of ids) {
    if (ph.has(id)) done.set(id, { pipeline: ph.get(id) as number, ph: true });
    else if (cache.has(id)) done.set(id, { pipeline: cache.get(id) as number, ph: false });
    else remote.push(id);
  }
  let calls = 0;
  for (let i = 0; i < remote.length && calls < DEMO_RESOLVE_CALLS; i += 100) {
    const chunk = remote.slice(i, i + 100);
    calls++;
    const r = await getDealPipelines(env, chunk);
    if (!r.ok) { console.warn(LOG, "resolve", r.detail.slice(0, 120)); break; }
    for (const id of chunk) done.set(id, { pipeline: r.data.get(id) ?? null, ph: false });
  }
  await setPipelines(env, done, at);
  out.resolved = done.size;
  out.resolve_calls = calls;
}

async function upsertWon(env: Env, rows: WonDeal[], at: string): Promise<void> {
  const stmts = rows.map((r) => env.DB.prepare(
    `INSERT INTO sdr_won_deals (deal_id, pipeline_id, source, won_day, won_time, value, currency, update_time, synced_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(deal_id) DO UPDATE SET pipeline_id = excluded.pipeline_id, source = excluded.source, won_day = excluded.won_day,
       won_time = excluded.won_time, value = excluded.value, currency = excluded.currency, update_time = excluded.update_time,
       synced_at = excluded.synced_at`,
  ).bind(r.deal_id, r.pipeline_id, r.source, r.won_day, r.won_time, r.value, r.currency, r.update_time, at));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

/** Won deals pass: updated_since = watermark, cursor paged, <= WON_PAGES.
 *  The watermark advances only when a pass reaches the end. Returns calls. */
async function syncWon(env: Env, at: string, out: DemoSyncResult): Promise<number> {
  const st = await env.DB.prepare("SELECT watermark, cursor, backfill_done FROM sdr_won_sync WHERE id = 1")
    .first<{ watermark: string | null; cursor: string | null; backfill_done: number }>();
  const watermark = st?.watermark ?? WON_FROM_UPDATED;
  let cursor = st?.cursor ?? null;
  let newest = watermark, pages = 0, upserted = 0, complete = false;
  out.won = "ok";
  while (pages < WON_PAGES) {
    const r = await listWonDealsSince(env, watermark, cursor);
    pages++;
    if (!r.ok) { out.won = r.detail.slice(0, 120); break; }
    for (const d of r.data.items) if (typeof d.update_time === "string" && d.update_time > newest) newest = d.update_time;
    const rows = r.data.items.map(parseWonDeal).filter((x): x is WonDeal => x !== null);
    await upsertWon(env, rows, at);
    upserted += rows.length;
    cursor = r.data.next_cursor;
    if (!cursor) { complete = true; break; }
  }
  if (!complete && out.won === "ok") out.won = "page_cap";
  const done = complete || st?.backfill_done === 1 ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO sdr_won_sync (id, watermark, cursor, backfill_done, last_run_at, last_status) VALUES (1, ?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(id) DO UPDATE SET watermark = excluded.watermark, cursor = excluded.cursor, backfill_done = excluded.backfill_done,
       last_run_at = excluded.last_run_at, last_status = excluded.last_status`,
  ).bind(complete ? newest : watermark, complete ? null : cursor, done, at, out.won).run();
  out.won_pages = pages;
  out.won_upserted = upserted;
  return pages;
}

/** NEVER THROWS. `force` (admin route) bypasses only the time gate. */
export async function runDemoSync(env: Env, now = new Date(), force = false): Promise<DemoSyncResult> {
  const out: DemoSyncResult = { ran: false };
  try {
    if (!env.PIPEDRIVE_API_TOKEN) return { ran: false, skipped: "unconfigured" };
    const st = await env.DB.prepare("SELECT * FROM sdr_demo_sync WHERE id = 1").first<SyncRow>();
    if (!force && st?.last_run_at && now.getTime() - Date.parse(st.last_run_at) < DEMO_SYNC_EVERY_MIN * 60_000) {
      return { ran: false, skipped: "too_soon" };
    }
    const q = await readQuota(env);
    if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") return { ran: false, skipped: "quota_red" };
    const at = now.toISOString();
    out.ran = true;
    out.upserted = 0;
    let calls = 0;
    const todayMonth = ptDate(now).slice(0, 7);
    // The watermark is fixed when the backfill begins (5 min of overlap).
    let watermark = st?.watermark ?? pdTime(new Date(now.getTime() - 5 * 60_000));
    let month = st?.backfill_month ?? DEMO_BACKFILL_FIRST_MONTH;
    let start = st?.backfill_start ?? 0;
    let bfDone = st?.backfill_done ?? 0;
    await env.DB.prepare(
      `INSERT INTO sdr_demo_sync (id, backfill_month, backfill_start, backfill_done, watermark, last_run_at, last_status)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, 'running') ON CONFLICT(id) DO UPDATE SET last_run_at = excluded.last_run_at`,
    ).bind(month, start, bfDone, watermark, at).run();

    // 1. Backfill.
    out.backfill = bfDone ? "done" : "ok";
    out.backfill_pages = 0;
    while (!bfDone && out.backfill_pages < DEMO_BACKFILL_PAGES) {
      const [from, to] = backfillWindow(month, todayMonth);
      const r = await listActivitiesByDue(env, DEMO_ACTIVITY_TYPE, from, to, start);
      calls++; out.backfill_pages++;
      if (!r.ok) { out.backfill = r.detail.slice(0, 120); break; }
      out.upserted += await upsert(env, parseAll(r.data.items), at);
      if (r.data.next_start !== null) { start = r.data.next_start; continue; }
      const nxt = nextBackfillMonth(month, todayMonth);
      start = 0;
      if (nxt === null) { bfDone = 1; out.backfill = "done"; } else month = nxt;
    }
    await env.DB.prepare("UPDATE sdr_demo_sync SET backfill_month = ?, backfill_start = ?, backfill_done = ? WHERE id = 1")
      .bind(month, start, bfDone).run();

    // 2. Incremental (always; cheap: ~50 changes a day).
    let cursor = st?.inc_cursor ?? null;
    let newest = watermark;
    out.incremental = "ok";
    out.inc_pages = 0;
    let complete = false;
    while (out.inc_pages < DEMO_INC_PAGES) {
      const r = await listActivitiesSince(env, DEMO_ACTIVITY_TYPE, watermark, cursor);
      calls++; out.inc_pages++;
      if (!r.ok) { out.incremental = r.detail.slice(0, 120); break; }
      const rows = parseAll(r.data.items);
      for (const x of rows) if (x.update_time && x.update_time > newest) newest = x.update_time;
      out.upserted += await upsert(env, rows, at);
      cursor = r.data.next_cursor;
      if (!cursor) { complete = true; break; }
    }
    if (complete) { watermark = newest; cursor = null; } else if (out.incremental === "ok") out.incremental = "page_cap";
    await env.DB.prepare("UPDATE sdr_demo_sync SET watermark = ?, inc_cursor = ? WHERE id = 1").bind(watermark, cursor).run();

    // 3. Deal -> pipeline.
    await resolve(env, at, out);
    calls += out.resolve_calls ?? 0;

    // 4. Won deals (2026-11-10): v2 /deals?status=won, all pipelines.
    calls += await syncWon(env, at, out);
    out.calls = calls;
    await env.DB.prepare("UPDATE sdr_demo_sync SET last_status = ? WHERE id = 1").bind(JSON.stringify(out)).run();
    console.log(`${LOG} ${JSON.stringify(out)}`);
    return out;
  } catch (err) {
    console.warn(`${LOG} failed`, String(err).slice(0, 200));
    return { ...out, skipped: "error" };
  }
}

// ── Read path ────────────────────────────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (d: string | null): d is string => !!d && DAY_RE.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
/** Day grain is capped so one request never draws thousands of points. */
export const DEMO_MAX_DAYS = 800;

const CALL_LIST = (CALL_PIPELINES as readonly number[]).join(",");
const CE_LIST = (CE_PIPELINES as readonly number[]).join(",");

async function readCounts(env: Env, metric: DemoMetric, from: string, to: string) {
  const col = metric === "held" ? "due_day" : "booked_day";
  const done = metric === "held" ? "AND a.done = 1" : "";
  const cx = "AND a.activity_id NOT IN (SELECT activity_id FROM sdr_booking_events WHERE kind = 'canceled' AND activity_id IS NOT NULL)";
  const sql = (phSub: string) => `SELECT a.${col} AS day,
      CASE WHEN a.pipeline_id IN (${CALL_LIST})${phSub} THEN 'cold_call'
           WHEN a.resolved = 1 AND a.pipeline_id IN (${CE_LIST}) THEN 'cold_email'
           WHEN a.resolved = 1 THEN a.source ELSE 'other' END AS source,
      count(*) AS n, sum(CASE WHEN a.resolved = 0 THEN 1 ELSE 0 END) AS pending
    FROM sdr_demo_activities a WHERE a.${col} >= ? AND a.${col} <= ? ${done} ${cx} GROUP BY 1, 2`;
  type R = { day: string; source: DemoSource; n: number; pending: number };
  try {
    return (await env.DB.prepare(sql(" OR a.deal_id IN (SELECT deal_id FROM sdr_cold_call_deals)")).bind(from, to).all<R>()).results ?? [];
  } catch {
    // sdr_cold_call_deals missing (0045 not applied): pipelines alone.
    return (await env.DB.prepare(sql("")).bind(from, to).all<R>()).results ?? [];
  }
}

async function readWon(env: Env, from: string, to: string) {
  const sql = (phSub: string) => `SELECT w.won_day AS day,
      CASE WHEN w.pipeline_id IN (${CALL_LIST})${phSub} THEN 'cold_call'
           WHEN w.pipeline_id IN (${CE_LIST}) THEN 'cold_email' ELSE 'other' END AS source, count(*) AS n
    FROM sdr_won_deals w WHERE w.won_day >= ? AND w.won_day <= ? GROUP BY 1, 2`;
  type R = { day: string; source: DemoSource; n: number };
  try {
    return (await env.DB.prepare(sql(" OR w.deal_id IN (SELECT deal_id FROM sdr_cold_call_deals)")).bind(from, to).all<R>()).results ?? [];
  } catch {
    try {
      return (await env.DB.prepare(sql("")).bind(from, to).all<R>()).results ?? [];
    } catch (err) {
      console.warn(LOG, "won_unavailable", String(err).slice(0, 120));
      return [];
    }
  }
}

async function readWonSync(env: Env) {
  try {
    const st = await env.DB.prepare("SELECT backfill_done, last_run_at, last_status FROM sdr_won_sync WHERE id = 1")
      .first<{ backfill_done: number; last_run_at: string | null; last_status: string | null }>();
    const n = await env.DB.prepare("SELECT count(*) AS n FROM sdr_won_deals").first<{ n: number }>();
    return { won_available: true, won_backfill_done: (st?.backfill_done ?? 0) === 1, won_deals: n?.n ?? 0, won_last: st?.last_status ?? null };
  } catch {
    return { won_available: false, won_backfill_done: false, won_deals: 0, won_last: null };
  }
}

async function readSync(env: Env) {
  const st = await env.DB.prepare("SELECT * FROM sdr_demo_sync WHERE id = 1").first<SyncRow>();
  const un = await env.DB.prepare("SELECT count(*) AS n FROM sdr_demo_activities WHERE resolved = 0").first<{ n: number }>();
  const all = await env.DB.prepare("SELECT count(*) AS n FROM sdr_demo_activities").first<{ n: number }>();
  let last: unknown = null;
  try { last = st?.last_status ? JSON.parse(st.last_status) : null; } catch { last = st?.last_status ?? null; }
  const backfillDone = (st?.backfill_done ?? 0) === 1;
  const unresolved = un?.n ?? 0;
  return {
    available: true, backfill_done: backfillDone, backfill_month: st?.backfill_month ?? null, unresolved,
    activities: all?.n ?? 0, last_run_at: st?.last_run_at ?? null, watermark: st?.watermark ?? null, last,
    complete: backfillDone && unresolved === 0,
  };
}

async function readAllSync(env: Env) {
  const d = await readSync(env);
  const w = await readWonSync(env);
  return { ...d, ...w, demos_complete: d.complete, complete: d.complete && w.won_backfill_done };
}

/** GET /api/reports/demos-trend?grain=day|week|month&from=&to=&metric=booked|held */
export async function handleDemosTrend(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const g = url.searchParams.get("grain") ?? "week";
  const m = url.searchParams.get("metric") ?? "booked";
  if (!(GRAINS as readonly string[]).includes(g)) return json({ ok: false, error: "bad_grain" }, 400);
  if (!(METRICS as readonly string[]).includes(m)) return json({ ok: false, error: "bad_metric" }, 400);
  const grain = g as Grain, metric = m as DemoMetric;
  const today = ptDate(now);
  const toQ = url.searchParams.get("to"), fromQ = url.searchParams.get("from");
  if ((toQ && !validDay(toQ)) || (fromQ && !validDay(fromQ))) return json({ ok: false, error: "bad_day" }, 400);
  const to = toQ ?? today;
  const dflt = grain === "day" ? addDays(to, -29) : grain === "week" ? addDays(to, -7 * 12) : DEMO_FROM;
  let from = fromQ ?? dflt;
  if (from < DEMO_FROM) from = DEMO_FROM;
  if (from > to) return json({ ok: false, error: "bad_range" }, 400);
  if (grain === "day" && Date.parse(to) - Date.parse(from) > DEMO_MAX_DAYS * 86_400_000) return json({ ok: false, error: "range_too_long" }, 400);
  try {
    let rows: Awaited<ReturnType<typeof readCounts>> = [];
    let sync: Record<string, unknown>;
    try {
      rows = await readCounts(env, metric, from, to);
      sync = await readAllSync(env);
    } catch (err) {
      // Before migration 0046: an empty series, flagged unavailable.
      console.warn(LOG, "read_unavailable", String(err).slice(0, 160));
      sync = { available: false, complete: false, backfill_done: false, unresolved: 0, activities: 0 };
    }
    const won = await readWon(env, from, to);
    const buckets = buildDemoSeries(rows, grain, from, to, today, won);
    const keys = ["cold_email", "cold_call", "other", "total", "won_cold_email", "won_cold_call", "won_other", "won_total"] as const;
    const totals = Object.fromEntries(keys.map((k) => [k, buckets.reduce((n, b) => n + b[k], 0)]));
    return json({ ok: true, grain, metric, from, to, today, week_starts: "sunday", timezone: "America/Los_Angeles",
      source: "pipedrive", activity_type: DEMO_ACTIVITY_TYPE, buckets, totals, sync });
  } catch (err) {
    console.warn(`${LOG} read_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
}

/** POST /api/reports/demos-trend/sync: run the sync now (admin, budget-gated). */
export async function handleDemosTrendSync(env: Env, user: SdrUser): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const r = await runDemoSync(env, new Date(), true);
  return json({ ok: true, result: r });
}
