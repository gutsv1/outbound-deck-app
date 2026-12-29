// QA test for SLA-U-003 — Breaching = answered strictly > 4h plus
// unanswered open > 4h. Independent of the shipped sla.test.ts; written against
// origin/master 12f7a30 in a throwaway worktree. Covers matrix rows EC-009,
// EC-010, EC-011 and the "breaching" column of the Seed S1 expectations.
import { describe, expect, it } from "vitest";
import { computeSla } from "../sla";
import type { SdrAcDealRollup } from "../types";
import { SLA_BREACH_HOURS } from "../types";

const HOUR_MS = 3_600_000;
const NOW = new Date("2026-10-02T12:00:00.000Z");
const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
];

function iso(ms: number): string { return new Date(ms).toISOString(); }
function hoursAgo(h: number, extraMs = 0): string { return iso(NOW.getTime() - h * HOUR_MS - extraMs); }

function row(n: number, inbound: string, reply: string | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id: n, lane, lane_source: "pipeline", campaign: null,
    first_inbound_at: inbound, first_inbound_head: "inbound",
    first_reply_at: reply, first_reply_head: reply ? `reply head ${n}` : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: inbound, ...extra,
  };
}
/** Answered row whose reply landed `latencyMs` after the inbound. */
function answered(n: number, latencyMs: number, lane = "westi", inboundHoursAgo = 24): SdrAcDealRollup {
  const inbound = NOW.getTime() - inboundHoursAgo * HOUR_MS;
  return row(n, iso(inbound), iso(inbound + latencyMs), lane);
}
/** Unanswered row whose inbound is `openMs` before now. */
function open(n: number, openMs: number, lane = "westi"): SdrAcDealRollup {
  return row(n, iso(NOW.getTime() - openMs), null, lane);
}

describe("SLA-U-003 — breaching = answered strictly > 4h plus unanswered open > 4h", () => {
  it("SLA-U-003/const: the breach threshold is 4 hours (spec breach_hours = 4)", () => {
    expect(SLA_BREACH_HOURS).toBe(4);
  });

  it("SLA-U-003/EC-009: answered latency of exactly 4.0h is NOT a breach", () => {
    const r = computeSla([answered(1, 4 * HOUR_MS)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 1, answered: 1, unanswered: 0, breaching: 0 });
    expect(r.lanes.find((l) => l.lane === "westi")!.breaching).toBe(0);
    expect(r.breaches).toEqual([]);
  });

  it("SLA-U-003/EC-009: answered latency of 4h + 1 ms IS a breach, listed with latency_hours", () => {
    const r = computeSla([answered(2, 4 * HOUR_MS + 1)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 1, answered: 1, unanswered: 0, breaching: 1 });
    expect(r.lanes.find((l) => l.lane === "westi")!.breaching).toBe(1);
    expect(r.breaches).toHaveLength(1);
    const b = r.breaches[0];
    expect(b.deal_id).toBe(2);
    expect(b.first_reply_at).not.toBeNull();
    expect(typeof b.latency_hours).toBe("number");
    expect(b.latency_hours).toBe(4); // 4.000000278h rounded to 0.1h
    expect("open_hours" in b).toBe(false);
    expect(b.reply_head).toBe("reply head 2");
  });

  it("SLA-U-003/EC-010: unanswered open exactly 4.0h is NOT a breach; open 2h is NOT a breach", () => {
    const r = computeSla([open(3, 4 * HOUR_MS), open(4, 2 * HOUR_MS, "plqi")], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 2, answered: 0, unanswered: 2, breaching: 0 });
    expect(r.lanes.map((l) => [l.lane, l.breaching])).toEqual([["westi", 0], ["plqi", 0], ["unmapped", 0]]);
    expect(r.breaches).toEqual([]);
  });

  it("SLA-U-003/EC-011: unanswered open 4h + 1 ms IS a breach, listed with open_hours and latency_hours null", () => {
    const r = computeSla([open(5, 4 * HOUR_MS + 1)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 1, answered: 0, unanswered: 1, breaching: 1 });
    expect(r.breaches).toHaveLength(1);
    const b = r.breaches[0];
    expect(b).toMatchObject({ deal_id: 5, first_reply_at: null, latency_hours: null, reply_head: null });
    expect(typeof b.open_hours).toBe("number");
    expect(b.open_hours).toBe(4);
  });

  it("SLA-U-003/EC-011: unanswered open 9h is breaching, carries open_hours 9, and is listed first", () => {
    const rows = [answered(6, 6 * HOUR_MS), open(7, 9 * HOUR_MS, "plqi")];
    const r = computeSla(rows, lanes, NOW, 14);
    expect(r.overall.breaching).toBe(2);
    expect(r.breaches.map((b) => b.deal_id)).toEqual([7, 6]);
    expect(r.breaches[0]).toMatchObject({ latency_hours: null, open_hours: 9, lane: "plqi" });
    expect(r.breaches[1]).toMatchObject({ latency_hours: 6, lane: "westi" });
    expect("open_hours" in r.breaches[1]).toBe(false);
  });

  it("SLA-U-003/count: breaching = answered>4h + open>4h per lane and overall; lanes sum to overall", () => {
    const rows = [
      // westi: 2 answered > 4h, 1 answered within target, 1 unanswered 9h  → 3
      answered(10, 6 * HOUR_MS, "westi"),
      answered(11, 5 * HOUR_MS, "westi"),
      answered(12, 0.5 * HOUR_MS, "westi"),
      open(13, 9 * HOUR_MS, "westi"),
      // plqi: 1 answered exactly 4h (no), 1 unanswered 2h (no), 1 unanswered 5h (yes) → 1
      answered(20, 4 * HOUR_MS, "plqi"),
      open(21, 2 * HOUR_MS, "plqi"),
      open(22, 5 * HOUR_MS, "plqi"),
      // unmapped: 1 answered 4h+1ms (yes), 1 unanswered exactly 4h (no) → 1
      answered(30, 4 * HOUR_MS + 1, "unmapped"),
      open(31, 4 * HOUR_MS, "unmapped"),
    ];
    const r = computeSla(rows, lanes, NOW, 14);
    const byLane = Object.fromEntries(r.lanes.map((l) => [l.lane, l]));
    expect(byLane.westi).toMatchObject({ inbound: 4, answered: 3, unanswered: 1, breaching: 3 });
    expect(byLane.plqi).toMatchObject({ inbound: 3, answered: 1, unanswered: 2, breaching: 1 });
    expect(byLane.unmapped).toMatchObject({ inbound: 2, answered: 1, unanswered: 1, breaching: 1 });
    expect(r.overall).toMatchObject({ inbound: 9, answered: 5, unanswered: 4, breaching: 5 });
    const laneSum = r.lanes.reduce((s, l) => s + l.breaching, 0);
    expect(laneSum).toBe(r.overall.breaching);
    // answered>4h (10, 11, 30) + open>4h (13, 22) — exactly these and nothing else
    expect(r.breaches.map((b) => b.deal_id).sort((a, b) => a - b)).toEqual([10, 11, 13, 22, 30]);
    // overall.breaching is the count of answered breaches plus open breaches
    const answeredBreaches = r.breaches.filter((b) => b.first_reply_at !== null).length;
    const openBreaches = r.breaches.filter((b) => b.first_reply_at === null).length;
    expect(answeredBreaches).toBe(3);
    expect(openBreaches).toBe(2);
    expect(answeredBreaches + openBreaches).toBe(r.overall.breaching);
  });

  it("SLA-U-003/shape: every breach entry carries latency_hours (answered) xor open_hours (unanswered)", () => {
    const rows = [answered(40, 7 * HOUR_MS), open(41, 30 * HOUR_MS), answered(42, 4 * HOUR_MS + 1, "plqi"), open(43, 4 * HOUR_MS + 1, "plqi")];
    const r = computeSla(rows, lanes, NOW, 14);
    expect(r.breaches).toHaveLength(4);
    for (const b of r.breaches) {
      expect(b.pipedrive_url).toBe(`https://example-co.pipedrive.com/deal/${b.deal_id}`);
      if (b.first_reply_at === null) {
        expect(b.latency_hours).toBeNull();
        expect(typeof b.open_hours).toBe("number");
        expect(b.reply_head).toBeNull();
      } else {
        expect(typeof b.latency_hours).toBe("number");
        expect(b.latency_hours! > 0).toBe(true);
        expect("open_hours" in b).toBe(false);
      }
    }
    expect(r.breaches.find((b) => b.deal_id === 41)!.open_hours).toBe(30);
    expect(r.breaches.find((b) => b.deal_id === 40)!.latency_hours).toBe(7);
  });

  it("SLA-U-003/edge: reply at or before the inbound counts as unanswered and follows the open rule", () => {
    const inbound = NOW.getTime() - 5 * HOUR_MS;
    const rows = [
      row(50, iso(inbound), iso(inbound)),                 // reply == inbound → unanswered, open 5h → breach
      row(51, iso(inbound), iso(inbound - HOUR_MS)),       // reply before inbound → unanswered, open 5h → breach
      row(52, iso(inbound), "not-a-date"),                 // unparsable reply → unanswered, open 5h → breach
      row(53, hoursAgo(3), hoursAgo(3)),                   // reply == inbound, open 3h → not a breach
    ];
    const r = computeSla(rows, lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 4, answered: 0, unanswered: 4, breaching: 3 });
    expect(r.breaches.map((b) => b.deal_id).sort((a, b) => a - b)).toEqual([50, 51, 52]);
    for (const b of r.breaches) expect(b).toMatchObject({ first_reply_at: null, latency_hours: null, open_hours: 5 });
  });

  it("SLA-U-003/window: an unanswered row outside the window never breaches, even though open > 4h", () => {
    const r = computeSla([open(60, 20 * 24 * HOUR_MS), open(61, 9 * HOUR_MS)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 1, unanswered: 1, breaching: 1 });
    expect(r.breaches.map((b) => b.deal_id)).toEqual([61]);
  });

  it("SLA-U-003/S1: the Seed S1 breach-relevant rows give breaching 3, ordered 9005, 9004, 9007", () => {
    const T = NOW.getTime();
    const d = 24 * HOUR_MS;
    const rows = [
      row(9004, iso(T - 1 * d), iso(T - 1 * d + 6.0 * HOUR_MS), "westi"),     // breach (answered 6.0h)
      row(9005, iso(T - 9 * HOUR_MS), null, "plqi"),                           // breach (open 9.0h)
      row(9007, iso(T - 6 * d), iso(T - 6 * d + 5.0 * HOUR_MS), "unmapped"),  // breach (answered 5.0h)
      row(9010, iso(T - 2 * HOUR_MS), null, "plqi"),                           // open 2.0h — NOT a breach
      row(9011, iso(T - 8 * d), iso(T - 8 * d + 4.0 * HOUR_MS), "westi"),     // exactly 4h — NOT a breach
      row(9001, iso(T - 2 * d), iso(T - 2 * d + 0.2 * HOUR_MS), "westi"),
    ];
    const r = computeSla(rows, lanes, NOW, 14);
    expect(r.overall).toMatchObject({ inbound: 6, answered: 4, unanswered: 2, breaching: 3 });
    expect(r.breaches.map((b) => b.deal_id)).toEqual([9005, 9004, 9007]);
    expect(r.breaches[0]).toMatchObject({ first_reply_at: null, latency_hours: null, open_hours: 9 });
    expect(r.breaches[1]).toMatchObject({ latency_hours: 6 });
    expect(r.breaches[2]).toMatchObject({ latency_hours: 5 });
    const byLane = Object.fromEntries(r.lanes.map((l) => [l.lane, l.breaching]));
    expect(byLane).toEqual({ westi: 1, plqi: 1, unmapped: 1 });
  });

  it("SLA-U-003/shipped: the shipped sla.test.ts rows (0.51h, 4.25h, 8.25h) give breaching 2 with latencies 4.3 and 8.3", () => {
    const now = new Date("2026-10-02T12:00:00Z");
    const rows = [
      row(1, "2026-10-02T00:00:00Z", "2026-10-02T00:30:36Z"),
      row(2, "2026-10-02T01:00:00Z", "2026-10-02T05:15:00Z"),
      row(3, "2026-10-02T02:00:00Z", "2026-10-02T10:15:00Z"),
    ];
    const r = computeSla(rows, lanes, now, 7);
    expect(r.overall).toMatchObject({ inbound: 3, answered: 3, unanswered: 0, breaching: 2 });
    expect(r.breaches.map((b) => [b.deal_id, b.latency_hours])).toEqual([[3, 8.3], [2, 4.3]]);
  });

  it("SLA-U-003/denominator / F28: breaching can exceed answered; breach_percent is breaching/answered capped at 100", () => {
    const r = computeSla([answered(70, 0.5 * HOUR_MS), open(71, 9 * HOUR_MS), open(72, 30 * HOUR_MS)], lanes, NOW, 14);
    expect(Object.keys(r.overall).sort()).toEqual(
      ["answered", "breach_percent", "breaching", "inbound", "p50_hours", "p90_hours", "unanswered"],
    );
    // 1 answered (within target), 2 unanswered breaching -> breaching 2 > answered 1.
    expect(r.overall).toMatchObject({ inbound: 3, answered: 1, unanswered: 2, breaching: 2 });
    // The raw ratio is 200%; the server caps it (F28, fix round 4, product default).
    expect(r.overall.breach_percent).toBe(100);
  });
});
