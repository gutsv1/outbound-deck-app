// AE Load board (2026-11-02): AE-U-001..008, the pure rules.
import { describe, expect, it } from "vitest";
import { capLevel, dayList, netDemos, parseYmd, ptDate, ptInstant, sdrCancellations, weekDays, weeksBetween, type BookingRow } from "../aecore";
import { buildBoard, buildWeekBoard, type RosterRow } from "../aeboard";
import { busyPct } from "../aebusy";
import { seedCandidates } from "../aeroster";

let n = 0;
const row = (o: Partial<BookingRow>): BookingRow => ({
  kind: "created", event_uri: `ev${++n}`, invitee_uri: `inv${n}`, old_invitee_uri: null, rescheduled: 0, route_key: "outbound",
  start_time: "2026-11-03T17:00:00.000000Z", end_time: null, ae_email: "bob@westpeak.example", host_email: "bob@westpeak.example",
  host_name: "Bob", received_at: "2026-11-02T10:00:00Z", ...o,
});
const ae = (email: string, o: Partial<RosterRow> = {}): RosterRow => ({
  email, name: email.split("@")[0], active: 1, daily_capacity: 6, weekly_capacity: 25, slack_user_id: null, notes: null, ...o,
});
const NOW = new Date("2026-11-02T20:00:00Z"); // Mon 12:00 PT

describe("AE-U-001 net-cancel", () => {
  it("drops a created booking with a canceled row on the same event_uri or invitee_uri", () => {
    const a = row({}), b = row({}), c = row({});
    const rows = [a, b, c, row({ kind: "canceled", event_uri: a.event_uri, route_key: null }),
      row({ kind: "canceled", event_uri: "other", invitee_uri: b.invitee_uri })];
    expect(netDemos(rows).map((d) => d.event_uri)).toEqual([c.event_uri]);
  });
  it("counts one demo per event_uri", () => {
    const a = row({});
    expect(netDemos([a, { ...a, received_at: "2026-11-02T11:00:00Z" }])).toHaveLength(1);
  });
});

describe("AE-U-002 reschedules", () => {
  it("keeps the new booking, drops the old even before its cancel arrives", () => {
    const old = row({ start_time: "2026-11-03T16:00:00Z" });
    const nu = row({ old_invitee_uri: old.invitee_uri, start_time: "2026-11-04T16:00:00Z" });
    expect(netDemos([old, nu]).map((d) => d.event_uri)).toEqual([nu.event_uri]);
    const cancel = row({ kind: "canceled", event_uri: old.event_uri, invitee_uri: old.invitee_uri, rescheduled: 1 });
    expect(netDemos([old, cancel, nu]).map((d) => d.event_uri)).toEqual([nu.event_uri]);
    expect(sdrCancellations([old, cancel, nu])).toHaveLength(0);
  });
  it("a real cancel counts as a cancellation", () => {
    const a = row({});
    expect(sdrCancellations([a, row({ kind: "canceled", event_uri: a.event_uri, route_key: null })])).toHaveLength(1);
  });
});

describe("AE-U-003 route filter", () => {
  it("only outbound, plq and inlume are SDR demos", () => {
    const rows = ["outbound", "plq", "inlume", null, "salescanyon", "OUTBOUND"].map((r) => row({ route_key: r }));
    expect(netDemos(rows).map((d) => d.route_key)).toEqual(["outbound", "plq", "inlume"]);
  });
});

describe("AE-U-004 capacity colours", () => {
  it("green < 60%, yellow 60-90%, red >= 90%", () => {
    expect(capLevel(0, 6)).toBe("green");
    expect(capLevel(3, 6)).toBe("green"); // 50%
    expect(capLevel(59, 100)).toBe("green");
    expect(capLevel(60, 100)).toBe("yellow");
    expect(capLevel(89, 100)).toBe("yellow");
    expect(capLevel(90, 100)).toBe("red");
    expect(capLevel(6, 6)).toBe("red");
    expect(capLevel(8, 6)).toBe("red");
    expect(capLevel(0, 0)).toBe("none");
    expect(capLevel(1, 0)).toBe("red");
  });
});

describe("AE-U-005 roster seed exclusions", () => {
  it("drops Pedro, Toby and Jasper, dedupes and lower-cases", () => {
    const c = seedCandidates([
      { email: "Pedro.Moreira@westpeak.example", name: "Pedro", slack_user_id: null },
      { email: "toby@westpeak.example", name: "Toby", slack_user_id: null },
      { email: " jasper@westpeak.example", name: "Jasper", slack_user_id: null },
      { email: "Bob@westpeak.example", name: "Bob", slack_user_id: "u0exam012" },
      { email: "bob@westpeak.example", name: "Bob 2", slack_user_id: null },
      { email: null, name: "x", slack_user_id: null },
    ]);
    expect(c).toEqual([{ email: "bob@westpeak.example", name: "Bob", slack_user_id: "U0EXAM012" }]);
  });
});

describe("AE-U-006 PT calendar", () => {
  it("buckets by PT day across UTC midnight and DST", () => {
    expect(ptDate("2026-11-03T07:30:00Z")).toBe("2026-11-02"); // 23:30 PST
    expect(ptDate("2026-11-03T08:00:00Z")).toBe("2026-11-03");
    expect(new Date(ptInstant("2026-11-03", 8)).toISOString()).toBe("2026-11-03T16:00:00.000Z");
    expect(new Date(ptInstant("2026-10-30", 8)).toISOString()).toBe("2026-10-30T15:00:00.000Z"); // PDT
  });
  it("today, tomorrow, then 7 business days", () => {
    expect(dayList("2026-11-02")).toEqual(["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11"]);
    expect(dayList("2026-11-06")).toEqual(["2026-11-06", "2026-11-07", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-16", "2026-11-17"]);
  });
});

describe("AE-U-007 board", () => {
  it("summary, per-day cells, velocity, cancels, can-take-more, off-roster", () => {
    const rows: BookingRow[] = [];
    for (let i = 0; i < 6; i++) rows.push(row({ start_time: `2026-11-03T${16 + i}:00:00Z` }));
    rows.push(row({ ae_email: "aron@westpeak.example", host_email: "aron@westpeak.example", start_time: "2026-11-03T18:00:00Z", received_at: "2026-11-02T19:00:00Z" }));
    const gone = row({ ae_email: "aron@westpeak.example", start_time: "2026-11-04T18:00:00Z", received_at: "2026-11-01T10:00:00Z" });
    rows.push(gone, row({ kind: "canceled", event_uri: gone.event_uri, route_key: null, ae_email: null, host_email: "aron@westpeak.example" }));
    rows.push(row({ ae_email: "jarvis@westpeak.example", host_email: "jarvis@bryt.example", start_time: "2026-11-05T18:00:00Z" }));
    rows.push(row({ ae_email: "x@pelicaniq.example", host_email: "x@pelicaniq.example" }));
    const b = buildBoard([ae("bob@westpeak.example"), ae("aron@westpeak.example"), ae("jarvis@westpeak.example"), ae("old@westpeak.example", { active: 0 })], rows, NOW);
    expect(b.today).toBe("2026-11-02");
    expect(b.summary).toEqual({ tomorrow_total: 8, tomorrow_on_roster: 7, at_capacity: 1, free_slots_tomorrow: 0 + 5 + 6, active_aes: 3 });
    expect(b.off_roster).toEqual([{ email: "x@pelicaniq.example", name: "Bob", upcoming: 1 }]);
    const bob = b.aes.find((a) => a.email === "bob@westpeak.example")!;
    expect(bob.days[1]).toEqual({ date: "2026-11-03", n: 6, n_call: 0, n_ce: 6, cap: 6, pct: 100, level: "red" });
    expect(bob.can_take_more).toBe(false);
    expect(bob.next_demo).toBe("2026-11-03T16:00:00Z");
    const aron = b.aes.find((a) => a.email === "aron@westpeak.example")!;
    expect(aron.booked_24h).toBe(1);
    expect(aron.cancels_7d).toBe(1);
    expect(b.aes.find((a) => a.email === "jarvis@westpeak.example")!.week.n).toBe(1);
    expect(b.aes.filter((a) => a.can_take_more).map((a) => a.email)).toEqual(["jarvis@westpeak.example"]);
  });
});

describe("AE-U-008 busy %", () => {
  it("merges overlaps and clips to 8-5 PT", () => {
    const d = "2026-11-03"; // 8:00 PT = 16:00Z, 17:00 PT = 01:00Z next day
    expect(busyPct([], d)).toBe(0);
    expect(busyPct([{ start: "2026-11-03T15:00:00Z", end: "2026-11-03T17:00:00Z" }], d)).toBe(11); // 1h of 9
    expect(busyPct([{ start: "2026-11-03T18:00:00Z", end: "2026-11-03T21:00:00Z" }, { start: "2026-11-03T20:00:00Z", end: "2026-11-03T22:00:00Z" }], d)).toBe(44);
    expect(busyPct([{ start: "2026-11-03T00:00:00Z", end: "2026-11-04T12:00:00Z" }], d)).toBe(100);
  });
});

describe("AE-U-009 week view (2026-11-19)", () => {
  it("parses only real YYYY-MM-DD days; counts whole weeks between Mondays", () => {
    expect(parseYmd("2026-11-23")).toBe("2026-11-23");
    for (const v of ["", "2026-2-3", "2026-02-30", "2026-13-01", "20261123", "2026-11-23T00:00", " 2026-11-23", "next", null]) expect(parseYmd(v), String(v)).toBeNull();
    expect(weekDays("2026-11-23")).toEqual(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]);
    expect(weeksBetween("2026-11-02", "2026-11-02")).toBe(0);
    expect(weeksBetween("2026-10-26", "2026-11-09")).toBe(2); // across the DST change
    expect(weeksBetween("2026-11-02", "2026-09-07")).toBe(-8);
  });
  it("counts that week only, net of cancels and reschedules, and leaves the now-only numbers null", () => {
    const at = (start_time: string, o: Partial<BookingRow> = {}) => row({ start_time, ...o });
    const gone = at("2026-11-17T18:00:00Z");
    const moved = at("2026-11-18T18:00:00Z");
    const rows = [
      at("2026-11-16T17:00:00Z"), at("2026-11-16T18:00:00Z"), at("2026-11-20T18:00:00Z", { deal_id: 5 }),
      at("2026-11-22T20:00:00Z"), // Sunday: listed, capacity 0
      at("2026-11-23T08:30:00Z"), // Mon 00:30 PT of the week after: not counted
      at("2026-11-16T07:30:00Z"), // Sun 23:30 PT of the week before: not counted
      gone, row({ kind: "canceled", event_uri: gone.event_uri, route_key: null }),
      moved, at("2026-11-25T18:00:00Z", { old_invitee_uri: moved.invitee_uri }), // rescheduled out of the week
      at("2026-11-19T18:00:00Z", { ae_email: "x@pelicaniq.example", host_email: "x@pelicaniq.example" }),
      at("2026-11-19T19:00:00Z", { ae_email: "old@westpeak.example", host_email: "old@westpeak.example" }),
      at("2026-11-19T18:00:00Z", { route_key: null }),
    ];
    const b = buildWeekBoard([ae("bob@westpeak.example", { weekly_capacity: 4 }), ae("aron@westpeak.example"), ae("old@westpeak.example", { active: 0 })], rows, "2026-11-16", NOW, new Set([5]));
    expect(b.week).toEqual({ from: "2026-11-16", to: "2026-11-22" });
    expect(b.is_current_week).toBe(false);
    expect(b.today).toBe("2026-11-02");
    expect(b.days.map((d) => d.weekday + (d.business ? "" : "*"))).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat*", "Sun*"]);
    expect(b.aes.map((a) => a.email)).toEqual(["bob@westpeak.example", "aron@westpeak.example"]);
    const bob = b.aes[0];
    expect(bob.days.map((d) => d.n)).toEqual([2, 0, 0, 0, 1, 0, 1]);
    expect(bob.days[4]).toEqual({ date: "2026-11-20", n: 1, n_call: 1, n_ce: 0, cap: 6, pct: 17, level: "green" });
    expect(bob.days[6]).toMatchObject({ cap: 0, level: "red" });
    expect(bob.week).toEqual({ n: 4, cap: 4, pct: 100, level: "red" });
    expect(bob).toMatchObject({ tomorrow: null, next_demo: null, booked_24h: null, cancels_7d: null, load_pct: null, can_take_more: false });
    expect(b.summary).toEqual({ week_total: 5, week_on_roster: 4, week_full: 1, free_slots_week: 25, active_aes: 2 });
    expect(b.off_roster).toEqual([{ email: "x@pelicaniq.example", name: "Bob", upcoming: 1 }]);
  });
});
