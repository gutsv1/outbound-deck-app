// 2026-10-17 (Abe, Saleout): a SalesCanyon reply may offer real open times and
// then the SalesCanyon demo link as an alternative. Calendly and Pipedrive are
// stubbed; the open slots are weekdays 10:00 and 13:00 PT (DST-aware).
//
// 2026-11-24 (Abe via Pedro): the rule is RETIRED for SalesCanyon outbound
// (pipeline 63): every booking link or meeting time there is refused as
// `sc_self_signup` (see replyguard.scsignup.test.ts). SC-FB-001..010 now pin
// that on pipeline 63; SC-FB-101..110 re-run the original 2026-10-17
// assertions on pipeline 66 (Salein), where the rule still applies (D1).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { SALESCANYON_DEMO_LINK } from "../replyguard";

const ET = "https://api.calendly.com/event_types/SC1";
let h: Harness;
let open: string[] = [];
let slotA = "";
let slotB = "";
let pipeline = 63;

// Next two weekdays (PT) at least 2 days out, as "Tuesday 10:00 AM PT" etc.
function weekdays(): Date[] {
  const out: Date[] = [];
  for (let d = 2; out.length < 2; d++) {
    const t = new Date(Date.now() + d * 86400_000);
    const wd = t.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Los_Angeles" });
    if (wd !== "Sat" && wd !== "Sun") out.push(t);
  }
  return out;
}
const ymd = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
/** UTC ISO instant for <ymd> <hour>:00 in America/Los_Angeles. */
function ptToUtcIso(day: string, hour: number): string {
  const guess = new Date(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
  const ptHour = Number(guess.toLocaleString("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Los_Angeles" }));
  const offsetH = (hour - ptHour + 24) % 24; // 7 (PDT) or 8 (PST)
  return new Date(guess.getTime() + offsetH * 3600_000).toISOString().replace(".000Z", "Z");
}
const dayName = (t: Date) => t.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Los_Angeles" });

beforeEach(async () => {
  h = await createHarness(true, true);
  pipeline = 63;
  (h.env as unknown as Record<string, string>).CALENDLY_PAT_SALESCANYON_AI = "pat";
  const [a, b] = weekdays();
  // 10:00 and 13:00 PT wall-clock, DST-aware (PDT = UTC-7, PST = UTC-8).
  open = [ptToUtcIso(ymd(a), 10), ptToUtcIso(ymd(b), 13)];
  slotA = `${dayName(a)} 10:00 AM PT`;
  slotB = `${dayName(b)} 1:00 PM PT`;
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/O1" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: ET, duration: 30, scheduling_url: SALESCANYON_DEMO_LINK, locations: [{ kind: "zoom_conference" }] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: open.map((s) => ({ status: "available", start_time: s })) });
    }
    if (url.hostname.endsWith("pipedrive.com")) {
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, pipeline_id: pipeline, status: "open" } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: [] });
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const guard = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => (await (await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ deal_id: 850001, workspace: "salescanyon", lead_timezone: "America/Los_Angeles", inbound: "Sounds interesting, tell me more", ...body }),
}))).json()) as Record<string, unknown>;

describe("SalesCanyon outbound (63): the 2026-10-17 rule is retired (SC-FB)", () => {
  it("SC-FB-001: two open times + the exact SalesCanyon link is refused (sc_self_signup)", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB} work? Or if it's easier, pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-FB-002: the same draft with a different Calendly URL is still refused", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB} work? Or pick here: https://calendly.com/salescanyon-ai/other-event` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-FB-003: the right link plus a second Calendly link is refused", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB} work? ${SALESCANYON_DEMO_LINK} or https://calendly.com/demos-example/pick-a-time-for-a-demo` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-FB-004: a time that is not open is refused (sc_self_signup)", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB.replace("1:00 PM", "3:00 PM")} work? Or pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-FB-005: the SalesCanyon link with no times is allowed (2026-11-25)", async () => {
    const r = await guard({ outbound: `Pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
  });
  it("SC-FB-006: a lead who asked for a phone call never gets the link", async () => {
    const r = await guard({ inbound: "Can you just call me? 555-201-3344", outbound: `Would ${slotA} or ${slotB} work? Or pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: false, action: "sc_self_signup" });
  });
  it("SC-FB-010: the lead asked for the link, a reply with just the SalesCanyon link is allowed (2026-11-25)", async () => {
    const r = await guard({ inbound: "Can you send me a calendar link, or can I use the one on your website?", outbound: `Of course, here it is: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send", required_task_subject: null });
  });
});

describe("SalesCanyon inbound (66): real times first, then the demo link (SC-FB-1xx, D1)", () => {
  beforeEach(() => { pipeline = 66; });
  it("SC-FB-101: two open times + the exact SalesCanyon link is allowed as written", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB} work? Or if it's easier, pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-FB-104: a time that is not open makes it refused (offer_real_slots)", async () => {
    const r = await guard({ outbound: `Would ${slotA} or ${slotB.replace("1:00 PM", "3:00 PM")} work? Or pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: false, action: "offer_real_slots" });
  });
  it("SC-FB-105: the link with no times is allowed (2026-11-25: Calendly never blocked)", async () => {
    const r = await guard({ outbound: `Pick any time here: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SC-FB-110: the lead asked for the link, so a reply with just the link is allowed", async () => {
    const r = await guard({ inbound: "Can you send me a calendar link, or can I use the one on your website?", outbound: `Of course, here it is: ${SALESCANYON_DEMO_LINK}` });
    expect(r).toMatchObject({ allow: true });
  });
});
