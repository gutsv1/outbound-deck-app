// SLA-U-010 (QA throwaway): the rollup chain through the
// indexer, end to end over the REAL cron dispatch (h.tick(AUDIT_CRON) ->
// scheduled() -> runIntentAudit -> fetchAcNotesPage -> indexNotes ->
// lookupDealPipelines) and the REAL router (GET /api/sla with an admin
// session). Pipedrive is never reached (helpers/acstub.ts, fake token).
//
// Pinned:
//   - inbound  -> first_inbound_at (+ head)
//   - reply strictly after the inbound -> first_reply_at set ONCE; later
//     replies never move it; a reply at the SAME SECOND (either sort order)
//     or BEFORE the inbound is not counted (EC-016)
//   - a second inbound does not move first_inbound_at
//   - overlap re-read is idempotent (row byte-identical, updated_at included)
//   - a deferred deal lookup landing (lane re-attribution) changes lane /
//     lane_source / pd_* only; every timestamp and head column is
//     byte-identical before and after
//   - day rollover (2 h grace, pinned clock via runIntentAudit as ACN-U-004)
//     leaves the rollup byte-identical across the stay / rollover / new-day runs
//   - GET /api/sla reflects the rollup: answered / unanswered, latency =
//     first_reply_at - first_inbound_at, breach and cap-locked rows, lane
//     buckets following the re-attribution with totals unchanged.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runIntentAudit } from "../audit";
import { BACKFILL_CURSOR, LIVE_CURSOR, nextDay, utcDay } from "../acnotes";
import { AUDIT_CRON } from "../types";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { dealsCalls, envelope, notesCalls, paging, rawDeal, rawNote, stubPipedrive, type AcCall } from "./helpers/acstub";

const EVIDENCE = process.env.QA_EVIDENCE_DIR ?? null;
function evidence(name: string, data: unknown): void {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), `${JSON.stringify(data, null, 2)}\n`);
}
/** Recorded upstream calls with the (fake) token scrubbed. */
const scrub = (calls: AcCall[]) =>
  calls.map((c) => ({ method: c.method, path: c.path, query: { ...c.query, api_token: c.query.api_token ? "<scrubbed>" : undefined } }));

let h: AuthHarness;
let printed: string[];
let cookie: string;

const cursor = (name = LIVE_CURSOR) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, unknown>>();
const noteCount = async () =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_notes").first<{ n: number }>())!.n;
const rollup = (dealId: number) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
const noteLanes = async (dealId: number) =>
  (await h.env.DB.prepare("SELECT lane FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time, note_id").bind(dealId).all<{ lane: string }>())
    .results.map((r) => r.lane);
const lastLog = (tag: string) => JSON.parse(printed.filter((l) => l.startsWith(`${tag} {`)).at(-1)!.slice(tag.length + 1));
const sla = async (days: 7 | 14) => {
  const res = await h.api("GET", `/api/sla?days=${days}`, { cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, any>;
};
const laneOf = (s: Record<string, any>, key: string) => s.lanes.find((l: { lane: string }) => l.lane === key);
const hoursBetween = (a: unknown, b: unknown) => (Date.parse(String(b)) - Date.parse(String(a))) / 3_600_000;

/** `YYYY-MM-DD HH:MM:SS` as v1 serialises add_time, and the ISO Z form the index stores. */
const stamp = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const isoOf = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;
const plusMin = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

const inbound = (campaign: string, body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
const REPLY = (n: number) => `<p>Reply sent to prospect #${n}</p>`;
const CAP = "<p>cap-final: thread locked</p>";

/** The columns a lane re-attribution and a re-read must leave byte-identical. */
const FROZEN = [
  "deal_id", "campaign",
  "first_inbound_at", "first_inbound_head", "first_reply_at", "first_reply_head",
  "cap_at", "cap_head", "inbound_after_cap_at", "reply_after_cap_at", "reply_after_cap_head",
] as const;
const frozen = (row: Record<string, unknown>) => Object.fromEntries(FROZEN.map((k) => [k, row[k]]));

const SLOW = 30_000;

beforeEach(async () => {
  h = await createAuthHarness();
  // createAuthHarness() builds the Env without the Pipedrive token (the drain
  // must not create deals by accident); the index needs it to run at all.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  await h.seedQuota(3_000_000, 4_130_000); // 72 %: ok, five pages
  const admin = await h.seedUser({ email: "qa-sla@westpeak.example", role: "admin" });
  cookie = await h.sessionFor(admin);
  printed = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  expect(await cursor(BACKFILL_CURSOR)).toBeNull();
  await h.dispose();
  vi.restoreAllMocks();
});

describe("SLA-U-010: rollup chain through the indexer -> GET /api/sla", () => {
  it("strictly-after reply, first reply never moves, re-attribution keeps timestamps, overlap idempotent, SLA reflects it", async () => {
    const D1 = 930001; // the chain: cap -> (reply) -> inbound (+ same-second replies) -> reply -> reply -> inbound
    const D2 = 930002; // unanswered inbound, open > 4 h on the real clock
    const now = new Date();
    now.setUTCSeconds(0, 0);
    const t0 = plusMin(now, -7 * 60); // every stamp sits in the past of the real clock
    const T = (m: number) => plusMin(t0, m);
    const TODAY = utcDay(new Date());

    // Served out of add_time order on purpose: the indexer sorts the page.
    const page: Record<string, unknown>[] = [
      rawNote(104, { deal_id: D1, add_time: stamp(T(270)), content: REPLY(104) }), // +4.5 h: THE first reply
      rawNote(100, { deal_id: D1, add_time: stamp(T(-120)), content: CAP }),       // cap, 2 h before the inbound
      rawNote(103, { deal_id: D1, add_time: stamp(T(0)), content: REPLY(103) }),   // same second, sorted AFTER the inbound (id 103 > 102)
      rawNote(101, { deal_id: D1, add_time: stamp(T(-60)), content: REPLY(101) }), // before the inbound: EC-016
      rawNote(102, { deal_id: D1, add_time: stamp(T(0)), content: inbound("PLQ Outbound NV", "Tell me more") }),
      rawNote(99, { deal_id: D1, add_time: stamp(T(0)), content: REPLY(99) }),     // same second, sorted BEFORE the inbound (id 99 < 102)
      rawNote(105, { deal_id: D1, add_time: stamp(T(300)), content: REPLY(105) }), // later reply: must not move first_reply_at
      rawNote(106, { deal_id: D1, add_time: stamp(T(330)), content: inbound("PLQ Outbound NV", "Still here") }), // second inbound
      rawNote(201, { deal_id: D2, add_time: stamp(T(-60)), content: inbound("PLQ Outbound NV", "Tell me more") }),
    ];
    let d1Answers = 0;
    const calls = stubPipedrive({
      notes: () => envelope(page, paging(false)),
      deal: (id) => {
        if (id === D2) return new Response(JSON.stringify({ success: false, error: "Deal not found" }), { status: 404 });
        d1Answers += 1;
        // Tick 1: 500 (retryable, deferred). Tick 2: pipeline 12 -> westi lands.
        return d1Answers === 1 ? new Response(JSON.stringify({ success: false, error: "boom" }), { status: 500 }) : rawDeal(id, 12);
      },
    });

    // ── Tick 1: the chain lands; D1's lookup is deferred (500) ──
    await h.tick(AUDIT_CRON);
    const r1 = (await rollup(D1))!;
    const q1 = (await rollup(D2))!;
    evidence("tick1-rollups.json", { D1: r1, D2: q1, cursor: await cursor(), notes: await noteCount(), log: lastLog("sdr_ac_notes") });
    expect(r1).toMatchObject({
      lane: "plqi", lane_source: "campaign", campaign: "PLQ Outbound NV",
      first_inbound_at: isoOf(T(0)),
      first_reply_at: isoOf(T(270)),
      cap_at: isoOf(T(-120)), cap_head: "cap-final: thread locked",
      inbound_after_cap_at: isoOf(T(0)), reply_after_cap_at: isoOf(T(270)),
      pd_pipeline_id: null, pd_lookup_attempts: 1,
    });
    // The recorded heads name the notes that won, not the ones that were rejected.
    expect(String(r1.first_inbound_head)).toMatch(/^Initial inbound reply from Instantly campaign Campaign: PLQ Outbound NV/);
    expect(String(r1.first_inbound_head)).not.toContain("Still here");
    expect(String(r1.first_reply_head)).toBe("Reply sent to prospect #104");
    expect(String(r1.reply_after_cap_head)).toBe("Reply sent to prospect #104");
    // Every note of the deal was indexed exactly once, each with the deal's lane.
    expect(await noteLanes(D1)).toEqual(Array(8).fill("plqi"));
    expect(q1).toMatchObject({ first_inbound_at: isoOf(T(-60)), first_reply_at: null, lane: "plqi", lane_source: "campaign", pd_lookup_attempts: 0 });
    expect(await noteCount()).toBe(9);
    expect(await cursor()).toMatchObject({ name: LIVE_CURSOR, day: TODAY, offset: 9, status: "caught_up", last_error: null, last_note_id: 106 });
    // Newest inbound first: D1 (500 -> ends the run's lookups), D2 untried.
    expect(dealsCalls(calls)).toEqual([D1]);
    expect(lastLog("sdr_ac_notes")).toMatchObject({
      notes: 9, inbound: 3, caught_up: true,
      lookups: { attempted: 1, landed: 0, failed: 1, last_error: expect.stringMatching(/^pipedrive_500/) },
    });

    // ── GET /api/sla after tick 1 ──
    const s1 = await sla(7);
    evidence("tick1-sla.json", s1);
    expect(s1).toMatchObject({ ok: true, days: 7, breach_hours: 4 });
    expect(s1.overall).toEqual({ inbound: 2, answered: 1, unanswered: 1, p50_hours: 4.5, p90_hours: 4.5, breaching: 2, breach_percent: 100 });
    expect(laneOf(s1, "plqi")).toMatchObject({ inbound: 2, answered: 1, unanswered: 1, p50_hours: 4.5, p90_hours: 4.5, breaching: 2 });
    expect(laneOf(s1, "westi")).toMatchObject({ inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 });
    // Unanswered first, then answered breaches; latency = first_reply_at - first_inbound_at.
    expect(s1.breaches).toHaveLength(2);
    expect(s1.breaches[0]).toMatchObject({ deal_id: D2, lane: "plqi", inbound_at: isoOf(T(-60)), first_reply_at: null, latency_hours: null, reply_head: null });
    expect(s1.breaches[0].open_hours).toBeGreaterThanOrEqual(8);
    expect(s1.breaches[0].open_hours).toBeLessThan(8.5);
    expect(s1.breaches[1]).toMatchObject({
      deal_id: D1, lane: "plqi", inbound_at: isoOf(T(0)), first_reply_at: isoOf(T(270)), latency_hours: 4.5,
      reply_head: "Reply sent to prospect #104", pipedrive_url: `https://example-co.pipedrive.com/deal/${D1}`,
    });
    expect(s1.breaches[1].latency_hours).toBe(hoursBetween(r1.first_inbound_at, r1.first_reply_at));
    expect(s1.breaches[1].inbound_at).toBe(r1.first_inbound_at);
    expect(s1.breaches[1].first_reply_at).toBe(r1.first_reply_at);
    expect(s1.cap_locked).toEqual([{
      deal_id: D1, lane: "plqi", cap_at: isoOf(T(-120)), cap_head: "cap-final: thread locked",
      inbound_after_cap_at: isoOf(T(0)), gap_hours: 2, reply_after_cap_at: isoOf(T(270)),
      reply_after_cap_head: "Reply sent to prospect #104", pipedrive_url: `https://example-co.pipedrive.com/deal/${D1}`,
    }]);
    for (const line of printed) expect(line).not.toContain(PIPEDRIVE_TOKEN);

    // ── Tick 2: overlap re-read + a later reply; D1's lookup lands (lane re-attribution) ──
    page.push(rawNote(107, { deal_id: D1, add_time: stamp(T(360)), content: REPLY(107) }));
    await h.tick(AUDIT_CRON);
    const r2 = (await rollup(D1))!;
    const q2 = (await rollup(D2))!;
    evidence("tick2-rollups.json", { D1: r2, D2: q2, cursor: await cursor(), notes: await noteCount(), log: lastLog("sdr_ac_notes") });
    expect(dealsCalls(calls).slice(1)).toEqual([D1, D2]);
    // Only the lane and the lookup cache moved ...
    expect(r2).toMatchObject({ lane: "westi", lane_source: "pipeline", pd_pipeline_id: 12, pd_status: "open", pd_lookup_attempts: 2 });
    expect(r2.updated_at).not.toBe(r1.updated_at);
    // ... every timestamp and head column is byte-identical.
    expect(frozen(r2)).toStrictEqual(frozen(r1));
    expect(r2.first_reply_at).toBe(isoOf(T(270)));
    expect(await noteLanes(D1)).toEqual(Array(9).fill("westi"));
    expect(await noteCount()).toBe(10);
    expect(await cursor()).toMatchObject({ day: TODAY, offset: 10, status: "caught_up", last_note_id: 107, pages_total: 2 });
    expect(lastLog("sdr_ac_notes")).toMatchObject({ from: 0, notes: 1, inbound: 0, lookups: { attempted: 2, landed: 1, failed: 1 } });
    // D2: 404 is terminal, campaign lane stands, timestamps untouched.
    expect(q2).toMatchObject({ lane: "plqi", lane_source: "campaign", pd_pipeline_id: null, pd_lookup_attempts: 3 });
    expect(frozen(q2)).toStrictEqual(frozen(q1));

    const s2 = await sla(7);
    evidence("tick2-sla.json", s2);
    // Totals and latencies are unchanged; D1 moved from the plqi bucket to westi.
    expect(s2.overall).toEqual(s1.overall);
    expect(laneOf(s2, "westi")).toMatchObject({ inbound: 1, answered: 1, unanswered: 0, p50_hours: 4.5, p90_hours: 4.5, breaching: 1 });
    expect(laneOf(s2, "plqi")).toMatchObject({ inbound: 1, answered: 0, unanswered: 1, p50_hours: null, p90_hours: null, breaching: 1 });
    expect(s2.breaches[1]).toEqual({ ...s1.breaches[1], lane: "westi" });
    expect(s2.breaches[0]).toMatchObject({ deal_id: D2, lane: "plqi", first_reply_at: null, latency_hours: null });
    expect(s2.cap_locked).toEqual([{ ...s1.cap_locked[0], lane: "westi" }]);
    const s2b = await sla(14);
    expect(s2b.overall).toEqual(s2.overall);
    expect(s2b.lanes).toEqual(s2.lanes);

    // ── Tick 3: the identical page again -> nothing moves at all ──
    await h.tick(AUDIT_CRON);
    const r3 = (await rollup(D1))!;
    evidence("tick3-rollups.json", { D1: r3, D2: await rollup(D2), cursor: await cursor(), notes: await noteCount(), log: lastLog("sdr_ac_notes") });
    expect(r3).toStrictEqual(r2); // updated_at included: an applied-once gate, not a no-op UPDATE
    expect(await rollup(D2)).toStrictEqual(q2);
    expect(await noteCount()).toBe(10);
    expect(dealsCalls(calls)).toHaveLength(3);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ from: 0, notes: 0, inbound: 0, lookups: { attempted: 0, landed: 0, failed: 0 } });
    const s3 = await sla(7);
    evidence("tick3-sla.json", s3);
    expect(s3.overall).toEqual(s2.overall);
    expect(s3.lanes).toEqual(s2.lanes);
    expect(s3.breaches[1]).toEqual(s2.breaches[1]);
    expect(s3.cap_locked).toEqual(s2.cap_locked);
    expect(notesCalls(calls).map((c) => c.query.start)).toEqual(["0", "0", "0"]);
    evidence("upstream-calls.json", scrub(calls));
  }, SLOW);

  it("day rollover (2 h grace, pinned clock) leaves the rollup byte-identical; GET /api/sla reads it on the real clock", async () => {
    const D = 930003;
    // Three days ago: a past, settled day inside the 7-day window of the real clock.
    const day = utcDay(new Date(Date.now() - 3 * 86_400_000));
    const next = nextDay(day);
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES (?, ?, 0, 'paging', ?)",
    ).bind(LIVE_CURSOR, day, day).run();
    const page = [
      rawNote(302, { deal_id: D, add_time: `${day} 09:00:00`, content: REPLY(302) }), // same second as the inbound
      rawNote(301, { deal_id: D, add_time: `${day} 09:00:00`, content: inbound("Westpeak Wordpress", "Tell me more") }),
      rawNote(303, { deal_id: D, add_time: `${day} 10:12:00`, content: REPLY(303) }), // +1.2 h: the first reply
      rawNote(304, { deal_id: D, add_time: `${day} 11:00:00`, content: REPLY(304) }),
    ];
    const calls = stubPipedrive({
      notes: (_start, d) => (d === day ? envelope(page, paging(false)) : envelope([], paging(false))),
      deal: (id) => rawDeal(id, 59), // lands at once: plqi by pipeline, over the Westpeak campaign
    });

    // 01:30Z the next day: 1.5 h past the day's end -- not settled, stay.
    await runIntentAudit(h.env, new Date(`${next}T01:30:00Z`));
    const a = (await rollup(D))!;
    expect(a).toMatchObject({
      lane: "plqi", lane_source: "pipeline", pd_pipeline_id: 59, campaign: "Westpeak Wordpress",
      first_inbound_at: `${day}T09:00:00Z`, first_reply_at: `${day}T10:12:00Z`, first_reply_head: "Reply sent to prospect #303",
      cap_at: null, inbound_after_cap_at: null, reply_after_cap_at: null,
    });
    expect(await cursor()).toMatchObject({ day, offset: 4, status: "paging" });
    evidence("rollover-run1.json", { rollup: a, cursor: await cursor() });

    // 02:00Z: settled -- the overlap re-read of `day` applies nothing, day+1 / offset 0.
    await runIntentAudit(h.env, new Date(`${next}T02:00:00Z`));
    expect(await cursor()).toMatchObject({ day: next, offset: 0, status: "paging" });
    expect(await rollup(D)).toStrictEqual(a);
    evidence("rollover-run2.json", { rollup: await rollup(D), cursor: await cursor() });

    // 02:10Z: the new (empty) day is paged and caught up; still byte-identical.
    await runIntentAudit(h.env, new Date(`${next}T02:10:00Z`));
    expect(await cursor()).toMatchObject({ day: next, offset: 0, status: "caught_up" });
    expect(await rollup(D)).toStrictEqual(a);
    evidence("rollover-run3.json", { rollup: await rollup(D), cursor: await cursor() });
    expect(notesCalls(calls).map((c) => [c.query.start_date, c.query.start])).toEqual([[day, "0"], [day, "0"], [next, "0"]]);
    expect(dealsCalls(calls)).toEqual([D]);
    expect(await noteCount()).toBe(4);

    const s = await sla(7);
    evidence("rollover-sla.json", s);
    expect(s.overall).toEqual({ inbound: 1, answered: 1, unanswered: 0, p50_hours: 1.2, p90_hours: 1.2, breaching: 0, breach_percent: 0 });
    expect(laneOf(s, "plqi")).toMatchObject({ inbound: 1, answered: 1, p50_hours: 1.2, p90_hours: 1.2, breaching: 0 });
    expect(laneOf(s, "westi")).toMatchObject({ inbound: 0, answered: 0 });
    expect(s.breaches).toEqual([]);
    expect(s.cap_locked).toEqual([]);
    expect(hoursBetween(a.first_inbound_at, a.first_reply_at)).toBe(1.2);
  });
});
