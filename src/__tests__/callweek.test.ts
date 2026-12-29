import { describe, expect, it } from "vitest";
import { buildWeekGrid, dealEvents, isColdCalling, isMigrationChange, mondayOf } from "../callweekcore";

describe("Cold Calling weekly grid (callweekcore)", () => {
  it("PHW-U-001 Deal Source classifier: 834 only (number, string, array)", () => {
    const k = "0616e11dc049b092423791b9925ed2f05d3ae80d";
    expect(isColdCalling({ [k]: 834 })).toBe(true);
    expect(isColdCalling({ [k]: "834" })).toBe(true);
    expect(isColdCalling({ [k]: [834] })).toBe(true);
    expect(isColdCalling({ [k]: 833 })).toBe(false);
    expect(isColdCalling({})).toBe(false);
    expect(isColdCalling(null)).toBe(false);
  });

  it("PHW-U-002 Pacific-day bucketing; first entry per deal per kind within the week", () => {
    const ev = dealEvents(1, [
      { stage_id: 54, log_time: "2026-11-06 18:00:00", user_id: 5 }, // previous week
      { stage_id: 54, log_time: "2026-11-11 06:30:00", user_id: 5 }, // 2026-11-10 22:30 PT
      { stage_id: 54, log_time: "2026-11-12 18:00:00", user_id: 5 }, // same-week re-entry
      { stage_id: 79, log_time: "2026-11-12 20:00:00", user_id: 5 },
      { stage_id: 999, log_time: "2026-11-12 21:00:00", user_id: 5 },
    ]);
    expect(ev.map((e) => e.kind + e.day)).toEqual(["booked2026-11-06", "booked2026-11-10", "booked2026-11-12", "held2026-11-12"]);
    const r = Object.fromEntries(buildWeekGrid("2026-11-09", ev).rows.map((x) => [x.label, x.days]));
    expect(r["WP Booked"]).toEqual([0, 1, 0, 0, 0]);
    expect(r["WP Held"]).toEqual([0, 0, 0, 1, 0]);
    expect(Object.fromEntries(buildWeekGrid("2026-11-02", ev).rows.map((x) => [x.label, x.days]))["WP Booked"]).toEqual([0, 0, 0, 0, 1]);
  });

  it("PHW-U-003 the 2026-11-09 consolidation by user 1000107 is excluded", () => {
    expect(isMigrationChange({ stage_id: 184, log_time: "2026-11-09 17:00:00", user_id: 1000107 })).toBe(true);
    expect(isMigrationChange({ stage_id: 184, log_time: "2026-11-10 17:00:00", user_id: 1000107 })).toBe(false);
    expect(isMigrationChange({ stage_id: 184, log_time: "2026-11-09 17:00:00", user_id: 7 })).toBe(false);
    // migrated from legacy 526 (booked on 11-03) into 184: counts on 11-03, not 11-09
    const ev = dealEvents(2, [
      { stage_id: 526, log_time: "2026-11-03 19:00:00", user_id: 7 },
      { stage_id: 184, log_time: "2026-11-09 17:00:00", user_id: 1000107 },
    ]);
    expect(ev).toEqual([{ deal_id: 2, kind: "booked", brand: "inv", day: "2026-11-03" }]);
    expect(dealEvents(3, [{ stage_id: 372, log_time: "2026-11-09 17:00:00", user_id: 1000107 }])).toEqual([]);
  });

  it("PHW-U-004 Mon-Fri grid with totals; weekend days fall outside", () => {
    expect(mondayOf("2026-11-13")).toBe("2026-11-09");
    expect(mondayOf("2026-11-09")).toBe("2026-11-09");
    expect(mondayOf("2026-11-15")).toBe("2026-11-09");
    const g = buildWeekGrid("2026-11-09", [
      { deal_id: 1, kind: "booked", brand: "wp", day: "2026-11-09" },
      { deal_id: 2, kind: "booked", brand: "plq", day: "2026-11-10" },
      { deal_id: 3, kind: "held", brand: "inv", day: "2026-11-13" },
      { deal_id: 4, kind: "booked", brand: "wp", day: "2026-11-14" },
    ]);
    expect(g.days).toEqual(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"]);
    const r = Object.fromEntries(g.rows.map((x) => [x.label, x]));
    expect(r["WP Booked"].days).toEqual([1, 0, 0, 0, 0]);
    expect(r["Total Booked"].total).toBe(2);
    expect(r["INV Held"].days).toEqual([0, 0, 0, 0, 1]);
  });
});
