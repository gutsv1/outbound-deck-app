// Calendly Scheduling API client (2026-10-07). The agents used to send a
// calendly.com/<org>/<slug> link; now Outbound Deck books the slot itself with
// POST /invitees, so the lead gets a real Calendly invite with the meeting
// link. One Personal Access Token per Calendly organisation (types.ts Env).

import { BOOKING_FETCH_TIMEOUT_MS, type Env } from "./types";

const API = "https://api.calendly.com";

export interface CalendlyLink { org: string; slug: string; url: string }

/** "https://calendly.com/demos-example/pick-a-time-for-a-demo?x=1" ->
 *  {org: "demos-example", slug: "pick-a-time-for-a-demo"}. */
export function parseSchedulingUrl(raw: string): CalendlyLink | null {
  const m = /calendly\.com\/([a-z0-9-]+)\/([a-z0-9-]+)/i.exec(raw);
  if (!m) return null;
  return { org: m[1].toLowerCase(), slug: m[2].toLowerCase(), url: `https://calendly.com/${m[1].toLowerCase()}/${m[2].toLowerCase()}` };
}

/** The org-specific token when set, else the organisation-wide admin token
 *  (CALENDLY_PAT): Westpeak's inlume, demos-example, salescanyon-ai and
 *  pelicaniq pages are all teams of one Calendly organisation. */
export function tokenFor(env: Env, org: string): string | null {
  const key = `CALENDLY_PAT_${org.toUpperCase().replace(/-/g, "_")}` as keyof Env;
  const v = env[key];
  if (typeof v === "string" && v.length > 0) return v;
  return typeof env.CALENDLY_PAT === "string" && env.CALENDLY_PAT.length > 0 ? env.CALENDLY_PAT : null;
}

export type CalendlyResult<T> = { ok: true; data: T } | { ok: false; status: number; detail: string };

/** `timeoutMs` aborts the request (headers and body) and answers status 0
 *  `calendly_timeout`, a retryable outcome. Omitted = no deadline, as the
 *  book-demo path has always run. */
async function cal<T>(env: Env, token: string, method: "GET" | "POST" | "DELETE", path: string, body?: unknown, timeoutMs?: number): Promise<CalendlyResult<T>> {
  const base = env.CALENDLY_API_BASE || API;
  const timedOut = (e: unknown) => (e as { name?: unknown } | null)?.name === "TimeoutError";
  let res: Response;
  try {
    res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "OutboundDeck/1.0" },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch (e) {
    if (timedOut(e)) return { ok: false, status: 0, detail: `calendly_timeout: no answer in ${(timeoutMs ?? 0) / 1000}s` };
    return { ok: false, status: 0, detail: `calendly_network: ${String(e).slice(0, 120)}` };
  }
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    if (timedOut(e)) return { ok: false, status: 0, detail: `calendly_timeout: no answer in ${(timeoutMs ?? 0) / 1000}s` };
    return { ok: false, status: 0, detail: `calendly_network: ${String(e).slice(0, 120)}` };
  }
  if (!res.ok) return { ok: false, status: res.status, detail: `calendly_${res.status}: ${text.slice(0, 300)}` };
  // DELETE answers 204 with no body.
  if (res.status === 204 || (method === "DELETE" && text === "")) return { ok: true, data: null as T };
  try {
    return { ok: true, data: JSON.parse(text) as T };
  } catch {
    return { ok: false, status: res.status, detail: "calendly_bad_json" };
  }
}

/** An enabled invitee question on the event type (Calendly `custom_questions`). */
export interface EventQuestion { name: string; type: string; position: number; required: boolean; choices: string[] }
export interface EventTypeInfo { uri: string; duration: number; location_kind: string | null; owner_email: string | null; questions?: EventQuestion[] }

/** Finds the event type behind a scheduling link: /users/me -> organisation
 *  -> /event_types?organization=... matched on scheduling_url. */
/** Event types barely change; the reply guard looks one up per draft, so
 *  cache per isolate for an hour (keyed by link) to avoid re-paging ~300
 *  event types on every call. */
const ET_CACHE = new Map<string, { at: number; info: EventTypeInfo }>();
const ET_TTL_MS = 3600_000;
/** eventTypeByUri()'s cache, keyed by the event type's uuid. */
const ET_URI_CACHE = new Map<string, { at: number; info: EventTypeRoute }>();
/** Tests only: forget cached event types. */
export function clearEventTypeCache(): void { ET_CACHE.clear(); ET_URI_CACHE.clear(); }

export async function findEventType(env: Env, token: string, link: CalendlyLink): Promise<CalendlyResult<EventTypeInfo>> {
  const hit = ET_CACHE.get(link.url);
  if (hit && Date.now() - hit.at < ET_TTL_MS) return { ok: true, data: hit.info };
  const found = await findEventTypeUncached(env, token, link);
  if (found.ok) ET_CACHE.set(link.url, { at: Date.now(), info: found.data });
  return found;
}

async function findEventTypeUncached(env: Env, token: string, link: CalendlyLink): Promise<CalendlyResult<EventTypeInfo>> {
  const me = await cal<{ resource: { current_organization: string } }>(env, token, "GET", "/users/me");
  if (!me.ok) return me;
  let path = `/event_types?organization=${encodeURIComponent(me.data.resource.current_organization)}&count=100&active=true`;
  for (let page = 0; page < 10 && path; page++) {
    const r = await cal<{ collection: Record<string, unknown>[]; pagination: { next_page: string | null } }>(env, token, "GET", path);
    if (!r.ok) return r;
    for (const et of r.data.collection) {
      const url = String(et.scheduling_url ?? "").toLowerCase().replace(/\/$/, "");
      if (url === link.url) {
        const locs = Array.isArray(et.locations) ? (et.locations as { kind?: string }[]) : [];
        const profile = (et.profile ?? {}) as { owner?: string; type?: string };
        return {
          ok: true,
          data: {
            uri: String(et.uri), duration: Number(et.duration ?? 30),
            // One location: that one. Several (round robins list one per
            // host): Zoom when offered, which needs no invitee input.
            location_kind: locs.length === 1 && typeof locs[0].kind === "string" ? locs[0].kind
              : locs.some((l) => l.kind === "zoom_conference") ? "zoom_conference" : null,
            owner_email: typeof profile.owner === "string" && profile.owner.includes("@") ? profile.owner : null,
            questions: eventQuestions(et.custom_questions),
          },
        };
      }
    }
    const next = r.data.pagination?.next_page;
    path = next ? next.replace(env.CALENDLY_API_BASE || API, "") : "";
  }
  return { ok: false, status: 404, detail: `calendly_event_type_not_found: ${link.url}` };
}

/** Open start times (UTC ISO) for the event type between two instants. The
 *  API caps one request at 7 days. */
export async function availableTimes(env: Env, token: string, eventType: string, from: Date, to: Date): Promise<CalendlyResult<string[]>> {
  const q = `event_type=${encodeURIComponent(eventType)}&start_time=${from.toISOString()}&end_time=${to.toISOString()}`;
  const r = await cal<{ collection: { status: string; start_time: string }[] }>(env, token, "GET", `/event_type_available_times?${q}`);
  if (!r.ok) return r;
  return { ok: true, data: r.data.collection.filter((s) => s.status === "available").map((s) => s.start_time) };
}

export interface InviteeInput { name: string; email: string; timezone: string; phone?: string | null; website?: string | null }

function eventQuestions(raw: unknown): EventQuestion[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[]).filter((q) => q.enabled !== false && typeof q.name === "string").map((q) => ({
    name: String(q.name), type: String(q.type ?? "string"), position: Number(q.position ?? 0), required: q.required === true,
    choices: Array.isArray(q.answer_choices) ? (q.answer_choices as unknown[]).filter((c): c is string => typeof c === "string") : [],
  }));
}

/** Calendly's phone_number field wants an international number: keep a
 *  leading +, treat 10 bare digits (or 11 starting with 1) as North American. */
export function e164ish(raw: string): string {
  const t = raw.trim();
  const digits = t.replace(/\D/g, "");
  if (t.startsWith("+")) return `+${digits}`;
  if (t.startsWith("00") && digits.length > 8) return `+${digits.slice(2)}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return t;
}

/** 2026-10-16: every SDR event type requires "Phone Number" + "Website", and
 *  Calendly refused every booking ("Required Questions and Answers cannot be
 *  blank") -- zero bookings ever. Answer each REQUIRED question from what the
 *  deal knows: phone -> the person's phone, website/url -> their website (or
 *  their email domain), a choice -> its first option, anything else -> a short
 *  note. A required phone we do not have is returned as missing so the caller
 *  hands the lead to a human instead of inventing a number. */
export function answerQuestions(qs: EventQuestion[], inv: InviteeInput): { answers: { question: string; answer: string; position: number }[]; missing: string[] } {
  const answers: { question: string; answer: string; position: number }[] = [];
  const missing: string[] = [];
  for (const q of qs) {
    if (!q.required) continue;
    const n = q.name.toLowerCase();
    let a: string | null;
    if (q.type === "phone_number" || /phone|mobile|whatsapp/.test(n)) a = inv.phone?.trim() ? (q.type === "phone_number" ? e164ish(inv.phone) : inv.phone.trim()) : null;
    else if (/web\s?site|url|domain/.test(n)) a = inv.website?.trim() || "Not provided (booked by our team from your email)";
    else if (q.choices.length > 0) a = q.choices[0];
    else a = "Booked by our team from your email";
    if (a === null) missing.push(q.name); else answers.push({ question: q.name, answer: a, position: q.position });
  }
  return { answers, missing };
}
export interface Booking { event_uri: string; invitee_uri: string | null; cancel_url: string | null; reschedule_url: string | null }

export async function createInvitee(env: Env, token: string, et: EventTypeInfo, startUtc: string, invitee: InviteeInput, dealId: number): Promise<CalendlyResult<Booking>> {
  const body: Record<string, unknown> = {
    event_type: et.uri,
    start_time: startUtc,
    invitee: { name: invitee.name, email: invitee.email, timezone: invitee.timezone },
    // No `tracking`: Calendly rejects it unless all six utm/salesforce
    // fields are present (verified live 2026-10-07). The deal id travels in
    // the Pipedrive activity and sdr_calendly_bookings instead.
  };
  void dealId;
  if (et.location_kind) body.location = { kind: et.location_kind };
  const qa = answerQuestions(et.questions ?? [], invitee);
  if (qa.missing.length > 0) return { ok: false, status: 422, detail: `calendly_required_answer_missing: ${qa.missing.join(", ")}` };
  if (qa.answers.length > 0) body.questions_and_answers = qa.answers;
  const r = await cal<{ resource: Record<string, unknown> }>(env, token, "POST", "/invitees", body);
  if (!r.ok) return r;
  const x = r.data.resource;
  return {
    ok: true,
    data: {
      event_uri: String(x.event ?? ""), invitee_uri: typeof x.uri === "string" ? x.uri : null,
      cancel_url: typeof x.cancel_url === "string" ? x.cancel_url : null,
      reschedule_url: typeof x.reschedule_url === "string" ? x.reschedule_url : null,
    },
  };
}

/** The booked event's join link and host, for the Pipedrive activity. */
export async function scheduledEvent(env: Env, token: string, eventUri: string): Promise<CalendlyResult<{ join_url: string | null; host_email: string | null }>> {
  const r = await cal<{ resource: { location?: { join_url?: string }; event_memberships?: { user_email?: string }[] } }>(
    env, token, "GET", eventUri.replace(env.CALENDLY_API_BASE || API, ""),
  );
  if (!r.ok) return r;
  return { ok: true, data: { join_url: r.data.resource.location?.join_url ?? null, host_email: r.data.resource.event_memberships?.[0]?.user_email ?? null } };
}

// ── Booking webhook routing (run af4b2396) ───────────────────
//
// A webhook names its event type only by URI. The team slug of that type's
// scheduling_url (calendly.com/<team>/<page>) picks the route in
// CALENDLY_BOOKING_ROUTES; anything else is a personal calendar and ignored.
// A FAILED lookup is an error, never "no slug": a Calendly outage or a 404
// must delay or fail the booking, not silently ignore a real demo
// (HOOK-ROUTE-009, GAP-HOOK-2). Only successes are cached.

/** What the drain needs from an event type: the team slug (null when the
 *  scheduling_url is not a calendly.com/<team>/<page> link) and the length
 *  in minutes, the GAP-PROC-4 fallback when the event has no end time. */
export interface EventTypeRoute { team_slug: string | null; duration: number | null }

/** The uuid of `https://api.calendly.com/event_types/<uuid>`. Only the
 *  Calendly API host or the configured base is accepted, so a forged URI in
 *  a payload can never point the lookup (and its token) elsewhere. */
function eventTypeUuid(env: Env, uri: string): string | null {
  const m = /^(https?:\/\/[^/]+)(?:\/api\/v\d+)?\/event_types\/([A-Za-z0-9-]+)\/?$/.exec(uri.trim());
  if (!m) return null;
  const origin = m[1].toLowerCase();
  const allowed = [API, env.CALENDLY_API_BASE].filter((b): b is string => !!b).map((b) => b.replace(/^(https?:\/\/[^/]+).*$/i, "$1").toLowerCase());
  return allowed.includes(origin) ? m[2] : null;
}

/** GET /event_types/{uuid}, cached per isolate for ET_TTL_MS. */
export async function eventTypeByUri(env: Env, token: string, eventTypeUri: string): Promise<CalendlyResult<EventTypeRoute>> {
  const uuid = eventTypeUuid(env, eventTypeUri);
  if (uuid === null) return { ok: false, status: 400, detail: "calendly_event_type_uri_invalid" };
  const hit = ET_URI_CACHE.get(uuid);
  if (hit && Date.now() - hit.at < ET_TTL_MS) return { ok: true, data: hit.info };
  const r = await cal<{ resource?: { scheduling_url?: unknown; duration?: unknown } }>(
    env, token, "GET", `/event_types/${uuid}`, undefined, BOOKING_FETCH_TIMEOUT_MS,
  );
  if (!r.ok) return r;
  const url = r.data.resource?.scheduling_url;
  const minutes = Number(r.data.resource?.duration);
  const info: EventTypeRoute = {
    team_slug: typeof url === "string" ? (parseSchedulingUrl(url)?.org ?? null) : null,
    duration: Number.isFinite(minutes) && minutes > 0 ? minutes : null,
  };
  ET_URI_CACHE.set(uuid, { at: Date.now(), info });
  return { ok: true, data: info };
}

/** The team slug alone (lower case), for routing. */
export async function eventTypeTeamSlug(env: Env, token: string, eventTypeUri: string): Promise<CalendlyResult<string | null>> {
  const r = await eventTypeByUri(env, token, eventTypeUri);
  return r.ok ? { ok: true, data: r.data.team_slug } : r;
}

// ── Webhook subscriptions (go-live, 2026-10-29) ─────────────────────────────
//
// The org admin PAT lives only in the Worker, so the subscription that feeds
// /api/webhooks/calendly is managed from here (calendlysub.ts). The signing
// key goes up in the create body and never comes back out.

export interface WebhookSubscription {
  uri: string; callback_url: string; state: string; events: string[]; scope: string; created_at: string | null;
}

function toSubscription(r: Record<string, unknown>): WebhookSubscription {
  return {
    uri: String(r.uri ?? ""), callback_url: String(r.callback_url ?? ""), state: String(r.state ?? ""),
    events: Array.isArray(r.events) ? r.events.map(String) : [], scope: String(r.scope ?? ""),
    created_at: typeof r.created_at === "string" ? r.created_at : null,
  };
}

/** Every organization-scope subscription of the org, all pages. */
export async function listWebhookSubscriptions(env: Env, token: string, organization: string): Promise<CalendlyResult<WebhookSubscription[]>> {
  const out: WebhookSubscription[] = [];
  let path = `/webhook_subscriptions?organization=${encodeURIComponent(organization)}&scope=organization&count=100`;
  for (let page = 0; page < 10 && path; page++) {
    const r = await cal<{ collection: Record<string, unknown>[]; pagination?: { next_page?: string | null } }>(
      env, token, "GET", path, undefined, BOOKING_FETCH_TIMEOUT_MS,
    );
    if (!r.ok) return r;
    out.push(...r.data.collection.map(toSubscription));
    const next = r.data.pagination?.next_page;
    path = next ? next.replace(env.CALENDLY_API_BASE || API, "") : "";
  }
  return { ok: true, data: out };
}

export async function createWebhookSubscription(
  env: Env, token: string, body: { url: string; events: readonly string[]; organization: string; scope: "organization"; signing_key: string },
): Promise<CalendlyResult<WebhookSubscription>> {
  const r = await cal<{ resource: Record<string, unknown> }>(env, token, "POST", "/webhook_subscriptions", body, BOOKING_FETCH_TIMEOUT_MS);
  return r.ok ? { ok: true, data: toSubscription(r.data.resource) } : r;
}

/** DELETE by the subscription's own uri; only a Calendly-host uri is used. */
export async function deleteWebhookSubscription(env: Env, token: string, uri: string): Promise<CalendlyResult<null>> {
  const m = /\/webhook_subscriptions\/([A-Za-z0-9-]+)\/?$/.exec(uri);
  if (!m) return { ok: false, status: 400, detail: "calendly_subscription_uri_invalid" };
  return cal<null>(env, token, "DELETE", `/webhook_subscriptions/${m[1]}`, undefined, BOOKING_FETCH_TIMEOUT_MS);
}

/** Every member of the organisation: user uri + lower-cased email (AE Load). */
export async function listOrgMembers(env: Env, token: string, organization: string, timeoutMs = 5_000): Promise<CalendlyResult<{ uri: string; email: string; name: string | null }[]>> {
  const out: { uri: string; email: string; name: string | null }[] = [];
  let path = `/organization_memberships?organization=${encodeURIComponent(organization)}&count=100`;
  for (let page = 0; page < 10 && path; page++) {
    const r = await cal<{ collection: { user?: { uri?: string; email?: string; name?: string } }[]; pagination?: { next_page?: string | null } }>(
      env, token, "GET", path, undefined, timeoutMs,
    );
    if (!r.ok) return r;
    for (const m of r.data.collection ?? []) {
      if (m.user?.uri && m.user.email) out.push({ uri: m.user.uri, email: m.user.email.trim().toLowerCase(), name: m.user.name ?? null });
    }
    const next = r.data.pagination?.next_page;
    path = next ? next.replace(env.CALENDLY_API_BASE || API, "") : "";
  }
  return { ok: true, data: out };
}

/** A user's busy intervals (Calendly + connected calendars). Calendly caps the range at 7 days. */
export async function userBusyTimes(env: Env, token: string, userUri: string, from: Date, to: Date, timeoutMs = 5_000): Promise<CalendlyResult<{ start: string; end: string }[]>> {
  const q = `user=${encodeURIComponent(userUri)}&start_time=${encodeURIComponent(from.toISOString())}&end_time=${encodeURIComponent(to.toISOString())}`;
  const r = await cal<{ collection: { start_time?: string; end_time?: string }[] }>(env, token, "GET", `/user_busy_times?${q}`, undefined, timeoutMs);
  if (!r.ok) return r;
  return { ok: true, data: (r.data.collection ?? []).filter((b) => b.start_time && b.end_time).map((b) => ({ start: b.start_time!, end: b.end_time! })) };
}
