// Full Funnel Demos Booked from Pipedrive. Pipedrive is the source of truth
// (Pedro 2026-11-25); since 2026-11-26 the numbers are the SDR manager's saved
// filters' LITERAL answers ("use the filters"). Runs inside runFunnelSync
// (hourly gate, red-budget skip, 21-day window). Never throws.
//
// Per brand, per run:
// 1. GET the saved filter (FUNNEL_BRANDS[].bookedFilter) and take its
//    NON-date conditions (stage + Deal Source). Unexpected shape -> logged,
//    that brand keeps its previous rows.
// 2. For each day to count (today + yesterday in the filter timezone, Sao
//    Pedro = the API user's, plus BOOKED_ROTATE_DAYS older window days in
//    rotation): PUT those conditions with the date = that one day on
//    Outbound Deck's OWN shadow filter, GET its deals, count by Deal Source.
//    Exactly what opening the filter for that day shows; no re-dating, no
//    dedupe (a deal in two brands' filters counts in both, as in Pipedrive).
// 3. Replace that brand's rows for the counted days only.
//
// The ONLY Pipedrive writes are to Outbound Deck's own shadow filters.

import { addDays } from "./aecore";
import {
  DEAL_SOURCE_KEY, extractSourceConditions, shadowConditions, sourceOf, type CountedDeal, type StageChange,
} from "./bookedcore";
import { FUNNEL_BRANDS, type Brand, type BrandKey } from "./funnel";
import { createDealFilter, getFilterConditions, getMyTimezone, listFilterDeals, updateFilterConditions } from "./pipedrive";
import type { Env } from "./types";

const LOG = "sdr_funnel_booked";
export const BOOKED_FLOW_CAP = 150; // like FUNNEL_LOOKUP_CAP: the */10 slot carries other work
export const SHADOW_KEY_PREFIX = "funnel_booked.shadow.";
export const shadowName = (b: Brand) => `Outbound Deck sync — Demo Booked ${b.label} (do not edit)`;

export interface BookedBrandStatus {
  status: string; filter?: number; shadow?: number; stage?: number;
  deals?: number; counted?: number; outside?: number; other_source?: number; pending?: number; rebooked?: number;
}
export interface BookedSyncResult {
  stmts: D1PreparedStatement[];
  brands: Partial<Record<BrandKey, BookedBrandStatus>>;
  complete: boolean; flows: number;
  /** Filter-tz days re-counted this run, and that timezone. */
  days?: string[];
  tz?: string;
}

interface CachedFlow { add_time: string | null; changes: StageChange[]; through: string | null }

async function getSetting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}
const setSetting = (env: Env, key: string, value: string, at: string) => env.DB.prepare(
  "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) " +
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, value, at).run();

/** PUT the shadow filter's conditions; create it when there is none or it was
 *  deleted. Returns the shadow id, or an error detail. */
async function ensureShadow(env: Env, b: Brand, conditions: unknown, at: string): Promise<{ ok: true; id: number } | { ok: false; detail: string }> {
  const key = SHADOW_KEY_PREFIX + b.key;
  const stored = Number(await getSetting(env, key));
  if (Number.isInteger(stored) && stored > 0) {
    const put = await updateFilterConditions(env, stored, conditions);
    if (put.ok) return { ok: true, id: stored };
    if (!put.missing) return { ok: false, detail: `shadow_put: ${put.detail}` };
    console.warn(`${LOG} shadow_missing ${JSON.stringify({ brand: b.key, shadow: stored })}`);
  }
  const made = await createDealFilter(env, shadowName(b), conditions);
  if (!made.ok) return { ok: false, detail: `shadow_create: ${made.detail}` };
  await setSetting(env, key, String(made.data), at);
  console.log(`${LOG} shadow_created ${JSON.stringify({ brand: b.key, shadow: made.data })}`);
  return { ok: true, id: made.data };
}

export function cacheUsable(c: CachedFlow | undefined, stageChangeIso: string | null): boolean {
  if (!c) return false;
  if (stageChangeIso === null) return true;
  return c.through !== null && stageChangeIso <= c.through;
}

/** Ready-to-batch statements replacing each successfully synced brand's rows
 *  in [from, to] (PT days). Never throws; a failed brand adds no statement. */
export async function runBookedSync(env: Env, now: Date, from: string, to: string): Promise<BookedSyncResult> {
  const out: BookedSyncResult = { stmts: [], brands: {}, complete: true, flows: 0 };
  const at = now.toISOString();
  try {
    const me = await getMyTimezone(env);
    const tz = me.ok && validTz(me.data) ? me.data : FILTER_TZ;
    out.tz = tz;
    const today = filterDay(now, tz);
    const window: string[] = [];
    for (let d = from; d <= today; d = addDays(d, 1)) window.push(d);
    const cursor = Number(await getSetting(env, ROTATE_KEY)) || 0;
    const { days, next } = daysToCount(window, today, cursor);
    out.days = days;
    for (const b of FUNNEL_BRANDS) {
      try {
        const r = await syncBrand(env, b, days, at, out);
        out.brands[b.key] = r;
        if (r.status !== "ok") out.complete = false;
      } catch (err) {
        out.brands[b.key] = { status: `error: ${String(err).slice(0, 100)}` };
        out.complete = false;
      }
    }
    if (out.complete) await setSetting(env, ROTATE_KEY, String(next), at);
  } catch (err) {
    console.warn(`${LOG} failed`, String(err).slice(0, 200));
    out.complete = false;
  }
  return out;
}

/** Pipedrive evaluates filter dates in the API user's timezone, read from
 *  /users/me every run (Adam Stone; Pedro 2026-11-26 wants Vancouver). This
 *  is only the fallback when that read fails or the name is not a valid zone. */
export const FILTER_TZ = "America/Sao_Paulo";
export function validTz(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return true; } catch { return false; }
}
export const filterDay = (d: Date, tz: string = FILTER_TZ) => d.toLocaleDateString("en-CA", { timeZone: validTz(tz) ? tz : FILTER_TZ });
/** Older window days refreshed per run, in rotation (subrequest budget). */
export const BOOKED_ROTATE_DAYS = 2;
const ROTATE_KEY = "funnel_booked.rotate";

/** Days to re-count this run: today + yesterday (filter tz) always, plus the
 *  next BOOKED_ROTATE_DAYS older window days after `cursor`. Pure. */
export function daysToCount(window: readonly string[], today: string, cursor: number): { days: string[]; next: number } {
  const recent = [today, addDays(today, -1)];
  const older = window.filter((d) => !recent.includes(d) && d < addDays(today, -1));
  const pick: string[] = [];
  let i = older.length ? cursor % older.length : 0;
  for (let k = 0; k < Math.min(BOOKED_ROTATE_DAYS, older.length); k++) { pick.push(older[i]); i = (i + 1) % older.length; }
  return { days: [...recent, ...pick], next: i };
}

/** LITERAL filter counts (Pedro 2026-11-26: "use the filters"): for each day,
 *  the SDR manager's saved filter conditions (stage + Deal Source) with the
 *  date set to that one day, run on Outbound Deck's own shadow filter; the count
 *  is exactly what Pipedrive returns, split by Deal Source. No re-dating, no
 *  dedupe: the same numbers as opening the filter for that day. */
async function syncBrand(env: Env, b: Brand, days: readonly string[], at: string, out: BookedSyncResult): Promise<BookedBrandStatus> {
  const src = await getFilterConditions(env, b.bookedFilter);
  if (!src.ok) return { status: `filter: ${src.detail}`.slice(0, 120), filter: b.bookedFilter };
  const ex = extractSourceConditions(src.data);
  if (!ex.ok) {
    console.warn(`${LOG} unexpected_filter ${JSON.stringify({ brand: b.key, filter: b.bookedFilter, reason: ex.reason, conditions: src.data }).slice(0, 1500)}`);
    return { status: `unexpected_filter: ${ex.reason}`, filter: b.bookedFilter };
  }
  const spec = ex.spec;
  let shadowId = 0, total = 0, other = 0;
  const counted: CountedDeal[] = [];
  for (const day of days) {
    const shadow = await ensureShadow(env, b, shadowConditions(spec, day, day), at);
    if (!shadow.ok) return { status: shadow.detail.slice(0, 120), filter: b.bookedFilter };
    shadowId = shadow.id;
    const list = await listFilterDeals(env, shadow.id);
    if (!list.ok) return { status: `deals: ${list.detail}`.slice(0, 120), filter: b.bookedFilter, shadow: shadow.id };
    if (!list.data.complete) return { status: "deals: page_cap", filter: b.bookedFilter, shadow: shadow.id };
    for (const d of list.data.deals) {
      const source = sourceOf(d.fields[DEAL_SOURCE_KEY]);
      if (source === "other") other++;
      counted.push({ deal_id: d.id, day, source, entered_at: day });
      total++;
    }
  }
  pushReplaceDays(env, out.stmts, b.key, days, counted, at);
  return { status: "ok", filter: b.bookedFilter, shadow: shadowId, stage: spec.stageId, deals: total, counted: total - other, other_source: other };
}

function pushReplaceDays(env: Env, stmts: D1PreparedStatement[], brand: BrandKey, days: readonly string[], counted: CountedDeal[], at: string): void {
  const dj = JSON.stringify(days);
  stmts.push(env.DB.prepare("DELETE FROM sdr_funnel_booked WHERE brand = ? AND day IN (SELECT value FROM json_each(?))").bind(brand, dj));
  stmts.push(env.DB.prepare("DELETE FROM sdr_funnel_booked_deals WHERE brand = ? AND day IN (SELECT value FROM json_each(?))").bind(brand, dj));
  if (!counted.length) return;
  stmts.push(env.DB.prepare(
    `INSERT OR REPLACE INTO sdr_funnel_booked_deals (brand, deal_id, day, source, entered_at, synced_at)
     SELECT ?, json_extract(value, '$.deal_id'), json_extract(value, '$.day'), json_extract(value, '$.source'),
       json_extract(value, '$.entered_at'), ? FROM json_each(?)`,
  ).bind(brand, at, JSON.stringify(counted)));
  stmts.push(env.DB.prepare(
    `INSERT INTO sdr_funnel_booked (day, brand, metric, n, synced_at)
     SELECT json_extract(value, '$.day'), ?, 'booked_' || json_extract(value, '$.source'), COUNT(*), ?
       FROM json_each(?) WHERE json_extract(value, '$.source') IN ('email', 'call')
       GROUP BY json_extract(value, '$.day'), json_extract(value, '$.source')`,
  ).bind(brand, at, JSON.stringify(counted)));
}
