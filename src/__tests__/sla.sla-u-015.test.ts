// SLA-U-015 (QA) — Rounding to 0.1h in percentiles, latency_hours,
// open_hours and gap_hours (computeSla, src/sla.ts @ 12f7a30; matrix EC-025).
//
// Rule pinned from code:
//   roundHours(v) = Math.round(v * 10) / 10                         (sla.ts:36)
//   percentile() rounds the nearest-rank pick                       (sla.ts:40)
//   breach latency_hours / open_hours rounded at push time          (sla.ts:102, 109)
//   cap_locked gap_hours rounded in the map                         (sla.ts:126)
//   classification uses the UNROUNDED value:
//     bucket:      hours > SLA_BREACH_HOURS                          (sla.ts:57)
//                  nowMs - inbound > SLA_BREACH_HOURS * HOUR_MS      (sla.ts:60)
//     breaches:    latency > SLA_BREACH_HOURS                        (sla.ts:100)
//                  now - inbound > SLA_BREACH_HOURS * HOUR_MS        (sla.ts:105)
//   so 3.96h displays 4.0 and is NOT a breach; 4.04h displays 4.0 and IS one.
//
// Every expected value below is derived independently from INTEGER milliseconds
// (exact decimal half-up on 360 000 ms = 0.1h), never from the code's own float path.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeSla, handleSla } from "../sla";
import type { SlaResult } from "../sla";
import { SLA_BREACH_HOURS } from "../types";
import type { SdrAcDealRollup, SdrUser } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const HOUR = 3_600_000;
const TENTH = 360_000; // 0.1h in ms
const NOW = new Date("2026-10-05T12:00:00.000Z");
const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
];

/** Integer milliseconds for an hour value written as a decimal (exact). */
function ms(hours: number): number { return Math.round(hours * HOUR); }
function iso(t: number): string { return new Date(t).toISOString(); }
/** `hours` before NOW, as an ISO string (integer ms, so the timestamp is exact). */
function before(hours: number): string { return iso(NOW.getTime() - ms(hours)); }
/** Exact decimal half-up to 0.1h from integer ms — independent of Math.round on floats.
 *  Only used for non-negative values (negative ties are pinned separately). */
function tenths(msValue: number): number {
  if (msValue < 0) throw new Error("tenths() is for non-negative ms");
  let t = Math.floor(msValue / TENTH);
  if ((msValue % TENTH) * 2 >= TENTH) t += 1;
  return t / 10;
}

function row(n: number, inbound: string | null, reply: string | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id: n, lane, lane_source: "pipeline", campaign: null,
    first_inbound_at: inbound, first_inbound_head: "inbound",
    first_reply_at: reply, first_reply_head: reply ? "reply head" : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: inbound ?? NOW.toISOString(), ...extra,
  };
}
/** Answered row with exactly `latencyHours` between inbound and reply (inbound 1 day ago). */
function answered(n: number, latencyHours: number, lane = "westi"): SdrAcDealRollup {
  const inbound = NOW.getTime() - 24 * HOUR;
  return row(n, iso(inbound), iso(inbound + ms(latencyHours)), lane);
}
/** Unanswered row whose inbound is exactly `openHours` before NOW. */
function open(n: number, openHours: number, lane = "westi"): SdrAcDealRollup {
  return row(n, before(openHours), null, lane);
}
/** Cap-locked row: inbound_after_cap_at 1h before NOW (inside every window), cap_at exactly `gapHours` earlier. */
function capped(n: number, gapHours: number, lane = "westi"): SdrAcDealRollup {
  const after = NOW.getTime() - HOUR;
  const cap = after - ms(gapHours);
  return row(n, iso(after), null, lane, {
    cap_at: iso(cap), cap_head: "cap-final", inbound_after_cap_at: iso(after),
  });
}

/** Walks any JSON value; returns the paths of numbers that are not finite or carry >1 decimal. */
function sweep(value: unknown, path = "$", out: string[] = []): string[] {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !/^-?\d+(\.\d)?$/.test(String(value))) out.push(`${path}=${String(value)}`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => sweep(v, `${path}[${i}]`, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) sweep(v, `${path}.${k}`, out);
  }
  return out;
}
/** Counts the non-null *_hours fields visited, so a sweep can prove it touched every surface. */
function hourFieldCounts(value: unknown, out: Record<string, number> = {}): Record<string, number> {
  if (Array.isArray(value)) value.forEach((v) => hourFieldCounts(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.endsWith("_hours") && typeof v === "number") out[k] = (out[k] ?? 0) + 1;
      hourFieldCounts(v, out);
    }
  }
  return out;
}
function expectAllRounded(result: unknown, label: string) {
  expect(sweep(result), `${label}: numbers with >1 decimal or non-finite`).toEqual([]);
  const text = JSON.stringify(result);
  expect(text).not.toMatch(/NaN|Infinity/);
}

describe("SLA-U-015 — computeSla rounds every hour-valued field to 0.1h, half-up, AFTER classification", () => {
  // ── A. the same roundHours on every field ────────────────────────────────────

  it("A1 p50/p90 overall and per lane: 1.24→1.2, 1.26→1.3, 4.25→4.3, 0.05→0.1 (EC-025)", () => {
    const rows = [
      answered(1, 1.24, "westi"), answered(2, 1.26, "westi"),
      answered(3, 4.25, "plqi"), answered(4, 0.05, "plqi"),
    ];
    const r = computeSla(rows, lanes, NOW, 7);
    // westi sorted [1.24, 1.26]: p50 = idx ceil(1)-1 = 0, p90 = idx ceil(1.8)-1 = 1
    expect(r.lanes[0]).toMatchObject({ lane: "westi", answered: 2, p50_hours: 1.2, p90_hours: 1.3, breaching: 0 });
    // plqi sorted [0.05, 4.25]
    expect(r.lanes[1]).toMatchObject({ lane: "plqi", answered: 2, p50_hours: 0.1, p90_hours: 4.3, breaching: 1 });
    // overall sorted [0.05, 1.24, 1.26, 4.25]: p50 = idx ceil(2)-1 = 1 → 1.24; p90 = idx ceil(3.6)-1 = 3 → 4.25
    expect(r.overall).toMatchObject({ inbound: 4, answered: 4, p50_hours: 1.2, p90_hours: 4.3, breaching: 1 });
    expect(r.lanes[2]).toMatchObject({ lane: "unmapped", p50_hours: null, p90_hours: null });
    expectAllRounded(r, "A1");
  });

  it("A2 breach latency_hours: 4.25→4.3, 5.26→5.3, 4.24→4.2, 10.05→10.1", () => {
    const rows = [answered(1, 4.25), answered(2, 5.26), answered(3, 4.24), answered(4, 10.05)];
    const r = computeSla(rows, lanes, NOW, 7);
    const byDeal = Object.fromEntries(r.breaches.map((b) => [b.deal_id, b.latency_hours]));
    expect(byDeal).toEqual({ 1: 4.3, 2: 5.3, 3: 4.2, 4: 10.1 });
    expect(r.breaches.every((b) => b.open_hours === undefined && b.first_reply_at !== null)).toBe(true);
    expectAllRounded(r, "A2");
  });

  it("A3 unanswered open_hours: 5.26→5.3, 4.24→4.2, 100.05→100.1, 90.64→90.6", () => {
    const rows = [open(1, 5.26), open(2, 4.24), open(3, 100.05), open(4, 90.64)];
    const r = computeSla(rows, lanes, NOW, 7);
    const byDeal = Object.fromEntries(r.breaches.map((b) => [b.deal_id, b.open_hours]));
    expect(byDeal).toEqual({ 1: 5.3, 2: 4.2, 3: 100.1, 4: 90.6 });
    expect(r.breaches.every((b) => b.latency_hours === null && b.first_reply_at === null)).toBe(true);
    expect(r.overall).toMatchObject({ inbound: 4, answered: 0, unanswered: 4, breaching: 4, p50_hours: null, p90_hours: null });
    expectAllRounded(r, "A3");
  });

  it("A4 cap-locked gap_hours: 90.64→90.6 (EC-025), 1.25→1.3, 0.05→0.1, 24→24, 0.04→0", () => {
    const rows = [capped(1, 90.64), capped(2, 1.25), capped(3, 0.05), capped(4, 24), capped(5, 0.04)];
    const r = computeSla(rows, lanes, NOW, 7);
    const byDeal = Object.fromEntries(r.cap_locked.map((c) => [c.deal_id, c.gap_hours]));
    expect(byDeal).toEqual({ 1: 90.6, 2: 1.3, 3: 0.1, 4: 24, 5: 0 });
    expectAllRounded(r, "A4");
  });

  it("A5 ties that are not binary-exact still round half-up: 0.15→0.2, 0.35→0.4, 2.45→2.5, 1.05→1.1 (kills a toFixed(1) rewrite)", () => {
    const rows = [answered(1, 0.15, "westi"), answered(2, 0.35, "plqi"), capped(3, 2.45), capped(4, 1.05)];
    const r = computeSla(rows, lanes, NOW, 7);
    expect(r.lanes[0]).toMatchObject({ p50_hours: 0.2, p90_hours: 0.2 });
    expect(r.lanes[1]).toMatchObject({ p50_hours: 0.4, p90_hours: 0.4 });
    expect(r.overall).toMatchObject({ p50_hours: 0.2, p90_hours: 0.4 });
    const byDeal = Object.fromEntries(r.cap_locked.map((c) => [c.deal_id, c.gap_hours]));
    expect(byDeal).toEqual({ 3: 2.5, 4: 1.1 });
    // and the SPA's own formatter never disagrees with the server value by a tenth
    for (const v of [0.2, 0.4, 2.5, 1.1]) expect(Number(v.toFixed(1))).toBe(v);
  });

  // One value v > 4h placed on all four surfaces must come out identical everywhere.
  const SAME = [4.25, 5.26, 5.24, 5.55, 7.77, 12.345, 100.05, 90.64, 4.04, 4.96, 23.95, 167.99, 335.96];
  it.each(SAME)("A6 %sh is rounded identically as percentile, latency_hours, open_hours and gap_hours", (v) => {
    const expected = tenths(ms(v));
    const r = computeSla([answered(1, v), open(2, v), capped(3, v)], lanes, NOW, 14);
    expect(r.overall.p50_hours).toBe(expected);
    expect(r.overall.p90_hours).toBe(expected);
    expect(r.lanes[0].p50_hours).toBe(expected);
    expect(r.breaches.find((b) => b.deal_id === 1)?.latency_hours).toBe(expected);
    expect(r.breaches.find((b) => b.deal_id === 2)?.open_hours).toBe(expected);
    expect(r.cap_locked.find((c) => c.deal_id === 3)?.gap_hours).toBe(expected);
    expectAllRounded(r, `A6 ${v}`);
  });

  // ── B. rounding happens AFTER the breach comparison (the 4h line) ───────────

  it("B1 3.96h answered: displays 4.0 but is NOT a breach (overall + lane + list)", () => {
    const r = computeSla([answered(1, 3.96)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ answered: 1, breaching: 0, p50_hours: 4, p90_hours: 4 });
    expect(r.lanes[0]).toMatchObject({ answered: 1, breaching: 0, p50_hours: 4 });
    expect(r.breaches).toEqual([]);
  });

  it("B2 4.04h answered: displays 4.0 and IS a breach (latency_hours 4.0 in the breach row)", () => {
    const r = computeSla([answered(1, 4.04)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ answered: 1, breaching: 1, p50_hours: 4, p90_hours: 4 });
    expect(r.lanes[0]).toMatchObject({ breaching: 1 });
    expect(r.breaches).toHaveLength(1);
    expect(r.breaches[0]).toMatchObject({ deal_id: 1, latency_hours: 4, first_reply_at: expect.any(String) });
    expect(r.breaches[0].latency_hours).not.toBeGreaterThan(SLA_BREACH_HOURS); // the row shows 4.0 ≤ 4
  });

  it("B3 exactly 4.00h and 4.00h + 1 ms: strict > on the unrounded value", () => {
    const exact = computeSla([answered(1, 4)], lanes, NOW, 7);
    expect(exact.overall).toMatchObject({ breaching: 0, p50_hours: 4 });
    expect(exact.breaches).toEqual([]);
    const inbound = NOW.getTime() - 24 * HOUR;
    const plus1ms = computeSla([row(2, iso(inbound), iso(inbound + 4 * HOUR + 1))], lanes, NOW, 7);
    expect(plus1ms.overall).toMatchObject({ breaching: 1, p50_hours: 4 });
    expect(plus1ms.breaches[0]).toMatchObject({ deal_id: 2, latency_hours: 4 });
  });

  it("B4 unanswered: open 3.96h → not listed; open 4.04h → listed with open_hours 4.0; open exactly 4h → not listed", () => {
    const r = computeSla([open(1, 3.96), open(2, 4.04), open(3, 4)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 3, unanswered: 3, breaching: 1 });
    expect(r.breaches.map((b) => b.deal_id)).toEqual([2]);
    expect(r.breaches[0]).toMatchObject({ open_hours: 4, latency_hours: null, first_reply_at: null });
  });

  it("B5 display vs classification at the line: 3.96 and 4.04 both show 4.0; breaching 1; p90 4.0 (pinned)", () => {
    const r = computeSla([answered(1, 3.96, "westi"), answered(2, 4.04, "plqi")], lanes, NOW, 7);
    // sorted [3.96, 4.04]: p50 → idx 0 (3.96 → 4.0), p90 → idx 1 (4.04 → 4.0)
    expect(r.overall).toMatchObject({ answered: 2, breaching: 1, p50_hours: 4, p90_hours: 4 });
    expect(r.lanes.map((l) => [l.lane, l.breaching, l.p50_hours])).toEqual([
      ["westi", 0, 4], ["plqi", 1, 4], ["unmapped", 0, null],
    ]);
    expect(r.breaches.map((b) => [b.deal_id, b.latency_hours])).toEqual([[2, 4]]);
    // The server never emits an unrounded value for the UI to reconcile the two; see observation 1.
    expectAllRounded(r, "B5");
  });

  it("B6 breach-list ORDER uses the rounded value: 4.26 and 4.34 tie at 4.3 and keep input order (pinned)", () => {
    const a = answered(1, 4.26), b = answered(2, 4.34);
    expect(computeSla([a, b], lanes, NOW, 7).breaches.map((x) => x.deal_id)).toEqual([1, 2]);
    expect(computeSla([b, a], lanes, NOW, 7).breaches.map((x) => x.deal_id)).toEqual([2, 1]);
    // a genuinely different tenth still sorts: 4.36 (→4.4) ahead of 4.34 (→4.3)
    expect(computeSla([b, answered(3, 4.36)], lanes, NOW, 7).breaches.map((x) => x.deal_id)).toEqual([3, 2]);
  });

  // ── C. negative / NaN inputs never produce NaN in the output ────────────────

  it("C1 reply before inbound (negative latency) → unanswered, no NaN, percentiles null", () => {
    const inbound = NOW.getTime() - 6 * HOUR;
    const r = computeSla([row(1, iso(inbound), iso(inbound - ms(1.25)))], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 1, answered: 0, unanswered: 1, breaching: 1, p50_hours: null, p90_hours: null });
    expect(r.breaches[0]).toMatchObject({ deal_id: 1, latency_hours: null, open_hours: 6 });
    expectAllRounded(r, "C1");
  });

  it("C2 reply equal to inbound (0h) → unanswered, not a 0.0 latency", () => {
    const t = before(1);
    const r = computeSla([row(1, t, t)], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ answered: 0, unanswered: 1, breaching: 0, p50_hours: null });
    expect(r.breaches).toEqual([]);
    expectAllRounded(r, "C2");
  });

  it("C3 unparseable / empty first_reply_at → unanswered; no NaN anywhere", () => {
    const r = computeSla([
      row(1, before(5), "not-a-date"), row(2, before(5), ""), row(3, before(1), "2026-13-45T99:99:99Z"),
    ], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 3, answered: 0, unanswered: 3, breaching: 2, p50_hours: null, p90_hours: null });
    expect(r.breaches.map((b) => [b.deal_id, b.open_hours])).toEqual([[1, 5], [2, 5]]);
    expectAllRounded(r, "C3");
  });

  it("C4 unparseable / null first_inbound_at → row dropped from every surface", () => {
    const r = computeSla([
      row(1, "garbage", before(1)), row(2, null, null),
      row(3, "garbage", null, "westi", { cap_at: before(10), inbound_after_cap_at: before(1) }),
    ], lanes, NOW, 7);
    expect(r.overall).toMatchObject({ inbound: 0, answered: 0, unanswered: 0, breaching: 0 });
    expect(r.breaches).toEqual([]);
    expect(r.cap_locked).toEqual([]);
    expectAllRounded(r, "C4");
  });

  it("C5 negative gap (cap_at after inbound_after_cap_at) is finite and one-decimal; negative tie pinned as Math.round (−1.25 → −1.2)", () => {
    const r = computeSla([
      row(1, before(1), null, "westi", { cap_at: before(0.5), inbound_after_cap_at: before(1) }),       // −0.5
      row(2, before(2), null, "westi", { cap_at: before(0.76), inbound_after_cap_at: before(2) }),      // −1.24
      row(3, before(3), null, "westi", { cap_at: before(1.75), inbound_after_cap_at: before(3) }),      // −1.25 (tie)
    ], lanes, NOW, 7);
    const byDeal = Object.fromEntries(r.cap_locked.map((c) => [c.deal_id, c.gap_hours]));
    expect(byDeal).toEqual({ 1: -0.5, 2: -1.2, 3: -1.2 });
    expectAllRounded(r, "C5");
  });

  it("C6 unparseable cap_at with a valid inbound_after_cap_at: pure result carries NaN gap_hours (pinned current); the JSON body carries null, never the text NaN", () => {
    const r = computeSla([
      row(1, before(1), null, "westi", { cap_at: "not-a-date", cap_head: "cap-final", inbound_after_cap_at: before(1) }),
    ], lanes, NOW, 7);
    expect(r.cap_locked).toHaveLength(1);
    expect(Number.isNaN(r.cap_locked[0].gap_hours)).toBe(true);      // ← observation 2
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/NaN|Infinity/);
    expect((JSON.parse(text) as SlaResult).cap_locked[0].gap_hours).toBeNull();
  });

  // ── D. whole-result sweep ───────────────────────────────────────────────────

  it("D1 mixed fixture with ms/second-granular timestamps: every number in the result is finite with ≤1 decimal, and every hour field was visited", () => {
    const base = NOW.getTime() - 3 * 24 * HOUR;
    const rows: SdrAcDealRollup[] = [
      row(1, iso(base), iso(base + 1)),                  // 1 ms latency → 0
      row(2, iso(base), iso(base + 59_000)),             // 59 s → 0
      row(3, iso(base), iso(base + 7_777_777), "plqi"),  // 2.1604…h → 2.2
      row(4, iso(base), iso(base + 15_300_000), "plqi"), // 4.25 → 4.3 breach
      row(5, iso(base), iso(base + 14_256_000)),         // 3.96 → 4.0 no breach
      row(6, iso(base), iso(base + 14_544_000), "bry"),  // 4.04 → 4.0 breach (bry is not in `lanes` here → overall only)
      row(7, before(4.0001), null),                      // open 4.0001 → 4 breach
      row(8, before(3.9999), null, "plqi"),              // open → 4, no breach
      row(9, before(71.123456), null, ""),               // empty lane → unmapped, open 71.1
      capped(10, 90.64), capped(11, 0.000277), capped(12, 1234.5678, "plqi"),
      row(13, before(2), null, "westi", { cap_at: before(2.0000001), inbound_after_cap_at: before(2) }),
    ];
    const r = computeSla(rows, lanes, NOW, 14);
    expectAllRounded(r, "D1");
    const visited = hourFieldCounts(r);
    expect(visited.p50_hours).toBeGreaterThanOrEqual(3); // overall + westi + plqi (unmapped has no answered? bry 4.04 is answered → 4)
    expect(visited.p90_hours).toBeGreaterThanOrEqual(3);
    expect(visited.latency_hours).toBeGreaterThanOrEqual(2);
    expect(visited.open_hours).toBeGreaterThanOrEqual(2);
    expect(visited.gap_hours).toBe(4);
    // a few spot values from independent integer arithmetic
    expect(r.breaches.find((b) => b.deal_id === 9)?.open_hours).toBe(tenths(ms(71.123456)));
    expect(r.cap_locked.find((c) => c.deal_id === 12)?.gap_hours).toBe(tenths(ms(1234.5678)));
    expect(r.cap_locked.find((c) => c.deal_id === 11)?.gap_hours).toBe(0);
    // rows 10-13 are unanswered inbounds at NOW-1h/-2h (not breaching); 7 (4.0001h) and 9 (71h) are
    expect(r.overall).toMatchObject({ inbound: 13, answered: 6, unanswered: 7, breaching: 4 });
  });

  it("D2 empty input: no hour field is a number other than null (nothing to round, nothing NaN)", () => {
    const r = computeSla([], lanes, NOW, 7);
    expectAllRounded(r, "D2");
    expect(hourFieldCounts(r)).toEqual({});
  });
});

// ── E. the real response body (handleSla over D1, then the real router) ───────

describe("SLA-U-015 — GET /api/sla body: every hour-valued field rounded, no NaN", () => {
  let h: AuthHarness;
  let admin: SdrUser;
  let adminCookie: string;

  beforeEach(async () => {
    h = await createAuthHarness();
    const id = await h.seedUser({ email: "pedro@westpeak.example", role: "admin" });
    adminCookie = await h.sessionFor(id);
    admin = {
      id, email: "pedro@westpeak.example", name: "Seeded User", role: "admin", client_id: null,
      status: "active", google_sub: null, invited_by: null, created_at: NOW.toISOString(), last_seen_at: null,
    };
  });
  afterEach(async () => { await h.dispose(); });

  async function seed(r: SdrAcDealRollup) {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, first_inbound_at, first_reply_at, cap_at, cap_head, inbound_after_cap_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(r.deal_id, r.lane || "unmapped", r.first_inbound_at, r.first_reply_at, r.cap_at, r.cap_head, r.inbound_after_cap_at, r.updated_at).run();
  }

  it("E1 handleSla with a fixed clock: the serialized body has no number with >1 decimal and no NaN; 3.96/4.04 both read 4.0 with breaching 1", async () => {
    for (const r of [
      answered(1, 3.96, "westi"), answered(2, 4.04, "saleout"), answered(3, 1.24, "bry"), answered(4, 1.26, "bry"),
      open(5, 100.05, "plqi"), open(6, 3.96, "inlu"), capped(7, 90.64, "salein"), capped(8, 1.25, "westi"),
      row(9, before(1), null, "westi", { cap_at: "not-a-date", cap_head: "cap-final", inbound_after_cap_at: before(1) }),
      row(10, before(5), "garbage", "plqi"),
    ]) await seed(r);
    const res = await handleSla(h.env, admin, new URL("https://outbound-deck.test/api/sla?days=14"), NOW);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/NaN|Infinity/);
    const body = JSON.parse(text) as SlaResult & { ok: boolean; breach_hours: number };
    expect(body.ok).toBe(true);
    expect(sweep(body)).toEqual([]);
    // breaching = deal 2 (4.04 answered) + deal 5 (open 100.05) + deal 10 (open 5); deal 6 (open 3.96) is not
    expect(body.overall).toMatchObject({ inbound: 10, answered: 4, unanswered: 6, breaching: 3, p50_hours: 1.3, p90_hours: 4 });
    // sorted answered [1.24, 1.26, 3.96, 4.04]: p50 idx 1 → 1.3; p90 idx ceil(3.6)-1 = 3 → 4.04 → 4.0
    expect(body.breaches.map((b) => [b.deal_id, b.latency_hours ?? b.open_hours])).toEqual([[5, 100.1], [10, 5], [2, 4]]);
    const gaps = Object.fromEntries(body.cap_locked.map((c) => [c.deal_id, c.gap_hours]));
    expect(gaps).toEqual({ 7: 90.6, 8: 1.3, 9: null });
    const visited = hourFieldCounts(body);
    expect(visited.latency_hours).toBe(1);
    expect(visited.open_hours).toBe(2);
    expect(visited.gap_hours).toBe(2);
    expect(visited.p50_hours).toBeGreaterThanOrEqual(3);
  });

  it("E2 real router + admin session: ms-granular rows → body sweep clean", async () => {
    const t = Date.now() - 2 * HOUR;
    await seed(row(21, iso(t), iso(t + 4_464_000), "westi"));           // 1.24 → 1.2
    await seed(row(22, iso(t - 20 * HOUR), iso(t - 20 * HOUR + 15_300_000), "plqi")); // 4.25 → 4.3
    await seed(row(23, iso(t - 30 * HOUR), null, "inlu"));               // open ≈ 32h → one decimal
    await seed(row(24, iso(t - HOUR), null, "bry", {                      // gap 90.64h → 90.6; open 3h, not breaching
      cap_at: iso(t - HOUR - 326_304_000), cap_head: "cap-final", inbound_after_cap_at: iso(t - HOUR),
    }));
    const res = await h.api("GET", "/api/sla?days=7", { cookie: adminCookie });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/NaN|Infinity/);
    const body = JSON.parse(text) as SlaResult;
    expect(sweep(body)).toEqual([]);
    expect(body.overall).toMatchObject({ inbound: 4, answered: 2, p50_hours: 1.2, p90_hours: 4.3, breaching: 2 });
    expect(body.breaches.find((b) => b.deal_id === 22)?.latency_hours).toBe(4.3);
    expect(body.cap_locked[0]).toMatchObject({ deal_id: 24, gap_hours: 90.6 });
  });
});
