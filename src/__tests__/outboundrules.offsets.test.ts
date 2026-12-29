// 2026-10-16 (plqi, 801804): "GMT-6" was read as plain GMT and Mexico City
// had no zone word, so correct Mexico City offers were refused.

import { describe, expect, it } from "vitest";
import { offHoursTimes, offeredTimes } from "../outboundrules";

// Wed 2026-10-07 20:00 UTC = 13:00 PDT.
const NOW = new Date("2026-10-07T20:00:00Z");

describe("offHoursTimes: GMT/UTC offsets and Mexico City", () => {
  it("OFF-U-001: 10:00 AM GMT-6 on Thursday is 9:00 AM PT -- inside; 7:00 AM GMT-6 is 6 AM PT -- outside", () => {
    expect(offHoursTimes("Thursday at 10:00 AM GMT-6", NOW)).toEqual([]);
    const r = offHoursTimes("Thursday at 7:00 AM GMT-6", NOW);
    expect(r).toHaveLength(1);
    expect(r[0].ae_time).toBe("thursday 6:00 America/Los_Angeles");
  });
  it("OFF-U-002: Mexico City and UTC+5:30 resolve to their real offsets", () => {
    expect(offHoursTimes("Thursday 10:00 AM Mexico City time", NOW)).toEqual([]);
    expect(offHoursTimes("Thursday 3:00 PM UTC+5:30", NOW)).toHaveLength(1);
    expect(offHoursTimes("Thursday 10:30 PM GMT +5:30", NOW)).toEqual([]);
  });
  it("OFF-U-003: the offered instant for GMT-6 is the right UTC time", () => {
    const o = offeredTimes("Thursday at 10:00 AM GMT-6", NOW);
    expect(o.map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-08T16:00:00.000Z"]);
  });
});

describe("offHoursTimes: Australia (2026-10-17, Saleout 801843)", () => {
  // Fri Oct 16 2026 23:00 UTC.
  const NOW2 = new Date("2026-10-16T23:00:00Z");
  it("OFF-U-010: 6:00 AM AEST / Brisbane on Tuesday is Monday 1 PM PT -- inside (AEST has no DST)", () => {
    expect(offHoursTimes("Tuesday, Oct 20 at 6:00 AM AEST", NOW2)).toEqual([]);
    expect(offHoursTimes("Tuesday at 6:00 AM Brisbane time", NOW2)).toEqual([]);
    expect(offeredTimes("Tuesday at 6:00 AM AEST", NOW2).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T20:00:00.000Z"]);
  });
  it("OFF-U-011: the book-demo label \"6:00 AM (Australia/Brisbane)\" is understood", () => {
    expect(offeredTimes("Tuesday, Oct 20, 6:00 AM (Australia/Brisbane)", NOW2).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T20:00:00.000Z"]);
    expect(offeredTimes("Monday 1:00 PM America/Mexico_City", NOW2)).toHaveLength(1);
  });
});

describe("offHoursTimes: Arizona (2026-10-17, plqi 801856)", () => {
  const NOW3 = new Date("2026-10-17T05:00:00Z");
  it("OFF-U-020: 2:00 PM Arizona time on Monday is 2:00 PM PDT (Arizona has no DST)", () => {
    expect(offeredTimes("Monday, Oct 19 at 2:00 PM Arizona time", NOW3).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T21:00:00.000Z"]);
    expect(offeredTimes("Monday at 2:00 PM (America/Phoenix)", NOW3).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T21:00:00.000Z"]);
  });
});

describe("offHoursTimes: HK / China words (2026-10-17, Westi 801882)", () => {
  const NOW4 = new Date("2026-10-17T08:00:00Z");
  it("OFF-U-030: \"6:00 AM HK time\" and \"6:00 AM Beijing\" resolve to UTC+8", () => {
    expect(offeredTimes("Tuesday, Oct 20 at 6:00 AM HK time", NOW4).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T22:00:00.000Z"]);
    expect(offeredTimes("Tuesday at 6:00 AM Beijing time", NOW4).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T22:00:00.000Z"]);
  });
});

describe("offHoursTimes: explicit dates (2026-10-17, Westi 801934)", () => {
  const NOW5 = new Date("2026-10-17T13:00:00Z");
  it("OFF-U-040: \"Mon, Oct 26 at 3:00 PM UK\" is Oct 26 after the UK clock change (15:00 UTC = 8 AM PDT, inside)", () => {
    expect(offeredTimes("Mon, Oct 26 at 3:00 PM UK time", NOW5).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-26T15:00:00.000Z"]);
    expect(offHoursTimes("Mon, Oct 26 at 3:00 PM UK time", NOW5)).toEqual([]);
  });
  it("OFF-U-041: without a date the weekday still means the next one", () => {
    expect(offeredTimes("Monday at 3:00 PM UK time", NOW5).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T14:00:00.000Z"]);
  });
});

describe("offeredTimes: declined times are not offers (2026-10-17, Westi 801908)", () => {
  const NOW6 = new Date("2026-10-17T14:30:00Z");
  it("OFF-U-050: the lead's time we turn down is skipped; the real offer still counts", () => {
    const d = "Unfortunately 4 PM IST on Tuesday is outside our team's hours. Would Wednesday, Oct 21 at 8:30 PM IST work instead?";
    expect(offeredTimes(d, NOW6).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-21T15:00:00.000Z"]);
    expect(offHoursTimes(d, NOW6)).toEqual([]);
    expect(offeredTimes("Tuesday at 4 PM IST doesn't work for us, sadly.", NOW6)).toEqual([]);
  });
});

describe("offeredTimes: Hawaii, Alaska, Turkey and other zones (2026-10-18, plqi 801986)", () => {
  // Sat 2026-10-18 01:00 UTC.
  const NOW7 = new Date("2026-10-18T01:00:00Z");
  it("OFF-U-060: Monday 11 AM HST is Monday 21:00 UTC; Tuesday 8 AM HST is 18:00 UTC", () => {
    const o = offeredTimes("Would Monday at 11:00 AM HST or Tuesday at 8:00 AM HST work?", NOW7);
    expect(o.map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T21:00:00.000Z", "2026-10-20T18:00:00.000Z"]);
  });
  it("OFF-U-061: Turkish, Alaska and Pakistan times resolve", () => {
    expect(offeredTimes("Monday at 6:00 PM Turkey time", NOW7).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T15:00:00.000Z"]);
    expect(offeredTimes("Monday at 9:00 AM AKDT", NOW7).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T17:00:00.000Z"]);
    expect(offeredTimes("Monday at 9:00 PM PKT", NOW7).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-19T16:00:00.000Z"]);
  });
});

describe("withLeadZone: \"(your time)\" and zone lists (2026-10-18, plqi 801999)", () => {
  const NOW8 = new Date("2026-10-18T05:00:00Z");
  it("OFF-U-070: \"10:00 AM, 11:00 AM, or 12:00 PM (your time)\" is three IST times, all outside AE hours", async () => {
    const { withLeadZone } = await import("../outboundrules");
    const d = withLeadZone("Would Tuesday, Oct 20 at 10:00 AM, 11:00 AM, or 12:00 PM (your time) work for you?", "Asia/Kolkata");
    expect(offeredTimes(d, NOW8).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-20T04:30:00.000Z", "2026-10-20T05:30:00.000Z", "2026-10-20T06:30:00.000Z"]);
    expect(offHoursTimes(d, NOW8)).toHaveLength(3);
  });
  it("OFF-U-071: \"9 AM or 10 AM ET\" gives both times ET; \"between 10 AM and 2 PM ET\" is left alone; no lead zone keeps \"your time\" unresolved", async () => {
    const { withLeadZone } = await import("../outboundrules");
    expect(offeredTimes(withLeadZone("Tuesday at 9 AM or 10 AM ET?", null), NOW8)).toHaveLength(2);
    expect(offeredTimes(withLeadZone("Tuesday between 10 AM and 2 PM ET", null), NOW8)).toHaveLength(1);
    expect(offeredTimes(withLeadZone("Tuesday at 10 AM your time?", null), NOW8)).toHaveLength(0);
  });
});

describe("weekdayDateMismatches (2026-10-18, Saleout 802038)", () => {
  const NOW9 = new Date("2026-10-18T21:00:00Z");
  it("OFF-U-080: \"Monday, Oct 20\" is flagged (Oct 20 2026 is a Tuesday); correct pairs pass", async () => {
    const { weekdayDateMismatches } = await import("../outboundrules");
    expect(weekdayDateMismatches("Would Monday, Oct 20 or Tuesday, Oct 21 at 11 AM ET work?", NOW9)).toHaveLength(2);
    expect(weekdayDateMismatches("Would Tuesday, Oct 20 or Wed Oct 21 at 11 AM ET work?", NOW9)).toEqual([]);
    expect(weekdayDateMismatches("Thanks, see you soon", NOW9)).toEqual([]);
  });
});

describe("offeredTimes: more country words (2026-10-19, plqi 802051)", () => {
  const NOW10 = new Date("2026-10-19T02:00:00Z");
  it("OFF-U-090: Malaysia, Germany, Korea and Argentina times resolve", () => {
    expect(offeredTimes("Thursday at 7:00 AM Malaysia time", NOW10).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-21T23:00:00.000Z"]);
    expect(offeredTimes("Tuesday at 6:00 PM Germany time", NOW10).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-20T16:00:00.000Z"]);
    expect(offeredTimes("Thursday at 8:00 AM KST", NOW10).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-21T23:00:00.000Z"]);
    expect(offeredTimes("Tuesday at 2:00 PM Argentina time", NOW10).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-20T17:00:00.000Z"]);
  });
});

describe("offeredTimes: limits are not offers (2026-10-19, plqi 802064)", () => {
  const NOW11 = new Date("2026-10-19T05:10:00Z");
  it("OFF-U-100: \"6:00 AM Jakarta time is our latest start\" and \"after 3 PM ET\" are skipped; the real offer stays", () => {
    const d = "6:00 AM Jakarta time is our latest start. Would Friday, Oct 23 at 6:00 AM Jakarta time work?";
    expect(offeredTimes(d, NOW11).map((x) => new Date(x.ts).toISOString())).toEqual(["2026-10-22T23:00:00.000Z"]);
    expect(offeredTimes("We're free any day after 3 PM ET.", NOW11)).toEqual([]);
    expect(offeredTimes("Tuesday at 10 AM ET or 2 PM ET?", NOW11)).toHaveLength(2);
  });
});

describe("offeredTimes: the day applies across one sentence (2026-10-19, Saleout 802116)", () => {
  const NOW12 = new Date("2026-10-19T17:00:00Z");
  it("OFF-U-110: both times in a long \"or\" sentence get Tuesday", async () => {
    const { withLeadZone } = await import("../outboundrules");
    const d = withLeadZone("Would Tuesday, Oct 20 at 11:00 AM PT (1:00 PM your time) or 1:00 PM PT (3:00 PM your time) work?", "America/Chicago");
    const ts = [...new Set(offeredTimes(d, NOW12).map((x) => new Date(x.ts).toISOString()))].sort();
    expect(ts).toEqual(["2026-10-20T18:00:00.000Z", "2026-10-20T20:00:00.000Z"]);
  });
  it("OFF-U-111: a new sentence does not inherit the previous day", () => {
    const o = offeredTimes("We met Tuesday. Would 2:00 PM ET work?", NOW12);
    expect(new Date(o[0].ts).toISOString()).toBe("2026-10-19T18:00:00.000Z");
  });
});
