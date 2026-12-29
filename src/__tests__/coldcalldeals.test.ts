// Cold Calling vs Cold Email (2026-11-09): CALL-U-001..004 pure rules, CALL-I-001..002 sync on real D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBoard, type RosterRow } from "../aeboard";
import type { BookingRow } from "../aecore";
import { bookedAtFor, sourceOf } from "../callcore";
import { loadColdCallBookings, loadColdCallSet, runColdCallSync } from "../coldcalldeals";
import { buildBookings, type LedgerRow } from "../reportbookings";
import { createHarness, type Harness } from "./helpers/harness";

describe("CALL-U-001 booked_at", () => {
  const d = (stage_id: number, pipeline_id = 72) => ({ pipeline_id, stage_id, stage_change_time: "2026-11-09T16:00:00Z" });
  it("first seen at Demo Booked -> stage_change_time; CCC -> null", () => {
    expect(bookedAtFor(null, d(500))).toBe("2026-11-09T16:00:00.000Z");
    expect(bookedAtFor(null, d(526, 75))).toBe("2026-11-09T16:00:00.000Z");
    expect(bookedAtFor(null, d(499))).toBeNull();
  });
  it("first seen at a later stage -> null; watched CCC -> Demo Booked -> set; never overwritten", () => {
    expect(bookedAtFor(null, d(501))).toBeNull();
    expect(bookedAtFor({ stage_id: 501, booked_at: null }, d(500))).toBeNull();
    expect(bookedAtFor({ stage_id: 499, booked_at: null }, d(500))).toBe("2026-11-09T16:00:00.000Z");
    expect(bookedAtFor({ stage_id: 500, booked_at: "2026-11-01T00:00:00.000Z" }, d(502))).toBe("2026-11-01T00:00:00.000Z");
  });
});

describe("CALL-U-002 classifier", () => {
  it("deal in the set = cold_call, else (and null) cold_email", () => {
    const ph = new Set([7]);
    expect(sourceOf(7, ph)).toBe("cold_call");
    expect(sourceOf(8, ph)).toBe("cold_email");
    expect(sourceOf(null, ph)).toBe("cold_email");
  });
});

const b = (o: Partial<LedgerRow>): LedgerRow => ({ kind: "created", event_uri: "e1", invitee_uri: "i1", old_invitee_uri: null, rescheduled: 0,
  route_key: "outbound", start_time: "2026-11-05T17:00:00Z", end_time: null, ae_email: "bob@w.com", host_email: "bob@w.com",
  host_name: "Bob", received_at: "2026-11-02T18:00:00Z", status: "done", deal_id: null, ...o });

describe("CALL-U-003 bookings split", () => {
  it("ledger rows split by deal; Pipedrive cold call deals added, deduped by deal_id", () => {
    const rows = [b({ deal_id: 1 }), b({ event_uri: "e2", invitee_uri: "i2", deal_id: 2 }), b({ event_uri: "e3", invitee_uri: "i3", deal_id: 3, route_key: "plq" })];
    const callDeals = [
      { deal_id: 2, pipeline_id: 72, booked_at: "2026-11-02T19:00:00Z", owner_email: "al@w.com", title: "x" },
      { deal_id: 9, pipeline_id: 75, booked_at: "2026-11-02T20:00:00Z", owner_email: "al@w.com", title: "y" },
      { deal_id: 10, pipeline_id: 72, booked_at: "2026-11-04T20:00:00Z", owner_email: "al@w.com", title: "other day" },
    ];
    const r = buildBookings("2026-11-02", rows, new Set([2, 9, 10]), callDeals);
    expect(r.totals.booked).toBe(3);
    expect(r.sources.cold_email.totals.booked).toBe(2);
    expect(r.sources.cold_email.routes.map((x) => x.route).sort()).toEqual(["outbound", "plq"]);
    expect(r.sources.cold_call.totals.booked).toBe(2);
    expect(r.sources.cold_call.routes.map((x) => [x.route, x.booked])).toEqual([["outbound", 1], ["cold_call_inlume", 1]]);
    expect(r.sources.cold_call.aes.map((a) => [a.email, a.booked])).toEqual([["al@w.com", 1], ["bob@w.com", 1]]);
  });
});

describe("CALL-U-004 AE Load per-day split", () => {
  it("n = n_call + n_ce, capacity unchanged", () => {
    const row = (ev: string, deal: number | null): BookingRow => ({ kind: "created", event_uri: ev, invitee_uri: ev, old_invitee_uri: null,
      rescheduled: 0, route_key: "outbound", start_time: "2026-11-03T17:00:00Z", end_time: null, ae_email: "bob@w.com",
      host_email: "bob@w.com", host_name: "Bob", received_at: "2026-11-02T10:00:00Z", deal_id: deal });
    const ae: RosterRow = { email: "bob@w.com", name: "Bob", active: 1, daily_capacity: 6, weekly_capacity: 25, slack_user_id: null, notes: null };
    const board = buildBoard([ae], [row("a", 5), row("b", 6), row("c", null)], new Date("2026-11-02T20:00:00Z"), new Set([5]));
    expect(board.aes[0].days[1]).toMatchObject({ date: "2026-11-03", n: 3, n_call: 1, n_ce: 2, cap: 6, pct: 50 });
  });
});

describe("CALL-I-001 sync", () => {
  let h: Harness;
  const calls: string[] = [];
  let pages: Record<string, unknown>[][] = [];
  beforeEach(async () => {
    h = await createHarness(true, true);
    h.env.PIPEDRIVE_API_BASE = "http://pipedrive.stub/api/v1";
    calls.length = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      calls.push(u.pathname + "?" + u.searchParams.get("pipeline_id") + "&" + (u.searchParams.get("cursor") ?? ""));
      const p72 = u.searchParams.get("pipeline_id") === "72";
      const data = p72 ? pages.shift() ?? [] : [];
      return new Response(JSON.stringify({ success: true, data, additional_data: { next_cursor: p72 && pages.length ? "c2" : null } }));
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const deal = (id: number, stage: number, upd: string) => ({ id, title: `D${id}`, owner_id: 10000177, pipeline_id: 72, stage_id: stage,
    stage_change_time: "2026-11-09T16:00:00Z", update_time: upd });

  it("v2 list, upserts, booked_at rules, owner -> AE email, 15-min gate, watermark stops paging", async () => {
    pages = [[deal(1, 500, "2026-11-09T17:00:00Z"), deal(2, 501, "2026-11-09T16:30:00Z")], [deal(3, 499, "2026-11-09T15:00:00Z")]];
    const now = new Date("2026-11-09T18:00:00Z");
    const r = await runColdCallSync(h.env, now);
    expect(r.map((x) => [x.pipeline_id, x.outcome, x.pages, x.upserted])).toEqual([[72, "ok", 2, 3], [75, "ok", 1, 0]]);
    expect(calls[0]).toBe("/api/v2/deals?72&");
    expect([...(await loadColdCallSet(h.env))].sort()).toEqual([1, 2, 3]);
    const bk = await loadColdCallBookings(h.env, "2026-11-09T00:00:00Z", "2026-11-10T00:00:00Z");
    expect(bk.map((x) => [x.deal_id, x.booked_at, x.owner_email])).toEqual([[1, "2026-11-09T16:00:00.000Z", "aron.klyne@westpeak.example"]]);
    calls.length = 0;
    expect(await runColdCallSync(h.env, new Date("2026-11-09T18:10:00Z"))).toEqual([
      { pipeline_id: 72, outcome: "too_soon", pages: 0, upserted: 0 }, { pipeline_id: 75, outcome: "too_soon", pages: 0, upserted: 0 }]);
    expect(calls).toEqual([]);
    // Deal 3 moves CCC -> Demo Booked; deal 1 (older than the watermark) ends the page.
    pages = [[deal(3, 500, "2026-11-09T18:20:00Z"), deal(1, 500, "2026-11-09T17:00:00Z")], [deal(2, 501, "x")]];
    const r2 = await runColdCallSync(h.env, new Date("2026-11-09T18:30:00Z"));
    expect(r2[0]).toMatchObject({ outcome: "ok", pages: 1, upserted: 1 });
    const bk2 = await loadColdCallBookings(h.env, "2026-11-09T00:00:00Z", "2026-11-10T00:00:00Z");
    expect(bk2.map((x) => x.deal_id)).toEqual([1, 3]);
  });

  it("CALL-I-002 no token or red quota -> no calls", async () => {
    await h.seedQuota(1, 100);
    expect(await runColdCallSync(h.env, new Date())).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("CALL-I-003 readers before migration 0045", () => {
  it("missing table -> empty set / no bookings, no throw", async () => {
    const h = await createHarness(true, false);
    try {
      await h.env.DB.prepare("DROP TABLE sdr_cold_call_deals").run();
      expect((await loadColdCallSet(h.env)).size).toBe(0);
      expect(await loadColdCallBookings(h.env, "2026-11-09T00:00:00Z", "2026-11-10T00:00:00Z")).toEqual([]);
    } finally {
      await h.dispose();
    }
  });
});
