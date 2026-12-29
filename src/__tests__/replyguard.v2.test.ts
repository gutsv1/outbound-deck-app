// Reply guard v2 and the activity guard (2026-10-07, Rue's reports):
// AE working hours, no invite promises, deal ownership, and activities that
// belong to another user. Pipedrive is stubbed per test.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offHoursTimes, promisedInvite } from "../outboundrules";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

// Wed 2026-10-07 20:00 UTC = 13:00 PT.
const NOW = new Date("2026-10-07T20:00:00Z");

describe("offHoursTimes: AE hours are Mon-Fri 8:00-17:00 PT", () => {
  it("RG2-U-001: 10:00 AM Taipei on Thursday is Wednesday 7 PM PT -- outside", () => {
    const r = offHoursTimes("Perfect, Thursday (Oct 8) at 10:00 AM Taipei works on our side.", NOW);
    expect(r).toHaveLength(1);
    expect(r[0].ae_time).toBe("wednesday 19:00 America/Los_Angeles");
  });
  it("RG2-U-002: 10:00 AM PT, 2pm ET and 9:00 AM Taipei (= 6 PM PT) on a weekday", () => {
    expect(offHoursTimes("Does Thursday at 10:00 AM PT work?", NOW)).toEqual([]);
    expect(offHoursTimes("How about Friday 2pm ET?", NOW)).toEqual([]);
    expect(offHoursTimes("Friday 9:00 AM Taipei time", NOW)).toHaveLength(1);
  });
  it("RG2-U-003: a weekend slot, a 4:45 PM PT start and a 7 AM PT start are outside", () => {
    expect(offHoursTimes("Saturday at 11:00 AM PT", NOW)).toHaveLength(1);
    expect(offHoursTimes("Thursday at 4:45 PM PT", NOW)).toHaveLength(1);
    expect(offHoursTimes("Thursday at 4:30 PM PT", NOW)).toEqual([]);
    expect(offHoursTimes("Thursday at 2:45 PM PT", NOW)).toEqual([]);
    expect(offHoursTimes("Thursday at 8:00 AM PT", NOW)).toEqual([]);
    expect(offHoursTimes("tomorrow at 7:00 AM PST", NOW)).toHaveLength(1);
  });
  it("RG2-U-004: times without a zone, and plain numbers, are not judged", () => {
    expect(offHoursTimes("Thursday at 10 works, and I have 3 slots", NOW)).toEqual([]);
    expect(offHoursTimes("Call me on 555 0100 ext 7", NOW)).toEqual([]);
  });
  it("RG2-U-005: 2:00 PM Brasilia on a weekday is 10:00 AM PT -- inside", () => {
    expect(offHoursTimes("Thursday 2:00 PM Brasilia time", NOW)).toEqual([]);
  });
});

describe("promisedInvite", () => {
  it("RG2-U-010: invite promises and confirmations are caught", () => {
    for (const s of [
      "I'll send the Zoom invite to this email today.",
      "I'll set the call up from my side and send you the meeting invite with the Zoom link shortly.",
      "Consider it confirmed.",
      "You're all booked for Thursday.",
      "Calendar invite to follow.",
    ]) expect(promisedInvite(s), s).not.toBeNull();
  });
  it("RG2-U-011: a hand-off without a promise passes", () => {
    for (const s of [
      "Perfect, our team will call you then.",
      "Thanks, one of our team will call you shortly.",
      "Our team will confirm the time with you by email.",
    ]) expect(promisedInvite(s), s).toBeNull();
  });
});

describe("guards over HTTP", () => {
  let h: Harness;
  let owner = 1000107;
  let actOwner = 1000107;
  let subject: string | null = "Call to Book";
  let dealFails = false; // 500 on the deal lookup: the guard must fail closed
  beforeEach(async () => {
    h = await createHarness(true, true);
    owner = 1000107;
    actOwner = 1000107;
    subject = "Call to Book";
    dealFails = false;
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
      const deal = /\/deals\/(\d+)$/.exec(url.pathname);
      const act = /\/activities\/(\d+)$/.exec(url.pathname);
      if (deal && dealFails) return new Response("boom", { status: 500 });
      const data = deal ? { id: Number(deal[1]), user_id: { id: owner }, status: "open" }
        : act ? { id: Number(act[1]), user_id: actOwner, deal_id: 801272, ...(subject !== null ? { subject } : {}) } : null;
      return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const post = (path: string, body: unknown) => h.fetch(new Request(`https://outbound-deck.test/api/ingest/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));

  it("RG2-U-020: a reply on a deal owned by someone else is blocked", async () => {
    owner = 10000198;
    const r = await (await post("reply-guard", { deal_id: 801272, inbound: "Thanks", outbound: "Hi, following up." })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: false, owner_check: "not_owner", action: "not_owner" });
  });
  it("RG2-U-023: within 2h of an Outbound Deck booking, the confirmation passes even though the AE now owns the deal", async () => {
    owner = 22892595;
    await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(801272, "saleout", "salescanyon-ai", "et", "ev-rg2-023", "2026-10-19T17:00:00Z", new Date().toISOString()).run();
    const r = await (await post("reply-guard", { deal_id: 801272, inbound: "My number is 818-555-0138", outbound: "Thanks Justin, all set for Tuesday. The calendar invite is in your inbox." })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ owner_check: "ok" });
  });
  it("RG2-U-021: Adam's own deal, a clean draft, passes", async () => {
    const r = await (await post("reply-guard", { deal_id: 1, inbound: "Thanks", outbound: "Hi, following up." })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, owner_check: "ok" });
  });
  it("RG2-U-022: the 800205 draft is blocked for the promise and the hour", async () => {
    const r = await (await post("reply-guard", { deal_id: 800205, inbound: "Thursday 10am Taipei time is ok to me.",
      outbound: "Perfect, Thursday (Oct 8) at 10:00 AM Taipei works on our side. Consider it confirmed. I'll send the Zoom invite to this email today." })).json() as Record<string, unknown>;
    expect(r.allow).toBe(false);
    expect(r.promised_invite).not.toBeNull();
    expect((r.off_hours as unknown[]).length).toBeGreaterThan(0);
  });
  it("RG2-U-030: activity-guard allows Adam's activity and refuses Rue's", async () => {
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: true });
    owner = 10000198;
    actOwner = 10000198;
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false, owner_id: 10000198 });
  });
  it("RG2-U-034 (2026-10-21, Abe): takeover -- an activity assigned to a human on an Adam-owned deal is allowed", async () => {
    owner = 1000107;
    actOwner = 10000198;
    subject = "Cat 8 - Need Help Responding";
    const r = await (await post("activity-guard", { activity_id: 3426151 })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, owner_id: 10000198, deal_owner_id: 1000107 });
    expect(r.instruction).toBeNull();
  });
  it("RG2-U-035 (2026-10-21, Abe): a BFY YES task is refused even when the takeover would apply", async () => {
    owner = 1000107;
    actOwner = 10000198;
    subject = "BFY YES - Jane Doe, Acme Co";
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false, bfy: true });
  });
  it("RG2-U-036 (2026-10-21, Abe): takeover fail-closed -- deal owner unreadable refuses the activity", async () => {
    owner = 1000107;
    actOwner = 10000198;
    dealFails = true;
    const r = await (await post("activity-guard", { activity_id: 3426151 })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: false, owner_id: 10000198 });
    expect(String(r.instruction)).toContain("Could not verify the deal owner");
  });
  it("RG2-U-037 (2026-10-21, Abe): an activity on a deal owned by someone else is still refused", async () => {
    owner = 22892595;
    actOwner = 10000198;
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false, deal_owner_id: 22892595 });
  });
  it("RG2-U-032 (2026-10-19, Abe): activity-guard refuses a BFY YES task even though Adam owns it", async () => {
    owner = 1000107;
    subject = "BFY YES - Jane Doe, Acme Co";
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false, bfy: true });
    subject = "bfy yes (lowercase still refused)";
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false, bfy: true });
    subject = "Not a BFY match";
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: true });
  });
  it("RG2-U-033: activity-guard fail-closed when the subject cannot be read", async () => {
    owner = 1000107;
    subject = null;
    expect(await (await post("activity-guard", { activity_id: 3426151 })).json()).toMatchObject({ allow: false });
  });
  it("RG2-U-031: activity-guard needs an id and the bearer", async () => {
    expect((await post("activity-guard", {})).status).toBe(400);
    const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/activity-guard", { method: "POST", body: "{}" }));
    expect(res.status).toBe(403);
  });
});

describe("CADENCE_TASK_RE (2026-10-19, Bry 801648)", () => {
  it("RG2-U-040: follow-ups and close-if timers are cadence; call tasks are not", async () => {
    const { CADENCE_TASK_RE } = await import("../replyguard");
    for (const s of ["Follow up #1", "FU#2", "Close if not heard back", "Close-if no reply", "Lead replied, check"]) expect(CADENCE_TASK_RE.test(s), s).toBe(true);
    for (const s of ["Call to Book +1 555", "Lead Gave Availability - Book ASAP", "Call"]) expect(CADENCE_TASK_RE.test(s), s).toBe(false);
  });
});
