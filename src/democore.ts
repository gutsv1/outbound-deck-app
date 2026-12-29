// Demos over time (2026-11-10): the pure rules. No D1, no fetch.
// Source of truth for demo volume = Pipedrive. A demo = a VIP DEMO activity
// (type vip_demo) on a deal. "Booked" counts it on its add_time (PT day);
// "Held" counts it on its due day (PT) once done. Cancelled Calendly bookings
// (sdr_booking_events kind=canceled .activity_id) are excluded on read, the
// same rule as the Full Funnel's Demos Held (src/funnelsync.ts).
// The split is by the deal's pipeline: Cold Calling (72/75, src/callcore.ts) wins
// over everything; Cold Emailing = the Full Funnel brand pipelines minus the
// Cold Calling ones; anything else is "other" (counted in Total only).
// Weeks start on Sunday, like the Full Funnel (funnel.ts sundayOf).

import { addDays, ptDate } from "./aecore";
import { CALL_PIPELINES } from "./callcore";

export const DEMO_ACTIVITY_TYPE = "vip_demo";
/** First day the report serves; the backfill starts a month earlier. */
export const DEMO_FROM = "2025-01-01";
export const DEMO_BACKFILL_FIRST_MONTH = "2024-12";
/** Westpeak/CloudPeak 12, 78, 79; PelicanIQ 59; Inlume 37 (75 is Cold Calling). */
export const CE_PIPELINES = [12, 78, 79, 59, 37] as const;

export type DemoSource = "cold_call" | "cold_email" | "other";
export type Grain = "day" | "week" | "month";
export type DemoMetric = "booked" | "held";
export const GRAINS: readonly Grain[] = ["day", "week", "month"];
export const METRICS: readonly DemoMetric[] = ["booked", "held"];

/** DEMO-U-002 the classifier. `inCallSet` = the deal is in sdr_cold_call_deals. */
export function demoSource(pipelineId: number | null, inCallSet = false): DemoSource {
  if (inCallSet || (pipelineId !== null && (CALL_PIPELINES as readonly number[]).includes(pipelineId))) return "cold_call";
  if (pipelineId !== null && (CE_PIPELINES as readonly number[]).includes(pipelineId)) return "cold_email";
  return "other";
}

/** "YYYY-MM-DD HH:MM:SS" (Pipedrive, UTC) -> PT day; null when unparseable. */
export function pdTimeToPtDay(s: unknown): string | null {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) return null;
  const ms = Date.parse(s.slice(0, 19).replace(" ", "T") + "Z");
  return Number.isFinite(ms) ? ptDate(ms) : null;
}

/** Due day in PT: due_date + due_time are UTC in Pipedrive; no time = the date. */
export function duePtDay(due_date: string, due_time: string | null): string {
  if (!due_time || !/^\d\d:\d\d/.test(due_time)) return due_date;
  const ms = Date.parse(`${due_date}T${due_time.slice(0, 5)}:00Z`);
  return Number.isFinite(ms) ? ptDate(ms) : due_date;
}

export interface DemoActivity {
  activity_id: number; deal_id: number | null; booked_day: string; due_day: string; done: 0 | 1; update_time: string | null;
}

/** DEMO-U-001 one raw Pipedrive v1 activity -> a row, or null (wrong type, no dates). */
export function parseDemoActivity(a: Record<string, unknown>): DemoActivity | null {
  if (typeof a.id !== "number" || a.type !== DEMO_ACTIVITY_TYPE || typeof a.due_date !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.due_date)) return null;
  const booked = pdTimeToPtDay(a.add_time);
  if (!booked) return null;
  return {
    activity_id: a.id,
    deal_id: typeof a.deal_id === "number" ? a.deal_id : null,
    booked_day: booked,
    due_day: duePtDay(a.due_date, typeof a.due_time === "string" && a.due_time ? a.due_time : null),
    done: a.done === true ? 1 : 0,
    update_time: typeof a.update_time === "string" ? a.update_time : null,
  };
}

/** The first day of the bucket holding `day`. */
export function bucketStart(day: string, grain: Grain): string {
  if (grain === "day") return day;
  if (grain === "month") return day.slice(0, 7) + "-01";
  return addDays(day, -new Date(day + "T00:00:00Z").getUTCDay());
}

/** The first day of the NEXT bucket. */
export function nextBucket(start: string, grain: Grain): string {
  if (grain === "day") return addDays(start, 1);
  if (grain === "week") return addDays(start, 7);
  const [y, m] = start.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

export interface DemoBucket {
  start: string; end: string; cold_email: number; cold_call: number; other: number; total: number;
  /** Won deals (Pipedrive won_time, PT day), same split. */
  won_cold_email: number; won_cold_call: number; won_other: number; won_total: number;
  /** The bucket is cut by the range (from/to) or not over yet. */
  partial: boolean;
}

/** DEMO-U-003 counts per (day, source) -> one bucket per grain step, zero-filled. */
export function buildDemoSeries(
  rows: { day: string; source: DemoSource; n: number }[], grain: Grain, from: string, to: string, today: string,
  won: { day: string; source: DemoSource; n: number }[] = [],
): DemoBucket[] {
  const out: DemoBucket[] = [];
  const idx = new Map<string, DemoBucket>();
  for (let s = bucketStart(from, grain); s <= to; s = nextBucket(s, grain)) {
    const end = addDays(nextBucket(s, grain), -1);
    const b: DemoBucket = { start: s, end, cold_email: 0, cold_call: 0, other: 0, total: 0,
      won_cold_email: 0, won_cold_call: 0, won_other: 0, won_total: 0, partial: s < from || end > to || end >= today };
    out.push(b);
    idx.set(s, b);
  }
  for (const r of rows) {
    if (r.day < from || r.day > to) continue;
    const b = idx.get(bucketStart(r.day, grain));
    if (!b) continue;
    b[r.source] += r.n;
    b.total += r.n;
  }
  for (const r of won) {
    if (r.day < from || r.day > to) continue;
    const b = idx.get(bucketStart(r.day, grain));
    if (!b) continue;
    b[`won_${r.source}`] += r.n;
    b.won_total += r.n;
  }
  return out;
}

/** Backfill windows: due-date months from DEMO_BACKFILL_FIRST_MONTH through
 *  the current month, then "rest" (everything due later). */
export function nextBackfillMonth(month: string, todayMonth: string): string | null {
  if (month === "rest") return null;
  if (month >= todayMonth) return "rest";
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

/** [start_date, end_date] for v1 /activities (due-date filter). */
export function backfillWindow(month: string, todayMonth: string): [string, string] {
  if (month === "rest") return [nextBucket(todayMonth + "-01", "month"), "2099-12-31"];
  return [month + "-01", addDays(nextBucket(month + "-01", "month"), -1)];
}

// ── Won deals (2026-11-10) ───────────────────────────────────────────────

/** The won-deal backfill starts here (update_time), like the demo backfill. */
export const WON_FROM_UPDATED = "2024-12-01T00:00:00Z";

export interface WonDeal {
  deal_id: number; pipeline_id: number | null; source: DemoSource; won_day: string; won_time: string;
  value: number | null; currency: string | null; update_time: string | null;
}

/** DEMO-U-005 one raw v2 deal -> a won row, or null (not won / no won_time). */
export function parseWonDeal(d: Record<string, unknown>): WonDeal | null {
  if (typeof d.id !== "number" || d.status !== "won" || typeof d.won_time !== "string") return null;
  const ms = Date.parse(d.won_time.includes("T") ? d.won_time : d.won_time.replace(" ", "T") + "Z");
  if (!Number.isFinite(ms)) return null;
  const pipeline = typeof d.pipeline_id === "number" ? d.pipeline_id : null;
  return {
    deal_id: d.id, pipeline_id: pipeline, source: demoSource(pipeline), won_day: ptDate(ms), won_time: new Date(ms).toISOString(),
    value: typeof d.value === "number" ? d.value : null, currency: typeof d.currency === "string" ? d.currency : null,
    update_time: typeof d.update_time === "string" ? d.update_time : null,
  };
}
