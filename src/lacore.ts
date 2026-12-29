// Lead Automation -- pure rules, labels and Slack texts (2026-12-04, run
// a629f256, Phase 1 task 2; Phase 2 adds the lead rules here).
//
// WHY this file exists: the page never decides anything (JETHATCH SPA rule:
// policy thresholds are not duplicated in JS). Every label, level, "stalled"
// verdict, failure sentence and Slack line is computed ONCE here and used by
// the ingest route, the minute sweep and the read API. Nothing here touches
// D1 or the network, so it is unit-tested without Miniflare (lacore.test.ts,
// LA-U-014..016, LA-U-022, LA-U-023, MON-UNIT-001..011).
//
// Rules:
//  - Ingest validation names the FIRST bad field in spec 4.1 order. Enum
//    values are exactly the DB CHECK sets of migration 0068, so a validated
//    body can never hit a CHECK failure (500).
//  - A malformed timestamp is never a 4xx (loaders treat 4xx as final): it
//    becomes null and the route applies the default (GAP-MON-7).
//  - A null counter is never 0: invariants that use it are skipped (5.3).
//  - Terminal statuses never move. "stalled" is display-only, never stored.
//  - Phase 1 has no rules: a campaign with no threshold is never "low"
//    (GAP-MON-1). Lifetime bounce is labelled "lifetime" and has no
//    bounce_pct (AD-3, GAP-MON-5).
//  - Every dynamic string in a Slack text passes laSlackEscape() (<>& plus
//    the mrkdwn markers *_~` swapped for look-alikes). The link line
//    is omitted when APP_BASE_URL is unset (AD-12).
//  - Times shown to people are Pacific (America/Los_Angeles), built from Intl
//    parts, never the ICU string (U+202F before AM/PM).
//  - Unknown keys (codes, reasons, stages) never throw: they show the key.
//  - Phase 2 lead rules (task 12, bottom of the file) are pure too: D1
//    lookups (block list, dedupe history) come in as predicates, the
//    category table comes in as data (lacategories.ts, task 13).

import { ptDate } from "./aecore";
import { slackEscape } from "./bookingcards";
import { parseColdName } from "./coldcampaigns";
import { PERSONAL_DOMAIN } from "./czcore";
import type { AddLeadInput } from "./instantly";
import {
  LA_BOUNCE_DISABLE_PCT,
  LA_BOUNCE_MIN_SENT_24H,
  LA_COUNT_MAX,
  LA_DEMO_COUNTRIES,
  LA_ELV_WAIT_MINUTES,
  LA_ENGLISH_COUNTRIES,
  LA_MAX_CONSECUTIVE_FAILURES,
  LA_PULL_MAX_MINUTES,
  LA_RUN_MAX_LEADS,
  LA_SILENT_FAIL_HOURS,
  LA_STALL_MINUTES,
  LA_STOCK_STALE_MINUTES,
  LA_TECH_SLOT_LIMIT,
} from "./types";

// -- Vocabulary (= the 0068 CHECK sets) --------------------------------------

export const LA_ORIGINS = ["engine", "script", "agent"] as const;
export type LaOrigin = (typeof LA_ORIGINS)[number];
export const LA_TRIGGERS = ["stock_low", "manual", "external"] as const;
export type LaTrigger = (typeof LA_TRIGGERS)[number];
export const LA_SOURCES = ["builtwith", "storeleads", "lead411", "recycled", "other"] as const;
export type LaSource = (typeof LA_SOURCES)[number];
export const LA_STATUSES = ["queued", "running", "done", "partial", "failed", "skipped"] as const;
export type LaStatus = (typeof LA_STATUSES)[number];
export const LA_TERMINAL_STATUSES: readonly LaStatus[] = ["done", "partial", "failed", "skipped"];
export type LaDisplayStatus = LaStatus | "stalled";
export const LA_STAGES = ["preflight", "pulling", "filtering", "verifying", "loading"] as const;
export type LaStage = (typeof LA_STAGES)[number];
/** Stages an external reporter may send (spec 4.1); preflight is engine-only. */
export const LA_REPORTED_STAGES: readonly LaStage[] = ["pulling", "filtering", "verifying", "loading"];
export const LA_BRANDS = ["cloudpeak", "inlume", "pelicaniq"] as const;
export type LaBrand = (typeof LA_BRANDS)[number];
export const LA_COUNTERS = [
  "pulled", "filtered_out", "eligible", "verified", "loaded", "skipped_existing", "load_failed",
] as const;
export type LaCounter = (typeof LA_COUNTERS)[number];
export type LaCounts = Record<LaCounter, number | null>;
export type LaLevel = "ok" | "warn" | "dead" | "live" | "muted";

// -- Labels (spec 4.3 / 4.4) -------------------------------------------------

export const ORIGIN_LABELS: Record<string, string> = { engine: "Outbound Deck", script: "Script", agent: "Agent" };
export const TRIGGER_LABELS: Record<string, string> = { stock_low: "Stock low", manual: "Run now", external: "Reported" };
export const STATUS_LABELS: Record<string, string> = {
  queued: "Queued", running: "Running", stalled: "Stalled",
  done: "Done", partial: "Partial", failed: "Failed", skipped: "Skipped",
};
export const STATUS_LEVELS: Record<string, LaLevel> = {
  queued: "live", running: "live", stalled: "warn",
  done: "ok", partial: "warn", failed: "dead", skipped: "muted",
};
export const STAGE_LABELS: Record<string, string> = {
  preflight: "Preflight", pulling: "Pulling", filtering: "Filtering", verifying: "Verifying", loading: "Loading",
};
export const BRAND_LABELS: Record<string, string> = { cloudpeak: "CloudPeak", inlume: "Inlume", pelicaniq: "PelicanIQ" };
export const SOURCE_LABELS: Record<string, string> = {
  builtwith: "BuiltWith", storeleads: "Store Leads", lead411: "Lead411", recycled: "Recycled", other: "Other",
};
/** Filter reasons of spec 6.2 (+ AD-5 language reasons). */
export const FILTER_REASON_LABELS: Record<string, string> = {
  no_domain: "No usable domain",
  country: "Outside the demo countries",
  country_unknown: "Country unknown",
  no_email: "No email address",
  free_mail: "Free-mail address only",
  off_domain_email: "No address on the company's own domain",
  no_first_name: "No contact first name",
  unmapped_category: "Category not in the table",
  low_fit: "Low-fit business type",
  blocklisted: "On the block list",
  duplicate_domain: "Already loaded before (same domain)",
  microsoft_mx: "Microsoft-hosted email",
  mx_unknown: "Email host unknown",
  non_english_site: "Website not in English",
  language_unknown: "Website language unknown",
  unverified: "Not verified by EmailListVerify",
};

const lookup = (map: Record<string, string>, key: string | null | undefined): string | null =>
  key == null || key === "" ? null : Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;

export const originLabel = (o: string | null | undefined) => lookup(ORIGIN_LABELS, o);
export const triggerLabel = (t: string | null | undefined) => lookup(TRIGGER_LABELS, t);
export const statusLabel = (s: string | null | undefined) => lookup(STATUS_LABELS, s);
export const stageLabel = (s: string | null | undefined) => lookup(STAGE_LABELS, s);
export const brandLabel = (b: string | null | undefined) => lookup(BRAND_LABELS, b);
export const sourceLabel = (s: string | null | undefined) => lookup(SOURCE_LABELS, s);
export const filterReasonLabel = (r: string) => lookup(FILTER_REASON_LABELS, r) ?? r;
/** Pill level of a display status; an unknown status is muted. */
export function statusLevel(s: string | null | undefined): LaLevel {
  return s != null && Object.prototype.hasOwnProperty.call(STATUS_LEVELS, s) ? STATUS_LEVELS[s] : "muted";
}

// -- Failure and skip codes (spec 6.3) ---------------------------------------

/** One English sentence per stable code. Loaders may send their own codes:
 *  those fall back to the code plus the reporter's failure_reason. */
export const FAILURE_TEXTS: Record<string, string> = {
  engine_off: "The engine switch is off.",
  stock_ok: "The campaign already has enough unsent leads.",
  daily_cap_reached: "Today's daily cap for this rule is already used.",
  rule_disabled: "The rule was disabled while the run was open.",
  campaign_not_found: "The campaign is no longer in the synced campaign list.",
  campaign_not_active: "The campaign is not Active in Instantly.",
  copy_variable_uncovered: "The campaign copy uses a variable the category table does not fill.",
  instantly_unconfigured: "No Instantly key is set for this workspace.",
  stock_unavailable: "The live unsent-lead count could not be read from Instantly.",
  builtwith_unconfigured: "The BuiltWith API key is not set.",
  builtwith_auth: "BuiltWith refused the API key.",
  builtwith_rate_limited: "BuiltWith kept rate-limiting the requests.",
  builtwith_unavailable: "BuiltWith could not be reached.",
  builtwith_bad_response: "BuiltWith answered in an unexpected shape.",
  builtwith_tech_limit: "BuiltWith refused the technology: the plan's technology limit is reached.",
  builtwith_unknown_tech: "BuiltWith does not know this technology name.",
  builtwith_tool_blocked: "The BuiltWith request was blocked: only the free list tool may be called.",
  tech_slots_exhausted: "Every BuiltWith technology slot for this period is used.",
  source_exhausted: "BuiltWith has no new sites left for these technologies and countries.",
  no_eligible_leads: "Records were pulled but none passed the lead rules.",
  no_new_leads: "No lead was loaded: Instantly skipped every lead (already in the workspace) or none was left to send.",
  elv_ceiling_reached: "Today's EmailListVerify limit for this rule is used.",
  dns_unavailable: "Too many email-host (MX) lookups failed.",
  site_language_unavailable: "Too many website language checks failed.",
  elv_unconfigured: "The EmailListVerify API key is not set.",
  elv_auth: "EmailListVerify refused the API key.",
  elv_out_of_credits: "EmailListVerify refused the list: the account is out of credits.",
  elv_timeout: "EmailListVerify did not finish the list in time.",
  elv_unavailable: "EmailListVerify could not be reached.",
  elv_bad_response: "EmailListVerify returned a result file that could not be read.",
  none_verified: "Verification finished but no address was verified.",
  instantly_scope_missing: "The Instantly key is not allowed to create leads.",
  instantly_rejected: "Instantly refused a chunk of leads.",
  instantly_unavailable: "Instantly could not be reached.",
  campaign_auto_paused: "Instantly auto-paused the campaign while the run was loading.",
  internal_error: "Outbound Deck hit an unexpected error.",
  reporter_silent: `No report for ${LA_SILENT_FAIL_HOURS} hours: the loader stopped reporting.`,
  reported: "The loader reported a failure without a reason.",
  first_name_fallback_missing: "The campaign copy uses {{firstName}} without a fallback, so nameless leads read \"Hi ,\".",
  non_english_site: "The website is not in English.",
  language_unknown: "The website language could not be determined.",
};
export const FAILURE_CODES = Object.keys(FAILURE_TEXTS);

/** Codes whose stored failure_reason adds detail worth showing. */
const REASON_DETAIL_CODES = new Set([
  "copy_variable_uncovered", "instantly_rejected", "internal_error", "campaign_auto_paused", "source_exhausted", "no_new_leads",
  "elv_ceiling_reached",
]);

/** The English sentence for a failure / skip code (LA-U-022). `reported`
 *  shows the reporter's own reason when present; an unknown code shows the
 *  code plus the reason, or the code itself. null code -> null. */
export function failureText(code: string | null | undefined, reason?: string | null): string | null {
  if (code == null || code === "") return null;
  const why = (reason ?? "").trim();
  if (code === "reported" && why) return why;
  if (!Object.prototype.hasOwnProperty.call(FAILURE_TEXTS, code)) return why ? `${code}: ${why}` : code;
  const base = FAILURE_TEXTS[code];
  return why && REASON_DETAIL_CODES.has(code) ? `${base.slice(0, -1)}: ${why}` : base;
}

// -- Status machine (spec 7.1) -----------------------------------------------

const STATUS_RANK: Record<string, number> = { queued: 0, running: 1, done: 2, partial: 2, failed: 2, skipped: 2 };

/** 0 queued, 1 running, 2 terminal; -1 for an unknown status. */
export function statusRank(s: string | null | undefined): number {
  return s != null && Object.prototype.hasOwnProperty.call(STATUS_RANK, s) ? STATUS_RANK[s] : -1;
}
export const isTerminal = (s: string | null | undefined): boolean => statusRank(s) === 2;

/** Forward-only (LA-U-015): a terminal run never moves; running -> running
 *  (a progress report) and running -> any terminal are allowed. The ingest
 *  UPDATE's WHERE only guards terminal statuses: rank order (no running ->
 *  queued) holds there only because validateIngest refuses `queued`. Engine
 *  UPDATEs carry their own rank guard: lastate.ts fromStatusesSql(to) lists,
 *  from this function, every status that may move to `to`. */
export function canMove(from: string, to: string): boolean {
  const a = statusRank(from);
  const b = statusRank(to);
  if (a < 0 || b < 0 || a === 2) return false;
  return b >= a;
}

/** Epoch ms of an ISO string, or null when absent / unparseable. */
export function isoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** "stalled" for a running run whose last heartbeat (or, without one, its
 *  start) is LA_STALL_MINUTES or more ago; otherwise the stored status. A
 *  running run with no readable time stays running. M2: an
 *  engine run still pulling LA_STALL_MINUTES after its pull began
 *  (`pull_since`, cursor_json.since) is stalled too, even with a fresh
 *  heartbeat (the engine stops pulling at LA_PULL_MAX_MINUTES). */
export function displayStatus(
  run: { status: string; heartbeat_at?: string | null; started_at?: string | null; pull_since?: string | null },
  now: Date,
): LaDisplayStatus {
  const status = run.status as LaStatus;
  if (status !== "running") return status;
  if (pullStalled(run.pull_since, now)) return "stalled";
  const last = isoMs(run.heartbeat_at) ?? isoMs(run.started_at);
  if (last == null) return "running";
  return now.getTime() - last >= LA_STALL_MINUTES * 60_000 ? "stalled" : "running";
}

// -- Count invariants (spec 5.3) ---------------------------------------------

/** false when reported counters contradict each other (LA-U-014). Every
 *  invariant that needs a null counter is skipped: null is never 0.
 *  `adopted` = verify_json.adopted of an engine run (task 25). */
export function countsConsistent(c: Partial<Record<LaCounter, number | null>>, adopted = 0): boolean {
  const v = (k: LaCounter): number | null => (typeof c[k] === "number" ? (c[k] as number) : null);
  const pulled = v("pulled"), out = v("filtered_out"), elig = v("eligible"), ver = v("verified");
  if (pulled != null && out != null && elig != null && pulled !== out + elig) return false;
  // Leads adopted from earlier runs (verify_json.adopted, ENG-INT-039) are
  // verified without being eligible in this run.
  if (elig != null && ver != null && ver - Math.max(0, adopted) > elig) return false;
  // Counters are >= 0, so the known part of the sum already exceeding
  // verified is a contradiction; a null part only skips its own term.
  const sent = [v("loaded"), v("skipped_existing"), v("load_failed")].filter((x): x is number => x != null);
  if (ver != null && sent.length > 0 && sent.reduce((a, b) => a + b, 0) > ver) return false;
  return true;
}

// -- Stock, technology slots, bounce (spec 4.2, AD-3, AD-7) ------------------

const NUM = new Intl.NumberFormat("en-US");
/** "4,200"; null -> the em dash shown for a missing counter. */
export const numText = (n: number | null | undefined): string => (typeof n === "number" ? NUM.format(n) : "—");

export type StockLevel = "empty" | "low" | "ok" | "unknown";
export interface StockView { stock_level: StockLevel; stale: boolean; unsent_text: string; unsent_capped: boolean }

/** Stock pill of one campaign (LA-U-016). `threshold` is the rule's
 *  min_unsent; null (no rule, all of Phase 1) never yields "low"
 *  (GAP-MON-1). Stale = synced more than LA_STOCK_STALE_MINUTES ago. */
export function stockView(
  c: { leads_left: number | null; leads_left_capped?: boolean | number | null; synced_at: string | null; threshold?: number | null },
  now: Date,
): StockView {
  const synced = isoMs(c.synced_at);
  const stale = synced != null && now.getTime() - synced > LA_STOCK_STALE_MINUTES * 60_000;
  const capped = Boolean(c.leads_left_capped) && c.leads_left != null;
  const left = c.leads_left;
  const unsent_text = left == null ? "—" : `${NUM.format(left)}${capped ? "+" : ""}`;
  let level: StockLevel;
  if (left == null || stale) level = "unknown";
  else if (left <= 0) level = "empty";
  else if (!capped && c.threshold != null && left < c.threshold) level = "low";
  else level = "ok";
  return { stock_level: level, stale, unsent_text, unsent_capped: capped };
}

export type SlotLevel = "ok" | "warn" | "full";
/** The tech-slot limit: a positive-integer sdr_settings override
 *  (lead_automation.bw_tech_limit), else LA_TECH_SLOT_LIMIT. */
export function techSlotLimit(setting: string | number | null | undefined): number {
  const n = typeof setting === "number" ? setting : Number(String(setting ?? "").trim());
  return Number.isInteger(n) && n > 0 && String(setting ?? "").trim() !== "" ? n : LA_TECH_SLOT_LIMIT;
}
/** warn at >= 80 % of the limit, full at >= 100 % (AD-7). */
export function techSlotView(used: number, limit: number = LA_TECH_SLOT_LIMIT): { level: SlotLevel; used_text: string } {
  const level: SlotLevel = used >= limit ? "full" : used * 100 >= limit * 80 ? "warn" : "ok";
  return { level, used_text: `${NUM.format(used)} / ${NUM.format(limit)}` };
}

export type BounceLevel = "ok" | "warn" | "dead" | "unknown";
export interface BounceView { bounce_window: "lifetime" | "24h"; bounce_pct: number | null; bounce_text: string; bounce_level: BounceLevel }
const pct1 = (num: number, den: number) => Math.round((num / den) * 1000) / 10;
/** Judged on the exact ratio, never on the rounded text (7.996 % is under 8). */
const overLimit = (num: number, den: number) => num * 100 >= LA_BOUNCE_DISABLE_PCT * den;

/** Phase 1 bounce column: lifetime bounced / contacted from
 *  sdr_cold_campaigns, labelled "lifetime"; bounce_pct stays null because
 *  only the 24h figure is judged (AD-3). At or over the limit -> warn. */
export function bounceLifetimeView(bounced: number | null, contacted: number | null): BounceView {
  if (bounced == null || !contacted || contacted <= 0) {
    return { bounce_window: "lifetime", bounce_pct: null, bounce_text: "—", bounce_level: "unknown" };
  }
  const p = pct1(bounced, contacted);
  return { bounce_window: "lifetime", bounce_pct: null, bounce_text: `${p.toFixed(1)}% lifetime`, bounce_level: overLimit(bounced, contacted) ? "warn" : "ok" };
}

/** Phase 2 bounce column from lg_la_bounce_24h: judged only from
 *  LA_BOUNCE_MIN_SENT_24H sends; at or over the limit -> dead (AD-2). */
export function bounce24hView(bounced: number | null, sent: number | null): BounceView {
  if (bounced == null || !sent || sent <= 0) {
    return { bounce_window: "24h", bounce_pct: null, bounce_text: "—", bounce_level: "unknown" };
  }
  const p = pct1(bounced, sent);
  const judged = sent >= LA_BOUNCE_MIN_SENT_24H;
  const level: BounceLevel = !judged ? "unknown" : overLimit(bounced, sent) ? "dead" : "ok";
  return { bounce_window: "24h", bounce_pct: p, bounce_text: `${p.toFixed(1)}% 24h`, bounce_level: level };
}

// -- Time texts (spec 4.3 started_text / duration_text) ----------------------

const PT_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
});
function ptParts(ms: number): Record<string, string> {
  const p: Record<string, string> = {};
  for (const x of PT_FMT.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = x.value;
  return p;
}

/** "Dec 3, 6:05 PM PT"; null for a missing / unreadable time. */
export function ptDateTimeText(iso: string | null | undefined): string | null {
  const t = isoMs(iso);
  if (t == null) return null;
  const p = ptParts(t);
  return `${p.month} ${p.day}, ${p.hour}:${p.minute} ${p.dayPeriod.toUpperCase()} PT`;
}
/** "6:05:07 PM" (event timeline). */
export function ptClockText(iso: string | null | undefined): string | null {
  const t = isoMs(iso);
  if (t == null) return null;
  const p = ptParts(t);
  return `${p.hour}:${p.minute}:${p.second} ${p.dayPeriod.toUpperCase()}`;
}
/** "Dec 1" (technology first-used day, PT). */
export function ptDayText(iso: string | null | undefined): string | null {
  const t = isoMs(iso);
  if (t == null) return null;
  const p = ptParts(t);
  return `${p.month} ${p.day}`;
}

/** "8 s", "4 min 12 s", "2 h 41 min". Missing / unreadable ends, or an end
 *  before the start, -> the em dash (GAP-MON-7). */
export function durationText(startIso: string | null | undefined, endIso: string | null | undefined): string {
  const a = isoMs(startIso);
  const b = isoMs(endIso);
  if (a == null || b == null || b < a) return "—";
  const s = Math.floor((b - a) / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const min = Math.floor((s % 3600) / 60);
  return min ? `${Math.floor(s / 3600)} h ${min} min` : `${Math.floor(s / 3600)} h`;
}

/** "just now", "12 min ago", "3 h ago", "2 d ago"; null for no time. */
export function ageText(iso: string | null | undefined, now: Date): string | null {
  const t = isoMs(iso);
  if (t == null) return null;
  const min = Math.floor(Math.max(0, now.getTime() - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / (24 * 60))} d ago`;
}

/** "US, CA, GB" up to three codes, else "18 countries"; none -> null. */
export function countriesText(codes: readonly string[] | null | undefined): string | null {
  if (!codes || codes.length === 0) return null;
  return codes.length <= 3 ? codes.join(", ") : `${codes.length} countries`;
}

// -- Ingest body (spec 4.1) --------------------------------------------------

export const LA_RUN_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CAMPAIGN_ID_RE = /^[A-Za-z0-9-]{36}$/;
const REASON_KEY_RE = /^[a-z0-9_]{1,40}$/;
const FAILURE_CODE_RE = /^[a-z0-9_]{1,60}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
export const LA_REPORTER_MAX = 120;
export const LA_FAILURE_REASON_MAX = 500;
export const LA_CAMPAIGN_NAME_MAX = 200;
export const LA_TECH_MAX = 20;
export const LA_TECH_LEN_MAX = 80;
export const LA_COUNTRIES_MAX = 40;
export const LA_BREAKDOWN_MAX = 30;

/** A strict ISO-8601 instant normalised to toISOString(), or null. Calendar
 *  overflow (2026-02-30, 2026-13-40) and prose ("yesterday") are null, so
 *  the route uses its default instead of refusing the report (GAP-MON-7). */
export function parseIso(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = ISO_RE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  if (m[4] != null && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) return null;
  const t = Date.parse(v.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export interface LaIngest {
  run_key: string;
  status: Exclude<LaStatus, "queued">;
  origin: Exclude<LaOrigin, "engine">;
  reporter: string | null;
  stage: LaStage | null;
  campaign_id: string | null;
  campaign_name: string | null;
  workspace: string | null;
  brand: LaBrand | null;
  source: LaSource;
  technologies: string[];
  countries: string[];
  counts: LaCounts;
  /** Unordered reason -> count map as reported (null when not sent). */
  filter_breakdown: Record<string, number> | null;
  /** Optional, additive (task 8): ELV result -> count, and Instantly
   *  leads/add skip counters -> count. Same shape rules as filter_breakdown. */
  verify_breakdown: Record<string, number> | null;
  load_breakdown: Record<string, number> | null;
  failure_code: string | null;
  failure_reason: string | null;
  /** null = absent or malformed: the route applies the default. */
  started_at: string | null;
  finished_at: string | null;
}
export type LaIngestResult = { ok: true; run: LaIngest } | { ok: false; field: string };

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= LA_COUNT_MAX;
const absent = (v: unknown) => v === undefined || v === null;
const optText = (v: unknown, max: number): string | null | false => {
  if (absent(v)) return null;
  if (typeof v !== "string") return false;
  const t = v.trim();
  return t === "" ? null : t.length > max ? false : t;
};

/** Validate + normalise one ingest body. The first bad field, in the spec
 *  4.1 table order, is named (`counts.<name>` for a counter). Unknown keys
 *  are ignored. Never throws. */
export function validateIngest(body: unknown): LaIngestResult {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  const bad = (field: string): LaIngestResult => ({ ok: false, field });

  const key = b.run_key;
  if (typeof key !== "string" || !LA_RUN_KEY_RE.test(key) || key.startsWith("la_")) return bad("run_key");
  const status = b.status;
  if (typeof status !== "string" || !(LA_TERMINAL_STATUSES as readonly string[]).concat("running").includes(status)) return bad("status");
  const origin = absent(b.origin) ? "script" : b.origin;
  if (origin !== "script" && origin !== "agent") return bad("origin");
  const reporter = optText(b.reporter, LA_REPORTER_MAX);
  if (reporter === false) return bad("reporter");
  const stage = typeof b.stage === "string" && (LA_REPORTED_STAGES as readonly string[]).includes(b.stage)
    ? (b.stage as LaStage) : null;
  let campaign_id: string | null = null;
  if (!absent(b.campaign_id)) {
    if (typeof b.campaign_id !== "string" || !CAMPAIGN_ID_RE.test(b.campaign_id.trim())) return bad("campaign_id");
    campaign_id = b.campaign_id.trim();
  }
  const nameRaw = absent(b.campaign_name) ? null : typeof b.campaign_name === "string" ? b.campaign_name.trim() : false;
  if (nameRaw === false) return bad("campaign_name");
  const campaign_name = nameRaw ? Array.from(nameRaw).slice(0, LA_CAMPAIGN_NAME_MAX).join("") : null;
  const workspace = optText(b.workspace, 40);
  if (workspace === false || (workspace != null && !/^[a-z0-9_-]+$/i.test(workspace))) return bad("workspace");
  let brand: LaBrand | null = null;
  if (!absent(b.brand)) {
    if (typeof b.brand !== "string" || !(LA_BRANDS as readonly string[]).includes(b.brand)) return bad("brand");
    brand = b.brand as LaBrand;
  }
  const source = absent(b.source) ? "other" : b.source;
  if (typeof source !== "string" || !(LA_SOURCES as readonly string[]).includes(source)) return bad("source");

  const technologies: string[] = [];
  if (!absent(b.technologies)) {
    if (!Array.isArray(b.technologies) || b.technologies.length > LA_TECH_MAX) return bad("technologies");
    for (const t of b.technologies) {
      if (typeof t !== "string" || t.trim() === "" || t.trim().length > LA_TECH_LEN_MAX) return bad("technologies");
      if (!technologies.includes(t.trim())) technologies.push(t.trim());
    }
  }
  const countries: string[] = [];
  if (!absent(b.countries)) {
    if (!Array.isArray(b.countries) || b.countries.length > LA_COUNTRIES_MAX) return bad("countries");
    for (const c of b.countries) {
      if (typeof c !== "string" || !COUNTRY_RE.test(c.trim())) return bad("countries");
      const up = c.trim().toUpperCase();
      if (!countries.includes(up)) countries.push(up);
    }
  }
  return validateRest(b, {
    run_key: key, status: status as LaIngest["status"], origin, reporter, stage,
    campaign_id, campaign_name, workspace, brand, source: source as LaSource, technologies, countries,
  });
}

/** `{reason: count}` with <= LA_BREAKDOWN_MAX pairs: map, null (absent) or
 *  false (malformed). */
function breakdownMap(v: unknown): Record<string, number> | null | false {
  if (absent(v)) return null;
  if (typeof v !== "object" || Array.isArray(v)) return false;
  const pairs = Object.entries(v as Record<string, unknown>);
  if (pairs.length > LA_BREAKDOWN_MAX) return false;
  const out: Record<string, number> = {};
  for (const [r, n] of pairs) {
    if (!REASON_KEY_RE.test(r) || !isCount(n)) return false;
    out[r] = n;
  }
  return out;
}

type LaIngestHead = Omit<LaIngest, "counts" | "filter_breakdown" | "verify_breakdown" | "load_breakdown" | "failure_code" | "failure_reason" | "started_at" | "finished_at">;

function validateRest(b: Record<string, unknown>, head: LaIngestHead): LaIngestResult {
  const bad = (field: string): LaIngestResult => ({ ok: false, field });
  const counts = Object.fromEntries(LA_COUNTERS.map((k) => [k, null])) as LaCounts;
  if (!absent(b.counts)) {
    if (typeof b.counts !== "object" || Array.isArray(b.counts)) return bad("counts");
    const c = b.counts as Record<string, unknown>;
    for (const k of LA_COUNTERS) {
      if (absent(c[k])) continue;
      if (!isCount(c[k])) return bad(`counts.${k}`);
      counts[k] = c[k] as number;
    }
  }
  const fb = breakdownMap(b.filter_breakdown);
  if (fb === false) return bad("filter_breakdown");
  const vb = breakdownMap(b.verify_breakdown);
  if (vb === false) return bad("verify_breakdown");
  const lb = breakdownMap(b.load_breakdown);
  if (lb === false) return bad("load_breakdown");
  let failure_code: string | null = null;
  if (!absent(b.failure_code)) {
    if (typeof b.failure_code !== "string" || !FAILURE_CODE_RE.test(b.failure_code)) return bad("failure_code");
    failure_code = b.failure_code;
  }
  if (failure_code == null && head.status === "failed") failure_code = "reported";
  let failure_reason: string | null = null;
  if (!absent(b.failure_reason)) {
    if (typeof b.failure_reason !== "string") return bad("failure_reason");
    const t = b.failure_reason.trim();
    // Redact before the cap so a cut can never expose half a secret.
    const r = redactSecrets(t).trim();
    failure_reason = r === "" ? null : Array.from(r).slice(0, LA_FAILURE_REASON_MAX).join("");
  }
  return {
    ok: true,
    run: {
      ...head, counts, filter_breakdown: fb, verify_breakdown: vb, load_breakdown: lb, failure_code, failure_reason,
      started_at: parseIso(b.started_at), finished_at: parseIso(b.finished_at),
    },
  };
}

/** Strip URLs and credential-looking values (key=, token=, secret=,
 *  password=, Authorization, Bearer ...) from reporter free text before it
 *  is stored or sent to Slack. Same rules as la_report.py `_la_redact`, so
 *  loaders that do not use the reference reporter are covered too. */
export function redactSecrets(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\bbearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /\b(api[_-]?key|key|token|secret|password|passwd|auth|authorization|bearer)\b(["']?\s*[:=]\s*|\s+)["']?[^\s&"',;]+/gi,
      "$1=<redacted>",
    );
}

/** Reporter clocks are not trusted: a started_at more than
 *  LA_STARTED_PAST_MAX_MS in the past or LA_STARTED_FUTURE_MAX_MS in the
 *  future (or absent) becomes the receipt time. Retention and the run-log
 *  window key on started_at, so a bad value would hide or pin a run. */
export const LA_STARTED_PAST_MAX_MS = 24 * 3_600_000;
export const LA_STARTED_FUTURE_MAX_MS = 5 * 60_000;
export function clampStartedAt(iso: string | null | undefined, now: Date): string {
  const t = isoMs(iso);
  const n = now.getTime();
  if (t == null || t < n - LA_STARTED_PAST_MAX_MS || t > n + LA_STARTED_FUTURE_MAX_MS) return now.toISOString();
  return new Date(t).toISOString();
}

/** Breakdown rows for the run detail: largest first, ties by reason, each
 *  with its label (spec 4.4). */
export function breakdownRows(fb: Record<string, number> | null | undefined): { reason: string; label: string; count: number }[] {
  return Object.entries(fb ?? {})
    .filter(([, n]) => typeof n === "number")
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([reason, count]) => ({ reason, label: filterReasonLabel(reason), count }));
}

// -- Slack texts (spec 6.4, mockup F, AD-12) ---------------------------------

export interface LaSlackRun {
  id: number;
  origin: string;
  reporter?: string | null;
  /** Engine runs: the rule's name, shown quoted. */
  rule_name?: string | null;
  campaign_name: string | null;
  stage: string | null;
  failure_code: string | null;
  failure_reason?: string | null;
  counts: Partial<Record<LaCounter, number | null>>;
}

/** The base URL without trailing slashes, or null when unset / blank. */
function baseUrl(appBaseUrl: string | null | undefined): string | null {
  const b = (appBaseUrl ?? "").trim().replace(/\/+$/, "");
  return b === "" ? null : b;
}
/** slackEscape() stops <!channel>-style injection, but `*bold*`, `_it_`,
 *  `~strike~` and backticks in free text would still render as formatting.
 *  Swap those markers for look-alikes so names and reasons show verbatim. */
const MRKDWN_LOOKALIKE: Record<string, string> = { "*": "\u2217", _: "\u02CD", "~": "\u223C", "`": "\u02CB" };
export function laSlackEscape(value: string | null | undefined): string {
  // An underscore inside a word (snake_case codes) cannot open italics: keep it.
  return slackEscape(value).replace(/[*~`]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, (c) => MRKDWN_LOOKALIKE[c]);
}
const campaignOf = (name: string | null | undefined) => laSlackEscape(name) || "Unknown campaign";

function runSlackLines(head: string, run: LaSlackRun, appBaseUrl: string | null | undefined): string {
  const who = run.origin === "engine"
    ? `Outbound Deck${run.rule_name ? ` rule “${laSlackEscape(run.rule_name)}”` : ""}`
    : `${originLabel(run.origin) ?? "Loader"}${run.reporter ? ` ${laSlackEscape(run.reporter)}` : ""}`;
  const stage = run.stage ? ` · stage: ${slackEscape(stageLabel(run.stage))}` : "";
  const text = failureText(run.failure_code, run.failure_reason) ?? "No reason was given.";
  const code = run.failure_code ? ` (${slackEscape(run.failure_code)})` : "";
  const c = run.counts;
  const lines = [
    `${head} — ${campaignOf(run.campaign_name)}`,
    `Run #${run.id} · ${who}${stage}`,
    `Reason: ${laSlackEscape(text)}${code}`,
    `Pulled ${numText(c.pulled)} · Filtered out ${numText(c.filtered_out)} · Verified ${numText(c.verified)} · Loaded ${numText(c.loaded)}`,
  ];
  const base = baseUrl(appBaseUrl);
  if (base) lines.push(`${base}/lead-automation?run=${run.id}`);
  return lines.join("\n");
}

/** A run that ended failed (reporter_silent included). */
export const failSlackText = (run: LaSlackRun, appBaseUrl?: string | null): string =>
  runSlackLines(":x: *Lead load failed*", run, appBaseUrl);
/** A run that ended partial with a failure_code. */
export const partialSlackText = (run: LaSlackRun, appBaseUrl?: string | null): string =>
  runSlackLines(":warning: *Lead load partly failed*", run, appBaseUrl);

/** Alert only for failed, or partial with a failure code (spec 6.4). */
export const alertWanted = (status: string, failureCode: string | null | undefined): boolean =>
  status === "failed" || (status === "partial" && !!failureCode);

export type LaDisableCause =
  | { kind: "bounce"; pct: number }
  | { kind: "auto_paused"; status_text: string }
  | { kind: "failures"; count: number; code: string | null };

/** Phase 2: a rule auto-disabled (spec 6.4 second block). */
export function autoDisableSlackText(
  a: { rule_name: string; campaign_name: string | null; cause: LaDisableCause },
  appBaseUrl?: string | null,
): string {
  const c = a.cause;
  const why = c.kind === "bounce"
    ? `bounce rate ${c.pct.toFixed(1)}% (limit ${LA_BOUNCE_DISABLE_PCT}%)`
    : c.kind === "auto_paused"
      ? `Instantly auto-paused the campaign (${laSlackEscape(c.status_text)})`
      : `${c.count} failed runs in a row${c.code ? ` (last: ${slackEscape(c.code)})` : ""}`;
  const lines = [
    `:octagonal_sign: *Lead rule auto-disabled* — ${laSlackEscape(a.rule_name)}`,
    `Campaign ${campaignOf(a.campaign_name)}: ${why}.`,
    "The rule will not run again until an admin re-enables it.",
  ];
  const base = baseUrl(appBaseUrl);
  if (base) lines.push(`${base}/lead-automation`);
  return lines.join("\n");
}

// -- Technology-slot period + campaign brand (task 3, reused by task 5) ------

/** The BuiltWith allowance period that contains `now` (UTC dates), renewing
 *  on `day` of each month (sdr_settings lead_automation.bw_period_day, 1..28;
 *  anything else -> 1). period_end is the last day before the next renewal. */
export function techPeriod(now: Date, day: string | number | null | undefined): { period_start: string; period_end: string } {
  const n = typeof day === "number" ? day : Number(String(day ?? "").trim() || NaN);
  const d = Number.isInteger(n) && n >= 1 && n <= 28 ? n : 1;
  let y = now.getUTCFullYear(), m = now.getUTCMonth();
  if (now.getUTCDate() < d) { m -= 1; if (m < 0) { m = 11; y -= 1; } }
  const start = new Date(Date.UTC(y, m, d));
  const end = new Date(Date.UTC(y, m + 1, d - 1));
  return { period_start: start.toISOString().slice(0, 10), period_end: end.toISOString().slice(0, 10) };
}

/** sdr_cold_campaigns.brand ("CloudPeak" | "Inlume" | "Pelican", from the
 *  campaign name) -> the run vocabulary; unknown -> null. */
export function laBrandOf(coldBrand: string | null | undefined): LaBrand | null {
  const b = (coldBrand ?? "").trim().toLowerCase();
  const v = b === "pelican" ? "pelicaniq" : b;
  return (LA_BRANDS as readonly string[]).includes(v) ? (v as LaBrand) : null;
}

// -- Read API helpers (task 5: GET /api/lead-automation[/runs[/:id]]) --------

/** Run-list status filter values (spec 4.3); `problems` = failed + partial + stalled. */
export const LA_RUN_FILTER_STATUSES = ["running", "stalled", "done", "partial", "failed", "skipped", "problems"] as const;
/** Tile / run-list windows in days; anything else falls back to the default. */
export const LA_WINDOW_DAYS = [1, 7, 30] as const;

/** Window labels for the page: the tile suffix and the period selector. */
export function windowText(days: number): string {
  return days === 1 ? "24 h" : `${days} days`;
}
export const windowOptions = () =>
  LA_WINDOW_DAYS.map((d) => ({ days: d, label: d === 1 ? "Last 24 hours" : `Last ${d} days` }));

/** The sentence under a Stalled pill. Only external runs are failed by the
 *  sweep after LA_SILENT_FAIL_HOURS, so only they get that warning. */
/** A pull that began LA_STALL_MINUTES or more ago (M2). */
export function pullStalled(pullSince: string | null | undefined, now: Date): boolean {
  const t = isoMs(pullSince);
  return t != null && now.getTime() - t >= LA_STALL_MINUTES * 60_000;
}

export function stalledNote(
  origin: string | null | undefined, lastSeenIso: string | null | undefined, now: Date, pullSince?: string | null,
): string {
  if (pullStalled(pullSince, now)) {
    return `Pulling from BuiltWith for ${durationText(pullSince, now.toISOString())}. `
      + `The engine moves on with what it has after ${LA_PULL_MAX_MINUTES} minutes.`;
  }
  const quiet = durationText(lastSeenIso, now.toISOString());
  if (origin === "engine") return `No progress for ${quiet}.`;
  return `No report from the loader for ${quiet}. It will be marked failed after ${LA_SILENT_FAIL_HOURS} h.`;
}

/** Stalled tile sub-line from the oldest stalled run's last sign of life. */
export function stalledTileText(lastSeenIso: string | null | undefined, now: Date): string | null {
  return isoMs(lastSeenIso) == null ? null : `no report for ${durationText(lastSeenIso, now.toISOString())}`;
}

/** "Dec 1 – Dec 31" for a technology period (UTC calendar dates, end inclusive). */
export function periodText(startDay: string, endDay: string): string {
  const day = (d: string) => {
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(d);
    return m ? `${MONTH_SHORT[Number(m[1]) - 1]} ${Number(m[2])}` : d;
  };
  return `${day(startDay)} – ${day(endDay)}`;
}
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Stock runway: "<1 day", "1 day", "12 days"; unknown stock or no send
 *  pace -> the em dash. perDay = new leads contacted per day (7-day mean). */
export function daysLeftText(left: number | null, perDay: number | null): string {
  if (left == null || perDay == null || !(perDay > 0)) return "—";
  const d = left / perDay;
  if (d < 1) return "<1 day";
  const n = Math.floor(d);
  return n === 1 ? "1 day" : `${NUM.format(n)} days`;
}

/** verify_json {result: count} -> rows, largest first, ties by result. */
export function verifyRows(v: Record<string, number> | null | undefined): { result: string; count: number }[] {
  return breakdownRows(v).map(({ reason, count }) => ({ result: reason, count }));
}

const COUNT_WORDS: Record<LaCounter, string> = {
  pulled: "pulled", filtered_out: "filtered out", eligible: "eligible", verified: "verified",
  loaded: "loaded", skipped_existing: "already in the workspace", load_failed: "failed to load",
};
/** "4,200 pulled, 1,290 eligible." from the non-null counters; none -> "". */
export function countsSentence(c: Partial<Record<string, unknown>> | null | undefined): string {
  const parts = LA_COUNTERS.filter((k) => typeof c?.[k] === "number").map((k) => `${NUM.format(c![k] as number)} ${COUNT_WORDS[k]}`);
  return parts.length ? `${parts.join(", ")}.` : "";
}

/** One timeline line (spec 4.4 events[].text) from an lg_la_run_events row.
 *  detail_json shapes: created/reported/finished {reporter?, status, stage,
 *  counts, failure_code?}; alert {result, http, attempts}; Phase 2
 *  stage/retry {text?, code?}. Unknown shapes never throw. */
export function eventText(kind: string, detail: Record<string, unknown> | null | undefined): string {
  const d = detail ?? {};
  const str = (k: string) => (typeof d[k] === "string" && d[k] !== "" ? (d[k] as string) : null);
  const counts = (d.counts ?? null) as Record<string, unknown> | null;
  const join = (...xs: (string | null)[]) => xs.filter((x) => x).join(" ");
  if (kind === "created" && d.origin === "engine") {
    // Engine runs (task 18): queued by Run now or by the stock check, never
    // "reported". detail {origin, trigger, by?, stock?, min_unsent?}.
    if (d.trigger === "manual") return `Run queued by ${str("by") ?? "an admin"} (Run now).`;
    const stock = typeof d.stock === "number" ? numText(d.stock) : null;
    const min = typeof d.min_unsent === "number" ? numText(d.min_unsent) : null;
    return stock && min
      ? `Run queued: ${stock} unsent leads, below the rule's minimum of ${min}.`
      : "Run queued: unsent stock below the rule's minimum.";
  }
  if (kind === "created") {
    const who = str("reporter");
    return join(`Run reported${who ? ` by ${who}` : ""}.`, countsSentence(counts));
  }
  if (kind === "reported") return countsSentence(counts) || "Progress reported.";
  if (kind === "finished") {
    const status = str("status");
    const code = str("failure_code");
    const head = `${statusLabel(status) ?? "Finished"}${code ? `: ${failureText(code)}` : "."}`;
    return join(head, countsSentence(counts));
  }
  if (kind === "alert") {
    const result = str("result");
    const http = typeof d.http === "number" ? ` (HTTP ${d.http})` : "";
    if (result === "sent") return "Slack alert sent.";
    if (result === "unconfigured") return "No Slack webhook is set: the alert was not sent.";
    if (result === "dead") return `Slack alert gave up${http}.`;
    return `Slack alert failed${http}: will retry.`;
  }
  if (kind === "stage") return str("text") ?? `${stageLabel(str("stage")) ?? "Next stage"} started.`;
  if (kind === "retry") return str("text") ?? (str("code") ? `Retrying: ${failureText(str("code"))}` : "Retrying.");
  return str("text") ?? kind;
}

// -- Run detail labels (task 7, mockup E) ------------------------------------

/** EmailListVerify results (spec 6.2 rule 13: strict `ok` only). */
export const VERIFY_RESULT_LABELS: Record<string, string> = {
  ok: "ok — loaded or ready",
  ok_for_all: "ok_for_all (catch-all) — not loaded",
  email_disabled: "Disabled",
  invalid: "Invalid",
  unknown: "Unknown",
  error: "Unreadable result",
  microsoft_mx: "Microsoft-hosted inbox",
  // Engine verifying stage (task 20): checks before ELV, and leftovers.
  mx_unknown: "Email host unknown",
  non_english_site: "Website not in English",
  language_unknown: "Website language unknown",
  not_sent: "Not sent to EmailListVerify",
  // Task 25 (ENG-INT-039): verified by an earlier run of the rule, taken over.
  adopted: "Adopted from an earlier run (already verified)",
};
export const verifyResultLabel = (r: string) => lookup(VERIFY_RESULT_LABELS, r) ?? r;

/** Instantly leads/add skip counters (load_json): row label, short phrase. */
const LOAD_LABELS: Record<string, [string, string]> = {
  skipped_count: ["Already in the workspace (skipped by Instantly)", "already in the workspace"],
  duplicated_leads: ["Already in the workspace (duplicate lead)", "duplicates"],
  in_blocklist: ["On the Instantly block list", "on block list"],
  invalid_email_count: ["Invalid email address", "invalid"],
  duplicate_email_count: ["Same email twice in the upload", "repeated in the upload"],
  load_failed: ["Refused by Instantly (chunk failed)", "refused"],
};

/** load_json -> labelled rows, largest first (zeros dropped). */
export function loadRows(v: Record<string, number> | null | undefined): { key: string; label: string; count: number }[] {
  return breakdownRows(v).filter((r) => r.count > 0)
    .map(({ reason, count }) => ({ key: reason, label: LOAD_LABELS[reason]?.[0] ?? reason, count }));
}

/** "31 duplicates · 9 on block list · 4 invalid"; nothing skipped -> null. */
export function loadText(v: Record<string, number> | null | undefined): string | null {
  const parts = loadRows(v).map((r) => `${NUM.format(r.count)} ${LOAD_LABELS[r.key]?.[1] ?? r.key}`);
  return parts.length ? parts.join(" · ") : null;
}

/** Details "Origin": "Outbound Deck (automation engine)" or "Script · lg_refill.py". */
export function originText(origin: string | null | undefined, reporter: string | null | undefined): string {
  if (origin === "engine") return "Outbound Deck (automation engine)";
  return [originLabel(origin), reporter].filter((x) => x).join(" · ") || "—";
}

// ============================================================================
// Phase 2 lead rules (task 12: spec 6.2 + AD-2/4/5/6/11). Pure: no D1, no
// network. The engine (tasks 18-21) feeds D1 answers in as predicates.
// ============================================================================

// -- Brand (spec 1 brand vocabulary, LA-U-001) --------------------------------

/** Customizer profile per brand: the key of lacategories' REQUIRED_VARS. */
export const LA_BRAND_PROFILE: Record<LaBrand, "westpeak" | "inlume" | "plq"> = {
  cloudpeak: "westpeak", inlume: "inlume", pelicaniq: "plq",
};
/** Brands whose leads are dropped on a Microsoft-hosted (or unknown) MX. */
const MX_BRANDS: ReadonlySet<LaBrand> = new Set<LaBrand>(["cloudpeak", "pelicaniq"]);
/** Brands with the low-fit business-type gate. */
const LOW_FIT_BRANDS: ReadonlySet<LaBrand> = new Set<LaBrand>(["cloudpeak"]);

/** "LEGACY · CloudPeak · BuiltWith" -> {brand, profile}; a NEW campaign, an
 *  unparseable name or any other brand (Bryt, SalesCanyon) -> null. The
 *  workspace is NOT derived here: it comes from the campaign row (AD-11). */
export function laBrandFromCampaign(name: string | null | undefined): { brand: LaBrand; profile: string } | null {
  const p = parseColdName(name ?? "");
  if (!p || p.family !== "LEGACY") return null;
  const brand = laBrandOf(p.brand);
  return brand ? { brand, profile: LA_BRAND_PROFILE[brand] } : null;
}

// -- Countries (LA-U-002/003, AD-6) ---------------------------------------------

const DEMO_SET: ReadonlySet<string> = new Set<string>(LA_DEMO_COUNTRIES);
const ENGLISH_SET: ReadonlySet<string> = new Set<string>(LA_ENGLISH_COUNTRIES);

/** A rule country ("gb", "US") -> its ISO code when it is a demo country,
 *  else null. "UK" is accepted as GB. */
export function demoCountry(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const c = code.trim().toUpperCase();
  const iso = c === "UK" ? "GB" : c;
  return DEMO_SET.has(iso) ? iso : null;
}
/** Outbound: the country BuiltWith expects (GB -> UK); non-demo -> null. */
export function toBuiltWithCountry(code: unknown): string | null {
  const iso = demoCountry(code);
  return iso === "GB" ? "UK" : iso;
}
/** Inbound: a BuiltWith country (UK -> GB) as an upper-case ISO code, or
 *  null when blank / not two letters. Not limited to demo countries. */
export function fromBuiltWithCountry(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return null;
  return c === "UK" ? "GB" : c;
}

/** Only the demo countries' ccTLDs (plus .uk) imply a country: vanity
 *  ccTLDs (.io, .co, .ai, .me ...) say nothing about where a shop is. */
function countryFromTld(domain: string): string | null {
  const tld = domain.slice(domain.lastIndexOf(".") + 1).toUpperCase();
  if (tld === "UK") return "GB";
  return tld.length === 2 && DEMO_SET.has(tld) ? tld : null;
}

/** Lead country: the record's top-level BuiltWith Country (AD-6, never
 *  META.Country), else the site's ccTLD, else null (country_unknown). */
export function leadCountry(rec: { domain: string; country_raw?: string | null }): string | null {
  return fromBuiltWithCountry(rec.country_raw) ?? (rec.domain ? countryFromTld(rec.domain) : null);
}

// -- Domains and addresses (LA-U-004/005) -------------------------------------

const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9.-]{4,253})$/;

/** "https://www.Acme.com:443/shop" -> "acme.com"; unusable -> "". */
export function normDomain(v: unknown): string {
  if (typeof v !== "string") return "";
  const h = v.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0]
    .replace(/:\d+$/, "").replace(/\.$/, "").replace(/^www\./, "");
  return HOST_RE.test(h) ? h : "";
}
/** A lower-cased, syntactically usable address, or "". */
export function normEmail(v: unknown): string {
  if (typeof v !== "string") return "";
  const e = v.trim().toLowerCase().replace(/^mailto:/, "");
  const m = EMAIL_RE.exec(e);
  return m && HOST_RE.test(m[1]) ? e : "";
}
const emailDomain = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** The address's domain equals the site domain or is a sub-domain of it
 *  (mail.acme.com on acme.com yes, notacme.com no). */
export function onOwnDomain(email: string, siteDomain: string): boolean {
  const d = emailDomain(email);
  return !!siteDomain && (d === siteDomain || d.endsWith(`.${siteDomain}`));
}
/** The free-mail list is czcore's PERSONAL_DOMAIN, the same object (LA-U-004). */
export const LA_FREE_MAIL_RE: RegExp = PERSONAL_DOMAIN;
/** A free-mail address. An address on the site's own domain never is, so a
 *  mail.acme.com sub-domain is not mistaken for the "mail." provider. */
export function isFreeMail(email: string, siteDomain = ""): boolean {
  if (siteDomain && onOwnDomain(email, siteDomain)) return false;
  return LA_FREE_MAIL_RE.test(emailDomain(email));
}

// -- BuiltWith row mapping (spec 6.1 as amended by AD-6) ----------------------

export interface LaContact { email: string; name: string; first_name: string; title: string }
/** One BuiltWith list result, normalised. `country_raw` is the top-level
 *  Country as sent (UK, not GB); leadCountry() maps it. */
export interface LaBwRecord {
  domain: string; country_raw: string; company: string; vertical: string; city: string; contacts: LaContact[];
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const txt = (v: unknown, max = 200): string =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
const pick = (o: Record<string, unknown>, keys: string[], max?: number): string => {
  for (const k of keys) { const s = txt(o[k], max); if (s) return s; }
  return "";
};
const FIRST_NAME_RE = /^\p{L}[\p{L}'’-]{0,39}$/u;
/** A person's first name: the given FirstName, else the first word of the
 *  full name when it looks like a name. Never guessed from the address (AD-4). */
function firstNameOf(given: string, full: string): string {
  const cand = given || full.split(" ")[0] || "";
  return FIRST_NAME_RE.test(cand) ? cand : "";
}
function contactOf(v: unknown): LaContact | null {
  const o = typeof v === "string" ? { Email: v } : obj(v);
  const email = normEmail(pick(o, ["Email", "email", "Address", "address", "Value", "value"], 320));
  if (!email) return null;
  const name = pick(o, ["Name", "name", "FullName", "full_name"], 120);
  const title = pick(o, ["Title", "title", "Position", "position", "Type", "type", "Role", "role"], 120);
  return { email, name, first_name: firstNameOf(pick(o, ["FirstName", "first_name", "firstName"], 60), name), title };
}
/** "acme-shop.co.uk" -> "Acme Shop" (spec 6.1 company fallback). */
function companyFromDomain(domain: string): string {
  return domain.split(".")[0].split("-").filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** One BuiltWith `Results[]` row -> a normalised record. Tolerant: extra
 *  META keys are ignored; META.Emails[] may hold strings or objects;
 *  META.Names[] (when present) adds named contacts. The same address seen
 *  twice keeps the richer entry. Never throws. */
export function bwRecord(row: unknown): LaBwRecord {
  const r = obj(row);
  const meta = obj(r.META);
  const domain = normDomain(r.D);
  const byEmail = new Map<string, LaContact>();
  const lists = [meta.Emails, meta.Names, meta.Contacts].filter(Array.isArray) as unknown[][];
  for (const list of lists) {
    for (const item of list.slice(0, 200)) {
      const c = contactOf(item);
      if (!c) continue;
      const had = byEmail.get(c.email);
      byEmail.set(c.email, had ? {
        email: c.email, name: had.name || c.name, first_name: had.first_name || c.first_name, title: had.title || c.title,
      } : c);
    }
  }
  return {
    domain,
    country_raw: txt(r.Country, 10),
    company: txt(meta.CompanyName) || (domain ? companyFromDomain(domain) : ""),
    vertical: txt(meta.Vertical, 120),
    city: txt(meta.City, 120),
    contacts: [...byEmail.values()],
  };
}

// -- Contact selection (spec 6.2, LA-U-006, AD-4) -----------------------------

const OWNER_TITLE_RE = /\b(owner|co-?owner|founder|co-?founder|ceo|cto|cfo|coo|cmo|cro|cio|chief|president|director|managing\s+director|principal|partner|proprietor)\b/i;
const ROLE_LOCALS: ReadonlySet<string> = new Set([
  "info", "sales", "hello", "hi", "contact", "contactus", "support", "help", "admin", "office", "team",
  "enquiries", "enquiry", "inquiries", "inquiry", "mail", "email", "service", "customerservice", "customercare",
  "care", "cs", "billing", "accounts", "accounting", "finance", "marketing", "hr", "jobs", "careers", "press",
  "media", "webmaster", "web", "noreply", "no-reply", "orders", "order", "shop", "store", "booking", "bookings",
  "reservations", "reception", "general", "hola", "bonjour", "kontakt",
]);
/** info@, sales@, hello@ ... (also info.uk@, sales-team@ by the first part). */
export function isRoleAddress(email: string): boolean {
  const local = email.slice(0, email.lastIndexOf("@"));
  return ROLE_LOCALS.has(local) || ROLE_LOCALS.has(local.split(/[.+_-]/)[0]);
}
function contactRank(c: LaContact): number {
  if (c.first_name && OWNER_TITLE_RE.test(c.title)) return 0;
  if (c.first_name) return 1;
  return isRoleAddress(c.email) ? 3 : 2;
}
/** The one contact for a domain: owner-titled named person > named person
 *  > personal address > role address; ties alphabetical by address, so a
 *  re-pull (any input order) picks the same contact. Only on-domain,
 *  non-free-mail addresses qualify. None -> null. */
export function selectContact(contacts: readonly LaContact[], siteDomain: string): LaContact | null {
  const ok = contacts.filter((c) => onOwnDomain(c.email, siteDomain) && !isFreeMail(c.email, siteDomain));
  ok.sort((a, b) => contactRank(a) - contactRank(b) || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
  return ok[0] ?? null;
}

// -- Category table and low-fit gate (LA-U-008/009; data: lacategories.ts) ----

/** One brand's rows: vertical (any case / spacing) -> copy variables. */
export type LaCategoryRows = Readonly<Record<string, Readonly<Record<string, string>>>>;
/** "  Home &  Garden " -> "home & garden" (the match key of both sides). */
export const normVertical = (v: unknown): string =>
  typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase() : "";

/** The brand's variables for a vertical, verbatim (a copy), or null for a
 *  blank / unknown vertical (unmapped_category). */
export function categoryVars(rows: LaCategoryRows | null | undefined, vertical: unknown): Record<string, string> | null {
  const key = normVertical(vertical);
  if (!key || !rows) return null;
  for (const [k, vars] of Object.entries(rows)) if (normVertical(k) === key) return { ...vars };
  return null;
}
/** Name rules for one brand (lacategories LA_NAME_RULES): vertical -> an
 *  ordered list checked against "company + domain label". The first match
 *  wins: vars = use that row instead, null = drop (low_fit). A vertical with
 *  rules and no match is dropped too; a vertical without rules keeps its row. */
export interface LaNameRule { rx: RegExp; vars: Readonly<Record<string, string>> | null }
export type LaNameRules = Readonly<Record<string, readonly LaNameRule[]>>;
export function nameVars(rules: LaNameRules | null | undefined, vertical: unknown, company: string, domain: string,
  base: Record<string, string>): Record<string, string> | null {
  const key = normVertical(vertical);
  if (!rules || !key) return base;
  const list = Object.entries(rules).find(([k]) => normVertical(k) === key)?.[1];
  if (!list) return base;
  const text = `${company} ${domain.split(".")[0].replace(/-/g, " ")}`;
  for (const r of list) if (r.rx.test(text)) return r.vars ? { ...r.vars } : null;
  return null;
}
/** Low-fit gate: true only for a brand with the gate (CloudPeak) and a
 *  vertical on the low-fit list. */
export function isLowFit(brand: LaBrand, vertical: unknown, lowFit: readonly string[]): boolean {
  if (!LOW_FIT_BRANDS.has(brand)) return false;
  const key = normVertical(vertical);
  return !!key && lowFit.some((v) => normVertical(v) === key);
}

// -- Filter pipeline, rules 1-10 (spec 6.2, LA-U-012) -------------------------

/** Spec 6.2 order; a record is counted under the FIRST rule it fails. */
export const LA_FILTER_ORDER = [
  "no_domain", "country", "no_email", "free_mail", "off_domain_email", "no_first_name",
  "unmapped_category", "low_fit", "blocklisted", "duplicate_domain",
] as const;
/** Rules 1-10 (filtering) + country_unknown (rule 2's variant). */
export type LaFilterReason = (typeof LA_FILTER_ORDER)[number] | "country_unknown";

export interface LaFilterCtx {
  brand: LaBrand;
  /** Rule countries (ISO, GB not UK) and the AD-4 flag (default false). */
  rule: { countries: readonly string[]; require_first_name?: boolean | null };
  /** This brand's category rows and the low-fit list (lacategories). */
  categories: LaCategoryRows | null | undefined;
  low_fit: readonly string[];
  /** Company-name rules (Inlume practice gate); absent = none. */
  name_rules?: LaNameRules | null;
  /** lg_blocklist (client / DNC) hit for the domain or the chosen address. */
  isBlocklisted?: (domain: string, email: string) => boolean;
  /** Domain live in lg_la_leads for the workspace or uploaded in lg_cz_rows. */
  isDuplicate?: (domain: string) => boolean;
}
export interface LaCandidate {
  domain: string; email: string; first_name: string; company: string; website: string;
  country: string; vertical: string; city: string; vars: Record<string, string>;
}
export type LaFilterResult = { ok: true; lead: LaCandidate } | { ok: false; reason: LaFilterReason };

/** One record through rules 1-10. `seen` = domains already kept earlier
 *  in this run (rule 10, in-run). Hooks absent = no hit. */
export function filterRecord(rec: LaBwRecord, ctx: LaFilterCtx, seen?: ReadonlySet<string>): LaFilterResult {
  const no = (reason: LaFilterReason): LaFilterResult => ({ ok: false, reason });
  const domain = normDomain(rec.domain);
  if (!domain) return no("no_domain");
  const country = leadCountry({ domain, country_raw: rec.country_raw });
  if (!country) return no("country_unknown");
  if (!ctx.rule.countries.includes(country)) return no("country");
  const contacts = rec.contacts.filter((c) => normEmail(c.email) === c.email && c.email);
  if (contacts.length === 0) return no("no_email");
  if (contacts.every((c) => isFreeMail(c.email, domain))) return no("free_mail");
  const contact = selectContact(contacts, domain);
  if (!contact) return no("off_domain_email");
  if (ctx.rule.require_first_name === true && !contact.first_name) return no("no_first_name");
  const row = categoryVars(ctx.categories, rec.vertical);
  if (!row) return no("unmapped_category");
  if (isLowFit(ctx.brand, rec.vertical, ctx.low_fit)) return no("low_fit");
  const vars = nameVars(ctx.name_rules, rec.vertical, rec.company ?? "", domain, row);
  if (!vars) return no("low_fit");
  if (ctx.isBlocklisted?.(domain, contact.email)) return no("blocklisted");
  if (seen?.has(domain) || ctx.isDuplicate?.(domain)) return no("duplicate_domain");
  return { ok: true, lead: {
    domain, email: contact.email, first_name: contact.first_name, company: rec.company || companyFromDomain(domain),
    website: domain, country, vertical: rec.vertical, city: rec.city, vars,
  } };
}

/** A batch through rules 1-10, one lead per domain. filtered_out equals the
 *  breakdown's sum, and candidates + filtered_out = records. */
export function filterRecords(records: readonly LaBwRecord[], ctx: LaFilterCtx): {
  candidates: LaCandidate[]; breakdown: Partial<Record<LaFilterReason, number>>; filtered_out: number;
} {
  const seen = new Set<string>();
  const candidates: LaCandidate[] = [];
  const breakdown: Partial<Record<LaFilterReason, number>> = {};
  for (const rec of records) {
    const r = filterRecord(rec, ctx, seen);
    if (r.ok) { seen.add(r.lead.domain); candidates.push(r.lead); }
    else breakdown[r.reason] = (breakdown[r.reason] ?? 0) + 1;
  }
  return { candidates, breakdown, filtered_out: records.length - candidates.length };
}

// -- Verifying-stage verdicts: MX, site language, ELV (rules 11-13, AD-5) ----

export type LaMxClass = "microsoft" | "other" | "unknown";
const MS_MX_RE = /(?:^|\.)(?:mail\.protection\.outlook\.com|olc\.protection\.outlook\.com|mx\.microsoft)$/;
/** MX hosts -> class (LA-U-010). Empty / missing -> unknown; any one
 *  Microsoft host -> microsoft. Case and a trailing dot are ignored. */
export function mxClass(hosts: readonly string[] | null | undefined): LaMxClass {
  const hs = (hosts ?? []).map((h) => String(h ?? "").trim().toLowerCase().replace(/\.+$/, "")).filter(Boolean);
  if (hs.length === 0) return "unknown";
  return hs.some((h) => MS_MX_RE.test(h)) ? "microsoft" : "other";
}
/** Only CloudPeak and PelicanIQ leads need an MX lookup (LA-U-011). */
export const needsMx = (brand: LaBrand): boolean => MX_BRANDS.has(brand);
/** Brand matrix: the exclusion reason, or null (keep). A brand without the
 *  MX rule always keeps, whatever the class. */
export function mxVerdict(brand: LaBrand, cls: LaMxClass | null | undefined): "microsoft_mx" | "mx_unknown" | null {
  if (!needsMx(brand)) return null;
  if (cls === "microsoft") return "microsoft_mx";
  return cls === "other" ? null : "mx_unknown";
}

export type LaLangVerdict = "not_applicable" | "english" | "non_english_site" | "language_unknown";
/** Leads outside US / CA / GB / IE get the English-site check (AD-5). */
export const needsLanguageCheck = (country: string | null | undefined): boolean =>
  !ENGLISH_SET.has(String(country ?? "").toUpperCase());
/** Site-language verdict. `lang` = the page's language tag or
 *  Content-Language ("en-GB", "en-US, fr"; first value counts); `english` =
 *  isEnglish() on title + description when there is no tag (null =
 *  inconclusive). No usable signal -> language_unknown (fail closed). */
export function languageVerdict(country: string | null | undefined, lang: string | null | undefined, english?: boolean | null): LaLangVerdict {
  if (!needsLanguageCheck(country)) return "not_applicable";
  const primary = String(lang ?? "").split(",")[0].trim().toLowerCase().split(/[-_]/)[0];
  if (/^[a-z]{2,3}$/.test(primary) && !["und", "mul", "zxx"].includes(primary)) {
    return primary === "en" ? "english" : "non_english_site";
  }
  if (english === true) return "english";
  return english === false ? "non_english_site" : "language_unknown";
}

/** EmailListVerify: only the exact result "ok" verifies (LA-U-013). */
export const elvVerified = (result: unknown): boolean => result === "ok";

// -- 24h bounce judgement (AD-2, LA-U-017 as amended) -------------------------

export type LaBounceJudgement = "no" | "disable" | "not_judged" | "unknown";
/** From lg_la_bounce_24h: no row / failed read -> unknown (no disable, no
 *  trigger); under LA_BOUNCE_MIN_SENT_24H sends -> not_judged; at or over
 *  LA_BOUNCE_DISABLE_PCT on the exact ratio -> disable. */
export function bounceJudgement(bounced: number | null | undefined, sent: number | null | undefined): LaBounceJudgement {
  if (typeof bounced !== "number" || typeof sent !== "number" || !Number.isFinite(bounced) || !Number.isFinite(sent)) return "unknown";
  if (sent < LA_BOUNCE_MIN_SENT_24H) return "not_judged";
  return overLimit(bounced, sent) ? "disable" : "no";
}

// -- Rule validation (spec 4.5, LA-U-018, AD-4) -------------------------------

export const LA_RULE_NAME_MAX = 80;
export const LA_RULE_TECH_MAX = 5;
export const LA_RULE_MIN_UNSENT_MAX = 1500;
export const LA_RULE_DAILY_CAP_MAX = 20000;
/** Fields in the order the first bad one is named. */
export const LA_RULE_FIELDS = [
  "name", "campaign_id", "technologies", "countries", "min_unsent", "daily_cap", "require_first_name",
] as const;
export interface LaRuleInput {
  name: string; campaign_id: string; technologies: string[]; countries: string[];
  min_unsent: number; daily_cap: number; require_first_name: boolean;
}
export type LaRuleResult =
  | { ok: true; rule: Partial<LaRuleInput> }
  | { ok: false; field: (typeof LA_RULE_FIELDS)[number] | "body" };

const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const intIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
function cleanName(v: unknown): string | null {
  if (typeof v !== "string" || CTRL_RE.test(v)) return null;
  const s = v.trim();
  return s.length >= 1 && [...s].length <= LA_RULE_NAME_MAX ? s : null;
}
/** 1-5 names, each 1-80 chars, inner spaces -> dashes, no duplicates
 *  (compared case-insensitively). */
function cleanTechs(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > LA_RULE_TECH_MAX) return null;
  const out: string[] = [];
  for (const t of v) {
    if (typeof t !== "string" || CTRL_RE.test(t)) return null;
    const s = t.trim().replace(/\s+/g, "-");
    if (s.length < 1 || s.length > LA_TECH_LEN_MAX) return null;
    if (out.some((x) => x.toLowerCase() === s.toLowerCase())) return null;
    out.push(s);
  }
  return out;
}
/** 1-18 demo codes (case-insensitive, UK = GB), duplicates removed. */
function cleanCountries(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > LA_COUNTRIES_MAX) return null;
  const out: string[] = [];
  for (const c of v) {
    const iso = demoCountry(c);
    if (!iso) return null;
    if (!out.includes(iso)) out.push(iso);
  }
  return out;
}

/** POST (create) needs every field but require_first_name (default false);
 *  PUT (`partial`) takes any subset and refuses campaign_id. Names the
 *  first bad field in LA_RULE_FIELDS order. */
export function validateRule(body: unknown, opts: { partial?: boolean } = {}): LaRuleResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  const has = (k: string) => b[k] !== undefined;
  const want = (k: string) => !opts.partial || has(k);
  const rule: Partial<LaRuleInput> = {};
  if (want("name")) { const n = cleanName(b.name); if (n == null) return { ok: false, field: "name" }; rule.name = n; }
  if (opts.partial ? has("campaign_id") : !(typeof b.campaign_id === "string" && CAMPAIGN_ID_RE.test(b.campaign_id))) {
    return { ok: false, field: "campaign_id" };
  }
  if (!opts.partial) rule.campaign_id = b.campaign_id as string;
  if (want("technologies")) { const t = cleanTechs(b.technologies); if (!t) return { ok: false, field: "technologies" }; rule.technologies = t; }
  if (want("countries")) { const c = cleanCountries(b.countries); if (!c) return { ok: false, field: "countries" }; rule.countries = c; }
  if (want("min_unsent")) {
    if (!intIn(b.min_unsent, 1, LA_RULE_MIN_UNSENT_MAX)) return { ok: false, field: "min_unsent" };
    rule.min_unsent = b.min_unsent;
  }
  if (want("daily_cap")) {
    if (!intIn(b.daily_cap, 1, LA_RULE_DAILY_CAP_MAX)) return { ok: false, field: "daily_cap" };
    rule.daily_cap = b.daily_cap;
  }
  if (has("require_first_name")) {
    if (typeof b.require_first_name !== "boolean") return { ok: false, field: "require_first_name" };
    rule.require_first_name = b.require_first_name;
  } else if (!opts.partial) rule.require_first_name = false;
  return { ok: true, rule };
}

// -- Goal (LA-U-019) ----------------------------------------------------------

/** The PT calendar day loaded_today counts against ("YYYY-MM-DD"). */
export const laDayKey = (now: Date | string | number): string => ptDate(now);
/** Leads one run should load: the cap left today, never above
 *  LA_RUN_MAX_LEADS, never below 0. */
export function runGoal(dailyCap: number, loadedToday: number): number {
  const left = Math.max(0, Math.floor(dailyCap) - Math.max(0, Math.floor(loadedToday || 0)));
  return Math.min(left, LA_RUN_MAX_LEADS);
}

// -- Copy coverage (LA-U-020, AD-4) -------------------------------------------

/** Variables Instantly fills itself: lead fields, sender variables, spintax. */
const BUILTIN_VARS: ReadonlySet<string> = new Set([
  "firstName", "lastName", "companyName", "website", "email", "phone", "personalization",
  "companyDomain", "location", "RANDOM", "accountSignature", "signature", "unsubscribe",
]);
const isBuiltinVar = (v: string) => BUILTIN_VARS.has(v) || /^(sendingAccount|sender)[A-Za-z]*$/.test(v);
/** Tags the engine itself adds to every lead (laLeadBody). */
const ENGINE_VARS = ["ev_status", "ev_date", "ev_ok", "ev_catchall", "ev_block", "la_source", "la_run"];
const COPY_VAR_RE = /\{\{\s*([^{}|]*?)\s*(?:\|([^{}]*))?\}\}/g;
/** A custom-variable name. Spintax options ("thoughts?", "quick thoughts?",
 *  "I help ...") are free text and never match. */
const COPY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface LaNotice { code: string; text: string }
/** Scans the campaign's copy (subjects + bodies). `filled` = the variables
 *  the brand's category table fills. Returns the unfilled custom variables
 *  (sorted, by name) and the non-blocking first_name_fallback_missing
 *  notice for a {{firstName}} with no (or a blank) fallback. Spintax
 *  ({{Hi|Hey|Hello}}, {{thoughts?|...}}, {{RANDOM | ...}}) and any block
 *  with a non-blank fallback are never uncovered (task 14 fix: the live
 *  LEGACY copy would otherwise block every campaign on "Hi"/"thoughts?"). */
export function copyCoverage(
  copy: readonly (string | null | undefined)[], filled: Iterable<string>,
): { uncovered: string[]; notices: LaNotice[] } {
  const have = new Set<string>([...filled, ...ENGINE_VARS]);
  const uncovered = new Set<string>();
  let bareFirstName = false;
  for (const text of copy) {
    for (const m of String(text ?? "").matchAll(COPY_VAR_RE)) {
      const name = m[1];
      // Options after the first "|": a variable's fallback, or the other
      // spintax choices. Blank ones ("{{x|}}") render nothing.
      const options = (m[2] ?? "").split("|").map((o) => o.trim()).filter(Boolean);
      // Instantly spintax, never a variable: {{RANDOM | a | b}} (any case;
      // when it nests {{companyName}} the outer block never matches the
      // regex and the inner variables are scanned on their own), and a
      // block whose first option is not an identifier ({{thoughts?|...}}).
      if (!name || /^random$/i.test(name) || !COPY_IDENT_RE.test(name)) continue;
      if (name.toLowerCase() === "firstname" && options.length === 0) bareFirstName = true;
      // {{Hi|Hey|Hello}} and {{services|your services}} look the same; both
      // always render text (Instantly prints an option / the fallback), so
      // only a block with no usable option can leave a hole in the email.
      if (options.length > 0) continue;
      if (!isBuiltinVar(name) && !have.has(name)) uncovered.add(name);
    }
  }
  const notices: LaNotice[] = bareFirstName
    ? [{ code: "first_name_fallback_missing", text: FAILURE_TEXTS.first_name_fallback_missing }]
    : [];
  return { uncovered: [...uncovered].sort(), notices };
}

// -- Lead body for addLeads() (spec 6.2, LA-U-021) -----------------------------

/** One lead for POST /api/v2/leads/add: only AddLeadInput keys. The
 *  category variables first, then the ev_* tags czLead() writes (so the
 *  leadgen lead gate sees a fresh ELV ok) and la_source / la_run, which a
 *  table variable can never overwrite. first_name may be "" (AD-4). */
export function laLeadBody(
  lead: { email: string; first_name: string; company: string; website: string; vars: Record<string, string> },
  meta: { ev_date: string; tech: string; country: string; run_id: number },
): AddLeadInput {
  const country = fromBuiltWithCountry(meta.country) ?? String(meta.country).toUpperCase();
  return {
    email: lead.email, first_name: lead.first_name, company_name: lead.company, website: lead.website,
    custom_variables: {
      ...lead.vars,
      ev_status: "ok", ev_date: meta.ev_date, ev_ok: 1, ev_catchall: 0, ev_block: 0,
      la_source: `builtwith:${meta.tech}:${country}`, la_run: meta.run_id,
    },
  };
}

// -- Rule view texts (task 17: spec 4.5, 7.2, 7.3) ----------------------------

/** lg_la_rules.state (= the 0069 CHECK set). */
export const LA_RULE_STATES = ["disabled", "enabled", "auto_disabled"] as const;
export type LaRuleState = (typeof LA_RULE_STATES)[number];
export const RULE_STATE_LABELS: Record<string, string> = {
  disabled: "Disabled", enabled: "Enabled", auto_disabled: "Auto-disabled",
};
export const ruleStateLabel = (s: string | null | undefined) => lookup(RULE_STATE_LABELS, s);

/** Why a rule was switched off by the system (spec 7.2); `detail` is the
 *  engine's free text (lg_la_rules.disabled_detail), shown in brackets. */
export function ruleDisabledText(reason: string | null | undefined, detail?: string | null): string | null {
  const extra = detail && detail.trim() ? ` (${detail.trim()})` : "";
  if (reason === "campaign_auto_paused") return `Instantly auto-paused the campaign${extra}.`;
  if (reason === "bounce_rate") return `Bounce rate reached ${LA_BOUNCE_DISABLE_PCT}% over the last 24 hours${extra}.`;
  if (reason === "consecutive_failures") return `${LA_MAX_CONSECUTIVE_FAILURES} failed runs in a row${extra}.`;
  return null;
}

/** lg_la_rules.last_check_result (spec 7.3) -> sentence; an unknown code is
 *  shown as itself (lookup), null stays null. */
export const CHECK_RESULT_TEXTS: Record<string, string> = {
  triggered: "Stock below the minimum: a run was queued.",
  stock_ok: "Stock at or above the minimum.",
  stock_unknown: "Stock unknown: the campaign was not synced recently.",
  campaign_not_active: "The campaign is not Active: skipped.",
  cap_reached: "Today's daily cap is used.",
  elv_ceiling: "Today's EmailListVerify limit is used: no run was queued.",
  run_active: "A run is already open.",
  cooldown: "Waiting for the cooldown after the last run.",
  engine_off: "The engine switch is off.",
  bounce_unknown: "Bounce rate unknown: the 24-hour figure could not be read, so no run was queued.",
  auto_disabled: "The rule was switched off automatically.",
};
export const ruleCheckText = (r: string | null | undefined) => lookup(CHECK_RESULT_TEXTS, r);

// -- Rules UI texts (task 22: mockups B, C, D, G) -----------------------------
// The page draws these verbatim; it holds no policy number of its own.

/** Mockup B helper line: what this brand's runs always exclude. */
export function ruleBrandNote(brand: string | null | undefined): string {
  const b = laBrandOf(brand ?? "");
  const mx = !!b && MX_BRANDS.has(b), fit = !!b && LOW_FIT_BRANDS.has(b);
  if (mx && fit) return "Microsoft-hosted inboxes and low-fit business types are excluded for this brand.";
  if (mx) return "Microsoft-hosted inboxes are excluded for this brand.";
  if (fit) return "Low-fit business types are excluded for this brand.";
  return "No brand-specific exclusions.";
}

/** Stock table, Top-up rule column (mockups D / G). */
export function ruleStockText(state: string | null | undefined, minUnsent: number): string {
  if (state === "auto_disabled") return "Auto-disabled";
  if (state === "enabled") return `Below ${numText(minUnsent)} \u2192 top up`;
  return "Rule switched off";
}

/** Every demo country -> "All 18 demo countries" (mockup D), else countriesText. */
export function ruleCountriesText(codes: readonly string[] | null | undefined): string | null {
  const all = !!codes && codes.length === LA_DEMO_COUNTRIES.length && LA_DEMO_COUNTRIES.every((c) => codes.includes(c));
  return all ? `All ${LA_DEMO_COUNTRIES.length} demo countries` : countriesText(codes);
}

/** Mockup C: what a live engine run is doing now; null when it is not live. */
export function stageHelpText(
  status: string | null | undefined, stage: string | null | undefined,
  counts: { pulled?: number | null; eligible?: number | null; verified?: number | null }, goal: number | null | undefined,
): string | null {
  const tail = " The page updates by itself.";
  if (status === "queued") return "Waiting for the engine to pick this run up." + tail;
  if (status !== "running") return null;
  if (stage === "preflight") return "Checking the campaign, its copy, the keys and today\u2019s cap." + tail;
  if (stage === "pulling") {
    const so = typeof counts.pulled === "number" ? ` (${numText(counts.pulled)} so far)` : "";
    return `Pulling companies from BuiltWith${so}.` + tail;
  }
  if (stage === "filtering") return "Dropping companies outside the rule: country, email, category, blocklist and duplicates." + tail;
  if (stage === "verifying") {
    const n = typeof counts.eligible === "number" ? `${numText(counts.eligible)} addresses` : "the eligible addresses";
    return `Checking ${n} with EmailListVerify. This step can take up to ${LA_ELV_WAIT_MINUTES} minutes.` + tail;
  }
  if (stage === "loading") {
    const n = typeof goal === "number" ? `up to ${numText(goal)} verified leads` : "the verified leads";
    return `Loading ${n} into Instantly.` + tail;
  }
  return tail.trim();
}
