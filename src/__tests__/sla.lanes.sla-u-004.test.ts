// SLA-U-004 — Per-lane buckets sum to overall; every active lane plus 'unmapped'
// always present. Independent QA test against src/sla.ts computeSla
// at 12f7a30. Pure: no Miniflare. Percentile rule (SLA-U-001), window (SLA-U-002)
// and breach rule (SLA-U-003) are used only as carriers; what is asserted here is
// the lane split: shape, order, sums, per-lane independence, null percentiles,
// inactive/unknown/NULL lane handling.
import { describe, expect, it } from "vitest";
import { computeSla } from "../sla";
import type { SlaBucket } from "../sla";
import type { SdrAcDealRollup } from "../types";
import { UNMAPPED_LANE } from "../types";

const T = new Date("2026-10-02T12:00:00Z");
const H = 3_600_000;
const D = 86_400_000;

/** The six active lanes in sort_order as seeded by migrations/0011 (handleSla
 *  passes `SELECT key, label FROM sdr_lanes WHERE active = 1 ORDER BY sort_order`). */
const LANES = [
  { key: "westi", label: "Westi" },
  { key: "saleout", label: "Saleout" },
  { key: "salein", label: "Salein" },
  { key: "plqi", label: "plqi" },
  { key: "inlu", label: "Inlu" },
  { key: "bry", label: "Bry" },
];
const ORDER = ["westi", "saleout", "salein", "plqi", "inlu", "bry", UNMAPPED_LANE];
const COUNTS = ["inbound", "answered", "unanswered", "breaching"] as const;

/** Indexer format: YYYY-MM-DDTHH:MM:SSZ (no ms). */
function iso(ms: number): string { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); }

function row(deal_id: number, lane: string, inboundMs: number, latencyH: number | null,
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  const inbound = iso(inboundMs);
  const reply = latencyH === null ? null : iso(inboundMs + latencyH * H);
  return {
    deal_id, lane, lane_source: lane === UNMAPPED_LANE ? "unmapped" : "pipeline", campaign: null,
    first_inbound_at: inbound, first_inbound_head: "Initial inbound reply",
    first_reply_at: reply, first_reply_head: reply ? "Reply sent" : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: inbound, ...extra,
  };
}

/** Independent nearest-rank reference, rounded to 0.1h (spec §10.2). */
function nr(values: number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.ceil(q * s.length) - 1] * 10) / 10;
}
function sum(lanes: SlaBucket[], k: typeof COUNTS[number]): number {
  return lanes.reduce((acc, b) => acc + b[k], 0);
}
function blank(lane: string, label: string): SlaBucket {
  return { lane, label, inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null };
}

/** Seed S1 from test-coverage-reply-sla.md (eleven rollup rows relative to T). */
function seedS1(): SdrAcDealRollup[] {
  const t = T.getTime();
  return [
    row(9001, "westi", t - 2 * D, 0.2),
    row(9002, "westi", t - 3 * D, 0.5),
    row(9003, "westi", t - 5 * D, 1.1),
    row(9004, "westi", t - 1 * D, 6.0),
    row(9005, "plqi", t - 9 * H, null),
    row(9006, "plqi", t - 4 * D, 0.4),
    row(9007, UNMAPPED_LANE, t - 6 * D, 5.0, { pd_pipeline_id: 73 }),
    row(9008, "saleout", t - 12 * D, 0.3, {
      cap_at: iso(t - 10 * D), cap_head: "FU#5 cap-final sent",
      inbound_after_cap_at: iso(t - 10 * D + 90.6 * H),
      reply_after_cap_at: iso(t - 10 * D + 92.6 * H), reply_after_cap_head: "Scenario E reply",
    }),
    row(9009, "bry", t - 10 * D, 0.7),
    row(9010, "inlu", t - 2 * H, null),
    row(9011, "inlu", t - 8 * D, 4.0),
  ];
}

describe("SLA-U-004 computeSla per-lane split", () => {
  it("SLA-U-004a: zero rollup rows -> six active lanes in sort_order plus 'unmapped' last, all zero, null percentiles (both windows)", () => {
    for (const days of [7, 14] as const) {
      const r = computeSla([], LANES, T, days);
      expect(r.lanes.map((b) => b.lane)).toEqual(ORDER);
      expect(r.lanes).toEqual([
        ...LANES.map((l) => blank(l.key, l.label)),
        blank(UNMAPPED_LANE, "Unmapped"),
      ]);
      expect(r.overall).toEqual({ inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null });
      // overall carries no lane/label keys
      expect(Object.keys(r.overall).sort()).toEqual(["answered", "breach_percent", "breaching", "inbound", "p50_hours", "p90_hours", "unanswered"]);
      expect(r.breaches).toEqual([]);
      expect(r.cap_locked).toEqual([]);
    }
  });

  it("SLA-U-004b: Seed S1 at 14 days — per-lane counts sum exactly to overall and match the matrix", () => {
    const r = computeSla(seedS1(), LANES, T, 14);
    expect(r.lanes.map((b) => b.lane)).toEqual(ORDER);
    expect(r.overall).toEqual({ inbound: 11, answered: 9, unanswered: 2, p50_hours: 0.7, p90_hours: 6.0, breaching: 3, breach_percent: 33.3 });
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
    const by = new Map(r.lanes.map((b) => [b.lane, b]));
    expect(by.get("westi")).toEqual({ lane: "westi", label: "Westi", inbound: 4, answered: 4, unanswered: 0, p50_hours: 0.5, p90_hours: 6.0, breaching: 1, breach_percent: 25 });
    expect(by.get("saleout")).toEqual({ lane: "saleout", label: "Saleout", inbound: 1, answered: 1, unanswered: 0, p50_hours: 0.3, p90_hours: 0.3, breaching: 0, breach_percent: 0 });
    expect(by.get("salein")).toEqual(blank("salein", "Salein")); // EC-013: lane with zero rows is present with zeros
    expect(by.get("plqi")).toEqual({ lane: "plqi", label: "plqi", inbound: 2, answered: 1, unanswered: 1, p50_hours: 0.4, p90_hours: 0.4, breaching: 1, breach_percent: 100 });
    expect(by.get("inlu")).toEqual({ lane: "inlu", label: "Inlu", inbound: 2, answered: 1, unanswered: 1, p50_hours: 4.0, p90_hours: 4.0, breaching: 0, breach_percent: 0 });
    expect(by.get("bry")).toEqual({ lane: "bry", label: "Bry", inbound: 1, answered: 1, unanswered: 0, p50_hours: 0.7, p90_hours: 0.7, breaching: 0, breach_percent: 0 });
    expect(by.get(UNMAPPED_LANE)).toEqual({ lane: "unmapped", label: "Unmapped", inbound: 1, answered: 1, unanswered: 0, p50_hours: 5.0, p90_hours: 5.0, breaching: 1, breach_percent: 100 });
    // EC-014: the unmapped bucket is the last entry and carries the fixed label
    expect(r.lanes[r.lanes.length - 1]).toMatchObject({ lane: UNMAPPED_LANE, label: "Unmapped" });
  });

  it("SLA-U-004c: Seed S1 at 7 days — same seven buckets, sums still exact, 14-only lanes drop to zero with null percentiles", () => {
    const r = computeSla(seedS1(), LANES, T, 7);
    expect(r.lanes.map((b) => b.lane)).toEqual(ORDER);
    expect(r.overall).toEqual({ inbound: 8, answered: 6, unanswered: 2, p50_hours: 0.5, p90_hours: 6.0, breaching: 3, breach_percent: 50 });
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
    const by = new Map(r.lanes.map((b) => [b.lane, b]));
    expect(by.get("westi")).toMatchObject({ inbound: 4, answered: 4, unanswered: 0, p50_hours: 0.5, p90_hours: 6.0, breaching: 1, breach_percent: 25 });
    expect(by.get("saleout")).toEqual(blank("saleout", "Saleout")); // 9008 is 14-day only
    expect(by.get("salein")).toEqual(blank("salein", "Salein"));
    expect(by.get("bry")).toEqual(blank("bry", "Bry"));             // 9009 is 14-day only
    expect(by.get("plqi")).toMatchObject({ inbound: 2, answered: 1, unanswered: 1, p50_hours: 0.4, p90_hours: 0.4, breaching: 1, breach_percent: 100 });
    // inlu: 9011 (the only answered inlu row) is 14-day only -> rows but no answered rows -> null percentiles
    expect(by.get("inlu")).toEqual({ lane: "inlu", label: "Inlu", inbound: 1, answered: 0, unanswered: 1, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null });
    expect(by.get(UNMAPPED_LANE)).toMatchObject({ inbound: 1, answered: 1, unanswered: 0, p50_hours: 5.0, p90_hours: 5.0, breaching: 1, breach_percent: 100 });
  });

  it("SLA-U-004d: percentiles are computed per lane over that lane's own latencies, not taken from the overall", () => {
    const t = T.getTime();
    const westi = [1, 2, 3];       // p50 2.0, p90 3.0
    const plqi = [7, 8, 9];        // p50 8.0, p90 9.0
    const bry = [20];              // p50 = p90 = 20.0
    const rows = [
      ...westi.map((l, i) => row(100 + i, "westi", t - 1 * D - i * H, l)),
      ...plqi.map((l, i) => row(200 + i, "plqi", t - 2 * D - i * H, l)),
      ...bry.map((l, i) => row(300 + i, "bry", t - 3 * D - i * H, l)),
    ];
    const r = computeSla(rows, LANES, T, 7);
    const by = new Map(r.lanes.map((b) => [b.lane, b]));
    const all = [...westi, ...plqi, ...bry];
    expect(r.overall).toMatchObject({ answered: 7, p50_hours: nr(all, 0.5), p90_hours: nr(all, 0.9) });
    expect(r.overall.p50_hours).toBe(7);
    expect(r.overall.p90_hours).toBe(20);
    expect(by.get("westi")).toMatchObject({ answered: 3, p50_hours: nr(westi, 0.5), p90_hours: nr(westi, 0.9) });
    expect(by.get("plqi")).toMatchObject({ answered: 3, p50_hours: nr(plqi, 0.5), p90_hours: nr(plqi, 0.9) });
    expect(by.get("bry")).toMatchObject({ answered: 1, p50_hours: 20, p90_hours: 20 });
    // each populated lane differs from the overall on at least p50 — a lane cannot be "overall copied"
    expect(by.get("westi")!.p50_hours).toBe(2);
    expect(by.get("plqi")!.p50_hours).toBe(8);
    expect(by.get("westi")!.p90_hours).toBe(3);
    expect(by.get("plqi")!.p90_hours).toBe(9);
    for (const key of ["westi", "plqi", "bry"]) {
      expect(by.get(key)!.p50_hours).not.toBe(r.overall.p50_hours);
    }
    // lanes with no answered rows stay null even though the overall has percentiles
    for (const key of ["saleout", "salein", "inlu", UNMAPPED_LANE]) {
      expect(by.get(key)).toMatchObject({ answered: 0, p50_hours: null, p90_hours: null });
    }
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
  });

  it("SLA-U-004e: a lane with rows but no answered rows has null (not 0 / NaN) percentiles, counts intact", () => {
    const t = T.getTime();
    const rows = [
      row(1, "plqi", t - 9 * H, null),          // unanswered, open 9h -> breaching
      row(2, "plqi", t - 2 * H, null),          // unanswered, open 2h
      row(3, "westi", t - 1 * D, 0.5),          // answered elsewhere so the overall HAS percentiles
    ];
    const r = computeSla(rows, LANES, T, 7);
    const plqi = r.lanes.find((b) => b.lane === "plqi")!;
    expect(plqi).toEqual({ lane: "plqi", label: "plqi", inbound: 2, answered: 0, unanswered: 2, p50_hours: null, p90_hours: null, breaching: 1, breach_percent: null });
    expect(plqi.p50_hours).toBeNull();
    expect(plqi.p90_hours).toBeNull();
    expect(r.overall).toMatchObject({ inbound: 3, answered: 1, unanswered: 2, p50_hours: 0.5, p90_hours: 0.5, breaching: 1, breach_percent: 100 });
    for (const b of r.lanes) {
      expect(Number.isNaN(b.p50_hours as number)).toBe(false);
      expect(Number.isNaN(b.p90_hours as number)).toBe(false);
    }
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
  });

  it("SLA-U-004f: an inactive lane is not listed — computeSla emits exactly the lanes it is handed (handleSla passes active = 1) plus 'unmapped'", () => {
    const active = LANES.filter((l) => l.key !== "salein"); // salein set active = 0
    const t = T.getTime();
    const rows = [row(1, "westi", t - 1 * D, 0.5), row(2, "plqi", t - 2 * D, null)];
    const r = computeSla(rows, active, T, 14);
    expect(r.lanes.map((b) => b.lane)).toEqual(["westi", "saleout", "plqi", "inlu", "bry", UNMAPPED_LANE]);
    expect(r.lanes.some((b) => b.lane === "salein")).toBe(false);
    expect(r.lanes).toHaveLength(6);
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
  });

  it("SLA-U-004g: lane order is the caller's order (sort_order), never re-sorted; 'unmapped' is appended last regardless", () => {
    const reversed = [...LANES].reverse();
    const r = computeSla(seedS1(), reversed, T, 14);
    expect(r.lanes.map((b) => b.lane)).toEqual([...reversed.map((l) => l.key), UNMAPPED_LANE]);
    expect(r.lanes.map((b) => b.label)).toEqual([...reversed.map((l) => l.label), "Unmapped"]);
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
  });

  it("SLA-U-004h: EC-015 — legacy NULL or '' lane on a rollup row folds into 'unmapped'; no null/undefined bucket, sums hold", () => {
    const t = T.getTime();
    const rows = [
      row(1, null as unknown as string, t - 1 * D, 0.5),
      row(2, "", t - 2 * D, null),            // open 48h -> breaching, unanswered
      row(3, UNMAPPED_LANE, t - 3 * D, 6.0),  // explicit unmapped, breaching (answered > 4h)
      row(4, "westi", t - 4 * D, 0.2),
    ];
    const r = computeSla(rows, LANES, T, 7);
    expect(r.lanes.map((b) => b.lane)).toEqual(ORDER);
    expect(r.lanes.every((b) => typeof b.lane === "string" && b.lane.length > 0)).toBe(true);
    const un = r.lanes[r.lanes.length - 1];
    expect(un).toEqual({ lane: "unmapped", label: "Unmapped", inbound: 3, answered: 2, unanswered: 1, p50_hours: 0.5, p90_hours: 6.0, breaching: 2, breach_percent: 100 });
    expect(r.overall).toMatchObject({ inbound: 4, answered: 3, unanswered: 1, breaching: 2, breach_percent: 66.7 });
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
    // breach rows for the NULL/'' lanes are labelled 'unmapped' too
    expect(r.breaches.map((b) => b.lane)).toEqual(["unmapped", "unmapped"]);
  });

  it("SLA-U-004i: an active 'unmapped' row in sdr_lanes is not emitted twice — exactly one unmapped bucket, last", () => {
    const withUnmapped = [...LANES, { key: UNMAPPED_LANE, label: "Custom label" }];
    const r = computeSla(seedS1(), withUnmapped, T, 14);
    expect(r.lanes.filter((b) => b.lane === UNMAPPED_LANE)).toHaveLength(1);
    expect(r.lanes[r.lanes.length - 1]).toMatchObject({ lane: UNMAPPED_LANE, label: "Unmapped", inbound: 1 });
    expect(r.lanes).toHaveLength(7);
    for (const k of COUNTS) expect(sum(r.lanes, k), k).toBe(r.overall[k]);
  });

  it("SLA-U-004j: 240 generated rows across all lanes incl. out-of-window — every lane bucket equals an independent per-lane computation and sums are exact at 7 and 14 days", () => {
    // deterministic LCG so the fixture is reproducible
    let s = 20261002 >>> 0;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
    const keys = [...LANES.map((l) => l.key), UNMAPPED_LANE];
    const t = T.getTime();
    const rows: SdrAcDealRollup[] = [];
    for (let i = 0; i < 240; i++) {
      const lane = keys[Math.floor(rnd() * keys.length)];
      const inbound = t - Math.floor(rnd() * 16.5 * D) + Math.floor(rnd() * 0.5 * D); // ~[-16.5d, +0.5d]
      const answered = rnd() < 0.7;
      const latency = answered ? Math.round((0.05 + rnd() * 12) * 60) / 60 : null; // whole minutes
      rows.push(row(1000 + i, lane, inbound, latency));
    }
    for (const days of [7, 14] as const) {
      const r = computeSla(rows, LANES, T, days);
      expect(r.lanes.map((b) => b.lane)).toEqual(ORDER);
      for (const k of COUNTS) expect(sum(r.lanes, k), `${k}@${days}`).toBe(r.overall[k]);
      const from = t - days * D;
      const inWindow = rows.filter((x) => { const m = Date.parse(x.first_inbound_at!); return m >= from && m <= t; });
      expect(r.overall.inbound).toBe(inWindow.length);
      expect(inWindow.length).toBeGreaterThan(50);
      expect(inWindow.length).toBeLessThan(rows.length); // some rows really are outside the window
      for (const b of r.lanes) {
        const mine = inWindow.filter((x) => (x.lane || UNMAPPED_LANE) === b.lane);
        const lat = mine
          .filter((x) => x.first_reply_at && Date.parse(x.first_reply_at) > Date.parse(x.first_inbound_at!))
          .map((x) => (Date.parse(x.first_reply_at!) - Date.parse(x.first_inbound_at!)) / H);
        expect(mine.length, `${b.lane} rows`).toBeGreaterThan(0);
        expect(b.inbound, `${b.lane} inbound@${days}`).toBe(mine.length);
        expect(b.answered, `${b.lane} answered@${days}`).toBe(lat.length);
        expect(b.unanswered, `${b.lane} unanswered@${days}`).toBe(mine.length - lat.length);
        expect(b.p50_hours, `${b.lane} p50@${days}`).toBe(nr(lat, 0.5));
        expect(b.p90_hours, `${b.lane} p90@${days}`).toBe(nr(lat, 0.9));
      }
    }
  });

  it("SLA-U-004k / F29: a rollup lane string that is not an active key folds into 'unmapped' -- lanes[] sums to overall, breaches name 'unmapped'", () => {
    const active = LANES.filter((l) => l.key !== "salein"); // salein deactivated after rows were attributed
    const t = T.getTime();
    const rows = [
      row(1, "westi", t - 1 * D, 0.5),
      row(2, "salein", t - 2 * D, 0.5),      // inactive lane key still on a rollup row
      row(3, "bigshelf", t - 3 * D, 6.0),    // unknown lane string (breaching, answered > 4h)
    ];
    const r = computeSla(rows, active, T, 7);
    expect(r.lanes.map((b) => b.lane)).toEqual(["westi", "saleout", "plqi", "inlu", "bry", UNMAPPED_LANE]);
    expect(r.lanes[r.lanes.length - 1]).toMatchObject({ lane: UNMAPPED_LANE, inbound: 2, answered: 2, breaching: 1, breach_percent: 50 });
    expect(r.overall).toMatchObject({ inbound: 3, answered: 3, unanswered: 0, breaching: 1, breach_percent: 33.3 });
    for (const k of ["inbound", "answered", "unanswered", "breaching"] as const) expect(sum(r.lanes, k)).toBe(r.overall[k]);
    expect(r.breaches.map((b) => [b.deal_id, b.lane])).toEqual([[3, UNMAPPED_LANE]]);
  });
});

describe("F28: breach_percent = breaching / answered, capped at 100", () => {
  it("F28: 1 answered within target + 2 open breaches -> raw 200% is reported as 100; nothing answered -> null", () => {
    const t = T.getTime();
    const r = computeSla([
      row(1, "westi", t - 1 * D, 0.5),
      row(2, "westi", t - 2 * D, null),
      row(3, "westi", t - 3 * D, null),
      row(4, "plqi", t - 1 * D, null),
    ], LANES, T, 7);
    expect(r.lanes.find((b) => b.lane === "westi")).toMatchObject({ answered: 1, breaching: 2, breach_percent: 100 });
    expect(r.lanes.find((b) => b.lane === "plqi")).toMatchObject({ answered: 0, breaching: 1, breach_percent: null });
    expect(r.overall).toMatchObject({ answered: 1, breaching: 3, breach_percent: 100 });
  });
});
