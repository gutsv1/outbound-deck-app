// SLA-U-005 — Cap-locked list (computeSla, pure): both cap_at and
// inbound_after_cap_at required, gap_hours arithmetic, newest first, cap 100.
// Independent QA test for TASK-005-126 against origin/master 12f7a30.
// Companion rows: EC-021 (cap 100, order preserved), EC-020 (no AI reply since),
// GAP-2 (window is on first_inbound_at, not inbound_after_cap_at).
import { describe, expect, it } from "vitest";
import { computeSla } from "../sla";
import { SLA_CAPLOCKED_CAP, UNMAPPED_LANE } from "../types";
import type { SdrAcDealRollup } from "../types";

const T = new Date("2026-10-05T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** ISO timestamp `hours` hours before T (negative = after T). */
function ago(hours: number): string { return new Date(T.getTime() - hours * HOUR).toISOString(); }
function daysAgo(d: number): string { return ago(d * 24); }

const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
  { key: "saleout", label: "Saleout" },
];

function row(n: number, firstInbound: string, extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id: n, lane: "westi", lane_source: "pipeline", campaign: null,
    first_inbound_at: firstInbound, first_inbound_head: "Initial inbound reply",
    first_reply_at: null, first_reply_head: null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: firstInbound, ...extra,
  };
}

/** A fully cap-locked rollup row: cap at `capHoursAgo`, inbound `gapHours` later. */
function capLocked(n: number, capHoursAgo: number, gapHours: number, extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return row(n, ago(capHoursAgo + 1), {
    cap_at: ago(capHoursAgo), cap_head: `FU#5 cap-final sent (deal ${n})`,
    inbound_after_cap_at: ago(capHoursAgo - gapHours),
    ...extra,
  });
}

const capLockedIds = (rows: SdrAcDealRollup[], days: 7 | 14 = 14) =>
  computeSla(rows, lanes, T, days).cap_locked.map((r) => r.deal_id);

describe("SLA-U-005 cap-locked list (computeSla)", () => {
  // ---- both columns required -------------------------------------------
  it("lists a row only when BOTH cap_at and inbound_after_cap_at are set", () => {
    const rows = [
      row(1, daysAgo(2), { cap_at: daysAgo(1), cap_head: "cap-final" }),                     // cap only
      row(2, daysAgo(2), { inbound_after_cap_at: daysAgo(1) }),                              // inbound-after-cap only (impossible upstream, still excluded)
      row(3, daysAgo(2)),                                                                      // neither
      row(4, daysAgo(2), { cap_at: daysAgo(1.5), inbound_after_cap_at: daysAgo(1) }),         // both
      row(5, daysAgo(2), { cap_at: daysAgo(1.5), inbound_after_cap_at: daysAgo(1), reply_after_cap_at: daysAgo(0.5), reply_after_cap_head: "Scenario E reply" }),
    ];
    expect(capLockedIds(rows)).toEqual([4, 5]);
    expect(computeSla(rows, lanes, T, 14).overall.inbound).toBe(5); // filter is list-only, counts untouched
  });

  it("treats an empty-string cap_at / inbound_after_cap_at as absent (truthy filter)", () => {
    const rows = [
      row(1, daysAgo(2), { cap_at: "", inbound_after_cap_at: daysAgo(1) }),
      row(2, daysAgo(2), { cap_at: daysAgo(1.5), inbound_after_cap_at: "" }),
    ];
    expect(capLockedIds(rows)).toEqual([]);
  });

  it("EC-020: a cap-locked row with no AI reply since is present with null reply fields", () => {
    const [r] = computeSla([capLocked(9, 48, 10)], lanes, T, 14).cap_locked;
    expect(r.deal_id).toBe(9);
    expect(r.reply_after_cap_at).toBeNull();
    expect(r.reply_after_cap_head).toBeNull();
  });

  // ---- gap_hours arithmetic ----------------------------------------------
  it("gap_hours = (inbound_after_cap_at − cap_at) in hours, rounded to 0.1h", () => {
    const cases: Array<[string, string, number]> = [
      ["2026-09-20T01:54:01Z", "2026-09-23T20:31:00Z", 90.6],   // spec §4.3 sample row (800218)
      ["2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", 24],      // exact day
      ["2026-10-01T00:00:00Z", "2026-10-01T02:02:59Z", 2.0],     // 2.0497h → 2.0 (round down)
      ["2026-10-01T00:00:00Z", "2026-10-01T02:03:00Z", 2.1],     // 2.05h → 2.1 (Math.round half up)
      ["2026-10-01T00:00:00Z", "2026-10-01T00:03:00Z", 0.1],     // 0.05h → 0.1
      ["2026-10-01T00:00:00Z", "2026-10-01T00:02:59Z", 0],       // 0.0497h → 0
      ["2026-10-01T00:00:00Z", "2026-10-01T00:00:01Z", 0],       // one second → 0
      ["2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z", 0],       // cap and inbound same instant → 0
      ["2026-10-01T00:00:00Z", "2026-10-04T12:36:00Z", 84.6],
    ];
    for (const [cap, inbound, expected] of cases) {
      const rows = [row(1, daysAgo(3), { cap_at: cap, inbound_after_cap_at: inbound })];
      const [r] = computeSla(rows, lanes, T, 14).cap_locked;
      expect(r.gap_hours, `${cap} → ${inbound}`).toBe(expected);
      expect(Number.isInteger(Math.round(r.gap_hours * 10))).toBe(true);
      expect(Math.abs(r.gap_hours * 10 - Math.round(r.gap_hours * 10))).toBeLessThan(1e-9);
    }
  });

  it("gap_hours uses the raw column values, not re-derived from first_inbound_at", () => {
    // first_inbound_at is far earlier than cap_at; gap must still be inbound_after_cap − cap.
    const rows = [row(1, daysAgo(12), { cap_at: daysAgo(10), inbound_after_cap_at: ago(10 * 24 - 90.6) })];
    expect(computeSla(rows, lanes, T, 14).cap_locked[0].gap_hours).toBe(90.6);
  });

  it("PIN: inbound_after_cap_at before cap_at is NOT clamped — computeSla passes a negative gap through", () => {
    // The schema (migrations/0015: 'earliest inbound strictly after cap_at') and the
    // indexer (AUD-ACN-U-009) guarantee inbound_after_cap_at > cap_at, so this row
    // cannot be produced by the pipeline. computeSla itself has no guard: if the
    // invariant were violated the row would still be listed with a negative gap.
    const rows = [row(1, daysAgo(3), { cap_at: daysAgo(1), inbound_after_cap_at: daysAgo(2) })];
    const list = computeSla(rows, lanes, T, 14).cap_locked;
    expect(list).toHaveLength(1);
    expect(list[0].gap_hours).toBe(-24);
  });

  it("PIN: an unparseable cap_at yields gap_hours NaN (no guard in computeSla)", () => {
    const rows = [row(1, daysAgo(3), { cap_at: "not-a-date", inbound_after_cap_at: daysAgo(1) })];
    const list = computeSla(rows, lanes, T, 14).cap_locked;
    expect(list).toHaveLength(1);
    expect(Number.isNaN(list[0].gap_hours)).toBe(true);
  });

  // ---- ordering -----------------------------------------------------------
  it("orders newest inbound_after_cap_at first, regardless of input, cap_at or first_inbound_at order", () => {
    // deal 1: oldest cap, NEWEST inbound-after-cap; deal 3: newest cap, OLDEST inbound-after-cap.
    const rows = [
      row(2, daysAgo(6), { cap_at: daysAgo(5), inbound_after_cap_at: daysAgo(2) }),
      row(3, daysAgo(4), { cap_at: daysAgo(3.5), inbound_after_cap_at: daysAgo(3.4) }),
      row(1, daysAgo(13), { cap_at: daysAgo(12), inbound_after_cap_at: ago(1) }),
      row(4, daysAgo(2)),
    ];
    expect(capLockedIds(rows)).toEqual([1, 2, 3]);
    expect(capLockedIds([...rows].reverse())).toEqual([1, 2, 3]);
  });

  it("orders by inbound_after_cap_at (not cap_at, not gap_hours, not deal_id)", () => {
    const rows = [
      row(10, daysAgo(9), { cap_at: daysAgo(8), inbound_after_cap_at: daysAgo(1) }),   // gap 168h, cap older
      row(20, daysAgo(9), { cap_at: daysAgo(3), inbound_after_cap_at: daysAgo(2.9) }), // gap 2.4h, cap newer
      row(5, daysAgo(9), { cap_at: daysAgo(2), inbound_after_cap_at: daysAgo(1.9) }),  // gap 2.4h, cap newest
    ];
    expect(capLockedIds(rows)).toEqual([10, 5, 20]);
  });

  // ---- cap ----------------------------------------------------------------
  it("EC-021: the list is capped at SLA_CAPLOCKED_CAP (100), keeping the 100 newest in order", () => {
    expect(SLA_CAPLOCKED_CAP).toBe(100);
    // 105 qualifying rows; deal i has inbound_after_cap_at = i hours ago (deal 1 newest).
    const rows = Array.from({ length: 105 }, (_, i) => capLocked(i + 1, 300, 300 - (i + 1)));
    const list = computeSla(rows, lanes, T, 14).cap_locked;
    expect(list).toHaveLength(100);
    expect(list.map((r) => r.deal_id)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(list.map((r) => r.deal_id)).not.toContain(101);
    expect(list.map((r) => r.deal_id)).not.toContain(105);
    // Shuffled input gives the identical capped list.
    const shuffled = [...rows].sort((a, b) => ((a.deal_id * 7919) % 105) - ((b.deal_id * 7919) % 105));
    expect(computeSla(shuffled, lanes, T, 14).cap_locked.map((r) => r.deal_id)).toEqual(list.map((r) => r.deal_id));
  });

  it("exactly 100 qualifying rows are all returned; 99 are untouched", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => capLocked(i + 1, 300, 300 - (i + 1)));
    expect(computeSla(hundred, lanes, T, 14).cap_locked).toHaveLength(100);
    expect(computeSla(hundred.slice(0, 99), lanes, T, 14).cap_locked).toHaveLength(99);
  });

  // ---- row shape, lane, pipedrive_url -----------------------------------
  it("each row carries deal_id, lane, cap_at, cap_head, inbound_after_cap_at, gap_hours, reply fields and a token-free pipedrive_url", () => {
    const rows = [
      row(800218, daysAgo(12), {
        lane: "saleout",
        cap_at: "2026-09-25T01:54:01Z", cap_head: "FU#5 cap-final sent 2026-09-25 UTC. Thread: Rapune (ASA Rotu Ubum)…",
        inbound_after_cap_at: "2026-09-28T20:31:00Z",
        reply_after_cap_at: "2026-09-28T22:31:00Z", reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d",
      }),
    ];
    const [r] = computeSla(rows, lanes, T, 14).cap_locked;
    expect(r).toEqual({
      deal_id: 800218,
      lane: "saleout",
      cap_at: "2026-09-25T01:54:01Z",
      cap_head: "FU#5 cap-final sent 2026-09-25 UTC. Thread: Rapune (ASA Rotu Ubum)…",
      inbound_after_cap_at: "2026-09-28T20:31:00Z",
      gap_hours: 90.6,
      reply_after_cap_at: "2026-09-28T22:31:00Z",
      reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d",
      pipedrive_url: "https://example-co.pipedrive.com/deal/800218",
    });
    expect(Object.keys(r).sort()).toEqual([
      "cap_at", "cap_head", "deal_id", "gap_hours", "inbound_after_cap_at",
      "lane", "pipedrive_url", "reply_after_cap_at", "reply_after_cap_head",
    ]);
    expect(r.pipedrive_url).not.toMatch(/api_token|token=|\/api\/v1|\?/);
    expect(new URL(r.pipedrive_url).origin).toBe("https://example-co.pipedrive.com");
  });

  it("lane comes from the rollup row; a blank lane falls back to 'unmapped'; a lane absent from the lane list folds into 'unmapped' (F29)", () => {
    const rows = [
      capLocked(1, 30, 5, { lane: "plqi" }),
      capLocked(2, 20, 5, { lane: "" }),
      capLocked(3, 10, 5, { lane: "unmapped" }),
      capLocked(4, 5, 1, { lane: "ghost-lane" }),
    ];
    const list = computeSla(rows, lanes, T, 14).cap_locked;
    expect(list.map((r) => [r.deal_id, r.lane])).toEqual([
      [4, UNMAPPED_LANE], [3, UNMAPPED_LANE], [2, UNMAPPED_LANE], [1, "plqi"], // F29: a non-active key folds into unmapped
    ]);
    expect(UNMAPPED_LANE).toBe("unmapped");
  });

  // ---- window --------------------------------------------------------------
  it("PIN (GAP-2): the 7/14-day window is applied to first_inbound_at, not to inbound_after_cap_at", () => {
    const rows = [
      // Seed S1 deal 9008 analogue: first inbound 12d ago, cap 10d ago, inbound-after-cap 3d ago → 14-day only.
      row(9008, daysAgo(12), { lane: "saleout", cap_at: daysAgo(10), inbound_after_cap_at: ago(10 * 24 - 90.6) }),
      // first inbound 20d ago, cap-locked reply 3d ago → invisible on BOTH windows.
      row(9020, daysAgo(20), { cap_at: daysAgo(15), inbound_after_cap_at: daysAgo(3) }),
      // first inbound 2d ago, inbound-after-cap in the FUTURE → still listed (window ignores that column).
      row(9030, daysAgo(2), { cap_at: daysAgo(1), inbound_after_cap_at: ago(-1) }),
      // first inbound exactly on the 14-day lower bound (inclusive) → listed on 14 only.
      row(9040, daysAgo(14), { cap_at: daysAgo(13), inbound_after_cap_at: daysAgo(12) }),
      // first inbound one second older than 14 days → excluded.
      row(9050, new Date(T.getTime() - 14 * DAY - 1000).toISOString(), { cap_at: daysAgo(13), inbound_after_cap_at: daysAgo(12) }),
      // first inbound exactly on the 7-day bound → both windows.
      row(9060, daysAgo(7), { cap_at: daysAgo(6), inbound_after_cap_at: daysAgo(5) }),
      // first_inbound_at null (cannot happen upstream) → excluded even with both cap columns.
      row(9070, daysAgo(1), { first_inbound_at: null, cap_at: daysAgo(0.5), inbound_after_cap_at: daysAgo(0.25) }),
    ];
    expect(capLockedIds(rows, 14)).toEqual([9030, 9060, 9008, 9040]);
    expect(capLockedIds(rows, 7)).toEqual([9030, 9060]);
    expect(capLockedIds(rows, 14)).not.toContain(9020);
    expect(capLockedIds(rows, 7)).not.toContain(9020);
    expect(computeSla(rows, lanes, T, 14).cap_locked.find((r) => r.deal_id === 9008)?.gap_hours).toBe(90.6);
  });

  it("empty input yields an empty list", () => {
    expect(computeSla([], lanes, T, 7).cap_locked).toEqual([]);
    expect(computeSla([], [], T, 14).cap_locked).toEqual([]);
  });
});
