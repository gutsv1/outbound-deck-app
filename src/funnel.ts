// Full Funnel Performance (Pedro 2026-11-03): Rue's weekly per-brand view,
// replicated so no Google Sheet is needed. PURE: no D1, no fetch.
//
// Invariants:
// - Only three brands are reported: PelicanIQ, Westpeak/CloudPeak (one row
//   set; CloudPeak pipelines and the "NEW · CloudPeak" campaigns fold in) and
//   Inlume. Every other company (SC, Bryt, Wayback, BigShelf) maps to null
//   and never reaches a table.
// - A cell's value is the admin override when one exists, else the computed
//   value. Clearing the override falls back. Rates are never overridable;
//   they are recomputed from the (possibly overridden) counts.
// - Demos Booked (Pedro 2026-11-25) is three rows: Cold Emailing and Cold
//   Calling (counts, overridable) and the total = the sum of those two cell
//   VALUES (derived like a rate, never overridable, never stored). The old
//   single "booked" override key is retired: such rows are ignored.
// - A rate with a zero denominator is null ("—"), never 0% or Infinity.

export type BrandKey = "plq" | "westpeak" | "inlume";
/** The six funnel stages ("booked" = all demos booked). Cold Emailing
 *  Campaigns (coldcampaigns.ts) reports these. */
export type CoreMetric = "contacted" | "replies" | "positive" | "booked" | "held" | "won";
/** Full Funnel rows: the core metrics plus the two booked-by-source rows. */
export type Metric = CoreMetric | "booked_email" | "booked_call" | "dialed" | "connected";
/** Page sections (Pedro 2026-11-26: one daily place for email + calling). */
export type Section = "email" | "call" | "combined";
/** Rows that are the sum of other rows' values (not overridable). */
export const DERIVED: Readonly<Partial<Record<Metric, readonly Metric[]>>> = { booked: ["booked_email", "booked_call"] };

export interface Brand {
  key: BrandKey; label: string;
  /** sdr_booking_events.route_key values. */
  routes: readonly string[];
  /** Pipedrive pipelines whose won deals / held demos count. */
  pipelines: readonly number[];
  /** The SDR manager's saved Pipedrive filter defining Demos Booked (stage +
   *  Deal Source; its dates are ignored). src/funnelbooked.ts. */
  bookedFilter: number;
}

export const FUNNEL_BRANDS: readonly Brand[] = [
  { key: "westpeak", label: "Westpeak/CloudPeak", routes: ["outbound"], pipelines: [12, 78, 79], bookedFilter: 305451 },
  { key: "plq", label: "PelicanIQ", routes: ["plq"], pipelines: [59], bookedFilter: 305492 },
  { key: "inlume", label: "Inlume", routes: ["inlume"], pipelines: [37, 75], bookedFilter: 305491 }, // 75 = "Cold Calling Inlume" (Pedro 2026-11-03)
];

export const METRICS: readonly Metric[] = ["contacted", "replies", "positive", "booked_email", "dialed", "connected", "booked_call", "booked", "held", "won"];
export const METRIC_SECTION: Record<Metric, Section> = {
  contacted: "email", replies: "email", positive: "email", booked_email: "email",
  dialed: "call", connected: "call", booked_call: "call",
  booked: "combined", held: "combined", won: "combined",
};
export const METRIC_LABEL: Record<Metric, string> = {
  contacted: "Leads Contacted", replies: "Reply Received", positive: "Positive",
  booked_email: "Demos Booked \u2014 Cold Emailing", booked_call: "Demos Booked \u2014 Cold Calling",
  booked: "Demos Booked (total)", held: "Demos Held", won: "Won Deals",
  dialed: "Calls Dialed", connected: "Calls Connected",
};

export const RATES = [
  { key: "reply", label: "Reply Rate", num: "replies", den: "contacted" },
  { key: "positive", label: "Positive Rate", num: "positive", den: "contacted" },
  { key: "book", label: "Book Rate", num: "booked", den: "positive" },
  { key: "held", label: "Held Rate", num: "held", den: "booked" },
  { key: "won", label: "Won Rate", num: "won", den: "held" },
] as const satisfies readonly { key: string; label: string; num: CoreMetric; den: CoreMetric }[];

export type RateKey = (typeof RATES)[number]["key"];

/** Full Funnel rates per channel (Pedro 2026-11-26). The old single Book Rate
 *  divided ALL bookings (incl. cold calls) by email positives; it is split:
 *  email book rate = email bookings / positives, call book rate = call
 *  bookings / connects. "ratio" rates are plain numbers (dials per booking). */
export const FUNNEL_RATES = [
  { key: "reply", label: "Reply Rate", num: "replies", den: "contacted", section: "email", fmt: "pct" },
  { key: "positive", label: "Positive Rate", num: "positive", den: "contacted", section: "email", fmt: "pct" },
  { key: "book_email", label: "Book Rate \u2014 Cold Emailing", num: "booked_email", den: "positive", section: "email", fmt: "pct" },
  { key: "connect", label: "Connect Rate", num: "connected", den: "dialed", section: "call", fmt: "pct" },
  { key: "book_call", label: "Book Rate \u2014 Cold Calling (per connect)", num: "booked_call", den: "connected", section: "call", fmt: "pct" },
  { key: "dials_per_book", label: "Dials per Booking", num: "dialed", den: "booked_call", section: "call", fmt: "ratio" },
  { key: "held", label: "Held Rate", num: "held", den: "booked", section: "combined", fmt: "pct" },
  { key: "won", label: "Won Rate", num: "won", den: "held", section: "combined", fmt: "pct" },
] as const satisfies readonly { key: string; label: string; num: Metric; den: Metric; section: Section; fmt: "pct" | "ratio" }[];
export type FunnelRateKey = (typeof FUNNEL_RATES)[number]["key"];
/** Email book rate keeps the 30% target (it was set for positives -> booked). */
export const FUNNEL_TARGETS: Readonly<Partial<Record<FunnelRateKey, number>>> = { positive: 0.8, book_email: 30, held: 55, won: 18 };

/** Dialer company code (sdr_call_stats.co) -> brand; OTHER is not reported. */
export const DIAL_CO_BRAND: Readonly<Record<string, BrandKey>> = { WP: "westpeak", PLQ: "plq", INV: "inlume" };

export function ratio(num: number, den: number): number | null {
  return den > 0 ? Math.round((num / den) * 10) / 10 : null;
}

/** Conversion-rate targets in percent (Slack C0EXAMPL018, 2026-11-05), same
 *  for every brand: 0.8% positive reply rate, 30% positive -> booked, 55%
 *  booked -> held, 18% held -> closed won. Reply Rate has no target. */
export const RATE_TARGETS: Readonly<Partial<Record<RateKey, number>>> = { positive: 0.8, book: 30, held: 55, won: 18 };

/** true/false vs the target; null when there is no target or no rate yet. */
export function metTarget(pct: number | null, target: number | null): boolean | null {
  return pct === null || target === null ? null : pct >= target;
}

export const OVERRIDE_MAX = 1e9;

export function isBrand(v: unknown): v is BrandKey {
  return v === "plq" || v === "westpeak" || v === "inlume";
}
export function isMetric(v: unknown): v is Metric {
  return typeof v === "string" && (METRICS as readonly string[]).includes(v);
}
/** A count cell an admin may override (every metric but the derived total). */
export function isOverridable(v: unknown): v is Metric {
  return isMetric(v) && DERIVED[v] === undefined;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

/** sdr_daily_report.company -> brand. "NEW · CloudPeak" (a sub-row label)
 *  maps like its bucket; callers still skip sub-rows when summing, because
 *  the parent row already counts them. */
export function brandForCompany(company: string): BrandKey | null {
  const c = norm(company.replace(/^NEW\s*·\s*/i, ""));
  if (c === "plq" || c === "pelicaniq") return "plq";
  if (c === "westpeak" || c === "cloudpeak" || c === "cyperpond" || c === "westpeakcloudpeak") return "westpeak";
  if (c === "inlume") return "inlume";
  return null;
}

export function brandForRoute(route: string | null): BrandKey | null {
  return FUNNEL_BRANDS.find((b) => route !== null && b.routes.includes(route))?.key ?? null;
}

export function brandForPipeline(id: number | null): BrandKey | null {
  return FUNNEL_BRANDS.find((b) => id !== null && b.pipelines.includes(id))?.key ?? null;
}

export function rate(num: number, den: number): number | null {
  return den > 0 ? Math.round((num / den) * 1000) / 10 : null;
}

const DAY_MS = 86_400_000;
export const addDay = (day: string, n: number): string =>
  new Date(Date.parse(day + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);

/** The Monday on or before `day` (UTC calendar arithmetic on a date string). */
export function mondayOf(day: string): string {
  const dow = new Date(day + "T00:00:00Z").getUTCDay(); // 0 = Sun
  return addDay(day, -((dow + 6) % 7));
}

/** The Sunday on or before `day`: report weeks run Sunday..Saturday (Pedro 2026-11-04). */
export function sundayOf(day: string): string {
  return addDay(day, -new Date(day + "T00:00:00Z").getUTCDay());
}

/** The 7 days of the week starting `start` (a Sunday for the funnel; Sunday sending since 2026-11-03). */
export function weekDays(monday: string): string[] {
  return [0, 1, 2, 3, 4, 5, 6].map((i) => addDay(monday, i));
}

/** Weekly targets (Pedro 2026-11-18, new-leads-per-week plan; was 100k/72k/80k from 2026-11-03): leads contacted per Sun..Sat week, and
 *  the Store Leads share of leads (60% for every brand). */
export const WEEKLY_TARGETS: Readonly<Record<BrandKey, number>> = { westpeak: 131_901, inlume: 42_980, plq: 308_315 };
export const STORELEADS_TARGET_SHARE = 0.6;

/** brand -> metric -> day -> n. */
export type Counts = Partial<Record<BrandKey, Partial<Record<Metric, Record<string, number>>>>>;
export interface Override { brand: BrandKey; day: string; metric: Metric; value: number; updated_by: string | null; updated_at: string }

export function addCount(c: Counts, brand: BrandKey | null, metric: Metric, day: string, n: number): void {
  if (!brand || !n) return;
  const m = ((c[brand] ??= {})[metric] ??= {});
  m[day] = (m[day] ?? 0) + n;
}

export interface Cell { value: number; auto: number; override: { value: number; by: string | null; at: string } | null }
export interface RateCell { pct: number | null; num: number; den: number }
export interface BrandTable {
  key: BrandKey; label: string;
  rows: { metric: Metric; label: string; section: Section; overridable: boolean; cells: Cell[]; total: number }[];
  rates: { key: FunnelRateKey; label: string; section: Section; fmt: "pct" | "ratio"; cells: RateCell[]; total: RateCell; target: number | null; met: boolean | null }[];
}

/** The three tables for one week. Columns are `days` (Sun..Sat); Total sums
 *  the cell VALUES, so an override flows into the total and every rate. */
export function buildFunnel(days: readonly string[], counts: Counts, overrides: readonly Override[]): BrandTable[] {
  const ov = new Map(overrides.map((o) => [`${o.brand}|${o.metric}|${o.day}`, o]));
  return FUNNEL_BRANDS.map((b) => {
    const rows: BrandTable["rows"] = [];
    const by = new Map<Metric, BrandTable["rows"][number]>();
    // Parts before the derived rows that sum them (METRICS order guarantees it).
    for (const metric of METRICS) {
      const parts = DERIVED[metric];
      const cells = days.map((day, i): Cell => {
        if (parts) {
          const v = parts.reduce((s, p) => s + (by.get(p)?.cells[i].value ?? 0), 0);
          const auto = parts.reduce((s, p) => s + (by.get(p)?.cells[i].auto ?? 0), 0);
          return { value: v, auto, override: null };
        }
        const auto = counts[b.key]?.[metric]?.[day] ?? 0;
        const o = ov.get(`${b.key}|${metric}|${day}`);
        return { value: o ? o.value : auto, auto, override: o ? { value: o.value, by: o.updated_by, at: o.updated_at } : null };
      });
      const row = { metric, label: METRIC_LABEL[metric], section: METRIC_SECTION[metric], overridable: !parts, cells, total: cells.reduce((s, c) => s + c.value, 0) };
      rows.push(row); by.set(metric, row);
    }
    const rates = FUNNEL_RATES.map((r) => {
      const f = r.fmt === "ratio" ? ratio : rate;
      const rc = (num: number, den: number): RateCell => ({ pct: f(num, den), num, den });
      const n = by.get(r.num)!, d = by.get(r.den)!;
      const total = rc(n.total, d.total), target = FUNNEL_TARGETS[r.key] ?? null;
      return { key: r.key, label: r.label, section: r.section, fmt: r.fmt, cells: days.map((_, i) => rc(n.cells[i].value, d.cells[i].value)), total, target, met: metTarget(total.pct, target) };
    });
    return { key: b.key, label: b.label, rows, rates };
  });
}

/** Rollup (Toby 2026-11-27): every row is the sum of the three brand
 *  tables' cell VALUES (overrides included), read-only; rates recomputed from
 *  the summed counts with the same targets. Pure. */
export interface RollupTable extends Omit<BrandTable, "key"> { key: "all" }
/** The rate rows for a table whose count rows are `rows` (cells aligned). */
export function ratesFor(rows: BrandTable["rows"], n: number): BrandTable["rates"] {
  const by = new Map(rows.map((r) => [r.metric, r]));
  return FUNNEL_RATES.map((r) => {
    const f = r.fmt === "ratio" ? ratio : rate;
    const rc = (num: number, den: number): RateCell => ({ pct: f(num, den), num, den });
    const a = by.get(r.num)!, d = by.get(r.den)!;
    const total = rc(a.total, d.total), target = FUNNEL_TARGETS[r.key] ?? null;
    return { key: r.key, label: r.label, section: r.section, fmt: r.fmt, cells: Array.from({ length: n }, (_, i) => rc(a.cells[i].value, d.cells[i].value)), total, target, met: metTarget(total.pct, target) };
  });
}

/** Month / custom ranges (2026-11-27): a daily table regrouped into column
 *  buckets (Sun..Sat weeks clipped to the range). Cells are sums, read-only;
 *  rates recomputed. Pure. */
export function bucketWeeks(days: readonly string[]): { start: string; end: string; days: string[] }[] {
  const out: { start: string; end: string; days: string[] }[] = [];
  for (const d of days) {
    const last = out[out.length - 1];
    if (last && sundayOf(d) === sundayOf(last.start)) { last.days.push(d); last.end = d; } else out.push({ start: d, end: d, days: [d] });
  }
  return out;
}
export function aggregateTable<T extends { rows: BrandTable["rows"]; rates: BrandTable["rates"] }>(t: T, days: readonly string[], buckets: readonly { days: string[] }[]): T {
  const idx = new Map(days.map((d, i) => [d, i]));
  const rows = t.rows.map((r) => {
    const cells = buckets.map((b): Cell => {
      const v = b.days.reduce((n, d) => n + (r.cells[idx.get(d)!]?.value ?? 0), 0);
      const a = b.days.reduce((n, d) => n + (r.cells[idx.get(d)!]?.auto ?? 0), 0);
      return { value: v, auto: a, override: null };
    });
    return { ...r, overridable: false, cells, total: r.total };
  });
  return { ...t, rows, rates: ratesFor(rows, buckets.length) };
}

export function buildRollup(days: readonly string[], tables: readonly BrandTable[]): RollupTable {
  const first = tables[0];
  const rows = (first?.rows ?? []).map((r) => {
    const cells = days.map((_, i): Cell => {
      const v = tables.reduce((n, t) => n + (t.rows.find((x) => x.metric === r.metric)?.cells[i].value ?? 0), 0);
      return { value: v, auto: v, override: null };
    });
    return { metric: r.metric, label: r.label, section: r.section, overridable: false, cells, total: cells.reduce((n, c) => n + c.value, 0) };
  });
  const rates = ratesFor(rows, days.length);
  return { key: "all", label: "All brands (rollup)", rows, rates };
}

/** Parse an override value from the API: null / "" clears; else a whole
 *  number 0..OVERRIDE_MAX. Returns undefined when invalid. */
export function parseOverrideValue(v: unknown): number | null | undefined {
  if (v === null || v === "") return null;
  const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n < OVERRIDE_MAX ? n : undefined;
}

export interface SourceCount { added: number; contacted: number }
export interface BrandTarget {
  key: BrandKey; label: string;
  target: number; contacted: number; pct: number | null;
  /** Days of the week already started (1..7; 7 for a past week, 0 for a future one). */
  days_elapsed: number; expected_to_date: number; on_pace: boolean;
  /** Per day still needed over the days left (0 when met or the week is over). */
  per_day_needed: number;
  sources: Record<"storeleads" | "builtwith" | "other", SourceCount>;
  storeleads_share_added: number | null; storeleads_share_contacted: number | null; storeleads_target: number;
}

/** Weekly target progress + Store Leads share per brand. `contacted` comes
 *  from the funnel table's Leads Contacted total (overrides included);
 *  `sourceRows` from sdr_lead_sources; `today` is the PT day. */
export function buildTargets(days: readonly string[], tables: readonly BrandTable[],
  sourceRows: readonly { day: string; brand: string; source: string; added: number; contacted: number }[], today: string): BrandTarget[] {
  const elapsed = days.filter((d) => d <= today).length;
  return tables.map((t) => {
    const target = Math.round((WEEKLY_TARGETS[t.key] * days.length) / 7); // a week = the weekly target; a month = pro rata
    const contacted = t.rows.find((r) => r.metric === "contacted")?.total ?? 0;
    const sources = { storeleads: { added: 0, contacted: 0 }, builtwith: { added: 0, contacted: 0 }, other: { added: 0, contacted: 0 } };
    for (const r of sourceRows) {
      if (r.brand !== t.key || !days.includes(r.day)) continue;
      const k = r.source === "storeleads" || r.source === "builtwith" ? r.source : "other";
      sources[k].added += r.added; sources[k].contacted += r.contacted;
    }
    const share = (m: keyof SourceCount) => {
      const all = sources.storeleads[m] + sources.builtwith[m] + sources.other[m];
      return all > 0 ? Math.round((sources.storeleads[m] / all) * 1000) / 10 : null;
    };
    const expected = Math.round((target * elapsed) / days.length);
    const left = days.length - elapsed + (elapsed > 0 && days.includes(today) ? 1 : 0);
    return {
      key: t.key, label: t.label, target, contacted, pct: rate(contacted, target),
      days_elapsed: elapsed, expected_to_date: expected, on_pace: contacted >= expected,
      per_day_needed: contacted >= target || left <= 0 ? 0 : Math.ceil((target - contacted) / left),
      sources, storeleads_share_added: share("added"), storeleads_share_contacted: share("contacted"),
      storeleads_target: STORELEADS_TARGET_SHARE * 100,
    };
  });
}
