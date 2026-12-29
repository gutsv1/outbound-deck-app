import { describe, expect, it } from "vitest";
import { buildColdCalling, dayList, parseSdrRow, type SdrRow } from "../callsbysdr";

const row = (o: Partial<SdrRow>): SdrRow => ({ day: "2026-11-23", sdr_id: 1, sdr_name: "Ara", co: "WP", dialed: 0, connected: 0, booked: 0,
  talk_sec: 0, voicemail: 0, callback: 0, dnc: 0, bad_number: 0, active_min: 0, ...o });

describe("parseSdrRow", () => {
  it("accepts a valid row and defaults missing counts to 0", () => {
    const r = parseSdrRow({ day: "2026-11-23", sdr_id: 924, sdr_name: " Ara ", co: "INV", dialed: 10, connected: 3, booked: 1 });
    expect(r).toMatchObject({ sdr_id: 924, sdr_name: "Ara", co: "INV", dialed: 10, talk_sec: 0 });
  });
  it("rejects bad brand, day, name or counts", () => {
    expect(parseSdrRow({ day: "2026-11-23", sdr_id: 1, sdr_name: "A", co: "XX", dialed: 1 })).toBeNull();
    expect(parseSdrRow({ day: "11/23", sdr_id: 1, sdr_name: "A", co: "WP" })).toBeNull();
    expect(parseSdrRow({ day: "2026-11-23", sdr_id: 1, sdr_name: "  ", co: "WP" })).toBeNull();
    expect(parseSdrRow({ day: "2026-11-23", sdr_id: 1, sdr_name: "A", co: "WP", dialed: -1 })).toBeNull();
  });
});

describe("buildColdCalling", () => {
  const days = dayList("2026-11-23", "2026-11-25");
  it("aggregates across brands, ranks by booked then dials, computes rates", () => {
    const out = buildColdCalling([
      row({ dialed: 100, connected: 20, booked: 4, talk_sec: 3000, active_min: 60 }),
      row({ co: "INV", day: "2026-11-24", dialed: 50, connected: 5, booked: 1, talk_sec: 1500, active_min: 30 }),
      row({ sdr_id: 2, sdr_name: "Ken", dialed: 300, connected: 30, booked: 2 }),
      row({ sdr_id: 3, sdr_name: "Idle", dialed: 0 }),
    ], days);
    expect(out.sdrs.map((s) => s.name)).toEqual(["Ara", "Ken"]);
    const ara = out.sdrs[0];
    expect(ara).toMatchObject({ dialed: 150, connected: 25, booked: 5, days_active: 2, connect_pct: 16.7, book_pct: 20, dials_per_booking: 30, avg_talk_sec: 30, dials_per_hour: 100 });
    expect(ara.daily.map((d) => d.dialed)).toEqual([100, 50, 0]);
    // The day line carries every counter, so a per-day cost can be computed.
    expect(ara.daily[0]).toMatchObject({ day: "2026-11-23", dialed: 100, connected: 20, booked: 4, talk_sec: 3000, active_min: 60 });
    expect(ara.daily[1]).toMatchObject({ day: "2026-11-24", dialed: 50, booked: 1, talk_sec: 1500, active_min: 30 });
    expect(ara.daily[2], "a day with no row is still a full, zeroed line").toMatchObject({ day: "2026-11-25", dialed: 0, talk_sec: 0, active_min: 0 });
    expect(out.sdrs[1].dials_per_hour).toBeNull();
    expect(out.totals).toMatchObject({ dialed: 450, booked: 7, sdrs_active: 2 });
    expect(out.team_daily.map((d) => d.dialed)).toEqual([400, 50, 0]);
    expect(out.team_daily[0]).toMatchObject({ day: "2026-11-23", dialed: 400, booked: 6, talk_sec: 3000, active_min: 60 });
  });
  it("handles an empty range", () => {
    const out = buildColdCalling([], days);
    expect(out.sdrs).toEqual([]);
    expect(out.totals.connect_pct).toBeNull();
  });
});
