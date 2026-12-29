// BOOK-E2E-001..015 (spec §12.2, implementation-plan §7): the
// Calendly booking webhook end to end. Every case sends SIGNED webhooks into
// the real router, drives the real scheduled() with h.tick() after makeDue(),
// and reads GET /api/bookings as an admin. The outside world (Calendly,
// Pipedrive, Slack) is stubBookingWorld; afterEach asserts it saw no illegal
// call (world.violations), because pipedrive.ts turns a thrown fetch into a
// retryable error and the throw alone would be invisible.
//
// Every error path ends with its recovery step: the next tick, the admin
// Retry, the secret being set, or the refusal that protects the data.
//
// BOOK-E2E-015 needs to make the booking drain throw inside the real
// scheduled(), so ../bookingflow is mocked as a pass-through with a switch,
// and ../agents / ../keyguard as pass-through spies (none is on the
// ingest -> deals -> media import cycle, so importOriginal is safe).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { PIPEDRIVE_TOKEN, TOKEN } from "./helpers/harness";
import {
  AE, bookingRow, calendlyEnvelope, calendlyRequest, danaWorld, makeDue, recordBooking,
  stubBookingWorld, withBookingEnv, type EnvelopeOverrides, type World, type WorldOpts,
} from "./helpers/bookingstub";
import { runBookingDrain } from "../bookingflow";
import { runFleetSampling } from "../agents";
import { runKeyGuard } from "../keyguard";
import { SDR_OWNER_ID, SESSION_COOKIE } from "../types";

const fault = vi.hoisted(() => ({ drainThrows: false }));

vi.mock("../bookingflow", async (importOriginal) => {
  const real = await importOriginal<typeof import("../bookingflow")>();
  return {
    ...real,
    runBookingDrain: vi.fn(async (env: Parameters<typeof real.runBookingDrain>[0], now?: Date) => {
      if (fault.drainThrows) throw new Error("booking drain exploded");
      return real.runBookingDrain(env, now);
    }),
  };
});
vi.mock("../agents", async (importOriginal) => {
  const real = await importOriginal<typeof import("../agents")>();
  return { ...real, runFleetSampling: vi.fn(real.runFleetSampling) };
});
vi.mock("../keyguard", async (importOriginal) => {
  const real = await importOriginal<typeof import("../keyguard")>();
  return { ...real, runKeyGuard: vi.fn(real.runKeyGuard) };
});

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let world: World | undefined;

beforeEach(async () => {
  h = await createAuthHarness();
  (h.env as unknown as Record<string, unknown>).PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  withBookingEnv(h);
  world = undefined;
  fault.drainThrows = false;
}, SLOW);

afterEach(async () => {
  const violations = world?.violations ?? [];
  vi.unstubAllGlobals();
  await h.dispose();
  expect(violations).toEqual([]);
}, SLOW);

const w = (): World => world!;
const stub = (o: WorldOpts): World => (world = stubBookingWorld(o));
type Json = Record<string, any>;
const bodyOf = async (res: Response): Promise<Json> => (await res.json()) as Json;

/** One minute tick through the real scheduled(), past the settle window. */
async function tick(): Promise<void> {
  await makeDue(h);
  await h.tick();
}
const panel = async (query = ""): Promise<Json> =>
  bodyOf(await h.api("GET", `/api/bookings${query}`, { cookie: admin }));
const panelRow = async (id: number, query = ""): Promise<Json | undefined> =>
  (await panel(query)).rows.find((r: Json) => r.id === id);
/** The admin Retry, as the SPA sends it: session cookie + same-origin header. */
const retry = (id: number): Promise<Response> => h.fetch(new Request(`${ORIGIN}/api/admin/bookings/${id}/retry`, {
  method: "POST",
  headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${admin}` },
}));

const pd = (method: string, re: RegExp) => w().writes().filter((c) => c.method === method && re.test(c.path));
const dealPuts = () => pd("PUT", /^\/deals\/\d+$/);
const actPosts = () => pd("POST", /^\/activities$/);
const actPuts = () => pd("PUT", /^\/activities\/\d+$/);
const notes = () => pd("POST", /^\/notes$/);
const channels = () => w().posted.map((p) => p.channel);

const OUT = "C0EXAMPL013";
const PLQ = "C0EXAMPL016";
const INV = "C0EXAMPL015";
const NODEAL = "C0EXAMPL014";
const SLACK_ID = { MARK: "U0EXAMPL001", NASH: "U0EXAMPL003", JARVIS: "U0EXAMPL002", GLEN: "U0EXAMPL005" };
const GLEN = 10000163;

const CARD_A = [
  "New calendly event was created",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802246>",
  "Lead: Dana Whitfield",
  "Email: <mailto:dana@harborbakeryco.example|dana@harborbakeryco.example>",
  "Phone Number : +1 604-555-0148",
  "Website: <http://harborbakeryco.example|harborbakeryco.example>",
  `AE: <@${SLACK_ID.MARK}>`,
].join("\n");

interface Lead {
  ev: string; name: string; email: string; website: string; phone: string;
  eventType: string; host: string; hostName: string;
}
/** A webhook for another lead / company / host than the default Dana. */
const envelopeFor = (l: Lead): EnvelopeOverrides => ({
  ev: l.ev, inv: `${l.ev}-INV`,
  payload: {
    email: l.email, name: l.name, text_reminder_number: l.phone,
    questions_and_answers: [
      { question: "Phone Number", answer: l.phone, position: 0 },
      { question: "Website", answer: l.website, position: 1 },
    ],
  },
  scheduled_event: {
    event_type: `https://api.calendly.com/event_types/${l.eventType}`,
    event_memberships: [{ user_email: l.host, user_name: l.hostName }],
  },
});

const NORAH: Lead = {
  ev: "EVPLQ1", name: "Norah Quill", email: "norah@quillfernstudio.example", website: "quillfernstudio.example",
  phone: "+1 503-555-0110", eventType: "ET-PLQ", host: "cameron.nash@westpeak.example", hostName: "Cameron Nash",
};
const OMAR: Lead = {
  ev: "EVINV1", name: "Omar Haddad", email: "omar@haddadfreight.example", website: "haddadfreight.example",
  phone: "+1 416-555-0175", eventType: "ET-INV", host: "jarvis@bryt.example", hostName: "Jarvis",
};
const SAM: Lead = {
  ev: "EVSAM1", name: "Sam Ortega", email: "sam.ortega@gmail.com", website: "ortegaroofing.com",
  phone: "+1 415-555-0199", eventType: "ET-OUT", host: "mark.ratner@westpeak.example", hostName: "Mark Ratner",
};
const plqWorld = (): WorldOpts => ({
  persons: [{ id: 6001, emails: [NORAH.email] }],
  deals: [{ id: 861001, pipeline_id: 59, stage_id: 370, owner_id: SDR_OWNER_ID, person_id: 6001 }],
});
const inlumeWorld = (extra: WorldOpts = {}): WorldOpts => ({
  persons: [{ id: 7001, emails: [OMAR.email] }],
  deals: [{ id: 871001, pipeline_id: 37, stage_id: 182, owner_id: SDR_OWNER_ID, person_id: 7001 }],
  ...extra,
});

describe("a booking per company", () => {
  it("BOOK-E2E-001 (PROC-E2E-SMOKE-001): Outbound self-booking -> stage, owner, VIP DEMO, exact Card A, done", async () => {
    stub(danaWorld());
    const res = await h.fetch(calendlyRequest(calendlyEnvelope("created")));
    expect(res.status).toBe(200);
    const { id, recorded } = await bodyOf(res);
    expect(recorded).toBe(true);

    // Before the tick: recorded, settling, nothing called out yet.
    expect(await panelRow(id)).toMatchObject({ state: "pending", settling: true, deal: null, ae: null });
    expect(w().calls).toHaveLength(0);

    await tick();
    expect(dealPuts().map((c) => c.raw)).toEqual([`{"stage_id":54,"user_id":${AE.MARK}}`]);
    expect(actPosts()).toHaveLength(1);
    expect(actPosts()[0].body).toMatchObject({
      type: "vip_demo", subject: "VIP DEMO", user_id: AE.MARK, deal_id: 802246,
      due_date: "2026-11-05", due_time: "17:00", duration: "00:30",
    });
    expect(w().posted).toEqual([{ channel: OUT, text: CARD_A }]);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", route_key: "outbound", source: "self", match_method: "email", deal_id: 802246,
      stage_result: "moved", owner_result: "set", activity_result: "created", slack_result: "posted",
      slack_channel: OUT, attempts: 0, last_error: null,
    });

    const body = await panel();
    expect(body.counts).toMatchObject({ done: 1, pending: 0, failed: 0 });
    expect(body.rows.find((r: Json) => r.id === id)).toMatchObject({
      state: "done", route: "outbound", kind_detail: "self",
      deal: { id: 802246, url: "https://example-co.pipedrive.com/deal/802246", match: "email" },
      ae: { email: "mark.ratner@westpeak.example", known: true },
      steps: { stage: "moved", owner: "set", activity: "created", slack: "posted", unfinished: [] },
    });
  }, SLOW);

  it("BOOK-E2E-002 (PROC-E2E-002): PLQ booking -> Qualified 372, Cameron, card to the PLQ channel", async () => {
    stub(plqWorld());
    const id = await recordBooking(h, envelopeFor(NORAH));
    await tick();
    expect(dealPuts().map((c) => c.raw)).toEqual([`{"stage_id":372,"user_id":${AE.CAMERON}}`]);
    expect(actPosts().map((c) => c.body?.user_id)).toEqual([AE.CAMERON]);
    expect(channels()).toEqual([PLQ]);
    const card = w().posted[0].text.split("\n");
    expect(card[1]).toBe("OUTBOUND");
    expect(card[2]).toBe("Deal: <https://example-co.pipedrive.com/deal/861001>");
    expect(card.at(-1)).toBe(`AE: <@${SLACK_ID.NASH}>`);
    expect(await panelRow(id)).toMatchObject({
      state: "done", route: "plq", steps: { stage: "moved", stage_label: "Qualified" }, slack_channel: PLQ,
    });
  }, SLOW);

  it("BOOK-E2E-003 (PROC-E2E-003): Inlume booking hosted as jarvis@bryt.example -> 184, Jarvis, his mention", async () => {
    stub(inlumeWorld());
    const id = await recordBooking(h, envelopeFor(OMAR));
    await tick();
    expect(dealPuts().map((c) => c.raw)).toEqual([`{"stage_id":184,"user_id":${AE.JARVIS}}`]);
    expect(actPosts().map((c) => c.body?.user_id)).toEqual([AE.JARVIS]);
    expect(channels()).toEqual([INV]);
    expect(w().posted[0].text.split("\n").at(-1)).toBe(`AE: <@${SLACK_ID.JARVIS}>`);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", ae_email: "jarvis@westpeak.example", ae_pipedrive_user_id: AE.JARVIS });
    expect(await panelRow(id)).toMatchObject({ state: "done", steps: { stage_label: "Qualified 20%" } });
  }, SLOW);
});

const CARD_B_SAM = [
  ":alert: Attention :alert:",
  "New booked event from outbound calendar. No email thread linked to this lead. Please identify.",
  "",
  "OUTBOUND",
  "Deal: none found in Outbound",
  "Lead: Sam Ortega",
  "Email: <mailto:sam.ortega@gmail.com|sam.ortega@gmail.com>",
  "Phone Number : +1 415-555-0199",
  "Website : <http://ortegaroofing.com|ortegaroofing.com>",
  `AE: <@${SLACK_ID.MARK}>`,
].join("\n");

/** A weekday 2+ days out at 18:00 UTC (10-11 AM PT): inside AE hours and
 *  the book-demo search window whatever day the suite runs. */
function agentSlot(): string {
  const d = new Date(Date.now() + 2 * 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(18, 0, 0, 0);
  return d.toISOString();
}
const AGENT_EVENT = "https://api.calendly.com/scheduled_events/EVAGENT";

/** Calendly as book-demo sees it (api.calendly.com: no CALENDLY_API_BASE,
 *  as in production), layered over the world, which keeps everything else. */
function bookDemoCalendly(slot: string): void {
  const inner = globalThis.fetch;
  const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/ORG1" } });
      if (url.pathname === "/event_types") {
        return ok({ collection: [{ uri: "https://api.calendly.com/event_types/ET-OUT", duration: 30,
          scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [{ kind: "zoom_conference" }] }],
          pagination: { next_page: null } });
      }
      if (url.pathname === "/event_type_available_times") return ok({ collection: [{ status: "available", start_time: slot }] });
      if (url.pathname === "/invitees" && init?.method === "POST") {
        return ok({ resource: { uri: `${AGENT_EVENT}/invitees/AGI1`, event: AGENT_EVENT,
          reschedule_url: "https://calendly.com/reschedulings/AGI1", cancel_url: "https://calendly.com/cancellations/AGI1" } });
      }
      if (url.pathname === "/scheduled_events/EVAGENT") {
        return ok({ resource: { location: { join_url: "https://zoom.us/j/111" }, event_memberships: [{ user_email: "mark.ratner@westpeak.example" }] } });
      }
      throw new Error(`unexpected book-demo Calendly call: ${url.pathname}`);
    }
    return inner(input as RequestInfo, init);
  });
}

describe("matching", () => {
  it("BOOK-E2E-004 (PROC-E2E-004): freemail lead, nobody in Pipedrive -> zero writes, Card B to no-deal, no_deal", async () => {
    stub({});
    const id = await recordBooking(h, envelopeFor(SAM));
    await tick();
    expect(w().writes()).toEqual([]);
    expect(w().posted).toEqual([{ channel: NODEAL, text: CARD_B_SAM }]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", deal_id: null, match_method: "none", slack_channel: NODEAL });
    const body = await panel();
    expect(body.counts.no_deal).toBe(1);
    expect(body.rows.find((r: Json) => r.id === id)).toMatchObject({
      state: "no_deal", deal: null, no_deal_label: "no open deal in Outbound", steps: { slack: "posted" },
    });
    // The no-deal decision is sticky: another tick does nothing (GAP-PROC-2).
    const calls = w().calls.length;
    await tick();
    expect(w().calls).toHaveLength(calls);
  }, SLOW);

  it("BOOK-E2E-005 (PROC-E2E-006): agent books via book-demo, then the webhook -> the meeting is upgraded, never a second activity", async () => {
    stub(danaWorld({ owner_id: SDR_OWNER_ID }));
    const slot = agentSlot();
    bookDemoCalendly(slot);
    const env = h.env as unknown as Record<string, unknown>;
    delete env.CALENDLY_API_BASE;
    const booked = await bodyOf(await h.fetch(new Request("https://outbound-deck.test/api/ingest/book-demo", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: "westi", deal_id: 802246, start_time: slot,
        scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo",
        invitee: { name: "Dana Whitfield", email: "dana@harborbakeryco.example", timezone: "America/Vancouver",
          phone: "+1 604-555-0148", website: "harborbakeryco.example" },
      }),
    })));
    expect(booked).toMatchObject({ ok: true, booked: true, host_email: "mark.ratner@westpeak.example" });
    env.CALENDLY_API_BASE = "http://calendly.stub";
    expect(w().activities).toHaveLength(1);
    const meetingId = w().activities[0].id;
    expect(w().activities[0]).toMatchObject({ type: "meeting", user_id: AE.MARK });
    const postsBefore = actPosts().length;

    const end = new Date(Date.parse(slot) + 30 * 60_000).toISOString();
    const id = await recordBooking(h, { ev: "EVAGENT", inv: "AGI1", scheduled_event: { start_time: slot, end_time: end } });
    const callsBefore = w().calls.length;
    await tick();
    // The sdr_calendly_bookings row names the meeting: no activity search for
    // the VIP DEMO. The one list read is the AC-SEQ close-out (2026-11-05).
    expect(w().calls.slice(callsBefore).filter((c) => c.path.endsWith("/activities") && c.method === "GET")).toHaveLength(1);
    expect(actPosts()).toHaveLength(postsBefore);
    expect(actPuts().map((c) => c.path)).toEqual([`/activities/${meetingId}`]);
    expect(w().activities).toHaveLength(1);
    expect(w().activities[0]).toMatchObject({ id: meetingId, type: "vip_demo", subject: "VIP DEMO", user_id: AE.MARK, done: false });
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", source: "agent", match_method: "booking_row", activity_id: meetingId, activity_result: "upgraded",
    });
    expect(await panelRow(id)).toMatchObject({ state: "done", kind_detail: "agent", source: "agent", steps: { activity: "upgraded" } });
    expect(channels()).toEqual([OUT]);
  }, SLOW);

  it("BOOK-E2E-009: a personal calendar booking is ignored with zero Pipedrive/Slack calls, shown only under Ignored", async () => {
    stub({});
    const id = await recordBooking(h, { scheduled_event: { event_type: "https://api.calendly.com/event_types/ET-PERS" } });
    await tick();
    expect(w().calls.map((c) => `${c.host} ${c.method} ${c.path}`)).toEqual(["calendly GET /event_types/ET-PERS"]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "ignored", team_slug: "mark-ratner", route_key: null, payload_json: null });
    expect(await panelRow(id)).toBeUndefined();
    expect(await panelRow(id, "?status=ignored")).toMatchObject({ state: "ignored", route: null });
    expect((await panel()).counts.ignored).toBe(1);
  }, SLOW);

  it("BOOK-E2E-014 (PROC-E2E-013): a deal already at Demo Held re-books -> owner + VIP DEMO, stage untouched, card", async () => {
    stub(danaWorld({ stage_id: 56 }));
    const id = await recordBooking(h);
    await tick();
    expect(dealPuts().map((c) => c.raw)).toEqual([`{"user_id":${AE.MARK}}`]);
    expect(w().deals.get(802246)).toMatchObject({ stage_id: 56, owner_id: AE.MARK });
    expect(actPosts()).toHaveLength(1);
    expect(channels()).toEqual([OUT]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", stage_result: "skipped_later_stage", owner_result: "set" });
  }, SLOW);
});

const CARD_C = [
  "Demo cancelled",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802246>",
  "Lead: Dana Whitfield",
  "Email: <mailto:dana@harborbakeryco.example|dana@harborbakeryco.example>",
  "Demo was: Thu Nov 5, 9:00 AM PT",
  "Cancelled by: Dana Whitfield (invitee) — \"Need to move it\"",
  `AE: <@${SLACK_ID.MARK}>`,
].join("\n");

describe("cancel and reschedule", () => {
  it("BOOK-E2E-007 (CANC-E2E-SMOKE-001): cancel after a processed booking -> VIP DEMO done, one note, Card C in the same channel", async () => {
    stub(danaWorld());
    const created = await recordBooking(h);
    await tick();
    const activityId = Number((await bookingRow(h, created)).activity_id);
    const before = w().writes().length;

    const id = await recordBooking(h, {}, "canceled");
    await tick();
    expect(w().writes().slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /activities/${activityId}`, "POST /notes"]);
    expect(actPuts().at(-1)?.raw).toBe('{"done":1}');
    expect(notes()).toHaveLength(1);
    expect(String(notes()[0].body?.content)).toContain(`Outbound Deck booking event #${id}`);
    expect(w().activities.find((a) => a.id === activityId)?.done).toBe(true);
    expect(channels()).toEqual([OUT, OUT]);
    expect(w().posted[1].text).toBe(CARD_C);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", match_method: "created_row", activity_result: "marked_done" });
    expect(await panelRow(id)).toMatchObject({
      kind: "canceled", state: "done", kind_detail: "invitee",
      cancel: { by: "Dana Whitfield", reason: "Need to move it", type: "invitee", rescheduled: false },
      steps: { activity: "marked_done", note: "added", slack: "posted" },
    });
  }, SLOW);

  it("BOOK-E2E-007b (CANC-INT-003): the cancel arrives BEFORE the booking -> it waits (awaiting_created), the next tick closes the demo", async () => {
    stub(danaWorld());
    const cancelId = await recordBooking(h, {}, "canceled");
    const createdId = await recordBooking(h);
    await tick();
    expect((await bookingRow(h, createdId)).status).toBe("done");
    expect(await bookingRow(h, cancelId)).toMatchObject({ status: "pending", attempts: 1, last_error: "awaiting_created" });
    expect(await panelRow(cancelId)).toMatchObject({ state: "retrying", last_error: "awaiting_created" });
    expect(notes()).toHaveLength(0);

    // Recovery: the next tick finds the booking terminal and cancels it.
    await tick();
    expect(await bookingRow(h, cancelId)).toMatchObject({ status: "done", match_method: "created_row", activity_result: "marked_done" });
    expect(w().activities.filter((a) => a.type === "vip_demo").map((a) => a.done)).toEqual([true]);
    expect(notes()).toHaveLength(1);
    expect(channels()).toEqual([OUT, OUT]);
    expect(await panelRow(cancelId)).toMatchObject({ state: "done", attempts: 1, last_error: null });
  }, SLOW);

  it("BOOK-E2E-008 (CANC-E2E-002): reschedule to another AE -> old demo closed, new VIP DEMO on Glen, cards in order", async () => {
    stub(danaWorld());
    const first = await recordBooking(h);
    await tick();
    const oldActivity = Number((await bookingRow(h, first)).activity_id);

    const cancelId = await recordBooking(h, {
      payload: { rescheduled: true, new_invitee: "https://api.calendly.com/scheduled_events/EV999/invitees/INV998" },
    }, "canceled");
    const newId = await recordBooking(h, {
      ev: "EV999", inv: "INV998",
      payload: { old_invitee: "https://api.calendly.com/scheduled_events/EV123/invitees/INV456" },
      scheduled_event: {
        start_time: "2026-11-06T18:00:00.000000Z", end_time: "2026-11-06T18:30:00.000000Z",
        event_memberships: [{ user_email: "glen.burton@westpeak.example", user_name: "Glen Burton" }],
      },
    });
    const callsBefore = w().calls.length;
    await tick();
    const tickCalls = w().calls.slice(callsBefore);
    expect(tickCalls.filter((c) => c.path.startsWith("/persons"))).toEqual([]);
    expect(w().activities.find((a) => a.id === oldActivity)?.done).toBe(true);
    const fresh = w().activities.filter((a) => a.type === "vip_demo" && !a.done);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ user_id: GLEN, due_date: "2026-11-06", due_time: "18:00" });
    expect(w().deals.get(802246)?.owner_id).toBe(GLEN);
    expect(channels()).toEqual([OUT, OUT, OUT]);
    expect(w().posted[1].text.split("\n")[0]).toBe("Demo rescheduled — new booking card follows");
    expect(w().posted[2].text.split("\n")[0]).toBe("New calendly event was created");
    expect(w().posted[2].text.split("\n").at(-1)).toBe(`AE: <@${SLACK_ID.GLEN}>`);
    expect(await bookingRow(h, cancelId)).toMatchObject({ status: "done", rescheduled: 1 });
    expect(await bookingRow(h, newId)).toMatchObject({ status: "done", match_method: "reschedule", deal_id: 802246, owner_result: "set" });
    expect(await panelRow(newId)).toMatchObject({ state: "done", deal: { match: "reschedule" } });
    expect(await panelRow(cancelId)).toMatchObject({ cancel: { rescheduled: true } });
  }, SLOW);
});

describe("delivery and auth", () => {
  it("BOOK-E2E-006 (PROC-E2E-008): three redeliveries, before and after processing -> one row, one update, one card", async () => {
    stub(danaWorld());
    const send = async () => bodyOf(await h.fetch(calendlyRequest(calendlyEnvelope("created"))));
    const first = await send();
    expect(first).toMatchObject({ ok: true, recorded: true });
    expect(await send()).toEqual({ ok: true, recorded: false, duplicate: true, id: first.id });
    await tick();
    expect(await send()).toEqual({ ok: true, recorded: false, duplicate: true, id: first.id });
    await tick();
    expect((await panel()).rows).toHaveLength(1);
    expect(dealPuts()).toHaveLength(1);
    expect(actPosts()).toHaveLength(1);
    expect(w().posted).toHaveLength(1);
  }, SLOW);

  it("BOOK-E2E-010: a forged webhook is 403 with no row, no call, a counted rejection; the genuine delivery then records", async () => {
    stub(danaWorld());
    const forged = await h.fetch(calendlyRequest(calendlyEnvelope("created"), { key: "not-the-signing-key" }));
    expect(forged.status).toBe(403);
    expect(await bodyOf(forged)).toEqual({ ok: false, error: "unauthorized" });
    await tick();
    expect((await panel()).rows).toEqual([]);
    expect(w().calls).toEqual([]);
    expect(await h.rejections()).toEqual([expect.objectContaining({ route: "calendly-webhook", code: "signature_mismatch" })]);

    // Recovery: Calendly's correctly signed delivery goes through.
    const id = await recordBooking(h);
    await tick();
    expect(await panelRow(id)).toMatchObject({ state: "done" });
    expect(w().posted).toHaveLength(1);
  }, SLOW);
});

describe("failures and recovery", () => {
  it("BOOK-E2E-011 (PROC-E2E-009): Pipedrive 429 for 3 ticks -> retrying 1..3, then done with each write once", async () => {
    stub(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "PUT", path: /^\/deals\/\d+$/, status: 429, times: 3, body: `{"error":"limit api_token=${PIPEDRIVE_TOKEN}"}` }],
    }));
    const id = await recordBooking(h);
    for (const n of [1, 2, 3]) {
      await tick();
      const row = await panelRow(id);
      expect(row).toMatchObject({ state: "retrying", attempts: n });
      expect(String(row?.last_error)).toMatch(/^pipedrive_429/);
      expect(String(row?.last_error)).not.toContain(PIPEDRIVE_TOKEN);
      expect(typeof row?.next_attempt_pt).toBe("string");
    }
    expect(actPosts()).toHaveLength(0);
    expect(w().posted).toHaveLength(0);

    // Recovery: the budget is back.
    await tick();
    expect(await panelRow(id)).toMatchObject({ state: "done", attempts: 3, last_error: null });
    expect(dealPuts()).toHaveLength(4);
    expect(w().deals.get(802246)).toMatchObject({ stage_id: 54, owner_id: AE.MARK });
    expect(actPosts()).toHaveLength(1);
    expect(w().activities).toHaveLength(1);
    expect(w().posted).toHaveLength(1);
  }, SLOW);

  it("BOOK-E2E-012 (PROC-E2E-010): a terminal 400 fails the booking; the admin Retry finishes it, one card overall", async () => {
    stub(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "PUT", path: /^\/deals\/\d+$/, status: 400, body: '{"success":false,"error":"stage invalid"}' }],
    }));
    const id = await recordBooking(h);
    await tick();
    const failed = await panelRow(id, "?status=failed");
    expect(failed).toMatchObject({ state: "failed", attempts: 1, retry_blocked: null });
    expect(String(failed?.last_error)).toMatch(/^pipedrive_400/);
    expect(failed?.steps.unfinished).toEqual(["stage", "owner", "activity", "slack"]);
    expect((await panel()).counts.failed).toBe(1);
    expect(w().posted).toHaveLength(0);
    await tick();
    expect(dealPuts()).toHaveLength(1);

    // Recovery: Retry (same-origin), then a tick.
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true, id, state: "pending" });
    expect(await panelRow(id)).toMatchObject({ state: "pending", attempts: 0 });
    await tick();
    expect(await panelRow(id)).toMatchObject({ state: "done", last_error: null });
    expect(dealPuts()).toHaveLength(2);
    expect(actPosts()).toHaveLength(1);
    expect(w().posted).toEqual([{ channel: OUT, text: CARD_A }]);
    expect(await bodyOf(await retry(id))).toMatchObject({ ok: false, error: "not_failed", state: "done" });
  }, SLOW);

  it("BOOK-E2E-012b (GAP-RETRY-CANCEL): booking failed before matching, then cancelled -> Retry is refused 409 cancelled_after", async () => {
    stub(danaWorld({}, { faults: [{ host: "pipedrive", method: "GET", path: /^\/persons\/search$/, status: 400 }] }));
    const created = await recordBooking(h);
    await tick();
    expect(await bookingRow(h, created)).toMatchObject({ status: "failed", match_method: null, deal_id: null });

    const cancelId = await recordBooking(h, {}, "canceled");
    await tick();
    expect(await bookingRow(h, cancelId)).toMatchObject({ status: "done", deal_id: 802246, activity_result: "not_found" });
    expect(notes()).toHaveLength(1);
    expect(await panelRow(created, "?status=failed")).toMatchObject({ state: "failed", retry_blocked: "cancelled_after" });

    const res = await retry(created);
    expect(res.status).toBe(409);
    expect(await bodyOf(res)).toEqual(expect.objectContaining({ ok: false, error: "cancelled_after", canceled_id: cancelId }));
    await tick();
    // The refusal is the recovery: nobody gets a VIP DEMO for a cancelled meeting.
    expect(await bookingRow(h, created)).toMatchObject({ status: "failed" });
    expect(actPosts()).toHaveLength(0);
    expect(dealPuts()).toHaveLength(0);
  }, SLOW);

  it("BOOK-E2E-013 (PROC-E2E-012): Inlume secret unset -> Pipedrive done, slack unconfigured; once set, a later booking posts and the earlier is never back-posted", async () => {
    withBookingEnv(h, { slack: { SLACK_WEBHOOK_BOOKINGS_INLUME: null } });
    const LENA: Lead = { ...OMAR, ev: "EVINV2", name: "Lena Park", email: "lena@parkcartage.example", website: "parkcartage.example" };
    stub({
      persons: [{ id: 7001, emails: [OMAR.email] }, { id: 7002, emails: [LENA.email] }],
      deals: [
        { id: 871001, pipeline_id: 37, stage_id: 182, owner_id: SDR_OWNER_ID, person_id: 7001 },
        { id: 871002, pipeline_id: 37, stage_id: 183, owner_id: SDR_OWNER_ID, person_id: 7002 },
      ],
    });
    const early = await recordBooking(h, envelopeFor(OMAR));
    await tick();
    expect(w().slackCalls()).toEqual([]);
    expect(dealPuts()).toHaveLength(1);
    expect(actPosts()).toHaveLength(1);
    expect(await bookingRow(h, early)).toMatchObject({ status: "done", slack_result: "unconfigured", slack_posted_at: null });
    const before = await panel();
    expect(before.config.slack).toMatchObject({ inlume: false, outbound: true });
    expect(before.config.slack_missing).toEqual([expect.objectContaining({ key: "inlume", secret: "SLACK_WEBHOOK_BOOKINGS_INLUME" })]);
    expect(before.rows.find((r: Json) => r.id === early)).toMatchObject({ state: "done", warnings: ["slack_unconfigured"], steps: { slack: "unconfigured" } });

    // Recovery: the secret is set. Only bookings processed from now on post.
    withBookingEnv(h);
    const later = await recordBooking(h, envelopeFor(LENA));
    await tick();
    await tick();
    expect(w().posted.map((p) => [p.channel, p.text.split("\n")[3]])).toEqual([[INV, "Lead: Lena Park"]]);
    expect(await bookingRow(h, early)).toMatchObject({ slack_result: "unconfigured", slack_posted_at: null });
    expect(await bookingRow(h, later)).toMatchObject({ status: "done", slack_result: "posted" });
    expect((await panel()).config.slack.inlume).toBe(true);
  }, SLOW);

  it("BOOK-E2E-013b (GAP-CARD-403): Slack 403 is terminal for the card only -> done, no retry; a fixed webhook posts the next booking", async () => {
    stub(danaWorld({}, { slack: { [OUT]: 403 } }));
    const id = await recordBooking(h);
    await tick();
    expect(w().slackCalls()).toHaveLength(1);
    expect(w().posted).toEqual([]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", slack_result: "failed_403", attempts: 0 });
    expect(await panelRow(id)).toMatchObject({ state: "done", warnings: ["slack_dead_webhook"], steps: { unfinished: [] } });
    await tick();
    expect(w().slackCalls()).toHaveLength(1);
    expect(await bodyOf(await retry(id))).toMatchObject({ error: "not_failed", state: "done" });

    // Recovery: Pedro replaces the webhook; the next booking's card arrives.
    w().slack[OUT] = 200;
    const next = await recordBooking(h, { ev: "EV777", inv: "INV777" });
    await tick();
    expect(w().posted.map((p) => p.channel)).toEqual([OUT]);
    expect(await bookingRow(h, next)).toMatchObject({ status: "done", slack_result: "posted" });
    expect(await bookingRow(h, id)).toMatchObject({ slack_result: "failed_403", slack_posted_at: null });
  }, SLOW);
});

describe("the minute tick", () => {
  it("BOOK-E2E-015 (PROC-E2E-014): the booking drain throws -> key guard and fleet sampling still run, fleet last; next tick recovers", async () => {
    stub(danaWorld());
    const id = await recordBooking(h);

    // The booking drain explodes.
    fault.drainThrows = true;
    for (const fn of [runBookingDrain, runFleetSampling, runKeyGuard]) vi.mocked(fn).mockClear();
    const warn = vi.spyOn(console, "warn");
    try {
      await tick();
      expect(warn.mock.calls.some((c) => String(c[0]) === "booking drain failed:")).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const order = (fn: unknown) => vi.mocked(fn as () => unknown).mock.invocationCallOrder[0];
    expect(order(runKeyGuard)).toBeLessThan(order(runBookingDrain));
    expect(order(runBookingDrain)).toBeLessThan(order(runFleetSampling));
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(w().posted).toEqual([]);

    // Recovery: the drain is healthy again.
    fault.drainThrows = false;
    await tick();
    expect(await panelRow(id)).toMatchObject({ state: "done" });
    expect(w().posted).toEqual([{ channel: OUT, text: CARD_A }]);
  }, SLOW);
});
