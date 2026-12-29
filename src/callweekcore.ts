// Cold Calling weekly grid, pure part (2026-11-13). On 2026-11-09 Pipedrive
// pipelines 72/75 were consolidated into 12 (Westpeak), 59 (PelicanIQ) and
// 37 (Inlume); a Cold Calling deal is now one whose "Deal Source" custom field
// is 834 (Cold Calling Campaign). Rules (validated by hand against Rue's sheet):
// - Booked = the America/Los_Angeles day the deal first entered a Demo Booked
//   stage WITHIN the selected week; Held likewise for Demo Held. One per deal
//   per kind per week (a deal re-booked this week after an earlier week counts
//   again; two entries in the same week count once, on the first day).
// - The brand is the stage's pipeline (legacy 72 -> WP, 75 -> INV kept for history).
// - Stage changes by user 1000107 (Adam Stone API) on 2026-11-09 (UTC) are the
//   consolidation migration, not bookings, and are ignored.
// - Columns are Mon-Fri of the selected week; Total is their sum.
import { addDays, ptDate, weekday } from "./aecore";

export const DEAL_SOURCE_KEY = "0616e11dc049b092423791b9925ed2f05d3ae80d";
export const DEAL_SOURCE_COLD_CALLING = 834;
export const CALLW_PIPELINES = [12, 59, 37] as const;
export const MIGRATION_USER_ID = 1000107;
export const MIGRATION_DAY_UTC = "2026-11-09";

export type Brand = "wp" | "plq" | "inv";
export type Kind = "booked" | "held";
export const BOOKED_STAGES: Record<number, Brand> = { 54: "wp", 372: "plq", 184: "inv", 500: "wp", 526: "inv" };
export const HELD_STAGES: Record<number, Brand> = { 79: "wp", 373: "plq", 185: "inv", 501: "wp", 527: "inv" };

export interface StageChange { stage_id: number; log_time: string; user_id: number | null }
export interface CallEvent { deal_id: number; kind: Kind; brand: Brand; day: string }

export function isColdCalling(customFields: Record<string, unknown> | null | undefined): boolean {
  const v = customFields?.[DEAL_SOURCE_KEY];
  const hit = (x: unknown) => x === DEAL_SOURCE_COLD_CALLING || x === String(DEAL_SOURCE_COLD_CALLING)
    || (!!x && typeof x === "object" && "id" in x && Number((x as { id: unknown }).id) === DEAL_SOURCE_COLD_CALLING);
  return Array.isArray(v) ? v.some(hit) : hit(v);
}

/** Flow log_time is UTC "YYYY-MM-DD HH:MM:SS". */
export const flowMs = (t: string) => Date.parse(t.includes("T") ? (t.endsWith("Z") ? t : t + "Z") : t.replace(" ", "T") + "Z");

export function isMigrationChange(c: StageChange): boolean {
  return c.user_id === MIGRATION_USER_ID && c.log_time.startsWith(MIGRATION_DAY_UTC);
}

/** Every entry of one deal into a Booked/Held stage, migration moves
 *  dropped, earliest first, at most one per kind per Pacific day. */
export function dealEvents(dealId: number, changes: StageChange[]): CallEvent[] {
  const sorted = changes.filter((c) => !isMigrationChange(c) && Number.isFinite(flowMs(c.log_time)))
    .sort((a, b) => flowMs(a.log_time) - flowMs(b.log_time));
  const out: CallEvent[] = [];
  const seen = new Set<string>();
  for (const c of sorted) {
    for (const [kind, map] of [["booked", BOOKED_STAGES], ["held", HELD_STAGES]] as const) {
      const brand = map[c.stage_id];
      if (!brand) continue;
      const day = ptDate(flowMs(c.log_time));
      if (seen.has(kind + day)) continue;
      seen.add(kind + day);
      out.push({ deal_id: dealId, kind, brand, day });
    }
  }
  return out;
}

/** The first event per deal per kind inside `days` (sorted by day). */
export function firstInWeek(days: string[], events: CallEvent[]): CallEvent[] {
  const keep = new Map<string, CallEvent>();
  for (const e of [...events].filter((x) => days.includes(x.day)).sort((a, b) => a.day.localeCompare(b.day))) {
    const k = e.deal_id + ":" + e.kind;
    if (!keep.has(k)) keep.set(k, e);
  }
  return [...keep.values()];
}

export const mondayOf = (ymd: string) => addDays(ymd, -((weekday(ymd) + 6) % 7));
export const weekDaysMonFri = (monday: string) => [0, 1, 2, 3, 4].map((i) => addDays(monday, i));

export const CALLW_ROWS: [string, Brand | "total", Kind][] = [
  ["WP Booked", "wp", "booked"], ["WP Held", "wp", "held"],
  ["PLQ Booked", "plq", "booked"], ["PLQ Held", "plq", "held"],
  ["INV Booked", "inv", "booked"], ["INV Held", "inv", "held"],
  ["Total Booked", "total", "booked"], ["Total Held", "total", "held"],
];

export interface CallWeekRow { label: string; brand: Brand | "total"; kind: Kind; days: number[]; total: number }

export function buildWeekGrid(monday: string, events: CallEvent[]): { days: string[]; rows: CallWeekRow[] } {
  const days = weekDaysMonFri(monday);
  events = firstInWeek(days, events);
  const rows = CALLW_ROWS.map(([label, brand, kind]) => {
    const counts = days.map((d) => events.filter((e) => e.kind === kind && e.day === d && (brand === "total" || e.brand === brand)).length);
    return { label, brand, kind, days: counts, total: counts.reduce((a, b) => a + b, 0) };
  });
  return { days, rows };
}
