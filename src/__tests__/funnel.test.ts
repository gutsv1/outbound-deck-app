// Full Funnel Performance -- pure rules (FUNNEL-U-*). No Miniflare.
import { describe, expect, it } from "vitest";
import {
  addCount, aggregateTable, addDay, brandForCompany, bucketWeeks, buildRollup, DIAL_CO_BRAND, brandForPipeline, brandForRoute, buildFunnel, FUNNEL_BRANDS, mondayOf, sundayOf,
  parseOverrideValue, rate, weekDays, type Counts, type Metric,
} from "../funnel";
import { activityPtDay, bucket, pdUtcToPtDay } from "../funnelsync";

const WEEK = weekDays("2026-10-26");

describe("Full Funnel pure rules", () => {
  it("FUNNEL-U-001 brand mapping: NEW · CloudPeak and CloudPeak fold into Westpeak/CloudPeak", () => {
    expect(brandForCompany("Westpeak")).toBe("westpeak");
    expect(brandForCompany("CloudPeak")).toBe("westpeak");
    expect(brandForCompany("NEW · CloudPeak")).toBe("westpeak");
    expect(brandForCompany("PLQ")).toBe("plq");
    expect(brandForCompany("Inlume")).toBe("inlume");
    expect(FUNNEL_BRANDS.find((b) => b.key === "westpeak")!.label).toBe("Westpeak/CloudPeak");
    expect(brandForRoute("outbound")).toBe("westpeak");
    expect(brandForRoute("plq")).toBe("plq");
    expect(brandForRoute("inlume")).toBe("inlume");
    expect(brandForPipeline(78)).toBe("westpeak");
    expect(brandForPipeline(59)).toBe("plq");
    expect(brandForPipeline(37)).toBe("inlume");
  });

  it("FUNNEL-U-002 excluded brands (Bryt, Wayback, SC, BigShelf) map to nothing and never get a table", () => {
    for (const co of ["Bryt", "Wayback", "SC", "BigShelf", "NEW · Bryt"]) expect(brandForCompany(co)).toBeNull();
    expect(brandForPipeline(45)).toBeNull();
    expect(brandForRoute(null)).toBeNull();
    const c: Counts = {};
    addCount(c, brandForCompany("Bryt"), "contacted", WEEK[0], 999);
    const t = buildFunnel(WEEK, c, []);
    expect(t.map((b) => b.label)).toEqual(["Westpeak/CloudPeak", "PelicanIQ", "Inlume"]);
    expect(t.every((b) => b.rows[0].total === 0)).toBe(true);
  });

  it("FUNNEL-U-003 rates: one decimal, zero denominator is null", () => {
    expect(rate(876, 12243)).toBe(7.2);
    expect(rate(149, 600)).toBe(24.8);
    expect(rate(11, 8)).toBe(137.5);
    expect(rate(3, 0)).toBeNull();
  });

  it("FUNNEL-U-004 table: totals and the five rates with numerator/denominator", () => {
    const c: Counts = {};
    const put = (m: Metric, v: number[]) =>
      v.forEach((n, i) => addCount(c, "inlume", m, WEEK[i], n));
    put("contacted", [4197, 1308, 1256, 1464, 2873]); put("replies", [97, 26, 28, 27, 55]);
    put("positive", [5, 2, 8, 2, 11]); put("booked_email", [2, 1, 3, 0, 1]); put("booked_call", [0, 1, 0, 1, 0]);
    put("held", [1, 2, 2, 2, 1]); put("won", [0, 0, 1, 0, 1]);
    const inv = buildFunnel(WEEK, c, []).find((b) => b.key === "inlume")!;
    expect(inv.rows.map((r) => r.total)).toEqual([11098, 233, 28, 7, 0, 0, 2, 9, 8, 2]);
    expect(inv.rows.find((r) => r.metric === "booked")!.cells.slice(0, 5).map((c) => c.value)).toEqual([2, 2, 3, 1, 1]);
    // Email book rate = EMAIL bookings / positives (7/28), not all bookings.
    expect(inv.rates.map((r) => r.total.pct)).toEqual([2.1, 0.3, 25, null, null, 0, 88.9, 25]);
    expect(inv.rates[6].total).toEqual({ pct: 88.9, num: 8, den: 9 });
    expect(inv.rates[6].cells[3].pct).toBe(200);
    expect(inv.rates[7].cells[0]).toEqual({ pct: 0, num: 0, den: 1 });
  });

  it("FUNNEL-U-004b cold calling: dialer rows, connect rate, call book rate per connect, dials per booking", () => {
    const c: Counts = {};
    addCount(c, DIAL_CO_BRAND.WP, "dialed", WEEK[1], 400); addCount(c, DIAL_CO_BRAND.WP, "connected", WEEK[1], 40);
    addCount(c, "westpeak", "booked_call", WEEK[1], 6); addCount(c, "westpeak", "booked_email", WEEK[1], 2);
    addCount(c, "westpeak", "positive", WEEK[1], 20);
    const wp = buildFunnel(WEEK, c, []).find((b) => b.key === "westpeak")!;
    const r = (k: string) => wp.rates.find((x) => x.key === k)!;
    expect(wp.rows.find((x) => x.metric === "dialed")!.section).toBe("call");
    expect(r("connect").total.pct).toBe(10);
    expect(r("book_call").total).toEqual({ pct: 15, num: 6, den: 40 });
    expect(r("dials_per_book").total.pct).toBe(66.7);
    expect(r("dials_per_book").fmt).toBe("ratio");
    expect(r("book_email").total).toEqual({ pct: 10, num: 2, den: 20 });
    expect(r("book_email").target).toBe(30);
    expect(wp.rows.find((x) => x.metric === "booked")!.total).toBe(8);
    expect(DIAL_CO_BRAND.OTHER).toBeUndefined();
  });

  it("FUNNEL-U-005 override beats the computed value, flows into total and rates; absent = fallback", () => {
    const c: Counts = {};
    addCount(c, "plq", "booked_email", WEEK[1], 8);
    addCount(c, "plq", "positive", WEEK[1], 51);
    const ov = [{ brand: "plq" as const, day: WEEK[1], metric: "booked_email" as const, value: 10, updated_by: "a@x", updated_at: "t" }];
    const plq = buildFunnel(WEEK, c, ov).find((b) => b.key === "plq")!;
    const cell = plq.rows.find((r) => r.metric === "booked_email")!.cells[1];
    expect(cell).toEqual({ value: 10, auto: 8, override: { value: 10, by: "a@x", at: "t" } });
    expect(plq.rows.find((r) => r.metric === "booked_email")!.total).toBe(10);
    // The derived total follows the overridden VALUE; the rate follows the total.
    expect(plq.rows.find((r) => r.metric === "booked")!.cells[1]).toEqual({ value: 10, auto: 8, override: null });
    expect(plq.rates.find((r) => r.key === "book_email")!.cells[1]).toEqual({ pct: 19.6, num: 10, den: 51 });
    const back = buildFunnel(WEEK, c, []).find((b) => b.key === "plq")!;
    expect(back.rows.find((r) => r.metric === "booked_email")!.cells[1]).toEqual({ value: 8, auto: 8, override: null });
    // An override of 0 is a real value, not a fallback.
    const zero = buildFunnel(WEEK, c, [{ ...ov[0], value: 0 }]).find((b) => b.key === "plq")!;
    expect(zero.rows.find((r) => r.metric === "booked_email")!.cells[1].value).toBe(0);
  });

  it("FUNNEL-U-006 override values: null/'' clear, whole numbers only", () => {
    expect(parseOverrideValue(null)).toBeNull();
    expect(parseOverrideValue("")).toBeNull();
    expect(parseOverrideValue("12")).toBe(12);
    expect(parseOverrideValue(0)).toBe(0);
    for (const bad of [-1, 1.5, "1.5", "x", 1e9, {}, true]) expect(parseOverrideValue(bad)).toBeUndefined();
  });

  it("FUNNEL-U-007 week helpers and PT day bucketing", () => {
    expect(mondayOf("2026-10-30")).toBe("2026-10-26");
    expect(mondayOf("2026-11-01")).toBe("2026-10-26");
    expect(mondayOf("2026-10-26")).toBe("2026-10-26");
    expect(sundayOf("2026-11-04")).toBe("2026-11-01");
    expect(sundayOf("2026-11-01")).toBe("2026-11-01");
    expect(sundayOf("2026-10-31")).toBe("2026-10-25");
    expect(WEEK).toEqual(["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"]);
    expect(pdUtcToPtDay("2026-10-28 00:13:20")).toBe("2026-10-27");
    expect(activityPtDay({ due_date: "2026-10-28", due_time: "03:00" })).toBe("2026-10-27");
    expect(activityPtDay({ due_date: "2026-10-28", due_time: null })).toBe("2026-10-28");
    const m = bucket([{ day: "2026-10-27", brand: "plq" }, { day: "2026-10-27", brand: "plq" }, { day: "2026-10-27", brand: null },
      { day: "2026-10-20", brand: "plq" }], "2026-10-26", "2026-10-30");
    expect([...m]).toEqual([["2026-10-27|plq", 2]]);
  });
});

describe("buildRollup (Toby 2026-11-27)", () => {
  it("FUNNEL-U-ROLL-001 sums the three brands' cell values (overrides included), read-only, rates recomputed", () => {
    const c: Counts = {};
    addCount(c, "westpeak", "positive", WEEK[1], 20); addCount(c, "plq", "positive", WEEK[1], 30);
    addCount(c, "westpeak", "booked_email", WEEK[1], 2); addCount(c, "inlume", "booked_email", WEEK[1], 1);
    addCount(c, "plq", "booked_call", WEEK[1], 4);
    const ov = [{ brand: "plq" as const, day: WEEK[1], metric: "booked_email" as const, value: 3, updated_by: "a@x", updated_at: "t" }];
    const all = buildRollup(WEEK, buildFunnel(WEEK, c, ov));
    expect(all.key).toBe("all");
    const row = (m: string) => all.rows.find((r) => r.metric === m)!;
    expect(row("booked_email").cells[1].value).toBe(6);
    expect(row("booked").total).toBe(10);
    expect(all.rows.every((r) => r.overridable === false)).toBe(true);
    expect(all.rates.find((r) => r.key === "book_email")!.total).toEqual({ pct: 12, num: 6, den: 50 });
  });
});

describe("ranges + week buckets (2026-11-27)", () => {
  it("FUNNEL-U-RANGE-001 week / month / custom parse, prev/next, limits", async () => {
    const { parseRange } = await import("../funnelroutes");
    const u = (q: string) => new URL("https://x/api/reports/funnel" + q);
    const w = parseRange(u("?week=2026-11-26"), "2026-11-27");
    expect(w).toMatchObject({ ok: true, mode: "week", prev: { week: "2026-11-15" }, next: { week: "2026-11-29" } });
    const m = parseRange(u("?month=2026-02"), "2026-11-27") as any;
    expect([m.mode, m.days.length, m.days[0], m.days[27], m.prev.month, m.next.month]).toEqual(["month", 28, "2026-02-01", "2026-02-28", "2026-01", "2026-03"]);
    const d = parseRange(u("?month=2026-12"), "2026-11-27") as any;
    expect([d.days.length, d.next.month]).toEqual([31, "2027-01"]);
    const c = parseRange(u("?from=2026-11-01&to=2026-11-10"), "2026-11-27") as any;
    expect([c.mode, c.days.length, c.prev.from, c.prev.to, c.next.from]).toEqual(["custom", 10, "2026-10-22", "2026-10-31", "2026-11-11"]);
    expect(parseRange(u("?from=2026-11-10&to=2026-11-01"), "x")).toEqual({ ok: false, error: "invalid_range" });
    expect(parseRange(u("?from=2026-01-01&to=2026-06-01"), "x")).toEqual({ ok: false, error: "range_too_long" });
    expect(parseRange(u("?month=2026-13"), "x")).toEqual({ ok: false, error: "invalid_month" });
  });
  it("FUNNEL-U-RANGE-002 Sun..Sat buckets clipped to the range; aggregated cells sum, read-only, rates recomputed", () => {
    const days = Array.from({ length: 30 }, (_, i) => addDay("2026-11-01", i)); // Nov 1 = Sunday
    const b = bucketWeeks(days);
    expect(b.map((x) => [x.start, x.end])).toEqual([["2026-11-01", "2026-11-07"], ["2026-11-08", "2026-11-14"], ["2026-11-15", "2026-11-21"], ["2026-11-22", "2026-11-28"], ["2026-11-29", "2026-11-30"]]);
    const c: Counts = {};
    addCount(c, "plq", "positive", "2026-11-02", 10); addCount(c, "plq", "positive", "2026-11-05", 10);
    addCount(c, "plq", "booked_email", "2026-11-05", 5); addCount(c, "plq", "booked_email", "2026-11-30", 1);
    const plq = buildFunnel(days, c, []).find((x) => x.key === "plq")!;
    const agg = aggregateTable(plq, days, b);
    const row = (m: string) => agg.rows.find((r) => r.metric === m)!;
    expect(row("booked_email").cells.map((x) => x.value)).toEqual([5, 0, 0, 0, 1]);
    expect(row("booked_email").total).toBe(6);
    expect(agg.rows.every((r) => !r.overridable)).toBe(true);
    expect(agg.rates.find((r) => r.key === "book_email")!.cells[0]).toEqual({ pct: 25, num: 5, den: 20 });
  });
});
