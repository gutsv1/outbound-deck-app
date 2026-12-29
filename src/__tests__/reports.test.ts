// Reports center (2026-11-03): RPT-U-001..004, the pure rules.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commas, isZeroDay, parseIngestRow, slackText, type ReportRow } from "../dailyreport";
import { buildDaily, buildGrainTrend, trendWindow } from "../dailyview";
import { buildBookings } from "../reportbookings";

const FX = join(__dirname, "fixtures");
const raw = JSON.parse(readFileSync(join(FX, "lead-contacted-2026-11-02.rows.json"), "utf8")) as Record<string, unknown>[];
const rows = raw.map((r) => parseIngestRow(r) as ReportRow);

describe("RPT-U-001 Slack text is byte-identical to fmt.py (2026-11-02)", () => {
  it("current fmt.py (3 companies)", () => {
    expect(slackText("2026-11-02", rows)).toBe(readFileSync(join(FX, "lead-contacted-2026-11-02.txt"), "utf8"));
  });
  it("full 7-company layout (fmt.py.bak-20261103)", () => {
    const t = slackText("2026-11-02", rows, "full");
    expect(t).toBe(readFileSync(join(FX, "lead-contacted-2026-11-02.full.txt"), "utf8"));
    expect(t).toContain("Total Leads Contacted: 12,417");
    expect(t).toContain("Total New Positives: 89 (excl. SC)");
  });
  it("sub-rows never change the text; Python '{:,}'", () => {
    const sub = parseIngestRow({ day: "2026-11-02", company: "NEW · CloudPeak", parent: "Westpeak", contacted: 999, replies: 9, old_pos: 9 }) as ReportRow;
    expect(sub.is_sub).toBe(1);
    expect(slackText("2026-11-02", [...rows, sub], "full")).toBe(slackText("2026-11-02", rows, "full"));
    expect([commas(0), commas(999), commas(1000), commas(1234567)]).toEqual(["0", "999", "1,000", "1,234,567"]);
  });
});

describe("RPT-U-002 zero day and row validation", () => {
  it("all-zero main rows is a zero day; sub-rows do not rescue it", () => {
    const z = rows.map((r) => ({ ...r, contacted: 0, replies: 0, old_pos: 0, new_pos: r.new_pos === null ? null : 0 }));
    const sub = { ...rows[0], company: "NEW · Pelican", is_sub: 1, contacted: 50 };
    expect(isZeroDay(z)).toBe(true);
    expect(isZeroDay([...z, sub])).toBe(true);
    expect(isZeroDay(rows)).toBe(false);
  });
  it("rejects bad days, companies and counts; SC new_pos is always null", () => {
    expect(parseIngestRow({ day: "2026-13-40", company: "PLQ", contacted: 1, replies: 0, old_pos: 0 })).toBe("invalid_day");
    expect(parseIngestRow({ day: "2026-11-02", company: "Acme", contacted: 1, replies: 0, old_pos: 0 })).toBe("invalid_company");
    expect(parseIngestRow({ day: "2026-11-02", company: "PLQ", contacted: -1, replies: 0, old_pos: 0 })).toBe("invalid_contacted");
    expect((parseIngestRow({ day: "2026-11-02", company: "SC", contacted: 1, replies: 0, old_pos: 0, new_pos: 5 }) as ReportRow).new_pos).toBeNull();
  });
});

describe("RPT-U-003 daily deltas and 7-day average", () => {
  it("delta vs previous day, avg over stored days only", () => {
    const at = (day: string, k: number) => rows.map((r) => ({ ...r, day, contacted: r.contacted * k }));
    const d = buildDaily("2026-11-02", [...at("2026-10-30", 2), ...at("2026-11-01", 1), ...rows]);
    // Pedro 2026-11-03: only PelicanIQ, Westpeak/CloudPeak, Inlume are reported.
    expect(d.totals.values?.contacted).toBe(8770);
    expect(d.totals.delta.contacted).toBe(0);
    expect(d.totals.avg7.contacted).toBe(8770 * 1.5);
    expect(d.companies.map((c) => c.company)).toEqual(["PLQ", "Westpeak", "Inlume"]);
    expect(d.companies.map((c) => c.label)).toEqual(["PelicanIQ", "Westpeak/CloudPeak", "Inlume"]);
  });
});

describe("RPT-U-004 bookings by route and AE", () => {
  it("booked, rescheduled, no_deal, real cancels on the PT day received", () => {
    const b = (o: Record<string, unknown>) => ({ kind: "created", event_uri: "e1", invitee_uri: "i1", old_invitee_uri: null, rescheduled: 0,
      route_key: "outbound", start_time: "2026-11-05T17:00:00Z", end_time: null, ae_email: "bob@w.com", host_email: "bob@w.com",
      host_name: "Bob", received_at: "2026-11-02T18:00:00Z", status: "done", ...o });
    const r = buildBookings("2026-11-02", [b({}), b({ event_uri: "e2", invitee_uri: "i2", status: "no_deal", route_key: "plq" }),
      b({ event_uri: "e3", invitee_uri: "i3", old_invitee_uri: "i0" }), b({ kind: "canceled", received_at: "2026-11-02T20:00:00Z" }),
      b({ kind: "canceled", event_uri: "e9", rescheduled: 1 }), b({ event_uri: "e4", received_at: "2026-11-03T09:00:00Z" })]);
    expect(r.totals).toEqual({ booked: 2, rescheduled: 1, no_deal: 1, canceled: 1 });
    expect(r.routes.map((x) => [x.route, x.booked, x.canceled])).toEqual([["outbound", 1, 1], ["plq", 1, 0]]);
    expect(r.aes[0]).toMatchObject({ email: "bob@w.com", booked: 2 });
  });
});

describe("RPT-U-005 trend by grain: day / week (Sunday) / month", () => {
  const at = (day: string, co: string, contacted: number, new_pos = 1) =>
    ({ day, company: co, contacted, replies: 2, old_pos: 3, new_pos, sent: null, bounced: null, is_sub: 0, parent: null, source: "bq" }) as unknown as ReportRow;
  const set = [
    at("2026-11-15", "PLQ", 100), at("2026-11-15", "Westpeak", 50),      // Sun 11-15 -> week 11-15..11-21
    at("2026-11-16", "PLQ", 10),                                          // Mon, same week
    at("2026-11-22", "PLQ", 7),                                           // Sun 11-22 -> next week
    at("2026-11-29", "PLQ", 5, 9),                                        // Sun 11-29 -> week 11-29..12-05
  ];
  it("day grain is one bucket per UTC day and null (not 0) for a missing day", () => {
    const t = buildGrainTrend("2026-11-17", 3, set, "day");
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-11-15", "2026-11-16", "2026-11-17"]);
    expect(t.total.map((v) => (v ? v.contacted : null))).toEqual([150, 10, null]);
    expect(t.labels).toEqual(["11-15", "11-16", "11-17"]);
  });
  it("week grain sums the stored days, starts Sunday, and counts stored days", () => {
    const t = buildGrainTrend("2026-11-29", 3, set, "week");
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-11-15", "2026-11-22", "2026-11-29"]);
    expect(t.buckets.map((b) => b.end)).toEqual(["2026-11-21", "2026-11-28", "2026-12-05"]);
    expect(t.total.map((v) => (v ? v.contacted : null))).toEqual([160, 7, 5]);
    expect(t.buckets.map((b) => b.days)).toEqual([2, 1, 1]);
    expect(t.buckets[0].name).toBe("2026-11-15 → 2026-11-21");
    // a week with no stored day stays a gap, not a zero
    expect(buildGrainTrend("2026-12-05", 2, set.slice(0, 4), "week").total.map((v) => (v ? v.contacted : null))).toEqual([7, null]);
  });
  it("week grain sums each company separately and keeps SC's new_pos null", () => {
    const t = buildGrainTrend("2026-11-21", 1, set, "week");
    const plq = t.companies.find((c) => c.company === "PLQ")!;
    const w = t.companies.find((c) => c.company === "Westpeak")!;
    expect(plq.points[0]).toMatchObject({ contacted: 110, replies: 4, old_pos: 6, new_pos: 2 });
    expect(w.points[0]).toMatchObject({ contacted: 50, new_pos: 1 });
    const sc = at("2026-11-16", "SC", 4, 0) as unknown as ReportRow;
    expect(buildGrainTrend("2026-11-21", 1, [...set, sc], "week").companies.find((c) => (c.company as string) === "SC")).toBeUndefined();
  });
  it("month grain buckets calendar months, drops empty leading months, clamps at 2025-01-01", () => {
    const t = buildGrainTrend("2026-11-30", 3, set, "month");
    // 09 and 10 hold no stored day and lead the window, so they are dropped (RPT-U-006).
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-11-01"]);
    expect(t.buckets[0]).toMatchObject({ end: "2026-11-30", label: "2026-11", name: "2026-11" });
    expect(t.total.map((v) => (v ? v.contacted : null))).toEqual([172]);
    expect(buildGrainTrend("2025-02-10", 6, set, "month").buckets[0].start).toBe("2025-01-01");
  });
  it("a bucket holding `to` is partial, and so is one holding a partial day", () => {
    const withPrev = [at("2026-11-08", "PLQ", 3), ...set];
    const t = buildGrainTrend("2026-11-17", 3, withPrev, "week", ["2026-11-16"]);
    // 11-01 holds no stored day and leads, so it is dropped (RPT-U-006).
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-11-08", "2026-11-15"]);
    // the last bucket both holds `to` (still filling) and holds a partial day
    expect(t.buckets.map((b) => b.partial)).toEqual([false, true]);
    expect(buildGrainTrend("2026-11-21", 1, set, "week", []).buckets[0].partial).toBe(false);
  });
  it("trendWindow reads every day the plotted buckets can hold", () => {
    expect(trendWindow("2026-11-30", 3, "week")).toEqual({ from: "2026-11-15", to: "2026-12-05" });
    expect(trendWindow("2026-11-30", 13, "day")).toEqual({ from: "2026-11-18", to: "2026-11-30" });
    expect(trendWindow("2026-03-15", 6, "month")).toEqual({ from: "2025-10-01", to: "2026-03-31" });
  });
});

describe("RPT-U-006 trend drops leading empty buckets, keeps interior gaps", () => {
  const at = (day: string, contacted: number) =>
    ({ day, company: "PLQ", contacted, replies: 1, old_pos: 0, new_pos: 0, sent: null, bounced: null, is_sub: 0, parent: null, source: "bq" }) as unknown as ReportRow;
  it("a monthly view starts at the first month that has data", () => {
    const t = buildGrainTrend("2026-11-30", 13, [at("2026-10-28", 10), at("2026-11-02", 5)], "month");
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-10-01", "2026-11-01"]);
    expect(t.n).toBe(2);
    expect(t.from).toBe("2026-10-01");
  });
  it("an interior empty month is still a gap", () => {
    const t = buildGrainTrend("2026-11-30", 13, [at("2026-09-05", 1), at("2026-11-02", 5)], "month");
    expect(t.buckets.map((b) => b.start)).toEqual(["2026-09-01", "2026-10-01", "2026-11-01"]);
    expect(t.total.map((v) => (v ? v.contacted : null))).toEqual([1, null, 5]);
  });
  it("no data at all keeps the requested window", () => {
    expect(buildGrainTrend("2026-11-30", 3, [], "day").buckets).toHaveLength(3);
  });
});
