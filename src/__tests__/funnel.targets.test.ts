import { describe, expect, it } from "vitest";
import { addCount, buildFunnel, buildTargets, metTarget, weekDays, type Counts } from "../funnel";
import { parseSourceRow } from "../leadsources";

const WEEK = weekDays("2026-11-02");

describe("weekly targets", () => {
  it("counts Mon..Sun contacted against the brand target with pace", () => {
    const c: Counts = {};
    addCount(c, "westpeak", "contacted", WEEK[0], 20000);
    addCount(c, "westpeak", "contacted", WEEK[6], 5000); // Sunday counts now
    const t = buildTargets(WEEK, buildFunnel(WEEK, c, []), [], WEEK[1]);
    const wp = t.find((x) => x.key === "westpeak")!;
    expect(wp.target).toBe(131901);
    expect(wp.contacted).toBe(25000);
    expect(wp.days_elapsed).toBe(2);
    expect(wp.expected_to_date).toBe(37686);
    expect(wp.on_pace).toBe(false);
    expect(wp.per_day_needed).toBe(17817); // 106,901 left over 6 days
    expect(t.find((x) => x.key === "inlume")!.target).toBe(42980);
    expect(t.find((x) => x.key === "plq")!.target).toBe(308315);
  });

  it("past week: nothing left to do, met when over target", () => {
    const c: Counts = {};
    addCount(c, "inlume", "contacted", WEEK[3], 80000);
    const inv = buildTargets(WEEK, buildFunnel(WEEK, c, []), [], "2026-11-20").find((x) => x.key === "inlume")!;
    expect(inv.days_elapsed).toBe(7);
    expect(inv.per_day_needed).toBe(0);
    expect(inv.on_pace).toBe(true);
  });

  it("Store Leads share by brand, week days only, 60% target", () => {
    const rows = [
      { day: WEEK[0], brand: "plq", source: "storeleads", added: 600, contacted: 300 },
      { day: WEEK[1], brand: "plq", source: "builtwith", added: 400, contacted: 700 },
      { day: "2026-10-30", brand: "plq", source: "builtwith", added: 9999, contacted: 9999 },
      { day: WEEK[0], brand: "westpeak", source: "storeleads", added: 5, contacted: 5 },
    ];
    const plq = buildTargets(WEEK, buildFunnel(WEEK, {}, []), rows, WEEK[2]).find((x) => x.key === "plq")!;
    expect(plq.storeleads_share_added).toBe(60);
    expect(plq.storeleads_share_contacted).toBe(30);
    expect(plq.storeleads_target).toBe(60);
    expect(plq.sources.builtwith).toEqual({ added: 400, contacted: 700 });
    const inv = buildTargets(WEEK, buildFunnel(WEEK, {}, []), rows, WEEK[2]).find((x) => x.key === "inlume")!;
    expect(inv.storeleads_share_added).toBeNull();
  });
});

describe("parseSourceRow", () => {
  it("accepts a clean row and rejects bad ones", () => {
    expect(parseSourceRow({ day: "2026-11-03", brand: "inlume", source: "builtwith", added: 3, contacted: 0 }))
      .toEqual({ day: "2026-11-03", brand: "inlume", source: "builtwith", added: 3, contacted: 0 });
    expect(parseSourceRow({ day: "2026-11-03", brand: "bryt", source: "builtwith", added: 1, contacted: 1 })).toBeNull();
    expect(parseSourceRow({ day: "2026-11-03", brand: "plq", source: "apollo", added: 1, contacted: 1 })).toBeNull();
    expect(parseSourceRow({ day: "11/03", brand: "plq", source: "other", added: 1, contacted: 1 })).toBeNull();
    expect(parseSourceRow({ day: "2026-11-03", brand: "plq", source: "other", added: -1, contacted: 1 })).toBeNull();
  });
});

describe("rate targets", () => {
  it("attaches the target to each rate and flags met/below on the week total", () => {
    const c: Counts = {};
    addCount(c, "plq", "contacted", WEEK[0], 10000);
    addCount(c, "plq", "positive", WEEK[0], 80); // 0.8% -> met (boundary)
    addCount(c, "plq", "booked_email", WEEK[1], 12);   // 25% of 80 -> below 30%
    addCount(c, "plq", "booked_call", WEEK[1], 8);
    addCount(c, "plq", "held", WEEK[2], 11);     // 55% of 20 -> met
    addCount(c, "plq", "won", WEEK[3], 1);       // 9.1% of 11 -> below 18%
    const plq = buildFunnel(WEEK, c, []).find((b) => b.key === "plq")!;
    const r = Object.fromEntries(plq.rates.map((x) => [x.key, x]));
    expect(r.reply.target).toBeNull();
    expect(r.reply.met).toBeNull();
    expect([r.positive.target, r.book_email.target, r.held.target, r.won.target]).toEqual([0.8, 30, 55, 18]);
    expect([r.positive.met, r.book_email.met, r.held.met, r.won.met]).toEqual([true, false, true, false]);
  });

  it("no data means no verdict", () => {
    const inv = buildFunnel(WEEK, {}, []).find((b) => b.key === "inlume")!;
    expect(inv.rates.every((x) => x.met === null)).toBe(true);
    expect(metTarget(null, 30)).toBeNull();
    expect(metTarget(29.9, 30)).toBe(false);
  });
});
