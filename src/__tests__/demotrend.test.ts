// Demos over time (2026-11-10): DEMO-U-001..004 pure rules, DEMO-I-001..003
// the sync on real D1 with a stubbed Pipedrive, DEMO-RT-001..003 the routes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backfillWindow, bucketStart, buildDemoSeries, demoSource, nextBackfillMonth, parseDemoActivity, parseWonDeal,
} from "../democore";
import { runDemoSync } from "../demotrend";
import { createHarness, type Harness } from "./helpers/harness";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const SLOW = 30_000;
const act = (id: number, o: Record<string, unknown> = {}) => ({
  id, type: "vip_demo", deal_id: id * 10, add_time: "2026-11-03 18:00:00", due_date: "2026-11-05", due_time: "17:00:00",
  done: false, update_time: "2026-11-03 18:00:00", ...o,
});

describe("DEMO-U-001 parse + PT boundaries", () => {
  it("add_time and due are UTC -> PT days; wrong type / bad dates -> null", () => {
    expect(parseDemoActivity(act(1, { add_time: "2026-11-02 07:30:00", due_date: "2026-11-03", due_time: "05:00:00", done: true }))).toEqual({
      activity_id: 1, deal_id: 10, booked_day: "2026-11-01", due_day: "2026-11-02", done: 1, update_time: "2026-11-03 18:00:00",
    });
    // Summer (PDT, -7): 06:59 UTC is still the previous day, 07:00 is the day.
    expect(parseDemoActivity(act(2, { add_time: "2026-07-01 06:59:00" }))!.booked_day).toBe("2026-06-30");
    expect(parseDemoActivity(act(2, { add_time: "2026-07-01 07:00:00" }))!.booked_day).toBe("2026-07-01");
    expect(parseDemoActivity(act(3, { due_time: null }))!.due_day).toBe("2026-11-05");
    expect(parseDemoActivity(act(4, { deal_id: null }))!.deal_id).toBeNull();
    expect(parseDemoActivity(act(5, { type: "call" }))).toBeNull();
    expect(parseDemoActivity(act(6, { add_time: "garbage" }))).toBeNull();
  });
});

describe("DEMO-U-002 classifier", () => {
  it("Cold Calling pipelines or the cold call set win; brand pipelines = cold email; rest = other", () => {
    expect(demoSource(72)).toBe("cold_call");
    expect(demoSource(75)).toBe("cold_call");
    expect(demoSource(12, true)).toBe("cold_call");
    for (const p of [12, 78, 79, 59, 37]) expect(demoSource(p)).toBe("cold_email");
    expect(demoSource(11)).toBe("other");
    expect(demoSource(null)).toBe("other");
  });
});

describe("DEMO-U-003 buckets", () => {
  const rows = [
    { day: "2026-11-01", source: "cold_email" as const, n: 2 }, // Sunday
    { day: "2026-10-31", source: "cold_call" as const, n: 1 }, // Saturday
    { day: "2026-11-07", source: "other" as const, n: 4 },
    { day: "2026-09-30", source: "cold_email" as const, n: 9 }, // out of range
  ];
  it("weeks start Sunday, zero-filled, partial flags", () => {
    expect(bucketStart("2026-11-07", "week")).toBe("2026-11-01");
    expect(bucketStart("2026-11-01", "week")).toBe("2026-11-01");
    const w = buildDemoSeries(rows, "week", "2026-10-25", "2026-11-14", "2026-11-10");
    expect(w.map((b) => [b.start, b.end, b.cold_email, b.cold_call, b.other, b.total, b.partial])).toEqual([
      ["2026-10-25", "2026-10-31", 0, 1, 0, 1, false],
      ["2026-11-01", "2026-11-07", 2, 0, 4, 6, false],
      ["2026-11-08", "2026-11-14", 0, 0, 0, 0, true],
    ]);
  });
  it("months and days", () => {
    const m = buildDemoSeries(rows, "month", "2026-10-01", "2026-11-10", "2026-11-10");
    expect(m.map((b) => [b.start, b.end, b.total, b.partial])).toEqual([["2026-10-01", "2026-10-31", 1, false], ["2026-11-01", "2026-11-30", 6, true]]);
    expect(bucketStart("2026-12-31", "month")).toBe("2026-12-01");
    const d = buildDemoSeries(rows, "day", "2026-10-31", "2026-11-02", "2026-11-10");
    expect(d.map((b) => [b.start, b.total])).toEqual([["2026-10-31", 1], ["2026-11-01", 2], ["2026-11-02", 0]]);
    const y = buildDemoSeries([], "month", "2025-12-15", "2026-01-15", "2026-11-10");
    expect(y.map((b) => b.start)).toEqual(["2025-12-01", "2026-01-01"]);
  });
});

describe("DEMO-U-005 won deals", () => {
  it("parse: won only, won_time -> PT day, pipeline split", () => {
    const d = { id: 7, status: "won", pipeline_id: 75, won_time: "2026-11-02T07:30:00Z", update_time: "u", value: 99, currency: "CAD" };
    expect(parseWonDeal(d)).toEqual({ deal_id: 7, pipeline_id: 75, source: "cold_call", won_day: "2026-11-01", won_time: "2026-11-02T07:30:00.000Z",
      value: 99, currency: "CAD", update_time: "u" });
    expect(parseWonDeal({ ...d, pipeline_id: 79 })!.source).toBe("cold_email");
    expect(parseWonDeal({ ...d, pipeline_id: 66 })!.source).toBe("other");
    expect(parseWonDeal({ ...d, status: "lost" })).toBeNull();
    expect(parseWonDeal({ ...d, won_time: null })).toBeNull();
    expect(parseWonDeal({ ...d, won_time: "2026-11-02 07:30:00" })!.won_day).toBe("2026-11-01");
  });
  it("won rows land in the same buckets, separate fields", () => {
    const w = buildDemoSeries([{ day: "2026-11-02", source: "cold_email", n: 3 }], "week", "2026-11-01", "2026-11-14", "2026-11-20",
      [{ day: "2026-11-03", source: "cold_call", n: 2 }, { day: "2026-11-09", source: "cold_email", n: 1 }, { day: "2026-11-10", source: "other", n: 4 }]);
    expect(w.map((b) => [b.start, b.total, b.won_cold_email, b.won_cold_call, b.won_other, b.won_total])).toEqual([
      ["2026-11-01", 3, 0, 2, 0, 2], ["2026-11-08", 0, 1, 0, 4, 5]]);
  });
});

describe("DEMO-U-004 backfill windows", () => {
  it("months up to today's, then the open-ended rest", () => {
    expect(backfillWindow("2024-12", "2026-11")).toEqual(["2024-12-01", "2024-12-31"]);
    expect(nextBackfillMonth("2024-12", "2026-11")).toBe("2025-01");
    expect(nextBackfillMonth("2026-11", "2026-11")).toBe("rest");
    expect(backfillWindow("rest", "2026-11")).toEqual(["2026-12-01", "2099-12-31"]);
    expect(nextBackfillMonth("rest", "2026-11")).toBeNull();
  });
});

describe("DEMO-I-001 sync", () => {
  let h: Harness;
  const calls: string[] = [];
  let byDue: Record<string, Record<string, unknown>[]>;
  let since: Record<string, unknown>[];
  let deals: Record<number, number>;
  let won: Record<string, unknown>[][];
  const wonSince: string[] = [];
  beforeEach(async () => {
    won = [];
    wonSince.length = 0;
    h = await createHarness(true, true);
    h.env.PIPEDRIVE_API_BASE = "http://pipedrive.stub/api/v1";
    calls.length = 0;
    byDue = {};
    since = [];
    deals = {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if ((init?.method ?? "GET") !== "GET") throw new Error("unexpected write " + u.pathname);
      calls.push(u.pathname);
      if (u.pathname === "/api/v1/activities") {
        const all = byDue[u.searchParams.get("start_date") as string] ?? [];
        const start = Number(u.searchParams.get("start"));
        const page = all.slice(start, start + 2); // tiny pages to exercise paging
        return Response.json({ success: true, data: page, additional_data: { pagination: { more_items_in_collection: start + 2 < all.length, next_start: start + 2 } } });
      }
      if (u.pathname === "/api/v1/activities/collection") {
        expect(u.searchParams.get("type")).toBe("vip_demo");
        return Response.json({ success: true, data: since, additional_data: { next_cursor: null } });
      }
      if (u.pathname === "/api/v2/deals" && u.searchParams.get("status") === "won") {
        expect(u.searchParams.get("sort_by")).toBe("update_time");
        wonSince.push(u.searchParams.get("updated_since") + "|" + (u.searchParams.get("cursor") ?? ""));
        const page = won.shift() ?? [];
        return Response.json({ success: true, data: page, additional_data: { next_cursor: won.length ? "c" + won.length : null } });
      }
      if (u.pathname === "/api/v2/deals") {
        const ids = (u.searchParams.get("ids") as string).split(",").map(Number);
        return Response.json({ success: true, data: ids.filter((i) => deals[i] !== undefined).map((i) => ({ id: i, pipeline_id: deals[i] })) });
      }
      return new Response("not found", { status: 404 });
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const rows = async () => (await h.env.DB.prepare(
    "SELECT activity_id, deal_id, pipeline_id, resolved, source, booked_day, done FROM sdr_demo_activities ORDER BY activity_id").all()).results;

  it("backfills months in pages, resolves pipelines (cold call table first, then /v2/deals?ids), gate, incremental", async () => {
    byDue["2024-12-01"] = [act(1, { add_time: "2024-12-10 18:00:00" })];
    byDue["2025-01-01"] = [act(2), act(3), act(4, { deal_id: null })];
    deals = { 20: 12, 30: 79 }; // deal 10 is gone in Pipedrive
    await h.env.DB.prepare("INSERT INTO sdr_cold_call_deals (deal_id, pipeline_id, stage_id, first_seen_at, updated_at) VALUES (30, 72, 500, 'x', 'x')").run();
    const now = new Date("2025-01-20T18:00:00Z");
    const r = await runDemoSync(h.env, now);
    expect(r).toMatchObject({ ran: true, backfill: "done", upserted: 4, resolved: 3, resolve_calls: 1 });
    expect(r.backfill_pages).toBe(4); // 2024-12 (1), 2025-01 (2), rest (1)
    expect(await rows()).toEqual([
      { activity_id: 1, deal_id: 10, pipeline_id: null, resolved: 1, source: "other", booked_day: "2024-12-10", done: 0 },
      { activity_id: 2, deal_id: 20, pipeline_id: 12, resolved: 1, source: "cold_email", booked_day: "2026-11-03", done: 0 },
      { activity_id: 3, deal_id: 30, pipeline_id: 72, resolved: 1, source: "cold_call", booked_day: "2026-11-03", done: 0 },
      { activity_id: 4, deal_id: null, pipeline_id: null, resolved: 1, source: "other", booked_day: "2026-11-03", done: 0 },
    ]);
    expect(calls.filter((c) => c === "/api/v2/deals")).toHaveLength(2); // ids lookup + the won pass
    // Cache written for the cold-email deal, so the next resolve is local.
    expect((await h.env.DB.prepare("SELECT pipeline_id FROM sdr_deal_pipeline_cache WHERE deal_id = 20").first())).toEqual({ pipeline_id: 12 });

    calls.length = 0;
    expect(await runDemoSync(h.env, new Date("2025-01-20T18:10:00Z"))).toEqual({ ran: false, skipped: "too_soon" });
    expect(calls).toEqual([]);

    // Incremental: activity 2 marked done; a new one on a known-cache deal.
    since = [act(2, { done: true, update_time: "2025-01-20 19:00:00" }), act(5, { deal_id: 20, update_time: "2025-01-20 19:01:00" })];
    const r2 = await runDemoSync(h.env, new Date("2025-01-20T19:30:00Z"));
    expect(r2).toMatchObject({ ran: true, backfill: "done", backfill_pages: 0, incremental: "ok", upserted: 2, resolve_calls: 0, won: "ok", won_pages: 1 });
    expect(calls).toEqual(["/api/v1/activities/collection", "/api/v2/deals"]);
    const after = await rows();
    expect(after.find((x) => x.activity_id === 2)).toMatchObject({ done: 1, source: "cold_email", resolved: 1 });
    expect(after.find((x) => x.activity_id === 5)).toMatchObject({ pipeline_id: 12, source: "cold_email", resolved: 1 });
    const st = await h.env.DB.prepare("SELECT watermark, inc_cursor FROM sdr_demo_sync").first();
    expect(st).toEqual({ watermark: "2025-01-20 19:01:00", inc_cursor: null });
  }, SLOW);

  it("DEMO-I-004 won deals: backfill from 2024-12 in pages, watermark only after a full pass, then incremental", async () => {
    const wd = (id: number, pipeline: number, wonTime: string, upd: string, status = "won") =>
      ({ id, pipeline_id: pipeline, status, won_time: wonTime, update_time: upd, value: 1200, currency: "USD" });
    // 6 pages > WON_PAGES (5): the first run stops at the cap and keeps the cursor.
    won = [[wd(1, 12, "2025-01-02T07:30:00Z", "2025-01-02T07:30:00Z")], [wd(2, 72, "2025-02-01T18:00:00Z", "2025-02-01T18:00:00Z")],
      [wd(3, 11, "2025-03-01T18:00:00Z", "2025-03-01T18:00:00Z")], [], [], [wd(4, 59, "2023-05-01T18:00:00Z", "2025-04-01T18:00:00Z"), wd(5, 37, "x", "2025-04-02T00:00:00Z", "open")]];
    const r = await runDemoSync(h.env, new Date("2025-04-10T18:00:00Z"));
    expect(r).toMatchObject({ won: "page_cap", won_pages: 5, won_upserted: 3 });
    expect(wonSince[0]).toBe("2024-12-01T00:00:00Z|");
    expect(await h.env.DB.prepare("SELECT watermark, backfill_done FROM sdr_won_sync").first()).toEqual({ watermark: "2024-12-01T00:00:00Z", backfill_done: 0 });
    const r2 = await runDemoSync(h.env, new Date("2025-04-10T18:30:00Z"));
    expect(r2).toMatchObject({ won: "ok", won_pages: 1, won_upserted: 1 });
    expect(wonSince[5]).toBe("2024-12-01T00:00:00Z|c1");
    expect(await h.env.DB.prepare("SELECT watermark, cursor, backfill_done FROM sdr_won_sync").first())
      .toEqual({ watermark: "2025-04-02T00:00:00Z", cursor: null, backfill_done: 1 });
    expect((await h.env.DB.prepare("SELECT deal_id, pipeline_id, source, won_day, value, currency FROM sdr_won_deals ORDER BY deal_id").all()).results).toEqual([
      { deal_id: 1, pipeline_id: 12, source: "cold_email", won_day: "2025-01-01", value: 1200, currency: "USD" },
      { deal_id: 2, pipeline_id: 72, source: "cold_call", won_day: "2025-02-01", value: 1200, currency: "USD" },
      { deal_id: 3, pipeline_id: 11, source: "other", won_day: "2025-03-01", value: 1200, currency: "USD" },
      { deal_id: 4, pipeline_id: 59, source: "cold_email", won_day: "2023-05-01", value: 1200, currency: "USD" },
    ]);
    // Steady state: one call from the new watermark.
    await runDemoSync(h.env, new Date("2025-04-10T19:00:00Z"));
    expect(wonSince[6]).toBe("2025-04-02T00:00:00Z|");
  }, SLOW);

  it("DEMO-I-002 no token or red quota -> no calls", async () => {
    await h.seedQuota(1, 100);
    expect(await runDemoSync(h.env, new Date(), true)).toEqual({ ran: false, skipped: "quota_red" });
    h.env.PIPEDRIVE_API_TOKEN = undefined;
    expect(await runDemoSync(h.env, new Date(), true)).toEqual({ ran: false, skipped: "unconfigured" });
    expect(calls).toEqual([]);
  }, SLOW);

  it("DEMO-I-003 a failed page keeps the backfill position and never throws", async () => {
    vi.stubGlobal("fetch", async () => new Response("boom", { status: 500 }));
    const r = await runDemoSync(h.env, new Date("2025-01-20T18:00:00Z"));
    expect(r.ran).toBe(true);
    expect(r.backfill).toMatch(/^pipedrive_500/);
    expect(await h.env.DB.prepare("SELECT backfill_month, backfill_start, backfill_done FROM sdr_demo_sync").first())
      .toEqual({ backfill_month: "2024-12", backfill_start: 0, backfill_done: 0 });
  }, SLOW);
});

describe("DEMO-RT routes", () => {
  let a: AuthHarness;
  let admin: string;
  let member: string;
  const get = (path: string, sid: string) => a.api("GET", path, { cookie: sid });
  const ins = (id: number, deal: number | null, pipeline: number | null, source: string, booked: string, due: string, done = 0) =>
    a.env.DB.prepare(`INSERT INTO sdr_demo_activities (activity_id, deal_id, pipeline_id, resolved, source, booked_day, due_day, done, synced_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'x')`).bind(id, deal, pipeline, source, booked, due, done).run();
  beforeEach(async () => {
    a = await createAuthHarness();
    admin = await a.sessionFor(await a.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
    member = await a.sessionFor(await a.seedUser({ email: "morgan@westpeak.example", role: "member", client_id: 583 }));
  });

  it("DEMO-RT-001 admin only; bad params 400", async () => {
    expect((await get("/api/reports/demos-trend", member)).status).toBe(403);
    expect((await get("/api/reports/demos-trend?grain=year", admin)).status).toBe(400);
    expect((await get("/api/reports/demos-trend?metric=won", admin)).status).toBe(400);
    expect((await get("/api/reports/demos-trend?from=2026-11-10&to=2026-11-01", admin)).status).toBe(400);
    expect((await get("/api/reports/demos-trend?from=nope", admin)).status).toBe(400);
  }, SLOW);

  it("DEMO-RT-002 split, cold call set wins, cancels excluded, held = done by due day", async () => {
    await ins(1, 10, 12, "cold_email", "2026-11-02", "2026-11-04", 1);
    await ins(2, 20, 79, "cold_email", "2026-11-03", "2026-11-12");
    await ins(3, 30, 72, "cold_call", "2026-11-03", "2026-11-05", 1);
    await ins(4, 40, 12, "cold_email", "2026-11-04", "2026-11-06"); // deal 40 is in the cold call set -> cold_call
    await ins(5, 50, 11, "other", "2026-11-04", "2026-11-06", 1);
    await ins(6, 60, 12, "cold_email", "2026-11-04", "2026-11-06", 1); // cancelled booking
    await a.env.DB.prepare("INSERT INTO sdr_cold_call_deals (deal_id, pipeline_id, stage_id, first_seen_at, updated_at) VALUES (40, 72, 500, 'x', 'x')").run();
    // Won: deal 10 cold email, deal 40 (cold pipeline but cold call set) -> cold calling, deal 90 other next week, deal 91 outside range.
    for (const [deal, pipe, day] of [[10, 12, "2026-11-03"], [40, 12, "2026-11-05"], [90, 66, "2026-11-09"], [91, 12, "2026-10-20"]] as const) {
      await a.env.DB.prepare("INSERT INTO sdr_won_deals (deal_id, pipeline_id, source, won_day, won_time, synced_at) VALUES (?, ?, 'x', ?, 'x', 'x')").bind(deal, pipe, day).run();
    }
    await a.env.DB.prepare(`INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email, activity_id, status, next_attempt_at)
      VALUES ('canceled', 'e6', 'x', 't', 'x', 'q@x.com', 6, 'done', 'x')`).run();
    const b = (await (await get("/api/reports/demos-trend?grain=week&from=2026-11-01&to=2026-11-14", admin)).json()) as Record<string, any>;
    expect(b.ok).toBe(true);
    expect(b.source).toBe("pipedrive");
    expect(b.buckets.map((x: any) => [x.start, x.cold_email, x.cold_call, x.other, x.total])).toEqual([
      ["2026-11-01", 2, 2, 1, 5], ["2026-11-08", 0, 0, 0, 0],
    ]);
    expect(b.totals).toMatchObject({ cold_email: 2, cold_call: 2, other: 1, total: 5, won_total: 3, won_cold_email: 1, won_cold_call: 1, won_other: 1 });
    expect(b.buckets[0]).toMatchObject({ won_cold_email: 1, won_cold_call: 1, won_other: 0, won_total: 2 });
    expect(b.buckets[1]).toMatchObject({ won_other: 1, won_total: 1 });
    const held = (await (await get("/api/reports/demos-trend?grain=day&metric=held&from=2026-11-04&to=2026-11-06", admin)).json()) as Record<string, any>;
    expect(held.buckets.map((x: any) => [x.start, x.cold_email, x.cold_call, x.other])).toEqual([
      ["2026-11-04", 1, 0, 0], ["2026-11-05", 0, 1, 0], ["2026-11-06", 0, 0, 1],
    ]);
    const m = (await (await get("/api/reports/demos-trend?grain=month&from=2024-01-01&to=2026-11-10", admin)).json()) as Record<string, any>;
    expect(m.from).toBe("2025-01-01");
    expect(m.buckets).toHaveLength(23);
    expect(m.sync).toMatchObject({ available: true, activities: 6, unresolved: 0, won_available: true, won_deals: 4, won_backfill_done: false, complete: false });
  }, SLOW);

  it("DEMO-RT-003 before migration 0046: empty series, sync.available false", async () => {
    await a.env.DB.prepare("DROP TABLE sdr_demo_activities").run();
    const b = (await (await get("/api/reports/demos-trend?grain=day&from=2026-11-01&to=2026-11-03", admin)).json()) as Record<string, any>;
    expect(b.ok).toBe(true);
    expect(b.buckets.map((x: any) => x.total)).toEqual([0, 0, 0]);
    expect(b.sync.available).toBe(false);
  }, SLOW);
});
