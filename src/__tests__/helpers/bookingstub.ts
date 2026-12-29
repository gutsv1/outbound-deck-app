// Shared fixtures for the Calendly booking webhook suites (TASK-004-003 on).
//
// The signature is computed with node:crypto, NOT with the module under
// test, so a bug in verifyCalendlySignature cannot also sign its own test
// envelopes. Synthetic leads only, never production PII.
//
// `stubBookingWorld` is the drain's whole outside world:
// Calendly, Pipedrive and Slack by origin, stateful, recorded, and it THROWS
// on any write the feature must never make (a deal or person create).

import { createHmac } from "node:crypto";
import { vi } from "vitest";
import { clearEventTypeCache } from "../../calendly";
import type { Harness } from "./harness";

export const SIGNING_KEY = "test-calendly-signing-key";
export const CALENDLY_PAT = "test-calendly-pat";
export const CALENDLY_STUB_BASE = "http://calendly.stub";
export const PIPEDRIVE_STUB_BASE = "http://pipedrive.stub/api/v1";
export const WEBHOOK_URL = "https://outbound-deck.test/api/webhooks/calendly";

/** Env key -> stub URL. Slack channel ids as the path, so a recorded call
 *  says which channel it went to. */
export const SLACK_STUB_URLS = {
  SLACK_WEBHOOK_BOOKINGS_OUTBOUND: "http://slack.stub/C0EXAMPL013",
  SLACK_WEBHOOK_BOOKINGS_PLQ: "http://slack.stub/C0EXAMPL016",
  SLACK_WEBHOOK_BOOKINGS_INLUME: "http://slack.stub/C0EXAMPL015",
  SLACK_WEBHOOK_BOOKINGS_NODEAL: "http://slack.stub/C0EXAMPL014",
} as const;

export type SlackSecretName = keyof typeof SLACK_STUB_URLS;

export const nowSec = (): number => Math.floor(Date.now() / 1000);

/** HMAC-SHA256(key, "<t>.<body>") as lowercase hex. */
export function calendlyHmac(body: string | Uint8Array, key = SIGNING_KEY, t: number | string = nowSec()): string {
  return createHmac("sha256", key)
    .update(`${t}.`)
    .update(body)
    .digest("hex");
}

/** The Calendly-Webhook-Signature header value: `t=<t>,v1=<hex>`. */
export function signCalendly(body: string | Uint8Array, key = SIGNING_KEY, t: number | string = nowSec()): string {
  return `t=${t},v1=${calendlyHmac(body, key, t)}`;
}

export interface EnvelopeOverrides {
  /** Scheduled-event id in every URI (default EV123). */
  ev?: string;
  /** Invitee id (default INV456). */
  inv?: string;
  /** Envelope-level keys (`event`, `created_at`, ...) merged on top. */
  envelope?: Record<string, unknown>;
  /** `payload` keys merged on top (shallow). */
  payload?: Record<string, unknown>;
  /** `payload.scheduled_event` keys merged on top (shallow). */
  scheduled_event?: Record<string, unknown>;
}

/** A Calendly webhook envelope v2 (spec 6.1). `kind` "created" is the
 *  booking; "canceled" carries a cancellation block. */
export function calendlyEnvelope(
  kind: "created" | "canceled" = "created",
  o: EnvelopeOverrides = {},
): Record<string, unknown> {
  const ev = o.ev ?? "EV123";
  const inv = o.inv ?? "INV456";
  const eventUri = `https://api.calendly.com/scheduled_events/${ev}`;
  const scheduled_event = {
    uri: eventUri,
    name: "Pick a time for a demo",
    start_time: "2026-11-05T17:00:00.000000Z",
    end_time: "2026-11-05T17:30:00.000000Z",
    event_type: "https://api.calendly.com/event_types/ET789",
    location: { type: "zoom", join_url: "https://zoom.us/j/000" },
    event_memberships: [{ user_email: "mark.ratner@westpeak.example", user_name: "Mark Ratner" }],
    ...o.scheduled_event,
  };
  const payload = {
    uri: `${eventUri}/invitees/${inv}`,
    email: "Dana@HarborBakeryCo.example",
    name: "Dana Whitfield",
    timezone: "America/Vancouver",
    text_reminder_number: "+1 604-555-0148",
    rescheduled: false,
    old_invitee: null,
    new_invitee: null,
    cancel_url: `https://calendly.com/cancellations/${inv}`,
    reschedule_url: `https://calendly.com/reschedulings/${inv}`,
    questions_and_answers: [
      { question: "Phone Number", answer: "+1 604-555-0148", position: 0 },
      { question: "Website", answer: "harborbakeryco.example", position: 1 },
    ],
    cancellation: kind === "canceled"
      ? { canceled_by: "Dana Whitfield", reason: "Need to move it", canceler_type: "invitee" }
      : null,
    ...o.payload,
    scheduled_event,
  };
  return {
    event: kind === "created" ? "invitee.created" : "invitee.canceled",
    created_at: "2026-10-30T16:58:01.000000Z",
    ...o.envelope,
    payload,
  };
}

export interface CalendlyRequestOptions {
  /** Signature timestamp (default now). */
  t?: number | string;
  key?: string;
  /** Exact header value; null sends no signature header at all. */
  signature?: string | null;
  method?: string;
  headers?: Record<string, string>;
}

/** A signed POST to the webhook. Objects are JSON-encoded; strings and
 *  bytes are sent (and signed) exactly as given. */
export function calendlyRequest(
  body: unknown = calendlyEnvelope(),
  o: CalendlyRequestOptions = {},
): Request {
  const raw = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
  const sig = o.signature === undefined ? signCalendly(raw, o.key, o.t) : o.signature;
  const method = o.method ?? "POST";
  return new Request(WEBHOOK_URL, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(sig === null ? {} : { "Calendly-Webhook-Signature": sig }),
      ...o.headers,
    },
    ...(method === "GET" || method === "HEAD" ? {} : { body: raw }),
  });
}

export interface BookingEnvOptions {
  /** null leaves CALENDLY_WEBHOOK_SIGNING_KEY unset. */
  signingKey?: string | null;
  /** null leaves CALENDLY_PAT unset. */
  pat?: string | null;
  /** Per-secret override (null = unset); false unsets all four. */
  slack?: Partial<Record<SlackSecretName, string | null>> | false;
}

/** Sets the booking bindings on the harness env (which is a plain mutable
 *  object, as bookdemo.test.ts relies on). Stub bases point at the
 *  origin-routed fetch stubs; Pipedrive's token comes from
 *  createHarness(_, true). */
export function withBookingEnv(h: Harness, o: BookingEnvOptions = {}): void {
  const env = h.env as unknown as Record<string, unknown>;
  const set = (k: string, v: string | null) => {
    if (v === null) delete env[k];
    else env[k] = v;
  };
  set("CALENDLY_WEBHOOK_SIGNING_KEY", o.signingKey === undefined ? SIGNING_KEY : o.signingKey);
  set("CALENDLY_PAT", o.pat === undefined ? CALENDLY_PAT : o.pat);
  env.CALENDLY_API_BASE = CALENDLY_STUB_BASE;
  env.PIPEDRIVE_API_BASE = PIPEDRIVE_STUB_BASE;
  for (const name of Object.keys(SLACK_STUB_URLS) as SlackSecretName[]) {
    const v = o.slack === false ? null : o.slack?.[name];
    set(name, v === undefined ? SLACK_STUB_URLS[name] : v);
  }
}

/** Every ledger row, oldest first. */
export async function bookingRows(h: Harness): Promise<Record<string, unknown>[]> {
  return (
    await h.env.DB.prepare("SELECT * FROM sdr_booking_events ORDER BY id").all<Record<string, unknown>>()
  ).results ?? [];
}

/** Skips the 60 s settle window: backdates next_attempt_at so the next
 *  drain claims the row (one id, or every pending row). */
export async function makeDue(h: Harness, id?: number): Promise<void> {
  const past = new Date(Date.now() - 1000).toISOString();
  const stmt = id === undefined
    ? h.env.DB.prepare("UPDATE sdr_booking_events SET next_attempt_at = ? WHERE status = 'pending'").bind(past)
    : h.env.DB.prepare("UPDATE sdr_booking_events SET next_attempt_at = ? WHERE id = ?").bind(past, id);
  await stmt.run();
}

// ── stubBookingWorld ─────────────────────────────────────────────────────

/** A Pipedrive person. `deal_ids` adds deals beyond those whose person_id
 *  is this person (two colleagues on one deal, PROC-MATCH-011). */
export interface WorldPerson { id: number; emails: string[]; deal_ids?: number[]; name?: string; phones?: string[] }
/** A Pipedrive organization (matcher fallbacks, 2026-11-05). */
export interface WorldOrg { id: number; name: string; website?: string }
export interface WorldDeal {
  id: number;
  pipeline_id: number;
  stage_id: number;
  owner_id: number;
  person_id: number | null;
  org_id?: number;
  status?: string;
  update_time?: string;
}
export interface WorldActivity {
  id: number;
  deal_id: number;
  type: string;
  subject: string;
  due_date: string;
  due_time: string | null;
  user_id: number;
  done: boolean;
  duration?: string;
  note?: string;
}

/** A scripted fault. `times` (default 1) answers before it is spent;
 *  status 0 is a network error. */
export interface WorldFault {
  host: "calendly" | "pipedrive" | "slack";
  method?: string;
  path: RegExp;
  status: number;
  body?: string;
  times?: number;
}

export interface WorldCall {
  host: "calendly" | "pipedrive" | "slack";
  method: string;
  path: string;
  query: Record<string, string>;
  /** Full URL (for "the token is only in the query" checks). */
  href: string;
  /** Parsed JSON body of a write. */
  body?: Record<string, unknown>;
  /** The raw body, for byte-exact asserts. */
  raw?: string;
}

export interface WorldOpts {
  persons?: WorldPerson[];
  orgs?: WorldOrg[];
  deals?: WorldDeal[];
  activities?: WorldActivity[];
  /** uuid -> scheduling_url; merged over DEFAULT_EVENT_TYPES. */
  eventTypes?: Record<string, string | null>;
  /** Event-type minutes (default 30). */
  eventTypeMinutes?: number | null;
  /** Slack channel id -> status (default 200; 0 = network error). */
  slack?: Record<string, number>;
  faults?: WorldFault[];
  /** First id POST /activities hands out (default 3460012). */
  nextActivityId?: number;
}

export const DEFAULT_EVENT_TYPES: Record<string, string> = {
  ET789: "https://calendly.com/demos-example/pick-a-time-for-a-demo",
  "ET-OUT": "https://calendly.com/demos-example/pick-a-time-for-a-demo",
  "ET-PLQ": "https://calendly.com/pelicaniq/demo",
  "ET-INV": "https://calendly.com/inlume/demo",
  "ET-PERS": "https://calendly.com/mark-ratner/15min",
};

/** The live state plus every call, in order. Arrays/maps are mutable:
 *  push a fault or edit a deal between ticks. */
export interface World {
  calls: WorldCall[];
  persons: WorldPerson[];
  orgs: WorldOrg[];
  deals: Map<number, WorldDeal>;
  activities: WorldActivity[];
  faults: WorldFault[];
  slack: Record<string, number>;
  /** Slack posts that answered 2xx: {channel, text}. */
  posted: { channel: string; text: string }[];
  /** Calls the drain must never make (a deal/person create, an unknown
   *  path). The stub throws on them too, but pipedrive.ts turns a thrown
   *  fetch into a retryable error, so assert this is empty. */
  violations: string[];
  /** Pipedrive writes (non-GET), in order. */
  writes(): WorldCall[];
  calendly(): WorldCall[];
  slackCalls(): WorldCall[];
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
/** A v1 envelope (no quota headers, so nothing is cached in D1). */
const ok = (data: unknown, extra: Record<string, unknown> = {}): Response => json({ success: true, data, ...extra });

/** Replaces globalThis.fetch for calendly.stub / pipedrive.stub / slack.stub
 *  (everything else goes to the real fetch, so Miniflare is untouched) and
 *  clears the event-type cache. Undo with vi.unstubAllGlobals(). */
export function stubBookingWorld(o: WorldOpts = {}): World {
  clearEventTypeCache();
  const eventTypes: Record<string, string | null> = { ...DEFAULT_EVENT_TYPES, ...o.eventTypes };
  let nextActivityId = o.nextActivityId ?? 3460012;
  const world: World = {
    calls: [],
    persons: o.persons ?? [],
    orgs: o.orgs ?? [],
    deals: new Map((o.deals ?? []).map((d) => [d.id, { status: "open", ...d }])),
    activities: o.activities ?? [],
    faults: o.faults ?? [],
    slack: o.slack ?? {},
    posted: [],
    violations: [],
    writes: () => world.calls.filter((c) => c.host === "pipedrive" && c.method !== "GET"),
    calendly: () => world.calls.filter((c) => c.host === "calendly"),
    slackCalls: () => world.calls.filter((c) => c.host === "slack"),
  };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const host = url.hostname === "calendly.stub" ? "calendly"
      : url.hostname === "pipedrive.stub" ? "pipedrive"
      : url.hostname === "slack.stub" ? "slack" : null;
    if (host === null) return previous(input as RequestInfo, init);
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const call: WorldCall = {
      host,
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname.replace(/^\/api\/v1/, ""),
      query: Object.fromEntries(url.searchParams),
      href: url.href,
      ...(raw === undefined ? {} : { raw, body: JSON.parse(raw) as Record<string, unknown> }),
    };
    world.calls.push(call);
    const fault = world.faults.find((f) => f.host === host && (f.times ?? 1) > 0 &&
      (f.method === undefined || f.method === call.method) && f.path.test(call.path));
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.status === 0) throw new TypeError("fetch failed");
      return new Response(fault.body ?? JSON.stringify({ success: false, error: `fault ${fault.status}` }), {
        status: fault.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    try {
      if (host === "calendly") return calendlyAnswer(call, eventTypes, o.eventTypeMinutes);
      if (host !== "slack") return pipedriveAnswer(world, call, () => nextActivityId++);
    } catch (err) {
      world.violations.push(String(err));
      throw err;
    }
    const channel = call.path.slice(1);
    const status = world.slack[channel] ?? 200;
    if (status === 0) throw new TypeError("fetch failed");
    if (status < 300) world.posted.push({ channel, text: String(call.body?.text ?? "") });
    return new Response(status < 300 ? "ok" : "no_service", { status });
  });
  return world;
}

function calendlyAnswer(call: WorldCall, types: Record<string, string | null>, minutes?: number | null): Response {
  const m = /^\/event_types\/([A-Za-z0-9-]+)$/.exec(call.path);
  if (call.method !== "GET" || !m) throw new Error(`unexpected Calendly call: ${call.method} ${call.path}`);
  if (!(m[1] in types)) return json({ title: "Resource Not Found" }, 404);
  return json({
    resource: {
      uri: `https://api.calendly.com/event_types/${m[1]}`,
      scheduling_url: types[m[1]],
      duration: minutes === undefined ? 30 : minutes,
    },
  });
}

const rawDealOf = (d: WorldDeal) => ({
  id: d.id,
  status: d.status ?? "open",
  pipeline_id: d.pipeline_id,
  stage_id: d.stage_id,
  user_id: { id: d.owner_id, value: d.owner_id },
  person_id: d.person_id === null ? null : { value: d.person_id },
  update_time: d.update_time ?? "2026-10-30 10:00:00",
});

function pipedriveAnswer(world: World, call: WorldCall, newId: () => number): Response {
  const { method, path, query, body } = call;
  if (method === "GET" && path === "/persons/search") {
    const term = (query.term ?? "").toLowerCase();
    const exact = query.exact_match === "true";
    const like = (v: string) => (exact ? v.toLowerCase() === term : v.toLowerCase().includes(term));
    const digits = (v: string) => v.replace(/\D+/g, "");
    const hits = world.persons.filter((p) =>
      query.fields === "phone" ? (p.phones ?? []).some((x) => digits(x).includes(term))
        : query.fields === "name" ? like(p.name ?? "")
        : p.emails.some(like));
    const items = hits.slice(0, Number(query.limit ?? "10")).map((p) => ({
      result_score: 1,
      item: { id: p.id, type: "person", name: p.name ?? "", primary_email: p.emails[0], emails: p.emails, phones: p.phones ?? [] },
    }));
    return ok({ items });
  }
  if (method === "GET" && path === "/organizations/search") {
    const term = (query.term ?? "").toLowerCase();
    const hits = world.orgs.filter((o) => query.fields === "name"
      ? o.name.toLowerCase().includes(term) : (o.website ?? "").toLowerCase().includes(term));
    return ok({ items: hits.map((o) => ({
      result_score: 1,
      item: { id: o.id, type: "organization", name: o.name, custom_fields: o.website ? [o.website] : [] },
    })) });
  }
  const om = /^\/organizations\/(\d+)\/deals$/.exec(path);
  if (method === "GET" && om) {
    const deals = [...world.deals.values()].filter((d) => (d.status ?? "open") === "open" && d.org_id === Number(om[1]));
    return ok(deals.length ? deals.map(rawDealOf) : null);
  }
  let m = /^\/persons\/(\d+)\/deals$/.exec(path);
  if (method === "GET" && m) {
    const person = world.persons.find((p) => p.id === Number(m![1]));
    const deals = [...world.deals.values()].filter((d) =>
      (d.status ?? "open") === "open" &&
      (d.person_id === Number(m![1]) || (person?.deal_ids ?? []).includes(d.id)));
    return ok(deals.length ? deals.map(rawDealOf) : null);
  }
  m = /^\/deals\/(\d+)$/.exec(path);
  if (m) {
    const deal = world.deals.get(Number(m[1]));
    if (!deal) return json({ success: false, error: "Deal not found" }, 404);
    if (method === "GET") return ok(rawDealOf(deal));
    if (method === "PUT") {
      if (typeof body?.stage_id === "number") deal.stage_id = body.stage_id;
      if (typeof body?.user_id === "number") deal.owner_id = body.user_id;
      return ok({ id: deal.id });
    }
  }
  m = /^\/deals\/(\d+)\/activities$/.exec(path);
  if (method === "GET" && m) {
    const rows = world.activities.filter((a) => a.deal_id === Number(m![1]));
    return ok(rows.length ? rows : null, { additional_data: { pagination: { more_items_in_collection: false } } });
  }
  if (method === "POST" && path === "/activities") {
    const a: WorldActivity = {
      id: newId(),
      deal_id: Number(body?.deal_id),
      type: String(body?.type),
      subject: String(body?.subject),
      due_date: String(body?.due_date),
      due_time: typeof body?.due_time === "string" ? body.due_time : null,
      user_id: Number(body?.user_id),
      done: false,
      ...(typeof body?.duration === "string" ? { duration: body.duration } : {}),
      ...(typeof body?.note === "string" ? { note: body.note } : {}),
    };
    world.activities.push(a);
    return ok({ id: a.id });
  }
  m = /^\/activities\/(\d+)$/.exec(path);
  if (method === "PUT" && m) {
    const a = world.activities.find((x) => x.id === Number(m![1]));
    if (!a) return json({ success: false, error: "Activity not found" }, 404);
    Object.assign(a, Object.fromEntries(Object.entries(body ?? {}).filter(([k]) => k !== "done")));
    if (body?.done !== undefined) a.done = body.done === 1 || body.done === true;
    return ok({ id: a.id });
  }
  if (method === "POST" && path === "/notes") return ok({ id: newId() });
  throw new Error(`unexpected Pipedrive call: ${method} ${path}`);
}


// ── Drain fixtures (synthetic) ───────────────────────────────────────────

/** Roster ids from migrations 0006/0028; ADAM is a synthetic prior owner. */
export const AE = { MARK: 10000156, CAMERON: 10000191, JARVIS: 10000135, ADAM: 10000001 } as const;

/** F-DANA: person 5001 (the default envelope's email) with open deal 802246
 *  in pipeline 12 at Positive Contact Made, owned by Adam. */
export function danaWorld(deal: Partial<WorldDeal> = {}, extra: WorldOpts = {}): WorldOpts {
  return {
    persons: [{ id: 5001, emails: ["dana@harborbakeryco.example"] }],
    deals: [{ id: 802246, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001, ...deal }],
    ...extra,
  };
}

/** Records one event through the REAL router; returns the row id. */
export async function recordBooking(
  h: Harness,
  o: EnvelopeOverrides = {},
  kind: "created" | "canceled" = "created",
): Promise<number> {
  const res = await h.fetch(calendlyRequest(calendlyEnvelope(kind, o)));
  const body = (await res.json()) as { id?: number };
  if (typeof body.id !== "number") throw new Error(`webhook did not record: ${JSON.stringify(body)}`);
  return body.id;
}

/** A drain clock past the settle window of anything recorded just now. */
export const afterSettle = (seconds = 61): Date => new Date(Date.now() + seconds * 1000);

/** One ledger row by id. */
export async function bookingRow(h: Harness, id: number): Promise<Record<string, unknown>> {
  const row = await h.env.DB.prepare("SELECT * FROM sdr_booking_events WHERE id = ?").bind(id)
    .first<Record<string, unknown>>();
  if (row === null) throw new Error(`no booking row ${id}`);
  return row;
}
