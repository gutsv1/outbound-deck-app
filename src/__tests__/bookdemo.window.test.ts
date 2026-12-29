// 2026-10-16 (Westi, 801830): "next Friday AM" could not be checked because
// book-demo only listed the next six slots. An optional from/to window lists
// that day, and a start_time past the 7-day search is checked around its day.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleBookDemo } from "../bookdemo";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

const NOW = new Date("2026-10-17T00:30:00Z");
const ET = "https://api.calendly.com/event_types/ET1";
let h: Harness;
let queries: { start: string; end: string }[] = [];

beforeEach(async () => {
  h = await createHarness(true, true);
  (h.env as unknown as Record<string, string>).CALENDLY_PAT_DEMOS_EXAMPLE = "pat";
  queries = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "https://api.calendly.com/organizations/O1" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: ET, duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") {
        const start = url.searchParams.get("start_time") ?? "", end = url.searchParams.get("end_time") ?? "";
        queries.push({ start, end });
        // Fri Oct 23 9:00 and 10:00 AM PT (16:00Z, 17:00Z); Tue Oct 27 10:00 AM PT.
        const all = ["2026-10-23T16:00:00Z", "2026-10-23T17:00:00Z", "2026-10-27T17:00:00Z"].filter((s) => s >= start && s <= end);
        return ok({ collection: all.map((s) => ({ status: "available", start_time: s })) });
      }
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com")) {
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, status: "open" } });
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const call = (body: Record<string, unknown>) => handleBookDemo(new Request("https://outbound-deck.test/api/ingest/book-demo", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ agent: "westi", deal_id: 801830, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", invitee: { name: "Ross", email: "ross@example.com", timezone: "America/Los_Angeles" }, ...body }),
}), h.env, NOW);

describe("book-demo window", () => {
  it("BD-W-001: from/to lists the slots on that day", async () => {
    const r = await (await call({ from: "2026-10-23T15:00:00Z", to: "2026-10-23T19:00:00Z" })).json() as { slots: { start_time: string }[] };
    expect(queries[0]).toMatchObject({ start: "2026-10-23T15:00:00.000Z", end: "2026-10-23T19:00:00.000Z" });
    expect(r.slots.map((s) => s.start_time)).toEqual(["2026-10-23T16:00:00.000Z", "2026-10-23T17:00:00.000Z"]);
  });
  it("BD-W-002: a start_time past the default 7-day search is looked up around its own day", async () => {
    await call({ start_time: "2026-10-27T17:00:00Z" });
    expect(queries[0].start <= "2026-10-27T17:00:00.000Z" && queries[0].end >= "2026-10-27T17:00:00.000Z").toBe(true);
  });
});

describe("spreadByDay", () => {
  it("BD-W-010: a 4-day window returns slots from every day, not just the first two", async () => {
    const { spreadByDay } = await import("../slots");
    const days = ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"];
    const times = days.flatMap((d) => [15, 16, 17, 18, 19, 20, 21, 22].map((h) => Date.parse(`${d}T${h}:00:00Z`)));
    const out = spreadByDay(times, 16, 4);
    expect(new Set(out.map((t) => new Date(t).toISOString().slice(0, 10)))).toEqual(new Set(days));
    expect(out).toHaveLength(16);
  });
  it("BD-W-011: each day's picks span the day, so the last (afternoon) slot is offered", async () => {
    const { spreadByDay } = await import("../slots");
    const times = [15, 16, 17, 18, 19, 20, 21, 22].map((h) => Date.parse(`2026-10-20T${h}:00:00Z`));
    const out = spreadByDay(times, 16, 4).map((t) => new Date(t).getUTCHours());
    expect(out).toEqual([15, 17, 20, 22]);
  });
});
