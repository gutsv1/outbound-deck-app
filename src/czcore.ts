// Outbound Deck Customizer -- pure rules (2026-11-12, migration 0048).
//
// WHY this file exists: every rule that decides what an upload is, where its
// files live and whether a personalized row may ever reach Instantly is
// written ONCE here and imported by the upload route, the host ingest and the
// load drain. Nothing here touches D1, R2 or the network, so the rules are
// unit-tested without Miniflare (CZ-U-001..005).
//
// Rules:
//  - R2 keys are spelled only by czInputKey()/czResultKey().
//  - loadable() mirrors the proven A/B loader (ab_load.py): strict ELV "ok",
//    services present, examples pass the quality filter, not on the DNC
//    list, a plausible email. Duplicate email/domain needs the whole job and
//    is decided in SQL at complete (czingest.ts).
//  - The host filename token is the legacy pipeline's parse contract
//    (filename.split("_")[-5..-1] = customer/source/company/template/num).
import { unnamedRole, type UnnamedRole } from "./czphone";
import { CZ_HEARTBEAT_STALE_MINUTES } from "./types";

export type CzProfile = "plq" | "westpeak" | "bryt" | "inlume";
/** "cleaned" = a list the team already prepared for the legacy pipeline
 *  (website, company_name, email, ...); the host passes it through as-is. */
export type CzSource = "builtwith" | "storeleads" | "cleaned";

export interface CzProfileDef {
  label: string;
  workspace: "pelicaniq" | "westpeak";
  customer: string;
  company: string;
  template: string;
  /** Template variables beyond services/examples sent as custom_variables
   *  (legacy_load.py VARS), read from the row's raw columns. */
  vars: string[];
  /** Of those, the ones the campaign copy cannot do without (legacy REQ). */
  need: string[];
  preview: { subject: string; body: string };
}

export const CZ_PROFILES: Record<CzProfile, CzProfileDef> = {
  plq: {
    label: "PLQ", workspace: "pelicaniq", customer: "clients", company: "pelican", template: "plq",
    vars: ["business_type", "customers"], need: [],
    preview: {
      subject: "{{companyName}} + outbound",
      body: "Hi {{firstName}},\n\nSaw that {{companyName}} does {{services}}. {{examples}}\n\nWorth a quick chat?",
    },
  },
  westpeak: {
    label: "Westpeak / CloudPeak", workspace: "westpeak", customer: "customers", company: "westpeak", template: "wp-general",
    vars: ["explanation", "explanation2", "business_type"], need: ["explanation"],
    preview: {
      subject: "More customers for {{companyName}}",
      body: "Hi {{firstName}},\n\nI came across {{companyName}} and your {{services}}. {{examples}}\n\nOpen to a quick call?",
    },
  },
  bryt: {
    label: "Bryt", workspace: "westpeak", customer: "customers", company: "bryt", template: "bryt",
    vars: [], need: [],
    preview: {
      subject: "{{companyName}} ads",
      body: "Hi {{firstName}},\n\nLoved what {{companyName}} is doing with {{services}}. {{examples}}\n\nCan I send over an idea?",
    },
  },
  // Tokens match the legacy Inlume runs (..._patients_builtwith_inlume_inlume_N.csv)
  // and the host's templates/inlume directory. Its campaigns (LEGACY · Inlume ·
  // ...) live in the Westpeak Instantly workspace, like legacy_load.py's WS map.
  inlume: {
    label: "Inlume", workspace: "westpeak", customer: "patients", company: "inlume", template: "inlume",
    vars: ["ai_subject", "explanation", "business_type", "customers", "city"], need: ["ai_subject", "explanation"],
    preview: {
      subject: "New patients for {{companyName}}",
      body: "Hi {{firstName}},\n\nI came across {{companyName}} and your {{services}}. {{examples}}\n\nOpen to a quick chat?",
    },
  },
};

export function isProfile(v: unknown): v is CzProfile {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(CZ_PROFILES, v);
}

/** Profiles a NEW job may use (dashboard upload + host import). Bryt was
 *  retired 2026-11-13: it stays in CZ_PROFILES only so existing bryt jobs
 *  keep their label, preview and load defaults. */
export const CZ_UPLOAD_PROFILES: readonly CzProfile[] = ["plq", "westpeak", "inlume"];

export function isUploadProfile(v: unknown): v is CzProfile {
  return typeof v === "string" && (CZ_UPLOAD_PROFILES as readonly string[]).includes(v);
}

export function czInputKey(id: string): string {
  return `customizer/${id}/input.csv`;
}
export function czResultKey(id: string): string {
  return `customizer/${id}/result.csv`;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CZ_JOB_ID = /^cz_[0-9A-HJKMNP-TV-Z]{26}$/;

/** `cz_` + a ULID: 10 time chars then 16 random, so ids sort by creation. */
export function newJobId(now: Date = new Date()): string {
  let t = now.getTime();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let tail = "";
  for (const b of rnd) tail += CROCKFORD[b % 32];
  return `cz_${time}${tail}`;
}

// ── CSV (RFC 4180: quoted commas/newlines, "" escapes, BOM, CRLF) ──────────
// A record with no characters at all (a blank line) is skipped by both the
// parser and the counter, so countRows(t) === parseCsv(t).rows.length.

export function parseCsv(input: string, maxRecords = Infinity): { header: string[]; rows: string[][] } {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records: string[][] = [];
  let field = "";
  let rec: string[] = [];
  let quoted = false;
  let started = false;
  let saw = false;
  const endRecord = () => {
    rec.push(field);
    if (saw) records.push(rec);
    field = "";
    rec = [];
    saw = false;
    started = false;
  };
  for (let i = 0; i < text.length && records.length < maxRecords; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\"") {
        if (text[i + 1] === "\"") { field += "\""; i++; } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === "\"" && !started) { quoted = true; started = true; saw = true; }
    else if (c === ",") { rec.push(field); field = ""; started = false; saw = true; }
    else if (c === "\n") endRecord();
    else if (c === "\r") { if (text[i + 1] === "\n") i++; endRecord(); }
    else { field += c; started = true; saw = true; }
  }
  if (saw && records.length < maxRecords) endRecord();
  const [header = [], ...rows] = records;
  return { header: header.map((h) => h.trim()), rows };
}

/** Data rows (header excluded) in one pass, without building any arrays:
 *  the upload validates a 50 MB file with this (plan R4). */
export function countRows(input: string): number {
  let i = input.charCodeAt(0) === 0xfeff ? 1 : 0;
  let n = 0;
  let quoted = false;
  let started = false;
  let saw = false;
  for (; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (quoted) {
      if (c === 34) {
        if (input.charCodeAt(i + 1) === 34) i++; else quoted = false;
      }
      continue;
    }
    if (c === 34 && !started) { quoted = true; started = true; saw = true; }
    else if (c === 44) { started = false; saw = true; }
    else if (c === 10 || c === 13) {
      if (c === 13 && input.charCodeAt(i + 1) === 10) i++;
      if (saw) n++;
      saw = false;
      started = false;
    } else { started = true; saw = true; }
  }
  if (saw) n++;
  return Math.max(0, n - 1);
}

// ── Source detection ────────────────────────────────────────────────────────
// Columns only one export has. Two hits are needed, so a random CSV that
// happens to carry "Vertical" is still unknown. Email/domain are NOT part of
// the signature: a known export without them is missing_columns, not
// unknown_source.
const BW_MARKERS = ["Location on Site", "Primary Domain", "BuiltWith Rank", "First Detected", "Last Detected", "Vertical", "Telephones"];
const SL_MARKERS = ["merchant_name", "platform", "platform_rank", "estimated_monthly_sales", "domain_url", "company_location", "country_code"];

// A cleaned list (Julio's website,category,...,customers layout or the
// 18-column legacy_prep.py schema) is checked only after both raw exports,
// so a raw export is never mistaken for one. All three are required (a random
// CSV with just website + email stays unknown_source). Header names are
// normalized (cleanHeaderName) and common aliases accepted; the host renames
// them to these canonical names before the pipeline reads them (cznorm.py).
const CLEANED_COLS = ["website", "company_name", "email"];

/** Alias -> canonical cleaned column, applied only when the canonical name is
 *  absent. Keep in sync with cznorm.CLEANED_ALIASES. */
export const CLEANED_ALIASES: Record<string, string> = {
  company: "company_name", companyname: "company_name", business_name: "company_name",
  organization: "company_name",
  domain: "website", url: "website", website_url: "website", site: "website",
  // ZoomInfo exports (2026-11-18): "Company URL".
  company_url: "website", company_website: "website", company_domain: "website",
  email_address: "email", e_mail: "email",
  linkedin_url: "linkedin", linkedin_profile: "linkedin",
  facebook: "facebook_url",
  // SDR lead lists (2026-11-16): phones ride through to review + Cold Calling.
  phone_number: "phone", telephone: "phone", mobile: "phone", phone_1: "phone",
};

/** " Company Name" / "\uFEFFe-mail" -> "company_name" / "e_mail". */
export function cleanHeaderName(h: string): string {
  return h.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** Canonical cleaned column names a header provides (directly or by alias). */
export function cleanedColumns(header: string[]): Set<string> {
  const names = header.map(cleanHeaderName);
  const have = new Set(names);
  for (const n of names) {
    const target = CLEANED_ALIASES[n];
    if (target) have.add(target);
  }
  return have;
}

export function sniffSource(header: string[]): CzSource | null {
  const cols = new Set(header.map((h) => h.trim()));
  const hits = (m: string[]) => m.filter((c) => cols.has(c)).length;
  if (hits(BW_MARKERS) >= 2) return "builtwith";
  if (hits(SL_MARKERS) >= 2) return "storeleads";
  const cleaned = cleanedColumns(header);
  if (CLEANED_COLS.every((c) => cleaned.has(c))) return "cleaned";
  return null;
}

/** "A".."Z", "AA".. for a 0-based column index (how a sheet names it). */
export function columnLetter(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Cleaned lists with BLANK header cells (Rue's sheets: "", company name, "",
 *  "", email, website): what each unnamed column holds, from sampled rows.
 *  cznorm.unnamed_roles() renames them the same way on the host. A role
 *  already named in the header is not assigned twice. */
export function unnamedColumns(header: string[], rows: string[][]): { column: string; index: number; role: UnnamedRole }[] {
  const have = cleanedColumns(header);
  const out: { column: string; index: number; role: UnnamedRole }[] = [];
  header.forEach((h, i) => {
    if (h.replace(/^\uFEFF/, "").trim() !== "") return;
    const role = unnamedRole(rows.map((r) => r[i] ?? ""));
    if (role && !have.has(role)) {
      have.add(role);
      out.push({ column: columnLetter(i), index: i, role });
    }
  });
  return out;
}

/** The email/domain columns the host normalizer needs, missing ones named. */
export function findColumns(source: CzSource, header: string[]): string[] {
  const cols = new Set(header.map((h) => h.trim()));
  const missing: string[] = [];
  if (source === "builtwith") {
    if (!cols.has("Domain")) missing.push("Domain");
    if (!cols.has("Emails") && !cols.has("Email")) missing.push("Emails");
  } else if (source === "cleaned") {
    const cleaned = cleanedColumns(header);
    for (const c of CLEANED_COLS) if (!cleaned.has(c)) missing.push(c);
  } else {
    if (!cols.has("domain")) missing.push("domain");
    if (!cols.has("emails")) missing.push("emails");
  }
  return missing;
}

/** An Excel "CSV" saved with `;` reads as one column. */
export function looksSemicolonDelimited(header: string[]): boolean {
  return header.length === 1 && header[0].includes(";");
}

// ── Loadability ─────────────────────────────────────────────────────────────
export type CzExcludeReason =
  | "dnc" | "elv_catch_all" | "elv_invalid" | "elv_unknown" | "nothing_extracted"
  | "bad_examples" | "bad_email" | "duplicate_email" | "duplicate_domain"
  | "missing_vars" | "bad_copy" | "personal_email";

export interface CzRowFields {
  email: string;
  services: string;
  examples: string;
  elv_result: string;
  dnc?: boolean;
  /** With a profile, its template variables are checked too (legacy_load.py). */
  profile?: CzProfile;
  /** The host row's other columns (raw_json). */
  raw?: Record<string, unknown>;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// ab_load.py's quality filter on the GPT {{examples}} output (plan A14).
// The opening is shared by every template: PLQ writes "We recently worked
// with ...", Westpeak / CloudPeak writes "We recently launched a campaign ...".
const EXAMPLES_PREFIX = "we recently";
const EXAMPLES_BAD = /["“”]|###|updated email|here is|here's/i;
const EXAMPLES_MAX_WORDS = 45;

/** ELV "Result" -> null when deliverable, else the exclusion. Strict like
 *  ab_load.py: catch-all and accept-all are never loaded. */
export function elvExclusion(result: string): CzExcludeReason | null {
  const r = result.trim().toLowerCase();
  if (r === "ok") return null;
  if (r === "ok_for_all" || r === "smtp_protocol" || r === "catch_all") return "elv_catch_all";
  if (r === "" || r === "unknown" || r === "error") return "elv_unknown";
  return "elv_invalid";
}

export function examplesOk(examples: string): boolean {
  const e = examples.trim();
  if (!e.toLowerCase().startsWith(EXAMPLES_PREFIX)) return false;
  if (e.split(/\s+/).length > EXAMPLES_MAX_WORDS) return false;
  return !EXAMPLES_BAD.test(e);
}

/** Per-row verdict, first failing rule wins: dnc, ELV, services, examples,
 *  email. Duplicates are decided across the job in SQL, not here. */
export function loadable(row: CzRowFields): { loadable: boolean; exclude_reason: CzExcludeReason | null } {
  const no = (exclude_reason: CzExcludeReason) => ({ loadable: false, exclude_reason });
  if (row.dnc) return no("dnc");
  const elv = elvExclusion(row.elv_result);
  if (elv) return no(elv);
  if (row.services.trim() === "") return no("nothing_extracted");
  if (!examplesOk(row.examples)) return no("bad_examples");
  if (!EMAIL_RE.test(row.email.trim())) return no("bad_email");
  if (!row.profile) return { loadable: true, exclude_reason: null };
  const def = CZ_PROFILES[row.profile];
  const v = leadVars(row.profile, row.raw);
  if (def.need.some((k) => !v[k])) return no("missing_vars");
  if ([row.services, row.examples, ...def.vars.map((k) => v[k] ?? "")].some((t) => COPY_BAD.test(t) || words(t) > COPY_MAX_WORDS)) {
    return no("bad_copy");
  }
  if (PERSONAL_DOMAIN.test(row.email.trim().split("@").pop()?.toLowerCase() ?? "")) return no("personal_email");
  return { loadable: true, exclude_reason: null };
}

// legacy_load.py's copy sanity on every template variable (BAD, > 70 words)
// and its "no personal mailboxes" rule (2026-11-10 Usman/Julio).
export const COPY_BAD = /["\u201c\u201d]|###|updated email|here is|here's|\[|\]|\{|\}/i;
export const COPY_MAX_WORDS = 70;
/** Exported for Lead Automation (lacore), which must use this exact object. */
export const PERSONAL_DOMAIN = /^(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|aol|icloud|me|mac|gmx|web|freenet|t-online|orange|wanadoo|free|laposte|sfr|libero|virgilio|tiscali|alice|proton|protonmail|pm|yandex|mail|zoho|comcast|att|sbcglobal|verizon|bellsouth|cox|charter|earthlink|shaw|rogers|bell|sympatico|telus|videotron|btinternet|sky|talktalk|virginmedia|ntlworld|bigpond|seznam|telenet|skynet|ziggo|kpnmail|planet|home|hetnet|bluewin|online|terra|uol|bol|qq|163|126)\./;
const words = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;

/** The profile's extra template variables from a row's raw columns, trimmed;
 *  header names normalized like legacy_load.py (lowercase, spaces -> _). */
export function leadVars(profile: CzProfile, raw: Record<string, unknown> | null | undefined): Record<string, string> {
  const norm: Record<string, string> = {};
  for (const [k, val] of Object.entries(raw ?? {})) {
    const key = k.trim().toLowerCase().replace(/\s+/g, "_");
    if (!(key in norm)) norm[key] = typeof val === "string" ? val.trim() : val == null ? "" : String(val).trim();
  }
  const out: Record<string, string> = {};
  for (const k of CZ_PROFILES[profile].vars) if (norm[k]) out[k] = norm[k];
  return out;
}

/** raw_json text -> object; anything unparsable is {}. */
export function parseRaw(json: unknown): Record<string, unknown> {
  try {
    const v: unknown = typeof json === "string" ? JSON.parse(json) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** "https://www.Acme.com/shop" -> "acme.com": the one-lead-per-company key. */
export function normalizeDomain(website: string): string {
  return website.trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[/?#:].*$/, "");
}

// ── Preview ─────────────────────────────────────────────────────────────────
export interface CzPreviewRow {
  first_name: string;
  company: string;
  services: string;
  examples: string;
}

/** Plain text out; the UI escapes it. Unknown {{vars}} stay verbatim. */
export function renderPreview(tpl: { subject: string; body: string }, row: CzPreviewRow): { subject: string; body: string } {
  const vars: Record<string, string> = {
    firstName: row.first_name, companyName: row.company, services: row.services, examples: row.examples,
  };
  const sub = (s: string) => s.replace(/\{\{\s*([A-Za-z_]+)\s*\}\}/g, (m, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m);
  return { subject: sub(tpl.subject), body: sub(tpl.body) };
}

// ── Host filename ───────────────────────────────────────────────────────────
/** `_<customer>_<source>_<company>_<template>_`; the host prepends a label
 *  with no `_` and appends `<num>.csv`. */
export function hostFilenameToken(profile: CzProfile, source: CzSource): string {
  const p = CZ_PROFILES[profile];
  return `_${p.customer}_${pipelineSource(source)}_${p.company}_${p.template}_`;
}

/** The pipeline only stores components[-4] and checks it for "recycled";
 *  the team has always run cleaned lists as "builtwith". */
export function pipelineSource(source: CzSource): "builtwith" | "storeleads" {
  return source === "storeleads" ? "storeleads" : "builtwith";
}

export function hostFilename(label: string, profile: CzProfile, source: CzSource, num: number): string {
  return `${label.replace(/_/g, "-")}${hostFilenameToken(profile, source)}${num}.csv`;
}

// ── Staleness ───────────────────────────────────────────────────────────────
/** Flag only (spec 7): a stale running job still holds its slot. */
export function isStale(job: { state: string; heartbeat_at: string | null; claimed_at?: string | null }, now: Date): boolean {
  if (job.state !== "running") return false;
  const last = job.heartbeat_at ?? job.claimed_at ?? null;
  if (!last) return true;
  return Date.parse(last) < now.getTime() - CZ_HEARTBEAT_STALE_MINUTES * 60_000;
}

// ── CSV writing ──────────────────────────────────────────────────────────
/** One RFC 4180 record (CRLF-terminated); cells quoted only when needed. */
export function csvLine(cells: ReadonlyArray<string | number | null | undefined>): string {
  return `${cells.map((c) => {
    const s = c === null || c === undefined ? "" : String(c);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",")}\r\n`;
}
