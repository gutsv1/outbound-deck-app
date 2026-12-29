// The Mailbox Health scoring model: one 0-100 HP per sending mailbox, a
// level, a domain roll-up, the fleet total, the shadow bench rule, the
// damage feed, the badges and the spam-report detector (spec 5, 8, 9;
// TASK-004-004).
//
// -- WHY THIS IS ITS OWN MODULE ---------------------------------------------
//
// The sweep (mhsweep.ts) writes scores and the read routes (mailboxes.ts)
// explain them. If either did its own arithmetic the drill-down would show
// numbers the sweep never stored. Every judgement - score, level, component
// levels (D2), badges, bench, events - is made here once, and the SPA only
// maps the level strings to CSS classes (MH-UI-U-007).
//
// -- RULES ------------------------------------------------------------------
//
//   1. PURE. Imports only ./types: no D1, no fetch, no clock. Time arrives as
//      ISO strings / dates from the caller (SCORE-U-031). The only side
//      effect is a tagged console.warn for weights_invalid and
//      bench_mode_unsupported.
//   2. THRESHOLDS LIVE IN types.ts. No curve number is spelled here.
//   3. A DEAD MAILBOX NEVER HIDES. Hard damage makes a zero-send mailbox
//      rated; a send/warmup ban caps it at MH_HARD_FAIL_CAP after the
//      re-normalisation that would otherwise lift it to ~80.
//   4. UNKNOWN IS NOT FAIL. DNS unknown (no DKIM selector, DoH failure)
//      counts as pass; only an explicit fail costs HP or triggers the
//      SPF+DMARC domain cap (C4).
//   5. THE LEVEL COMES FROM THE ROUNDED SCORE (SCORE-U-017).
//   6. EVENTS ARE TRANSITIONS. damageEvents() compares two snapshots; first
//      sighting writes only level_red (C3), identical snapshots write nothing,
//      hp_delta is the real score change, null when there is no prior score
//      (C6), and sits on ONE event per sweep (E1, carryHpOnce).

import {
  MH_BENCH_EVENT_HOURS, MH_BENCH_RED_SWEEPS, MH_BOUNCE_BAD_RATE, MH_BOUNCE_GOOD_RATE,
  MH_BOUNCE_WINDOW_DAYS, MH_COMPONENT_DROP, MH_DBL_CAP, MH_DBL_CODES, MH_DEFAULT_WEIGHTS, MH_EVENT_DETAIL_MAX,
  MH_GREEN_MIN, MH_HARD_FAIL_CAP, MH_MIN_SENDS, MH_RED_BELOW, MH_SPAM_CLAUSE_WORDS, MH_SPAM_GUARD_CHARS,
  MH_SPAM_NEGATION_WORDS, MH_SPAM_ONE_REPORT_HEALTH, MH_SPAM_PHRASE_MAX,
  MH_SPAM_SIBLING_CAP, MH_STALE_MINUTES, MH_STATUS_PAUSED, MH_WARMUP_STATUS_ERROR_CAP,
  type MhWeights,
} from "./types";

export type MhLevel = "green" | "yellow" | "red" | "unrated";
export type MhBench = "none" | "would_bench" | "paused";
export type MhDnsState = "pass" | "fail" | "unknown";
export type MhComponent = keyof MhWeights;
export const MH_COMPONENTS: readonly MhComponent[] = ["bounces", "spam", "warmup", "dns", "dead_threads"];

/** Health 0..1 per component; null = unrated (dropped and re-normalised). */
export type MhComponents = Record<MhComponent, number | null>;
export type MhComponentLevels = Record<MhComponent, MhLevel>;
export interface MhDns { spf: MhDnsState; dkim: MhDnsState; dmarc: MhDnsState }

const LOG = "sdr_mailbox_health";
/** Instantly status / warmup_status values that are hard failures. */
const HARD_FAIL_STATUS = new Set([-1, -3]);
/** Account status values that emit status_error (C2: -2 too). */
const STATUS_ERRORS = new Set([-1, -2, -3]);
/** Float slack so 0.25 drops and x.5 scores land on the intended side. */
const EPS = 1e-9;

// -- Weights, mode, levels ---------------------------------------------------

export interface MhWeightsResult { weights: MhWeights; source: "settings" | "default"; error: "weights_invalid" | null }

/** The sdr_settings value (JSON string or parsed) -> weights. Valid = exactly
 *  the five keys, finite non-negative numbers, summing to 100. Missing ->
 *  defaults quietly; present but invalid -> defaults + weights_invalid. */
export function resolveWeights(raw: unknown): MhWeightsResult {
  const fallback = (error: MhWeightsResult["error"], reason?: string): MhWeightsResult => {
    if (error) console.warn(`${LOG} weights_invalid ${JSON.stringify({ reason })}`);
    return { weights: { ...MH_DEFAULT_WEIGHTS }, source: "default", error };
  };
  if (raw === null || raw === undefined || raw === "") return fallback(null);
  let v: unknown = raw;
  if (typeof raw === "string") {
    try { v = JSON.parse(raw); } catch { return fallback("weights_invalid", "bad_json"); }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return fallback("weights_invalid", "not_object");
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== MH_COMPONENTS.length || !MH_COMPONENTS.every((k) => k in obj)) {
    return fallback("weights_invalid", "keys");
  }
  let sum = 0;
  for (const k of MH_COMPONENTS) {
    const n = obj[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return fallback("weights_invalid", "value");
    sum += n;
  }
  if (Math.abs(sum - 100) > 1e-6) return fallback("weights_invalid", "sum");
  const weights = Object.fromEntries(MH_COMPONENTS.map((k) => [k, obj[k] as number])) as unknown as MhWeights;
  return { weights, source: "settings", error: null };
}

/** MH_BENCH_MODE: v1 benches in shadow only. Anything else set is logged
 *  bench_mode_unsupported and still shadow (SCORE-U-025). */
export function benchMode(raw: string | undefined | null): "shadow" {
  if (raw !== undefined && raw !== null && raw !== "shadow") {
    console.warn(`${LOG} bench_mode_unsupported ${JSON.stringify({ mode: String(raw).slice(0, 32) })}`);
  }
  return "shadow";
}

/** Integer HP, half up, immune to 69.4999999 float noise. */
export function roundHp(x: number): number {
  return Math.round(x + EPS);
}

/** green >= 70, yellow 40-69, red < 40, all on the ROUNDED score. */
export function levelFor(score: number | null | undefined): MhLevel {
  if (score === null || score === undefined || !Number.isFinite(score)) return "unrated";
  const s = roundHp(score);
  if (s >= MH_GREEN_MIN) return "green";
  if (s < MH_RED_BELOW) return "red";
  return "yellow";
}

/** A component health 0..1 -> its level on the same thresholds (D2). */
export function componentLevel(health: number | null): MhLevel {
  return health === null ? "unrated" : levelFor(health * 100);
}

export function componentLevels(c: MhComponents): MhComponentLevels {
  return Object.fromEntries(MH_COMPONENTS.map((k) => [k, componentLevel(c[k])])) as MhComponentLevels;
}

// -- Bounces -----------------------------------------------------------------

export interface MhDailyRow { date: string; sent: number; bounced: number }
export interface MhBounceWindow { sent: number; bounced: number; rate: number | null }

const DAY_MS = 86_400_000;
function num(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Sum of the MH_BOUNCE_WINDOW_DAYS UTC days ending at `endDate`
 *  (YYYY-MM-DD, inclusive). A date read twice counts once (last row wins).
 *  rate is null with no sends - never NaN (SCORE-U-003). */
export function bounceRate7d(rows: readonly MhDailyRow[], endDate: string): MhBounceWindow {
  const end = Date.parse(`${endDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(end)) return { sent: 0, bounced: 0, rate: null };
  const start = end - (MH_BOUNCE_WINDOW_DAYS - 1) * DAY_MS;
  const byDate = new Map<string, MhDailyRow>();
  for (const r of rows) {
    const d = Date.parse(`${String(r?.date ?? "").slice(0, 10)}T00:00:00Z`);
    if (Number.isFinite(d) && d >= start && d <= end) byDate.set(String(r.date).slice(0, 10), r);
  }
  let sent = 0;
  let bounced = 0;
  for (const r of byDate.values()) { sent += num(r.sent); bounced += num(r.bounced); }
  return { sent, bounced, rate: sent > 0 ? bounced / sent : null };
}

/** <= 1 % -> 1.0, >= 5 % -> 0.0, linear between; clamps glitches (EC-04). */
export function bounceHealth(rate: number): number {
  if (!(rate > MH_BOUNCE_GOOD_RATE + EPS)) return 1;
  if (rate >= MH_BOUNCE_BAD_RATE - EPS) return 0;
  return (MH_BOUNCE_BAD_RATE - rate) / (MH_BOUNCE_BAD_RATE - MH_BOUNCE_GOOD_RATE);
}

// -- Mailbox score -----------------------------------------------------------

export interface MhMailboxSignals {
  sent_7d: number | null;
  bounced_7d: number | null;
  spam_14d: number;
  /** Another mailbox of the same domain has >= 1 report in the window. */
  sibling_spam: boolean;
  threads_gone_7d: number;
  status: number | null;
  warmup_status: number | null;
  /** stat_warmup_score 0..100, null when Instantly has none. */
  warmup_score: number | null;
  dns: MhDns;
  /** The domain is on the Spamhaus DBL (a confirmed listing, never a
   *  refused or failed lookup): hard damage, HP capped at MH_DBL_CAP. */
  dbl_listed?: boolean;
}

export interface MhMailboxScore {
  score: number | null;
  level: MhLevel;
  components: MhComponents;
  component_levels: MhComponentLevels;
  unrated_components: MhComponent[];
  hard_damage: boolean;
  /** The send/warmup-ban cap lowered the score. */
  capped: boolean;
  /** The Spamhaus DBL cap lowered the score. */
  dbl_capped: boolean;
  bounce_rate: number | null;
}

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Hard damage: send ban, warmup ban, a spam report, a gone thread or a
 *  Spamhaus DBL listing of the domain. */
export function hasHardDamage(s: MhMailboxSignals): boolean {
  return isHardFail(s) || num(s.spam_14d) >= 1 || num(s.threads_gone_7d) >= 1 || s.dbl_listed === true;
}

/** Cannot send or warmup banned: the MH_HARD_FAIL_CAP applies. */
export function isHardFail(s: Pick<MhMailboxSignals, "status" | "warmup_status">): boolean {
  return HARD_FAIL_STATUS.has(s.status ?? 0) || HARD_FAIL_STATUS.has(s.warmup_status ?? 0);
}

export function spamHealth(reports: number, siblingSpam: boolean): number {
  const n = num(reports);
  const own = n >= 2 ? 0 : n >= 1 ? MH_SPAM_ONE_REPORT_HEALTH : 1;
  return siblingSpam ? Math.min(own, MH_SPAM_SIBLING_CAP) : own;
}

export function warmupHealth(warmupStatus: number | null, score: number | null): number | null {
  if (HARD_FAIL_STATUS.has(warmupStatus ?? 0)) return 0;
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  const h = clamp01(score / 100);
  return warmupStatus === -2 ? Math.min(h, MH_WARMUP_STATUS_ERROR_CAP) : h;
}

/** Thirds; only an explicit fail costs (DKIM / all unknown = pass, C4). */
export function dnsHealth(dns: MhDns): number {
  const passes = [dns.spf, dns.dkim, dns.dmarc].filter((v) => v !== "fail").length;
  return passes / 3;
}

/** 0 on a gone thread or status -1/-3; -2 stays 1.0 (C2). */
export function deadThreadsHealth(threadsGone: number, status: number | null): number {
  return num(threadsGone) >= 1 || HARD_FAIL_STATUS.has(status ?? 0) ? 0 : 1;
}

export function scoreMailbox(s: MhMailboxSignals, weights: MhWeights = MH_DEFAULT_WEIGHTS): MhMailboxScore {
  const sent = num(s.sent_7d);
  const rate = sent > 0 ? num(s.bounced_7d) / sent : null;
  const components: MhComponents = {
    bounces: sent >= MH_MIN_SENDS && rate !== null ? bounceHealth(rate) : null,
    spam: spamHealth(s.spam_14d, s.sibling_spam),
    warmup: warmupHealth(s.warmup_status, s.warmup_score),
    dns: dnsHealth(s.dns),
    dead_threads: deadThreadsHealth(s.threads_gone_7d, s.status),
  };
  const unrated_components = MH_COMPONENTS.filter((k) => components[k] === null);
  const hard_damage = hasHardDamage(s);
  const base = { components, component_levels: componentLevels(components), unrated_components, hard_damage, bounce_rate: rate };
  if (sent < MH_MIN_SENDS && !hard_damage) return { ...base, score: null, level: "unrated", capped: false, dbl_capped: false };
  let wsum = 0;
  let acc = 0;
  for (const k of MH_COMPONENTS) {
    const h = components[k];
    if (h === null) continue;
    wsum += weights[k];
    acc += weights[k] * h;
  }
  // Every weighted component unrated (custom weights only): a hard-damaged
  // mailbox must still read red rather than vanish.
  let score = wsum > 0 ? roundHp((acc / wsum) * 100) : MH_HARD_FAIL_CAP;
  let capped = false;
  if (isHardFail(s) && score > MH_HARD_FAIL_CAP) { score = MH_HARD_FAIL_CAP; capped = true; }
  let dbl_capped = false;
  if (s.dbl_listed === true && score > MH_DBL_CAP) { score = MH_DBL_CAP; dbl_capped = true; }
  return { ...base, score, level: levelFor(score), capped, dbl_capped };
}

// -- Domain, fleet, order ----------------------------------------------------

export interface MhRollupMailbox { sent_7d: number | null; score: number | null; components?: MhComponents | null }
export interface MhDomainRollup {
  score: number | null;
  level: MhLevel;
  mailboxes: number;
  rated: number;
  components: MhComponents;
  component_levels: MhComponentLevels;
  /** SPF and DMARC both explicitly fail: capped at MH_HARD_FAIL_CAP. */
  dns_capped: boolean;
  /** On the Spamhaus DBL: capped at MH_DBL_CAP. */
  dbl_capped: boolean;
}

/** Send-weighted mean of the RATED mailboxes (weight = max(sent, 1)).
 *  Components are averaged the same way (D2), except dns, which is the
 *  domain's own record. No rated mailbox -> unrated. */
export function rollupDomain(
  mailboxes: readonly MhRollupMailbox[], dns: MhDns, opts: { dbl_listed?: boolean } = {},
): MhDomainRollup {
  const rated = mailboxes.filter((m) => m.score !== null && Number.isFinite(m.score));
  const components = {} as MhComponents;
  for (const k of MH_COMPONENTS) {
    let w = 0;
    let acc = 0;
    for (const m of rated) {
      const h = m.components?.[k];
      if (h === null || h === undefined) continue;
      const mw = Math.max(num(m.sent_7d), 1);
      w += mw;
      acc += mw * h;
    }
    components[k] = w > 0 ? acc / w : null;
  }
  components.dns = dnsHealth(dns);
  const dnsFail = dns.spf === "fail" && dns.dmarc === "fail";
  let score: number | null = null;
  let dns_capped = false;
  if (rated.length > 0) {
    let w = 0;
    let acc = 0;
    for (const m of rated) {
      const mw = Math.max(num(m.sent_7d), 1);
      w += mw;
      acc += mw * (m.score as number);
    }
    score = roundHp(acc / w);
    if (dnsFail && score > MH_HARD_FAIL_CAP) { score = MH_HARD_FAIL_CAP; dns_capped = true; }
  }
  // A listed domain is red even when none of its mailboxes is rated yet.
  let dbl_capped = false;
  if (opts.dbl_listed === true && (score === null || score > MH_DBL_CAP)) { score = MH_DBL_CAP; dbl_capped = true; }
  return {
    score, level: levelFor(score), mailboxes: mailboxes.length, rated: rated.length,
    components, component_levels: componentLevels(components), dns_capped, dbl_capped,
  };
}

export interface MhFleetMailbox { score: number | null; last_seen_at: string | null }
export interface MhFleet {
  hp: number | null; mailboxes: number;
  green: number; yellow: number; red: number; unrated: number; stale: number;
}

/** Mean of rated mailbox scores; level counts add up to `mailboxes`; stale =
 *  last seen strictly more than MH_STALE_MINUTES before `nowIso`. */
export function fleetHp(mailboxes: readonly MhFleetMailbox[], nowIso: string): MhFleet {
  const now = Date.parse(nowIso);
  const out: MhFleet = { hp: null, mailboxes: mailboxes.length, green: 0, yellow: 0, red: 0, unrated: 0, stale: 0 };
  let sum = 0;
  let n = 0;
  for (const m of mailboxes) {
    const level = levelFor(m.score);
    out[level] += 1;
    if (level !== "unrated") { sum += m.score as number; n += 1; }
    const seen = m.last_seen_at ? Date.parse(m.last_seen_at) : NaN;
    if (!Number.isFinite(seen) || now - seen > MH_STALE_MINUTES * 60_000) out.stale += 1;
  }
  out.hp = n > 0 ? roundHp(sum / n) : null;
  return out;
}

/** Card / table order: rated first (worst or best), Unrated always after
 *  every rated row (U3), then name. */
export function compareByHealth(
  a: { score: number | null; name: string }, b: { score: number | null; name: string },
  order: "worst" | "best" = "worst",
): number {
  const au = levelFor(a.score) === "unrated";
  const bu = levelFor(b.score) === "unrated";
  if (au !== bu) return au ? 1 : -1;
  if (!au && a.score !== b.score) {
    const d = (a.score as number) - (b.score as number);
    return order === "worst" ? d : -d;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// -- Shadow bench (spec 9 "Bench (shadow)") ---------------------------------

export interface MhBenchState { bench: MhBench; red_streak: number; bench_event_at: string | null }
export interface MhBenchInput {
  level: MhLevel; hard_damage: boolean; status: number | null; at: string;
  /** Domain on the Spamhaus DBL: its own bench reason (also hard damage). */
  dbl_listed?: boolean;
}
export interface MhBenchDecision extends MhBenchState {
  /** NONE -> WOULD_BENCH on this sweep. */
  entered: boolean;
  /** Write a would_bench event (entered, and none in MH_BENCH_EVENT_HOURS). */
  event: boolean;
  reason: "red_sweeps" | "hard_damage" | "dbl_listed" | null;
}

/** One completed sweep of one mailbox. red_streak counts consecutive red
 *  sweeps (any non-red resets it, so red-yellow-red is 1). Would-bench on
 *  MH_BENCH_RED_SWEEPS reds or hard damage; left only on a green sweep
 *  without hard damage. Instantly status 2 (a human paused it) is PAUSED and
 *  wins; status back -> NONE and the rules run again. Never writes upstream:
 *  the caller only records the decision (shadow by construction). */
export function shadowBenchDecision(prev: MhBenchState | null, next: MhBenchInput): MhBenchDecision {
  const red_streak = next.level === "red" ? (prev?.red_streak ?? 0) + 1 : 0;
  const lastEvent = prev?.bench_event_at ?? null;
  const keep = { red_streak, bench_event_at: lastEvent, entered: false, event: false, reason: null };
  if (next.status === MH_STATUS_PAUSED) return { ...keep, bench: "paused" };
  const cur: MhBench = prev?.bench === "would_bench" ? "would_bench" : "none";
  if (cur === "would_bench") {
    const clears = next.level === "green" && !next.hard_damage && next.dbl_listed !== true;
    return { ...keep, bench: clears ? "none" : "would_bench" };
  }
  const reason = next.dbl_listed === true ? "dbl_listed" : next.hard_damage ? "hard_damage" : red_streak >= MH_BENCH_RED_SWEEPS ? "red_sweeps" : null;
  if (!reason) return { ...keep, bench: "none" };
  const at = Date.parse(next.at);
  const last = lastEvent ? Date.parse(lastEvent) : NaN;
  const event = !Number.isFinite(last) || at - last >= MH_BENCH_EVENT_HOURS * 3_600_000;
  return { red_streak, bench: "would_bench", entered: true, event, reason, bench_event_at: event ? next.at : lastEvent };
}

// -- Damage feed (spec 8) ----------------------------------------------------

export interface MhSnapshot {
  scope: "mailbox" | "domain";
  score: number | null;
  level: MhLevel;
  components: MhComponents | null;
  status?: number | null;
  warmup_status?: number | null;
  warmup_score?: number | null;
  threads_gone_7d?: number;
  bounce_rate?: number | null;
  dns?: MhDns | null;
}
export type MhEventKind =
  | "status_error" | "warmup_drop" | "bounce_spike" | "thread_gone" | "dns_fail" | "level_red" | "healed"
  | "dbl_listed" | "dbl_delisted";
export interface MhEvent { kind: MhEventKind; severity: "damage" | "heal"; hp_delta: number | null; detail: string }

const STATUS_TEXT: Record<string, string> = {
  "-1": "Instantly: connection error", "-2": "Instantly: soft-bounce error", "-3": "Instantly: sending error",
};
const DNS_TEXT: Record<keyof MhDns, string> = {
  spf: "SPF record missing", dkim: "DKIM record missing", dmarc: "DMARC record missing",
};
const fmtPct = (r: number): string => `${(Math.round(r * 1000) / 10).toFixed(1)} %`;

function dropped(prev: MhComponents | null, next: MhComponents | null, k: MhComponent): boolean {
  const a = prev?.[k];
  const b = next?.[k];
  return typeof a === "number" && typeof b === "number" && a - b >= MH_COMPONENT_DROP - EPS;
}

/** Events for one mailbox or domain between two scored sweeps. prev null =
 *  first sighting: level_red only (C3). Spam reports are written by the
 *  reply-sla hop and would_bench by the bench rule, not here. hp_delta =
 *  next.score - prev.score when both are rated, else null (C6), on ONE event
 *  per call (E1). weights rank the component events for that choice. */
export function damageEvents(
  prev: MhSnapshot | null, next: MhSnapshot, weights: MhWeights = MH_DEFAULT_WEIGHTS,
): MhEvent[] {
  const noun = next.scope === "domain" ? "Domain" : "Mailbox";
  if (!prev) {
    if (next.level !== "red") return [];
    return [{ kind: "level_red", severity: "damage", hp_delta: null, detail: `${noun} turned red (${next.score})` }];
  }
  const hp_delta = prev.score !== null && next.score !== null ? next.score - prev.score : null;
  const out: MhEvent[] = [];
  const push = (kind: MhEventKind, detail: string, severity: MhEvent["severity"] = "damage"): void => {
    out.push({ kind, severity, hp_delta, detail: detail.slice(0, MH_EVENT_DETAIL_MAX) });
  };
  const st = next.status ?? null;
  if (st !== null && STATUS_ERRORS.has(st) && !STATUS_ERRORS.has(prev.status ?? 0)) push("status_error", STATUS_TEXT[String(st)]);
  const ws = next.warmup_status ?? null;
  const banned = ws !== null && HARD_FAIL_STATUS.has(ws) && !HARD_FAIL_STATUS.has(prev.warmup_status ?? 0);
  if (banned) push("warmup_drop", ws === -1 ? "Warmup banned" : "Warmup suspended");
  else if (dropped(prev.components, next.components, "warmup")) {
    const a = prev.warmup_score ?? Math.round((prev.components?.warmup ?? 0) * 100);
    const b = next.warmup_score ?? Math.round((next.components?.warmup ?? 0) * 100);
    push("warmup_drop", `Warmup ${Math.round(a)} → ${Math.round(b)}`);
  }
  if (dropped(prev.components, next.components, "bounces")) {
    push("bounce_spike", next.bounce_rate != null ? `Bounce rate ${fmtPct(next.bounce_rate)} (7 d)` : "Bounce rate up");
  }
  const gone = num(next.threads_gone_7d);
  if (gone > num(prev.threads_gone_7d)) push("thread_gone", "Thread gone (mailbox removed)");
  if (next.dns) {
    for (const k of ["spf", "dkim", "dmarc"] as const) {
      if (next.dns[k] === "fail" && prev.dns?.[k] !== "fail") push("dns_fail", DNS_TEXT[k]);
    }
  }
  if (next.level === "red" && prev.level !== "red") push("level_red", `${noun} turned red (${next.score})`);
  if (next.level === "green" && (prev.level === "yellow" || prev.level === "red")) {
    push("healed", `Back to green (${next.score})`, "heal");
  }
  return carryHpOnce(out, prev, next, weights);
}

// -- Spamhaus DBL transitions (2026-11-02) -----------------------------------

export type MhDblState = "listed" | "clean" | "unknown";
export interface MhDblRecord { state: MhDblState; codes: string[] }

/** The stored DBL state after one lookup. An unknown lookup (refused,
 *  timeout, servfail) keeps the previous state and codes: a failed query
 *  never lists a domain and never delists one. */
export function nextDblRecord(prev: MhDblRecord | null, lookup: MhDblRecord): MhDblRecord {
  if (lookup.state === "unknown") return prev ? { state: prev.state, codes: [...prev.codes] } : { state: "unknown", codes: [] };
  return { state: lookup.state, codes: lookup.state === "listed" ? [...lookup.codes] : [] };
}

/** "spam (127.0.1.2)" per listing code, joined. */
export const dblCodeText = (codes: readonly string[]): string =>
  codes.map((c) => `${MH_DBL_CODES[c] ?? "listed"} (${c})`).join(", ");

/** Feed event for a DBL transition of one domain: dbl_listed when it becomes
 *  listed (first check included: a listing is news), dbl_delisted when a
 *  listed domain answers clean. Same state (or a code change while listed)
 *  -> null. hp_delta is null: the score moves on the next scoring sweep. */
export function dblEvent(prev: MhDblRecord | null, next: MhDblRecord): MhEvent | null {
  const was = prev?.state === "listed";
  if (next.state === "listed" && !was) {
    return { kind: "dbl_listed", severity: "damage", hp_delta: null,
      detail: `Spamhaus DBL listed: ${dblCodeText(next.codes)}`.slice(0, MH_EVENT_DETAIL_MAX) };
  }
  if (was && next.state === "clean") {
    return { kind: "dbl_delisted", severity: "heal", hp_delta: null, detail: "No longer on the Spamhaus DBL" };
  }
  return null;
}

/** The component each event kind reports on (E1 ranking). */
const EVENT_COMPONENT: Partial<Record<MhEventKind, MhComponent>> = {
  status_error: "dead_threads", warmup_drop: "warmup", bounce_spike: "bounces", thread_gone: "dead_threads", dns_fail: "dns",
};

/** E1 (supersedes the literal C6 for the feed): one sweep's score change goes
 *  on ONE event - the level change if there is one, else the most damaging
 *  component event - and the others carry null, so the feed never shows the
 *  same drop twice. Hard-fail signals (status -1/-3, warmup ban) rank first
 *  because they cap the score; then the largest weighted component loss;
 *  ties keep emit order. */
function carryHpOnce(events: MhEvent[], prev: MhSnapshot, next: MhSnapshot, w: MhWeights): MhEvent[] {
  if (events.length < 2 || events[0].hp_delta === null) return events;
  let pick = events.findIndex((e) => e.kind === "level_red" || e.kind === "healed");
  if (pick < 0) {
    let best = -Infinity;
    events.forEach((e, i) => {
      const k = EVENT_COMPONENT[e.kind];
      const loss = k ? ((prev.components?.[k] ?? 0) - (next.components?.[k] ?? 0)) * w[k] : 0;
      const hard = (e.kind === "status_error" && HARD_FAIL_STATUS.has(next.status ?? 0))
        || (e.kind === "warmup_drop" && HARD_FAIL_STATUS.has(next.warmup_status ?? 0));
      const rank = (hard ? 1e6 : 0) + loss;
      if (rank > best) { best = rank; pick = i; }
    });
  }
  return events.map((e, i) => (i === pick ? e : { ...e, hp_delta: null }));
}

// -- Badges ------------------------------------------------------------------

export type MhBadge = "critical" | "dbl_listed" | "shadow_bench" | "benched" | "dmarc_missing" | "unrated";
export interface MhBadgeInput {
  level: MhLevel;
  /** A mailbox's own bench state ... */
  bench?: MhBench;
  /** ... or, for a domain, how many of its mailboxes are in each. */
  paused?: number;
  would_bench?: number;
  dmarc?: MhDnsState | null;
  /** The domain is on the Spamhaus DBL. */
  dbl?: boolean;
}

/** Server-side badges, fixed order. Critical = red; Spamhaus DBL = the
 *  domain is listed (the code is shown beside it); Benched = paused by a
 *  human in Instantly; Shadow bench = our would-bench; DMARC MISSING =
 *  explicit DMARC fail (A3); Unrated = not enough sends yet. */
export function badgesFor(x: MhBadgeInput): MhBadge[] {
  const out: MhBadge[] = [];
  if (x.level === "red") out.push("critical");
  if (x.dbl === true) out.push("dbl_listed");
  if (x.bench === "would_bench" || num(x.would_bench) > 0) out.push("shadow_bench");
  if (x.bench === "paused" || num(x.paused) > 0) out.push("benched");
  if (x.dmarc === "fail") out.push("dmarc_missing");
  if (x.level === "unrated") out.push("unrated");
  return out;
}

// -- Spam-report detector (spec 5, MH-5; TASK-004-005) -----------------------
//
// A lead writing that our mail landed in their spam / junk / bulk /
// promotions is the only spam signal we get (GAP-6: Instantly has no
// feedback-loop data). The caller hands in the reply AFTER intent.ts
// extractReplyLines() cut the quoted thread, so our own "in case this lands in
// your spam folder" never counts. That is extractReplyBody().full with line
// breaks kept, never `.core`: the sign-off cut empties a reply that opens
// "Thanks, your email went to spam" (SCORE-U-035). The phrase is the match
// only (II1, code review B1): fixed-vocabulary words plus a short folder
// noun, never the reply text around it (a phone number or an address on the
// same line used to reach D1 and Slack). The look-back clause is read by the
// guards and never stored. \v \f U+0085 U+2028 U+2029 are line breaks.
//
// LINEAR TIME. Whitespace is collapsed first, so no pattern needs \s+; each
// pattern is an alternation of literals with no nested quantifier, and each
// candidate is judged on a bounded window (MH_SPAM_GUARD_CHARS) before it.
// A 100 KB adversarial body is O(n) (SCORE-U-036).
//
// GUARDS, on the clause before a candidate (cut at punctuation, " - " and
// but/and/so/though/because):
//   negation    - not/never/no/n't in the last MH_SPAM_NEGATION_WORDS words
//                 ("wasn't in my spam", "did not go to junk"), also before
//                 the core of any overlapping family match ("did not land
//                 in my spam folder", re-review m1).
//   instruction - "your spam folder" (our folder, the lead's mail), a
//                 check/look verb ("check your spam", "I'll check my junk
//                 folder"), a conditional (if / in case / make sure), or the
//                 lead's own mail as subject ("my reply went to spam").
// "spam" as a verb or adjective ("stop spamming me", "spammy", "going to spam
// me", "interested in spam protection") never matches. English only.

export interface MhSpamReport { matched: boolean; phrase: string | null }

/** Words after "spam"/"junk" that make it a noun compound or a verb, not a
 *  folder: "in spam protection", "going to spam me". */
const NOT_A_FOLDER =
  "(?!-| (?:filters?|filtering|protection|prevention|software|tools?|detection|scores?|traps?|checkers?" +
  "|tests?|testing|rates?|complaints?|laws?|polic(?:y|ies)|me|us|you|them|him|her|people|everyone)\\b)";

/** Optional subject in front of an F2 verb. Fixed words only (II1): the
 *  phrase can never carry a name, number or address. */
const SPAM_SUBJECT =
  "(?:(?:(?:all )?(?:your|ur|the|this|that|these|those) )?(?:e-?mails?|messages?|mail|notes?|sequences?|invites?) " +
  "|(?:it|this|that|you|they|these|those) )?";

const SPAM_FAMILIES: readonly RegExp[] = [
  // F1 folder / box / tab
  /\b(?:spam|junk|bulk|promotions?)(?: e-?mail| mail)?[ -]?(?:folders?|box(?:es)?|tabs?)\b/g,
  // F2 landed / went / ended up / found this ... in (my|the) spam
  // Group 1 = an optional fixed-vocabulary subject ("your email "), part of
  // the match for the phrase; the guards read the clause before group 1 ends.
  new RegExp(
    "\\b(" + SPAM_SUBJECT + ")(?:landed|lands|land|landing|went|go|goes|going|gone|ended up|ends up|end up|ending up" +
      "|(?:got|get|gets|getting|been|being|was|were|is|are) (?:sent|filtered|moved|dumped)" +
      "|found (?:this|it|you|them|your (?:e-?mails?|messages?|mail|notes?)))" +
      "(?: straight| right| directly)? (?:in|into|to) (?:my |the |our )?(?:spam|junk)\\b" + NOT_A_FOLDER,
    "g"),
  // F3 marked as spam
  /\b(?:marked|marking|marks|flagged|flagging|flags|reported|labell?ed|tagged) (?:it |this |you |them |your e-?mails? |your messages? )?as (?:spam|junk)\b/g,
  // F4 in (my) spam
  new RegExp("\\bin (?:my |the |our )?(?:spam|junk)\\b" + NOT_A_FOLDER, "g"),
];

const CLAUSE_BREAK_RE = /[.,;:!?()"\n]| - | — | (?:but|and|so|though|although|however|because|cos) /g;
const NEGATIONS = new Set([
  "not", "never", "no", "nor", "none", "nothing", "neither", "without",
  "didnt", "doesnt", "dont", "wasnt", "werent", "isnt", "arent", "havent", "hasnt", "hadnt",
  "wont", "cant", "couldnt", "shouldnt", "wouldnt",
]);
const CHECK_VERBS = new Set(["check", "checking", "look", "looking", "search", "searching", "dig"]);
const CONDITIONAL_RE = /(?:^| )(?:if|whether|unless|in case|incase|make sure|ensure|so that)(?: |$)/;
const OUR_FOLDER_RE = /(?:^| )(?:your|ur|yr)(?: own)? $/;
const LEAD_OWN_MAIL_RE =
  /(?:^| )my (?:(?:last|previous|earlier|first|latest|other) )?(?:e-?mails?|repl(?:y|ies)|responses?|messages?|mail|notes?|answers?|invites?)(?: |$)/;

const LINE_BREAK_RE = /[\n\r\v\f\u0085\u2028\u2029]/;

/** Lower case, straight apostrophes, each whitespace run -> ONE char: "\n" if
 *  the run held a line break, else " ". Linear. The phrase end is found in
 *  this text, so a line break always ends the phrase (QA fix batch 1: the
 *  next reply line reached sdr_mh_spam_reports.phrase and Slack). */
function normaliseLines(s: string): string {
  return s.toLowerCase().replace(/[‘’ʼ`]/g, "'")
    .replace(/[\s\u0085]+/g, (ws) => (LINE_BREAK_RE.test(ws) ? "\n" : " "));
}

/** One space everywhere: what the patterns and guards read. Same length and
 *  indices as normaliseLines(), so the two can share match positions. */
function flattenLines(lines: string): string {
  return lines.replace(/\n/g, " ");
}

/** Start index of the clause that holds position `at`, looking back at most
 *  MH_SPAM_GUARD_CHARS (a partial first word is dropped). */
function clauseStart(t: string, at: number): number {
  const from = Math.max(0, at - MH_SPAM_GUARD_CHARS);
  const win = t.slice(from, at);
  let cut = -1;
  for (const m of win.matchAll(CLAUSE_BREAK_RE)) cut = m.index + m[0].length;
  if (cut >= 0) return from + cut;
  if (from === 0) return 0;
  const sp = win.indexOf(" ");
  return sp < 0 ? at : from + sp + 1;
}

function clauseWords(clause: string): string[] {
  return clause.split(" ").filter(Boolean).map((w) => w.replace(/'/g, ""));
}

function negated(words: string[]): boolean {
  return words.slice(-MH_SPAM_NEGATION_WORDS).some((w) => NEGATIONS.has(w));
}

/** Re-review m1: F1 "spam folder" only sees the words before "spam", so the
 *  verb's negation in "did not land in my spam folder" was missed. Any other
 *  family match overlapping [s, e) is negation-checked at its own core (F2
 *  "land in my spam" -> "did not"). Negation only, so instruction guards and
 *  positives are unchanged. Bounded window per candidate (linear); the
 *  look-back is never stored (II1). */
function overlapNegated(t: string, s: number, e: number): boolean {
  const lo = Math.max(0, s - MH_SPAM_GUARD_CHARS);
  const win = t.slice(lo, Math.min(t.length, e + MH_SPAM_GUARD_CHARS));
  for (const re of SPAM_FAMILIES) {
    for (const m of win.matchAll(new RegExp(re.source, "g"))) {
      const from = lo + m.index;
      if (from >= e) break;
      if (from + m[0].length <= s) continue;
      const core = from + (m[1]?.length ?? 0);
      if (negated(clauseWords(t.slice(clauseStart(t, core), core)))) return true;
    }
  }
  return false;
}

function guarded(clause: string): boolean {
  const words = clauseWords(clause);
  if (negated(words)) return true;
  if (OUR_FOLDER_RE.test(clause)) return true;
  const recent = words.slice(-MH_SPAM_CLAUSE_WORDS);
  if (recent.some((w) => CHECK_VERBS.has(w))) return true;
  const tail = recent.join(" ");
  return CONDITIONAL_RE.test(tail) || LEAD_OWN_MAIL_RE.test(tail);
}

/** A folder noun right after the match, on the same line (II1): at most
 *  3 words, fixed vocabulary ("spam" + " folder", "junk" + " e-mail box"). */
const FOLDER_TAIL_RE = /^[ -](?:e-?mail |mail )?(?:folders?|box(?:es)?|tabs?|filters?)\b/;

/** Span [s, e) of the phrase around a match: every other family's match
 *  that overlaps it (F2 "found this in my junk" + F1 "junk folder"), then a
 *  folder tail. Each family is probed from a bounded window (linear). */
function phraseSpan(t: string, lines: string, s: number, e: number): [number, number] {
  for (const re of SPAM_FAMILIES) {
    const probe = new RegExp(re.source, "g");
    probe.lastIndex = Math.max(0, s - MH_SPAM_GUARD_CHARS);
    for (let m = probe.exec(t); m && m.index < e; m = probe.exec(t)) {
      const mEnd = m.index + m[0].length;
      if (mEnd > s) { s = Math.min(s, m.index); e = Math.max(e, mEnd); }
      if (!m[0].length) probe.lastIndex++;
    }
  }
  const tail = FOLDER_TAIL_RE.exec(lines.slice(e, e + 24));
  return [s, tail ? e + tail[0].length : e];
}

/** Spec 5: does this reply say our mail landed in the lead's spam / junk /
 *  bulk / promotions? `text` = extractReplyLines(body) (= `.full` with line
 *  breaks kept). `phrase` is ONLY the matched words (II1, code review B1):
 *  the regex match (fixed vocabulary), any overlapping family match and a
 *  <= 3-word folder-noun tail, lower-cased, at most MH_SPAM_PHRASE_MAX chars.
 *  The look-back clause feeds the guards and is never stored or posted, so
 *  no other reply text (a phone number, an address, a name) reaches D1 or
 *  Slack. Never throws; a non-string is "no match". */
export function detectSpamReport(text: unknown): MhSpamReport {
  if (typeof text !== "string" || !text) return { matched: false, phrase: null };
  const lines = normaliseLines(text);
  const t = flattenLines(lines);
  for (const family of SPAM_FAMILIES) {
    for (const m of t.matchAll(family)) {
      const core = m.index + (m[1]?.length ?? 0);
      if (guarded(t.slice(clauseStart(t, core), core))) continue;
      if (overlapNegated(t, m.index, m.index + m[0].length)) continue;
      const [from, to] = phraseSpan(t, lines, m.index, m.index + m[0].length);
      return { matched: true, phrase: t.slice(from, to).trim().slice(0, MH_SPAM_PHRASE_MAX) };
    }
  }
  return { matched: false, phrase: null };
}
