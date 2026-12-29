// src/mhdns.ts — SPF / DKIM / DMARC per domain via DNS-over-HTTPS (MH-4).
//
// WHY THIS FILE EXISTS: the DNS component of the mailbox health score is a
// domain fact, read once a day from public DNS. DoH needs no credentials and
// no SMTP probing (spec 2). This file holds the rules that keep it honest:
//
//   1. GET ONLY, NEVER THROWS. Every lookup is a GET with
//      `Accept: application/dns-json` and its own timeout
//      (MH_DOH_TIMEOUT_MS). Any failure becomes `unknown`, never an exception.
//   2. UNKNOWN IS NOT FAIL (C4). A DoH outage or a DKIM selector we cannot
//      guess is `unknown`: grey chip, no score penalty. `fail` is only ever an
//      answer the resolver actually gave (no record, two SPF records, ...).
//   3. A FAILED LOOKUP RETRIES IN 1 H, an answered one in 24 h. `due_at` is
//      now + MH_DNS_RETRY_MINUTES when any lookup failed, else now +
//      MH_DNS_TTL_HOURS. "DKIM not found at any probed selector" is an answer
//      (GAP-5), so it waits the full 24 h like the others.
//   4. OWN BUDGET (S6). DoH lookups never count against the 25 Instantly calls
//      per tick; the caller passes a DnsBudget (MH_DOH_LOOKUPS_PER_TICK). A
//      spent budget is a failed lookup: unknown + 1 h retry.
//   5. DKIM PROBES BY PROVIDER (GAP-5): google (2) -> "google", Microsoft (3)
//      -> selector1, selector2, anything else -> default, s1, k1. Probing stops
//      at the first selector with a key.
//
// Pure parsers (parseSpf, parseDmarc, dkimSelectors, txtStrings) take no I/O.
// Lead Automation adds an MX reader (lookupMx) at the end of the file, on the
// same DoH transport and budget type (log tag sdr_lead_automation).
// Log tag `sdr_mh_dns`; payload is the query name and an error code only.

import {
  DOH_API_BASE_DEFAULT, MH_DBL_CODES, MH_DNS_RETRY_MINUTES, MH_DNS_TTL_HOURS, MH_DOH_LOOKUPS_PER_TICK,
  MH_DOH_TIMEOUT_MS, MH_EVENT_DETAIL_MAX, LA_DNS_LOOKUPS_PER_TICK, type Env,
} from "./types";
import { mxClass, type LaMxClass } from "./lacore";

export type DnsState = "pass" | "fail" | "unknown";

export interface DnsVerdict { state: DnsState; reason: string | null }

/** TXT answers for one name. `null` = the lookup failed (no answer). */
export type TxtAnswer = string[] | null;

const verdict = (state: DnsState, reason: string | null): DnsVerdict => ({ state, reason });

/** One TXT record's data as DoH JSON prints it (`"part one" "part two"`)
 *  -> the record's text, quoted chunks joined without a separator (RFC 7208 3.3). */
export function txtStrings(data: string): string {
  const chunks = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!chunks) return data.trim();
  return chunks.map((c) => c.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

const SPF_RE = /^v=spf1(\s|$)/i;
const SPF_SENDER_RE = /^[+~?]?(include:|a$|a:|a\/|mx$|mx:|mx\/|ip4:|ip6:|exists:|ptr$|ptr:)|^redirect=/i;
const SPF_ALL_RE = /^([+\-~?]?)all$/i;

/** SPF from a domain's TXT records. pass = exactly one `v=spf1` record that
 *  names at least one sender (include:, a, mx, ip4/ip6, exists, redirect=) and
 *  does not end in `+all`. `~all`, `-all`, `?all` and no `all` all pass.
 *  fail reasons: no_spf, multiple_spf (RFC 7208 4.5 permerror), spf_allows_all,
 *  spf_no_senders. `null` (lookup failed) -> unknown. */
export function parseSpf(txts: TxtAnswer): DnsVerdict {
  if (txts === null) return verdict("unknown", "lookup_failed");
  const records = txts.map((t) => t.trim()).filter((t) => SPF_RE.test(t));
  if (records.length === 0) return verdict("fail", "no_spf");
  if (records.length > 1) return verdict("fail", "multiple_spf");
  const terms = records[0].split(/\s+/).slice(1);
  for (const t of terms) {
    const all = SPF_ALL_RE.exec(t);
    if (all && (all[1] === "" || all[1] === "+")) return verdict("fail", "spf_allows_all");
  }
  if (!terms.some((t) => SPF_SENDER_RE.test(t))) return verdict("fail", "spf_no_senders");
  return verdict("pass", null);
}

export type DmarcPolicy = "none" | "quarantine" | "reject";

const DMARC_RE = /^v\s*=\s*DMARC1\s*(;|$)/i;

/** DMARC from the TXT records at `_dmarc.<domain>`. pass = exactly one
 *  `v=DMARC1` record with p=none|quarantine|reject (p=none counts, spec 5).
 *  fail reasons: no_dmarc, multiple_dmarc (RFC 7489 6.6.3: then no policy),
 *  dmarc_bad_policy. `null` -> unknown. */
export function parseDmarc(txts: TxtAnswer): DnsVerdict & { policy: DmarcPolicy | null } {
  if (txts === null) return { ...verdict("unknown", "lookup_failed"), policy: null };
  const records = txts.map((t) => t.trim()).filter((t) => DMARC_RE.test(t));
  if (records.length === 0) return { ...verdict("fail", "no_dmarc"), policy: null };
  if (records.length > 1) return { ...verdict("fail", "multiple_dmarc"), policy: null };
  let policy: DmarcPolicy | null = null;
  for (const tag of records[0].split(";")) {
    const m = /^\s*p\s*=\s*([a-z]+)\s*$/i.exec(tag);
    if (!m) continue;
    const p = m[1].toLowerCase();
    if (p === "none" || p === "quarantine" || p === "reject") policy = p;
    break;
  }
  if (policy === null) return { ...verdict("fail", "dmarc_bad_policy"), policy: null };
  return { ...verdict("pass", null), policy };
}

/** Instantly provider_code -> its DKIM selectors (GAP-5). */
const PROVIDER_SELECTORS: Readonly<Record<number, readonly string[]>> = {
  2: ["google"],
  3: ["selector1", "selector2"],
};
/** Tried for every other provider (custom SMTP etc.) and when none is known. */
export const DKIM_FALLBACK_SELECTORS: readonly string[] = ["default", "s1", "k1"];

/** Selectors to probe for a domain whose mailboxes have these provider codes,
 *  in probe order: google, selector1, selector2, then the fallback list once
 *  if any provider is not 2/3 (or the list is empty). No duplicates. */
export function dkimSelectors(providerCodes: readonly (number | null)[]): string[] {
  const out: string[] = [];
  let fallback = providerCodes.length === 0;
  for (const code of [2, 3]) {
    if (providerCodes.includes(code)) out.push(...PROVIDER_SELECTORS[code]);
  }
  for (const c of providerCodes) {
    if (c === null || !Object.prototype.hasOwnProperty.call(PROVIDER_SELECTORS, c)) fallback = true;
  }
  if (fallback) out.push(...DKIM_FALLBACK_SELECTORS);
  return [...new Set(out)];
}

/** A DKIM key record: `v=DKIM1` or a `p=` tag with a non-empty key. An empty
 *  `p=` (revoked key) is not a hit, so probing goes on. */
export function isDkimKey(txts: readonly string[]): boolean {
  return txts.some((t) => {
    const tags = t.split(";").map((s) => s.trim());
    const p = tags.find((s) => /^p\s*=/i.test(s));
    if (p !== undefined) return p.replace(/^p\s*=\s*/i, "").length > 0;
    return /^v\s*=\s*DKIM1$/i.test(tags[0] ?? "");
  });
}

/** Lookups one domain can take: SPF + DMARC + every selector. */
export const dnsLookupsNeeded = (providerCodes: readonly (number | null)[]): number =>
  2 + dkimSelectors(providerCodes).length;

/** The per-tick DoH lookup budget (S6), shared by every domain in a tick and
 *  separate from the Instantly call budget. */
export interface DnsBudget { remaining: number }
export const newDnsBudget = (lookups = MH_DOH_LOOKUPS_PER_TICK): DnsBudget => ({ remaining: lookups });

export type DohError = "timeout" | "network" | "upstream_error" | "http_error" | "bad_json" | "servfail" | "budget";

export type DohResult = { ok: true; txts: string[] } | { ok: false; error: DohError };

function dohBase(env: Env): string {
  const b = (env.DOH_API_BASE ?? "").trim();
  return b.length > 0 ? b : DOH_API_BASE_DEFAULT;
}

/** One TXT lookup. NOERROR and NXDOMAIN are answers (NXDOMAIN = no records);
 *  every other DNS status, any HTTP error, network error, timeout or bad
 *  JSON is a failure. A lookup spends one unit of `budget` before the request;
 *  an empty budget fails without a request. Never throws. */
export async function dohTxt(env: Env, name: string, budget: DnsBudget, timeoutMs = MH_DOH_TIMEOUT_MS): Promise<DohResult> {
  const r = await dohQuery(env, name, "TXT", budget, timeoutMs, "sdr_mh_dns doh");
  return r.ok ? { ok: true, txts: r.answers.filter((a) => a.type === 16).map((a) => txtStrings(a.data)) } : r;
}

/** One DoH answer record: its numeric RR type and raw `data` string. */
interface DohRecord { type: number; data: string }
type DohQueryResult = { ok: true; answers: DohRecord[] } | { ok: false; error: DohError };

/** The shared DoH GET behind dohTxt and dohMx (same base, budget, timeout,
 *  status rules). `tag` is the log prefix of the calling feature. */
async function dohQuery(
  env: Env, name: string, type: "TXT" | "MX", budget: DnsBudget, timeoutMs: number, tag: string,
): Promise<DohQueryResult> {
  if (budget.remaining <= 0) return { ok: false, error: "budget" };
  budget.remaining -= 1;
  const fail = (error: DohError, status?: number): DohQueryResult => {
    console.warn(`${tag} ${JSON.stringify({ name, ...(status !== undefined ? { status } : {}), error })}`);
    return { ok: false, error };
  };
  let res: Response;
  try {
    const url = `${dohBase(env)}?name=${encodeURIComponent(name)}&type=${type}`;
    res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return fail(timeout ? "timeout" : "network");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return fail(res.status >= 500 ? "upstream_error" : "http_error", res.status);
  }
  let body: unknown;
  try { body = await res.json(); } catch { return fail("bad_json", res.status); }
  if (!body || typeof body !== "object") return fail("bad_json", res.status);
  const b = body as { Status?: unknown; Answer?: unknown };
  if (b.Status === 3) return { ok: true, answers: [] };
  if (b.Status !== 0) return fail("servfail", res.status);
  const raw = Array.isArray(b.Answer) ? b.Answer : [];
  const answers: DohRecord[] = [];
  for (const a of raw) {
    const r = a as { type?: unknown; data?: unknown };
    if (r && typeof r.type === "number" && typeof r.data === "string") answers.push({ type: r.type, data: r.data });
  }
  return { ok: true, answers };
}

/** What the sweep writes to sdr_mh_domains (spf/dkim/dmarc, dns_detail,
 *  dns_checked_at, dns_due_at) plus the A3 badge signal. */
export interface DomainDnsResult {
  domain: string;
  spf: DnsState; dkim: DnsState; dmarc: DnsState;
  reasons: { spf: string | null; dkim: string | null; dmarc: string | null };
  dmarc_policy: DmarcPolicy | null;
  /** DMARC explicitly failed (no / duplicate / policy-less record): the
   *  "DMARC MISSING" badge (A3). Never true on unknown. */
  dmarc_missing: boolean;
  /** The selector that answered with a key, null if none did. */
  dkim_selector: string | null;
  /** Human text for dns_detail, <= MH_EVENT_DETAIL_MAX; null when all pass. */
  detail: string | null;
  /** True when any lookup failed (DoH outage, timeout, budget): 1 h retry. */
  doh_failed: boolean;
  lookups: number;
  checked_at: string;
  due_at: string;
}

const DETAIL_TEXT: Record<string, string> = {
  no_spf: "no SPF record", multiple_spf: "multiple SPF records", spf_allows_all: "SPF allows all (+all)",
  spf_no_senders: "SPF names no sender", no_dmarc: "no _dmarc TXT record",
  multiple_dmarc: "multiple DMARC records", dmarc_bad_policy: "DMARC has no valid p= policy",
  not_found: "DKIM not verifiable", bad_domain: "not a valid domain",
};

export const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function detailFor(r: DomainDnsResult["reasons"]): string | null {
  const parts: string[] = [];
  for (const k of ["spf", "dkim", "dmarc"] as const) {
    const reason = r[k];
    if (reason === null) continue;
    parts.push(reason === "lookup_failed" ? `${k.toUpperCase()} lookup failed` : (DETAIL_TEXT[reason] ?? reason));
  }
  return parts.length ? parts.join("; ").slice(0, MH_EVENT_DETAIL_MAX) : null;
}

const plusMinutes = (now: Date, m: number): string => new Date(now.getTime() + m * 60_000).toISOString();

/** SPF, DMARC (in parallel) then DKIM (sequential, first hit wins) for one
 *  domain. Never throws: anything unexpected is all-unknown + 1 h retry. */
export async function checkDomainDns(
  env: Env, domain: string, providerCodes: readonly (number | null)[],
  opts: { now?: Date; budget?: DnsBudget; timeoutMs?: number } = {},
): Promise<DomainDnsResult> {
  const now = opts.now ?? new Date();
  const budget = opts.budget ?? newDnsBudget();
  const d = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  const before = budget.remaining;
  const result = (spf: DnsVerdict, dkim: DnsVerdict, dmarc: DnsVerdict & { policy: DmarcPolicy | null },
    selector: string | null): DomainDnsResult => {
    const reasons = { spf: spf.reason, dkim: dkim.reason, dmarc: dmarc.reason };
    const failed = [spf, dkim, dmarc].some((v) => v.reason === "lookup_failed");
    return {
      domain: d, spf: spf.state, dkim: dkim.state, dmarc: dmarc.state, reasons,
      dmarc_policy: dmarc.policy, dmarc_missing: dmarc.state === "fail", dkim_selector: selector,
      detail: detailFor(reasons), doh_failed: failed, lookups: before - budget.remaining,
      checked_at: now.toISOString(),
      due_at: plusMinutes(now, failed ? MH_DNS_RETRY_MINUTES : MH_DNS_TTL_HOURS * 60),
    };
  };
  const unknown = verdict("unknown", "lookup_failed");
  try {
    if (!DOMAIN_RE.test(d)) {
      const bad = verdict("unknown", "bad_domain");
      return result(bad, bad, { ...bad, policy: null }, null);
    }
    const [spfRes, dmarcRes] = await Promise.all([
      dohTxt(env, d, budget, opts.timeoutMs),
      dohTxt(env, `_dmarc.${d}`, budget, opts.timeoutMs),
    ]);
    const spf = parseSpf(spfRes.ok ? spfRes.txts : null);
    const dmarc = parseDmarc(dmarcRes.ok ? dmarcRes.txts : null);
    // Both lookups failed on transport: DoH is down, do not spend the budget on DKIM.
    if (!spfRes.ok && !dmarcRes.ok) return result(spf, unknown, dmarc, null);
    let lookupFailed = false;
    for (const sel of dkimSelectors(providerCodes)) {
      const r = await dohTxt(env, `${sel}._domainkey.${d}`, budget, opts.timeoutMs);
      if (!r.ok) { lookupFailed = true; if (r.error === "budget") break; continue; }
      if (isDkimKey(r.txts)) return result(spf, verdict("pass", null), dmarc, sel);
    }
    return result(spf, lookupFailed ? unknown : verdict("unknown", "not_found"), dmarc, null);
  } catch (e) {
    console.warn(`sdr_mh_dns check_failed ${JSON.stringify({ domain: d, error: e instanceof Error ? e.name : "unknown" })}`);
    return result(unknown, unknown, { ...unknown, policy: null }, null);
  }
}

// -- Spamhaus DBL (2026-11-02) ------------------------------------------------
//
// Spamhaus refuses public resolvers: Cloudflare DoH answers 127.255.255.254
// for every name (dbltest.com included) and Google DoH answers NXDOMAIN
// ("need.to.know.only"). So the Worker never queries the DBL. The leadgen host
// digs the authoritative servers and POSTs the raw answers to
// /api/ingest/mh-dbl; the meaning of an answer is decided HERE.

export type DblState = "listed" | "clean" | "unknown";

/** One raw lookup as the host reports it: the DNS rcode and the A answers,
 *  or a transport error (timeout, no server). */
export interface DblAnswer { status?: unknown; answers?: unknown; error?: unknown }

export interface DblVerdict {
  state: DblState;
  /** Listing answers (127.0.1.x in MH_DBL_CODES), sorted; [] unless listed. */
  codes: string[];
  /** Why the verdict is unknown (refused, servfail, timeout, ...), else null. */
  reason: string | null;
}

const A_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const REFUSED_RE = /^127\.255\.255\.\d{1,3}$/;

/** NXDOMAIN = clean. NOERROR with a known 127.0.1.x code = listed. Any
 *  127.255.255.x is a query error / refusal and NEVER listed, even next to a
 *  code. NOERROR with no answer, an unknown 127.x, another rcode or a
 *  transport error = unknown (the previous state is kept). */
export function parseDblAnswer(a: DblAnswer | null | undefined): DblVerdict {
  const unknown = (reason: string): DblVerdict => ({ state: "unknown", codes: [], reason: reason.slice(0, 40) });
  if (!a || typeof a !== "object") return unknown("bad_result");
  if (typeof a.error === "string" && a.error) return unknown(a.error);
  const status = typeof a.status === "string" ? a.status.toUpperCase() : "";
  if (status === "NXDOMAIN") return { state: "clean", codes: [], reason: null };
  if (status !== "NOERROR") return unknown(status ? status.toLowerCase() : "no_status");
  const answers = Array.isArray(a.answers) ? a.answers.filter((x): x is string => typeof x === "string").map((x) => x.trim()) : [];
  if (answers.some((x) => REFUSED_RE.test(x))) return unknown("refused");
  const codes = [...new Set(answers.filter((x) => Object.prototype.hasOwnProperty.call(MH_DBL_CODES, x)))].sort();
  if (codes.length > 0) return { state: "listed", codes, reason: null };
  if (answers.length === 0) return unknown("no_answer");
  return unknown(answers.every((x) => A_RE.test(x)) ? "unknown_code" : "bad_answer");
}


// -- MX reader for Lead Automation (plan AD-5 / task 16) --------
//
// The engine's verifying stage drops CloudPeak / PelicanIQ leads whose mail is
// hosted by Microsoft (spec 6.2 rule 11). Same DoH base, same transport rules
// and the same DnsBudget type as the TXT reader above; the engine hands in its
// own per-tick budget (newLaDnsBudget, LA_DNS_LOOKUPS_PER_TICK) so the two
// minute-cron features together stay inside the subrequest budget (R-9).
// One MX lookup per domain, never a retry inside a tick. The Microsoft host
// patterns live in lacore `mxClass` (one list, LA-U-010); this reader only
// adds `no_mx`, which the brand matrix treats as unknown (fail closed).

/** microsoft = any MX host is Microsoft 365 / Exchange Online; no_mx = the
 *  domain does not exist, has no MX records, or publishes a null MX (RFC
 *  7505 `0 .`); other = mail is hosted somewhere else. */
export type MxKind = "microsoft" | "other" | "no_mx";
export type MxError = DohError | "bad_domain";

export type MxResult =
  | { ok: true; domain: string; hosts: string[]; kind: MxKind; cls: LaMxClass }
  /** A failed lookup: `cls` is always unknown, so mxVerdict fails closed. */
  | { ok: false; domain: string; error: MxError; cls: "unknown" };

/** LA's own per-tick DoH budget (separate from MH_DOH_LOOKUPS_PER_TICK). */
export const newLaDnsBudget = (lookups = LA_DNS_LOOKUPS_PER_TICK): DnsBudget => ({ remaining: lookups });

/** MX answer data `"10 mx1.example.com."` -> `mx1.example.com`. A null MX
 *  (`0 .`) or unparsable data gives null. */
export function mxHost(data: string): string | null {
  const m = /^\s*\d+\s+(\S+)\s*$/.exec(data);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/\.+$/, "");
  return host.length > 0 ? host : null;
}

/** Hosts of every MX record, in priority order, deduplicated. */
export function parseMxAnswers(datas: readonly string[]): string[] {
  const rows = datas
    .map((d) => ({ pref: Number(/^\s*(\d+)/.exec(d)?.[1] ?? NaN), host: mxHost(d) }))
    .filter((r): r is { pref: number; host: string } => r.host !== null && Number.isFinite(r.pref))
    .sort((a, b) => a.pref - b.pref || a.host.localeCompare(b.host));
  return [...new Set(rows.map((r) => r.host))];
}

/** Retryable failures: transport, resolver and budget. A bad domain is not. */
export const mxRetryable = (error: MxError): boolean => error !== "bad_domain";

/** One MX lookup through DoH. Spends one budget unit (none for a bad domain).
 *  NXDOMAIN and "no MX records" are answers (no_mx). Never throws. */
export async function lookupMx(
  env: Env, domain: string, budget: DnsBudget, timeoutMs = MH_DOH_TIMEOUT_MS,
): Promise<MxResult> {
  const d = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_RE.test(d)) return { ok: false, domain: d, error: "bad_domain", cls: "unknown" };
  try {
    const r = await dohQuery(env, d, "MX", budget, timeoutMs, "sdr_lead_automation mx");
    if (!r.ok) return { ok: false, domain: d, error: r.error, cls: "unknown" };
    const hosts = parseMxAnswers(r.answers.filter((a) => a.type === 15).map((a) => a.data));
    const cls = mxClass(hosts);
    const kind: MxKind = hosts.length === 0 ? "no_mx" : cls === "microsoft" ? "microsoft" : "other";
    return { ok: true, domain: d, hosts, kind, cls };
  } catch (e) {
    console.warn(`sdr_lead_automation mx_failed ${JSON.stringify({ domain: d, error: e instanceof Error ? e.name : "unknown" })}`);
    return { ok: false, domain: d, error: "network", cls: "unknown" };
  }
}
