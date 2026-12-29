// Reports center (2026-11-03): pure builders behind GET /api/reports/daily and
// /api/reports/trend. The SPA only draws what these return.
// - Delta = this day minus the previous UTC day (null when that day has no data).
// - 7-day average = mean over the stored days among the 7 days BEFORE `day`
//   (days with no data are skipped, not counted as zero).

import { NO_NEWPOS, REPORTED, REPORT_LABEL, addDaysUtc, totals, type ReportRow } from "./dailyreport";

export const METRICS = ["contacted", "replies", "old_pos", "new_pos"] as const;
type Metric = (typeof METRICS)[number];
type Vals = Record<Metric, number | null>;

const pick = (r: ReportRow | Totals | undefined): Vals | null => r ? {
  contacted: r.contacted, replies: r.replies, old_pos: r.old_pos,
  new_pos: "company" in r && r.company === NO_NEWPOS ? null : (r.new_pos ?? 0),
} : null;
type Totals = ReturnType<typeof totals>;

function compare(cur: Vals | null, prev: Vals | null, hist: (Vals | null)[]) {
  const delta = {} as Vals; const avg7 = {} as Vals;
  const have = hist.filter((h): h is Vals => !!h);
  for (const m of METRICS) {
    const c = cur?.[m] ?? null; const p = prev?.[m] ?? null;
    delta[m] = c === null || p === null ? null : c - p;
    const xs = have.map((h) => h[m]).filter((v): v is number => v !== null);
    avg7[m] = xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null;
  }
  return { delta, avg7 };
}

export function buildDaily(day: string, rows: readonly ReportRow[]) {
  const byDay = new Map<string, ReportRow[]>();
  for (const r of rows) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  const prevDay = addDaysUtc(day, -1);
  const hist = Array.from({ length: 7 }, (_, i) => addDaysUtc(day, -1 - i));
  const get = (d: string, co: string) => byDay.get(d)?.find((r) => r.company === co);
  const line = (co: string) => {
    const cur = get(day, co);
    return { company: co, label: REPORT_LABEL[co] ?? co, values: pick(cur), sent: cur?.sent ?? null, bounced: cur?.bounced ?? null,
      ...compare(pick(cur), byDay.has(prevDay) ? pick(get(prevDay, co)) ?? zero(co) : null,
        hist.map((d) => (byDay.has(d) ? pick(get(d, co)) ?? zero(co) : null))) };
  };
  const tot = (d: string) => (byDay.has(d) ? pick(totals(byDay.get(d)!)) : null);
  const subs = (byDay.get(day) ?? []).filter((r) => r.is_sub && (REPORTED as readonly string[]).includes(r.parent ?? "")).sort((a, b) => a.company.localeCompare(b.company));
  return {
    day, prev_day: prevDay, has_data: byDay.has(day),
    companies: REPORTED.map(line),
    totals: { values: tot(day), ...compare(tot(day), tot(prevDay), hist.map(tot)) },
    subs: subs.map((s) => ({ ...line(s.company), parent: s.parent })),
  };
}

const zero = (co: string): Vals => ({ contacted: 0, replies: 0, old_pos: 0, new_pos: co === NO_NEWPOS ? null : 0 });

// ---------------------------------------------------------------------------
// Trend by grain (2026-11-30, Pedro: "graphs are too small... weekly, monthly
// etc"). Day grain keeps the 2026-11-03 shape; week/month sum the stored days
// inside each bucket. A bucket with no stored day is null, never zero — the
// chart leaves a gap, as it does for a missing day.
// - Weeks start Sunday, the same rule as the Full Funnel and Demos over time.
// - Months are calendar months; the last bucket is the one holding `to`.
// - Buckets never start before 2025-01-01 (the first day any report exists).

export type Grain = "day" | "week" | "month";
export const GRAINS: readonly Grain[] = ["day", "week", "month"];
export const TREND_START = "2025-01-01";

export function bucketStart(day: string, grain: Grain): string {
  if (grain === "week") return addDaysUtc(day, -new Date(day + "T00:00:00Z").getUTCDay());
  if (grain === "month") return day.slice(0, 8) + "01";
  return day;
}

export function bucketEnd(start: string, grain: Grain): string {
  if (grain === "week") return addDaysUtc(start, 6);
  if (grain === "month") {
    const [y, m] = start.split("-").map(Number);
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    return addDaysUtc(next, -1);
  }
  return start;
}

export function prevBucketStart(start: string, grain: Grain): string {
  if (grain === "week") return addDaysUtc(start, -7);
  if (grain === "month") return addDaysUtc(start, -1).slice(0, 8) + "01";
  return addDaysUtc(start, -1);
}

/** The UTC days a read must cover for the last `n` buckets ending at `to`. */
export function trendWindow(to: string, n: number, grain: Grain): { from: string; to: string } {
  let start = bucketStart(to, grain);
  for (let i = 1; i < n; i++) start = prevBucketStart(start, grain);
  return { from: start < TREND_START ? TREND_START : start, to: bucketEnd(bucketStart(to, grain), grain) };
}

/** Sum of the stored days in one bucket. `null` when the bucket holds none. */
function sumVals(days: (Vals | null)[]): Vals | null {
  const live = days.filter((v): v is Vals => !!v);
  if (!live.length) return null;
  const out = {} as Vals;
  for (const m of METRICS) {
    const xs = live.map((v) => v[m]).filter((v): v is number => v !== null);
    out[m] = xs.length ? xs.reduce((a, b) => a + b, 0) : null;
  }
  return out;
}

export interface TrendBucket { start: string; end: string; label: string; name: string; partial: boolean; days: number; values: Vals | null }

/** "11-24" for a week/day legible in a tight axis; "2025-01" for a month. */
function bucketLabel(start: string, grain: Grain): string {
  if (grain === "month") return start.slice(0, 7);
  return start.slice(5);
}

function bucketName(start: string, end: string, grain: Grain): string {
  if (grain === "month") return start.slice(0, 7);
  if (grain === "week") return `${start} → ${end}`;
  return start;
}

/**
 * Last `n` buckets ending at the bucket that holds `to`, per company and total.
 * Bucket values are SUMS of the stored days inside the bucket (per day for
 * grain=day, per week/month otherwise); `days` counts stored days in the bucket.
 */
export function buildGrainTrend(to: string, n: number, rows: readonly ReportRow[], grain: Grain = "day", partialDays: readonly string[] = []) {
  const last = bucketStart(to, grain);
  const starts: string[] = [last];
  for (let i = 1; i < n; i++) starts.push(prevBucketStart(starts[i - 1], grain));
  starts.reverse();
  const partial = new Set(partialDays);
  const byDay = new Map<string, ReportRow[]>();
  for (const r of rows) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  const daysIn = (s: string) => {
    const out: string[] = []; const e = bucketEnd(s, grain);
    for (let d = s; d <= e; d = addDaysUtc(d, 1)) if (byDay.has(d)) out.push(d);
    return out;
  };
  // Leading buckets with no stored day are dropped, so a monthly view does not
  // open with a year of empty space before the report's first day. Gaps in the
  // middle stay gaps.
  const windowed = starts.filter((s) => bucketEnd(s, grain) >= TREND_START);
  const firstData = windowed.findIndex((s) => daysIn(s).length > 0);
  const kept = firstData > 0 ? windowed.slice(firstData) : windowed;
  const dayVals = (d: string, co: string | null): Vals | null => {
    const rs = byDay.get(d)!;
    if (co === null) return pick(totals(rs));
    const r = rs.find((x) => x.company === co);
    return r ? pick(r) : zero(co);
  };
  const series = (co: string | null) => kept.map((s) => sumVals(daysIn(s).map((d) => dayVals(d, co))));
  const buckets: TrendBucket[] = kept.map((s) => {
    const end = bucketEnd(s, grain);
    const days = daysIn(s);
    return {
      start: s, end, label: bucketLabel(s, grain), name: bucketName(s, end, grain),
      // The bucket that holds `to` is still filling, and any day the leadgen
      // host flagged partial makes its bucket partial too.
      partial: end > to || days.some((d) => partial.has(d)),
      days: days.length,
      values: sumVals(days.map((d) => dayVals(d, null))),
    };
  });
  return {
    grain, n: kept.length, from: kept[0] ?? null, to,
    buckets, labels: buckets.map((b) => b.label),
    days: kept,                                    // 2026-11-03 field names, kept for the day grain
    total: series(null),
    companies: REPORTED.map((co) => ({ company: co, label: REPORT_LABEL[co], points: series(co) })),
  };
}
