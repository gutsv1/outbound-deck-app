// 2026-10-27 (Vubipil Uto, deal 802233): the draft said "Thursday 11am NZ time
// doesn't have an opening on our side this week" while Calendly HAD that slot.
// Two holes lined up: "nz" was not a zone word, and a draft that turns a time
// DOWN was never checked against the calendar. Calendly and Pipedrive are
// stubbed; the open slots are fixed relative weekday times in the lead's zone.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

const ET = "https://api.calendly.com/event_types/WD1";
let h: Harness;
let open: string[] = [];
let slotOffered = "";
let slotDeclined = "";

beforeEach(async () => {
  h = await createHarness(true, true);
  (h.env as unknown as Record<string, string>).CALENDLY_PAT_DEMOS_EXAMPLE = "pat";
  // Pick a UTC day t in {Tue, Wed, Thu} at least ~2 days out, so the slot
  // instants below land on AE weekdays (21:00Z/22:00Z = 2/3 PM PT on UTC day
  // t-1/t) and on weekdays in Auckland (10/11 AM NZDT on UTC day t/t+1).
  const t = new Date(Date.now() + 2 * 86400_000);
  const utcWd = (d: Date) => d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  while (!["Tue", "Wed", "Thu"].includes(utcWd(t))) t.setTime(t.getTime() + 86400_000);
  const prev = new Date(t.getTime() - 86400_000);
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const aucklandDay = (iso: string) => new Date(iso).toLocaleDateString("en-US", { weekday: "long", timeZone: "Pacific/Auckland" });
  // The lead's pick IS open; the "closest" day we offer is open too.
  open = [`${ymd(prev)}T21:00:00Z`, `${ymd(prev)}T22:00:00Z`, `${ymd(t)}T22:00:00Z`];
  slotOffered = `${aucklandDay(`${ymd(prev)}T21:00:00Z`)} 10:00 AM NZ time`;
  slotDeclined = `${aucklandDay(`${ymd(t)}T22:00:00Z`)} 11:00 AM NZ time`;
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/O1" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: ET, duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [{ kind: "zoom_conference" }] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: open.map((s) => ({ status: "available", start_time: s })) });
    }
    if (url.hostname.endsWith("pipedrive.com")) {
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, pipeline_id: 12, status: "open" } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: [] });
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const guard = async (outbound: string): Promise<Record<string, unknown>> => (await (await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ deal_id: 802233, workspace: "westpeak", lead_timezone: "Pacific/Auckland", inbound: "What time suits you this week?", outbound }),
}))).json()) as Record<string, unknown>;

describe("false unavailable: a turned-down time that IS open must be booked, not declined (HU-802233)", () => {
  it("HU-001: the incident draft is refused with book_false_unavailable", async () => {
    const r = await guard(`Hi,\n\n${slotDeclined} doesn't have an opening on our side this week. Closest I can offer is ${slotOffered} or ${slotOffered.replace("10:00", "11:00")}.`);
    expect(r).toMatchObject({ allow: false, action: "book_false_unavailable" });
    expect(r.false_unavailable).toEqual(["11:00 AM NZ time"]);
    expect((r.slots as unknown[]).length).toBeGreaterThan(0);
  });

  it("HU-002: a turned-down time that is genuinely closed still passes", async () => {
    const r = await guard(`Unfortunately ${slotDeclined.replace("11:00 AM", "6:00 AM")} is taken -- ${slotOffered} is open if that helps.`);
    expect(r.allow).toBe(true);
    expect(r.false_unavailable).toBeUndefined();
  });

  it("HU-003: the 'unfortunately ... is not available' phrasing is caught too", async () => {
    const r = await guard(`Hi, unfortunately ${slotDeclined} is not available on our side. ${slotOffered} is the closest I can do.`);
    expect(r).toMatchObject({ allow: false, action: "book_false_unavailable" });
  });

  it("HU-004: 'no openings' before a time is also a decline", async () => {
    const r = await guard(`We have no openings at ${slotDeclined} this week. ${slotOffered} is the closest.`);
    expect(r).toMatchObject({ allow: false, action: "book_false_unavailable" });
  });

  it("HU-005: a booked deal skips the check entirely", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(802233, "westi", "demos-example", "et", "ev-HU-005", open[0], new Date().toISOString()).run();
    const r = await guard(`${slotDeclined} is booked -- see you then!`);
    expect(r.allow).toBe(true);
  });
});
