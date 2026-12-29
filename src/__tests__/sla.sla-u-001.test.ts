// QA SLA-U-001 — independent verification of computeSla percentiles.
// Nearest-rank p50/p90 over ANSWERED latencies only, rounded to 0.1h, null on zero answered,
// order-independent. Written against origin/master 12f7a30. Not part of the shipped suite.
import { describe, expect, it } from "vitest";
import { computeSla } from "../sla";
import type { SdrAcDealRollup } from "../types";
import { SLA_BREACH_HOURS } from "../types";

const NOW = new Date("2026-10-05T12:00:00Z");
const BASE = Date.parse("2026-10-04T00:00:00Z"); // inside both 7- and 14-day windows
const LANES = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
];

function iso(ms: number): string { return new Date(ms).toISOString(); }

function row(deal_id: number, inboundMs: number, replyMs: number | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id, lane, lane_source: "pipeline", campaign: null,
    first_inbound_at: iso(inboundMs), first_inbound_head: "inbound",
    first_reply_at: replyMs === null ? null : iso(replyMs),
    first_reply_head: replyMs === null ? null : "reply",
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: iso(inboundMs), ...extra,
  };
}

/** Answered rows with the given latencies (hours, second-granular), inbound times staggered by 1 min. */
function answered(latenciesH: number[], lane = "westi", startId = 1): SdrAcDealRollup[] {
  return latenciesH.map((h, i) => {
    const inbound = BASE + i * 60_000;
    const seconds = Math.round(h * 3600);
    return row(startId + i, inbound, inbound + seconds * 1000, lane);
  });
}

/** Reference nearest-rank: the ceil(q*n)-th smallest value, exact integer arithmetic for q = k/10. */
function nearestRank(values: number[], k10: number): number {
  const s = [...values].sort((a, b) => a - b);
  const rank = Math.floor((k10 * s.length + 9) / 10); // ceil(k10*n/10)
  return s[rank - 1];
}
function round1(v: number): number { return Math.round(v * 10) / 10; }

function overall(rows: SdrAcDealRollup[], days: 7 | 14 = 7) {
  return computeSla(rows, LANES, NOW, days).overall;
}

describe("SLA-U-001 — nearest-rank p50/p90 over answered latencies, rounded to 0.1h", () => {
  it("n=1: both percentiles are the single value", () => {
    expect(overall(answered([2]))).toMatchObject({ answered: 1, p50_hours: 2, p90_hours: 2 });
  });

  it("n=2: p50 is the 1st value (ceil(1)=1), p90 the 2nd (ceil(1.8)=2); no interpolation", () => {
    const o = overall(answered([1, 3]));
    expect(o.p50_hours).toBe(1); // linear interpolation would give 2
    expect(o.p90_hours).toBe(3);
  });

  it("n=3: p50 = 2nd (ceil(1.5)=2), p90 = 3rd (ceil(2.7)=3)", () => {
    const o = overall(answered([1, 2, 3]));
    expect(o).toMatchObject({ answered: 3, p50_hours: 2, p90_hours: 3 });
  });

  it("n=4 (even): p50 = 2nd (ceil(2)=2, not the 2.5 median), p90 = 4th (ceil(3.6)=4)", () => {
    const o = overall(answered([1, 2, 3, 4]));
    expect(o.p50_hours).toBe(2);
    expect(o.p90_hours).toBe(4);
  });

  it("n=10: p50 = 5th, p90 = 9th exactly (q*n integer boundary; interpolation would give 5.5 / 9.1)", () => {
    const latencies = Array.from({ length: 10 }, (_, i) => i + 1); // 1..10 h
    const o = overall(answered(latencies));
    expect(o.p50_hours).toBe(5);
    expect(o.p90_hours).toBe(9);
  });

  it("n=101 (odd): p50 = 51st (ceil(50.5)), p90 = 91st (ceil(90.9))", () => {
    const latencies = Array.from({ length: 101 }, (_, i) => i + 1); // 1..101 h
    const o = overall(answered(latencies), 14);
    expect(o.answered).toBe(101);
    expect(o.p50_hours).toBe(51);
    expect(o.p90_hours).toBe(91);
  });

  it("matches an exact-integer nearest-rank reference for every n in 1..120 (incl. multiples of 10)", () => {
    for (let n = 1; n <= 120; n++) {
      // distinct, non-uniform latencies so a wrong rank picks a different value
      const latencies = Array.from({ length: n }, (_, i) => Math.round(((i * 37) % n) * 10 + 1) / 10 + 0.05 * 0);
      const uniq = Array.from(new Set(latencies));
      const o = overall(answered(uniq), 14);
      expect(o.p50_hours, `p50 n=${uniq.length}`).toBe(round1(nearestRank(uniq, 5)));
      expect(o.p90_hours, `p90 n=${uniq.length}`).toBe(round1(nearestRank(uniq, 9)));
    }
  });

  it("spec §14 sample [0.2,0.5,0.5,1.1,4.3] → p50 0.5, p90 4.3", () => {
    const o = overall(answered([0.2, 0.5, 0.5, 1.1, 4.3]));
    expect(o.p50_hours).toBe(0.5);
    expect(o.p90_hours).toBe(4.3);
  });

  it("agrees with the shipped sla.test.ts case: 0.51h/4.25h/8.25h → p50 4.3, p90 8.3", () => {
    const rows = [
      row(1, Date.parse("2026-10-04T00:00:00Z"), Date.parse("2026-10-04T00:30:36Z")),
      row(2, Date.parse("2026-10-04T01:00:00Z"), Date.parse("2026-10-04T05:15:00Z")),
      row(3, Date.parse("2026-10-04T02:00:00Z"), Date.parse("2026-10-04T10:15:00Z")),
    ];
    expect(overall(rows)).toMatchObject({
      inbound: 3, answered: 3, unanswered: 0, p50_hours: 4.3, p90_hours: 8.3, breaching: 2,
    });
  });

  it("only ANSWERED rows feed the percentiles (null reply, reply == inbound, reply before inbound, bad reply, out-of-window)", () => {
    const good = answered([1, 2, 3]); // p50 2, p90 3 on their own
    const inb = BASE + 3_600_000 * 5;
    const rows = [
      ...good,
      row(10, inb, null),                                   // unanswered, open > 4h → breaching, not a latency
      row(11, inb, inb),                                    // reply == inbound → not answered (strict >)
      row(12, inb, inb - 3_600_000 * 50),                   // reply before inbound → not answered
      row(13, inb, null, "westi", { first_reply_at: "not-a-date", first_reply_head: "x" }), // unparsable reply
      // in 7-day window? No: inbound 10 days ago (would add latency 100h if the window leaked)
      row(14, NOW.getTime() - 10 * 86_400_000, NOW.getTime() - 10 * 86_400_000 + 100 * 3_600_000),
    ];
    const o = overall(rows, 7);
    expect(o).toMatchObject({ inbound: 7, answered: 3, unanswered: 4, p50_hours: 2, p90_hours: 3 });
    // unanswered rows older than 4h still count as breaching, so they are observed, not dropped
    expect(o.breaching).toBe(4);
    expect(SLA_BREACH_HOURS).toBe(4);
  });

  it("per-lane percentiles use only that lane's answered rows; unmapped lane present", () => {
    const rows = [...answered([1, 2, 3], "westi", 1), ...answered([10, 20], "plqi", 100)];
    const r = computeSla(rows, LANES, NOW, 7);
    expect(r.lanes.map((l) => l.lane)).toEqual(["westi", "plqi", "unmapped"]);
    expect(r.lanes[0]).toMatchObject({ answered: 3, p50_hours: 2, p90_hours: 3 });
    expect(r.lanes[1]).toMatchObject({ answered: 2, p50_hours: 10, p90_hours: 20 });
    expect(r.lanes[2]).toMatchObject({ answered: 0, p50_hours: null, p90_hours: null });
    expect(r.overall).toMatchObject({ answered: 5, p50_hours: 3, p90_hours: 20 });
  });

  it("rounds to 0.1h: 1.24→1.2, 1.26→1.3 (EC-025); exact ties round half-up (4.25→4.3, 0.05→0.1), not banker's", () => {
    // 1h14m24s = 1.24h ; 1h15m36s = 1.26h
    expect(overall(answered([1.24])).p50_hours).toBe(1.2);
    expect(overall(answered([1.26])).p50_hours).toBe(1.3);
    // Ties at exactly representable binary fractions: 4.25 (4h15m), 0.05 (3m) — half-up per Math.round
    expect(overall(answered([4.25])).p50_hours).toBe(4.3); // banker's would give 4.2
    expect(overall(answered([0.05])).p90_hours).toBe(0.1); // banker's would give 0
    // raw latency never leaks: 0.51h (30m36s) → 0.5
    expect(overall(answered([0.51])).p50_hours).toBe(0.5);
    // every percentile has at most one decimal
    const o = overall(answered([0.123, 0.456, 0.789, 1.0101, 2.3456, 3.9999]));
    for (const v of [o.p50_hours!, o.p90_hours!]) expect(Number.isInteger(Math.round(v * 10 * 1e6) / 1e6)).toBe(true);
    expect(o.p50_hours).toBe(0.8);  // 3rd of 6 = 0.789 → 0.8
    expect(o.p90_hours).toBe(4);    // 6th of 6 = 3.9999 → 4.0
  });

  it("null percentiles on zero answered: empty rows, all-unanswered rows, and per-lane empties", () => {
    expect(overall([])).toMatchObject({ inbound: 0, answered: 0, p50_hours: null, p90_hours: null });
    const o = overall([row(1, BASE, null), row(2, BASE + 1, null, "plqi")]);
    expect(o).toMatchObject({ inbound: 2, answered: 0, unanswered: 2, p50_hours: null, p90_hours: null });
    for (const lane of computeSla([], LANES, NOW, 14).lanes) {
      expect(lane.p50_hours).toBeNull();
      expect(lane.p90_hours).toBeNull();
    }
  });

  it("is order-independent: shuffled and reversed input yield identical overall and lanes", () => {
    const rows = [
      ...answered([7.3, 0.2, 3.3, 1.1, 4.3, 0.5, 0.5, 12, 2.2, 0.9, 6.1], "westi", 1),
      ...answered([0.4, 9.9, 1.5], "plqi", 200),
      row(300, BASE, null, "plqi"), row(301, BASE + 1000, null),
    ];
    const ref = computeSla(rows, LANES, NOW, 7);
    // deterministic LCG shuffle, several seeds
    for (const seed0 of [1, 7, 42, 1234, 99991]) {
      let seed = seed0;
      const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const shuffled = [...rows];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const r = computeSla(shuffled, LANES, NOW, 7);
      expect(r.overall).toEqual(ref.overall);
      expect(r.lanes).toEqual(ref.lanes);
    }
    const rev = computeSla([...rows].reverse(), LANES, NOW, 7);
    expect(rev.overall).toEqual(ref.overall);
    expect(rev.lanes).toEqual(ref.lanes);
    // 14 sorted: 0.2,0.4,0.5,0.5,0.9,1.1,1.5,2.2,3.3,4.3,6.1,7.3,9.9,12 → p50 = 7th = 1.5, p90 = ceil(12.6)=13th = 9.9
    expect(ref.overall).toMatchObject({ answered: 14, p50_hours: 1.5, p90_hours: 9.9 });
  });

  it("does not mutate the input rows (pure)", () => {
    const rows = answered([3, 1, 2]);
    const snapshot = JSON.stringify(rows);
    computeSla(rows, LANES, NOW, 7);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});
