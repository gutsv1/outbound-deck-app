// ACN-U-001..014 and LANE-U-001..003 (TASK-004-005/006) -- the Adam Stone note index
// through the real cron dispatch (h.tick(AUDIT_CRON)) and, where a fixed
// clock matters, through runIntentAudit(env, now) directly.
//
// Pipedrive is never reached: see helpers/acstub.ts. Every case also pins
// the token rule -- nothing printed may contain `api_token` or the token --
// and the cron-path rule: the only cursor row that may exist after a tick
// is `ac_notes`; `ac_backfill` belongs to the admin route (decision 4).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIntentAudit } from "../audit";
import { BACKFILL_CURSOR, LIVE_CURSOR, utcDay } from "../acnotes";
import { AUDIT_CRON } from "../types";
import { expectedSubject } from "../intent";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";
import {
  AC_USER,
  endlessNotes,
  envelope,
  auditCalls, notesCalls,
  dealsCalls,
  notesPage,
  paging,
  rawDeal,
  rawNote,
  stubPipedrive,
} from "./helpers/acstub";

let h: Harness;
let printed: string[];

const cursor = (name = LIVE_CURSOR) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, unknown>>();
const noteCount = async () =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_notes").first<{ n: number }>())!.n;
const rollupCount = async () =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_deal_rollup").first<{ n: number }>())!.n;
/** The newest line printed under `tag`, parsed. */
const lastLog = (tag: string) => JSON.parse(printed.filter((l) => l.startsWith(`${tag} {`)).at(-1)!.slice(tag.length + 1));
const TODAY = utcDay(new Date());
/** Per-test timeout for the cases that index hundreds of notes: each note is
 *  two or three statements in the page batch, ~5 ms each under Miniflare. */
const SLOW = 30_000;

beforeEach(async () => {
  h = await createHarness(true, true);
  // 72 %: `ok`, so the gate lets five pages through unless a case moves it.
  await h.seedQuota(3_000_000, 4_130_000);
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
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

describe("seeding and paging (ACN-U-001, 002)", () => {
  it("ACN-U-001: the first tick seeds the live cursor at TODAY and asks for exactly that day", async () => {
    const calls = stubPipedrive({ notes: () => notesPage(1_000_000, 3, false) });
    await h.tick(AUDIT_CRON);
    const n = notesCalls(calls);
    expect(n).toHaveLength(1);
    expect(n[0].path).toBe("/api/v1/notes");
    expect(n[0].query).toEqual({
      user_id: String(AC_USER), start_date: TODAY, end_date: TODAY, sort: "add_time ASC",
      start: "0", limit: "100", api_token: PIPEDRIVE_TOKEN,
    });
    expect(await cursor()).toMatchObject({
      name: LIVE_CURSOR, day: TODAY, seed_day: TODAY, end_day: null, started_by: null,
      offset: 3, status: "caught_up", pages_total: 1, pages_last_run: 1, last_error: null,
      last_note_id: 1_000_002,
    });
    expect(await noteCount()).toBe(3);
    // GAP-6: the day's first page logs the probe -- stamps only, never a URL.
    expect(lastLog("sdr_ac_notes_probe")).toMatchObject({ day: TODAY, rows: 3 });
    expect(lastLog("sdr_ac_notes")).toMatchObject({ day: TODAY, from: 0, pages: 1, notes: 3, inbound: 0, caught_up: true, quota: "ok" });
  });

  it("ACN-U-002: a tick fetches at most 5 pages and advances the offset by 500", async () => {
    const calls = stubPipedrive({ notes: (start) => endlessNotes(start) });
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls).map((c) => c.query.start)).toEqual(["0", "100", "200", "300", "400"]);
    expect(await cursor()).toMatchObject({ day: TODAY, offset: 500, status: "paging", pages_total: 5, pages_last_run: 5 });
    expect(await noteCount()).toBe(500);
    // The next tick resumes one page behind (overlap) and runs five more.
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls).slice(5).map((c) => c.query.start)).toEqual(["400", "500", "600", "700", "800"]);
    expect(await cursor()).toMatchObject({ offset: 900, pages_total: 10 });
    expect(await noteCount()).toBe(900);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ from: 400, pages: 5, notes: 400, caught_up: false });
  }, SLOW);
});

describe("overlap, caught up, rollover (ACN-U-003, 004, 005)", () => {
  /** 140 notes on one day, served from any `start` the way v1 does: up to
   *  100 rows, `more` only while rows remain past them. */
  const day140 = (start: number) => {
    const rows = Math.max(0, Math.min(100, 140 - start));
    return notesPage(1_000_000 + start, rows, start + rows < 140, start + rows);
  };

  it("ACN-U-003 / ACN-U-005: a short page on today is caught_up at offset = count; the next tick re-reads from offset-100 and applies nothing twice", async () => {
    const calls = stubPipedrive({ notes: day140 });
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls).map((c) => c.query.start)).toEqual(["0", "100"]);
    expect(await cursor()).toMatchObject({ day: TODAY, offset: 140, status: "caught_up" });
    expect(await noteCount()).toBe(140);
    const rollups = await rollupCount();

    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls).slice(2).map((c) => c.query.start)).toEqual(["40"]);
    expect(await noteCount()).toBe(140);
    expect(await rollupCount()).toBe(rollups);
    expect(await cursor()).toMatchObject({ offset: 140, status: "caught_up", pages_total: 3, pages_last_run: 1 });
    expect(lastLog("sdr_ac_notes")).toMatchObject({ day: TODAY, from: 40, pages: 1, notes: 0, caught_up: true });
  }, SLOW);

  it("ACN-U-004: a short page on a past day rolls over only two hours after that day ended", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES (?, '2026-10-01', 0, 'paging', '2026-10-01')",
    ).bind(LIVE_CURSOR).run();
    const calls = stubPipedrive({
      notes: (_start, day) => (day === "2026-10-01" ? notesPage(1_000_000, 3, false) : notesPage(2_000_000, 2, false)),
    });
    // 01:30Z: the day is 1.5 h old -- stay on it, offset = count.
    await runIntentAudit(h.env, new Date("2026-10-02T01:30:00Z"));
    expect(await cursor()).toMatchObject({ day: "2026-10-01", offset: 3, status: "paging" });
    // 02:00Z: settled -- day+1, offset 0, and the run stops there.
    await runIntentAudit(h.env, new Date("2026-10-02T02:00:00Z"));
    expect(notesCalls(calls).map((c) => c.query.start_date)).toEqual(["2026-10-01", "2026-10-01"]);
    expect(await cursor()).toMatchObject({ day: "2026-10-02", offset: 0, status: "paging" });
    // The next run pages the new day and catches up on it.
    await runIntentAudit(h.env, new Date("2026-10-02T02:10:00Z"));
    expect(notesCalls(calls).at(-1)!.query).toMatchObject({ start_date: "2026-10-02", end_date: "2026-10-02", start: "0" });
    expect(await cursor()).toMatchObject({ day: "2026-10-02", offset: 2, status: "caught_up" });
    expect(await noteCount()).toBe(5);
    expect(lastLog("sdr_ac_notes_probe")).toMatchObject({ day: "2026-10-02", rows: 2 });
  });
});

describe("the quota gate and a mid-run 429 (ACN-U-006, 007)", () => {
  it("ACN-U-006: red skips with zero upstream calls, amber throttles to one page, unknown probes once and skips", async () => {
    const calls = stubPipedrive({ notes: (start) => endlessNotes(start), me: () => new Response("nope", { status: 401 }) });
    await h.seedQuota(400_000, 4_130_000); // 9 %
    await h.tick(AUDIT_CRON);
    expect(calls).toHaveLength(0);
    expect(await cursor()).toBeNull();
    expect(lastLog("sdr_intent_audit")).toEqual({ skipped: "quota_red" });

    await h.seedQuota(19 * 41_300, 4_130_000); // 19 %
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls)).toHaveLength(1);
    expect(await cursor()).toMatchObject({ offset: 100, status: "paging", last_error: null });
    expect(lastLog("sdr_ac_notes")).toMatchObject({ pages: 1, quota: "amber" });

    // The page's own headers refreshed the cache to ok: five pages now.
    await h.tick(AUDIT_CRON);
    expect(notesCalls(calls)).toHaveLength(6);

    // No reading at all: exactly one probe, which fails here, and no /notes.
    await h.env.DB.prepare("DELETE FROM sdr_pipedrive_quota").run();
    const before = calls.length;
    await h.tick(AUDIT_CRON);
    expect(auditCalls(calls.slice(before)).map((c) => c.path)).toEqual(["/api/v1/users/me"]);
    expect(lastLog("sdr_intent_audit")).toMatchObject({ skipped: "quota_unknown", probe_error: expect.stringMatching(/^pipedrive_401/) });
  }, SLOW);

  it("ACN-U-007: a 429 on page 3 keeps pages 1-2 applied, parks the cursor at 200 and does not escape scheduled()", async () => {
    const calls = stubPipedrive({
      notes: (start) =>
        start < 200
          ? endlessNotes(start)
          : new Response(JSON.stringify({ success: false, error: "too many requests" }), { status: 429 }),
    });
    await expect(h.tick(AUDIT_CRON)).resolves.toBeUndefined();
    expect(notesCalls(calls).map((c) => c.query.start)).toEqual(["0", "100", "200"]);
    expect(await noteCount()).toBe(200);
    const parked = await cursor();
    expect(parked).toMatchObject({ day: TODAY, offset: 200, status: "paging", pages_total: 2, pages_last_run: 3 });
    expect(String(parked!.last_error)).toMatch(/^pipedrive_429: /);
    expect(String(parked!.last_error)).not.toContain(PIPEDRIVE_TOKEN);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ pages: 3, notes: 200, last_error: expect.stringMatching(/^pipedrive_429/) });

    // The next good tick resumes from the overlap page and clears the error.
    vi.unstubAllGlobals();
    const again = stubPipedrive({ notes: (start) => notesPage(1_000_000 + start, 100, false) });
    await h.tick(AUDIT_CRON);
    expect(notesCalls(again).map((c) => c.query.start)).toEqual(["100"]);
    expect(await noteCount()).toBe(200);
    expect(await cursor()).toMatchObject({ offset: 200, status: "caught_up", last_error: null, pages_total: 3 });
  }, SLOW);
});

describe("retention, normalisation, fail-closed (ACN-U-011..014)", () => {
  it("ACN-U-011: the run's end prunes notes older than 45 days and rollups older than 90, keeping newer ones", async () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const note = "INSERT INTO sdr_ac_notes (note_id, add_time, head, fetched_at) VALUES (?, ?, 'x', ?)";
    const rollup = "INSERT INTO sdr_ac_deal_rollup (deal_id, first_inbound_at, updated_at) VALUES (?, ?, ?)";
    await h.env.DB.batch([
      h.env.DB.prepare(note).bind(1, ago(46), ago(1)),
      h.env.DB.prepare(note).bind(2, ago(44), ago(1)),
      h.env.DB.prepare(rollup).bind(10, ago(91), ago(1)),
      h.env.DB.prepare(rollup).bind(11, ago(89), ago(1)),
      // No inbound yet: never pruned by this rule, however old.
      h.env.DB.prepare(rollup).bind(12, null, ago(200)),
    ]);
    stubPipedrive();
    await h.tick(AUDIT_CRON);
    const notes = (await h.env.DB.prepare("SELECT note_id FROM sdr_ac_notes ORDER BY note_id").all<{ note_id: number }>()).results;
    expect(notes.map((r) => r.note_id)).toEqual([2]);
    const rollups = (await h.env.DB.prepare("SELECT deal_id FROM sdr_ac_deal_rollup ORDER BY deal_id").all<{ deal_id: number }>()).results;
    expect(rollups.map((r) => r.deal_id)).toEqual([11, 12]);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ pruned: 1 });
  });

  it("ACN-U-012 / ACN-U-013: add_time is stored as ISO Z with tags and intent per note; active_flag:false rows are not indexed", async () => {
    stubPipedrive({
      notes: () => envelope([
        rawNote(1042741, { add_time: `${TODAY} 00:03:25`, content: "<p>Reply sent to prospect</p>" }),
        rawNote(1042653, { active_flag: false }),
        rawNote(1042800, {
          add_time: `${TODAY} 00:04:00`,
          content: "<p>Initial inbound reply</p><p>Campaign: PLQ Outbound NV</p><p>Reply body: Call me at +1 (555) 555-0101</p>",
        }),
      ], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    const rows = (await h.env.DB.prepare("SELECT * FROM sdr_ac_notes ORDER BY note_id").all<Record<string, unknown>>()).results;
    expect(rows.map((r) => r.note_id)).toEqual([1042741, 1042800]);
    expect(rows[0]).toMatchObject({
      add_time: `${TODAY}T00:03:25Z`, inbound: 0, reply: 1, cap: 0, intent: null, campaign: null,
      lane: "unmapped", head: "Reply sent to prospect", deal_id: 845241, person_id: 583241,
    });
    // Lane: the campaign rule, since the stub's default deal answer is "missing".
    expect(rows[1]).toMatchObject({
      add_time: `${TODAY}T00:04:00Z`, inbound: 1, reply: 0, intent: "PHONE_REQUEST", campaign: "PLQ Outbound NV", lane: "plqi",
    });
    expect(String(rows[1].head)).toMatch(/^Initial inbound reply Campaign: PLQ/);
    // F13: the offset is the next RAW start -- the inactive row counts (3), or
    // the next run would re-read it as the day's newest row.
    expect(await cursor()).toMatchObject({ offset: 3, status: "caught_up", last_note_id: 1042800, last_add_time: `${TODAY}T00:04:00Z` });
    expect(lastLog("sdr_ac_notes")).toMatchObject({ notes: 2, inbound: 1 });
  });

  it("ACN-U-014: without PIPEDRIVE_API_TOKEN the tick makes no call and seeds nothing", async () => {
    await h.dispose();
    h = await createHarness(true, false);
    const calls = stubPipedrive();
    await h.tick(AUDIT_CRON);
    expect(calls).toHaveLength(0);
    expect(await cursor()).toBeNull();
    expect(lastLog("sdr_intent_audit")).toEqual({ skipped: "unconfigured" });
  });
});

describe("lane attribution, rollup chain, audit rows (ACN-U-008..010)", () => {
  const at = (hhmm: string) => `${TODAY} ${hhmm}:00`;
  const iso = (hhmm: string) => `${TODAY}T${hhmm}:00Z`;
  const inbound = (campaign: string, body: string) =>
    `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
  const REPLY = "<p>Reply sent to prospect</p>";
  const CAP = "<p>cap-final: thread locked</p>";
  const rollup = (dealId: number) =>
    h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
  const noteLanes = async (dealId: number) =>
    (await h.env.DB.prepare("SELECT lane FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time").bind(dealId).all<{ lane: string }>())
      .results.map((r) => r.lane);
  const audits = async (dealId: number) =>
    (await h.env.DB.prepare("SELECT * FROM sdr_intent_audit WHERE deal_id = ? ORDER BY intent").bind(dealId).all<Record<string, unknown>>()).results;

  it("ACN-U-008: tags and the campaign lane build the rollup from an unordered page; first_reply_at is set once and never moves", async () => {
    const D = 900001;
    // Served out of add_time order on purpose: the indexer sorts the page.
    const page = [
      rawNote(3, { deal_id: D, add_time: at("09:30"), content: REPLY }),
      rawNote(1, { deal_id: D, add_time: at("08:00"), content: REPLY }), // before the inbound: not a reply TO it
      rawNote(2, { deal_id: D, add_time: at("09:00"), content: inbound("PLQ Outbound NV", "Please call me on Monday") }),
    ];
    const calls = stubPipedrive({ notes: () => envelope(page, paging(false)) });
    await h.tick(AUDIT_CRON);
    const r1 = await rollup(D);
    expect(r1).toMatchObject({
      lane: "plqi", lane_source: "campaign", campaign: "PLQ Outbound NV",
      first_inbound_at: iso("09:00"), first_reply_at: iso("09:30"), first_reply_head: "Reply sent to prospect",
      cap_at: null, cap_head: null, inbound_after_cap_at: null, reply_after_cap_at: null,
    });
    expect(String(r1!.first_inbound_head)).toMatch(/^Initial inbound reply from Instantly campaign Campaign: PLQ/);
    // Every note of the deal carries the deal's lane, the early reply included.
    expect(await noteLanes(D)).toEqual(["plqi", "plqi", "plqi"]);
    // The stub's default lookup answer is "deal missing": terminal, so the
    // campaign lane stands and the deal is never asked about again.
    expect(dealsCalls(calls)).toEqual([D]);
    expect(await rollup(D)).toMatchObject({ pd_pipeline_id: null, pd_lookup_attempts: 3 });
    expect(lastLog("sdr_ac_notes")).toMatchObject({
      notes: 3, inbound: 1, flagged: 1,
      lookups: { attempted: 1, landed: 0, failed: 1, last_error: `pipedrive_deal_missing: ${D}` },
    });

    // A later reply (and the overlap re-read of the first three) moves nothing.
    vi.unstubAllGlobals();
    const again = stubPipedrive({ notes: () => envelope([...page, rawNote(4, { deal_id: D, add_time: at("11:00"), content: REPLY })], paging(false)) });
    await h.tick(AUDIT_CRON);
    expect(await rollup(D)).toMatchObject({ first_inbound_at: iso("09:00"), first_reply_at: iso("09:30"), lane: "plqi" });
    expect(await noteLanes(D)).toHaveLength(4);
    expect(dealsCalls(again)).toEqual([]);
  });

  it("ACN-U-009: the cap -> inbound -> reply chain is recorded in order; an inbound BEFORE the cap never sets inbound_after_cap_at", async () => {
    const D = 900002;
    const page = [
      rawNote(11, { deal_id: D, add_time: at("08:00"), content: inbound("Westpeak Wordpress", "Tell me more") }),
      rawNote(12, { deal_id: D, add_time: at("08:30"), content: REPLY }),
      rawNote(13, { deal_id: D, add_time: at("09:00"), content: CAP }),
      rawNote(14, { deal_id: D, add_time: at("10:00"), content: inbound("Westpeak Wordpress", "Still interested") }),
      rawNote(15, { deal_id: D, add_time: at("10:30"), content: REPLY }),
    ];
    stubPipedrive({ notes: () => envelope(page, paging(false)) });
    await h.tick(AUDIT_CRON);
    expect(await rollup(D)).toMatchObject({
      lane: "westi", lane_source: "campaign",
      first_inbound_at: iso("08:00"), first_reply_at: iso("08:30"),
      cap_at: iso("09:00"), cap_head: "cap-final: thread locked",
      inbound_after_cap_at: iso("10:00"), reply_after_cap_at: iso("10:30"), reply_after_cap_head: "Reply sent to prospect",
    });
    // The two OTHER inbounds flag nothing.
    expect(await audits(D)).toEqual([]);

    // Re-reading the page plus a later reply changes none of the "earliest" columns.
    vi.unstubAllGlobals();
    stubPipedrive({ notes: () => envelope([...page, rawNote(16, { deal_id: D, add_time: at("11:00"), content: REPLY })], paging(false)) });
    await h.tick(AUDIT_CRON);
    expect(await rollup(D)).toMatchObject({
      first_inbound_at: iso("08:00"), first_reply_at: iso("08:30"), cap_at: iso("09:00"),
      inbound_after_cap_at: iso("10:00"), reply_after_cap_at: iso("10:30"),
    });
  });

  it("ACN-U-010: the bot's sdr_deals.lane beats the campaign rule while the pipeline is unknown", async () => {
    const D = 900003;
    await h.env.DB.prepare("INSERT INTO sdr_deals (deal_id, lane) VALUES (?, 'salein')").bind(D).run();
    stubPipedrive({
      notes: () => envelope([rawNote(21, { deal_id: D, add_time: at("09:00"), content: inbound("Westpeak Wordpress", "Call me please") })], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    expect(await rollup(D)).toMatchObject({ lane: "salein", lane_source: "bot", campaign: "Westpeak Wordpress", pd_pipeline_id: null });
    expect(await noteLanes(D)).toEqual(["salein"]);
    // The action is the verifier's business (task 7): this tick runs on the
    // real clock, so the row may already read would_create. Lane is the pin.
    expect(await audits(D)).toMatchObject([{ intent: "PHONE_REQUEST", lane: "salein" }]);
  });
});

describe("pipeline-first lanes and the deal lookup (LANE-U-001..003)", () => {
  const at = (hhmm: string) => `${TODAY} ${hhmm}:00`;
  /** Every deal already carries both expected tasks, so a due row settles
   *  `exists` before the verifier's F78 re-read of GET /deals/{id}: on the
   *  real clock a row may or may not be due, and these cases count LOOKUPS. */
  const covered = () =>
    envelope([
      { id: 1, subject: expectedSubject("PHONE_REQUEST"), add_time: null },
      { id: 2, subject: expectedSubject("AVAILABILITY"), add_time: null },
    ]);
  const inbound = (campaign: string, body: string) =>
    `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
  const rollup = (dealId: number) =>
    h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
  const noteLanes = async (dealId: number) =>
    (await h.env.DB.prepare("SELECT lane FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time").bind(dealId).all<{ lane: string }>())
      .results.map((r) => r.lane);
  const auditLanes = async (dealId: number) =>
    (await h.env.DB.prepare("SELECT lane FROM sdr_intent_audit WHERE deal_id = ? ORDER BY intent").bind(dealId).all<{ lane: string }>())
      .results.map((r) => r.lane);

  it("LANE-U-001: GET /deals/{id} says pipeline 59, so the lane is plqi with lane_source pipeline even though the campaign says Westpeak", async () => {
    const D = 900004;
    const first = rawNote(31, { deal_id: D, add_time: at("09:00"), content: inbound("Westpeak Wordpress", "Please call me") });
    const calls = stubPipedrive({ notes: () => envelope([first], paging(false)), activities: covered, deal: (id) => rawDeal(id, 59) });
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toEqual([D]);
    const r = await rollup(D);
    expect(r).toMatchObject({
      lane: "plqi", lane_source: "pipeline", campaign: "Westpeak Wordpress",
      pd_pipeline_id: 59, pd_status: "open", pd_person_id: 583000 + (D % 500), pd_lookup_attempts: 1,
    });
    expect(String(r!.pd_looked_up_at)).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await noteLanes(D)).toEqual(["plqi"]);
    expect(await auditLanes(D)).toEqual(["plqi"]);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ lookups: { attempted: 1, landed: 1, failed: 0, last_error: null } });

    // Cached: a second inbound with the Westpeak campaign is plqi at index
    // time (the rollup knows the pipeline) and nothing is looked up again.
    vi.unstubAllGlobals();
    const again = stubPipedrive({
      notes: () => envelope([first, rawNote(32, { deal_id: D, add_time: at("10:00"), content: inbound("Westpeak Wordpress", "Tuesday at 3pm works") })], paging(false)),
      activities: covered,
      deal: () => { throw new Error("must not look up a cached deal"); },
    });
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(again)).toEqual([]);
    expect(await noteLanes(D)).toEqual(["plqi", "plqi"]);
    expect(await auditLanes(D)).toEqual(["plqi", "plqi"]);
    expect(await rollup(D)).toMatchObject({ lane: "plqi", lane_source: "pipeline", pd_lookup_attempts: 1 });
  });

  it("LANE-U-002: a known pipeline no lane claims (73) is 'unmapped' despite a BigShelf campaign, and stays so; 66 is salein", async () => {
    const BE = 900005;
    const IN = 900006;
    const page = [
      rawNote(41, { deal_id: BE, add_time: at("09:00"), content: inbound("BigShelf Discover Ways", "Call me on 555 0100 please") }),
      rawNote(42, { deal_id: IN, add_time: at("09:05"), content: inbound("Gmail inbound", "Can you call me back") }),
    ];
    const calls = stubPipedrive({ notes: () => envelope(page, paging(false)), deal: (id) => rawDeal(id, id === BE ? 73 : 66) });
    await h.tick(AUDIT_CRON);
    // Newest inbound first.
    expect(dealsCalls(calls)).toEqual([IN, BE]);
    expect(await rollup(BE)).toMatchObject({ lane: "unmapped", lane_source: "unmapped", pd_pipeline_id: 73, campaign: "BigShelf Discover Ways" });
    expect(await rollup(IN)).toMatchObject({ lane: "salein", lane_source: "pipeline", pd_pipeline_id: 66 });
    expect(await noteLanes(BE)).toEqual(["unmapped"]);
    expect(await auditLanes(BE)).toEqual(["unmapped"]);
    expect(await noteLanes(IN)).toEqual(["salein"]);

    // The campaign rule is a fallback for an UNKNOWN pipeline only: a later
    // inbound on the BigShelf deal with a Westpeak campaign stays unmapped.
    vi.unstubAllGlobals();
    stubPipedrive({
      notes: () => envelope([...page, rawNote(43, { deal_id: BE, add_time: at("10:00"), content: inbound("Westpeak Wordpress", "Tell me more") })], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    expect(await rollup(BE)).toMatchObject({ lane: "unmapped", lane_source: "unmapped", pd_pipeline_id: 73, pd_lookup_attempts: 1 });
    expect(await noteLanes(BE)).toEqual(["unmapped", "unmapped"]);
  });

  it("LANE-U-003a: lookups are capped per run (newest inbound first) and the remainder is picked up by the next run", async () => {
    // 27 inbound deals; stamps rise with the id so the two OLDEST wait.
    const deals = Array.from({ length: 27 }, (_, i) => 910001 + i);
    const page = deals.map((d, i) =>
      rawNote(50 + i, { deal_id: d, add_time: at(`09:${String(i).padStart(2, "0")}`), content: inbound("PLQ Outbound NV", "Tell me more") }),
    );
    const calls = stubPipedrive({ notes: () => envelope(page, paging(false)), deal: (id) => rawDeal(id, 59) });
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toHaveLength(25);
    expect(dealsCalls(calls)).toEqual([...deals].reverse().slice(0, 25));
    expect(lastLog("sdr_ac_notes")).toMatchObject({ lookups: { attempted: 25, landed: 25, failed: 0 } });

    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls).slice(25)).toEqual([910002, 910001]);
    const pending = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_deal_rollup WHERE pd_pipeline_id IS NULL").first<{ n: number }>();
    expect(pending!.n).toBe(0);
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toHaveLength(27);
  }, SLOW);

  it("LANE-U-003b: a retryable lookup failure bumps attempts, keeps the fallback lane and ends the run's lookups; when it lands, notes, rollup and audit rows are re-attributed; a 404 ends retries", async () => {
    const A = 920001; // newer inbound: looked up first
    const B = 920002;
    const page = [
      rawNote(61, { deal_id: B, add_time: at("08:00"), content: inbound("PLQ Outbound NV", "Please call me") }),
      rawNote(62, { deal_id: A, add_time: at("09:00"), content: inbound("PLQ Outbound NV", "Call me back") }),
      rawNote(63, { deal_id: A, add_time: at("09:10"), content: "<p>Reply sent to prospect</p>" }),
    ];
    let aAnswers = 0;
    const calls = stubPipedrive({
      notes: () => envelope(page, paging(false)),
      activities: covered,
      deal: (id) => {
        if (id === B) return new Response(JSON.stringify({ success: false, error: "Deal not found" }), { status: 404 });
        aAnswers += 1;
        return aAnswers === 1 ? new Response(JSON.stringify({ success: false, error: "boom" }), { status: 500 }) : rawDeal(id, 12);
      },
    });

    // Tick 1: A fails 500 -> one attempt, campaign lane kept, B not even tried.
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toEqual([A]);
    expect(await rollup(A)).toMatchObject({ lane: "plqi", lane_source: "campaign", pd_pipeline_id: null, pd_lookup_attempts: 1 });
    expect(String((await rollup(A))!.pd_looked_up_at)).toMatch(/T/);
    expect(await rollup(B)).toMatchObject({ pd_lookup_attempts: 0 });
    expect(await noteLanes(A)).toEqual(["plqi", "plqi"]);
    expect(await auditLanes(A)).toEqual(["plqi"]);
    const log1 = lastLog("sdr_ac_notes");
    expect(log1.lookups).toMatchObject({ attempted: 1, landed: 0, failed: 1, last_error: expect.stringMatching(/^pipedrive_500/) });
    expect(String(log1.lookups.last_error)).not.toContain(PIPEDRIVE_TOKEN);

    // Tick 2: A lands on pipeline 12 -> westi everywhere; B's 404 is terminal.
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls).slice(1)).toEqual([A, B]);
    expect(await rollup(A)).toMatchObject({ lane: "westi", lane_source: "pipeline", pd_pipeline_id: 12, pd_status: "open", pd_lookup_attempts: 2 });
    expect(await noteLanes(A)).toEqual(["westi", "westi"]);
    expect(await auditLanes(A)).toEqual(["westi"]);
    expect(await rollup(B)).toMatchObject({ lane: "plqi", lane_source: "campaign", pd_pipeline_id: null, pd_lookup_attempts: 3 });
    expect(await auditLanes(B)).toEqual(["plqi"]);

    // Tick 3: nothing left to ask.
    await h.tick(AUDIT_CRON);
    expect(dealsCalls(calls)).toHaveLength(3);
  });
});
