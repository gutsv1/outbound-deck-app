// Full Funnel Pipedrive sync (2026-11-03): Demos Held and Won Deals per brand
// per PT day into sdr_funnel_pd. Runs on the */10 audit cron, at most once
// per FUNNEL_SYNC_EVERY_MIN, skipped on a red Pipedrive budget. GET-only.
// Never throws. The Full Funnel page reads D1 only.
//
// - Won: GET /deals/timeline (field won_time) once per brand pipeline.
// - Held: VIP DEMO activities marked DONE, by due day. The booking drain also
//   marks a VIP DEMO done when the Calendly booking is CANCELLED: those ids
//   (sdr_booking_events kind=canceled .activity_id) are excluded.
//   Deal -> pipeline from sdr_deal_pipeline_cache, else GET /deals/{id}
//   (at most FUNNEL_LOOKUP_CAP per run, cached), so the first run may be
//   partial (`held_complete: false`) and later runs fill in.
// - A metric whose fetch failed keeps its previous rows (replace only on ok).
// - Demos Booked (2026-11-25): runBookedSync (src/funnelbooked.ts) rides the
//   same gate and window, per brand, into sdr_funnel_booked. It is the one
//   part of this sync that writes to Pipedrive: Outbound Deck's own shadow
//   filters, nothing else.

import type { Env } from "./types";
import { addDays, ptDate } from "./aecore";
import { brandForPipeline, FUNNEL_BRANDS, type BrandKey } from "./funnel";
import { getDealLite, listDoneActivities, listWonDeals, type DoneActivity } from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";
import { rememberPipeline } from "./dealcache";
import { runBookedSync, type BookedBrandStatus } from "./funnelbooked";

const LOG = "sdr_funnel_sync";
export const FUNNEL_SYNC_DAYS = 21;
export const FUNNEL_SYNC_EVERY_MIN = 55;
export const FUNNEL_LOOKUP_CAP = 40;
export const SYNC_AT_KEY = "funnel_sync.at";
export const SYNC_STATUS_KEY = "funnel_sync.status";

/** "YYYY-MM-DD HH:MM:SS" (UTC) -> PT day. */
export const pdUtcToPtDay = (s: string): string => ptDate(Date.parse(s.replace(" ", "T") + "Z"));

/** A done activity's PT day: due_date + due_time are UTC in Pipedrive. */
export function activityPtDay(a: Pick<DoneActivity, "due_date" | "due_time">): string {
  if (!a.due_time || !/^\d\d:\d\d/.test(a.due_time)) return a.due_date;
  return ptDate(Date.parse(`${a.due_date}T${a.due_time.slice(0, 5)}:00Z`));
}

type Key = string; // `${day}|${brand}`
export function bucket(rows: { day: string; brand: BrandKey | null }[], from: string, to: string): Map<Key, number> {
  const m = new Map<Key, number>();
  for (const r of rows) if (r.brand && r.day >= from && r.day <= to) m.set(`${r.day}|${r.brand}`, (m.get(`${r.day}|${r.brand}`) ?? 0) + 1);
  return m;
}

async function setting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}
const putSetting = (env: Env, key: string, value: string, at: string) => env.DB.prepare(
  "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) " +
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, value, at);

async function wonRows(env: Env, from: string, to: string) {
  const rows: { day: string; brand: BrandKey | null; deal_id: number }[] = [];
  for (const b of FUNNEL_BRANDS) for (const p of b.pipelines) {
    const r = await listWonDeals(env, p, addDays(from, -1), FUNNEL_SYNC_DAYS + 2);
    if (!r.ok) return { ok: false as const, detail: r.detail };
    for (const d of r.data) rows.push({ day: pdUtcToPtDay(d.won_time), brand: b.key, deal_id: d.id });
  }
  return { ok: true as const, rows };
}

async function heldRows(env: Env, from: string, to: string) {
  const acts = await listDoneActivities(env, "vip_demo", addDays(from, -1), addDays(to, 2));
  if (!acts.ok) return { ok: false as const, detail: acts.detail };
  const { results: cx } = await env.DB.prepare(
    "SELECT DISTINCT activity_id AS id FROM sdr_booking_events WHERE kind = 'canceled' AND activity_id IS NOT NULL",
  ).all<{ id: number }>();
  const cancelled = new Set((cx ?? []).map((r) => r.id));
  const live = acts.data.items.filter((a) => a.deal_id !== null && !cancelled.has(a.id));
  const ids = [...new Set(live.map((a) => a.deal_id as number))];
  const pipe = new Map<number, number>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT deal_id, pipeline_id FROM sdr_deal_pipeline_cache WHERE deal_id IN (${chunk.map(() => "?").join(",")})`,
    ).bind(...chunk).all<{ deal_id: number; pipeline_id: number }>();
    for (const r of results ?? []) pipe.set(r.deal_id, r.pipeline_id);
  }
  let lookups = 0, complete = acts.data.complete;
  for (const id of ids) {
    if (pipe.has(id)) continue;
    if (lookups >= FUNNEL_LOOKUP_CAP) { complete = false; break; }
    lookups++;
    const d = await getDealLite(env, id);
    if (d.ok && d.data.pipeline_id !== null) { pipe.set(id, d.data.pipeline_id); await rememberPipeline(env, id, d.data.pipeline_id); }
    else if (!d.ok && d.retryable) complete = false;
  }
  const rows = live.map((a) => ({ day: activityPtDay(a), brand: brandForPipeline(pipe.get(a.deal_id as number) ?? null), deal_id: a.deal_id as number }));
  return { ok: true as const, rows, complete, lookups };
}

export interface FunnelSyncResult {
  ran: boolean; skipped?: string; won?: string; held?: string; held_complete?: boolean; booked_tz?: string;
  booked?: Partial<Record<BrandKey, BookedBrandStatus>>; booked_complete?: boolean; booked_flows?: number;
}

/** NEVER THROWS. `force` (admin route) bypasses only the hourly gate. */
export async function runFunnelSync(env: Env, now = new Date(), force = false): Promise<FunnelSyncResult> {
  try {
    if (!env.PIPEDRIVE_API_TOKEN) return { ran: false, skipped: "unconfigured" };
    const last = await setting(env, SYNC_AT_KEY);
    if (!force && last && now.getTime() - Date.parse(last) < FUNNEL_SYNC_EVERY_MIN * 60_000) return { ran: false, skipped: "too_soon" };
    const q = await readQuota(env);
    if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") return { ran: false, skipped: "quota_red" };
    const at = now.toISOString();
    await putSetting(env, SYNC_AT_KEY, at, at).run();
    const to = ptDate(now), from = addDays(to, -(FUNNEL_SYNC_DAYS - 1));
    const stmts: D1PreparedStatement[] = [];
    const out: FunnelSyncResult = { ran: true };
    const apply = (metric: "held" | "won", m: Map<string, number>, rows: { day: string; brand: BrandKey | null; deal_id: number }[]) => {
      stmts.push(env.DB.prepare("DELETE FROM sdr_funnel_pd WHERE metric = ? AND day >= ? AND day <= ?").bind(metric, from, to));
      // Cold Emailing Campaigns (2026-11-06): the deal ids behind the counts.
      stmts.push(env.DB.prepare("DELETE FROM sdr_funnel_pd_deals WHERE metric = ? AND day >= ? AND day <= ?").bind(metric, from, to));
      for (const r of rows) {
        if (!r.brand || r.day < from || r.day > to) continue;
        stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sdr_funnel_pd_deals (metric, deal_id, day, synced_at) VALUES (?, ?, ?, ?)").bind(metric, r.deal_id, r.day, at));
      }
      for (const [k, n] of m) {
        const [day, brand] = k.split("|");
        stmts.push(env.DB.prepare("INSERT INTO sdr_funnel_pd (day, brand, metric, n, synced_at) VALUES (?, ?, ?, ?, ?)").bind(day, brand, metric, n, at));
      }
    };
    const won = await wonRows(env, from, to);
    if (won.ok) { apply("won", bucket(won.rows, from, to), won.rows); out.won = "ok"; } else out.won = won.detail.slice(0, 120);
    const held = await heldRows(env, from, to);
    if (held.ok) { apply("held", bucket(held.rows, from, to), held.rows); out.held = "ok"; out.held_complete = held.complete; }
    else out.held = held.detail.slice(0, 120);
    const booked = await runBookedSync(env, now, from, to);
    stmts.push(...booked.stmts);
    out.booked = booked.brands; out.booked_complete = booked.complete; out.booked_flows = booked.flows; out.booked_tz = booked.tz;
    stmts.push(putSetting(env, SYNC_STATUS_KEY, JSON.stringify({ at, from, to, ...out }), at));
    await env.DB.batch(stmts);
    console.log(`${LOG} ${JSON.stringify(out)}`);
    return out;
  } catch (err) {
    console.warn(`${LOG} failed`, String(err).slice(0, 200));
    return { ran: false, skipped: "error" };
  }
}
