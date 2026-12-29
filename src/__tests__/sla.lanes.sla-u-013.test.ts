// SLA-U-013 -- Lane split END TO END: the real cron dispatch
// (h.tick(AUDIT_CRON)) indexes one inbound + reply pair per Pipedrive
// pipeline, GET /deals/{id} (helpers/acstub.ts) answers each pipeline id,
// lookupDealPipelines re-attributes the rollup, and GET /api/sla as admin
// shows every pair in exactly its lane bucket: 12 westi, 37 inlu, 45 bry,
// 59 plqi, 63 saleout, 66 salein; 73 and an unknown pipeline -> unmapped
// (clarifications decision 1). Two deals sit past the 25/run lookup cap and
// move lanes on the next tick with their timestamps intact; lanes[] order is
// sdr_lanes.sort_order with Unmapped last; lane sums equal overall.
//
// Every main deal's "Campaign:" line points at a DIFFERENT lane than its
// pipeline, so a bucket can only be right when the pipeline answer won.
// Pipedrive is never reached (acstub by origin); the token is fake.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIT_CRON, ACNOTES_DEAL_LOOKUPS_PER_RUN } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { dealsCalls, envelope, notesCalls, paging, rawDeal, rawNote, stubPipedrive, type AcCall } from "./helpers/acstub";

const TEST_ID = "SLA-U-013";
const EVIDENCE = process.env.SLA_U_013_EVIDENCE ?? "";
function evidence(name: string, data: unknown): void {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), JSON.stringify(data, null, 2) + "\n");
}

const HOUR = 3_600_000;
const MIN = 60_000;
/** One clock for the whole file; stamps are minute-aligned so every latency is exact. */
const NOW = Math.floor(Date.now() / MIN) * MIN;
/** v1's "YYYY-MM-DD HH:MM:SS" (UTC), what /notes serialises. */
const v1 = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
/** What the indexer stores for that stamp. */
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";
const inbound = (campaign: string, body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
const REPLY = "<p>Reply sent to prospect</p>";

/** Expected lane order from the 0011/0015 seeds, by sort_order. */
const SEEDED_ORDER = ["westi", "saleout", "salein", "plqi", "inlu", "bry"];

interface Pair {
  deal: number;
  pipeline: number;
  /** The lane the lookup must land it in. */
  lane: string;
  /** A campaign whose rule points ELSEWHERE (or nowhere). */
  campaign: string;
  /** Lane the campaign rule gives before the lookup lands (null = no rule -> unmapped). */
  campaignLane: string | null;
  inboundAt: number;
  replyAt: number;
}

// The eight main pairs, inbound 6 h ago (5 min apart), reply latency 0.5..5 h.
const MAIN: Pair[] = [
  { deal: 930012, pipeline: 12, lane: "westi", campaign: "PLQ Outbound NV", campaignLane: "plqi", inboundAt: NOW - 6 * HOUR, replyAt: NOW - 6 * HOUR + 30 * MIN },
  { deal: 930037, pipeline: 37, lane: "inlu", campaign: "Westpeak Wordpress", campaignLane: "westi", inboundAt: NOW - 6 * HOUR + 5 * MIN, replyAt: NOW - 6 * HOUR + 5 * MIN + 60 * MIN },
  { deal: 930045, pipeline: 45, lane: "bry", campaign: "SC v17 WS-2", campaignLane: "saleout", inboundAt: NOW - 6 * HOUR + 10 * MIN, replyAt: NOW - 6 * HOUR + 10 * MIN + 90 * MIN },
  { deal: 930059, pipeline: 59, lane: "plqi", campaign: "Bryt eComm", campaignLane: "bry", inboundAt: NOW - 6 * HOUR + 15 * MIN, replyAt: NOW - 6 * HOUR + 15 * MIN + 120 * MIN },
  { deal: 930063, pipeline: 63, lane: "saleout", campaign: "Inlume Discover Ways", campaignLane: "inlu", inboundAt: NOW - 6 * HOUR + 20 * MIN, replyAt: NOW - 6 * HOUR + 20 * MIN + 150 * MIN },
  { deal: 930066, pipeline: 66, lane: "salein", campaign: "Wayback eComm", campaignLane: "westi", inboundAt: NOW - 6 * HOUR + 25 * MIN, replyAt: NOW - 6 * HOUR + 25 * MIN + 180 * MIN },
  // 73 (BigShelf): a KNOWN pipeline no lane claims -> unmapped, final. Latency 5 h -> a breach.
  { deal: 930073, pipeline: 73, lane: "unmapped", campaign: "Westpeak Ecomm", campaignLane: "westi", inboundAt: NOW - 6 * HOUR + 30 * MIN, replyAt: NOW - 6 * HOUR + 30 * MIN + 300 * MIN },
  // 999: a pipeline nobody has heard of -> unmapped too.
  { deal: 930999, pipeline: 999, lane: "unmapped", campaign: "PLQ New B2B mix", campaignLane: "plqi", inboundAt: NOW - 6 * HOUR + 35 * MIN, replyAt: NOW - 6 * HOUR + 35 * MIN + 210 * MIN },
];
// The two DEFERRED pairs: the OLDEST inbound, so the 25/run cap leaves them for tick 2.
const DEFERRED: Pair[] = [
  // campaign rule -> bry until the lookup says 12 -> westi
  { deal: 940001, pipeline: 12, lane: "westi", campaign: "Bryt eComm", campaignLane: "bry", inboundAt: NOW - 20 * HOUR, replyAt: NOW - 20 * HOUR + 12 * MIN },
  // no rule -> unmapped until the lookup says 37 -> inlu
  { deal: 940002, pipeline: 37, lane: "inlu", campaign: "Gmail inbound", campaignLane: null, inboundAt: NOW - 19 * HOUR, replyAt: NOW - 19 * HOUR + 24 * MIN },
];
// The contract's cap (JETHATCH.md "<= 25 deal lookups" per tick). Pinned as a literal, NOT read
// from types.ts, so a raised cap fails this suite instead of being absorbed by it.
const LOOKUP_CAP = 25;
// Filler: the NEWEST inbound deals (no reply), pipeline 63, enough to fill the cap with MAIN.
const FILLER_COUNT = LOOKUP_CAP - MAIN.length; // 17
const FILLER = Array.from({ length: FILLER_COUNT }, (_, i) => ({
  deal: 950001 + i, pipeline: 63, lane: "saleout", inboundAt: NOW - 60 * MIN + i * MIN,
}));
const ALL_PAIRS = [...MAIN, ...DEFERRED];
const PIPELINE_OF = new Map<number, number>([...ALL_PAIRS, ...FILLER].map((p) => [p.deal, p.pipeline]));

function page(): Record<string, unknown>[] {
  let id = 500_000;
  const rows: Record<string, unknown>[] = [];
  for (const p of ALL_PAIRS) {
    rows.push(rawNote(++id, { deal_id: p.deal, add_time: v1(p.inboundAt), content: inbound(p.campaign, "Tell me more") }));
    rows.push(rawNote(++id, { deal_id: p.deal, add_time: v1(p.replyAt), content: REPLY }));
  }
  for (const f of FILLER) {
    rows.push(rawNote(++id, { deal_id: f.deal, add_time: v1(f.inboundAt), content: inbound("Gmail inbound", "Tell me more") }));
  }
  // Served newest-first on purpose: the indexer sorts by add_time.
  return rows.reverse();
}

const hours = (p: Pair) => Math.round(((p.replyAt - p.inboundAt) / HOUR) * 10) / 10;
function percentile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.ceil(q * s.length) - 1] * 10) / 10;
}
/** The bucket every lane must show given which deals sit in it right now. */
function expectBucket(lane: string, answered: Pair[], unansweredCount: number) {
  const lat = answered.map(hours);
  return {
    lane,
    inbound: answered.length + unansweredCount,
    answered: answered.length,
    unanswered: unansweredCount,
    p50_hours: percentile(lat, 0.5),
    p90_hours: percentile(lat, 0.9),
    breaching: lat.filter((x) => x > 4).length, // filler is open ~1 h: never breaching
  };
}

interface Bucket { lane: string; label: string; inbound: number; answered: number; unanswered: number; p50_hours: number | null; p90_hours: number | null; breaching: number }
interface SlaBody { ok: boolean; days: number; complete: boolean; indexed_to: string | null; overall: Omit<Bucket, "lane" | "label">; lanes: Bucket[]; breaches: { deal_id: number; lane: string; inbound_at: string; first_reply_at: string | null; latency_hours: number | null }[]; cap_locked: unknown[] }

let h: AuthHarness;
let cookie: string;
let printed: string[];

const rollup = (dealId: number) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
const noteLanes = async (dealId: number) =>
  (await h.env.DB.prepare("SELECT lane FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time").bind(dealId).all<{ lane: string }>()).results.map((r) => r.lane);
const laneOrder = async () =>
  (await h.env.DB.prepare("SELECT key FROM sdr_lanes WHERE active = 1 ORDER BY sort_order").all<{ key: string }>()).results.map((r) => r.key);

async function getSla(days: 7 | 14): Promise<SlaBody> {
  const res = await h.api("GET", `/api/sla?days=${days}`, { cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as SlaBody;
}

/** Sums over lanes[] equal overall for every count (the test's last invariant). */
function expectSumsEqualOverall(body: SlaBody): void {
  const sum = (k: "inbound" | "answered" | "unanswered" | "breaching") => body.lanes.reduce((n, l) => n + l[k], 0);
  expect({ inbound: sum("inbound"), answered: sum("answered"), unanswered: sum("unanswered"), breaching: sum("breaching") })
    .toEqual({ inbound: body.overall.inbound, answered: body.overall.answered, unanswered: body.overall.unanswered, breaching: body.overall.breaching });
}

beforeEach(async () => {
  h = await createAuthHarness();
  // createAuthHarness() builds the Env WITHOUT a Pipedrive token (drains fail closed); the
  // audit tick needs one to run at all. Fake: acstub answers every pipedrive.com request.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  await h.seedQuota(3_000_000, 4_130_000); // 72 %: ok -> five pages, 25 lookups
  const admin = await h.seedUser({ email: "pedro@westpeak.example", role: "admin" });
  cookie = await h.sessionFor(admin);
  printed = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(" ")); });
  }
});

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  await h.dispose();
  vi.restoreAllMocks();
});

describe(`${TEST_ID} lane split end to end: indexer deal lookups -> rollup lane -> GET /api/sla lanes[]`, () => {
  it(`${TEST_ID}: one inbound+reply pair per pipeline (12/37/45/59/63/66) lands in exactly its lane; 73 and an unknown pipeline -> unmapped; two deals past the 25/run cap wait in their campaign lane / unmapped, then move with timestamps intact; lanes[] = sort_order + Unmapped last; sums equal overall`, async () => {
    expect(ACNOTES_DEAL_LOOKUPS_PER_RUN).toBe(LOOKUP_CAP);
    const notes = page();
    expect(notes).toHaveLength(ALL_PAIRS.length * 2 + FILLER.length); // 37
    const calls: AcCall[] = stubPipedrive({
      notes: () => envelope(notes, paging(false)),
      deal: (id) => rawDeal(id, PIPELINE_OF.get(id)!),
    });

    // The seeded lane map is what decision 1 says (AUD-SCHEMA-005 pinned it; re-read here so a
    // wrong bucket below can never be blamed on the seed).
    const laneMap = (await h.env.DB.prepare("SELECT key, pipeline_id, sort_order FROM sdr_lanes WHERE active = 1 ORDER BY sort_order").all<{ key: string; pipeline_id: number; sort_order: number }>()).results;
    expect(laneMap.map((l) => [l.key, l.pipeline_id])).toEqual([["westi", 12], ["saleout", 63], ["salein", 66], ["plqi", 59], ["inlu", 37], ["bry", 45]]);
    expect(await laneOrder()).toEqual(SEEDED_ORDER);

    // Before any tick: the API already lists every lane (zero) + Unmapped last, sums equal overall.
    const empty = await getSla(14);
    expect(empty.lanes.map((l) => l.lane)).toEqual([...SEEDED_ORDER, "unmapped"]);
    expect(empty.lanes.at(-1)).toMatchObject({ lane: "unmapped", label: "Unmapped", inbound: 0 });
    expect(empty.overall).toMatchObject({ inbound: 0, answered: 0, unanswered: 0, breaching: 0 });
    expectSumsEqualOverall(empty);

    // ── Tick 1: the REAL cron dispatch indexes the page and looks up 25 deals (newest inbound first). ──
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls)).toHaveLength(1);
    const looked1 = dealsCalls(calls);
    expect(looked1).toHaveLength(LOOKUP_CAP);
    // Newest inbound first: all filler (newest), then the eight main pairs newest-first; the deferred two not asked.
    const expectedOrder1 = [...FILLER.map((f) => f.deal)].reverse().concat([...MAIN].map((p) => p.deal).reverse());
    expect(looked1).toEqual(expectedOrder1);
    for (const d of DEFERRED) expect(looked1).not.toContain(d.deal);

    // D1: the eight main rollups carry the pipeline answer, not the campaign guess.
    for (const p of MAIN) {
      const r = await rollup(p.deal);
      expect(r, `rollup ${p.deal}`).toMatchObject({
        lane: p.lane, lane_source: p.lane === "unmapped" ? "unmapped" : "pipeline", pd_pipeline_id: p.pipeline,
        campaign: p.campaign, first_inbound_at: iso(p.inboundAt), first_reply_at: iso(p.replyAt), pd_lookup_attempts: 1,
      });
      expect(await noteLanes(p.deal), `notes ${p.deal}`).toEqual([p.lane, p.lane]);
    }
    // D1: the deferred two hold their fallback lane (campaign rule -> bry; no rule -> unmapped), pipeline unknown.
    const [DC, DU] = DEFERRED;
    const dc1 = await rollup(DC.deal);
    const du1 = await rollup(DU.deal);
    expect(dc1).toMatchObject({ lane: "bry", lane_source: "campaign", pd_pipeline_id: null, pd_lookup_attempts: 0, first_inbound_at: iso(DC.inboundAt), first_reply_at: iso(DC.replyAt) });
    expect(du1).toMatchObject({ lane: "unmapped", lane_source: "unmapped", pd_pipeline_id: null, pd_lookup_attempts: 0, first_inbound_at: iso(DU.inboundAt), first_reply_at: iso(DU.replyAt) });
    expect(await noteLanes(DC.deal)).toEqual(["bry", "bry"]);
    expect(await noteLanes(DU.deal)).toEqual(["unmapped", "unmapped"]);

    // ── GET /api/sla as admin after tick 1 ──
    const t1 = await getSla(14);
    evidence("api-sla-after-tick1.json", t1);
    expect(t1.lanes.map((l) => l.lane)).toEqual([...SEEDED_ORDER, "unmapped"]);
    expect(t1.lanes.map((l) => l.label)).toEqual(["Westi", "Saleout", "Salein", "plqi", "Inlu", "Bry", "Unmapped"]);
    const by1 = new Map(t1.lanes.map((l) => [l.lane, l]));
    const m = (pipeline: number) => MAIN.find((p) => p.pipeline === pipeline)!;
    expect(by1.get("westi")).toMatchObject(expectBucket("westi", [m(12)], 0));
    expect(by1.get("inlu")).toMatchObject(expectBucket("inlu", [m(37)], 0));
    expect(by1.get("bry")).toMatchObject(expectBucket("bry", [m(45), DC], 0)); // DC parked here by its campaign
    expect(by1.get("plqi")).toMatchObject(expectBucket("plqi", [m(59)], 0));
    expect(by1.get("saleout")).toMatchObject(expectBucket("saleout", [m(63)], FILLER.length));
    expect(by1.get("salein")).toMatchObject(expectBucket("salein", [m(66)], 0));
    expect(by1.get("unmapped")).toMatchObject(expectBucket("unmapped", [m(73), m(999), DU], 0)); // DU parked here (no rule)
    // The literal per-lane latencies, spelled out: 0.5 / 1.0 / 1.5 / 2.0 / 2.5 / 3.0 h.
    expect([12, 37, 45, 59, 63, 66].map((pl) => by1.get(m(pl).lane)!.p90_hours)).toEqual([0.5, 1, 1.5, 2, 2.5, 3]);
    expect(by1.get("unmapped")).toMatchObject({ inbound: 3, answered: 3, p50_hours: 3.5, p90_hours: 5, breaching: 1 });
    expect(t1.overall).toEqual(expect.objectContaining({
      inbound: ALL_PAIRS.length + FILLER.length, answered: ALL_PAIRS.length, unanswered: FILLER.length, breaching: 1,
      p50_hours: percentile(ALL_PAIRS.map(hours), 0.5), p90_hours: percentile(ALL_PAIRS.map(hours), 0.9),
    }));
    expectSumsEqualOverall(t1);
    // The one breach is the pipeline-73 deal, listed under unmapped with its own timestamps.
    expect(t1.breaches).toEqual([expect.objectContaining({ deal_id: 930073, lane: "unmapped", inbound_at: iso(m(73).inboundAt), first_reply_at: iso(m(73).replyAt), latency_hours: 5 })]);
    expect(t1.cap_locked).toEqual([]);
    // The 7-day window sees the same rows (everything is < 1 day old) and splits identically.
    const t1w7 = await getSla(7);
    expect(t1w7.lanes).toEqual(t1.lanes);
    expect(t1w7.overall).toEqual(t1.overall);

    // ── Tick 2: the overlap page is re-read (nothing applied twice) and the two deferred lookups land. ──
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls)).toHaveLength(2);
    expect(dealsCalls(calls).slice(LOOKUP_CAP)).toEqual([DU.deal, DC.deal]); // newest inbound first
    const noteCount = (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_notes").first<{ n: number }>())!.n;
    expect(noteCount).toBe(notes.length);
    const dc2 = await rollup(DC.deal);
    const du2 = await rollup(DU.deal);
    expect(dc2).toMatchObject({ lane: "westi", lane_source: "pipeline", pd_pipeline_id: 12, pd_lookup_attempts: 1 });
    expect(du2).toMatchObject({ lane: "inlu", lane_source: "pipeline", pd_pipeline_id: 37, pd_lookup_attempts: 1 });
    // Timestamps and heads intact across the lane move.
    for (const k of ["first_inbound_at", "first_reply_at", "first_inbound_head", "first_reply_head", "campaign", "cap_at", "inbound_after_cap_at", "reply_after_cap_at"]) {
      expect(dc2![k], `DC ${k}`).toEqual(dc1![k]);
      expect(du2![k], `DU ${k}`).toEqual(du1![k]);
    }
    expect(await noteLanes(DC.deal)).toEqual(["westi", "westi"]);
    expect(await noteLanes(DU.deal)).toEqual(["inlu", "inlu"]);
    // The main eight did not move or get re-asked.
    for (const p of MAIN) expect(await rollup(p.deal)).toMatchObject({ lane: p.lane, pd_pipeline_id: p.pipeline, pd_lookup_attempts: 1, first_reply_at: iso(p.replyAt) });
    evidence("rollup-after-tick2.json", (await h.env.DB.prepare("SELECT deal_id, lane, lane_source, campaign, pd_pipeline_id, pd_lookup_attempts, first_inbound_at, first_reply_at FROM sdr_ac_deal_rollup ORDER BY deal_id").all()).results);

    // ── GET /api/sla after tick 2: DC moved bry -> westi, DU moved unmapped -> inlu, latencies carried along. ──
    const t2 = await getSla(14);
    evidence("api-sla-after-tick2.json", t2);
    expect(t2.lanes.map((l) => l.lane)).toEqual([...SEEDED_ORDER, "unmapped"]);
    const by2 = new Map(t2.lanes.map((l) => [l.lane, l]));
    expect(by2.get("westi")).toMatchObject(expectBucket("westi", [m(12), DC], 0));
    expect(by2.get("inlu")).toMatchObject(expectBucket("inlu", [m(37), DU], 0));
    expect(by2.get("bry")).toMatchObject(expectBucket("bry", [m(45)], 0));
    expect(by2.get("plqi")).toMatchObject(expectBucket("plqi", [m(59)], 0));
    expect(by2.get("saleout")).toMatchObject(expectBucket("saleout", [m(63)], FILLER.length));
    expect(by2.get("salein")).toMatchObject(expectBucket("salein", [m(66)], 0));
    expect(by2.get("unmapped")).toMatchObject(expectBucket("unmapped", [m(73), m(999)], 0));
    expect(by2.get("westi")).toMatchObject({ inbound: 2, answered: 2, p50_hours: 0.2, p90_hours: 0.5 });
    expect(by2.get("inlu")).toMatchObject({ inbound: 2, answered: 2, p50_hours: 0.4, p90_hours: 1 });
    expect(by2.get("unmapped")).toMatchObject({ inbound: 2, answered: 2, p50_hours: 3.5, p90_hours: 5, breaching: 1 });
    // Overall is unchanged by a lane move: the same deals, the same latencies.
    expect(t2.overall).toEqual(t1.overall);
    expectSumsEqualOverall(t2);
    expect(t2.breaches).toEqual(t1.breaches);

    // ── Tick 3: nothing left to look up; the view is stable. ──
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toHaveLength(LOOKUP_CAP + DEFERRED.length);
    expect((await getSla(14)).lanes).toEqual(t2.lanes);
    // Nothing in the whole flow wrote to Pipedrive.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    evidence("pipedrive-calls.json", calls.map((c) => ({ method: c.method, path: c.path })));
  }, 60_000);

  it(`${TEST_ID}: lanes[] follows sdr_lanes.sort_order (permuted order, inactive lane dropped), Unmapped always last, sums equal overall`, async () => {
    // Index a single pair on pipeline 45 (bry) through the real tick, then permute the lane order.
    const p = MAIN.find((x) => x.pipeline === 45)!;
    stubPipedrive({
      notes: () => envelope([
        rawNote(1, { deal_id: p.deal, add_time: v1(p.inboundAt), content: inbound(p.campaign, "Tell me more") }),
        rawNote(2, { deal_id: p.deal, add_time: v1(p.replyAt), content: REPLY }),
      ], paging(false)),
      deal: (id) => rawDeal(id, 45),
    });
    await h.tick(AUDIT_CRON);
    expect(await rollup(p.deal)).toMatchObject({ lane: "bry", lane_source: "pipeline", pd_pipeline_id: 45 });

    const before = await getSla(14);
    expect(before.lanes.map((l) => l.lane)).toEqual([...SEEDED_ORDER, "unmapped"]);
    expect(before.lanes.find((l) => l.lane === "bry")).toMatchObject({ inbound: 1, answered: 1, p50_hours: 1.5 });

    // Reverse the sort order and retire salein.
    await h.env.DB.batch([
      h.env.DB.prepare("UPDATE sdr_lanes SET sort_order = 7 - sort_order"),
      h.env.DB.prepare("UPDATE sdr_lanes SET active = 0 WHERE key = 'salein'"),
    ]);
    expect(await laneOrder()).toEqual(["bry", "inlu", "plqi", "saleout", "westi"]);

    const after = await getSla(14);
    evidence("api-sla-permuted-order.json", after);
    expect(after.lanes.map((l) => l.lane)).toEqual(["bry", "inlu", "plqi", "saleout", "westi", "unmapped"]);
    expect(after.lanes.at(-1)).toMatchObject({ lane: "unmapped", label: "Unmapped", inbound: 0 });
    expect(after.lanes[0]).toMatchObject({ lane: "bry", inbound: 1, answered: 1, p50_hours: 1.5, p90_hours: 1.5 });
    expect(after.overall).toEqual(before.overall);
    expectSumsEqualOverall(after);
    expectSumsEqualOverall(before);
  }, 30_000);
});
