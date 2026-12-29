// Full Funnel Demos Booked from Pipedrive (2026-11-25) -- pure rules (BOOKED-U-*). No Miniflare.
import { describe, expect, it } from "vitest";
import {
  entryTimes, firstBooking, extractSourceConditions, pickEntry, shadowConditions, sourceOf, countedDeal, type StageFlow,
} from "../bookedcore";
import { ptInstant } from "../aecore";
import { cacheUsable, daysToCount, filterDay } from "../funnelbooked";

const cond = (field_id: string, operator: string, value: unknown, extra_value: unknown = null) =>
  ({ object: "deal", field_id, operator, value, extra_value, json_value_flag: false });
// The exact shape GET /filters/305451 answered on 2026-11-25.
const MAIN = [
  cond("entered_stage", ">=", "2026-11-24", "54"), cond("entered_stage", "<=", "2026-11-24", "54"), cond("12661", "=", "833,834"),
];
const RUE = (main: unknown[] = MAIN, alt: unknown = { glue: "or", conditions: [] }) => ({ glue: "and", conditions: [{ glue: "and", conditions: main }, alt] });

// Pipeline 12 (Westpeak) and 59 (PelicanIQ) stage orders, as GET /stages.
const STAGES = new Map([
  [52, { pipeline_id: 12, order_nr: 1 }], [55, { pipeline_id: 12, order_nr: 2 }], [54, { pipeline_id: 12, order_nr: 3 }],
  [79, { pipeline_id: 12, order_nr: 4 }], [159, { pipeline_id: 12, order_nr: 10 }],
  [371, { pipeline_id: 59, order_nr: 2 }], [372, { pipeline_id: 59, order_nr: 3 }], [373, { pipeline_id: 59, order_nr: 4 }],
  [399, { pipeline_id: 59, order_nr: 7 }], [184, { pipeline_id: 37, order_nr: 3 }],
]);

describe("BOOKED-U-001 filter-condition extraction", () => {
  it("takes the stage and the Deal Source conditions, ignores the dates", () => {
    const r = extractSourceConditions(RUE());
    expect(r).toEqual({ ok: true, spec: { stageId: 54, others: [{ object: "deal", field_id: "12661", operator: "=", value: "833,834", extra_value: null }] } });
  });
  it("keeps a != Deal Source condition too", () => {
    const r = extractSourceConditions(RUE([cond("entered_stage", "<=", "2026-11-24", "372"), cond("entered_stage", ">=", "2026-11-20", "372"),
      cond("12661", "=", "833,834"), cond("12661", "!=", "835")]));
    expect(r.ok && r.spec.stageId).toBe(372);
    expect(r.ok && r.spec.others.map((o) => o.operator)).toEqual(["=", "!="]);
  });
  it("unexpected shapes are refused with a reason, never guessed", () => {
    const cases: [unknown, string][] = [
      [null, "top_not_and_group"],
      [{ glue: "or", conditions: [] }, "top_not_and_group"],
      [RUE(undefined, { glue: "or", conditions: [cond("12661", "=", "833")] }), "or_group_not_empty"],
      [RUE([cond("entered_stage", ">=", "2026-11-24", "54"), cond("12661", "=", "833,834")]), "stage_range_missing"],
      [RUE([cond("entered_stage", ">=", "2026-11-24", "54"), cond("entered_stage", "<=", "2026-11-24", "79"), cond("12661", "=", "833")]), "several_stages"],
      [RUE([cond("entered_stage", ">=", "2026-11-24", "54"), cond("entered_stage", "<=", "2026-11-24", "54")]), "source_missing"],
      [RUE([...MAIN, cond("9000", "=", "1")]), "unexpected_field_9000"],
      [RUE([cond("entered_stage", ">=", "last_week", "54"), cond("entered_stage", "<=", "2026-11-24", "54"), cond("12661", "=", "833")]), "stage_date"],
      [RUE([cond("entered_stage", ">=", "2026-11-24", null), cond("entered_stage", "<=", "2026-11-24", "54"), cond("12661", "=", "833")]), "stage_missing"],
    ];
    for (const [raw, reason] of cases) expect(extractSourceConditions(raw), reason).toEqual({ ok: false, reason });
  });
  it("the shadow conditions are the source's with the date range replaced", () => {
    const r = extractSourceConditions(RUE());
    if (!r.ok) throw new Error("expected ok");
    expect(shadowConditions(r.spec, "2026-11-04", "2026-11-26")).toEqual({ glue: "and", conditions: [
      { glue: "and", conditions: [
        { object: "deal", field_id: "entered_stage", operator: ">=", extra_value: "54", value: "2026-11-04" },
        { object: "deal", field_id: "entered_stage", operator: "<=", extra_value: "54", value: "2026-11-26" },
        { object: "deal", field_id: "12661", operator: "=", value: "833,834", extra_value: null }] },
      { glue: "or", conditions: [] }] });
  });
});

const f = (changes: [string, number | null, number | null][], add_time = "2026-11-19T07:49:11.000Z"): StageFlow => ({ add_time, changes });

describe("BOOKED-U-002 entry-day derivation", () => {
  it("direct entry: the change into the stage (deal 802546, 03:11Z Nov 23 = Sunday Nov 22 PT)", () => {
    const e = entryTimes(f([["2026-11-23T03:11:41.000Z", 55, 54]]), 54, STAGES, 54);
    expect(e).toEqual(["2026-11-23T03:11:41.000Z"]);
    expect(countedDeal(802546, e[0], "call").day).toBe("2026-11-22");
  });
  it("moving on to Demo Held is not a new entry", () => {
    expect(entryTimes(f([["2026-11-23T20:39:42.000Z", 55, 54], ["2026-11-24T21:18:58.000Z", 54, 79]]), 54, STAGES, 79))
      .toEqual(["2026-11-23T20:39:42.000Z"]);
  });
  it("back-fill: skipping the stage (55 -> 79) enters it; so does arriving from another pipeline past it", () => {
    expect(entryTimes(f([["2026-11-23T16:54:15.000Z", 55, 79]]), 54, STAGES, 79)).toEqual(["2026-11-23T16:54:15.000Z"]);
    // deal 802549: created in PLQ Demo Held, Closed $$, then Westpeak Demo Held, then Closed $$.
    const fl = f([["2026-11-23T21:49:33.000Z", 373, 399], ["2026-11-23T21:49:53.000Z", 399, 79], ["2026-11-23T21:49:57.000Z", 79, 159]], "2026-11-23T21:49:07.000Z");
    expect(entryTimes(fl, 54, STAGES, 159)).toEqual(["2026-11-23T21:49:53.000Z"]);
    // ...and for PelicanIQ it was created past Demo Booked: the creation counts.
    expect(entryTimes(fl, 372, STAGES, 159)).toEqual(["2026-11-23T21:49:07.000Z"]);
  });
  it("created in the stage (never moved): add_time", () => {
    expect(entryTimes(f([], "2026-11-24T10:00:00.000Z"), 54, STAGES, 54)).toEqual(["2026-11-24T10:00:00.000Z"]);
    expect(entryTimes(f([], "2026-11-24T10:00:00.000Z"), 54, STAGES, 55)).toEqual([]);
  });
  it("moving to another pipeline is not an entry; an unknown target stage gives nothing", () => {
    expect(entryTimes(f([["2026-11-23T18:13:31.000Z", 55, 54], ["2026-11-23T18:13:59.000Z", 54, 184]]), 54, STAGES, 184))
      .toEqual(["2026-11-23T18:13:31.000Z"]);
    expect(entryTimes(f([["2026-11-23T18:13:31.000Z", 55, 54]]), 9999, STAGES, 54)).toEqual([]);
  });
  it("re-entry: every entry is listed; the window picks the most recent one inside it", () => {
    const e = entryTimes(f([["2026-11-02T18:00:00.000Z", 55, 54], ["2026-11-05T18:00:00.000Z", 54, 55], ["2026-11-24T18:00:00.000Z", 55, 54]]), 54, STAGES, 54);
    expect(e).toEqual(["2026-11-02T18:00:00.000Z", "2026-11-24T18:00:00.000Z"]);
    expect(pickEntry(e, ptInstant("2026-11-04", 0), ptInstant("2026-11-26", 0))).toBe("2026-11-24T18:00:00.000Z");
    expect(pickEntry(e, ptInstant("2026-10-30", 0), ptInstant("2026-11-23", 0))).toBe("2026-11-02T18:00:00.000Z");
    expect(pickEntry(e, ptInstant("2026-11-06", 0), ptInstant("2026-11-20", 0))).toBeNull();
  });
  it("PT boundary: 07:59Z Nov 24 is Nov 23 PT, 08:00Z is Nov 24; the window is PT days", () => {
    expect(countedDeal(1, "2026-11-24T07:59:59.000Z", "email").day).toBe("2026-11-23");
    expect(countedDeal(1, "2026-11-24T08:00:00.000Z", "email").day).toBe("2026-11-24");
    const end = ptInstant("2026-11-24", 0);
    expect(pickEntry(["2026-11-24T07:59:59.000Z"], ptInstant("2026-11-04", 0), end)).toBe("2026-11-24T07:59:59.000Z");
    expect(pickEntry(["2026-11-24T08:00:00.000Z"], ptInstant("2026-11-04", 0), end)).toBeNull();
  });
});

describe("BOOKED-U-003 source split + flow cache", () => {
  it("833 = cold email, 834 = cold calling, anything else = other", () => {
    expect(sourceOf("833")).toBe("email");
    expect(sourceOf(834)).toBe("call");
    expect(sourceOf({ id: 834 })).toBe("call");
    expect(sourceOf("835")).toBe("other");
    expect(sourceOf(null)).toBe("other");
  });
  it("a cached flow is used until the deal changes stage after it was read", () => {
    const c = { add_time: null, changes: [], through: "2026-11-23T03:11:41.000Z" };
    expect(cacheUsable(c, "2026-11-23T03:11:41.000Z")).toBe(true);
    expect(cacheUsable(c, null)).toBe(true);
    expect(cacheUsable(c, "2026-11-24T21:18:58.000Z")).toBe(false);
    expect(cacheUsable({ ...c, through: null }, "2026-11-24T21:18:58.000Z")).toBe(false);
    expect(cacheUsable(undefined, null)).toBe(false);
  });
});

describe("firstBooking (2026-11-26: once per deal, first-ever booking)", () => {
  // Westpeak 12: 55 Positive(2) < 54 Booked(3) < 79 Held(4); 277 Email Drip(11).
  // PelicanIQ 59: 371(2) < 372 Booked(3) < 373 Held(4). Inlume 37: 183(2) < 184(3).
  const S = new Map([
    [55, { pipeline_id: 12, order_nr: 2 }], [54, { pipeline_id: 12, order_nr: 3 }], [79, { pipeline_id: 12, order_nr: 4 }],
    [277, { pipeline_id: 12, order_nr: 11 }],
    [371, { pipeline_id: 59, order_nr: 2 }], [372, { pipeline_id: 59, order_nr: 3 }], [373, { pipeline_id: 59, order_nr: 4 }],
    [183, { pipeline_id: 37, order_nr: 2 }], [184, { pipeline_id: 37, order_nr: 3 }],
  ]);
  it("FB-FIRST-001 a move from PLQ Booked to Westpeak Held is NOT a new booking", () => {
    const f = firstBooking({ add_time: "2026-11-20T10:00:00Z", changes: [
      ["2026-11-23T16:46:40Z", 371, 372], ["2026-11-23T18:08:30Z", 372, 79]] }, S, 79);
    expect(f).toEqual({ at: "2026-11-23T16:46:40Z", stage: 372 });
  });
  it("FB-FIRST-002 booked weeks ago, re-entering later via a pipeline move, keeps the old date", () => {
    const f = firstBooking({ add_time: "2026-11-01T00:00:00Z", changes: [
      ["2026-11-15T14:32:40Z", 371, 372], ["2026-11-16T10:00:00Z", 372, 373],
      ["2026-11-24T09:00:00Z", 373, 79], ["2026-11-24T09:05:00Z", 79, 373]] }, S, 373);
    expect(f!.at).toBe("2026-11-15T14:32:40Z");
  });
  it("FB-FIRST-003 email drip after Demo Booked is not a booking; created in Booked counts at add_time", () => {
    expect(firstBooking({ add_time: "2026-11-20T00:00:00Z", changes: [["2026-11-21T00:00:00Z", 55, 277]] }, S, 277)).toBeNull();
    expect(firstBooking({ add_time: "2026-11-22T05:00:00Z", changes: [] }, S, 184)).toEqual({ at: "2026-11-22T05:00:00Z", stage: 184 });
    expect(firstBooking({ add_time: "2026-11-22T05:00:00Z", changes: [] }, S, 183)).toBeNull();
  });
  it("FB-FIRST-004 a move out of a deleted stage is not a booking; a later real one is", () => {
    expect(firstBooking({ add_time: null, changes: [["2026-11-24T17:40:38Z", 398, 373]] }, S, 373)).toBeNull();
    const f = firstBooking({ add_time: null, changes: [["2026-11-24T00:00:00Z", 398, 371], ["2026-11-25T00:00:00Z", 371, 372]] }, S, 372);
    expect(f).toEqual({ at: "2026-11-25T00:00:00Z", stage: 372 });
  });
});

describe("daysToCount (literal filter rotation)", () => {
  it("BOOKED-ROT-001 today + yesterday always, then 2 older days in rotation, wrapping", () => {
    const w = ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25"];
    expect(daysToCount(w, "2026-11-25", 0)).toEqual({ days: ["2026-11-25", "2026-11-24", "2026-11-20", "2026-11-21"], next: 2 });
    expect(daysToCount(w, "2026-11-25", 3)).toEqual({ days: ["2026-11-25", "2026-11-24", "2026-11-23", "2026-11-20"], next: 1 });
    expect(daysToCount(["2026-11-25"], "2026-11-25", 5).days).toEqual(["2026-11-25", "2026-11-24"]);
  });
  it("BOOKED-ROT-002 filterDay is the Sao Paulo calendar day", () => {
    expect(filterDay(new Date("2026-11-26T02:30:00Z"))).toBe("2026-11-25"); // 23:30 in Sao Paulo
    expect(filterDay(new Date("2026-11-26T03:30:00Z"))).toBe("2026-11-26");
  });
});
