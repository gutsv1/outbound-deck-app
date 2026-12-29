// Full Funnel Pipedrive sync (2026-11-03): FUNNEL-SYNC-001..002, stubbed Pipedrive, real D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFunnelSync } from "../funnelsync";
import { createHarness, type Harness } from "./helpers/harness";

const SLOW = 30_000;
const NOW = new Date("2026-10-31T20:00:00Z");
let h: Harness;
let calls: string[];

const ok = (data: unknown, more = false) => new Response(JSON.stringify({ success: true, data,
  additional_data: { pagination: { more_items_in_collection: more } } }), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(async () => {
  h = await createHarness(true, true);
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (!u.hostname.endsWith("pipedrive.com")) throw new Error("unexpected " + u.hostname);
    if ((init?.method ?? "GET") !== "GET") throw new Error("write attempted");
    calls.push(u.pathname);
    if (u.pathname.endsWith("/deals/timeline")) {
      const p = u.searchParams.get("pipeline_id");
      const deals = p === "12" ? [{ id: 1, status: "won", won_time: "2026-10-28 00:13:20" }, { id: 2, status: "open", won_time: null }]
        : p === "59" ? [{ id: 3, status: "won", won_time: "2026-10-30 18:00:00" }] : [];
      return ok([{ period_start: "2026-10-27 00:00:00", deals }]);
    }
    if (u.pathname.endsWith("/activities")) {
      return ok([
        { id: 10, deal_id: 100, due_date: "2026-10-27", due_time: "18:00", done: true },
        { id: 11, deal_id: 100, due_date: "2026-10-28", due_time: "02:00", done: true }, // Oct 27 PT
        { id: 12, deal_id: 200, due_date: "2026-10-27", due_time: "18:00", done: true }, // Bryt deal -> dropped
        { id: 13, deal_id: 300, due_date: "2026-10-27", due_time: "18:00", done: true }, // cancelled booking -> dropped
      ]);
    }
    const m = u.pathname.match(/\/deals\/(\d+)$/);
    if (m) return ok({ id: Number(m[1]), pipeline_id: m[1] === "200" ? 45 : 59, stage_id: 1, status: "open" });
    throw new Error("unexpected " + u.pathname);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

describe("FUNNEL-SYNC-001", () => {
  it("won by PT won day per brand pipeline; held = VIP DEMO done minus cancels, by PT due day, brand pipelines only", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_deal_pipeline_cache (deal_id, pipeline_id, seen_at) VALUES (100, 12, 't')").run();
    await h.env.DB.prepare(`INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email,
      status, next_attempt_at, activity_id) VALUES ('canceled', 'e1', 't', 'et', 't', 'l@x', 'done', 't', 13)`).run();
    const r = await runFunnelSync(h.env, NOW, true);
    expect(r).toMatchObject({ ran: true, won: "ok", held: "ok", held_complete: true });
    const { results } = await h.env.DB.prepare("SELECT day, brand, metric, n FROM sdr_funnel_pd ORDER BY metric, day, brand").all();
    expect(results).toEqual([
      { day: "2026-10-27", brand: "westpeak", metric: "held", n: 2 },
      { day: "2026-10-27", brand: "westpeak", metric: "won", n: 1 },
      { day: "2026-10-30", brand: "plq", metric: "won", n: 1 },
    ]);
    // 100 is cached; 300's activity is a cancel and is dropped before any lookup.
    expect(calls.filter((c) => /\/deals\/\d+$/.test(c)).map((c) => c.split("/").pop())).toEqual(["200"]);
  }, SLOW);

  it("FUNNEL-SYNC-002 hourly gate: a second unforced run within the hour is too_soon and calls nothing", async () => {
    await runFunnelSync(h.env, NOW, true);
    calls = [];
    expect(await runFunnelSync(h.env, new Date(NOW.getTime() + 10 * 60_000))).toEqual({ ran: false, skipped: "too_soon" });
    expect(calls).toEqual([]);
  }, SLOW);
});
