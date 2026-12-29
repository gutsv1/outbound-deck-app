// SLA-U-008 -- fixture regression: the committed redacted
// fixture (src/__tests__/fixtures/ac-notes.json, 71 notes / 70 active) fed
// through the REAL cron dispatch (h.tick(AUDIT_CRON) -> scheduled() ->
// runIntentAudit -> fetchAcNotesPage/indexNotes/lookupDealPipelines) with the
// clock pinned per tick, then read back through GET /api/sla (real router,
// admin session) and sdr_ac_deal_rollup.
//
// The expectation is NOT taken from the code under test:
// fixtures/ac-notes.sla.expected.json (F37) was produced by QA's derive_expected.py
// (results/TASK-005-134-evidence), an independent Python port of the
// tag/campaign rules, the rollup upsert chain and computeSla. The suite also
// pins stability: two fresh pipelines (two harnesses, same clock plan) must
// produce byte-identical artefacts, and a repeated GET inside one harness
// must answer identically. Heads (note text) are compared by NOTE ID through
// the real headOf(stripHtml()) and are never written to the evidence folder.
//
// Pipedrive is never reached: helpers/acstub.ts routes every pipedrive.com
// origin to the fixture (GET /notes keyed on start_date), answers GET
// /deals/{id} with data:null (terminal, so lanes come from the campaign
// fallback) and throws on any write.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIT_CRON } from "../types";
import { headOf, stripHtml } from "../intent";
import { BACKFILL_CURSOR, LIVE_CURSOR } from "../acnotes";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { envelope, paging, stubPipedrive, type AcCall } from "./helpers/acstub";

const TEST_ID = "SLA-U-008";

// F65b/c (fix round 5): load-sensitive. ~9-21 s per case alone, but a full run at
// maxWorkers 4 stretches Miniflare setup, every D1 batch and the dispose, so
// the case and its harness hooks get generous budgets instead of the defaults.
const LOAD_SENSITIVE_MS = 300_000;
const HOOK_MS = 60_000;

interface RawNote {
  id: number; deal_id: number; person_id: number | null; add_time: string; content: string; active_flag: boolean;
}
interface DerivedRollup {
  deal_id: number; lane: string; lane_source: string; campaign: string | null;
  first_inbound_at: string | null; first_inbound_head_note: number | null;
  first_reply_at: string | null; first_reply_head_note: number | null;
  cap_at: string | null; cap_head_note: number | null; inbound_after_cap_at: string | null;
  reply_after_cap_at: string | null; reply_after_cap_head_note: number | null;
  pd_pipeline_id: null; pd_lookup_attempts: number;
}
interface Derived {
  active_notes: number; dropped_inactive_note_ids: number[]; ticks: string[]; final_clock: string;
  expected_cursor: { day: string; status: string; seed_day: string; last_add_time: string };
  rollup_rows: DerivedRollup[];
  sla: Record<"14" | "7", Record<string, unknown>>;
  frozen_tag_drift: unknown[]; frozen_campaign_lane_drift: unknown[];
}

const FIXTURE: RawNote[] = JSON.parse(readFileSync(new URL("./fixtures/ac-notes.json", import.meta.url), "utf8"));
const FROZEN: Record<string, { tags: { inbound: number; reply: number; cap: number } }> =
  JSON.parse(readFileSync(new URL("./fixtures/ac-notes.expected.json", import.meta.url), "utf8"));
const DERIVED: Derived = JSON.parse(readFileSync(new URL("./fixtures/ac-notes.sla.expected.json", import.meta.url), "utf8"));
// Evidence artefacts are written only when QA_EVIDENCE_DIR is set; CI writes nothing.
const EVIDENCE = process.env.QA_EVIDENCE_DIR ?? "";
const emit = (path: string, data: string) => {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(path, data);
};
const RUN_TAG = process.env.QA_RUN_TAG ?? "proc";
const byId = new Map(FIXTURE.map((n) => [n.id, n]));

/** The real head the indexer stores for a note id (text never leaves the process). */
const headFor = (noteId: number | null): string | null =>
  noteId === null ? null : headOf(stripHtml(byId.get(noteId)!.content));
/** Evidence-safe stand-in for any head: hash + length, never the text. */
const redact = (s: unknown): unknown =>
  typeof s === "string" ? `sha256:${createHash("sha256").update(s).digest("hex").slice(0, 12)}/len${s.length}` : s;
const HEAD_KEYS = new Set(["first_inbound_head", "first_reply_head", "cap_head", "reply_after_cap_head", "reply_head", "verbatim"]);
function redactDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, HEAD_KEYS.has(k) ? redact(x) : redactDeep(x)]));
  }
  return v;
}

/** GET /notes from the committed fixture: one UTC day per request, raw rows
 *  as v1 serialises them (the inactive one included -- listNotes drops it). */
function fixtureNotes(start: number, day: string): Response {
  const rows = FIXTURE.filter((n) => n.add_time.startsWith(day)).slice(start);
  return envelope(rows, paging(false));
}

interface TickSnapshot { clock: string; cursor: Record<string, unknown> | null; notes: number; rollups: number; audit: number; calls: Record<string, number> }
interface RunArtifact {
  ticks: TickSnapshot[]; cursor: Record<string, unknown> | null; backfill_cursor: Record<string, unknown> | null;
  notes: number; stored_tags: Record<string, { inbound: number; reply: number; cap: number }>;
  rollups: Record<string, unknown>[]; sla14: Record<string, unknown>; sla7: Record<string, unknown>;
  sla14_again: Record<string, unknown>; sla7_again: Record<string, unknown>;
  pipedrive_calls: { total: number; by_path: Record<string, number>; writes: number };
}

let printed: string[];
let h: AuthHarness | null = null;

beforeEach(() => {
  printed = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(" ")); });
  }
});

afterEach(async () => {
  for (const line of printed) {
    expect(line, `${TEST_ID}: token leaked to console`).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (h) { await h.dispose(); h = null; }
  vi.restoreAllMocks();
}, HOOK_MS);

const summarise = (calls: AcCall[]) => {
  const by: Record<string, number> = {};
  for (const c of calls) {
    const key = `${c.method} ${c.path.replace(/\/deals\/\d+/, "/deals/{id}")}`;
    by[key] = (by[key] ?? 0) + 1;
  }
  return by;
};

/** The same pages served newest-first: the v1 sort is unverified (acnotes.ts
 *  header, plan 6 risk 1), so the indexer's own add_time sort must make the
 *  outcome order-independent. */
function fixtureNotesReversed(start: number, day: string): Response {
  const rows = FIXTURE.filter((n) => n.add_time.startsWith(day)).reverse().slice(start);
  return envelope(rows, paging(false));
}

type Extra = (db: D1Database, get: (days: number) => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;

/** One whole pipeline: fresh harness, seven pinned ticks, then the API at the final clock.
 *  `extra` runs against the still-open harness after the standard reads. */
async function runPipeline(notes: (start: number, day: string) => Response = fixtureNotes, extra?: Extra): Promise<RunArtifact & { extra?: Record<string, unknown> }> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(DERIVED.ticks[0]));
  h = await createAuthHarness();
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  const calls = stubPipedrive({ notes });
  const DB = h.env.DB;
  const cursor = (name: string) => DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, unknown>>();
  const count = async (table: string) => (await DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

  const ticks: TickSnapshot[] = [];
  for (const clock of DERIVED.ticks) {
    vi.setSystemTime(new Date(clock));
    const before = calls.length;
    await h.tick(AUDIT_CRON);
    ticks.push({
      clock, cursor: await cursor(LIVE_CURSOR), notes: await count("sdr_ac_notes"), rollups: await count("sdr_ac_deal_rollup"),
      audit: await count("sdr_intent_audit"), calls: summarise(calls.slice(before)),
    });
  }

  vi.setSystemTime(new Date(DERIVED.final_clock));
  const admin = await h.seedUser({ email: "qa-sla-u-008@westpeak.example", role: "admin" });
  const cookie = await h.sessionFor(admin);
  const get = async (days: number) => {
    const res = await h!.api("GET", `/api/sla?days=${days}`, { cookie });
    expect(res.status, `${TEST_ID}: GET /api/sla?days=${days}`).toBe(200);
    // Fix round 5b-2 (F122): the live cursor's run metadata is not part of the
    // derived numbers -- checked here, then left out of the comparison.
    const { cursor_exists, last_run_at, ...rest } = (await res.json()) as Record<string, unknown>;
    expect(cursor_exists).toBe(true);
    expect(typeof last_run_at).toBe("string");
    return rest;
  };
  const sla14 = await get(14);
  const sla7 = await get(7);
  const sla14_again = await get(14);
  const sla7_again = await get(7);

  const rollups = (await DB.prepare("SELECT * FROM sdr_ac_deal_rollup ORDER BY deal_id").all<Record<string, unknown>>()).results ?? [];
  const storedRows = (await DB.prepare("SELECT note_id, inbound, reply, cap FROM sdr_ac_notes ORDER BY note_id").all<{ note_id: number; inbound: number; reply: number; cap: number }>()).results ?? [];
  const stored_tags = Object.fromEntries(storedRows.map((r) => [String(r.note_id), { inbound: r.inbound, reply: r.reply, cap: r.cap }]));
  const out: RunArtifact & { extra?: Record<string, unknown> } = {
    ticks, cursor: await cursor(LIVE_CURSOR), backfill_cursor: await cursor(BACKFILL_CURSOR),
    notes: await count("sdr_ac_notes"), stored_tags, rollups, sla14, sla7, sla14_again, sla7_again,
    pipedrive_calls: { total: calls.length, by_path: summarise(calls), writes: calls.filter((c) => c.method !== "GET").length },
  };
  if (extra) out.extra = await extra(DB, get);
  await h.dispose(); h = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  return out;
}

/** The derived SLA document with head note-ids resolved through the real headOf(). */
/** F28 (fix round 4) added breach_percent to every bucket after this fixture
 *  was derived; it is the documented rule over the derived counts (its own
 *  literal case lives in sla.lanes.sla-u-004.test.ts). */
function withPercent<T extends { answered: number; breaching: number }>(b: T): T & { breach_percent: number | null } {
  return { ...b, breach_percent: b.answered ? Math.min(100, Math.round((b.breaching / b.answered) * 1000) / 10) : null };
}

function expectedSla(days: "14" | "7"): Record<string, unknown> {
  type Bucket = { answered: number; breaching: number };
  const d = DERIVED.sla[days] as Record<string, unknown> & {
    breaches: Record<string, unknown>[]; cap_locked: Record<string, unknown>[];
    overall: Bucket; lanes: Bucket[];
  };
  const { _tie_pairs_in_open_breaches: _ties, ...rest } = d;
  return {
    ...rest,
    overall: withPercent(d.overall),
    lanes: d.lanes.map(withPercent),
    breaches: d.breaches.map(({ reply_head_note, ...b }) => ({ ...b, reply_head: headFor(reply_head_note as number | null) })),
    cap_locked: d.cap_locked.map(({ cap_head_note, reply_after_cap_head_note, ...c }) => ({
      ...c, cap_head: headFor(cap_head_note as number | null), reply_after_cap_head: headFor(reply_after_cap_head_note as number | null),
    })),
  };
}

/** The stored rollup row reduced to the columns the derivation predicts. */
function projectRollup(r: Record<string, unknown>): Record<string, unknown> {
  return {
    deal_id: r.deal_id, lane: r.lane, lane_source: r.lane_source, campaign: r.campaign,
    first_inbound_at: r.first_inbound_at, first_inbound_head: r.first_inbound_head,
    first_reply_at: r.first_reply_at, first_reply_head: r.first_reply_head,
    cap_at: r.cap_at, cap_head: r.cap_head, inbound_after_cap_at: r.inbound_after_cap_at,
    reply_after_cap_at: r.reply_after_cap_at, reply_after_cap_head: r.reply_after_cap_head,
    pd_pipeline_id: r.pd_pipeline_id, pd_lookup_attempts: r.pd_lookup_attempts,
  };
}
function expectedRollup(d: DerivedRollup): Record<string, unknown> {
  return {
    deal_id: d.deal_id, lane: d.lane, lane_source: d.lane_source, campaign: d.campaign,
    first_inbound_at: d.first_inbound_at, first_inbound_head: headFor(d.first_inbound_head_note),
    first_reply_at: d.first_reply_at, first_reply_head: headFor(d.first_reply_head_note),
    cap_at: d.cap_at, cap_head: headFor(d.cap_head_note), inbound_after_cap_at: d.inbound_after_cap_at,
    reply_after_cap_at: d.reply_after_cap_at, reply_after_cap_head: headFor(d.reply_after_cap_head_note),
    pd_pipeline_id: d.pd_pipeline_id, pd_lookup_attempts: d.pd_lookup_attempts,
  };
}

/** Sort key-independent canonical JSON for the stability comparison. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x);

describe(`${TEST_ID}: the 71-note fixture through the indexer reproduces the derived SLA numbers`, () => {
  it(`${TEST_ID}: two pinned-clock pipelines agree with each other and with the independent derivation`, async () => {
    const run1 = await runPipeline();
    const run2 = await runPipeline();
    for (const [tag, run] of [["run1", run1], ["run2", run2]] as const) {
      emit(join(EVIDENCE, `${RUN_TAG}-${tag}-ticks.json`), JSON.stringify(run.ticks, null, 1));
      emit(join(EVIDENCE, `${RUN_TAG}-${tag}-rollups.json`), JSON.stringify(redactDeep(run.rollups), null, 1));
      emit(join(EVIDENCE, `${RUN_TAG}-${tag}-sla14.json`), JSON.stringify(redactDeep(run.sla14), null, 1));
      emit(join(EVIDENCE, `${RUN_TAG}-${tag}-sla7.json`), JSON.stringify(redactDeep(run.sla7), null, 1));
      emit(join(EVIDENCE, `${RUN_TAG}-${tag}-cursor-and-calls.json`), JSON.stringify({
        cursor: run.cursor, backfill_cursor: run.backfill_cursor, notes: run.notes, pipedrive_calls: run.pipedrive_calls,
      }, null, 1));
    }
    emit(join(EVIDENCE, `${RUN_TAG}-digest.json`), JSON.stringify({
      run1_sha256: createHash("sha256").update(canon(run1)).digest("hex"),
      run2_sha256: createHash("sha256").update(canon(run2)).digest("hex"),
      sla14_sha256: createHash("sha256").update(canon(run1.sla14)).digest("hex"),
      sla7_sha256: createHash("sha256").update(canon(run1.sla7)).digest("hex"),
      rollups_sha256: createHash("sha256").update(canon(run1.rollups)).digest("hex"),
    }, null, 1));

    // ── 1. Stability: run-to-run and request-to-request ──
    expect(canon(run2), `${TEST_ID}: run 2 differs from run 1`).toBe(canon(run1));
    expect(canon(run1.sla14_again)).toBe(canon(run1.sla14));
    expect(canon(run1.sla7_again)).toBe(canon(run1.sla7));

    // ── 2. The indexer walked the fixture through the live cursor only ──
    expect(run1.backfill_cursor, `${TEST_ID}: cron must never create ac_backfill`).toBeNull();
    expect(run1.cursor).toMatchObject({
      name: LIVE_CURSOR, day: DERIVED.expected_cursor.day, status: DERIVED.expected_cursor.status,
      seed_day: DERIVED.expected_cursor.seed_day, last_add_time: DERIVED.expected_cursor.last_add_time, last_error: null,
    });
    expect(run1.notes, `${TEST_ID}: stored notes = active fixture notes`).toBe(DERIVED.active_notes);
    for (const id of DERIVED.dropped_inactive_note_ids) expect(run1.stored_tags[String(id)]).toBeUndefined();
    expect(run1.pipedrive_calls.writes).toBe(0);
    expect(run1.ticks.map((t) => (t.cursor as { day: string; status: string }).day + ":" + (t.cursor as { status: string }).status)).toEqual([
      "2026-09-18:caught_up", "2026-09-19:paging", "2026-09-19:caught_up", "2026-09-20:paging",
      "2026-09-20:caught_up", "2026-09-21:paging", "2026-09-21:caught_up",
    ]);

    // ── 3. Stored tags equal the frozen INTENT-U-016 file for every active note ──
    const tagDrift: Record<string, unknown>[] = [];
    for (const [id, stored] of Object.entries(run1.stored_tags)) {
      const frozen = FROZEN[id]?.tags;
      if (!frozen || frozen.inbound !== stored.inbound || frozen.reply !== stored.reply || frozen.cap !== stored.cap) tagDrift.push({ id, stored, frozen });
    }
    emit(join(EVIDENCE, `${RUN_TAG}-tags-vs-frozen.json`), JSON.stringify({
      compared: Object.keys(run1.stored_tags).length, drift: tagDrift,
      python_port_vs_frozen: { tags: DERIVED.frozen_tag_drift, campaign_lane: DERIVED.frozen_campaign_lane_drift },
    }, null, 1));
    expect(tagDrift, `${TEST_ID}: stored tags drifted from ac-notes.expected.json`).toEqual([]);
    expect(DERIVED.frozen_tag_drift, `${TEST_ID}: the Python tag port disagrees with the frozen file`).toEqual([]);

    // ── 4. Rollup rows equal the derivation, row for row (heads by note id) ──
    expect(run1.rollups.map((r) => r.deal_id)).toEqual(DERIVED.rollup_rows.map((r) => r.deal_id));
    for (const d of DERIVED.rollup_rows) {
      const stored = run1.rollups.find((r) => r.deal_id === d.deal_id)!;
      expect(projectRollup(stored), `${TEST_ID}: rollup row for deal ${d.deal_id}`).toEqual(expectedRollup(d));
    }

    // ── 5. GET /api/sla equals the derivation: overall, lanes, breaches, cap_locked, metadata ──
    expect(run1.sla14, `${TEST_ID}: /api/sla?days=14`).toEqual(expectedSla("14"));
    expect(run1.sla7, `${TEST_ID}: /api/sla?days=7`).toEqual(expectedSla("7"));

    // ── 6. Order rules hold independently of the derivation (ties cannot hide a sort bug) ──
    for (const sla of [run1.sla14, run1.sla7]) {
      const breaches = sla.breaches as { first_reply_at: string | null; open_hours?: number; latency_hours: number | null }[];
      let seenAnswered = false;
      for (let i = 0; i < breaches.length; i++) {
        const b = breaches[i];
        if (b.first_reply_at !== null) seenAnswered = true; else expect(seenAnswered, "open breach after an answered one").toBe(false);
        if (i > 0 && b.first_reply_at === null) expect(b.open_hours!).toBeLessThanOrEqual(breaches[i - 1].open_hours!);
      }
      expect(breaches.length).toBeLessThanOrEqual(200);
      expect((sla.cap_locked as unknown[]).length).toBeLessThanOrEqual(100);
    }
  }, LOAD_SENSITIVE_MS);

  it(`${TEST_ID}: the same numbers when every day's page arrives newest-first (page order is the indexer's, not the API's)`, async () => {
    const rev = await runPipeline(fixtureNotesReversed);
    emit(join(EVIDENCE, `${RUN_TAG}-reversed-sla14.json`), JSON.stringify(redactDeep(rev.sla14), null, 1));
    emit(join(EVIDENCE, `${RUN_TAG}-reversed-digest.json`), JSON.stringify({
      sla14_sha256: createHash("sha256").update(canon(rev.sla14)).digest("hex"),
      sla7_sha256: createHash("sha256").update(canon(rev.sla7)).digest("hex"),
      rollups_sha256: createHash("sha256").update(canon(rev.rollups)).digest("hex"),
    }, null, 1));
    expect(rev.notes).toBe(DERIVED.active_notes);
    expect(rev.cursor).toMatchObject({ day: DERIVED.expected_cursor.day, status: "caught_up", last_add_time: DERIVED.expected_cursor.last_add_time });
    expect(rev.rollups.map((r) => r.deal_id)).toEqual(DERIVED.rollup_rows.map((r) => r.deal_id));
    for (const d of DERIVED.rollup_rows) {
      expect(projectRollup(rev.rollups.find((r) => r.deal_id === d.deal_id)!), `${TEST_ID}: reversed page, deal ${d.deal_id}`).toEqual(expectedRollup(d));
    }
    expect(rev.sla14, `${TEST_ID}: /api/sla?days=14 after reversed pages`).toEqual(expectedSla("14"));
    expect(rev.sla7, `${TEST_ID}: /api/sla?days=7 after reversed pages`).toEqual(expectedSla("7"));
  }, LOAD_SENSITIVE_MS);

  // Coverage matrix EC-009 names this id against Seed S1 deal 9011 (answered at
  // exactly +4.0h, NOT a breach -- strict >). The committed fixture has no such
  // latency, so the S1 row is added on top of the indexed fixture, with a twin
  // one second later that IS a breach, and everything else must stay as derived.
  it(`${TEST_ID}: EC-009 on top of the fixture -- S1 deal 9011 at exactly 4.0h is answered, not breaching; 4.0h + 1s is`, async () => {
    const T = Date.parse(DERIVED.final_clock);
    const inbound = new Date(T - 8 * 86_400_000).toISOString().replace(".000Z", "Z");
    const exact = new Date(T - 8 * 86_400_000 + 4 * 3_600_000).toISOString().replace(".000Z", "Z");
    const over = new Date(T - 8 * 86_400_000 + 4 * 3_600_000 + 1_000).toISOString().replace(".000Z", "Z");
    const run = await runPipeline(fixtureNotes, async (db, get) => {
      const ins = "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, lane_source, first_inbound_at, first_inbound_head, first_reply_at, first_reply_head, updated_at) VALUES (?, 'inlu', 'pipeline', ?, 'S1 inbound', ?, 'S1 reply', ?)";
      await db.batch([db.prepare(ins).bind(9011, inbound, exact, exact), db.prepare(ins).bind(9012, inbound, over, over)]);
      return { sla14: await get(14), sla7: await get(7) };
    });
    const base14 = expectedSla("14") as { overall: Record<string, number>; lanes: Record<string, unknown>[]; breaches: unknown[]; cap_locked: unknown[] };
    const got14 = run.extra!.sla14 as typeof base14;
    emit(join(EVIDENCE, `${RUN_TAG}-ec009-sla14.json`), JSON.stringify(redactDeep(got14), null, 1));
    // 9011 (4.0h exactly) and 9012 (4.0h + 1s) both answered; only 9012 breaches.
    expect(got14.overall).toEqual(withPercent({
      ...base14.overall, inbound: base14.overall.inbound + 2, answered: base14.overall.answered + 2,
      breaching: base14.overall.breaching + 1, p50_hours: 4, p90_hours: 4,
    }));
    const inlu = got14.lanes.find((l) => (l as { lane: string }).lane === "inlu") as Record<string, number>;
    const baseInlu = base14.lanes.find((l) => (l as { lane: string }).lane === "inlu") as Record<string, number>;
    expect(inlu).toEqual(withPercent({ ...baseInlu, inbound: baseInlu.inbound + 2, answered: 2, breaching: baseInlu.breaching + 1, p50_hours: 4, p90_hours: 4 }));
    expect(got14.lanes.filter((l) => (l as { lane: string }).lane !== "inlu")).toEqual(base14.lanes.filter((l) => (l as { lane: string }).lane !== "inlu"));
    // The open breaches are untouched and come first; the only answered breach is 9012 at 4.0h (rounded), last.
    expect(got14.breaches.slice(0, base14.breaches.length)).toEqual(base14.breaches);
    expect(got14.breaches.length).toBe(base14.breaches.length + 1);
    expect(got14.breaches.at(-1)).toEqual({
      deal_id: 9012, lane: "inlu", inbound_at: inbound, first_reply_at: over, latency_hours: 4, reply_head: "S1 reply",
      pipedrive_url: "https://example-co.pipedrive.com/deal/9012",
    });
    expect(got14.breaches.some((b) => (b as { deal_id: number }).deal_id === 9011)).toBe(false);
    expect(got14.cap_locked).toEqual(base14.cap_locked);
    // Eight days back is outside the 7-day window: that document is exactly the derived one.
    expect(run.extra!.sla7).toEqual(expectedSla("7"));
  }, LOAD_SENSITIVE_MS);
});
