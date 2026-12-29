// AUDIT-U-013..015 and BACKFILL-U-001..004 for TASK-004-008 -- the three
// audit routes through the real router with createAuthHarness(): the admin
// gate, the mode switch's validation and reopen rule, the list's filters
// and shape, and the manual backfill: its gates, the 8-page bound per call,
// done at the live seed day, a re-run after done, and the cron's isolation
// from the backfill row (clarifications decision 4).
//
// Pipedrive is never reached: fetch is stubbed by origin (helpers/acstub.ts)
// on top of the auth harness's own Google/Mailgun stubs. The token is set
// on h.env only by the cases that need the indexer to run, so the
// `pipedrive_unconfigured` gate is the default state. Nothing printed may
// carry the token.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These tests are written on a 30-minute grace timeline; the production
// value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { AUDIT_CRON, BACKFILL_PAGES_PER_CALL } from "../types";
import { BACKFILL_CURSOR, LIVE_CURSOR, utcDay } from "../acnotes";
import { readAuditMode } from "../audit";
import { envelope, notesCalls, notesPage, paging, rawNote, stubPipedrive } from "./helpers/acstub";

let h: AuthHarness;
let admin: string;
let member: string;
let printed: string[];

const TODAY = utcDay(new Date());
const dayAgo = (n: number) => utcDay(new Date(Date.now() - n * 86_400_000));
const cursor = (name: string) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, unknown>>();
const get = (path: string, cookie: string | null) => h.api("GET", path, { cookie });
const put = (body: unknown, cookie: string | null) => h.api("PUT", "/api/audit/mode", { cookie, body });
const backfill = (cookie: string | null) => h.api("POST", "/api/admin/audit/backfill", { cookie });
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;

interface SeedRow {
  deal_id: number;
  intent?: string;
  lane?: string;
  action?: string;
  note_add_time?: string;
  detected_at?: string;
}

/** An audit row written directly: the list and mode cases need exact
 *  detected_at / note_add_time / action per row, which the indexer would
 *  only give through a page fixture three times the size. */
const seedAudit = (r: SeedRow) =>
  h.env.DB.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, " +
      "check_after, action, verbatim) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      r.deal_id, r.intent ?? "PHONE_REQUEST", 70000 + r.deal_id, 583000, r.lane ?? "plqi",
      r.note_add_time ?? "2026-10-02T10:00:00Z", r.detected_at ?? "2026-10-02T10:20:00.000Z",
      "2026-10-02T10:30:00.000Z", r.action ?? "pending", "Call me at 555-0134",
    )
    .run();

// F65b/c (fix round 5): load-sensitive. ~17 s alone, but a full run at
// maxWorkers 4 stretches Miniflare setup, every D1 batch and the dispose, so
// the case and its harness hooks get generous budgets instead of the defaults.
const LOAD_SENSITIVE_MS = 300_000;
const HOOK_MS = 60_000;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  // 72 %: `ok`, so the budget gate lets the backfill through unless a case moves it.
  await h.seedQuota(3_000_000, 4_130_000);
  printed = [];
  for (const level of ["log", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
}, HOOK_MS);

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
}, HOOK_MS);

describe("gates", () => {
  it("a member is 403 on all three routes; no session is 401; nothing is created or fetched", async () => {
    const calls = stubPipedrive();
    const refused = async (res: Response, error: string): Promise<void> => {
      expect(res.status).toBe(403);
      expect((await bodyOf(res)).error).toBe(error);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    };
    await refused(await get("/api/audit", member), "admin_required");
    await refused(await put({ mode: "active" }, member), "forbidden_page");
    await refused(await backfill(member), "admin_required");
    expect((await get("/api/audit", null)).status).toBe(401);
    expect((await put({ mode: "active" }, null)).status).toBe(401);
    expect((await backfill(null)).status).toBe(401);
    expect(calls).toHaveLength(0);
    expect(await cursor(BACKFILL_CURSOR)).toBeNull();
    expect(await readAuditMode(h.env)).toBe("shadow");
  });
});

describe("PUT /api/audit/mode (AUDIT-U-013)", () => {
  it("validates: bad JSON is 400 bad_json, a value outside shadow|active is 400 bad_mode, and the stored mode is untouched", async () => {
    const raw = await put("{", admin);
    expect(raw.status).toBe(400);
    expect((await bodyOf(raw)).error).toBe("bad_json");
    for (const body of [{ mode: "on" }, { mode: "ACTIVE" }, { mode: 1 }, {}, null, [], { Mode: "active" }]) {
      const res = await put(body, admin);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await bodyOf(res)).error).toBe("bad_mode");
    }
    const list = await bodyOf(await get("/api/audit", admin));
    expect(list.mode).toEqual({ value: "shadow", updated_by: null, updated_at: "2026-10-02T00:00:00Z", history: [] });
  });

  it("shadow -> active records who/when and reopens only would_create rows with an inbound <= 24 h old; the same value is a no-op; active -> shadow reopens nothing", async () => {
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    await seedAudit({ deal_id: 1, action: "would_create", note_add_time: ago(60) });
    await seedAudit({ deal_id: 2, action: "would_create", note_add_time: ago(23 * 60) });
    await seedAudit({ deal_id: 3, action: "would_create", note_add_time: ago(25 * 60) });
    await seedAudit({ deal_id: 4, action: "exists", note_add_time: ago(60) });
    await seedAudit({ deal_id: 5, action: "created", note_add_time: ago(60) });
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET attempts = 2, last_error = 'pipedrive_503: old' WHERE deal_id = 1").run();
    const rows = async () =>
      (await h.env.DB.prepare("SELECT deal_id, action, attempts, last_error, check_after FROM sdr_intent_audit ORDER BY deal_id")
        .all<Record<string, unknown>>()).results;

    const res = await put({ mode: "active" }, admin);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.ok).toBe(true);
    expect(body.backfill).toEqual({ rows_reopened: 2 });
    expect(body.mode.value).toBe("active");
    expect(body.mode.updated_by).toBe("pedro@westpeak.example");
    expect(Date.parse(body.mode.updated_at)).toBeGreaterThanOrEqual(now);
    expect(await readAuditMode(h.env)).toBe("active");
    const after = await rows();
    expect(after.map((r) => r.action)).toEqual(["pending", "pending", "would_create", "exists", "created"]);
    // A reopened row starts its ladder again and is due at once.
    expect(after[0]).toMatchObject({ attempts: 0, last_error: null });
    expect(Date.parse(String(after[0].check_after))).toBeGreaterThanOrEqual(now);
    expect(Date.parse(String(after[0].check_after))).toBeLessThanOrEqual(Date.now());
    const line = printed.find((l) => l.startsWith("sdr_intent_audit mode_changed {"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("sdr_intent_audit mode_changed ".length))).toEqual({
      mode: "active", from: "shadow", by: "pedro@westpeak.example", reopened: 2,
    });

    // The same value again: no write (updated_at unchanged), nothing reopened.
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'would_create' WHERE deal_id = 1").run();
    const again = await bodyOf(await put({ mode: "active" }, admin));
    expect(again).toEqual({ ok: true, mode: body.mode, backfill: { rows_reopened: 0 } });
    expect((await rows())[0].action).toBe("would_create");

    // active -> shadow: stored, nothing reopened, created stays created.
    const back = await bodyOf(await put({ mode: "shadow" }, admin));
    expect(back.mode.value).toBe("shadow");
    expect(back.backfill).toEqual({ rows_reopened: 0 });
    expect((await rows()).map((r) => r.action)).toEqual(["would_create", "pending", "would_create", "exists", "created"]);
    expect(await readAuditMode(h.env)).toBe("shadow");
  });

  it("a D1 failure is 503 audit_unavailable on the mode route and the list", async () => {
    await h.env.DB.prepare("DROP TABLE sdr_intent_audit").run();
    const res = await put({ mode: "active" }, admin);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toBe("audit_unavailable");
    const list = await get("/api/audit", admin);
    expect(list.status).toBe(503);
    expect((await bodyOf(list)).error).toBe("audit_unavailable");
  });

  it("F23: the reopen runs FIRST and the mode is written LAST -- a faulted reopen is 503 and the stored mode stays shadow; once the fault clears the same PUT activates", async () => {
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    await seedAudit({ deal_id: 1, action: "would_create", note_add_time: ago(60) });
    // A real D1 fault on exactly the reopen statement: the UPDATE aborts inside the engine.
    await h.env.DB.prepare(
      "CREATE TRIGGER qa_f23_reopen_fault BEFORE UPDATE OF action ON sdr_intent_audit " +
        "WHEN OLD.action = 'would_create' AND NEW.action = 'pending' BEGIN SELECT RAISE(ABORT, 'simulated outage on sdr_intent_audit'); END",
    ).run();
    const res = await put({ mode: "active" }, admin);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toBe("audit_unavailable");
    expect(await readAuditMode(h.env)).toBe("shadow");
    const stored = await h.env.DB.prepare("SELECT value, updated_by FROM sdr_settings WHERE key = 'intent_audit.mode'").first<{ value: string; updated_by: string | null }>();
    expect(stored).toEqual({ value: "shadow", updated_by: null });
    expect((await h.env.DB.prepare("SELECT action FROM sdr_intent_audit WHERE deal_id = 1").first<{ action: string }>())?.action).toBe("would_create");
    expect(printed.some((l) => l.includes("mode_changed"))).toBe(false);

    await h.env.DB.prepare("DROP TRIGGER qa_f23_reopen_fault").run();
    const ok = await put({ mode: "active" }, admin);
    expect(ok.status).toBe(200);
    expect(await bodyOf(ok)).toMatchObject({ ok: true, mode: { value: "active", updated_by: "pedro@westpeak.example" }, backfill: { rows_reopened: 1 } });
    expect(await readAuditMode(h.env)).toBe("active");
  });
});

describe("GET /api/audit (AUDIT-U-014, 015)", () => {
  it("AUDIT-U-014: each filter narrows; lane=unmapped and its alias none return the unmapped rows; an unknown lane is empty; before pages newest-first; limit clamps above 100 and rejects below 1", async () => {
    const at = (i: number) => new Date(Date.parse("2026-10-02T10:00:00Z") + i * 60_000).toISOString();
    const seed = [
      { deal_id: 1, lane: "plqi", intent: "PHONE_REQUEST", action: "pending" },
      { deal_id: 2, lane: "plqi", intent: "AVAILABILITY", action: "would_create" },
      { deal_id: 3, lane: "unmapped", intent: "PHONE_REQUEST", action: "pending" },
      { deal_id: 4, lane: "unmapped", intent: "AVAILABILITY", action: "exists" },
      { deal_id: 5, lane: "bry", intent: "PHONE_REQUEST", action: "created" },
      { deal_id: 6, lane: "bry", intent: "PHONE_REQUEST", action: "failed" },
    ];
    for (const [i, r] of seed.entries()) await seedAudit({ ...r, detected_at: at(i) });
    const page = async (qs: string) => {
      const res = await get(`/api/audit${qs}`, admin);
      expect(res.status, qs).toBe(200);
      const body = await bodyOf(res);
      return {
        ids: body.rows.map((r: { deal_id: number }) => r.deal_id) as number[],
        next: body.next_before as string | null,
        nextId: body.next_before_note_id as number | null,
      };
    };
    expect((await page("")).ids).toEqual([6, 5, 4, 3, 2, 1]);
    expect((await page("?lane=plqi")).ids).toEqual([2, 1]);
    expect((await page("?lane=BRY")).ids).toEqual([6, 5]);
    expect((await page("?lane=unmapped")).ids).toEqual([4, 3]);
    expect((await page("?lane=none")).ids).toEqual([4, 3]);
    expect((await page("?lane=bigshelf")).ids).toEqual([]);
    expect((await page("?intent=AVAILABILITY")).ids).toEqual([4, 2]);
    expect((await page("?action=pending")).ids).toEqual([3, 1]);
    expect((await page("?deal_id=5")).ids).toEqual([5]);
    expect((await page("?lane=unmapped&intent=PHONE_REQUEST&action=pending")).ids).toEqual([3]);

    const p1 = await page("?limit=2");
    expect(p1).toEqual({ ids: [6, 5], next: at(4), nextId: 70005 });
    const p2 = await page(`?limit=2&before=${encodeURIComponent(p1.next!)}&before_note_id=${p1.nextId}`);
    expect(p2).toEqual({ ids: [4, 3], next: at(2), nextId: 70003 });
    // A `before` without milliseconds is normalised to the stored shape; `before` is exclusive.
    expect((await page("?limit=2&before=2026-10-02T10:02:00Z")).ids).toEqual([2, 1]);
    expect(await page(`?before=${encodeURIComponent(at(0))}`)).toEqual({ ids: [], next: null, nextId: null });
    expect((await page("?limit=500")).ids).toHaveLength(6);
    expect((await page("?limit=6")).next).toBe(at(0));

    for (const qs of ["?limit=0", "?limit=abc", "?limit=-1", "?limit=1.5", "?before=yesterday", "?deal_id=abc", "?deal_id=1234567890123",
      "?before_note_id=70001", `?before=${encodeURIComponent(at(2))}&before_note_id=abc`]) {
      const res = await get(`/api/audit${qs}`, admin);
      expect(res.status, qs).toBe(400);
      expect((await bodyOf(res)).error).toBe("bad_query");
    }

    // F17: a 5-row tie group (one indexer page shares a detected_at) straddling
    // limit=3. The compound cursor walks the whole set, no loss, no duplicate;
    // a plain `before` (old links) still answers, skipping the tie group it
    // cannot address, which is the documented caveat.
    for (const id of [11, 12, 13, 14, 15]) await seedAudit({ deal_id: id, detected_at: at(2.5) });
    const all = (await page("?limit=100")).ids;
    expect(all).toEqual([6, 5, 4, 15, 14, 13, 12, 11, 3, 2, 1]);
    const walked: number[] = [];
    let cursor: { next: string | null; nextId: number | null } = { next: null, nextId: null };
    let pages = 0;
    do {
      const qs = cursor.next ? `?limit=3&before=${encodeURIComponent(cursor.next)}&before_note_id=${cursor.nextId}` : "?limit=3";
      const p = await page(qs);
      walked.push(...p.ids);
      cursor = p;
      pages += 1;
    } while (cursor.next !== null && pages < 10);
    expect(pages).toBe(4);
    expect(walked).toEqual(all);
    expect(new Set(walked).size).toBe(all.length);
    expect((await page(`?limit=3&before=${encodeURIComponent(at(2.5))}`)).ids).toEqual([3, 2, 1]);
    // A cursor inside the tie group: older note_ids at the same instant first, then older instants.
    expect((await page(`?limit=3&before=${encodeURIComponent(at(2.5))}&before_note_id=70013`)).ids).toEqual([12, 11, 3]);
  });

  it("AUDIT-U-015: the documented shape -- mode, indexer with quota and the backfill cursor, counts_24h by detected_at, lanes plus unmapped, rows with a token-free pipedrive_url", async () => {
    // Empty database: the indexer is all-null, never an error.
    let res = await get("/api/audit", admin);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    let body = await bodyOf(res);
    expect(body.indexer).toEqual({
      cursor_day: null, cursor_offset: null, last_note_id: null, last_add_time: null, last_run_at: null,
      // Fix round 5b-2: + error_since (F97), null while healthy.
      pages_last_run: null, caught_up: false, last_error: null, error_since: null, quota_level: "ok", quota_percent: 72, backfill: null,
    });
    expect(body.counts_24h).toEqual({ flagged: 0, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0, reopen_eligible: 0 });
    expect(body.rows).toEqual([]);
    expect(body.next_before).toBeNull();

    const now = Date.now();
    const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
    await seedAudit({ deal_id: 801531, action: "pending", detected_at: ago(0.01) });
    await seedAudit({ deal_id: 801544, action: "would_create", detected_at: ago(1) });
    await seedAudit({ deal_id: 801557, action: "would_create", detected_at: ago(23) });
    // Outside the 24 h window: listed, not counted.
    await seedAudit({ deal_id: 801570, action: "created", detected_at: ago(25) });
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, pages_total, last_note_id, last_add_time, " +
        "last_run_at, pages_last_run) VALUES (?, ?, 140, 'caught_up', ?, 3, 1061234, '2026-10-02T14:31:05Z', '2026-10-02T14:40:02.000Z', 1)",
    ).bind(LIVE_CURSOR, TODAY, TODAY).run();

    body = await bodyOf(await get("/api/audit", admin));
    expect(body.ok).toBe(true);
    expect(body.mode).toEqual({ value: "shadow", updated_by: null, updated_at: "2026-10-02T00:00:00Z", history: [] });
    expect(body.indexer).toEqual({
      cursor_day: TODAY, cursor_offset: 140, last_note_id: 1061234, last_add_time: "2026-10-02T14:31:05Z",
      last_run_at: "2026-10-02T14:40:02.000Z", pages_last_run: 1, caught_up: true, last_error: null, error_since: null,
      quota_level: "ok", quota_percent: 72, backfill: null,
    });
    expect(body.counts_24h).toEqual({ flagged: 3, pending: 1, exists: 0, would_create: 2, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0,
      // F45: both would_create rows were DETECTED today but their notes are days old.
      reopen_eligible: 0 });
    expect(body.lanes.map((l: { key: string }) => l.key)).toEqual(["westi", "saleout", "salein", "plqi", "inlu", "bry", "unmapped"]);
    expect(body.lanes.at(-1)).toEqual({ key: "unmapped", label: "Unmapped" });
    expect(body.lanes.every((l: { label: unknown }) => typeof l.label === "string" && l.label.length > 0)).toBe(true);
    expect(body.rows.map((r: { deal_id: number }) => r.deal_id)).toEqual([801531, 801544, 801557, 801570]);
    expect(body.rows[0]).toMatchObject({
      deal_id: 801531, intent: "PHONE_REQUEST", note_id: 871531, person_id: 583000, lane: "plqi", action: "pending",
      checked_at: null, created_activity_id: null, existing_activity_id: null, ac_reply_status: null,
      verbatim: "Call me at 555-0134", attempts: 0, last_error: null, pipedrive_url: "https://example-co.pipedrive.com/deal/801531",
    });
    for (const k of ["note_add_time", "detected_at", "check_after"]) expect(body.rows[0]).toHaveProperty(k);
    expect(body.next_before).toBeNull();
    const text = JSON.stringify(body);
    expect(text).not.toContain("api_token");
    expect(text).not.toContain(PIPEDRIVE_TOKEN);
    expect(text).not.toContain("api.pipedrive.com");

    // A backfill in progress and an amber budget both show on the indexer (plan 4, test plan BACKFILL-U-006).
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, end_day, started_by, started_at, pages_total) " +
        "VALUES (?, ?, 300, 'paging', ?, ?, 'pedro@westpeak.example', '2026-10-02T15:00:00.000Z', 11)",
    ).bind(BACKFILL_CURSOR, dayAgo(12), dayAgo(14), TODAY).run();
    await h.seedQuota(600_000, 4_130_000);
    body = await bodyOf(await get("/api/audit", admin));
    expect(body.indexer.backfill).toEqual({
      status: "paging", day: dayAgo(12), end_day: TODAY, offset: 300, pages_total: 11,
      started_by: "pedro@westpeak.example", started_at: "2026-10-02T15:00:00.000Z", last_error: null,
      // F52: nothing touched this cursor in the last BACKFILL_RUNNING_SECONDS.
      running: false,
      // F94 (fix round 5b-2): no lease held, so no "available again" time.
      available_at: null,
    });
    expect(body.indexer).toMatchObject({ quota_level: "amber", quota_percent: 14, caught_up: true });
  });
});

describe("POST /api/admin/audit/backfill (BACKFILL-U-001..004)", () => {
  beforeEach(() => {
    // Midday UTC, Date only (Miniflare's proxies keep their real timers): yesterday is
    // then always a settled day (ACNOTES_DAY_ROLLOVER_HOURS), so the window's last day
    // can roll into `done` whatever the wall clock says when the suite runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  });

  /** The cron's first tick on an empty day: seeds the live cursor at TODAY
   *  (its seed_day is the backfill's exclusive end) through the real
   *  dispatch. The stub it installs delegates to whatever stub a case
   *  installs afterwards, so a later stubPipedrive() takes over cleanly. */
  const seedLive = async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    stubPipedrive({ notes: () => envelope([], paging(false)) });
    await h.tick(AUDIT_CRON);
    const live = await cursor(LIVE_CURSOR);
    expect(live).toMatchObject({ day: TODAY, seed_day: TODAY, end_day: null, status: "caught_up" });
    return live!;
  };
  const days = (calls: ReturnType<typeof stubPipedrive>) => notesCalls(calls).map((c) => c.query.start_date);

  it("BACKFILL-U-001: the first POST seeds ac_backfill at today-14 with end_day = the live seed day and pages that day; the live cursor is untouched", async () => {
    const live = await seedLive();
    const start = dayAgo(14);
    const calls = stubPipedrive({
      notes: (_start, day) => envelope([rawNote(5001, { deal_id: 801297, add_time: `${day} 09:00:00` })], paging(false)),
    });
    const before = Date.now();
    const res = await backfill(admin);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    // One short page on the start day, then the settled-day rollover ends the call.
    expect(days(calls)).toEqual([start]);
    expect(notesCalls(calls)[0].query).toMatchObject({ user_id: "1000107", start_date: start, end_date: start, start: "0", limit: "100" });
    expect(body).toEqual({
      ok: true, done: false, pages_this_call: 1, notes_indexed: 1, quota_level: "ok", last_error: null,
      cursor: { day: dayAgo(13), end_day: TODAY, offset: 0, status: "paging", pages_total: 1 },
    });
    const row = await cursor(BACKFILL_CURSOR);
    expect(row).toMatchObject({
      name: BACKFILL_CURSOR, day: dayAgo(13), offset: 0, status: "paging", seed_day: start, end_day: TODAY,
      started_by: "pedro@westpeak.example", pages_total: 1, pages_last_run: 1, last_note_id: 5001, last_add_time: `${start}T09:00:00Z`, last_error: null,
    });
    expect(Date.parse(String(row!.started_at))).toBeGreaterThanOrEqual(before);
    expect(await cursor(LIVE_CURSOR)).toEqual(live);
    expect(await h.env.DB.prepare("SELECT note_id, add_time FROM sdr_ac_notes").all()).toMatchObject({ results: [{ note_id: 5001, add_time: `${start}T09:00:00Z` }] });
    const list = await bodyOf(await get("/api/audit", admin));
    expect(list.indexer.backfill).toMatchObject({ status: "paging", day: dayAgo(13), end_day: TODAY, pages_total: 1, started_by: "pedro@westpeak.example" });
    expect(printed.some((l) => l.startsWith("sdr_intent_audit backfill {"))).toBe(true);
  });

  it("BACKFILL-U-002: every gate answers before any Pipedrive call -- no token 503, no live cursor 409, red/amber budget 409 with nothing fetched, D1 down 503", async () => {
    const calls = stubPipedrive({ notes: () => envelope([], paging(false)) });
    let res = await backfill(admin);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toBe("pipedrive_unconfigured");

    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    res = await backfill(admin);
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toBe("live_cursor_unseeded");
    expect(calls).toHaveLength(0);
    expect(await cursor(BACKFILL_CURSOR)).toBeNull();

    await h.tick(AUDIT_CRON);
    const seen = calls.length;
    expect(await cursor(LIVE_CURSOR)).not.toBeNull();
    await h.seedQuota(300_000, 4_130_000);
    res = await backfill(admin);
    expect(res.status).toBe(409);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "backfill_quota_red", quota_level: "red" });
    await h.seedQuota(600_000, 4_130_000);
    res = await backfill(admin);
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toBe("backfill_quota_amber");
    expect(calls).toHaveLength(seen);
    expect(await cursor(BACKFILL_CURSOR)).toBeNull();

    await h.seedQuota(3_000_000, 4_130_000);
    await h.env.DB.prepare("DROP TABLE sdr_ac_note_cursor").run();
    res = await backfill(admin);
    expect(res.status).toBe(503);
    expect((await bodyOf(res)).error).toBe("audit_unavailable");
    expect(calls).toHaveLength(seen);
  });

  it("BACKFILL-U-003: 100-row pages => exactly 8 /notes requests per POST; repeated POSTs resume where the last stopped; done at end_day; a POST after done starts a fresh run", async () => {
    await seedLive();
    let full = true;
    const calls = stubPipedrive({
      notes: (start) => (full ? notesPage(1_000_000 + start, 100, true, start + 100) : envelope([], paging(false))),
    });
    const start = dayAgo(14);

    let body = await bodyOf(await backfill(admin));
    expect(notesCalls(calls)).toHaveLength(BACKFILL_PAGES_PER_CALL);
    expect(notesCalls(calls).map((c) => c.query.start)).toEqual(["0", "100", "200", "300", "400", "500", "600", "700"]);
    expect(body).toMatchObject({ done: false, pages_this_call: 8, notes_indexed: 800, cursor: { day: start, offset: 800, status: "paging", pages_total: 8 } });

    body = await bodyOf(await backfill(admin));
    expect(notesCalls(calls)).toHaveLength(16);
    // Resumes one page behind the offset (the indexer's overlap rule); the re-read applies nothing.
    expect(notesCalls(calls).slice(8).map((c) => c.query.start)).toEqual(["700", "800", "900", "1000", "1100", "1200", "1300", "1400"]);
    expect(body).toMatchObject({ done: false, pages_this_call: 8, notes_indexed: 700, cursor: { day: start, offset: 1500, pages_total: 16 } });
    expect(days(calls).every((d) => d === start)).toBe(true);

    // Short pages from here: each POST finishes one settled day and rolls to the next.
    full = false;
    const posts: Record<string, any>[] = [];
    for (let i = 0; i < 20 && !(posts.at(-1)?.done ?? false); i++) posts.push(await bodyOf(await backfill(admin)));
    expect(posts).toHaveLength(14);
    expect(posts.map((p) => p.pages_this_call)).toEqual(Array(14).fill(1));
    expect(posts.at(-1)).toMatchObject({ done: true, cursor: { day: dayAgo(1), end_day: TODAY, status: "done", pages_total: 30 } });
    expect(days(calls).slice(16)).toEqual([start, ...Array.from({ length: 13 }, (_, i) => dayAgo(13 - i))]);
    expect(days(calls)).not.toContain(TODAY);
    expect(await cursor(BACKFILL_CURSOR)).toMatchObject({ status: "done", day: dayAgo(1), pages_total: 30 });

    // A done backfill can be re-run: the row is reset in place to a fresh window.
    body = await bodyOf(await backfill(admin));
    expect(body).toMatchObject({ done: false, pages_this_call: 1, cursor: { day: dayAgo(13), end_day: TODAY, offset: 0, status: "paging", pages_total: 1 } });
    expect(days(calls).at(-1)).toBe(start);
    expect(await cursor(BACKFILL_CURSOR)).toMatchObject({ status: "paging", seed_day: start, pages_total: 1, last_error: null });
  }, LOAD_SENSITIVE_MS);

  it("BACKFILL-U-004: tick(AUDIT_CRON) never requests a day before the live seed day and never reads or modifies the ac_backfill row", async () => {
    await seedLive();
    const calls = stubPipedrive({
      notes: (_start, day) => envelope([rawNote(6001 + Number(day.slice(-2)), { add_time: `${day} 11:00:00` })], paging(false)),
    });
    await backfill(admin);
    const snapshot = await cursor(BACKFILL_CURSOR);
    expect(snapshot).toMatchObject({ day: dayAgo(13), status: "paging" });
    const seen = notesCalls(calls).length;

    await h.tick(AUDIT_CRON);
    await h.tick(AUDIT_CRON);
    const ticked = days(calls).slice(seen);
    expect(ticked).toHaveLength(2);
    expect(ticked.every((d) => d === TODAY)).toBe(true);
    expect(await cursor(BACKFILL_CURSOR)).toEqual(snapshot);
    expect(await cursor(LIVE_CURSOR)).toMatchObject({ day: TODAY, status: "caught_up" });
    // The next admin POST resumes the backfill exactly where it stopped.
    const body = await bodyOf(await backfill(admin));
    expect(days(calls).at(-1)).toBe(dayAgo(13));
    expect(body.cursor).toMatchObject({ day: dayAgo(12), status: "paging", pages_total: 2 });
  });
});

describe("F52: the backfill always finishes, and GET /api/audit says when it is running", () => {
  beforeEach(() => {
    // 00:30Z on the live cursor's first day: the window's last day (yesterday)
    // is not settled until 02:00Z (ACNOTES_DAY_ROLLOVER_HOURS).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T00:30:00Z`));
  });
  afterEach(() => vi.useRealTimers());

  it("F52: clicked inside the rollover window -> done after one call per day, never a done:false loop; running true mid-run, false once done", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    stubPipedrive({ notes: () => envelope([], paging(false)) });
    await h.tick(AUDIT_CRON);
    expect(await cursor(LIVE_CURSOR)).toMatchObject({ seed_day: TODAY });
    const calls = stubPipedrive({ notes: () => envelope([], paging(false)) });
    let body: Record<string, any> = {};
    let n = 0;
    while (n < 30) {
      body = await bodyOf(await backfill(admin));
      n += 1;
      if (n === 1) expect((await bodyOf(await get("/api/audit", admin))).indexer.backfill.running).toBe(true);
      if (body.done) break;
    }
    expect(body).toMatchObject({ ok: true, done: true, cursor: { status: "done", day: dayAgo(1), end_day: TODAY } });
    expect(n).toBe(14);
    expect(notesCalls(calls).map((c) => c.query.start_date).at(-1)).toBe(dayAgo(1));
    expect((await bodyOf(await get("/api/audit", admin))).indexer.backfill).toMatchObject({ status: "done", running: false });
  });
});

describe("F45: counts_24h.reopen_eligible is the number the switch to active reopens", () => {
  it("F45: backfill-shaped rows (detected now, notes older than 24 h) are would_create but not reopen_eligible; PUT active reopens exactly reopen_eligible", async () => {
    const now = Date.now();
    const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString().replace(".000Z", "Z");
    const detected = new Date(now - 60_000).toISOString();
    await seedAudit({ deal_id: 801622, action: "would_create", note_add_time: ago(2), detected_at: detected });
    await seedAudit({ deal_id: 801635, action: "would_create", note_add_time: ago(23.5), detected_at: detected });
    await seedAudit({ deal_id: 846003, action: "would_create", note_add_time: ago(30), detected_at: detected });
    await seedAudit({ deal_id: 846004, action: "would_create", note_add_time: ago(200), detected_at: detected });
    // Recent note, other action: never reopened, never counted.
    await seedAudit({ deal_id: 846005, action: "exists", note_add_time: ago(1), detected_at: detected });

    const list = await bodyOf(await get("/api/audit", admin));
    expect(list.counts_24h).toMatchObject({ would_create: 4, reopen_eligible: 2, flagged: 5 });

    const res = await put({ mode: "active" }, admin);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).backfill).toEqual({ rows_reopened: list.counts_24h.reopen_eligible });
    const after = await bodyOf(await get("/api/audit", admin));
    expect(after.counts_24h).toMatchObject({ would_create: 2, pending: 2, reopen_eligible: 0 });
  });
});
