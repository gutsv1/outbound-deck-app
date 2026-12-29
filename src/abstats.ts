// A/B Tests maths (sc-00001). Pure: imports nothing, no D1, no fetch.
//
// WHY: the winner badge is a claim Pedro acts on (scale an arm, drop a lead
// source), so it must come from a real test, not "the bigger number".
// Rules:
// - every rate is on CONTACTED (unique leads emailed), never on sent or leads;
//   positive-of-replies is positive / replies. A zero denominator = null.
// - significance = pooled two-proportion z-test, two-sided p.
// - "not enough data" (no p shown as a verdict) when either arm has fewer
//   than AB_MIN_CONTACTED contacted, or the expected events of either arm
//   under the pooled rate are below AB_MIN_EVENTS (the textbook n*p >= 5;
//   it also blocks "5 vs 0 on 200 leads" from ever being a winner).
// - a winner only when p < AB_ALPHA; with more than two arms the leader is
//   tested against the runner-up.
// - positive = UNIQUE leads (by id, else email) whose lt_interest_status is
//   1 Interested, 2 Meeting booked, 3 Meeting completed or 4 Won.

export const AB_ALPHA = 0.05;
export const AB_MIN_CONTACTED = 200;
export const AB_MIN_EVENTS = 5;
export const AB_POSITIVE_STATUSES: readonly number[] = [1, 2, 3, 4];

export interface ArmCounts { contacted: number; sent: number; replies: number; positive: number | null; bounced: number }

const ratio = (n: number | null, d: number): number | null => (n === null || !d ? null : n / d);
const pct = (v: number | null): number | null => (v === null ? null : Math.round(v * 10_000) / 100);

/** Rates as fractions plus percent (2 dp) for display. */
export function armRates(c: ArmCounts) {
  const reply = ratio(c.replies, c.contacted);
  const positive = ratio(c.positive, c.contacted);
  const posOfReplies = ratio(c.positive, c.replies);
  const bounce = ratio(c.bounced, c.contacted);
  return {
    reply_rate: reply, positive_rate: positive, positive_of_replies: posOfReplies, bounce_rate: bounce,
    reply_pct: pct(reply), positive_pct: pct(positive), positive_of_replies_pct: pct(posOfReplies), bounce_pct: pct(bounce),
  };
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Pooled two-proportion z-test. null when undefined (no trials, p = 0 or 1). */
export function twoProportionZ(x1: number, n1: number, x2: number, n2: number): { z: number; p: number } | null {
  if (n1 <= 0 || n2 <= 0) return null;
  const pool = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(pool * (1 - pool) * (1 / n1 + 1 / n2));
  if (!(se > 0)) return null;
  const z = (x1 / n1 - x2 / n2) / se;
  return { z, p: Math.min(1, 2 * (1 - normCdf(Math.abs(z)))) };
}

export type Kpi = "reply" | "positive" | "bounce";
/** KPIs where the LOWER rate wins (bounce). */
export const LOWER_IS_BETTER: ReadonlySet<Kpi> = new Set<Kpi>(["bounce"]);
export interface KpiVerdict {
  kpi: Kpi; state: "insufficient" | "no_difference" | "significant" | "unavailable";
  p: number | null; z: number | null; leader: number | null; winner: number | null; reason: string | null;
}

/** One KPI across arms (index = arm position in `arms`). */
export function compareKpi(kpi: Kpi, arms: readonly ArmCounts[]): KpiVerdict {
  const ev = (a: ArmCounts) => (kpi === "reply" ? a.replies : kpi === "bounce" ? a.bounced : a.positive);
  const dir = LOWER_IS_BETTER.has(kpi) ? -1 : 1;
  const base = { kpi, p: null, z: null, leader: null, winner: null };
  if (arms.length < 2) return { ...base, state: "unavailable", reason: "needs_two_arms" };
  if (arms.some((a) => ev(a) === null)) return { ...base, state: "unavailable", reason: "positive_unknown" };
  const order = arms.map((a, i) => ({ i, x: ev(a) as number, n: a.contacted }))
    .sort((a, b) => {
      // arms with no contacted leads always rank last
      if (!a.n || !b.n) return (b.n ? 1 : 0) - (a.n ? 1 : 0) || a.i - b.i;
      return dir * (b.x / b.n - a.x / a.n) || a.i - b.i;
    });
  const [top, next] = order;
  if (arms.some((a) => a.contacted < AB_MIN_CONTACTED)) {
    return { ...base, leader: top.n ? top.i : null, state: "insufficient", reason: "contacted_below_min" };
  }
  const pool = order.reduce((s, a) => s + a.x, 0) / order.reduce((s, a) => s + a.n, 0);
  if (order.some((a) => a.n * pool < AB_MIN_EVENTS)) {
    return { ...base, leader: top.i, state: "insufficient", reason: "events_below_min" };
  }
  const t = twoProportionZ(top.x, top.n, next.x, next.n);
  if (!t) return { ...base, leader: top.i, state: "insufficient", reason: "events_below_min" };
  const sig = t.p < AB_ALPHA && dir * (top.x / top.n - next.x / next.n) > 0;
  return { kpi, state: sig ? "significant" : "no_difference", p: t.p, z: t.z, leader: top.i, winner: sig ? top.i : null, reason: null };
}

/** Unique positive leads in one page of leads/list items, added to `seen`. */
export function collectPositives(items: readonly { id?: unknown; email?: unknown; lt_interest_status?: unknown }[], seen: Set<string>): void {
  for (const it of items) {
    const s = it.lt_interest_status;
    if (typeof s !== "number" || !AB_POSITIVE_STATUSES.includes(s)) continue;
    const key = typeof it.id === "string" && it.id ? it.id : typeof it.email === "string" ? it.email.toLowerCase() : null;
    if (key) seen.add(key);
  }
}
