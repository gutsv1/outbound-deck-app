// 2026-10-16 (Rue, 801765): a lead who sends their own calendar, or asks us to
// book on it, is a Cat 1 handoff to the human SDR; nothing is sent or booked.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leadOwnCalendar } from "../replyguard";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

describe("leadOwnCalendar", () => {
  it("LC-U-001: the lead's own booking links are detected", () => {
    expect(leadOwnCalendar("Please pick a slot here: https://calendly.com/ahmad-e/30min")).toContain("calendly.com/ahmad-e");
    expect(leadOwnCalendar("Book via https://meetings.hubspot.com/jane-doe thanks")).toContain("meetings.hubspot.com/jane-doe");
    expect(leadOwnCalendar("https://calendar.app.google/AbC123 has my openings")).toContain("calendar.app.google");
  });
  it("LC-U-002: asking us to book on their calendar is detected without a link", () => {
    expect(leadOwnCalendar("I won't use your link. Please select a time on my calendar.")).not.toBeNull();
    expect(leadOwnCalendar("Here's my calendar, grab whatever works.")).not.toBeNull();
  });
  it("LC-U-004: a booking link that only sits in the lead's signature is not a handoff", () => {
    expect(leadOwnCalendar("Yes, happy to chat.\n\nJohn Smith | CEO, Antenity\nBOOK A MEETING: https://calendly.com/john-antenity/30min")).toBeNull();
    expect(leadOwnCalendar("Sure, send me some times.\n--\nJane\nhttps://meetings.hubspot.com/jane-doe")).toBeNull();
  });
  it("LC-U-003: our own Calendly quoted back, and ordinary replies, are not", () => {
    expect(leadOwnCalendar("> grab a time: https://calendly.com/demos-example/pick-a-time-for-a-demo")).toBeNull();
    expect(leadOwnCalendar("Let me check my calendar and get back to you.")).toBeNull();
    expect(leadOwnCalendar("Tuesday 2pm ET works, send me the link")).toBeNull();
    expect(leadOwnCalendar("https://calendly.com/pelicaniq/pelicaniq-outbound-pick-a-time-for-a-demo")).toBeNull();
  });
});

describe("reply-guard: lead calendar handoff", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness(true, true);
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
      const deal = /\/deals\/(\d+)$/.exec(url.pathname);
      const data = deal ? { id: Number(deal[1]), user_id: { id: 1000107 }, pipeline_id: 12, status: "open" } : null;
      return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const post = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));

  it("LC-U-010: the 801765 shape is refused with a Cat 1 handoff", async () => {
    const r = await (await post({ deal_id: 801765, inbound: "I don't book through links. Please select a time on my calendar: https://calendly.com/ahmad-e/meet",
      outbound: "Done! I've booked Friday 10:00 AM ET on your calendar." })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: false, action: "lead_calendar_handoff", required_task_subject: "Lead Gave Availability - Book ASAP" });
    expect(r.autobook).toBeUndefined();
  });
});
