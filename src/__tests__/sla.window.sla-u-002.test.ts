// SLA-U-002 — Window on first_inbound_at: inclusive lower bound, older and
// future rows excluded, 7 vs 14 differ. Independent QA test
// against 12f7a30. Pure computeSla() plus one handleSla() case for the
// window echo (computeSla itself returns no window field).
import { describe, expect, it } from "vitest";
import { computeSla, handleSla } from "../sla";
import type { Env, SdrAcDealRollup, SdrUser } from "../types";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const now = new Date("2026-10-02T12:00:00.000Z");
const iso = (offsetMs: number): string => new Date(now.getTime() + offsetMs).toISOString();
const FROM_7 = "2026-09-25T12:00:00.000Z";
const FROM_14 = "2026-09-18T12:00:00.000Z";

const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
];

function row(
  n: number, inbound: string | null, reply: string | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {},
): SdrAcDealRollup {
  return {
    deal_id: n, lane, lane_source: "pipeline", campaign: null,
    first_inbound_at: inbound, first_inbound_head: inbound ? "inbound" : null,
    first_reply_at: reply, first_reply_head: reply ? "reply head" : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: inbound ?? iso(0), ...extra,
  };
}

const breachIds = (r: ReturnType<typeof computeSla>) => r.breaches.map((b) => b.deal_id).sort((a, b) => a - b);

describe("SLA-U-002 window on first_inbound_at", () => {
  it("SLA-U-002a: the window bounds are now − days·24h and now, to the millisecond", () => {
    expect(iso(-7 * DAY)).toBe(FROM_7);
    expect(iso(-14 * DAY)).toBe(FROM_14);
  });

  it("SLA-U-002b: lower bound is inclusive — exactly at the bound counts, 1 ms older does not", () => {
    const rows = [
      row(201, iso(-7 * DAY), null),                 // exactly now − 7d (ms precision)  → in
      row(202, iso(-7 * DAY - 1), null),             // 1 ms older                        → out
      row(203, "2026-09-25T12:00:00Z", null),        // same instant, indexer format      → in
      row(204, iso(-7 * DAY + 1), null),             // 1 ms inside                       → in
      row(205, iso(-7 * DAY - 1000), null),          // 1 s older                         → out
    ];
    const r = computeSla(rows, lanes, now, 7);
    expect(r.overall).toMatchObject({ inbound: 3, answered: 0, unanswered: 3, breaching: 3 });
    expect(breachIds(r)).toEqual([201, 203, 204]);
    const atBound = r.breaches.find((b) => b.deal_id === 201)!;
    expect(atBound.inbound_at).toBe(FROM_7);
    expect(atBound.open_hours).toBe(168);
  });

  it("SLA-U-002c: upper bound is now inclusive — rows with first_inbound_at in the future are excluded", () => {
    const laneKeys = [
      { key: "l_now", label: "now" }, { key: "l_plus1ms", label: "+1ms" },
      { key: "l_plus1d", label: "+1d" }, { key: "l_minus1ms", label: "-1ms" },
    ];
    const rows = [
      row(301, iso(0), null, "l_now"),             // exactly now  → in
      row(302, iso(1), null, "l_plus1ms"),         // 1 ms ahead   → out
      row(303, iso(DAY), null, "l_plus1d"),        // tomorrow     → out
      row(304, iso(-1), null, "l_minus1ms"),       // 1 ms ago     → in
    ];
    const r = computeSla(rows, laneKeys, now, 7);
    expect(r.overall).toMatchObject({ inbound: 2, unanswered: 2, breaching: 0 });
    const byLane = Object.fromEntries(r.lanes.map((l) => [l.lane, l.inbound]));
    expect(byLane).toEqual({ l_now: 1, l_plus1ms: 0, l_plus1d: 0, l_minus1ms: 1, unmapped: 0 });
    expect(r.breaches).toEqual([]);
  });

  it("SLA-U-002d: the window is keyed on first_inbound_at, never on the reply time", () => {
    const rows = [
      // inbound 1h before the 7-day bound, reply inside the window → OUT at 7d
      row(101, iso(-7 * DAY - HOUR), iso(-7 * DAY + 6 * HOUR)),   // 7h latency → breach once admitted
      // inbound inside the window, reply after `now` → IN (answered; latency counted)
      row(102, iso(-7 * DAY + HOUR), iso(HOUR)),
      // inbound inside, unanswered → IN
      row(103, iso(-HOUR), null),
    ];
    const r7 = computeSla(rows, lanes, now, 7);
    expect(r7.overall).toMatchObject({ inbound: 2, answered: 1, unanswered: 1 });
    expect(breachIds(r7)).toEqual([102]);
    expect(r7.breaches[0]).toMatchObject({ deal_id: 102, latency_hours: 168 });
    // widening to 14 days admits deal 101 by its inbound time
    const r14 = computeSla(rows, lanes, now, 14);
    expect(r14.overall).toMatchObject({ inbound: 3, answered: 2, unanswered: 1 });
    expect(breachIds(r14)).toEqual([101, 102]);
  });

  it("SLA-U-002e: rows with no / blank / unparsable first_inbound_at are excluded everywhere", () => {
    const rows = [
      row(401, null, iso(-HOUR), "plqi", {
        cap_at: iso(-2 * DAY), cap_head: "cap-final", inbound_after_cap_at: iso(-DAY),
      }),
      row(402, "", iso(-HOUR), "plqi"),
      row(403, "yesterday", iso(-HOUR), "plqi"),
      row(404, iso(-DAY), iso(-DAY + HOUR / 2)),   // control row
    ];
    const r = computeSla(rows, lanes, now, 7);
    expect(r.overall).toMatchObject({ inbound: 1, answered: 1, unanswered: 0, breaching: 0 });
    expect(r.lanes.find((l) => l.lane === "plqi")).toMatchObject({ inbound: 0, answered: 0, unanswered: 0 });
    expect(r.breaches).toEqual([]);
    expect(r.cap_locked).toEqual([]);
    expect(computeSla(rows, lanes, now, 14).overall.inbound).toBe(1);
  });

  it("SLA-U-002f: days=7 and days=14 select different sets; 7-day set is a strict subset of the 14-day set", () => {
    const rows = [
      row(501, iso(-3 * DAY), null),
      row(502, iso(-10 * DAY), null),
      row(503, iso(-14 * DAY + HOUR), null),
      row(504, iso(-14 * DAY), null),        // exactly at the 14-day bound → in at 14 only
      row(505, iso(-14 * DAY - 1), null),    // 1 ms older than the 14-day bound → out
      row(506, iso(-20 * DAY), null),
    ];
    const r7 = computeSla(rows, lanes, now, 7);
    const r14 = computeSla(rows, lanes, now, 14);
    expect(breachIds(r7)).toEqual([501]);
    expect(breachIds(r14)).toEqual([501, 502, 503, 504]);
    expect(r7.overall.inbound).toBe(1);
    expect(r14.overall.inbound).toBe(4);
    expect(r7).not.toEqual(r14);
    for (const id of breachIds(r7)) expect(breachIds(r14)).toContain(id);
    expect(r14.breaches.find((b) => b.deal_id === 504)!.inbound_at).toBe(FROM_14);
  });

  it("SLA-U-002g: computeSla returns no window field; handleSla echoes window.from/to from the clock", async () => {
    expect("window" in computeSla([], lanes, now, 7)).toBe(false);

    const calls: { sql: string; params: unknown[] }[] = [];
    const rollups = [
      row(601, iso(-DAY), null),
      row(602, iso(-20 * DAY), null),   // outside both windows; the fake D1 does NOT filter
    ];
    const fakeDb = {
      prepare(sql: string) {
        const stmt = {
          params: [] as unknown[],
          bind(...p: unknown[]) { stmt.params = p; return stmt; },
          async all() {
            calls.push({ sql, params: stmt.params });
            if (sql.includes("sdr_ac_deal_rollup")) return { results: rollups };
            if (sql.includes("sdr_lanes")) return { results: lanes };
            return { results: [{ name: "ac_notes", status: "caught_up", seed_day: "2026-09-01",
              last_add_time: "2026-10-02T11:50:00Z" }] };
          },
        };
        return stmt;
      },
    };
    const env = { DB: fakeDb } as unknown as Env;
    const admin = { role: "admin" } as unknown as SdrUser;

    for (const days of [7, 14] as const) {
      calls.length = 0;
      const res = await handleSla(env, admin, new URL(`https://x/api/sla?days=${days}`), now);
      expect(res.status).toBe(200);
      const body = await res.json() as { ok: boolean; days: number; window: { from: string; to: string };
        overall: { inbound: number } };
      const from = days === 7 ? FROM_7 : FROM_14;
      expect(body.ok).toBe(true);
      expect(body.days).toBe(days);
      expect(body.window).toEqual({ from, to: "2026-10-02T12:00:00.000Z" });
      const rollupCall = calls.find((c) => c.sql.includes("sdr_ac_deal_rollup"))!;
      expect(rollupCall.sql).toMatch(/first_inbound_at >= \? AND first_inbound_at <= \?/);
      expect(rollupCall.params).toEqual([from, "2026-10-02T12:00:00.000Z"]);
      // computeSla re-applies the window even when the store did not filter
      expect(body.overall.inbound).toBe(1);
    }
  });
});
