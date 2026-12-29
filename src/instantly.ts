// Instantly API v2 reply sender (2026-10-08). Outbound Deck is the only holder of
// keys with emails:create, so every Adam Stone reply passes the guard first.
//
// Mailbox Health readers (MH-1, 2026-11-01): listAccounts, dailyAccountAnalytics,
// getEmail. They are GET-ONLY by construction -- every one goes through the
// private instantlyGet(), which hard-codes method "GET"; there is no generic
// request helper and there must not be one. sendReply() stays the only write.
// Readers prefer INSTANTLY_READ_KEY_<WS> (a scoped read key) over the sender
// key, never throw (401/403/429/5xx/network/timeout -> {ok:false}), and never
// log a key or a query string (the emails= list is PII). Log tag
// sdr_mailbox_health. The caller (mhsweep) batches; a reader refuses an
// over-size batch with batch_too_large instead of calling Instantly.

import type { Env } from "./types";
import { INSTANTLY_ADD_LEADS_MAX, INSTANTLY_IDEMPOTENCY_KEY_MAX, INSTANTLY_READ_TIMEOUT_MS, MH_ANALYTICS_BATCH, MH_ANALYTICS_MAX_DAYS, MH_ANALYTICS_URL_MAX } from "./types";

// A/B Tests (sc-00001): listLeadsPage() reads POST /api/v2/leads/list, a
// SEARCH endpoint (Instantly puts the filter in a body); it changes nothing.
// Its path is hard-coded in the private instantlyLeadsList() -- that is not a
// generic helper and must not become one.
//
// Customizer (2026-11-12): addLeads() is the SECOND write, POST
// /api/v2/leads/add through the private instantlyLeadsAdd() (path hard-coded,
// same rule). It always sends skip_if_in_workspace:true (a lead that already
// exists anywhere in the workspace is skipped, never duplicated),
// verify_leads_on_import:false and an idempotency_key (a retried chunk is not
// re-inserted). Never throws; logs path + status only (tag sdr_customizer).
// No other POST besides sendReply(), the leads/list search and addLeads().

// salescanyon_ws2: SalesCanyon's second Instantly workspace ("WS 2" campaigns).
export const INSTANTLY_WORKSPACES = ["westpeak", "salescanyon", "pelicaniq", "inlume", "salescanyon_ws2"] as const;
export type InstantlyWorkspace = (typeof INSTANTLY_WORKSPACES)[number];

export function instantlyKey(env: Env, ws: string): string | null {
  const v = env[`INSTANTLY_KEY_${ws.toUpperCase()}` as keyof Env];
  return typeof v === "string" && v.length > 0 ? v : null;
}

export interface ReplyInput {
  reply_to_uuid: string; eaccount: string; subject: string;
  body: { text?: string; html?: string }; cc_address_email_list?: string; bcc_address_email_list?: string;
}

export async function sendReply(env: Env, key: string, input: ReplyInput): Promise<{ ok: true; id: string | null } | { ok: false; status: number; detail: string }> {
  let res: Response;
  try {
    res = await fetch(`${env.INSTANTLY_API_BASE || "https://api.instantly.ai"}/api/v2/emails/reply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "OutboundDeck/1.0" },
      body: JSON.stringify({
        eaccount: input.eaccount, reply_to_uuid: input.reply_to_uuid, subject: input.subject,
        body: input.body,
        ...(input.cc_address_email_list ? { cc_address_email_list: input.cc_address_email_list } : {}),
        ...(input.bcc_address_email_list ? { bcc_address_email_list: input.bcc_address_email_list } : {}),
      }),
    });
  } catch (e) {
    return { ok: false, status: 0, detail: `instantly_network: ${String(e).slice(0, 120)}` };
  }
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, detail: `instantly_${res.status}: ${text.slice(0, 300)}` };
  try {
    const d = JSON.parse(text) as { id?: unknown };
    return { ok: true, id: typeof d.id === "string" ? d.id : null };
  } catch {
    return { ok: true, id: null };
  }
}

// ---------------------------------------------------------------------------
// Mailbox Health readers (GET only)

/** INSTANTLY_READ_KEY_<WS> when set, else INSTANTLY_KEY_<WS>, else null. */
export function instantlyReadKey(env: Env, ws: string): string | null {
  const v = env[`INSTANTLY_READ_KEY_${ws.toUpperCase()}` as keyof Env];
  return typeof v === "string" && v.length > 0 ? v : instantlyKey(env, ws);
}

export type InstantlyReadError =
  | "scope_missing" | "rate_limited" | "upstream_error" | "network" | "timeout"
  | "not_found" | "batch_too_large" | "bad_range" | "bad_json" | "bad_input" | `http_${number}`;

export type InstantlyRead<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; retryable: boolean; error: InstantlyReadError };

function readError<T>(status: number, error: InstantlyReadError, retryable: boolean): InstantlyRead<T> {
  return { ok: false, status, retryable, error };
}

function errorFor(status: number): { error: InstantlyReadError; retryable: boolean } {
  if (status === 401 || status === 403) return { error: "scope_missing", retryable: false };
  if (status === 429) return { error: "rate_limited", retryable: true };
  if (status >= 500) return { error: "upstream_error", retryable: true };
  if (status === 404) return { error: "not_found", retryable: false };
  if (status === 414) return { error: "batch_too_large", retryable: false };
  return { error: `http_${status}`, retryable: false };
}

function instantlyBase(env: Env): string {
  return env.INSTANTLY_API_BASE || "https://api.instantly.ai";
}

/** `query` is pre-encoded by the caller (no leading "?"). The ONLY request
 *  path for the readers; the method is fixed. Logs path + status only. */
async function instantlyGet(env: Env, key: string, path: string, query: string, timeoutMs: number): Promise<InstantlyRead<unknown>> {
  const url = `${instantlyBase(env)}${path}${query ? `?${query}` : ""}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": "OutboundDeck/1.0" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    console.warn(`sdr_mailbox_health instantly_read ${JSON.stringify({ path, error: timeout ? "timeout" : "network" })}`);
    return readError(0, timeout ? "timeout" : "network", true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const { error, retryable } = errorFor(res.status);
    console.warn(`sdr_mailbox_health instantly_read ${JSON.stringify({ path, status: res.status, error })}`);
    return readError(res.status, error, retryable);
  }
  try {
    return { ok: true, data: (await res.json()) as unknown };
  } catch {
    console.warn(`sdr_mailbox_health instantly_read ${JSON.stringify({ path, status: res.status, error: "bad_json" })}`);
    return readError(res.status, "bad_json", true);
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** The account fields mailbox health reads (spec section 4). `email` lower-cased. */
export interface InstantlyAccount {
  email: string; first_name: string | null; last_name: string | null;
  status: number | null; warmup_status: number | null; stat_warmup_score: number | null;
  provider_code: number | null; daily_limit: number | null;
  timestamp_created: string | null; setup_pending: boolean;
}

export const ACCOUNTS_PAGE_LIMIT = 100;

/** One page of GET /api/v2/accounts (100 per page). `next_starting_after` null = last page. */
export async function listAccounts(env: Env, key: string, startingAfter: string | null, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<{ items: InstantlyAccount[]; next_starting_after: string | null }>> {
  const q = new URLSearchParams({ limit: String(ACCOUNTS_PAGE_LIMIT) });
  if (startingAfter) q.set("starting_after", startingAfter);
  const r = await instantlyGet(env, key, "/api/v2/accounts", q.toString(), timeoutMs);
  if (!r.ok) return r;
  const body = obj(r.data);
  if (!body || !Array.isArray(body.items)) return readError(200, "bad_json", true);
  const items: InstantlyAccount[] = [];
  for (const raw of body.items) {
    const a = obj(raw); const email = str(a?.email);
    if (!a || !email) continue;
    items.push({
      email: email.toLowerCase(), first_name: str(a.first_name), last_name: str(a.last_name),
      status: num(a.status), warmup_status: num(a.warmup_status), stat_warmup_score: num(a.stat_warmup_score),
      provider_code: num(a.provider_code), daily_limit: num(a.daily_limit),
      timestamp_created: str(a.timestamp_created), setup_pending: a.setup_pending === true,
    });
  }
  return { ok: true, data: { items, next_starting_after: str(body.next_starting_after) } };
}

/** `from_address` (lower-cased from_address_email) is present only when
 *  Instantly sent it: POST /emails/reply addresses the reply to it. */
export interface InstantlyEmail { id: string; eaccount: string | null; ue_type: number | null; lead: string | null; from_address?: string }

/** GET /api/v2/emails/{id}: `eaccount` = our mailbox (lower-cased). 404 -> not_found. */
export async function getEmail(env: Env, key: string, id: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyEmail>> {
  if (!id) return readError(0, "not_found", false);
  const r = await instantlyGet(env, key, `/api/v2/emails/${encodeURIComponent(id)}`, "", timeoutMs);
  if (!r.ok) return r;
  const e = obj(r.data);
  if (!e) return readError(200, "bad_json", true);
  const from = str(e.from_address_email)?.toLowerCase();
  return { ok: true, data: { id: str(e.id) ?? id, eaccount: str(e.eaccount)?.toLowerCase() ?? null, ue_type: num(e.ue_type), lead: str(e.lead), ...(from ? { from_address: from } : {}) } };
}

export interface InstantlyDailyRow { email: string; date: string; sent: number; bounced: number; contacted: number; replies: number; opened: number }

const ANALYTICS_PATH = "/api/v2/accounts/analytics/daily";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Inclusive day count of start..end (YYYY-MM-DD), or null when malformed / reversed. */
function rangeDays(start: string, end: string): number | null {
  if (!DAY_RE.test(start) || !DAY_RE.test(end)) return null;
  const s = Date.parse(`${start}T00:00:00Z`), e = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return Math.round((e - s) / 86_400_000) + 1;
}

/** Commas stay literal (one `emails` list); each address is encoded. */
function analyticsQuery(emails: readonly string[], start: string, end: string): string {
  return `emails=${emails.map(encodeURIComponent).join(",")}&start_date=${start}&end_date=${end}`;
}

function analyticsUrlLength(env: Env, emails: readonly string[], start: string, end: string): number {
  return instantlyBase(env).length + ANALYTICS_PATH.length + 1 + analyticsQuery(emails, start, end).length;
}

/** Packs `emails` into batches of <= maxBatch whose request URL stays under
 *  MH_ANALYTICS_URL_MAX (R8). The sweep halves `maxBatch` after a 414. */
export function analyticsBatches(env: Env, emails: readonly string[], start: string, end: string, maxBatch = MH_ANALYTICS_BATCH): string[][] {
  const cap = Math.max(1, Math.min(maxBatch, MH_ANALYTICS_BATCH));
  const out: string[][] = []; let cur: string[] = [];
  for (const e of emails) {
    if (cur.length > 0 && (cur.length >= cap || analyticsUrlLength(env, [...cur, e], start, end) > MH_ANALYTICS_URL_MAX)) {
      out.push(cur); cur = [];
    }
    cur.push(e);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** Per mailbox per day sends/bounces. Refuses (no call) > 200 emails, > 31 days
 *  or a URL over MH_ANALYTICS_URL_MAX with batch_too_large; a 414 maps the same. */
export async function dailyAccountAnalytics(env: Env, key: string, emails: readonly string[], start: string, end: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyDailyRow[]>> {
  const days = rangeDays(start, end);
  if (days === null) return readError(0, "bad_range", false);
  if (emails.length === 0) return { ok: true, data: [] };
  if (emails.length > MH_ANALYTICS_BATCH || days > MH_ANALYTICS_MAX_DAYS || analyticsUrlLength(env, emails, start, end) > MH_ANALYTICS_URL_MAX) {
    return readError(0, "batch_too_large", false);
  }
  const r = await instantlyGet(env, key, ANALYTICS_PATH, analyticsQuery(emails, start, end), timeoutMs);
  if (!r.ok) return r;
  const list = Array.isArray(r.data) ? r.data : obj(r.data)?.items;
  if (!Array.isArray(list)) return readError(200, "bad_json", true);
  const rows: InstantlyDailyRow[] = [];
  for (const raw of list) {
    const d = obj(raw); const email = str(d?.email_account) ?? str(d?.email); const date = str(d?.date);
    if (!d || !email || !date) continue;
    rows.push({ email: email.toLowerCase(), date: date.slice(0, 10), sent: num(d.sent) ?? 0, bounced: num(d.bounced) ?? 0, contacted: num(d.contacted) ?? 0, replies: num(d.replies) ?? 0, opened: num(d.opened) ?? 0 });
  }
  return { ok: true, data: rows };
}

// ---------------------------------------------------------------------------
// Outbound Campaign board readers (slice 1, GET only): campaign analytics for
// every campaign of a workspace, and the campaign list filtered by name.

export interface InstantlyCampaignStats {
  id: string; name: string; status: number | null; leads: number; contacted: number;
  sent: number; replies: number; bounced: number; completed: number;
  /** total_opportunities: the A/B Tests cross-check only (sc-00001). */
  opportunities?: number | null;
}

/** GET /api/v2/campaigns/analytics?ids=..&ids=.. for the named campaigns.
 *  (With no id Instantly answers only a subset in a large workspace.)
 *  `range` (optional, Lead Automation AD-3): start_date / end_date
 *  (YYYY-MM-DD) narrow the counters to that window; without it the answer
 *  is lifetime, exactly as before for every existing caller. */
export async function campaignAnalytics(
  env: Env, key: string, ids: readonly string[], timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
  range?: { from: string; to: string },
): Promise<InstantlyRead<InstantlyCampaignStats[]>> {
  if (ids.length === 0) return { ok: true, data: [] };
  if (range && !(/^\d{4}-\d{2}-\d{2}$/.test(range.from) && /^\d{4}-\d{2}-\d{2}$/.test(range.to))) {
    return readError(0, "bad_range", false);
  }
  const q = ids.map((id) => `ids=${encodeURIComponent(id)}`).join("&")
    + (range ? `&start_date=${range.from}&end_date=${range.to}` : "");
  const r = await instantlyGet(env, key, "/api/v2/campaigns/analytics", q, timeoutMs);
  if (!r.ok) return r;
  const list = Array.isArray(r.data) ? r.data : obj(r.data)?.items;
  if (!Array.isArray(list)) return readError(200, "bad_json", true);
  const out: InstantlyCampaignStats[] = [];
  for (const raw of list) {
    const c = obj(raw); const id = str(c?.campaign_id); const name = str(c?.campaign_name);
    if (!c || !id || !name) continue;
    out.push({
      id, name, status: num(c.campaign_status), leads: num(c.leads_count) ?? 0, contacted: num(c.contacted_count) ?? 0,
      sent: num(c.emails_sent_count) ?? 0, replies: num(c.reply_count_unique) ?? num(c.reply_count) ?? 0,
      bounced: num(c.bounced_count) ?? 0, completed: num(c.completed_count) ?? 0,
      opportunities: num(c.total_opportunities),
    });
  }
  return { ok: true, data: out };
}

export interface InstantlyCampaign { id: string; name: string; status: number | null; created: string | null; start_date: string | null }

/** One page (100) of GET /api/v2/campaigns?search=<name part>. */
export async function listCampaigns(env: Env, key: string, search: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyCampaign[]>> {
  const q = new URLSearchParams({ limit: "100" });
  if (search) q.set("search", search);
  const r = await instantlyGet(env, key, "/api/v2/campaigns", q.toString(), timeoutMs);
  if (!r.ok) return r;
  const body = obj(r.data);
  if (!body || !Array.isArray(body.items)) return readError(200, "bad_json", true);
  const out: InstantlyCampaign[] = [];
  for (const raw of body.items) {
    const c = obj(raw); const id = str(c?.id); const name = str(c?.name);
    if (!c || !id || !name) continue;
    out.push({ id, name, status: num(c.status), created: str(c.timestamp_created), start_date: str(obj(c.campaign_schedule)?.start_date) });
  }
  return { ok: true, data: out };
}

// ---------------------------------------------------------------------------
// A/B Tests reader (sc-00001): one page of a campaign's leads. Read-only.

export const LEADS_PAGE_LIMIT = 100;
export interface InstantlyLeadLite { id: string | null; email: string | null; lt_interest_status: number | null }

/** The only caller of POST /api/v2/leads/list (a search; the path is fixed). */
async function instantlyLeadsList(env: Env, key: string, body: Record<string, unknown>, timeoutMs: number): Promise<InstantlyRead<unknown>> {
  const path = "/api/v2/leads/list";
  let res: Response;
  try {
    res = await fetch(`${instantlyBase(env)}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "OutboundDeck/1.0" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    console.warn(`sdr_ab_tests instantly_read ${JSON.stringify({ path, error: timeout ? "timeout" : "network" })}`);
    return readError(0, timeout ? "timeout" : "network", true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const { error, retryable } = errorFor(res.status);
    console.warn(`sdr_ab_tests instantly_read ${JSON.stringify({ path, status: res.status, error })}`);
    return readError(res.status, error, retryable);
  }
  try {
    return { ok: true, data: (await res.json()) as unknown };
  } catch {
    return readError(res.status, "bad_json", true);
  }
}

/** One page (100) of a campaign's leads: only id, email, lt_interest_status. */
export async function listLeadsPage(env: Env, key: string, campaignId: string, startingAfter: string | null, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<{ items: InstantlyLeadLite[]; next_starting_after: string | null }>> {
  const body: Record<string, unknown> = { campaign: campaignId, limit: LEADS_PAGE_LIMIT };
  if (startingAfter) body.starting_after = startingAfter;
  const r = await instantlyLeadsList(env, key, body, timeoutMs);
  if (!r.ok) return r;
  const b = obj(r.data);
  if (!b || !Array.isArray(b.items)) return readError(200, "bad_json", true);
  const items = b.items.map((raw) => {
    const l = obj(raw);
    return { id: str(l?.id), email: str(l?.email), lt_interest_status: num(l?.lt_interest_status) };
  });
  return { ok: true, data: { items, next_starting_after: str(b.next_starting_after) } };
}

// ---------------------------------------------------------------------------
// Orphan check readers (2026-11-05, GET only, through instantlyGet()).

/** A received email Instantly marked Interested (i_status 1). */
export interface InterestedReply {
  id: string;
  lead: string;
  campaign_id: string | null;
  /** ISO; timestamp_email, else timestamp_created. */
  received_at: string;
  preview: string;
}

/** GET /api/v2/emails, received + i_status=1 since `sinceIso`, newest first,
 *  one page (<= 100). Rows are re-checked here: anything not i_status 1 or
 *  without a lead email is dropped, so an ignored filter posts nothing. */
export async function listInterestedReplies(
  env: Env, key: string, sinceIso: string, startingAfter: string | null, timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
): Promise<InstantlyRead<{ items: InterestedReply[]; next_starting_after: string | null }>> {
  const q = new URLSearchParams({
    email_type: "received", i_status: "1", min_timestamp_created: sinceIso, sort_order: "desc", limit: "100",
  });
  if (startingAfter) q.set("starting_after", startingAfter);
  const r = await instantlyGet(env, key, "/api/v2/emails", q.toString(), timeoutMs);
  if (!r.ok) return r;
  const body = obj(r.data);
  if (!body || !Array.isArray(body.items)) return readError(200, "bad_json", true);
  const items: InterestedReply[] = [];
  for (const raw of body.items) {
    const e = obj(raw);
    if (!e || num(e.i_status) !== 1) continue;
    const id = str(e.id);
    const lead = str(e.lead)?.trim().toLowerCase() ?? null;
    const at = str(e.timestamp_email) ?? str(e.timestamp_created);
    if (!id || !lead || !lead.includes("@") || !at || !Number.isFinite(Date.parse(at))) continue;
    const text = str(e.content_preview) ?? str(obj(e.body)?.text) ?? "";
    items.push({ id, lead, campaign_id: str(e.campaign_id), received_at: new Date(Date.parse(at)).toISOString(), preview: text });
  }
  return { ok: true, data: { items, next_starting_after: str(body.next_starting_after) } };
}

/** GET /api/v2/campaigns/{id} -> its name. */
export async function getCampaignName(env: Env, key: string, id: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<string | null>> {
  const r = await instantlyGet(env, key, `/api/v2/campaigns/${encodeURIComponent(id)}`, "", timeoutMs);
  if (!r.ok) return r;
  return { ok: true, data: str(obj(r.data)?.name) };
}

// ---------------------------------------------------------------------------
// Cold Emailing Campaigns readers (2026-11-06). Read-only: GETs plus the
// leads/list search.

export interface InstantlyDay { day: string; sent: number; new_contacted: number; replies: number; auto_replies: number; positive: number }

/** GET /api/v2/campaigns/analytics/daily for one campaign over [from, to]. */
export async function campaignDaily(env: Env, key: string, id: string, from: string, to: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyDay[]>> {
  const q = new URLSearchParams({ campaign_id: id, start_date: from, end_date: to });
  const r = await instantlyGet(env, key, "/api/v2/campaigns/analytics/daily", q.toString(), timeoutMs);
  if (!r.ok) return r;
  if (!Array.isArray(r.data)) return readError(200, "bad_json", true);
  const out: InstantlyDay[] = [];
  for (const raw of r.data) {
    const d = obj(raw); const day = str(d?.date);
    if (!d || !day) continue;
    out.push({
      day: day.slice(0, 10), sent: num(d.sent) ?? 0, new_contacted: num(d.new_leads_contacted) ?? 0,
      replies: num(d.unique_replies) ?? 0, auto_replies: num(d.unique_replies_automatic) ?? 0,
      positive: num(d.unique_opportunities) ?? num(d.opportunities) ?? 0,
    });
  }
  return { ok: true, data: out };
}

export interface InstantlyStep { step: number; delay: number | null; subject: string; body: string }

/** GET /api/v2/campaigns/{id}: the first sequence's steps, variant A only. */
export async function campaignSteps(env: Env, key: string, id: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyStep[]>> {
  const r = await instantlyGet(env, key, `/api/v2/campaigns/${encodeURIComponent(id)}`, "", timeoutMs);
  if (!r.ok) return r;
  const seq = obj(r.data)?.sequences;
  const steps = Array.isArray(seq) ? obj(seq[0])?.steps : null;
  if (!Array.isArray(steps)) return { ok: true, data: [] };
  return {
    ok: true,
    data: steps.map((raw, i) => {
      const s = obj(raw); const v = Array.isArray(s?.variants) ? obj(s!.variants[0]) : null;
      return { step: i + 1, delay: num(s?.delay), subject: typeof v?.subject === "string" ? v.subject : "", body: typeof v?.body === "string" ? v.body : "" };
    }),
  };
}

export interface InstantlyLeadVars { email: string | null; vars: Record<string, string> }

/** One page of a campaign's leads with their template variables (copy samples). */
export async function listLeadVars(env: Env, key: string, campaignId: string, limit: number, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyLeadVars[]>> {
  const r = await instantlyLeadsList(env, key, { campaign: campaignId, limit }, timeoutMs);
  if (!r.ok) return r;
  const b = obj(r.data);
  if (!b || !Array.isArray(b.items)) return readError(200, "bad_json", true);
  return {
    ok: true,
    data: b.items.map((raw) => {
      const l = obj(raw) ?? {};
      const vars: Record<string, string> = {};
      const put = (k: string, v: unknown) => { if (typeof v === "string" || typeof v === "number") vars[k] = String(v); };
      put("firstName", l.first_name); put("lastName", l.last_name); put("companyName", l.company_name);
      put("website", l.website); put("email", l.email); put("phone", l.phone);
      for (const [k, v] of Object.entries(obj(l.payload) ?? {})) put(k, v);
      return { email: str(l.email), vars };
    }),
  };
}

/** Leads not yet contacted, counted page by page up to `maxPages` (100 each).
 *  capped = the cap was hit, so the true number is >= count. */
export async function countUncontacted(env: Env, key: string, campaignId: string, maxPages: number, timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
  beforePage: () => Promise<boolean> = async () => true): Promise<InstantlyRead<{ count: number; capped: boolean }>> {
  let count = 0; let after: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    // Budget is claimed one page at a time; out of budget = stop, count so far is a floor.
    if (!(await beforePage())) return { ok: true, data: { count, capped: true } };
    const body: Record<string, unknown> = { campaign: campaignId, limit: LEADS_PAGE_LIMIT, filter: "FILTER_VAL_NOT_CONTACTED" };
    if (after) body.starting_after = after;
    const r = await instantlyLeadsList(env, key, body, timeoutMs);
    if (!r.ok) return r;
    const b = obj(r.data);
    if (!b || !Array.isArray(b.items)) return readError(200, "bad_json", true);
    count += b.items.length;
    after = str(b.next_starting_after);
    if (!after || b.items.length < LEADS_PAGE_LIMIT) return { ok: true, data: { count, capped: false } };
  }
  return { ok: true, data: { count, capped: true } };
}

// ---------------------------------------------------------------------------
// A/B Tests drill-down (sc-00001, 2026-11-06): replies and bounces per arm.
// Read-only: GET /api/v2/emails (received) and the fixed leads/list search.

export interface CampaignReply {
  id: string; lead: string; from: string | null; subject: string | null;
  received_at: string | null; text: string; step: string | null; thread_id: string | null;
}

/** One page (<= 100) of a campaign's RECEIVED emails, newest first. */
export async function listCampaignReplies(
  env: Env, key: string, campaignId: string, startingAfter: string | null, timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
): Promise<InstantlyRead<{ items: CampaignReply[]; next_starting_after: string | null }>> {
  const q = new URLSearchParams({ campaign_id: campaignId, email_type: "received", sort_order: "desc", limit: "100" });
  if (startingAfter) q.set("starting_after", startingAfter);
  const r = await instantlyGet(env, key, "/api/v2/emails", q.toString(), timeoutMs);
  if (!r.ok) return r;
  const body = obj(r.data);
  if (!body || !Array.isArray(body.items)) return readError(200, "bad_json", true);
  const items: CampaignReply[] = [];
  for (const raw of body.items) {
    const e = obj(raw);
    const id = str(e?.id);
    if (!e || !id || str(e.campaign_id) !== campaignId) continue;
    const b = obj(e.body);
    const text = (str(b?.text) || stripHtml(str(b?.html) ?? "") || str(e.content_preview) || "").slice(0, 4000);
    items.push({ id, lead: (str(e.lead) ?? "").toLowerCase(), from: str(e.from_address_email), subject: str(e.subject),
      received_at: str(e.timestamp_email) ?? str(e.timestamp_created), text, step: str(e.step), thread_id: str(e.thread_id) });
  }
  return { ok: true, data: { items, next_starting_after: str(body.next_starting_after) } };
}

function stripHtml(h: string): string {
  return h.replace(/<br\s*\/?>|<\/(p|div)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\n{3,}/g, "\n\n").trim();
}

export interface BouncedLead {
  email: string; company: string | null; esp_code: number | null; step: string | null;
  sender: string | null; bounced_at: string | null;
}

/** One page of a campaign's leads, keeping only bounced ones (status -1). */
export async function listBouncedLeadsPage(
  env: Env, key: string, campaignId: string, startingAfter: string | null, timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
): Promise<InstantlyRead<{ items: BouncedLead[]; seen: number; next_starting_after: string | null }>> {
  const body: Record<string, unknown> = { campaign: campaignId, limit: LEADS_PAGE_LIMIT };
  if (startingAfter) body.starting_after = startingAfter;
  const r = await instantlyLeadsList(env, key, body, timeoutMs);
  if (!r.ok) return r;
  const b = obj(r.data);
  if (!b || !Array.isArray(b.items)) return readError(200, "bad_json", true);
  const items: BouncedLead[] = [];
  for (const raw of b.items) {
    const l = obj(raw);
    if (!l || num(l.status) !== -1) continue;
    const email = str(l.email);
    if (!email) continue;
    const last = obj(obj(l.status_summary)?.lastStep);
    items.push({ email: email.toLowerCase(), company: str(l.company_name) ?? str(obj(l.payload)?.companyName),
      esp_code: num(l.esp_code), step: str(last?.stepID), sender: str(last?.from),
      bounced_at: str(l.timestamp_updated) ?? str(last?.timestamp_executed) });
  }
  return { ok: true, data: { items, seen: b.items.length, next_starting_after: str(b.next_starting_after) } };
}

// ---------------------------------------------------------------------------
// Customizer load (2026-11-12): POST /api/v2/leads/add, the bulk lead write.

/** Only the documented lead keys (Instantly rejects others: additionalProperties false). */
export interface AddLeadInput {
  email: string; first_name?: string | null; last_name?: string | null; company_name?: string | null;
  website?: string | null; personalization?: string | null; phone?: string | null;
  custom_variables?: Record<string, string | number | boolean | null>;
}

export interface AddLeadsDetail {
  skipped_count: number; duplicated_leads: number; in_blocklist: number;
  invalid_email_count: number; duplicate_email_count: number; remaining_in_plan: number | null;
}

/** uploaded = leads_uploaded; skipped = total_sent - leads_uploaded (plan section 7).
 *  `created` = indexes into the request's `leads` that Instantly created. */
export interface AddLeadsResult { uploaded: number; skipped: number; created: Set<number>; detail: AddLeadsDetail }

const LEAD_KEYS = ["first_name", "last_name", "company_name", "website", "personalization", "phone"] as const;

/** The only caller of POST /api/v2/leads/add (the path is fixed). Logs path + status only. */
async function instantlyLeadsAdd(env: Env, key: string, body: Record<string, unknown>, timeoutMs: number): Promise<InstantlyRead<unknown>> {
  const path = "/api/v2/leads/add";
  let res: Response;
  try {
    res = await fetch(`${instantlyBase(env)}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "OutboundDeck/1.0" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    console.warn(`sdr_customizer instantly_write ${JSON.stringify({ path, error: timeout ? "timeout" : "network" })}`);
    return readError(0, timeout ? "timeout" : "network", true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const { error, retryable } = errorFor(res.status);
    console.warn(`sdr_customizer instantly_write ${JSON.stringify({ path, status: res.status, error })}`);
    return readError(res.status, error, retryable);
  }
  try {
    return { ok: true, data: (await res.json()) as unknown };
  } catch {
    console.warn(`sdr_customizer instantly_write ${JSON.stringify({ path, status: res.status, error: "bad_json" })}`);
    return readError(res.status, "bad_json", true);
  }
}

function leadBody(l: AddLeadInput): Record<string, unknown> {
  const out: Record<string, unknown> = { email: l.email };
  for (const k of LEAD_KEYS) if (typeof l[k] === "string" && l[k] !== "") out[k] = l[k];
  if (l.custom_variables && Object.keys(l.custom_variables).length > 0) out.custom_variables = l.custom_variables;
  return out;
}

/** Adds one chunk of leads to a campaign. Never throws. Refuses without a call
 *  (bad_input) an empty or > INSTANTLY_ADD_LEADS_MAX chunk, a lead without an
 *  email, or an idempotency key outside 1..128 chars. 429/5xx/network/timeout
 *  and a malformed 200 are retryable: resend the SAME leads with the SAME key. */
export async function addLeads(
  env: Env, key: string, campaignId: string, leads: readonly AddLeadInput[], idempotencyKey: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS,
): Promise<InstantlyRead<AddLeadsResult>> {
  if (!campaignId || leads.length === 0 || leads.length > INSTANTLY_ADD_LEADS_MAX
    || idempotencyKey.length === 0 || idempotencyKey.length > INSTANTLY_IDEMPOTENCY_KEY_MAX
    || leads.some((l) => !str(l?.email))) {
    return readError(0, "bad_input", false);
  }
  const r = await instantlyLeadsAdd(env, key, {
    campaign_id: campaignId, skip_if_in_workspace: true, verify_leads_on_import: false,
    idempotency_key: idempotencyKey, leads: leads.map(leadBody),
  }, timeoutMs);
  if (!r.ok) return r;
  const b = obj(r.data);
  if (!b || !Array.isArray(b.created_leads)) return readError(200, "bad_json", true);
  const created = new Set<number>();
  for (const raw of b.created_leads) {
    const i = num(obj(raw)?.index);
    if (i !== null && Number.isInteger(i) && i >= 0 && i < leads.length) created.add(i);
  }
  const uploaded = num(b.leads_uploaded) ?? created.size;
  const sent = num(b.total_sent) ?? leads.length;
  return {
    ok: true,
    data: {
      uploaded, skipped: Math.max(0, sent - uploaded), created,
      detail: {
        skipped_count: num(b.skipped_count) ?? 0, duplicated_leads: num(b.duplicated_leads) ?? 0,
        in_blocklist: num(b.in_blocklist) ?? 0, invalid_email_count: num(b.invalid_email_count) ?? 0,
        duplicate_email_count: num(b.duplicate_email_count) ?? 0, remaining_in_plan: num(b.remaining_in_plan),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Campaign steps report (2026-12-04). Read-only.

export interface InstantlyStepStat { step: number; sent: number; replies: number }

/** GET /api/v2/campaigns/analytics/steps for one campaign over [from, to]:
 *  sent and unique replies per step, summed over variants. `step` is 1-based
 *  (Instantly answers a 0-based string, plus a null row that is skipped). */
export async function campaignStepAnalytics(env: Env, key: string, id: string, from: string, to: string, timeoutMs = INSTANTLY_READ_TIMEOUT_MS): Promise<InstantlyRead<InstantlyStepStat[]>> {
  const q = new URLSearchParams({ campaign_id: id, start_date: from, end_date: to });
  const r = await instantlyGet(env, key, "/api/v2/campaigns/analytics/steps", q.toString(), timeoutMs);
  if (!r.ok) return r;
  if (!Array.isArray(r.data)) return readError(200, "bad_json", true);
  const by = new Map<number, InstantlyStepStat>();
  for (const raw of r.data) {
    const d = obj(raw);
    if (!d || (typeof d.step !== "string" && typeof d.step !== "number") || d.step === "") continue;
    const n = Number(d.step);
    if (!Number.isInteger(n) || n < 0) continue;
    const cur = by.get(n + 1) ?? { step: n + 1, sent: 0, replies: 0 };
    cur.sent += num(d.sent) ?? 0;
    cur.replies += num(d.unique_replies) ?? num(d.replies) ?? 0;
    by.set(n + 1, cur);
  }
  return { ok: true, data: [...by.values()].sort((a, b) => a.step - b.step) };
}
