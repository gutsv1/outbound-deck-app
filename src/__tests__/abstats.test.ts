// AB-U-* (sc-00001): the A/B Tests maths, pure (src/abstats.ts).
import { describe, expect, it } from "vitest";
import { armRates, collectPositives, compareKpi, normCdf, twoProportionZ, type ArmCounts } from "../abstats";

const arm = (contacted: number, replies: number, positive: number | null, bounced = 0, sent = contacted): ArmCounts => ({ contacted, sent, replies, positive, bounced });

describe("AB-U-001 rates are on contacted", () => {
  it("reply, positive, bounce on contacted; positive-of-replies on replies; percent 2 dp", () => {
    const r = armRates(arm(1000, 25, 8, 30, 2400));
    expect(r.reply_rate).toBeCloseTo(0.025, 10);
    expect(r.positive_rate).toBeCloseTo(0.008, 10);
    expect(r.positive_of_replies).toBeCloseTo(0.32, 10);
    expect(r.bounce_rate).toBeCloseTo(0.03, 10);
    expect([r.reply_pct, r.positive_pct, r.positive_of_replies_pct, r.bounce_pct]).toEqual([2.5, 0.8, 32, 3]);
  });
  it("zero denominators and unknown positives are null, never NaN/Infinity", () => {
    const r = armRates(arm(0, 0, null));
    expect(r).toMatchObject({ reply_rate: null, positive_rate: null, positive_of_replies: null, bounce_rate: null, reply_pct: null });
    expect(armRates(arm(100, 0, 0)).positive_of_replies).toBeNull();
  });
});

describe("AB-U-002 two-proportion z-test", () => {
  it("normCdf matches known values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.959964)).toBeCloseTo(0.975, 6);
    expect(normCdf(-1.644854)).toBeCloseTo(0.05, 6);
  });
  it("pooled z and two-sided p for 60/1000 vs 35/1000 (pool .0475, SE .009513: z = 2.628, p = 0.0086)", () => {
    const t = twoProportionZ(60, 1000, 35, 1000)!;
    expect(t.z).toBeCloseTo(2.6281, 3);
    expect(t.p).toBeCloseTo(0.00859, 4);
  });
  it("symmetric; equal rates = p 1; degenerate = null", () => {
    expect(twoProportionZ(35, 1000, 60, 1000)!.z).toBeCloseTo(-2.6281, 3);
    expect(twoProportionZ(30, 1000, 30, 1000)!.p).toBeCloseTo(1, 6);
    expect(twoProportionZ(0, 500, 0, 500)).toBeNull();
    expect(twoProportionZ(1, 0, 1, 10)).toBeNull();
  });
});

describe("AB-U-003 verdicts", () => {
  it("significant winner only when p < 0.05; the winner is the higher rate", () => {
    const v = compareKpi("reply", [arm(1000, 35, 5), arm(1000, 60, 9)]);
    expect(v).toMatchObject({ state: "significant", winner: 1, leader: 1 });
    expect(v.p!).toBeLessThan(0.05);
  });
  it("no_difference above alpha: no winner, leader still reported", () => {
    const v = compareKpi("reply", [arm(1000, 40, 5), arm(1000, 45, 9)]);
    expect(v).toMatchObject({ state: "no_difference", winner: null, leader: 1 });
    expect(v.p!).toBeGreaterThan(0.05);
  });
  it("not enough data under 200 contacted in any arm", () => {
    const v = compareKpi("reply", [arm(199, 40, 5), arm(1000, 5, 1)]);
    expect(v).toMatchObject({ state: "insufficient", reason: "contacted_below_min", winner: null, p: null });
  });
  it("not enough data when expected events per arm < 5 (5 vs 0 on 200 each is NOT a winner)", () => {
    const v = compareKpi("positive", [arm(200, 9, 5), arm(200, 9, 0)]);
    expect(v).toMatchObject({ state: "insufficient", reason: "events_below_min", winner: null });
  });
  it("unknown positives -> unavailable; one arm -> unavailable", () => {
    expect(compareKpi("positive", [arm(1000, 9, null), arm(1000, 9, 3)]).state).toBe("unavailable");
    expect(compareKpi("reply", [arm(1000, 9, 3)]).reason).toBe("needs_two_arms");
  });
  it("three arms: the leader is tested against the runner-up", () => {
    const v = compareKpi("reply", [arm(1000, 20, 1), arm(1000, 80, 1), arm(1000, 70, 1)]);
    expect(v).toMatchObject({ state: "no_difference", leader: 1, winner: null });
  });
});

describe("AB-U-004 positive counting", () => {
  it("counts unique leads with lt_interest_status 1..4 only", () => {
    const seen = new Set<string>();
    collectPositives([
      { id: "a", lt_interest_status: 1 }, { id: "b", lt_interest_status: 2 }, { id: "c", lt_interest_status: 3 },
      { id: "d", lt_interest_status: 4 }, { id: "e", lt_interest_status: -3 }, { id: "f", lt_interest_status: 0 },
      { id: "g" }, { id: "h", lt_interest_status: null }, { id: "i", lt_interest_status: "1" },
    ], seen);
    collectPositives([{ id: "a", lt_interest_status: 1 }, { email: "X@Y.co", lt_interest_status: 2 }, { email: "x@y.co", lt_interest_status: 4 }], seen);
    expect([...seen].sort()).toEqual(["a", "b", "c", "d", "x@y.co"]);
  });
});

describe("AB-U-013 bounce is a KPI where LOWER wins", () => {
  it("arm with the lower bounce rate wins when p < 0.05", () => {
    const v = compareKpi("bounce", [arm(1000, 30, 5, 60), arm(1000, 30, 5, 20)]);
    expect(v.state).toBe("significant");
    expect(v.winner).toBe(1);
    expect(v.leader).toBe(1);
    expect(v.p).toBeLessThan(0.05);
  });
  it("the higher-bounce arm never wins, whatever the arm order", () => {
    const v = compareKpi("bounce", [arm(1000, 30, 5, 20), arm(1000, 30, 5, 60)]);
    expect(v.winner).toBe(0);
  });
  it("close bounce rates are no_difference", () => {
    const v = compareKpi("bounce", [arm(1000, 30, 5, 30), arm(1000, 30, 5, 34)]);
    expect(v.state).toBe("no_difference");
    expect(v.winner).toBeNull();
  });
  it("not-enough-data guard: under 200 contacted per arm -> insufficient, lower-bounce arm leads", () => {
    const v = compareKpi("bounce", [arm(150, 3, 1, 15), arm(1000, 30, 5, 10)]);
    expect(v.state).toBe("insufficient");
    expect(v.reason).toBe("contacted_below_min");
    expect(v.winner).toBeNull();
    expect(v.leader).toBe(1);
  });
  it("not-enough-data guard: too few expected bounce events -> insufficient", () => {
    const v = compareKpi("bounce", [arm(300, 9, 2, 1), arm(300, 9, 2, 2)]);
    expect(v.state).toBe("insufficient");
    expect(v.reason).toBe("events_below_min");
  });
  it("bounce never needs positives (positive=null does not make it unavailable)", () => {
    const v = compareKpi("bounce", [arm(1000, 30, null, 60), arm(1000, 30, null, 20)]);
    expect(v.state).toBe("significant");
  });
});
