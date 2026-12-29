// The Pipedrive v1 HTTP client. Shaped like src/mailgun.ts:
// one outbound API, credentials from a WORKER SECRET, and NOTHING here ever
// throws -- every failure is a value, because the caller is a retry ladder
// that has to decide between "try again" and "give up" rather than unwind.
//
// TWO RULES THIS FILE IS BUILT AROUND:
//
//   1. THE TOKEN IS A QUERY PARAMETER. Pipedrive authenticates with
//      `?api_token=`, so the credential is part of every URL this module
//      builds -- which makes the URL itself a secret. It is never logged,
//      never put in `detail`, and never returned. `sdr_fetch_queue` already
//      carries the same warning about signed S3 URLs; this is the same
//      hazard with a worse blast radius, because the token writes.
//   2. RETRYABLE IS A DECISION, NOT A STATUS CODE. 5xx, 429 and a network
//      error are transient; a 4xx is a request that will fail identically
//      forever, and laddering it wastes 31 hours before saying so.
//
// OPERATIONS, every one on the same call() path (token in endpoint() only,
// quota recorded per response, retryable per status):
//
//   persons   findPersonByEmail, createPerson
//   deals     createDeal, findOpenDealsForPerson, updateDeal, getDealLite,
//             listDealsByOwner (reconcile)
//   notes     createNote, listNotes (audit indexer)
//   activity  listDealActivities, createActivity (audit)
//   bookings  updateActivity, findPersonsByEmailDomain, getDealState, plus
//             the pure meetingDuration / activityStartMs / dueNear (Calendly
//             booking webhook, run af4b2396 TASK-004-002)
//   quota     probeQuota
//   pure      pipedriveDealUrl -- a deep link built from the DEFAULT host,
//             never from a request URL (which carries the token)

import type { Env } from "./types";
import {
  BOOKING_ACTIVITY_MATCH_MINUTES,
  BOOKING_DEFAULT_DURATION_MINUTES,
  BOOKING_DOMAIN_PERSONS_MAX,
  BOOKING_DOMAIN_SEARCH_LIMIT,
  PIPEDRIVE_ACTIVITY_PAGES_MAX,
  PIPEDRIVE_API_BASE_DEFAULT,
  PIPEDRIVE_FETCH_TIMEOUT_MS,
} from "./types";
import { recordQuota } from "./quota";

export interface PipedriveOk<T> {
  ok: true;
  data: T;
}

/** `retryable` is what the drain branches on. `detail` is written to
 *  `sdr_pipedrive_queue.last_error` and read by a human, so it carries the
 *  status and a body snippet -- never the request URL, which holds the
 *  token. */
export interface PipedriveErr {
  ok: false;
  detail: string;
  retryable: boolean;
}

export type PipedriveResult<T> = PipedriveOk<T> | PipedriveErr;

/** The envelope every Pipedrive v1 endpoint answers with. A 200 carrying
 *  `success: false` is a real failure and is treated as one. */
interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: string;
  error_info?: string;
}

export interface PersonInput {
  name: string;
  email: string;
  phone: string | null;
}

export interface DealInput {
  title: string;
  /** The AE who took the call, or the round-robin pick for an AI-only one. */
  user_id: number;
  person_id: number | null;
  pipeline_id: number;
  stage_id: number;
  /** Custom deal fields by key (e.g. Deal Source). */
  fields?: Record<string, unknown>;
}

export interface NoteInput {
  deal_id: number;
  /** HTML. Pipedrive renders note bodies as HTML, so the caller escapes. */
  content: string;
}

// ── The call ────────────────────────────────────────────────────────────────

/** A 4xx is the caller's fault and will fail the same way on every retry --
 *  EXCEPT 429, which is the one 4xx that means "later". Anything else, and
 *  every 5xx, is transient. */
function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Builds the request URL. THE ONLY PLACE THE TOKEN IS INTERPOLATED, and the
 *  returned string is never logged or surfaced. */
function endpoint(env: Env, path: string, query: Record<string, string> = {}): string {
  let base = env.PIPEDRIVE_API_BASE || PIPEDRIVE_API_BASE_DEFAULT;
  // "/v2/..." paths (Cold Calling sync) swap the base's trailing /v1 for /v2.
  if (path.startsWith("/v2/")) { base = base.replace(/\/v1\/?$/, "/v2"); path = path.slice(3); }
  const url = new URL(`${base}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  url.searchParams.set("api_token", env.PIPEDRIVE_API_TOKEN ?? "");
  return url.toString();
}

/** Error text that may echo our own request -- a thrown fetch error naming the
 *  URL, or an upstream body reflecting it -- loses the token and the host
 *  before it becomes a `detail` (and from there a `last_error` column, a log
 *  line and an API body). Rule 1 of this module, applied to the two surfaces
 *  that carry foreign text (F18). */
export function scrub(s: string): string {
  return s
    .replace(/api_token=[^&\s"']+/gi, "api_token=[redacted]")
    .replace(/https?:\/\/[^\s"']*pipedrive\.com[^\s"']*/gi, "<pipedrive-url>");
}

/** AbortSignal.timeout() rejects with a `TimeoutError` DOMException. */
const isTimeout = (err: unknown): boolean => (err as { name?: unknown } | null)?.name === "TimeoutError";

/** Same shape for both places the clock can run out: the headers, the body. */
const timedOut = (ms: number): PipedriveErr => ({
  ok: false,
  detail: `pipedrive_timeout: no answer in ${ms / 1000}s`,
  retryable: true,
});

/** Per-Env request deadlines set by withPipedriveTimeout(). */
const TIMEOUT_OVERRIDES = new WeakMap<Env, number>();

/** A shallow copy of `env` whose Pipedrive requests abort after `ms` instead
 *  of PIPEDRIVE_FETCH_TIMEOUT_MS. The booking drain uses it (10 s, DEV-NOTE)
 *  without changing the deadline the audit and the deal drain rely on. */
export function withPipedriveTimeout(env: Env, ms: number): Env {
  const scoped = { ...env };
  TIMEOUT_OVERRIDES.set(scoped, ms);
  return scoped;
}

/** One request. Never throws: a dead socket, a hang past
 *  PIPEDRIVE_FETCH_TIMEOUT_MS (F98), a non-JSON body and a `success: false`
 *  envelope all come back as `PipedriveErr`. */
async function call<T>(
  env: Env,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  query: Record<string, string>,
  body: unknown,
  wholeEnvelope = false,
): Promise<PipedriveResult<T>> {
  // Fails CLOSED (R-4), and stays retryable: an unset secret is a deploy fix,
  // not a bad request, so the job must still be there once it is set. The
  // drain does not even claim jobs without a token, so this is a backstop.
  if (!env.PIPEDRIVE_API_TOKEN) {
    return { ok: false, detail: "pipedrive_unconfigured", retryable: true };
  }

  const timeoutMs = TIMEOUT_OVERRIDES.get(env) ?? PIPEDRIVE_FETCH_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(endpoint(env, path, query), {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) return timedOut(timeoutMs);
    // DNS, TLS, or a fetch that never completed. The write may or may not
    // have landed -- see the duplicate-risk note in src/deals.ts.
    return {
      ok: false,
      detail: `pipedrive_unreachable: ${scrub(String(err)).slice(0, 120)}`,
      retryable: true,
    };
  }

  // EVERY response carries the rate-limit budget, so the cheapest place to
  // learn it is here -- the drain's own traffic keeps the Status page's quota
  // reading warm at no extra cost, and the page usually has nothing to probe
  // for. Before the status branches below, because a 429 is the one response
  // whose headers matter most. It cannot throw and it cannot write from a
  // stubbed fetch, which carries no such headers (see src/quota.ts).
  await recordQuota(env, res.headers, new Date());

  let raw = "";
  try {
    raw = await res.text();
  } catch (err) {
    if (isTimeout(err)) return timedOut(timeoutMs);
  }
  if (!res.ok) {
    return {
      ok: false,
      detail: `pipedrive_${res.status}: ${scrub(raw).slice(0, 160)}`,
      retryable: retryableStatus(res.status),
    };
  }

  let envelope: Envelope<T>;
  try {
    envelope = JSON.parse(raw) as Envelope<T>;
  } catch {
    // A 200 that is not JSON is a proxy or a captive portal, not Pipedrive.
    return { ok: false, detail: `pipedrive_bad_json: ${scrub(raw).slice(0, 120)}`, retryable: true };
  }

  if (envelope.success === false) {
    // A validation refusal dressed as a 200. Retrying sends the same bytes.
    const why = envelope.error ?? envelope.error_info ?? "unspecified";
    return { ok: false, detail: `pipedrive_rejected: ${why.slice(0, 160)}`, retryable: false };
  }

  return { ok: true, data: (wholeEnvelope ? envelope : envelope.data) as T };
}

/** Like call(), but hands back the WHOLE envelope: the paging cursor lives in
 *  `additional_data`, beside `data`, not inside it. Same auth, quota and
 *  retryable rules. */
async function callRaw<T>(
  env: Env,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string>,
): Promise<PipedriveResult<T>> {
  const res = await call<unknown>(env, method, path, query, undefined, true);
  return res.ok ? { ok: true, data: res.data as T } : res;
}

// ── The four operations ─────────────────────────────────────────────────────

interface SearchItem {
  item?: { id?: number };
}

interface SearchData {
  items?: SearchItem[];
}

/** Rule 5's first half: MATCH BEFORE CREATE. `exact_match=true` on the email
 *  field, because a substring hit on `@acme.com` would attach the deal to a
 *  colleague of the lead -- a wrong link is worse than a duplicate person.
 *
 *  `ok: true, data: null` means "searched, found nobody", which is a
 *  different answer from an error and the caller must not conflate them: a
 *  failed search that read as "no match" would create a duplicate person on
 *  every blip. */
export async function findPersonByEmail(
  env: Env,
  email: string,
): Promise<PipedriveResult<number | null>> {
  const res = await call<SearchData>(
    env,
    "GET",
    "/persons/search",
    { term: email, fields: "email", exact_match: "true", limit: "1" },
    undefined,
  );
  if (!res.ok) return res;
  const id = res.data?.items?.[0]?.item?.id;
  return { ok: true, data: typeof id === "number" ? id : null };
}

/** Every person whose email exactly matches, at most PERSONS_BY_EMAIL_MAX
 *  distinct ids in Pipedrive's order (2026-11-05). Pipedrive holds duplicate
 *  persons for one email (an old record + the one a lane just created), and
 *  `findPersonByEmail`'s limit=1 landed on whichever ranked first -- often
 *  the old record with no open deal, so a live deal read as "none". Matchers
 *  must check the deals of every person returned here. */
export const PERSONS_BY_EMAIL_MAX = 10;

export async function findPersonIdsByEmail(
  env: Env,
  email: string,
): Promise<PipedriveResult<number[]>> {
  const res = await call<SearchData>(
    env,
    "GET",
    "/persons/search",
    { term: email, fields: "email", exact_match: "true", limit: String(PERSONS_BY_EMAIL_MAX) },
    undefined,
  );
  if (!res.ok) return res;
  const ids: number[] = [];
  for (const it of res.data?.items ?? []) {
    const id = it?.item?.id;
    if (typeof id === "number" && !ids.includes(id)) ids.push(id);
  }
  return { ok: true, data: ids };
}

interface CreatedId {
  id?: number;
}

/** A created object's id, or a non-retryable error if Pipedrive answered 200
 *  without one -- there is nothing to retry toward, and a caller that stored
 *  `undefined` would look deduped forever. */
function createdId(res: PipedriveResult<CreatedId>, what: string): PipedriveResult<number> {
  if (!res.ok) return res;
  const id = res.data?.id;
  if (typeof id !== "number") {
    return { ok: false, detail: `pipedrive_${what}_no_id`, retryable: false };
  }
  return { ok: true, data: id };
}

/** Rule 5's second half: create ONLY when the search found nobody. */
export async function createPerson(
  env: Env,
  person: PersonInput,
): Promise<PipedriveResult<number>> {
  return createdId(
    await call<CreatedId>(env, "POST", "/persons", {}, {
      name: person.name,
      email: [{ value: person.email, primary: true }],
      ...(person.phone === null ? {} : { phone: [{ value: person.phone, primary: true }] }),
    }),
    "person",
  );
}

export async function createDeal(env: Env, deal: DealInput): Promise<PipedriveResult<number>> {
  return createdId(
    await call<CreatedId>(env, "POST", "/deals", {}, {
      title: deal.title,
      user_id: deal.user_id,
      pipeline_id: deal.pipeline_id,
      stage_id: deal.stage_id,
      ...(deal.person_id === null ? {} : { person_id: deal.person_id }),
      ...(deal.fields ?? {}),
    }),
    "deal",
  );
}

/** An open deal already attached to a person -- the one a held call should
 *  land on instead of a new deal beside it. */
export interface OpenDeal {
  id: number;
  owner_id: number | null;
  pipeline_id: number | null;
  stage_id: number | null;
  update_time: string | null;
}

/** GET /persons/:id/deals, open only. Not search-indexed, so a deal created a
 *  minute ago for the same lead is already visible -- which is what keeps a
 *  second call from the same lead off a second deal. `data: null` is how v1
 *  answers "no deals". */
export async function findOpenDealsForPerson(
  env: Env,
  personId: number,
): Promise<PipedriveResult<OpenDeal[]>> {
  return openDealsAt(env, `/persons/${personId}/deals`);
}

/** GET /organizations/:id/deals, open only (the booking matcher's website and
 *  company fallbacks, 2026-11-05). Same shape and rules as the person read. */
export async function findOpenDealsForOrg(
  env: Env,
  orgId: number,
): Promise<PipedriveResult<OpenDeal[]>> {
  return openDealsAt(env, `/organizations/${orgId}/deals`);
}

async function openDealsAt(env: Env, path: string): Promise<PipedriveResult<OpenDeal[]>> {
  const res = await call<RawDeal[] | null>(env, "GET", path, {
    status: "open",
    limit: "100",
  }, undefined);
  if (!res.ok) return res;
  const deals: OpenDeal[] = [];
  for (const d of res.data ?? []) {
    if (typeof d.id !== "number") continue;
    const u = d.user_id;
    const owner = typeof u === "number" ? u : (u?.id ?? u?.value ?? null);
    deals.push({
      id: d.id,
      owner_id: typeof owner === "number" ? owner : null,
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      update_time: typeof d.update_time === "string" ? d.update_time : null,
    });
  }
  return { ok: true, data: deals };
}

/** A deal on a person in any non-deleted status (the existing-customer guard). */
export interface PersonDeal {
  id: number;
  status: string | null;
  owner_id: number | null;
  owner_name: string | null;
  won_time: string | null;
  /** 2026-11-16 (duplicate-deal merge): where the deal sits and when it was added. */
  pipeline_id?: number | null;
  stage_id?: number | null;
  add_time?: string | null;
}

/** GET /persons/:id/deals?status=all_not_deleted (2026-11-12, existing-
 *  customer guard): won and lost deals too, one page of 100. */
export async function findDealsForPerson(
  env: Env,
  personId: number,
): Promise<PipedriveResult<PersonDeal[]>> {
  const res = await call<(RawDeal & { won_time?: string | null; user_id?: unknown })[] | null>(
    env, "GET", `/persons/${personId}/deals`, { status: "all_not_deleted", limit: "100" }, undefined,
  );
  if (!res.ok) return res;
  const deals: PersonDeal[] = [];
  for (const d of res.data ?? []) {
    if (typeof d.id !== "number") continue;
    const u = d.user_id as number | { id?: number; value?: number; name?: string } | null | undefined;
    const owner = typeof u === "number" ? u : (u?.id ?? u?.value ?? null);
    deals.push({
      id: d.id,
      status: typeof d.status === "string" ? d.status : null,
      owner_id: typeof owner === "number" ? owner : null,
      owner_name: typeof u === "object" && u !== null && typeof u.name === "string" ? u.name : null,
      won_time: typeof d.won_time === "string" ? d.won_time : null,
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      add_time: typeof d.add_time === "string" ? d.add_time : null,
    });
  }
  return { ok: true, data: deals };
}

/** PUT /deals/:id with only the fields that change. */
export async function updateDeal(
  env: Env,
  dealId: number,
  patch: { user_id?: number; stage_id?: number },
): Promise<PipedriveResult<number>> {
  return createdId(await call<CreatedId>(env, "PUT", `/deals/${dealId}`, {}, patch), "deal_update");
}

export async function createNote(env: Env, note: NoteInput): Promise<PipedriveResult<number>> {
  return createdId(
    await call<CreatedId>(env, "POST", "/notes", {}, {
      deal_id: note.deal_id,
      content: note.content,
    }),
    "note",
  );
}

/** THE CHEAPEST CALL IN THE API, made only to read its headers.
 *
 *  `/users/me` answers a single object and is the least expensive authenticated
 *  GET Pipedrive offers -- the point is the response HEADERS, not the body,
 *  which is thrown away. `call()` above has already written the budget to the
 *  cache by the time this returns, so the caller re-reads the row rather than
 *  being handed numbers here; that keeps ONE writer for the cache.
 *
 *  Called only when src/status.ts finds nothing fresh. Calling it per page load
 *  would make the monitor part of the problem it reports. */
export async function probeQuota(env: Env): Promise<PipedriveResult<true>> {
  const res = await call<unknown>(env, "GET", "/users/me", {}, undefined);
  return res.ok ? { ok: true, data: true } : res;
}

/** The API user's Pipedrive timezone (IANA name). Pipedrive evaluates filter
 *  DATES in this timezone, so the Full Funnel's literal filter days follow it
 *  (src/funnelbooked.ts). Settable only in Pipedrive's web app
 *  (Personal preferences), not via the API. */
export async function getMyTimezone(env: Env): Promise<PipedriveResult<string | null>> {
  const res = await call<{ timezone_name?: unknown }>(env, "GET", "/users/me", {}, undefined);
  if (!res.ok) return res;
  const tz = res.data?.timezone_name;
  return { ok: true, data: typeof tz === "string" && tz ? tz : null };
}

// ── Reconcile ─────────────────────────────────────────────────

/** The subset of a v1 /deals item the reconcile reads. Every other key on the
 *  (very wide) deal object is ignored. `user_id` arrives as an object on v1
 *  (see pipedrive-envelope.md); `owner_id` is flattened by listDealsByOwner. */
export interface PipedriveDeal {
  id: number;
  status: string;
  pipeline_id: number | null;
  stage_id: number | null;
  owner_id: number | null;
  title: string | null;
  update_time: string | null;
}

export interface DealPage {
  deals: PipedriveDeal[];
  more: boolean;
  next_start: number | null;
}

interface RawDeal {
  id?: number;
  status?: string;
  pipeline_id?: number | null;
  stage_id?: number | null;
  user_id?: number | { id?: number; value?: number } | null;
  title?: string | null;
  update_time?: string | null;
  add_time?: string | null;
}

interface PagedEnvelope {
  data?: RawDeal[] | null;
  additional_data?: {
    pagination?: { more_items_in_collection?: boolean; next_start?: number };
  };
}

/** One page of GET /deals for an owner, every pipeline. Paged through
 *  `additional_data.pagination` (the real v1 envelope, frozen in
 *  pipedrive-envelope.md). Same call() path as everything else, so every page
 *  writes the quota cache for free and the token never leaves endpoint(). */
export async function listDealsByOwner(
  env: Env,
  ownerId: number,
  start: number,
  limit: number,
): Promise<PipedriveResult<DealPage>> {
  const res = await callRaw<PagedEnvelope>(env, "GET", "/deals", {
    user_id: String(ownerId),
    status: "all_not_deleted",
    start: String(start),
    limit: String(limit),
  });
  if (!res.ok) return res;
  const items = Array.isArray(res.data.data) ? res.data.data : [];
  const deals: PipedriveDeal[] = [];
  for (const d of items) {
    if (typeof d.id !== "number") continue;
    const u = d.user_id;
    const owner = typeof u === "number" ? u : (u?.id ?? u?.value ?? null);
    deals.push({
      id: d.id,
      status: typeof d.status === "string" ? d.status : "open",
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      owner_id: typeof owner === "number" ? owner : null,
      title: typeof d.title === "string" ? d.title : null,
      update_time: typeof d.update_time === "string" ? d.update_time : null,
    });
  }
  const p = res.data.additional_data?.pagination;
  const more = p?.more_items_in_collection === true;
  return {
    ok: true,
    data: { deals, more, next_start: more && typeof p?.next_start === "number" ? p.next_start : null },
  };
}

// ── Duplicate-deal merge (2026-11-16) ───────────────────────────────────────

/** An owner's open deal as the duplicate-merge sweep reads it. `person_email`
 *  is the primary email v1 embeds in the list item's `person_id` object
 *  (null when absent -- the caller then reads the person). */
export interface OwnerOpenDeal {
  id: number;
  owner_id: number | null;
  pipeline_id: number | null;
  stage_id: number | null;
  add_time: string | null;
  person_id: number | null;
  person_email: string | null;
}

export interface OwnerOpenDealPage {
  deals: OwnerOpenDeal[];
  more: boolean;
  next_start: number | null;
}

type RawPersonRef = number | { value?: number; id?: number; email?: { value?: unknown; primary?: unknown }[] } | null | undefined;

/** One page of an owner's OPEN deals, newest first (GET /deals,
 *  sort=add_time DESC). Same call() path: quota cache, no token leaks. */
export async function listOpenDealsByOwnerNewest(
  env: Env,
  ownerId: number,
  start: number,
  limit: number,
): Promise<PipedriveResult<OwnerOpenDealPage>> {
  const res = await callRaw<{ data?: (RawDeal & { person_id?: RawPersonRef })[] | null; additional_data?: PagedEnvelope["additional_data"] }>(env, "GET", "/deals", {
    user_id: String(ownerId),
    status: "open",
    sort: "add_time DESC",
    start: String(start),
    limit: String(limit),
  });
  if (!res.ok) return res;
  const items = Array.isArray(res.data.data) ? res.data.data : [];
  const deals: OwnerOpenDeal[] = [];
  for (const d of items) {
    if (typeof d.id !== "number") continue;
    const u = d.user_id;
    const owner = typeof u === "number" ? u : (u?.id ?? u?.value ?? null);
    const p = d.person_id;
    const pid = typeof p === "number" ? p : (p?.value ?? p?.id ?? null);
    const emails = typeof p === "object" && p !== null && Array.isArray(p.email) ? p.email : [];
    const prim = emails.find((e) => e?.primary === true && typeof e.value === "string" && e.value.trim())
      ?? emails.find((e) => typeof e?.value === "string" && e.value.trim());
    deals.push({
      id: d.id,
      owner_id: typeof owner === "number" ? owner : null,
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      add_time: typeof d.add_time === "string" ? d.add_time : null,
      person_id: typeof pid === "number" ? pid : null,
      person_email: typeof prim?.value === "string" ? prim.value.trim().toLowerCase() : null,
    });
  }
  const pg = res.data.additional_data?.pagination;
  const more = pg?.more_items_in_collection === true;
  return { ok: true, data: { deals, more, next_start: more && typeof pg?.next_start === "number" ? pg.next_start : null } };
}

/** PUT /deals/:id/merge -- deal `dupId` is merged INTO `survivorId`, which
 *  keeps its id; the dup's notes, activities, files and followers move over
 *  and the dup is gone. */
export async function mergeDeals(env: Env, dupId: number, survivorId: number): Promise<PipedriveResult<true>> {
  const res = await call<unknown>(env, "PUT", `/deals/${dupId}/merge`, {}, { merge_with_id: survivorId });
  return res.ok ? { ok: true, data: true } : res;
}

/** GET /stages (every pipeline): stage id -> its position in the pipeline
 *  (`order_nr`, higher = further along). Paged, 500 per page (2026-11-25:
 *  the default page is 100 and the account has ~240 stages, so one
 *  unpaged call silently missed most pipelines). */
export async function listStageOrder(env: Env): Promise<PipedriveResult<Map<number, { pipeline_id: number | null; order_nr: number }>>> {
  const out = new Map<number, { pipeline_id: number | null; order_nr: number }>();
  let start = 0;
  for (let page = 0; page < 10; page++) {
    const res = await callRaw<{ data?: { id?: unknown; pipeline_id?: unknown; order_nr?: unknown }[] | null;
      additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } } }>(env, "GET", "/stages", { limit: "500", start: String(start) });
    if (!res.ok) return res;
    for (const s of res.data.data ?? []) {
      if (typeof s?.id !== "number" || typeof s.order_nr !== "number") continue;
      out.set(s.id, { pipeline_id: typeof s.pipeline_id === "number" ? s.pipeline_id : null, order_nr: s.order_nr });
    }
    const p = res.data.additional_data?.pagination;
    if (!p?.more_items_in_collection) return { ok: true, data: out };
    start = typeof p.next_start === "number" ? p.next_start : start + 500;
  }
  return { ok: false, detail: "stages_page_cap", retryable: false };
}

// ── Audit: notes, activities, deal lookup ─────────────────────
//
// The intent audit (spec §6.1) reads the AI SDR's notes, checks a deal's
// activities and creates a task. Same client, same rules: nothing throws, the
// token never leaves endpoint(), and every response feeds the quota cache
// that gates the audit tick (src/quota.ts).

/** v1 stamps are `"YYYY-MM-DD HH:MM:SS"` in UTC with no zone marker, which
 *  `Date.parse` reads as LOCAL time on some runtimes. Normalised to ISO `Z`
 *  so the indexer's cursor compares strings and D1 stores one format.
 *  Anything else is passed through as-is; a missing stamp is null. */
function normaliseTime(raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "") return null;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(raw);
  return m ? `${m[1]}T${m[2]}Z` : raw;
}

/** v1 answers `user_id` / `person_id` as a number on some endpoints and as
 *  `{id, value, name}` on others (pipedrive-envelope.md). One flattener. */
function refId(raw: unknown): number | null {
  if (typeof raw === "number") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as { id?: unknown; value?: unknown };
    if (typeof o.id === "number") return o.id;
    if (typeof o.value === "number") return o.value;
  }
  return null;
}

/** A `/notes` row, reduced to what the indexer stores (spec §5.8). */
export interface PipedriveNote {
  id: number;
  deal_id: number;
  person_id: number | null;
  /** HTML, as Pipedrive stores it. The classifier strips it. */
  content: string;
  /** ISO `Z`, normalised from v1's `"YYYY-MM-DD HH:MM:SS"`. */
  add_time: string | null;
  active_flag: boolean;
}

export interface NotePage {
  notes: PipedriveNote[];
  more: boolean;
  next_start: number | null;
  /** Rows upstream returned on this page BEFORE the drops below. The cursor
   *  offset is a RAW start (spec 5.2), so a short page advances by this, not
   *  by notes.length (F13). */
  raw_count: number;
}

export interface ListNotesInput {
  userId: number;
  /** `YYYY-MM-DD`; both `start_date` and `end_date`, so one day per page run. */
  day: string;
  start: number;
  limit: number;
}

interface RawNote {
  id?: unknown;
  deal_id?: unknown;
  person_id?: unknown;
  content?: unknown;
  add_time?: unknown;
  active_flag?: unknown;
}

interface NotesEnvelope {
  data?: RawNote[] | null;
  additional_data?: {
    pagination?: { more_items_in_collection?: boolean; next_start?: number };
  };
}

/** One page of GET /notes for one author on one day, oldest first. Paged
 *  through `additional_data.pagination` exactly like listDealsByOwner, so the
 *  indexer's cursor is an offset within the day.
 *
 *  Rows with `active_flag: false` (deleted in the UI, still listed by v1) and
 *  rows without a numeric id or deal_id are DROPPED here, not downstream: the
 *  index keys on `(note_id)` and attributes by `deal_id`, so neither can be
 *  stored. `data: null` is how v1 answers "nothing that day". */
export async function listNotes(
  env: Env,
  input: ListNotesInput,
): Promise<PipedriveResult<NotePage>> {
  const res = await callRaw<NotesEnvelope>(env, "GET", "/notes", {
    user_id: String(input.userId),
    start_date: input.day,
    end_date: input.day,
    sort: "add_time ASC",
    start: String(input.start),
    limit: String(input.limit),
  });
  if (!res.ok) return res;
  const items = Array.isArray(res.data.data) ? res.data.data : [];
  const notes: PipedriveNote[] = [];
  for (const n of items) {
    if (n.active_flag === false) continue;
    if (typeof n.id !== "number" || typeof n.deal_id !== "number") continue;
    notes.push({
      id: n.id,
      deal_id: n.deal_id,
      person_id: refId(n.person_id),
      content: typeof n.content === "string" ? n.content : "",
      add_time: normaliseTime(n.add_time),
      active_flag: true,
    });
  }
  const p = res.data.additional_data?.pagination;
  const more = p?.more_items_in_collection === true;
  return {
    ok: true,
    data: { notes, more, next_start: more && typeof p?.next_start === "number" ? p.next_start : null, raw_count: items.length },
  };
}

/** An activity on a deal, reduced to what the audit's "does a task already
 *  exist?" check reads (spec §5.8). `done` ones are kept: a completed task
 *  means somebody acted, which is still "exists". */
export interface PipedriveActivity {
  id: number;
  subject: string | null;
  type: string | null;
  due_date: string | null;
  /** `HH:MM` (UTC, as v1 stores it), or null when the activity has no time.
   *  The booking drain matches a demo by date AND time (GAP-PROC-3). */
  due_time: string | null;
  /** The assignee. */
  user_id: number | null;
  /** ISO `Z`, normalised. */
  add_time: string | null;
  done: boolean;
}

interface RawActivity {
  id?: unknown;
  subject?: unknown;
  type?: unknown;
  due_date?: unknown;
  due_time?: unknown;
  user_id?: unknown;
  add_time?: unknown;
  done?: unknown;
}

interface ActivitiesEnvelope {
  data?: RawActivity[] | null;
  additional_data?: {
    pagination?: { more_items_in_collection?: boolean; next_start?: number };
  };
}

/** A deal's activities, and whether that is all of them. */
export interface ActivityList {
  activities: PipedriveActivity[];
  /** false: PIPEDRIVE_ACTIVITY_PAGES_MAX pages read and Pipedrive still says
   *  there is more -- the caller must read "unknown", never "none" (CR-2). */
  complete: boolean;
}

/** GET /deals/:id/activities, 100 a page, until more_items_in_collection is
 *  false or the page cap. v1's order is not ours to pick, so the check "is
 *  there one with this subject since the inbound" needs every page: a match
 *  on page 2 missed would be a duplicate task. `data: null` => []. */
export async function listDealActivities(
  env: Env,
  dealId: number,
): Promise<PipedriveResult<ActivityList>> {
  const out: PipedriveActivity[] = [];
  let start = 0;
  for (let page = 0; page < PIPEDRIVE_ACTIVITY_PAGES_MAX; page++) {
    const res = await callRaw<ActivitiesEnvelope>(env, "GET", `/deals/${dealId}/activities`, {
      start: String(start),
      limit: "100",
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data.data) ? res.data.data : [];
    out.push(...items.flatMap(toActivity));
    const p = res.data.additional_data?.pagination;
    if (p?.more_items_in_collection !== true) return { ok: true, data: { activities: out, complete: true } };
    start = typeof p.next_start === "number" ? p.next_start : start + items.length;
  }
  return { ok: true, data: { activities: out, complete: false } };
}

/** One v1 row, or nothing when it carries no numeric id. */
function toActivity(a: RawActivity): PipedriveActivity[] {
  if (typeof a.id !== "number") return [];
  return [{
    id: a.id,
    subject: typeof a.subject === "string" ? a.subject : null,
    type: typeof a.type === "string" ? a.type : null,
    due_date: typeof a.due_date === "string" ? a.due_date : null,
    // v1 answers "" for an all-day activity; that is "no time", not a time.
    due_time: typeof a.due_time === "string" && a.due_time !== "" ? a.due_time.slice(0, 5) : null,
    user_id: refId(a.user_id),
    add_time: normaliseTime(a.add_time),
    done: a.done === true || a.done === 1,
  }];
}

/** The created task, exactly as spec §5.8 lays it out. Key ORDER is the
 *  body's order (the audit test pins it byte-for-byte); `person_id` is
 *  omitted, not null, when the note carried none; `due_time` is optional. */
export interface ActivityInput {
  subject: string;
  /** Always `"task"` for the audit. */
  type: string;
  /** `YYYY-MM-DD`, the America/Vancouver business date (plan §0 decision 2). */
  due_date: string;
  /** `HH:MM`, optional. */
  due_time?: string;
  /** `HH:MM` length, optional (VIP DEMO). Omitted from the body when
   *  undefined, so the audit's byte-pinned task body is unchanged (R4). */
  duration?: string;
  /** The assignee. */
  user_id: number;
  deal_id: number;
  person_id?: number | null;
  /** HTML. The caller escapes, as with createNote. */
  note: string;
}

/** POST /activities. The same createdId() rule as every other write: a 200
 *  without an id is terminal, because retrying would create a second task. */
export async function createActivity(
  env: Env,
  input: ActivityInput,
): Promise<PipedriveResult<number>> {
  return createdId(
    await call<CreatedId>(env, "POST", "/activities", {}, {
      subject: input.subject,
      type: input.type,
      due_date: input.due_date,
      ...(input.due_time === undefined ? {} : { due_time: input.due_time }),
      ...(input.duration === undefined ? {} : { duration: input.duration }),
      user_id: input.user_id,
      deal_id: input.deal_id,
      ...(input.person_id == null ? {} : { person_id: input.person_id }),
      note: input.note,
    }),
    "activity",
  );
}

/** The handful of deal fields lane attribution and the closed-deal check
 *  need (plan §1 decision 4). Everything else on the wide v1 deal object is
 *  ignored. */
export interface DealLite {
  id: number;
  pipeline_id: number | null;
  stage_id: number | null;
  /** `open | won | lost | deleted`; `"open"` when v1 omits it. */
  status: string;
  person_id: number | null;
}

interface RawDealLite {
  id?: unknown;
  pipeline_id?: unknown;
  stage_id?: unknown;
  status?: unknown;
  person_id?: unknown;
}

/** GET /deals/:id. A 404 is a terminal 4xx by the usual rule; a 200 with no
 *  deal in it (which v1 does for some deleted ids) is terminal too, so the
 *  indexer counts the lookup attempt instead of retrying it forever. */
export async function getDealLite(env: Env, dealId: number): Promise<PipedriveResult<DealLite>> {
  const res = await call<RawDealLite | null>(env, "GET", `/deals/${dealId}`, {}, undefined);
  if (!res.ok) return res;
  const d = res.data;
  if (!d || typeof d.id !== "number") {
    return { ok: false, detail: `pipedrive_deal_missing: ${dealId}`, retryable: false };
  }
  return {
    ok: true,
    data: {
      id: d.id,
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      status: typeof d.status === "string" ? d.status : "open",
      person_id: refId(d.person_id),
    },
  };
}

/** True when getDealLite() failed because the deal is gone: a 404/410, or the
 *  200 with no deal in it that v1 answers for a purged id. The audit's
 *  re-check (F78) reads that as closed; any other failure is just a failure. */
export function dealMissing(err: PipedriveErr): boolean {
  return /^pipedrive_(deal_missing|404|410)\b/.test(err.detail);
}

/** The deal's page in the Pipedrive UI, for API rows and the audit's task
 *  note. BUILT FROM THE DEFAULT HOST, never from a request URL or
 *  `env.PIPEDRIVE_API_BASE`: a request URL carries the token, and the base
 *  override points at a local stub whose host is not where a human should be
 *  sent (plan §1 decision 12). */
export function pipedriveDealUrl(dealId: number): string {
  return `${new URL(PIPEDRIVE_API_BASE_DEFAULT).origin}/deal/${dealId}`;
}

/** GET /deals/:id reduced to who owns it, for the agents' ownership guard
 *  (2026-10-07): Adam Stone may only write to a lead on a deal it owns. */
export async function getDealOwner(env: Env, dealId: number): Promise<PipedriveResult<{ owner_id: number | null; status: string; pipeline_id: number | null }>> {
  const res = await call<{ id?: unknown; user_id?: unknown; status?: unknown; pipeline_id?: unknown } | null>(env, "GET", `/deals/${dealId}`, {}, undefined);
  if (!res.ok) return res;
  const d = res.data;
  if (!d || typeof d.id !== "number") return { ok: false, detail: `pipedrive_deal_missing: ${dealId}`, retryable: false };
  return { ok: true, data: { owner_id: refId(d.user_id), status: typeof d.status === "string" ? d.status : "open", pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null } };
}

/** GET /activities/:id reduced to its owner, for the activity guard: Adam
 *  Stone may only update or complete activities assigned to Adam Stone. */
export async function getActivityOwner(env: Env, activityId: number): Promise<PipedriveResult<{ owner_id: number | null; deal_id: number | null }>> {
  const res = await call<{ id?: unknown; user_id?: unknown; deal_id?: unknown } | null>(env, "GET", `/activities/${activityId}`, {}, undefined);
  if (!res.ok) return res;
  const a = res.data;
  if (!a || typeof a.id !== "number") return { ok: false, detail: `pipedrive_activity_missing: ${activityId}`, retryable: false };
  return { ok: true, data: { owner_id: refId(a.user_id), deal_id: refId(a.deal_id) } };
}

export interface OpenActivity { id: number; subject: string; type: string | null; due_date: string | null; deal_id: number | null }

/** Open activities owned by `userId` with a due date in [from, to] (v1 list,
 *  one page of up to 500), for the self-assigned call-task sweep. */
export async function listOpenActivitiesFor(env: Env, userId: number, from: string, to: string): Promise<PipedriveResult<OpenActivity[]>> {
  const res = await call<Record<string, unknown>[] | null>(env, "GET", "/activities", { user_id: String(userId), done: "0", start_date: from, end_date: to, limit: "500" }, undefined);
  if (!res.ok) return res;
  return {
    ok: true,
    data: (res.data ?? []).filter((a) => typeof a.id === "number").map((a) => ({
      id: a.id as number, subject: typeof a.subject === "string" ? a.subject : "", type: typeof a.type === "string" ? a.type : null,
      due_date: typeof a.due_date === "string" ? a.due_date : null, deal_id: refId(a.deal_id),
    })),
  };
}

/** DELETE /activities/:id (link-sequence cleanup, AC-SEQ tasks only). */
export async function deleteActivity(env: Env, activityId: number): Promise<PipedriveResult<true>> {
  const res = await call<unknown>(env, "DELETE", `/activities/${activityId}`, {}, undefined);
  return res.ok ? { ok: true, data: true } : res;
}

export async function reassignActivity(env: Env, activityId: number, userId: number): Promise<PipedriveResult<true>> {
  const res = await call<unknown>(env, "PUT", `/activities/${activityId}`, {}, { user_id: userId });
  return res.ok ? { ok: true, data: true } : res;
}

/** Open deals in one stage (v1 list, first page of 500), for the
 *  early-Demo-Held sweep. */
export async function listStageDeals(env: Env, stageId: number): Promise<PipedriveResult<{ id: number; update_time: string | null }[]>> {
  const res = await call<Record<string, unknown>[] | null>(env, "GET", "/deals", { stage_id: String(stageId), status: "open", limit: "500" }, undefined);
  if (!res.ok) return res;
  return { ok: true, data: (res.data ?? []).filter((d) => typeof d.id === "number").map((d) => ({ id: d.id as number, update_time: typeof d.update_time === "string" ? d.update_time : null })) };
}

/** Who last moved the deal into `stageId` (from the deal's change log). */
export async function lastStageMover(env: Env, dealId: number, stageId: number): Promise<PipedriveResult<number | null>> {
  const r = await lastStageEntry(env, dealId, stageId);
  return r.ok ? { ok: true, data: r.data ? r.data.user_id : null } : r;
}

/** The last move INTO `stageId` (who, from which stage) and whether that
 *  stage was ever left again by `revertedBy` back to `revertedTo` before it
 *  (i.e. a prior early-held revert). */
export async function lastStageEntry(env: Env, dealId: number, stageId: number, revertedTo?: number, revertedBy?: number): Promise<PipedriveResult<{ user_id: number; old_stage: number | null; log_time: string; reverted_before: boolean } | null>> {
  const res = await call<{ object?: string; data?: Record<string, unknown> }[] | null>(env, "GET", `/deals/${dealId}/flow`, { limit: "50" }, undefined);
  if (!res.ok) return res;
  const changes = (res.data ?? []).filter((f) => f.object === "dealChange" && f.data?.field_key === "stage_id")
    .sort((a, b) => String(a.data?.log_time).localeCompare(String(b.data?.log_time)));
  const moves = changes.filter((f) => String(f.data?.new_value) === String(stageId));
  const last = moves[moves.length - 1];
  if (!last) return { ok: true, data: null };
  const t = String(last.data?.log_time);
  const reverted_before = revertedTo !== undefined && changes.some((f) => String(f.data?.log_time) < t && String(f.data?.old_value) === String(stageId)
    && String(f.data?.new_value) === String(revertedTo) && Number(f.data?.user_id) === revertedBy);
  const ov = last.data?.old_value;
  return { ok: true, data: { user_id: Number(last.data?.user_id), old_stage: ov === null || ov === undefined || ov === "" ? null : Number(ov), log_time: t, reverted_before } };
}

/** Pipeline a stage belongs to (null when the stage is unknown/deleted). */
export async function stagePipeline(env: Env, stageId: number): Promise<PipedriveResult<number | null>> {
  const res = await call<{ pipeline_id?: unknown } | null>(env, "GET", `/stages/${stageId}`, {}, undefined);
  if (!res.ok) return res;
  const p = Number(res.data?.pipeline_id);
  return { ok: true, data: Number.isFinite(p) && p > 0 ? p : null };
}

export async function updateDealStage(env: Env, dealId: number, stageId: number): Promise<PipedriveResult<true>> {
  const res = await call<unknown>(env, "PUT", `/deals/${dealId}`, {}, { stage_id: stageId });
  return res.ok ? { ok: true, data: true } : res;
}

/** Name + primary email of a deal's person (auto-booking, 2026-10-15). */
const FREEMAIL = /^(?:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|proton|protonmail|gmx|mail|yandex|zoho|qq|163|126)\./i;

/** The lead's website for a booking form: the email domain unless it is a
 *  freemail provider. */
export function websiteFromEmail(email: string): string | null {
  const d = email.split("@")[1]?.toLowerCase().trim();
  return d && !FREEMAIL.test(d) ? `https://${d}` : null;
}

export async function getDealContact(env: Env, dealId: number): Promise<PipedriveResult<{ person_id: number; name: string; email: string; phone: string | null; website: string | null } | null>> {
  const deal = await getDealLite(env, dealId);
  if (!deal.ok) return deal;
  if (deal.data.person_id === null) return { ok: true, data: null };
  const res = await call<{ name?: unknown; first_name?: unknown; email?: unknown; phone?: unknown } | null>(env, "GET", `/persons/${deal.data.person_id}`, {}, undefined);
  if (!res.ok) return res;
  const p = res.data ?? {};
  const emails = Array.isArray(p.email) ? (p.email as { value?: unknown; primary?: unknown }[]) : [];
  const primary = emails.find((e) => e.primary === true && typeof e.value === "string") ?? emails.find((e) => typeof e.value === "string");
  const email = typeof primary?.value === "string" ? primary.value.trim() : "";
  const name = typeof p.first_name === "string" && p.first_name.trim() ? p.first_name.trim() : typeof p.name === "string" ? p.name.trim() : "";
  if (!email) return { ok: true, data: null };
  const phones = Array.isArray(p.phone) ? (p.phone as { value?: unknown; primary?: unknown }[]) : [];
  const ph = phones.find((e) => e.primary === true && typeof e.value === "string" && e.value.trim()) ?? phones.find((e) => typeof e.value === "string" && e.value.trim());
  const phone = typeof ph?.value === "string" ? ph.value.trim() : null;
  return { ok: true, data: { person_id: deal.data.person_id, name: name || email.split("@")[0], email, phone, website: websiteFromEmail(email) } };
}

/** The activity's subject, for guards that key on it (the "BFY YES" task
 *  exclusion, 2026-10-20). */
export async function getActivitySubject(env: Env, activityId: number): Promise<PipedriveResult<string>> {
  const res = await call<{ subject?: unknown } | null>(env, "GET", `/activities/${activityId}`, {}, undefined);
  if (!res.ok) return res;
  const a = res.data;
  if (!a || typeof a.subject !== "string") return { ok: false, detail: `pipedrive_activity_subject_missing: ${activityId}`, retryable: false };
  return { ok: true, data: a.subject };
}

// ── Calendly booking webhook (run af4b2396) ──────────────────
//
// The booking drain (src/bookingflow.ts) upgrades or completes a VIP DEMO,
// matches a lead by company domain, and reads a deal's stage AND owner in
// one GET. Same call() path as everything above.

/** The fields PUT /activities/:id may carry. Each is sent only when defined,
 *  so a cancel ({done:true}) cannot clobber the subject or the owner. */
export interface ActivityPatch {
  type?: string;
  subject?: string;
  user_id?: number;
  /** `YYYY-MM-DD`, UTC like performBooking. */
  due_date?: string;
  /** `HH:MM`, UTC. */
  due_time?: string;
  /** `HH:MM`. */
  duration?: string;
  /** Sent as v1's 1/0. */
  done?: boolean;
  /** HTML. The caller escapes. */
  note?: string;
}

/** PUT /activities/:id with only the defined keys, in a fixed order. A 404
 *  is terminal by the usual rule; the drain falls back to POST on it. */
export async function updateActivity(
  env: Env,
  activityId: number,
  patch: ActivityPatch,
): Promise<PipedriveResult<number>> {
  const body: Record<string, unknown> = {};
  for (const k of ["type", "subject", "user_id", "due_date", "due_time", "duration"] as const) {
    if (patch[k] !== undefined) body[k] = patch[k];
  }
  if (patch.done !== undefined) body.done = patch.done ? 1 : 0;
  if (patch.note !== undefined) body.note = patch.note;
  return createdId(
    await call<CreatedId>(env, "PUT", `/activities/${activityId}`, {}, body),
    "activity_update",
  );
}

interface DomainSearchData {
  items?: { item?: { id?: unknown; emails?: unknown; primary_email?: unknown } }[];
}

/** A person found by company domain, with the email that matched. */
export interface DomainPerson {
  id: number;
  email: string;
  /** Every email of the person on the domain (the reply tie-break). */
  emails: string[];
}

/** GET /persons/search on the email field with exact_match=false, then
 *  KEPT ONLY when an email really ends `@domain` (R13): the fuzzy search
 *  answers `acme.co` for `acme.com` and `notacme.com` too, and a wrong deal
 *  is worse than no deal. Distinct ids, at most BOOKING_DOMAIN_PERSONS_MAX.
 *  An empty or dotless domain answers [] without a call. */
export async function findPersonsByEmailDomain(
  env: Env,
  rawDomain: string,
): Promise<PipedriveResult<DomainPerson[]>> {
  const domain = rawDomain.trim().toLowerCase().replace(/^@/, "");
  if (!domain.includes(".")) return { ok: true, data: [] };
  const res = await call<DomainSearchData>(env, "GET", "/persons/search", {
    term: domain,
    fields: "email",
    exact_match: "false",
    limit: String(BOOKING_DOMAIN_SEARCH_LIMIT),
  }, undefined);
  if (!res.ok) return res;
  const suffix = `@${domain}`;
  const out: DomainPerson[] = [];
  for (const { item } of res.data?.items ?? []) {
    if (!item || typeof item.id !== "number" || out.some((p) => p.id === item.id)) continue;
    const emails = [item.primary_email, ...(Array.isArray(item.emails) ? item.emails : [])]
      .map((e) => (typeof e === "string" ? e : (e as { value?: unknown } | null)?.value))
      .filter((e): e is string => typeof e === "string")
      .map((e) => e.trim().toLowerCase());
    const hits = emails.filter((e) => e.endsWith(suffix));
    if (hits.length === 0) continue;
    out.push({ id: item.id, email: hits[0], emails: [...new Set(hits)] });
    if (out.length >= BOOKING_DOMAIN_PERSONS_MAX) break;
  }
  return { ok: true, data: out };
}

// ── Booking matcher fallbacks (2026-11-05) ────────────────────────────────
// Read-only searches the matcher tries after email + domain. Each answers
// candidates only; the matcher decides (and never creates anything).

/** Digits only. */
export function phoneDigits(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D+/g, "");
}

/** Same phone: the last min(10, both lengths) digits agree, at least 7 of
 *  them (a country-code-less copy still matches; "123" never does). */
export function samePhone(a: string, b: string): boolean {
  const x = phoneDigits(a), y = phoneDigits(b);
  const n = Math.min(10, x.length, y.length);
  return n >= 7 && x.slice(-n) === y.slice(-n);
}

interface PersonSearchData {
  items?: { item?: { id?: unknown; name?: unknown; phones?: unknown } }[];
}

/** Persons whose phone is the booking's phone: a fuzzy search on the last
 *  10 digits, then KEPT only when a stored phone really matches. Fewer than
 *  7 digits answers [] without a call. */
export async function findPersonsByPhone(env: Env, phone: string): Promise<PipedriveResult<number[]>> {
  const digits = phoneDigits(phone);
  if (digits.length < 7) return { ok: true, data: [] };
  const res = await call<PersonSearchData>(env, "GET", "/persons/search", {
    term: digits.slice(-10), fields: "phone", exact_match: "false", limit: "10",
  }, undefined);
  if (!res.ok) return res;
  const out: number[] = [];
  for (const { item } of res.data?.items ?? []) {
    if (!item || typeof item.id !== "number" || out.includes(item.id)) continue;
    const phones = (Array.isArray(item.phones) ? item.phones : [])
      .map((p) => (typeof p === "string" ? p : (p as { value?: unknown } | null)?.value))
      .filter((p): p is string => typeof p === "string");
    if (phones.some((p) => samePhone(p, digits))) out.push(item.id);
  }
  return { ok: true, data: out };
}

/** Persons named exactly `name` (case-insensitive, whitespace-normalised). */
export async function findPersonsByName(env: Env, name: string): Promise<PipedriveResult<number[]>> {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const want = norm(name);
  if (want.length < 3) return { ok: true, data: [] };
  const res = await call<PersonSearchData>(env, "GET", "/persons/search", {
    term: want, fields: "name", exact_match: "true", limit: "10",
  }, undefined);
  if (!res.ok) return res;
  const out: number[] = [];
  for (const { item } of res.data?.items ?? []) {
    if (!item || typeof item.id !== "number" || out.includes(item.id)) continue;
    if (typeof item.name === "string" && norm(item.name) === want) out.push(item.id);
  }
  return { ok: true, data: out };
}

/** An organization search hit. */
export interface OrgHit { id: number; name: string; custom_fields: string[] }

interface OrgSearchData {
  items?: { item?: { id?: unknown; name?: unknown; custom_fields?: unknown } }[];
}

/** GET /organizations/search on `fields` (custom_fields carries Website,
 *  name the company name), fuzzy; the caller filters. */
export async function searchOrganizations(
  env: Env,
  term: string,
  fields: "custom_fields" | "name",
): Promise<PipedriveResult<OrgHit[]>> {
  const t = term.trim();
  if (t.length < 3) return { ok: true, data: [] };
  const res = await call<OrgSearchData>(env, "GET", "/organizations/search", {
    term: t, fields, exact_match: "false", limit: "10",
  }, undefined);
  if (!res.ok) return res;
  const out: OrgHit[] = [];
  for (const { item } of res.data?.items ?? []) {
    if (!item || typeof item.id !== "number" || out.some((o) => o.id === item.id)) continue;
    const cf = Array.isArray(item.custom_fields) ? item.custom_fields.filter((c): c is string => typeof c === "string") : [];
    out.push({ id: item.id, name: typeof item.name === "string" ? item.name : "", custom_fields: cf });
  }
  return { ok: true, data: out };
}

/** Everything the booking drain decides on, from ONE GET /deals/:id: open?
 *  right pipeline? stage still before Qualified (forward-only)? owner
 *  already the AE? DealLite stays as it is because the audit pins it. */
export interface DealState {
  id: number;
  /** `open | won | lost | deleted`; `"open"` when v1 omits it. */
  status: string;
  pipeline_id: number | null;
  stage_id: number | null;
  owner_id: number | null;
  person_id: number | null;
  /** As v1 sends it. */
  update_time: string | null;
}

/** GET /deals/:id. A 200 with no deal is terminal `pipedrive_deal_missing`,
 *  which dealMissing() reads as gone, the same as a 404/410. */
export async function getDealState(env: Env, dealId: number): Promise<PipedriveResult<DealState>> {
  const res = await call<Record<string, unknown> | null>(env, "GET", `/deals/${dealId}`, {}, undefined);
  if (!res.ok) return res;
  const d = res.data;
  if (!d || typeof d.id !== "number") {
    return { ok: false, detail: `pipedrive_deal_missing: ${dealId}`, retryable: false };
  }
  return {
    ok: true,
    data: {
      id: d.id,
      status: typeof d.status === "string" ? d.status : "open",
      pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : null,
      stage_id: typeof d.stage_id === "number" ? d.stage_id : null,
      owner_id: refId(d.user_id),
      person_id: refId(d.person_id),
      update_time: typeof d.update_time === "string" ? d.update_time : null,
    },
  };
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The VIP DEMO `duration` (`HH:MM`). GAP-PROC-4 order: end - start when
 *  Calendly sent a usable end, else the event type's minutes, else
 *  BOOKING_DEFAULT_DURATION_MINUTES. */
export function meetingDuration(
  startIso: string,
  endIso: string | null,
  eventTypeMinutes: number | null,
): string {
  const ms = endIso === null ? NaN : Date.parse(endIso) - Date.parse(startIso);
  let minutes = BOOKING_DEFAULT_DURATION_MINUTES;
  if (ms > 0) minutes = Math.round(ms / 60000);
  else if (eventTypeMinutes !== null && Number.isFinite(eventTypeMinutes) && eventTypeMinutes > 0) {
    minutes = Math.round(eventTypeMinutes);
  }
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

/** An activity's due instant in epoch ms (v1 date + time are UTC), or null
 *  when it has no time: an all-day activity is never "the same start". */
export function activityStartMs(a: Pick<PipedriveActivity, "due_date" | "due_time">): number | null {
  if (!a.due_date || !a.due_time) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.due_date) || !/^\d{2}:\d{2}$/.test(a.due_time)) return null;
  const t = Date.parse(`${a.due_date}T${a.due_time}:00Z`);
  return Number.isNaN(t) ? null : t;
}

/** GAP-PROC-3: the activity is due within ±minutes (inclusive) of `startIso`. */
export function dueNear(
  a: Pick<PipedriveActivity, "due_date" | "due_time">,
  startIso: string,
  minutes = BOOKING_ACTIVITY_MATCH_MINUTES,
): boolean {
  const at = activityStartMs(a);
  const start = Date.parse(startIso);
  return at !== null && !Number.isNaN(start) && Math.abs(at - start) <= minutes * 60000;
}

/** Full Funnel (2026-11-03): won deals of one pipeline whose won_time falls
 *  in [startDate, startDate + days), via GET /deals/timeline (one call).
 *  `won_time` is Pipedrive's UTC "YYYY-MM-DD HH:MM:SS". Read-only. */
export async function listWonDeals(
  env: Env, pipelineId: number, startDate: string, days: number,
): Promise<PipedriveResult<{ id: number; won_time: string }[]>> {
  const res = await call<{ deals?: Record<string, unknown>[] | null }[] | null>(env, "GET", "/deals/timeline", {
    start_date: startDate, interval: "day", amount: String(days), field_key: "won_time",
    pipeline_id: String(pipelineId), exclude_deals: "0",
  }, undefined);
  if (!res.ok) return res;
  const out = new Map<number, string>();
  for (const p of res.data ?? []) for (const d of p.deals ?? []) {
    if (typeof d.id === "number" && d.status === "won" && typeof d.won_time === "string") out.set(d.id, d.won_time);
  }
  return { ok: true, data: [...out].map(([id, won_time]) => ({ id, won_time })) };
}

export interface DoneActivity { id: number; deal_id: number | null; due_date: string; due_time: string | null }

/** Full Funnel: every DONE activity of `type` due in [from, to] (all users),
 *  paged 500 at a time up to `maxPages`. `complete` is false when the cap
 *  cut the listing short. Read-only. */
export async function listDoneActivities(
  env: Env, type: string, from: string, to: string, maxPages = 4,
): Promise<PipedriveResult<{ items: DoneActivity[]; complete: boolean }>> {
  const items: DoneActivity[] = [];
  let start = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } } }>(
      env, "GET", "/activities", { type, done: "1", user_id: "0", start_date: from, end_date: to, limit: "500", start: String(start) });
    if (!res.ok) return res;
    for (const a of res.data.data ?? []) {
      if (typeof a.id !== "number" || typeof a.due_date !== "string" || a.done !== true) continue;
      items.push({ id: a.id, deal_id: typeof a.deal_id === "number" ? a.deal_id : null, due_date: a.due_date,
        due_time: typeof a.due_time === "string" && a.due_time ? a.due_time : null });
    }
    const pg = res.data.additional_data?.pagination;
    if (!pg?.more_items_in_collection) return { ok: true, data: { items, complete: true } };
    start = pg.next_start ?? start + 500;
  }
  return { ok: true, data: { items, complete: false } };
}

/** Cold Calling sync (2026-11-09): one page of GET /api/v2/deals for a
 *  pipeline, newest update_time first. Cursor paging; never throws. */
export interface CallDeal {
  id: number; title: string | null; owner_id: number | null; pipeline_id: number; stage_id: number;
  stage_change_time: string | null; update_time: string | null;
}
export async function listPipelineDealsV2(
  env: Env, pipelineId: number, cursor: string | null, limit = 100,
): Promise<PipedriveResult<{ deals: CallDeal[]; next_cursor: string | null }>> {
  const q: Record<string, string> = { pipeline_id: String(pipelineId), sort_by: "update_time", sort_direction: "desc", limit: String(limit) };
  if (cursor) q.cursor = cursor;
  const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { next_cursor?: string | null } }>(env, "GET", "/v2/deals", q);
  if (!res.ok) return res;
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const deals = (res.data.data ?? []).filter((d) => typeof d.id === "number" && typeof d.stage_id === "number").map((d) => ({
    id: d.id as number, title: str(d.title), owner_id: num(d.owner_id), pipeline_id: num(d.pipeline_id) ?? pipelineId,
    stage_id: d.stage_id as number, stage_change_time: str(d.stage_change_time), update_time: str(d.update_time),
  }));
  return { ok: true, data: { deals, next_cursor: res.data.additional_data?.next_cursor ?? null } };
}

// ── Demos over time (2026-11-10, src/demotrend.ts). GET only. ──────────────

/** One page of GET /v1/activities?type=..&user_id=0 by DUE date window
 *  (backfill). Offset paging, 500 per page. Raw rows; the caller parses. */
export async function listActivitiesByDue(
  env: Env, type: string, from: string, to: string, start: number,
): Promise<PipedriveResult<{ items: Record<string, unknown>[]; next_start: number | null }>> {
  const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } } }>(
    env, "GET", "/activities", { type, user_id: "0", start_date: from, end_date: to, limit: "500", start: String(start) });
  if (!res.ok) return res;
  const pg = res.data.additional_data?.pagination;
  return { ok: true, data: { items: res.data.data ?? [], next_start: pg?.more_items_in_collection ? (pg.next_start ?? start + 500) : null } };
}

/** One page of GET /v1/activities/collection?type=..&since=.. (incremental):
 *  every user's activities with update_time >= since, cursor paged by id. */
export async function listActivitiesSince(
  env: Env, type: string, since: string, cursor: string | null,
): Promise<PipedriveResult<{ items: Record<string, unknown>[]; next_cursor: string | null }>> {
  const q: Record<string, string> = { type, since, limit: "500" };
  if (cursor) q.cursor = cursor;
  const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { next_cursor?: string | null } }>(
    env, "GET", "/activities/collection", q);
  if (!res.ok) return res;
  return { ok: true, data: { items: res.data.data ?? [], next_cursor: res.data.additional_data?.next_cursor ?? null } };
}

/** GET /api/v2/deals?ids= (up to 100): deal id -> current pipeline. Deleted
 *  deals are simply absent from the answer. */
export async function getDealPipelines(env: Env, ids: number[]): Promise<PipedriveResult<Map<number, number>>> {
  const res = await callRaw<{ data?: Record<string, unknown>[] | null }>(
    env, "GET", "/v2/deals", { ids: ids.slice(0, 100).join(","), limit: "100" });
  if (!res.ok) return res;
  const m = new Map<number, number>();
  for (const d of res.data.data ?? []) if (typeof d.id === "number" && typeof d.pipeline_id === "number") m.set(d.id, d.pipeline_id);
  return { ok: true, data: m };
}

/** Won deals (2026-11-10, src/demotrend.ts): one page of GET /api/v2/deals
 *  ?status=won&updated_since=..&sort_by=update_time asc, ALL pipelines. */
export async function listWonDealsSince(
  env: Env, since: string, cursor: string | null,
): Promise<PipedriveResult<{ items: Record<string, unknown>[]; next_cursor: string | null }>> {
  const q: Record<string, string> = { status: "won", updated_since: since, sort_by: "update_time", sort_direction: "asc", limit: "500" };
  if (cursor) q.cursor = cursor;
  const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { next_cursor?: string | null } }>(env, "GET", "/v2/deals", q);
  if (!res.ok) return res;
  return { ok: true, data: { items: res.data.data ?? [], next_cursor: res.data.additional_data?.next_cursor ?? null } };
}

// ── Cold Calling by Deal Source (2026-11-13, src/callweek.ts). GET only. ─────────

/** One page of GET /api/v2/deals?pipeline_id=..&updated_since=.. (cursor),
 *  500 per page; only id, pipeline and the raw custom_fields come back. */
export async function listDealsUpdatedSinceV2(
  env: Env, pipelineId: number, since: string, cursor: string | null,
): Promise<PipedriveResult<{ deals: { id: number; pipeline_id: number; custom_fields: Record<string, unknown> }[]; next_cursor: string | null }>> {
  const q: Record<string, string> = { pipeline_id: String(pipelineId), updated_since: since, limit: "500" };
  if (cursor) q.cursor = cursor;
  const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { next_cursor?: string | null } }>(env, "GET", "/v2/deals", q);
  if (!res.ok) return res;
  const deals = (res.data.data ?? []).filter((d) => typeof d.id === "number").map((d) => ({
    id: d.id as number, pipeline_id: typeof d.pipeline_id === "number" ? d.pipeline_id : pipelineId,
    custom_fields: (d.custom_fields && typeof d.custom_fields === "object" ? d.custom_fields : {}) as Record<string, unknown>,
  }));
  return { ok: true, data: { deals, next_cursor: res.data.additional_data?.next_cursor ?? null } };
}

/** Every stage_id change of a deal (v1 flow, items=dealChange, one page of 500). */
export async function listDealStageChanges(env: Env, dealId: number): Promise<PipedriveResult<{ stage_id: number; log_time: string; user_id: number | null }[]>> {
  const res = await call<{ object?: string; data?: Record<string, unknown> }[] | null>(env, "GET", `/deals/${dealId}/flow`, { limit: "500", items: "dealChange" }, undefined);
  if (!res.ok) return res;
  return { ok: true, data: (res.data ?? []).filter((f) => f.data?.field_key === "stage_id").map((f) => ({
    stage_id: Number(f.data?.new_value ?? 0), log_time: String(f.data?.log_time ?? ""),
    user_id: f.data?.user_id === undefined || f.data?.user_id === null ? null : Number(f.data.user_id),
  })) };
}

// ── Full Funnel Demos Booked (2026-11-25, src/funnelbooked.ts) ──────────────
// GET a saved filter, create/update Outbound Deck's OWN shadow filter (the only
// writes, never to anyone else's filter), list its deals, read a deal's
// stage history.

/** GET /filters/{id}: the raw `conditions` (null when the filter has none). */
export async function getFilterConditions(env: Env, filterId: number): Promise<PipedriveResult<unknown>> {
  const res = await call<{ conditions?: unknown } | null>(env, "GET", `/filters/${filterId}`, {}, undefined);
  return res.ok ? { ok: true, data: res.data?.conditions ?? null } : res;
}

/** POST /filters (type deals) -> the new filter id. */
export async function createDealFilter(env: Env, name: string, conditions: unknown): Promise<PipedriveResult<number>> {
  const res = await call<{ id?: unknown } | null>(env, "POST", "/filters", {}, { name, type: "deals", conditions });
  if (!res.ok) return res;
  return typeof res.data?.id === "number" ? { ok: true, data: res.data.id } : { ok: false, detail: "pipedrive_no_filter_id", retryable: false };
}

/** PUT /filters/{id} {conditions}. `missing` = the filter is gone (404 / not found). */
export async function updateFilterConditions(env: Env, filterId: number, conditions: unknown): Promise<PipedriveResult<true> & { missing?: boolean }> {
  const res = await call<unknown>(env, "PUT", `/filters/${filterId}`, {}, { conditions });
  if (res.ok) return { ok: true, data: true };
  return { ...res, missing: /pipedrive_404|not found/i.test(res.detail) };
}

export interface FilterDeal {
  id: number; stage_id: number | null; pipeline_id: number | null;
  add_time: string | null; stage_change_time: string | null; fields: Record<string, unknown>;
}
export const FILTER_DEAL_PAGES_MAX = 10;

/** GET /deals?filter_id=..&status=all_not_deleted, 500 per page, paged.
 *  `complete` false = more than FILTER_DEAL_PAGES_MAX pages. */
export async function listFilterDeals(env: Env, filterId: number): Promise<PipedriveResult<{ deals: FilterDeal[]; complete: boolean; pages: number }>> {
  const deals: FilterDeal[] = [];
  let start = 0;
  for (let page = 1; page <= FILTER_DEAL_PAGES_MAX; page++) {
    const res = await callRaw<{ data?: Record<string, unknown>[] | null; additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } } }>(
      env, "GET", "/deals", { filter_id: String(filterId), status: "all_not_deleted", limit: "500", start: String(start) });
    if (!res.ok) return res;
    for (const d of res.data.data ?? []) {
      if (typeof d.id !== "number") continue;
      const num = (v: unknown) => (typeof v === "number" ? v : null);
      const str = (v: unknown) => (typeof v === "string" && v ? v : null);
      deals.push({ id: d.id, stage_id: num(d.stage_id), pipeline_id: num(d.pipeline_id), add_time: str(d.add_time), stage_change_time: str(d.stage_change_time), fields: d });
    }
    const p = res.data.additional_data?.pagination;
    if (!p?.more_items_in_collection) return { ok: true, data: { deals, complete: true, pages: page } };
    start = typeof p.next_start === "number" ? p.next_start : start + 500;
  }
  return { ok: true, data: { deals, complete: false, pages: FILTER_DEAL_PAGES_MAX } };
}

/** A deal's stage_id changes, oldest first: [log_time, old, new] (v1 flow,
 *  items=dealChange, 500 per page, at most 4 pages). */
export async function getDealStageFlow(env: Env, dealId: number): Promise<PipedriveResult<[string, number | null, number | null][]>> {
  const out: [string, number | null, number | null][] = [];
  const n = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  let start = 0;
  for (let page = 0; page < 4; page++) {
    const res = await callRaw<{ data?: { object?: string; timestamp?: string; data?: Record<string, unknown> }[] | null; additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } } }>(
      env, "GET", `/deals/${dealId}/flow`, { limit: "500", items: "dealChange", start: String(start) });
    if (!res.ok) return res;
    for (const f of res.data.data ?? []) {
      if (f.object !== "dealChange" || f.data?.field_key !== "stage_id") continue;
      const t = String(f.data.log_time ?? f.timestamp ?? "");
      if (t) out.push([t, n(f.data.old_value), n(f.data.new_value)]);
    }
    const p = res.data.additional_data?.pagination;
    if (!p?.more_items_in_collection) break;
    if (page === 3) return { ok: false, detail: "flow_page_cap", retryable: false };
    start = typeof p.next_start === "number" ? p.next_start : start + 500;
  }
  return { ok: true, data: out.sort((a, b) => a[0].localeCompare(b[0])) };
}

// ---------------------------------------------------------------------------
// Lead Responses status lookup (2026-11-28) — READ-ONLY helpers.
// Additive: no existing caller changes behaviour.
// ---------------------------------------------------------------------------

export interface PdPersonBrief { id: number; name: string | null }

/** GET /persons/search — every exact-email person with its display name. */
export async function findPersonsByEmailDetailed(
  env: Env,
  email: string,
): Promise<PipedriveResult<PdPersonBrief[]>> {
  const res = await call<SearchData>(
    env, "GET", "/persons/search",
    { term: email, fields: "email", exact_match: "true", limit: String(PERSONS_BY_EMAIL_MAX) },
    undefined,
  );
  if (!res.ok) return res;
  const out: PdPersonBrief[] = [];
  for (const it of res.data?.items ?? []) {
    const id = it?.item?.id;
    if (typeof id === "number" && !out.some((p) => p.id === id)) {
      const nm = (it as { item?: { name?: unknown } })?.item?.name;
      out.push({ id, name: typeof nm === "string" ? nm : null });
    }
  }
  return { ok: true, data: out };
}

export interface PdDealBrief {
  id: number; status: string | null; title: string | null;
  value: number | null; currency: string | null;
  update_time: string | null; add_time: string | null;
}

/** GET /persons/:id/deals — all not-deleted deals with titles and times. */
export async function findDealsForPersonDetailed(
  env: Env,
  personId: number,
): Promise<PipedriveResult<PdDealBrief[]>> {
  const res = await call<(Record<string, unknown>)[] | null>(
    env, "GET", `/persons/${personId}/deals`, { status: "all_not_deleted", limit: "100" }, undefined,
  );
  if (!res.ok) return res;
  const out: PdDealBrief[] = [];
  for (const d of res.data ?? []) {
    if (typeof d.id !== "number") continue;
    out.push({
      id: d.id,
      status: typeof d.status === "string" ? d.status : null,
      title: typeof d.title === "string" ? d.title : null,
      value: typeof d.value === "number" ? d.value : null,
      currency: typeof d.currency === "string" ? d.currency : null,
      update_time: typeof d.update_time === "string" ? d.update_time
        : (typeof d.add_time === "string" ? d.add_time : null),
      add_time: typeof d.add_time === "string" ? d.add_time : null,
    });
  }
  return { ok: true, data: out };
}

/** GET /leads?person_id= — the person's Pipedrive leads (status ladder). */
export async function findLeadsForPerson(
  env: Env,
  personId: number,
): Promise<PipedriveResult<Array<{ id: string | null; status: string | null; title: string | null }>>> {
  const res = await call<(Record<string, unknown>)[]>(
    env, "GET", "/leads", { person_id: String(personId), limit: "10" }, undefined,
  );
  if (!res.ok) return res;
  return {
    ok: true,
    data: (res.data ?? []).map((l) => ({
      id: typeof l.id === "string" ? l.id : null,
      status: typeof l.status === "string" ? l.status : null,
      title: typeof l.title === "string" ? l.title : null,
    })),
  };
}
