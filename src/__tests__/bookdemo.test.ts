// POST /api/ingest/book-demo (2026-10-07): real Calendly bookings for the
// agents. Calendly and Pipedrive are stubbed; time is fixed.
// Wed 2026-10-07 17:00 UTC = 10:00 PT.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleBookDemo } from "../bookdemo";

// Weekday two days out (the stubs open 17:00Z = 10:00 AM PT daily), so the
// tests do not depend on which day they run.
const DAY2 = new Date(Date.now() + 2 * 86400_000).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Los_Angeles" });
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

const NOW = new Date("2026-10-07T17:00:00Z");
const ET = "https://api.calendly.com/event_types/ET1";
// 19:00Z = 12:00 PT (inside), 00:30Z = 17:30 PT (outside), Thu 15:30Z = 08:30 PT (inside)
const OPEN = ["2026-10-07T19:00:00Z", "2026-10-08T00:30:00Z", "2026-10-08T15:30:00Z"];

let h: Harness;
let owner = 1000107;
let posted: { url: string; body: Record<string, unknown> }[] = [];

beforeEach(async () => {
  h = await createHarness(true, true);
  (h.env as unknown as Record<string, string>).CALENDLY_PAT_DEMOS_EXAMPLE = "pat";
  await h.env.DB.prepare("INSERT OR REPLACE INTO sdr_pipedrive_users (email, pipedrive_user_id, active, rr_order) VALUES ('ae@example.com', 777, 1, 99)").run();
  owner = 1000107;
  posted = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/O1" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: ET, duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [{ kind: "zoom_conference" }] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: OPEN.map((s) => ({ status: "available", start_time: s })) });
      if (url.pathname === "/invitees" && init?.method === "POST") { posted.push({ url: url.href, body }); return ok({ resource: { uri: "https://api.calendly.com/scheduled_events/EV1/invitees/I1", event: "https://api.calendly.com/scheduled_events/EV1", reschedule_url: "https://calendly.com/reschedulings/I1", cancel_url: "https://calendly.com/cancellations/I1" } }); }
      if (url.pathname === "/scheduled_events/EV1") return ok({ resource: { location: { join_url: "https://zoom.us/j/1" }, event_memberships: [{ user_email: "ae@example.com" }] } });
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com")) {
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: owner }, status: "open" } });
      if (url.pathname.endsWith("/activities") && init?.method === "POST") { posted.push({ url: url.href, body }); return ok({ success: true, data: { id: 5001 } }); }
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const book = (body: unknown) => handleBookDemo(new Request("https://outbound-deck.test/api/ingest/book-demo", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
}), h.env, NOW);
const base = { agent: "westi", deal_id: 800205, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", invitee: { name: "Edmund Li", email: "edward@example.com", timezone: "Asia/Taipei" } };

describe("book-demo", () => {
  it("BD-U-001: without start_time it lists only in-hours open slots, labelled for the lead", async () => {
    const r = await (await book(base)).json() as { booked: boolean; slots: { start_time: string; lead_local: string; pt: string }[] };
    expect(r.booked).toBe(false);
    expect(r.slots.map((s) => s.start_time)).toEqual(["2026-10-07T19:00:00.000Z", "2026-10-08T15:30:00.000Z"]);
    expect(r.slots[1].lead_local).toContain("11:30 PM");
    expect(r.slots[1].pt).toContain("8:30 AM");
  });
  it("BD-U-002: booking an open in-hours slot creates the invitee, a Pipedrive meeting for the host, and a booking row", async () => {
    const r = await (await book({ ...base, start_time: "2026-10-07T19:00:00Z" })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ booked: true, join_url: "https://zoom.us/j/1", host_email: "ae@example.com", pipedrive_activity_id: 5001 });
    const inv = posted.find((p) => p.url.includes("calendly"))!.body;
    expect(inv).toMatchObject({ event_type: ET, start_time: "2026-10-07T19:00:00.000Z", location: { kind: "zoom_conference" }, invitee: { email: "edward@example.com", timezone: "Asia/Taipei" } });
    const act = posted.find((p) => p.url.includes("pipedrive"))!.body;
    expect(act).toMatchObject({ type: "meeting", user_id: 777, deal_id: 800205, due_date: "2026-10-07", due_time: "19:00" });
    const row = await h.env.DB.prepare("SELECT deal_id, event_uri FROM sdr_calendly_bookings").first();
    expect(row).toMatchObject({ deal_id: 800205, event_uri: "https://api.calendly.com/scheduled_events/EV1" });
  });
  it("BD-U-003: an off-hours or unavailable time is not booked and comes back with slots", async () => {
    expect(await (await book({ ...base, start_time: "2026-10-08T00:30:00Z" })).json()).toMatchObject({ booked: false, reason: "outside_ae_hours" });
    expect(await (await book({ ...base, start_time: "2026-10-07T20:00:00Z" })).json()).toMatchObject({ booked: false, reason: "slot_not_available" });
    expect(posted).toHaveLength(0);
  });
  it("BD-U-004: a deal Adam does not own, a missing token, a bad timezone", async () => {
    owner = 10000198;
    expect((await book(base)).status).toBe(409);
    owner = 1000107;
    expect((await book({ ...base, scheduling_url: "https://calendly.com/inlume/x" })).status).toBe(503);
    (h.env as unknown as Record<string, string>).CALENDLY_PAT = "org-pat";
    expect((await book({ ...base, scheduling_url: "https://calendly.com/inlume/x" })).status).toBe(502); // org token used; event type not in stub
    expect((await book({ ...base, invitee: { ...base.invitee, timezone: "Mars/Base" } })).status).toBe(400);
  });
  it("BD-U-005: after a booking, the reply guard lets the confirmation through", async () => {
    // Seed the booking row directly (a fixed date would go stale; BD-U-002 covers booking).
    await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(800205, "test", "demos-example", "ET", "https://api.calendly.com/scheduled_events/EV9", new Date(Date.now() + 86400_000).toISOString(), new Date().toISOString()).run();
    const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deal_id: 800205, inbound: "ok", outbound: "You're booked for Thursday. Calendly has emailed you the invite." }),
    }));
    expect(await res.json()).toMatchObject({ promised_invite: null });
  });
});

describe("reply-guard never refuses a Calendly link (2026-11-25), and still finds the real slots", () => {
  const guard = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  const LINK = "https://calendly.com/demos-example/pick-a-time-for-a-demo";
  it("BD-U-010: an 'interested' reply with the demo link goes out, and the answer carries real in-hours slots", async () => {
    const r = await (await guard({ deal_id: 800205, lead_timezone: "Asia/Taipei", inbound: "Sounds interesting, tell me more",
      outbound: `Happy to show you. Pick a time here: ${LINK}` })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, action: "send", scheduling_url: LINK });
    const slots = r.slots as { start_time: string; lead_local: string }[];
    expect(slots.length).toBeGreaterThan(0);
    expect(slots[0].lead_local).toContain("Asia/Taipei");
  });
  it("BD-U-011: book_demo_failed lets the link through; a draft without a link is untouched", async () => {
    expect(await (await guard({ deal_id: 800205, book_demo_failed: true, inbound: "Sounds interesting",
      outbound: `Pick a time: ${LINK}` })).json()).toMatchObject({ allow: true });
    expect(await (await guard({ deal_id: 800205, inbound: "Sounds interesting", outbound: "Happy to set up a quick demo. Which day suits you best?" })).json()).toMatchObject({ allow: true });
  });
  it("BD-U-012: with Calendly unreachable the link still goes out", async () => {
    delete (h.env as unknown as Record<string, string>).CALENDLY_PAT_DEMOS_EXAMPLE;
    expect(await (await guard({ deal_id: 800205, inbound: "Sounds interesting", outbound: `Pick a time: ${LINK}` })).json()).toMatchObject({ allow: true, action: "send" });
    expect(await (await guard({ deal_id: 800205, inbound: "Sounds interesting", book_demo_failed: true, outbound: `Pick a time: ${LINK}` })).json()).toMatchObject({ allow: true });
  });
});
