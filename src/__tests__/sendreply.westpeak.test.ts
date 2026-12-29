// Westpeak (pipeline 12) Cloud Peak playbook rules, 2026-10-14 (Rue + Toby):
// calendar link allowed after real open times, $400 setup + $300/month, no em dashes.

import { clearEventTypeCache } from "../calendly";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { ptToUtcIso, ymd } from "./helpers/ptslots";

// Weekday two days out (the stubs open 17:00Z = 10:00 AM PT daily), so the
// tests do not depend on which day they run.
const DAY2 = [1, 2, 3, 4, 5, 6].map((d) => new Date(Date.now() + d * 86400_000).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Los_Angeles" })).find((w) => w !== "Saturday" && w !== "Sunday")!;
import { wrongWestpeakPrice } from "../replyguard";

let h: Harness;
let sent: Record<string, unknown>[] = [];
let instantlyStatus = 200;
let invitees: Record<string, unknown>[] = [];
let questions: unknown[] = [];
let pipeline = 12;

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_WESTPEAK = "inst-key";
  env.CALENDLY_PAT = "pat";
  sent = []; instantlyStatus = 200; invitees = []; pipeline = 12; questions = []; clearEventTypeCache();
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") {
      sent.push(JSON.parse(String(init?.body)));
      return instantlyStatus === 200 ? ok({ id: "em-1" }) : ok({ error: "bad" }, instantlyStatus);
    }
    if (url.hostname === "api.instantly.ai" && /^\/api\/v2\/emails\/[^/]+$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ error: "not_found" }, 404); // R4/Q3: the send-reply guard fallback lookup, never the real network
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [], custom_questions: questions }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ status: "available", start_time: ptToUtcIso(ymd(new Date(Date.now() + d * 86400_000)), 10) })) });
    }
    if (url.hostname === "api.calendly.com" && url.pathname === "/invitees" && init?.method === "POST") { invitees.push(JSON.parse(String(init.body))); return ok({ resource: { uri: "https://api.calendly.com/scheduled_events/EV1/invitees/I1", event: "https://api.calendly.com/scheduled_events/EV1", reschedule_url: "https://calendly.com/reschedulings/I1", cancel_url: "https://calendly.com/cancellations/I1" } }); }
    if (url.hostname === "api.calendly.com" && url.pathname === "/scheduled_events/EV1") return ok({ resource: { location: { join_url: "https://zoom.us/j/1" }, event_memberships: [{ user_email: "ae@example.com" }] } });
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, pipeline_id: pipeline, status: "open", person_id: { value: 77 } } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+\/activities$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } }); // QA GUARD-INT-013: listDealActivities (bookingflow), never the real network
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/77")) return ok({ success: true, data: { name: "Jane Lead", first_name: "Jane", email: [{ value: "jane@lead.com", primary: true }] } });
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/activities") && init?.method === "POST") return ok({ success: true, data: { id: 5001 } });
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const post = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const base = { agent: "westi", deal_id: 801674, workspace: "westpeak", reply_to_uuid: "u-1", eaccount: "c@x.pro", subject: "Re: hi", inbound: "Sounds interesting" };

const LINK = "https://calendly.com/demos-example/pick-a-time-for-a-demo";
const j = async (body: Record<string, unknown>) => (await (await post({ ...base, ...body })).json()) as Record<string, unknown>;

describe("wrongWestpeakPrice", () => {
  it("WP-U-001: only $299/month passes, no setup fee; big anchors are ignored", () => {
    expect(wrongWestpeakPrice("pricing depends on the scope, but starts at $299 a month")).toBeNull();
    expect(wrongWestpeakPrice("$400 one-time setup, then $299 a month")).toBe("$400 one-time setup");
    expect(wrongWestpeakPrice("there's a setup fee too")).toBe("setup fee");
    expect(wrongWestpeakPrice("then it's $300 a month")).toBe("$300 a month");
    // 2026-11-05: $200 only with a non-demo lead_country (unknown = demo country, $299).
    expect(wrongWestpeakPrice("for your region it starts at $200 per month", "India")).toBeNull();
    expect(wrongWestpeakPrice("for your region it starts at $200 per month")).toBe("$200 per month");
    expect(wrongWestpeakPrice("a coordinator at $2,500/month")).toBeNull();
    expect(wrongWestpeakPrice("then it's $399 a month")).toBe("$399 a month");
    expect(wrongWestpeakPrice("plans start at $750 per month")).toBe("$750 per month");
  });
});

describe("send-reply on a Westpeak deal", () => {
  // 2026-10-20 (Jasper/Pedro): link flow replaces "times, never the link".
  it("WP-U-002: a link-only draft is allowed (link flow, 10-20)", async () => {
    expect(await j({ body_text: `Grab a time here: ${LINK}` })).toMatchObject({ allow: true, sent: true });
  });
  it("WP-U-003: a link with context is allowed; so is the link when the lead asked", async () => {
    expect(await j({ body_text: `Happy to walk you through it. Grab any time here: ${LINK}` })).toMatchObject({ allow: true, sent: true });
    expect(await j({ reply_to_uuid: "u-9", inbound: "Can you send me your booking link?", body_text: `Sure, here it is: ${LINK}` })).toMatchObject({ allow: true, sent: true });
  });
  it("WP-U-007: offering real times is sent and recorded for auto-booking", async () => {
    expect(await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` })).toMatchObject({ allow: true, sent: true });
    expect(await h.env.DB.prepare("SELECT deal_id, lead_tz FROM sdr_slot_offers").first()).toMatchObject({ deal_id: 801674, lead_tz: "America/Los_Angeles" });
  });
  it("AB-U-001: the lead picking the offered time is booked on Calendly right away", async () => {
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const r = await j({ inbound: `${DAY2} at 10am works for me`, body_text: "Great, you're all set! The calendar invite is on its way." });
    expect(r).toMatchObject({ allow: true, sent: true, autobook: { status: "booked" } });
    expect(invitees).toHaveLength(1);
    expect(await h.env.DB.prepare("SELECT deal_id FROM sdr_calendly_bookings").first()).toMatchObject({ deal_id: 801674 });
  });
  it("AB-U-002: booked but the draft doesn't confirm -> confirm_booking with the text to send", async () => {
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const r = await j({ inbound: `${DAY2} 10am please`, body_text: "Thanks for getting back to me!" });
    expect(r).toMatchObject({ allow: false, action: "confirm_booking" });
    expect(String(r.instruction)).toContain("all set");
  });
  it("AB-U-003: Calendly refuses the pick (no phone on file) -> the draft must ask for the number, not confirm", async () => {
    questions = [{ name: "Phone Number", type: "phone_number", position: 0, enabled: true, required: true }];
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const before = sent.length;
    const r = await j({ inbound: `${DAY2} at 10am works for me`, body_text: "Thanks, I'm locking that in now." });
    expect(r).toMatchObject({ allow: false, sent: false, action: "ask_phone" });
    expect(sent.length).toBe(before);
    expect(invitees).toHaveLength(0);
  });
  it("AB-U-005: asking for the phone number after a phone-blocked pick is sent", async () => {
    questions = [{ name: "Phone Number", type: "phone_number", position: 0, enabled: true, required: true }];
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const r = await j({ inbound: `${DAY2} at 10am works for me`, body_text: "Great choice. What's the best phone number to reach you, so I can send the invite?" });
    expect(r).toMatchObject({ allow: true, sent: true });
    expect(invitees).toHaveLength(0);
  });
  it("AB-U-006: price_gate: true never auto-books, even on a clear pick", async () => {
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const r = await j({ price_gate: true, inbound: `${DAY2} at 10am works, my cell is 404-555-0184`, body_text: "Before we lock a time, could you confirm the budget range works for you?" });
    expect(r).toMatchObject({ allow: true, sent: true });
    expect(invitees).toHaveLength(0);
  });
  it("AB-U-004: a pick of an offered slot that also gives a phone number still books (801284)", async () => {
    await j({ lead_timezone: "America/Los_Angeles", body_text: `Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    const r = await j({ inbound: `${DAY2} at 10am works, my cell is 404-555-0184, call me`, body_text: "Thanks, noted on our side." });
    expect(r.autobook).toMatchObject({ status: "booked" });
    expect(invitees).toHaveLength(1);
  });
  it("WP-U-004: a non-playbook price is refused, the playbook price passes", async () => {
    expect(await j({ body_text: "It's $399 a month." })).toMatchObject({ allow: false, action: "fix_price" });
    // A contract promise is named first; the price is refused all the same.
    expect(await j({ body_text: "It's $399 a month, cancel anytime." })).toMatchObject({ allow: false, action: "remove_contract_terms" });
    expect(await j({ body_text: "It's $400 one-time setup, then $299 a month." })).toMatchObject({ allow: false, action: "fix_price" });
    expect(await j({ body_text: "Pricing depends on the scope, but starts at $299 a month." })).toMatchObject({ allow: true });
  });
  it("WP-U-005: em dashes are refused", async () => {
    expect(await j({ body_text: "Love it — let's talk." })).toMatchObject({ allow: false, action: "remove_em_dash" });
  });
  it("WP-U-006: a phone request gets a demo offer with the link (10-20)", async () => {
    const r = await j({ inbound: "Please call me at 604-555-0123", body_text: `Happy to show you on a quick demo, book here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
});
