// 2026-11-24 (Abe via Pedro): SalesCanyon outbound self-signup policy, spec
// fix-spec.md §4.2 / §6.1 and Addendum A (Shopify App Store link). Pipeline
// stub = 63, workspace "salescanyon" unless a case says otherwise. Calendly
// and Pipedrive are stubbed and RECORDED; open slots are weekdays 10:00 and
// 13:00 PT (DST-aware, computed from Date.now()). One harness for the file;
// every case uses its own deal id so caches and windows never leak.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { guardCall, stubGuardUpstreams, type GuardStub } from "./helpers/guardstub";
import { openSlotFixture } from "./helpers/ptslots";
import { SALESCANYON_DEMO_LINK, SC_SELF_SIGNUP_INSTRUCTION } from "../replyguard";
import { SC_SHOPIFY_LISTING, SC_SIGNUP_URL, isScOutbound, isScOutboundDeal } from "../scpolicy";
import { REASON_ACCEPT_PHONE } from "../intent";

let h: Harness;
let st: GuardStub;
const fx = openSlotFixture();
let nextDeal = 870_000;
let deal = 0;

const PLAIN = `Thanks! The quickest way to see it is to sign up yourself at ${SC_SIGNUP_URL}, it takes two minutes.`;
const SHOPIFY = `Thanks! Since you're on Shopify, you can install it straight from the App Store: ${SC_SHOPIFY_LISTING}`;
const BOTH = `Thanks! If you're on Shopify: ${SC_SHOPIFY_LISTING}, otherwise sign up at ${SC_SIGNUP_URL}.`;
// 2026-11-25: SalesCanyon's own Calendly is allowed on SC outbound; a foreign
// booking link is the violation stimulus.
const OTHER_CAL = "https://cal.com/someone/30min";
const SC_OTHER_EVENT = "https://calendly.com/salescanyon-ai/other-event";
const PHONE_IN = "Can you just call me? 555-201-3344";
const AVAIL_IN = "Tomorrow 9am PST works for me";
const OTHER_IN = "Sounds interesting, tell me more";
const LEAD_CAL_IN = "please book via my calendar: https://calendly.com/lead/30min";

const guard = (body: Record<string, unknown>) =>
  guardCall(h, { deal_id: deal, workspace: "salescanyon", lead_timezone: "America/Los_Angeles", inbound: OTHER_IN, ...body });
const calendlyCalls = () => st.calls.filter((c) => c.host === "api.calendly.com").length;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeAll(async () => {
  h = await createHarness(true, true);
  (h.env as unknown as Record<string, string>).CALENDLY_PAT = "pat";
  st = stubGuardUpstreams({ open: fx.open });
}, 60_000);
beforeEach(() => {
  deal = nextDeal++;
  st.calls.length = 0;
  st.calendlyDown = false;
  st.activities = [];
  st.pipeline = () => 63;
});
afterAll(async () => { vi.unstubAllGlobals(); await h.dispose(); });

async function sdrBooking(dealId: number, createdAt: string, startTime: string): Promise<void> {
  await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(dealId, "saleout", "salescanyon-ai", "https://api.calendly.com/event_types/SC1", `https://api.calendly.com/scheduled_events/B${dealId}`, startTime, createdAt).run();
}
/** Production shape for salescanyon-ai (review S-1): the drain settles it
 *  `ignored` and never sets deal_id; only invitee_email ties it to the lead. */
async function bookingEvent(email: string, kind: "created" | "canceled", eventUri: string, startTime: string, dealId: number | null = null): Promise<void> {
  await h.env.DB.prepare("INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email, next_attempt_at, status, team_slug, deal_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'ignored', 'salescanyon-ai', ?)")
    .bind(kind, eventUri, iso(0), "https://api.calendly.com/event_types/SC1", startTime, email, iso(0), dealId).run();
}
const emailOf = (d: number) => `lead${d}@example.com`;

describe("isScOutbound / isScOutboundDeal truth table (spec §6.1)", () => {
  it("SC-SU-H-001: pipeline 63 or an SC workspace with no pipeline", () => {
    expect(isScOutbound(63, null)).toBe(true);
    expect(isScOutbound(null, "salescanyon")).toBe(true);
    expect(isScOutbound(null, "SalesCanyon_WS2")).toBe(true);
    for (const [p, w] of [[12, "salescanyon"], [59, null], [37, null], [null, "westpeak"], [null, null], [66, "salescanyon"], [66, null]] as const) {
      expect(isScOutbound(p, w)).toBe(false);
    }
  });
  it("SC-SU-H-002: audit variant keys on the lane when the pipeline is unknown", () => {
    expect(isScOutboundDeal(63, null)).toBe(true);
    expect(isScOutboundDeal(null, "saleout")).toBe(true);
    expect(isScOutboundDeal(59, "saleout")).toBe(false);
    expect(isScOutboundDeal(66, null)).toBe(false);
    expect(isScOutboundDeal(null, "salein")).toBe(false);
    expect(isScOutboundDeal(null, null)).toBe(false);
  });
});

describe("SC outbound, no existing demo (spec §4.2)", () => {
  it("SC-SU-001: call request + plain reply is allowed, no task", async () => {
    const r = await guard({ inbound: PHONE_IN, outbound: PLAIN });
    expect(r).toMatchObject({ allow: true, action: "send", intent: "PHONE_REQUEST", required_task_subject: null });
  });
  it("SC-SU-002: short yes + phone in the signature, plain reply is allowed", async () => {
    const r = await guard({ inbound: "Sure, how it works?\n\nJohn Smith\nOwner, Acme Pumps\n(555) 201-3344", outbound: PLAIN });
    expect(r).toMatchObject({ allow: true, intent: "PHONE_REQUEST", reason: REASON_ACCEPT_PHONE });
  });
  it("SC-SU-003: availability + plain reply is allowed", async () => {
    const r = await guard({ inbound: AVAIL_IN, outbound: PLAIN });
    expect(r).toMatchObject({ allow: true, action: "send", intent: "AVAILABILITY", required_task_subject: null });
  });
  it("SC-SU-004: call request + the SalesCanyon demo link -> allowed (2026-11-25), no task, no Calendly", async () => {
    const ok = await guard({ inbound: PHONE_IN, outbound: `Happy to, grab a time here: ${SALESCANYON_DEMO_LINK}` });
    expect(ok).toMatchObject({ allow: true, action: "send", required_task_subject: null });
    expect(ok.signup_url).toBeUndefined();
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-004b: call request + a foreign booking link -> sc_self_signup, names signup links and the SC Calendly, no call/book-demo", async () => {
    const r = await guard({ inbound: PHONE_IN, outbound: `Happy to, grab a time here: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup", required_task_subject: null, signup_url: SC_SIGNUP_URL });
    expect(String(r.instruction)).toContain(SALESCANYON_DEMO_LINK);
    const ins = String(r.instruction);
    expect(ins).toContain(SC_SELF_SIGNUP_INSTRUCTION);
    expect(ins).toContain("https://salescanyon.example");
    expect(ins).toContain(SC_SHOPIFY_LISTING);
    for (const bad of ["call activity", "someone will call", "book-demo"]) expect(ins).not.toContain(bad);
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-005: availability + a Calendly link -> sc_self_signup, not scenario J", async () => {
    const r = await guard({ inbound: AVAIL_IN, outbound: `Here you go: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup", required_task_subject: null });
  });
  it("SC-SU-006: OTHER + a SalesCanyon Calendly link with slots open -> allowed, no slots, no Calendly lookup", async () => {
    const r = await guard({ outbound: `Pick any time here: ${SC_OTHER_EVENT}` });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
    expect(r.slots).toBeUndefined();
    expect(r.scheduling_url).toBeUndefined();
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-068: SalesCanyon Calendly in the signature + plain reply -> allowed; cal.com -> sc_self_signup naming the SC link", async () => {
    const ok = await guard({ inbound: AVAIL_IN, outbound: `${PLAIN}\n\nEmily | Book a demo: ${SALESCANYON_DEMO_LINK}` });
    expect(ok).toMatchObject({ allow: true, action: "send" });
    const bad = await guard({ inbound: PHONE_IN, outbound: `Grab a time: https://cal.com/someone/30min` });
    expect(bad).toMatchObject({ allow: false, action: "sc_self_signup", required_task_subject: null });
    expect(String(bad.instruction)).toContain(SALESCANYON_DEMO_LINK);
    const timed = await guard({ outbound: `Would ${fx.slotA} work? Or pick here: ${SALESCANYON_DEMO_LINK}` });
    expect(timed).toMatchObject({ allow: false, action: "sc_self_signup" });
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-069: any Calendly team (Westpeak, demos-example) on SC outbound -> allowed (2026-11-25)", async () => {
    for (const u of ["https://calendly.com/westpeak/demo", "https://calendly.com/demos-example/pick-a-time-for-a-demo"]) {
      const r = await guard({ inbound: PHONE_IN, outbound: `Grab a time: ${u}` });
      expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
    }
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-007: two open times, no link -> sc_self_signup", async () => {
    const r = await guard({ outbound: `Would ${fx.slotA} or ${fx.slotB} work?` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup", offered_slots: [] });
  });
});

describe("SC outbound: times, link escapes and unrelated guards (spec §4.2)", () => {
  it("SC-SU-008: plain draft repeating the lead's time -> sc_self_signup, no Calendly verdict", async () => {
    const r = await guard({ inbound: AVAIL_IN, outbound: `${fx.dayA} 9:00 AM PT works, talk then.` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
    expect(String(r.instruction)).not.toContain("not open in Calendly");
  });
  it("SC-SU-009: the same with Calendly down -> sc_self_signup (not verify_times), zero Calendly calls", async () => {
    st.calendlyDown = true;
    const r = await guard({ inbound: AVAIL_IN, outbound: `${fx.dayA} 9:00 AM PT works, talk then.` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
    expect(calendlyCalls()).toBe(0);
  });
  it("SC-SU-010: the lead asked for a calendar link, draft = demo link -> allowed", async () => {
    const r = await guard({ inbound: "Can you send me a calendar link?", outbound: `Of course, here it is: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
  });
  it("SC-SU-011: book_demo_failed + a foreign Calendly link -> sc_self_signup", async () => {
    const r = await guard({ book_demo_failed: true, outbound: `Here is the link: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-012: a declined time is not an offer -> allowed", async () => {
    const r = await guard({ outbound: `Not ${fx.dayA} 7:00 PM ET, that doesn't work; you can sign up at ${SC_SIGNUP_URL}` });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-013: $1,000 per month + plain -> fix_price (unrelated guard still wins)", async () => {
    const r = await guard({ outbound: `Plans are $1,000 per month. ${PLAIN}` });
    expect(r).toMatchObject({ allow: false, action: "fix_price" });
    expect(r.signup_url).toBeUndefined();
  });
  it("SC-SU-014: invite promise -> no_invite_promise, SC wording, no book-demo / task", async () => {
    const r = await guard({ outbound: `${PLAIN} I'll send the calendar invite shortly.` });
    expect(r).toMatchObject({ allow: false, action: "no_invite_promise", signup_url: SC_SIGNUP_URL, required_task_subject: null });
    const ins = String(r.instruction);
    expect(ins).not.toContain("book-demo");
    expect(ins).not.toContain("create a task");
    expect(ins).toContain(SC_SIGNUP_URL);
    expect(ins).toContain(SC_SHOPIFY_LISTING);
  });
  it("SC-SU-042: Calendly link + $1,000 per month -> sc_self_signup, both problems reported", async () => {
    const r = await guard({ outbound: `Plans are $1,000 per month. Grab a time: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
    expect(String(r.instruction)).toContain(SC_SELF_SIGNUP_INSTRUCTION);
    expect(String(r.instruction)).toContain("$750/month");
  });
});

const DAY = 86400_000;
/** Calendly webhook form: microsecond fraction (…T17:00:00.000000Z). */
const calendlyTs = (ms: number) => iso(ms).replace(/\.(\d{3})Z$/, ".$1000Z");
const TWO_TIMES = () => `Would ${fx.slotA} or ${fx.slotB} work?`;

describe("SC outbound with an existing demo keeps master behaviour (spec §4.3, D5)", () => {
  it("SC-SU-020: fresh Outbound Deck booking + confirmation draft -> allowed", async () => {
    await sdrBooking(deal, iso(0), fx.open[0]);
    const r = await guard({ outbound: `You're all set for ${fx.dayA}, the invite is in your inbox.` });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-021: fresh booking + a Calendly reschedule link -> allowed, no booking link", async () => {
    await sdrBooking(deal, iso(0), fx.open[0]);
    const r = await guard({ outbound: "Need to move it? Use https://calendly.com/reschedulings/abc anytime." });
    expect(r).toMatchObject({ allow: true, booking_link: null });
  });
  it("SC-SU-022: booking made 5 days ago, demo still ahead + two open times -> legacy check ran, allowed", async () => {
    await sdrBooking(deal, iso(-5 * DAY), fx.open[0]);
    const r = await guard({ outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: true, action: "send" });
    expect(calendlyCalls()).toBeGreaterThan(0);
  });
  it("SC-SU-023: booking older than 48h whose demo started over 24h ago -> exemption expired", async () => {
    await sdrBooking(deal, iso(-4 * DAY), iso(-2 * DAY));
    const r = await guard({ outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-024: lead-booked SC webhook booking (ignored, deal_id NULL, matched by email) starting in 1 hour -> legacy, Calendly called", async () => {
    await bookingEvent(emailOf(deal), "created", `https://api.calendly.com/scheduled_events/W${deal}`, calendlyTs(3600_000));
    const r = await guard({ lead_email: emailOf(deal), outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: true, action: "send" });
    expect(calendlyCalls()).toBeGreaterThan(0);
  });
  it("SC-SU-025: the same webhook booking, cancelled -> sc_self_signup", async () => {
    const uri = `https://api.calendly.com/scheduled_events/W${deal}`;
    await bookingEvent(emailOf(deal), "created", uri, calendlyTs(3600_000));
    await bookingEvent(emailOf(deal), "canceled", uri, calendlyTs(3600_000));
    const r = await guard({ lead_email: emailOf(deal), outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-026: booking made 5 days ago, demo ahead + offered times -> legacy action, not sc_self_signup", async () => {
    await sdrBooking(deal, iso(-5 * DAY), fx.open[0]);
    const r = await guard({ outbound: TWO_TIMES() });
    expect(r.action).not.toBe("sc_self_signup");
  });
  it("SC-SU-027: webhook booking that started 1 hour ago is not an existing demo", async () => {
    await bookingEvent(emailOf(deal), "created", `https://api.calendly.com/scheduled_events/W${deal}`, calendlyTs(-3600_000));
    const r = await guard({ lead_email: emailOf(deal), outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
});

describe("Lead-booked SC demos by invitee email, deal 0 (review S-1, S-2)", () => {
  const uri = () => `https://api.calendly.com/scheduled_events/E${deal}`;
  it("SC-SU-060: email-matched SC booking (no deal_id) + offered times -> legacy action, not sc_self_signup", async () => {
    await bookingEvent(emailOf(deal), "created", uri(), calendlyTs(2 * DAY));
    const r = await guard({ lead_email: emailOf(deal), outbound: TWO_TIMES() });
    expect(r.action).not.toBe("sc_self_signup");
  });
  it("SC-SU-061: a booking under a different email -> sc_self_signup", async () => {
    await bookingEvent(`someone.else${deal}@example.com`, "created", uri(), calendlyTs(2 * DAY));
    const r = await guard({ lead_email: emailOf(deal), outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-062: the email match ignores case on both sides", async () => {
    await bookingEvent(`Lead${deal}@Example.com`, "created", uri(), calendlyTs(2 * DAY));
    const r = await guard({ lead_email: `  LEAD${deal}@EXAMPLE.COM `, outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-063: no lead_email -> an unrouted booking is not found, sc_self_signup", async () => {
    await bookingEvent(emailOf(deal), "created", uri(), calendlyTs(2 * DAY));
    const r = await guard({ outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-064: a routed booking event (deal_id set) still counts without lead_email", async () => {
    await bookingEvent(`routed${deal}@example.com`, "created", uri(), calendlyTs(2 * DAY), deal);
    const r = await guard({ outbound: TWO_TIMES() });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-065: deal 0 with a fresh, future deal-0 booking does not switch the rule off", async () => {
    await sdrBooking(0, iso(0), fx.open[0]);
    await bookingEvent(`deal0-${deal}@example.com`, "created", `https://api.calendly.com/scheduled_events/Z0`, calendlyTs(2 * DAY), 0);
    const r = await guard({ deal_id: 0, lead_email: emailOf(deal), outbound: `Grab a time: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
    const p = await guard({ deal_id: 0, outbound: `${PLAIN} I'll send the calendar invite shortly.` });
    expect(p).toMatchObject({ allow: false, action: "no_invite_promise" });
    expect(p).toMatchObject({ signup_url: SC_SIGNUP_URL });
  });
});

describe("raw slot list wording on SC outbound (review N-2)", () => {
  const LIST = "Here are some options: ['Tuesday, Nov 3, 9:00 AM (America/Los_Angeles)', 'Wednesday, Nov 4, 2:00 PM (America/Los_Angeles)']";
  it("SC-SU-066: SC outbound raw list -> raw_slot_list that says remove the times, not write them as prose", async () => {
    const r = await guard({ outbound: LIST });
    expect(r).toMatchObject({ allow: false, action: "raw_slot_list" });
    const ins = String(r.instruction);
    expect(ins).not.toContain("Write the times as normal prose");
    expect(ins).toContain("remove every meeting time");
    expect(ins).toContain(SC_SIGNUP_URL);
    expect(ins).toContain(SC_SELF_SIGNUP_INSTRUCTION);
  });
  it("SC-SU-067: off SC (pipeline 37) the raw list keeps the prose wording", async () => {
    st.pipeline = () => 37;
    const r = await guard({ outbound: LIST });
    expect(r).toMatchObject({ allow: false, action: "raw_slot_list" });
    expect(String(r.instruction)).toContain("Write the times as normal prose");
  });
});

describe("SC outbound detection and controls (spec §4.1, §5)", () => {
  const LINK_DRAFT = `Happy to, grab a time here: ${OTHER_CAL}`;
  it("SC-SU-030: pipeline 63 with no workspace selects the rule", async () => {
    const r = await guard({ workspace: undefined, inbound: PHONE_IN, outbound: LINK_DRAFT });
    expect(r).toMatchObject({ action: "sc_self_signup", pipeline_id: 63 });
  });
  it("SC-SU-031: Pipedrive 500, no cache, workspace salescanyon_ws2 -> workspace fallback", async () => {
    st.pipeline = () => "fail";
    const r = await guard({ workspace: "salescanyon_ws2", inbound: PHONE_IN, outbound: LINK_DRAFT });
    expect(r).toMatchObject({ action: "sc_self_signup", owner_check: "unavailable", pipeline_id: null });
  });
  it("SC-SU-032: Pipedrive 500 after pipeline 63 was cached, no workspace -> cache selects the rule", async () => {
    expect((await guard({ workspace: undefined, outbound: PLAIN })).pipeline_id).toBe(63);
    st.pipeline = () => "fail";
    const r = await guard({ workspace: undefined, inbound: PHONE_IN, outbound: LINK_DRAFT });
    expect(r).toMatchObject({ action: "sc_self_signup", owner_check: "unavailable", pipeline_id: 63 });
  });
  it("SC-SU-033: pipeline 37 on a salescanyon workspace follows its pipeline (scenario I)", async () => {
    st.pipeline = () => 37;
    const r = await guard({ inbound: PHONE_IN, outbound: LINK_DRAFT });
    expect(r).toMatchObject({ action: "scenario_I_call_to_book", required_task_subject: "Call to Book" });
  });
  it("SC-SU-035: pipeline 66 (D1) keeps the 2026-10-17 times + demo link rule", async () => {
    st.pipeline = () => 66;
    const r = await guard({ outbound: `${TWO_TIMES()} Or pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-036: Pipedrive answers with no pipeline_id -> the workspace does not decide (spec §4.1)", async () => {
    st.pipeline = () => null;
    const r = await guard({ inbound: PHONE_IN, outbound: LINK_DRAFT });
    expect(r).toMatchObject({ owner_check: "ok", pipeline_id: null, action: "scenario_I_call_to_book" });
  });
  it("SC-SU-040: the lead's own calendar + plain reply is allowed, no task (D4)", async () => {
    const r = await guard({ inbound: LEAD_CAL_IN, outbound: PLAIN });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
    expect(r.lead_calendar).toBeTruthy();
  });
  it("SC-SU-041: an old open human Call to Book task does not block; it is taken over", async () => {
    const add = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").slice(0, 19);
    st.activities = [{ id: 7001, user_id: 555, subject: "Call to Book", done: false, add_time: add }];
    const r = await guard({ inbound: PHONE_IN, outbound: PLAIN });
    expect(r).toMatchObject({ allow: true, action: "send" });
    expect((r.human_task_taken_over as { id: number }).id).toBe(7001);
  });
  it("SC-SU-043: a plain draft never runs the existing-demo lookup (lazy gate)", async () => {
    const real = h.env.DB;
    const seen: string[] = [];
    h.env.DB = new Proxy(real, { get: (t, p) => {
      if (p === "prepare") return (q: string) => { seen.push(q); return t.prepare(q); };
      const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v;
    } });
    try {
      const r = await guard({ inbound: PHONE_IN, outbound: PLAIN });
      expect(r).toMatchObject({ allow: true });
      expect(seen.some((q) => q.includes("sdr_booking_events"))).toBe(false);
      await guard({ inbound: PHONE_IN, outbound: `Grab a time: ${OTHER_CAL}` });
      expect(seen.some((q) => q.includes("sdr_booking_events"))).toBe(true);
    } finally { h.env.DB = real; }
  });
});

describe("Addendum A: Shopify App Store listing (A-1..A-5)", () => {
  for (const [id, label, inbound] of [["SC-SU-050", "PHONE_REQUEST", PHONE_IN], ["SC-SU-051", "AVAILABILITY", AVAIL_IN], ["SC-SU-052", "OTHER", OTHER_IN]] as const) {
    it(`${id}: Shopify-link reply is allowed for ${label} (A-1, A-2)`, async () => {
      const r = await guard({ inbound, outbound: SHOPIFY });
      expect(r).toMatchObject({ allow: true, action: "send", intent: label, required_task_subject: null, booking_link: null, link_sent: false });
      expect(calendlyCalls()).toBe(0);
    });
  }
  it("SC-SU-053: Shopify-link reply to the lead's own calendar is allowed, no task (A-1, D4)", async () => {
    const r = await guard({ inbound: LEAD_CAL_IN, outbound: SHOPIFY });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
  });
  it("SC-SU-054: a reply carrying both links is allowed (A-1)", async () => {
    const r = await guard({ inbound: PHONE_IN, outbound: BOTH });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-SU-055: Shopify link + a Calendly link is refused (A-5)", async () => {
    const r = await guard({ inbound: PHONE_IN, outbound: `${SHOPIFY} Or grab a time: ${OTHER_CAL}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-056: Shopify link + a zoned meeting time is refused (A-5)", async () => {
    const r = await guard({ inbound: AVAIL_IN, outbound: `${SHOPIFY} Or we can talk ${fx.slotA}.` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-SU-057: Shopify link + an invite promise is refused (A-5)", async () => {
    const r = await guard({ outbound: `${SHOPIFY} I'll send the calendar invite shortly.` });
    expect(r).toMatchObject({ allow: false, action: "no_invite_promise", signup_url: SC_SIGNUP_URL });
  });
  it("SC-SU-058: the refusal names both destinations (A-3)", async () => {
    const r = await guard({ inbound: AVAIL_IN, outbound: `Here you go: ${OTHER_CAL}` });
    const ins = String(r.instruction);
    expect(ins).toContain(`${SC_SHOPIFY_LISTING} for Shopify stores`);
    expect(ins).toContain(`${SC_SIGNUP_URL} for everyone else`);
  });
});

describe("SC-SU-E-001: reply-guard end to end", () => {
  it("SC-SU-E-001: POST /api/ingest/reply-guard, pipeline 63, call request, plain draft -> 200 send", async () => {
    const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deal_id: deal, workspace: "salescanyon", inbound: PHONE_IN, outbound: PLAIN }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, allow: true, action: "send" });
  });
});
