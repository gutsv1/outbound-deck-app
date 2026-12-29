// Reports center (2026-11-03): the pure rules of the daily "Lead Contacted"
// report. No D1, no fetch. slackText() reproduces /srv/sdr-ops/daily-report/
// fmt.py byte for byte (tested against its 2026-11-02 output).

export const COMPANIES = ["PLQ", "Westpeak", "Inlume", "SC", "Bryt", "Wayback", "BigShelf"] as const;
/** SC has no lead-level interest data: New Positives is "n/a", not in totals. */
export const NO_NEWPOS = "SC";
/** Pedro 2026-11-03: the ONLY companies reported (Reports page, Slack text,
 *  Full Funnel). The others are still accepted and stored by the ingest. */
export const REPORTED = ["PLQ", "Westpeak", "Inlume"] as const;
export const REPORT_LABEL: Record<string, string> = { PLQ: "PelicanIQ", Westpeak: "Westpeak/CloudPeak", Inlume: "Inlume" };
export const SUB_PREFIX = "NEW · ";
export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ReportRow {
  day: string; company: string; is_sub: number; parent: string | null;
  contacted: number; replies: number; old_pos: number; new_pos: number | null;
  sent: number | null; bounced: number | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const n0 = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** Python '{:,}'. */
export const commas = (n: number): string => Math.trunc(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export function validDay(d: unknown): d is string {
  return typeof d === "string" && DAY_RE.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
}

const isCount = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9;
const optCount = (v: unknown) => v === null || v === undefined || isCount(v);

/** One POSTed row -> a ReportRow, or an error code. */
export function parseIngestRow(x: unknown): ReportRow | string {
  if (!x || typeof x !== "object") return "invalid_row";
  const r = x as Record<string, unknown>;
  if (!validDay(r.day)) return "invalid_day";
  const company = typeof r.company === "string" ? r.company.trim() : "";
  const sub = company.startsWith(SUB_PREFIX) && company.length > SUB_PREFIX.length && company.length <= 60;
  if (!sub && !(COMPANIES as readonly string[]).includes(company)) return "invalid_company";
  const parent = sub && typeof r.parent === "string" && (COMPANIES as readonly string[]).includes(r.parent) ? r.parent : null;
  for (const k of ["contacted", "replies", "old_pos"]) if (!isCount(r[k])) return "invalid_" + k;
  for (const k of ["new_pos", "sent", "bounced"]) if (!optCount(r[k])) return "invalid_" + k;
  const opt = (v: unknown) => (isCount(v) ? (v as number) : null);
  return {
    day: r.day as string, company, is_sub: sub ? 1 : 0, parent,
    contacted: r.contacted as number, replies: r.replies as number, old_pos: r.old_pos as number,
    new_pos: company === NO_NEWPOS ? null : opt(r.new_pos), sent: opt(r.sent), bounced: opt(r.bounced),
  };
}

/** True when a day carries no activity at all in its main rows: the BQ sync
 *  has not landed yet. Such a day is refused, never stored. */
export function isZeroDay(rows: readonly ReportRow[]): boolean {
  return rows.filter((r) => !r.is_sub).every((r) =>
    r.contacted + r.replies + r.old_pos + n0(r.new_pos) + n0(r.sent) === 0);
}

export interface Totals { contacted: number; replies: number; old_pos: number; new_pos: number }

/** Totals over the REPORTED companies only (fmt.py as of 2026-11-03). */
export function totals(rows: readonly ReportRow[]): Totals {
  const t: Totals = { contacted: 0, replies: 0, old_pos: 0, new_pos: 0 };
  for (const r of rows) {
    if (r.is_sub || !(REPORTED as readonly string[]).includes(r.company)) continue;
    t.contacted += r.contacted; t.replies += r.replies; t.old_pos += r.old_pos;
    if (r.company !== NO_NEWPOS) t.new_pos += n0(r.new_pos);
  }
  return t;
}

/** "Nov 2" (strftime '%b %-d'). */
export function shortDay(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

/** The two Slack layouts fmt.py has had. `current` = fmt.py as of
 *  2026-11-03 12:16 UTC ("Pedro 2026-11-03: only PelicanIQ, Westpeak/CloudPeak
 *  (combined), Inlume"); `full` = the 7-company layout posted Oct 28 - Nov 2
 *  (fmt.py.bak-20261103). Totals cover only the listed companies. */
export const SLACK_VARIANTS = {
  current: { order: [...REPORTED], label: REPORT_LABEL, npSuffix: "" },
  full: { order: [...COMPANIES], label: {} as Record<string, string>, npSuffix: " (excl. SC)" },
} as const;
export type SlackVariant = keyof typeof SLACK_VARIANTS;
export const isSlackVariant = (v: unknown): v is SlackVariant => v === "current" || v === "full";

/** The Slack text, exactly as fmt.py prints it. Missing companies are 0. */
export function slackText(day: string, rows: readonly ReportRow[], variant: SlackVariant = "current"): string {
  const v = SLACK_VARIANTS[variant];
  const by = new Map(rows.filter((r) => r.day === day && !r.is_sub).map((r) => [r.company, r]));
  const lines = [`${shortDay(day)}: Lead Contacted`, ""];
  const t: Totals = { contacted: 0, replies: 0, old_pos: 0, new_pos: 0 };
  for (const co of v.order) {
    const x = by.get(co);
    const np = co === NO_NEWPOS ? "n/a" : commas(n0(x?.new_pos));
    lines.push(`_${v.label[co] ?? co}:_`, `Leads Contacted: ${commas(n0(x?.contacted))}`, `Replies: ${commas(n0(x?.replies))}`,
      `Old Positives: ${commas(n0(x?.old_pos))}`, `New Positives: ${np}`, "");
    t.contacted += n0(x?.contacted); t.replies += n0(x?.replies); t.old_pos += n0(x?.old_pos);
    if (co !== NO_NEWPOS) t.new_pos += n0(x?.new_pos);
  }
  lines.push(`Total Leads Contacted: ${commas(t.contacted)}`, `Total Replies: ${commas(t.replies)}`,
    `Total Old Positives: ${commas(t.old_pos)}`, `Total New Positives: ${commas(t.new_pos)}${v.npSuffix}`);
  return lines.join("\n");
}

export function addDaysUtc(day: string, n: number): string {
  const t = new Date(Date.parse(day + "T00:00:00Z") + n * 86_400_000);
  return t.toISOString().slice(0, 10);
}
