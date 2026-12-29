// Booking lock (2026-10-20, Westi 802155): a retried request must not book
// the same deal twice. Same stubs as bookdemo.test.ts.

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


describe("book-demo booking lock", () => {
  const pick = { ...base, start_time: "2026-10-07T19:00:00Z" };
  const invitees = () => posted.filter((p) => p.url.includes("/invitees"));

  it("BD-U-LOCK-01: a live lock on the deal refuses a second booking without calling Calendly", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_booking_locks (deal_id, start_time, agent, created_at) VALUES (800205, '2026-10-07T19:00:00.000Z', 'westi', ?)")
      .bind(new Date(NOW.getTime() - 60_000).toISOString()).run();
    const r = await (await book(pick)).json() as Record<string, unknown>;
    expect(r.booked).toBe(false);
    expect(r.detail).toBe("booking_in_progress");
    expect(invitees()).toHaveLength(0);
  });

  it("BD-U-LOCK-02: a stale lock (crashed request) does not block a booking", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_booking_locks (deal_id, start_time, agent, created_at) VALUES (800205, '2026-10-07T19:00:00.000Z', 'westi', ?)")
      .bind(new Date(NOW.getTime() - 20 * 60_000).toISOString()).run();
    const r = await (await book(pick)).json() as Record<string, unknown>;
    expect(r.booked).toBe(true);
    expect(invitees()).toHaveLength(1);
  });

  it("BD-U-LOCK-03: two back-to-back calls book once", async () => {
    const a = await (await book(pick)).json() as Record<string, unknown>;
    const b = await (await book(pick)).json() as Record<string, unknown>;
    expect(a.booked).toBe(true);
    expect(b.booked).toBe(false);
    expect(invitees()).toHaveLength(1);
  });
});
