// Early Demo Held fix (Rue, 2026-10-09, 801661).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isFutureDemo, runEarlyHeldFix } from "../earlyheld";
import { createHarness, type Harness } from "./helpers/harness";

const NOW = new Date("2026-10-09T12:00:00Z");

describe("isFutureDemo", () => {
  it("EH-U-001: an open demo meeting due later is future; done, past or non-demo is not", () => {
    expect(isFutureDemo({ subject: "New Demo Booked", type: "meeting", done: false, due_date: "2026-10-14", due_time: "16:00" }, NOW)).toBe(true);
    expect(isFutureDemo({ subject: "New Demo Booked", type: "meeting", done: true, due_date: "2026-10-14", due_time: "16:00" }, NOW)).toBe(false);
    expect(isFutureDemo({ subject: "VIP Demo", type: "vip_demo", done: false, due_date: "2026-10-08", due_time: "16:00" }, NOW)).toBe(false);
    expect(isFutureDemo({ subject: "Follow up #1", type: "task", done: false, due_date: "2026-10-14", due_time: null }, NOW)).toBe(false);
  });
});

describe("runEarlyHeldFix", () => {
  let h: Harness; let puts: { id: string; body: Record<string, unknown> }[] = []; let mover = 1000107; let acts: unknown[] = []; let oldStage: number | null = 183; let prior: unknown[] = [];
  beforeEach(async () => {
    h = await createHarness(true, true); puts = []; mover = 1000107; acts = []; oldStage = 183; prior = [];
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const ok = (d: unknown, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({ success: true, data: d, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.hostname.endsWith("pipedrive.com")) {
        if (url.pathname.endsWith("/deals") && url.searchParams.get("stage_id") === "185") return ok([{ id: 801661, update_time: "2026-10-09 11:50:00" }, { id: 1, update_time: "2026-10-01 00:00:00" }]);
        if (url.pathname.endsWith("/deals")) return ok([]);
        if (/\/deals\/801661\/flow$/.test(url.pathname)) return ok([{ object: "dealChange", data: { field_key: "stage_id", new_value: 185, old_value: oldStage, user_id: mover, log_time: "2026-10-09 11:50:00" } }, ...prior]);
        if (/\/stages\/183$/.test(url.pathname)) return ok({ id: 183, pipeline_id: 37 });
        if (/\/stages\/379$/.test(url.pathname)) return ok({ id: 379, pipeline_id: 60 });
        if (/\/deals\/801661\/activities$/.test(url.pathname)) return ok(acts.length ? acts : [{ id: 9, subject: "New Demo Booked", type: "meeting", done: false, due_date: "2026-10-14", due_time: "16:00", add_time: "2026-10-09 11:49:00" }], { additional_data: { pagination: { more_items_in_collection: false } } });
        if (/\/deals\/801661$/.test(url.pathname) && init?.method === "PUT") { puts.push({ id: "801661", body: JSON.parse(String(init.body)) }); return ok({ id: 801661 }); }
      }
      return previous(input as RequestInfo, init);
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  it("EH-U-002: Adam's early Demo Held with a future demo goes back to Qualified 20%", async () => {
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 1 });
    expect(puts).toEqual([{ id: "801661", body: { stage_id: 184 } }]);
  });
  it("EH-U-004: Adam's Demo Held with no future demo (801739, lead said 'good meeting') is reverted too", async () => {
    acts = [{ id: 9, subject: "Demo with Bob", type: "meeting", done: true, due_date: "2026-10-08", due_time: "21:00", add_time: "2026-10-07 11:49:00" }];
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 1 });
    expect(puts).toEqual([{ id: "801661", body: { stage_id: 184 } }]);
  });
  it("EH-U-003: a human's move is left alone", async () => {
    mover = 10000184;
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 0 });
    expect(puts).toHaveLength(0);
  });
  it("EH-U-005: a cross-pipeline move into Demo Held by Adam (consolidation, 800101) is left alone", async () => {
    oldStage = 379;
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 0 });
    expect(puts).toHaveLength(0);
  });
  it("EH-U-006: a deal the sweep already reverted once is not reverted again", async () => {
    prior = [{ object: "dealChange", data: { field_key: "stage_id", new_value: 184, old_value: 185, user_id: 1000107, log_time: "2026-10-09 11:20:00" } }];
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 0 });
    expect(puts).toHaveLength(0);
  });
  it("EH-U-007: a deal created straight into Demo Held by Adam (no old stage) is still reverted", async () => {
    oldStage = null;
    expect(await runEarlyHeldFix(h.env, NOW)).toMatchObject({ moved: 1 });
  });
});
