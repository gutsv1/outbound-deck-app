// SLA-U-014 -- GET /api/sla response metadata through the
// REAL router (createAuthHarness, admin session): the top-level key set and
// order, `days` echoed as a number for 7 and 14, `breach_hours` 4, the
// window {from, to} derived from the request clock (from = to - days*24h),
// `indexed_to` = the LIVE cursor's last_add_time when rows are in the window
// (null otherwise) and never the backfill cursor's, `complete` flipping with
// the matrix cursor variants S1-complete / S1-catching-up, Cache-Control
// no-store, and no extra keys.
//
// Cursor states are reached by the real mechanisms: the live cursor by
// h.tick(AUDIT_CRON) (the */10 cron), the backfill cursor by POST
// /api/admin/audit/backfill. Only the Seed S1 rollup rows (the matrix
// fixture) are written directly. Pipedrive answers ONLY while a tick or a
// backfill POST is in flight ("upstream open"); at every other moment --
// every GET /api/sla included -- a Pipedrive call throws, and JetHatch
// always throws. Nothing printed may carry a token.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { AUDIT_CRON, SLA_BREACH_HOURS } from "../types";
import { BACKFILL_CURSOR, LIVE_CURSOR, utcDay } from "../acnotes";
import { AC_USER, envelope, paging, rawNote, type AcCall } from "./helpers/acstub";

const TEST_ID = "SLA-U-014";
const JETHATCH_KEY = "test-jethatch-key";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SLOW = 90_000;

/** The exact top-level shape spec 4.3 documents, in the order sla.ts emits it. */
// Fix round 5b-2 (F122, on purpose): + cursor_exists, last_run_at.
const TOP_KEYS = ["ok", "days", "breach_hours", "indexed_to", "complete", "cursor_exists", "last_run_at", "window", "overall", "lanes", "breaches", "cap_locked"];
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The indexer stores Pipedrive's "YYYY-MM-DD HH:MM:SS" as ISO without millis. */
const ISO_SEC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// The fake clock T (Date only; Miniflare keeps its real timers): midday
// today, so every day before today is settled for the backfill rollover
// and the S1 rows "relative to T" land on today's live cursor day.
const TODAY = utcDay(new Date());
const T = new Date(`${TODAY}T12:00:00Z`);
const dayAgo = (n: number) => utcDay(new Date(T.getTime() - n * DAY_MS));
/** T + hours, in the indexer's second-precision ISO form. */
const at = (hours: number) => new Date(T.getTime() + hours * HOUR_MS).toISOString().replace(".000Z", "Z");

let h: AuthHarness;
let admin: string;
let printed: string[];
let calls: (AcCall & { phase: string })[];
let upstream: { open: boolean; phase: string };
/** What GET /notes answers for TODAY (the live cursor's day). */
let liveNotes: () => Response;

const cursor = (name: string) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, any>>();
const notesDays = (phase: string) => calls.filter((c) => c.phase === phase && c.path.endsWith("/notes")).map((c) => c.query.start_date);

/** A by-origin stub on top of the auth harness's own: Pipedrive is answered
 *  only while `upstream.open`, otherwise it THROWS; JetHatch always throws;
 *  everything else (the fake Google IdP, Mailgun, Miniflare's proxy) passes. */
function installUpstream(): void {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const jethatch = url.hostname.endsWith("jethatch.example");
    const pipedrive = url.hostname.endsWith("pipedrive.com");
    if (!jethatch && !pipedrive) return previous(input as RequestInfo, init);
    const call = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname,
      query: Object.fromEntries(url.searchParams), href: url.href, phase: upstream.phase,
    };
    calls.push(call);
    if (jethatch) throw new Error(`${TEST_ID}: JetHatch must never be called (${call.method} ${call.path})`);
    if (!upstream.open) throw new Error(`${TEST_ID}: Pipedrive called outside an index phase (${call.method} ${call.path})`);
    if (call.method !== "GET") throw new Error(`${TEST_ID}: unexpected Pipedrive write ${call.method} ${call.path}`);
    if (call.path.endsWith("/users/me")) return envelope({ id: AC_USER });
    if (call.path.endsWith("/notes")) {
      const day = call.query.start_date ?? "";
      if (day === TODAY) return liveNotes();
      // Backfill days: one reply-only filler note per day at 09:00, so the
      // backfill cursor's last_add_time is that day's 09:00 -- never the
      // live cursor's value -- and no rollup row gains a first_inbound_at.
      return envelope([rawNote(Number(day.replace(/-/g, "")), { add_time: `${day} 09:00:00` })], paging(false));
    }
    throw new Error(`${TEST_ID}: unexpected Pipedrive path ${call.path}`);
  });
}

async function withUpstream<R>(phase: string, run: () => Promise<R>): Promise<R> {
  upstream = { open: true, phase };
  try {
    return await run();
  } finally {
    upstream = { open: false, phase: "closed" };
  }
}

interface SlaAnswer {
  res: Response;
  text: string;
  body: Record<string, any>;
  /** Upstream calls recorded while the request was in flight. */
  upstreamCalls: number;
}

/** GET /api/sla as the admin, with the metadata invariants every 200 must hold. */
async function getSla(days: 7 | 14): Promise<SlaAnswer> {
  const before = calls.length;
  const res = await h.api("GET", `/api/sla?days=${days}`, { cookie: admin });
  const upstreamCalls = calls.length - before;
  const text = await res.text();
  const body = JSON.parse(text) as Record<string, any>;
  expect(res.status, `${TEST_ID} days=${days} status`).toBe(200);
  expect(res.headers.get("Cache-Control"), `${TEST_ID} days=${days} Cache-Control`).toBe("no-store");
  expect(res.headers.get("Content-Type"), `${TEST_ID} days=${days} Content-Type`).toBe("application/json");
  expect(upstreamCalls, `${TEST_ID} days=${days} upstream calls during GET`).toBe(0);
  // Key set AND order, both as parsed and as serialised bytes.
  expect(Object.keys(body), `${TEST_ID} days=${days} top-level keys`).toEqual(TOP_KEYS);
  expect(text.startsWith(`{"ok":true,"days":${days},"breach_hours":${SLA_BREACH_HOURS},"indexed_to":`), `${TEST_ID} days=${days} serialised prefix`).toBe(true);
  expect(body.ok).toBe(true);
  expect(typeof body.days, `${TEST_ID} days=${days} days is a number`).toBe("number");
  expect(body.days).toBe(days);
  expect(body.breach_hours).toBe(SLA_BREACH_HOURS);
  expect(body.breach_hours).toBe(4);
  expect(typeof body.complete).toBe("boolean");
  expect(body.indexed_to === null || ISO_SEC.test(body.indexed_to), `${TEST_ID} days=${days} indexed_to shape`).toBe(true);
  expect(Object.keys(body.window), `${TEST_ID} days=${days} window keys`).toEqual(["from", "to"]);
  expect(body.window.from).toMatch(ISO_MS);
  expect(body.window.to).toMatch(ISO_MS);
  expect(Date.parse(body.window.to) - Date.parse(body.window.from), `${TEST_ID} days=${days} to - from`).toBe(days * DAY_MS);
  expect(body.window.from).toBe(new Date(Date.parse(body.window.to) - days * DAY_MS).toISOString());
  return { res, text, body, upstreamCalls };
}

/** The window of a response taken under the frozen clock T. */
function expectWindowAt(body: Record<string, any>, clock: Date, days: 7 | 14): void {
  expect(body.window.to).toBe(clock.toISOString());
  expect(body.window.from).toBe(new Date(clock.getTime() - days * DAY_MS).toISOString());
}

/** Seed S1 (test-coverage-reply-sla.md), relative to T, written to the
 *  rollup directly as the matrix defines it. pd_pipeline_id is set so the
 *  indexer's deal lookup has nothing to fetch for these rows. */
async function seedS1(): Promise<void> {
  const rows: [number, string, number, number, number | null, Record<string, unknown>?][] = [
    // deal, lane, pipeline, first_inbound_at as hours from T, reply latency (h), extra
    [9001, "westi", 12, -48, 0.2],
    [9002, "westi", 12, -72, 0.5],
    [9003, "westi", 12, -120, 1.1],
    [9004, "westi", 12, -24, 6.0, { first_reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied" }],
    [9005, "plqi", 59, -9, null],
    [9006, "plqi", 59, -96, 0.4],
    [9007, "unmapped", 73, -144, 5.0],
    [9008, "saleout", 63, -288, 0.3, {
      cap_at: at(-240), cap_head: "FU#5 cap-final sent. Thread: Rapune (ASA Rotu Ubum)",
      inbound_after_cap_at: at(-240 + 90.6), reply_after_cap_at: at(-240 + 90.6 + 2),
      reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d",
    }],
    [9009, "bry", 45, -240, 0.7],
    [9010, "inlu", 37, -2, null],
    [9011, "inlu", 37, -192, 4.0],
  ];
  for (const [deal, lane, pipeline, inboundH, reply, extra = {}] of rows) {
    const cols: Record<string, unknown> = {
      deal_id: deal, lane, lane_source: "pipeline", first_inbound_at: at(inboundH), first_inbound_head: "Prospect replied",
      first_reply_at: reply === null ? null : at(inboundH + reply),
      first_reply_head: reply === null ? null : "Reply sent",
      pd_pipeline_id: pipeline, pd_status: "open", pd_lookup_attempts: 3, pd_looked_up_at: T.toISOString(),
      updated_at: T.toISOString(), ...extra,
    };
    const names = Object.keys(cols);
    await h.env.DB.prepare(
      `INSERT INTO sdr_ac_deal_rollup (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).bind(...names.map((n) => cols[n])).run();
  }
}

function expectS1Totals(body: Record<string, any>, days: 7 | 14): void {
  if (days === 14) {
    expect(body.overall).toEqual({ inbound: 11, answered: 9, unanswered: 2, p50_hours: 0.7, p90_hours: 6.0, breaching: 3, breach_percent: 33.3 });
    expect(body.breaches.map((b: any) => b.deal_id)).toEqual([9005, 9004, 9007]);
    expect(body.cap_locked.map((c: any) => [c.deal_id, c.gap_hours])).toEqual([[9008, 90.6]]);
  } else {
    expect(body.overall).toEqual({ inbound: 8, answered: 6, unanswered: 2, p50_hours: 0.5, p90_hours: 6.0, breaching: 3, breach_percent: 50 });
    expect(body.breaches.map((b: any) => b.deal_id)).toEqual([9005, 9004, 9007]);
    expect(body.cap_locked).toEqual([]);
  }
  expect(body.lanes.map((l: any) => l.lane)).toEqual(["westi", "saleout", "salein", "plqi", "inlu", "bry", "unmapped"]);
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  // Both secrets SET: a stray upstream call would reach the stub and throw,
  // instead of being short-circuited by an unconfigured gate.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  // 72 %: `ok`, so the audit tick and the backfill route pass the budget gate without a probe.
  await h.seedQuota(3_000_000, 4_130_000);
  calls = [];
  upstream = { open: false, phase: "closed" };
  liveNotes = () => envelope([], paging(false));
  installUpstream();
  printed = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
    expect(line).not.toContain(JETHATCH_KEY);
    expect(line).not.toContain("sdr_sla_read_failed");
  }
  expect(calls.filter((c) => c.phase === "closed"), `${TEST_ID}: upstream calls outside index phases`).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

describe(`${TEST_ID}: GET /api/sla response metadata`, () => {
  it(`${TEST_ID} A: S0-empty (cron never ran) -- exact key set and order, days 7/14 echoed as numbers, breach_hours 4, window from = to - days*24h on the frozen request clock, indexed_to null, complete false, no-store, no extra keys`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    expect(await cursor(LIVE_CURSOR)).toBeNull();
    expect(await cursor(BACKFILL_CURSOR)).toBeNull();

    for (const days of [14, 7] as const) {
      const { body, text } = await getSla(days);
      expectWindowAt(body, T, days);
      expect(body.indexed_to).toBeNull();
      expect(body.complete).toBe(false);
      expect(body.overall).toEqual({ inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null });
      expect(body.lanes).toHaveLength(7);
      expect(body.breaches).toEqual([]);
      expect(body.cap_locked).toEqual([]);
      // The whole metadata block, byte for byte.
      const from = new Date(T.getTime() - days * DAY_MS).toISOString();
      expect(text.startsWith(
        `{"ok":true,"days":${days},"breach_hours":4,"indexed_to":null,"complete":false,"cursor_exists":false,"last_run_at":null,"window":{"from":"${from}","to":"${T.toISOString()}"},"overall":{`,
      )).toBe(true);
    }
    // The clock moving moves the window with it: same request a minute later.
    vi.setSystemTime(new Date(T.getTime() + 60_000));
    const later = await getSla(7);
    expectWindowAt(later.body, new Date(T.getTime() + 60_000), 7);
  });

  it(`${TEST_ID} B: real clock -- window.to is the request's own time (bracketed by Date.now before/after), from = to - days*24h, consecutive requests never go backwards`, async () => {
    let previousTo = 0;
    for (const days of [7, 14, 7] as const) {
      const before = Date.now();
      const { body } = await getSla(days);
      const after = Date.now();
      const to = Date.parse(body.window.to);
      expect(to).toBeGreaterThanOrEqual(before);
      expect(to).toBeLessThanOrEqual(after);
      expect(to).toBeGreaterThanOrEqual(previousTo);
      previousTo = to;
      expect(Date.parse(body.window.from)).toBe(to - days * DAY_MS);
    }
  });

  it(`${TEST_ID} C-E: cursor journey -- live cursor via real AUDIT_CRON ticks (indexed_to = its last_add_time once rows exist, null before), S1-catching-up via one backfill POST (complete false, indexed_to unaffected by ac_backfill), S1-complete via POSTs to done (complete true), then a live page that moves / breaks / recovers the live cursor`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    // F67: the beforeEach reading carries the WALL clock; at a faked T it is
    // stale (or in the future) and the gate would probe /users/me. Re-seed it
    // as fresh at T so the ticks below only ever page /notes.
    await h.seedQuota(3_000_000, 4_130_000, T.toISOString());

    // ── C1: the cron's first tick seeds the live cursor at TODAY and indexes
    // today's short page: two reply-only notes, the last at T-5min.
    liveNotes = () => envelope([
      rawNote(8001, { add_time: `${TODAY} 09:30:00` }),
      rawNote(8002, { add_time: `${TODAY} 11:55:00` }),
    ], paging(false));
    await withUpstream("tick-1", () => h.tick(AUDIT_CRON));
    expect(notesDays("tick-1")).toEqual([TODAY]);
    const live1 = await cursor(LIVE_CURSOR);
    expect(live1).toMatchObject({
      name: LIVE_CURSOR, day: TODAY, seed_day: TODAY, status: "caught_up", offset: 2,
      last_note_id: 8002, last_add_time: `${TODAY}T11:55:00Z`, last_error: null,
    });
    expect(live1!.last_add_time).toBe(at(-5 / 60));
    expect(await cursor(BACKFILL_CURSOR), "the cron never creates ac_backfill").toBeNull();
    // Those two notes made rollup rows WITHOUT a first_inbound_at: no SLA rows yet.
    expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_deal_rollup WHERE first_inbound_at IS NOT NULL").first<{ n: number }>())
      .toEqual({ n: 0 });

    // C1 response: a live cursor with a last_add_time but no rows in the window
    // -> indexed_to is that last_add_time (F30 fixed: no rows guard); complete
    // stays false -- the window starts before the live seed day, no backfill.
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expectWindowAt(body, T, days);
      expect(body.indexed_to, `C1 days=${days} indexed_to with cursor but no rows`).toBe(`${TODAY}T11:55:00Z`);
      expect(body.complete).toBe(false);
      expect(body.overall.inbound).toBe(0);
    }

    // ── C2: Seed S1 rows land; indexed_to now reads the live cursor.
    await seedS1();
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expectWindowAt(body, T, days);
      expect(body.indexed_to, `C2 days=${days} indexed_to`).toBe(live1!.last_add_time);
      expect(body.indexed_to).toBe(`${TODAY}T11:55:00Z`);
      // Live caught_up but no backfill row and from-day < seed_day -> not complete.
      expect(body.complete, `C2 days=${days} complete without a backfill`).toBe(false);
      expectS1Totals(body, days);
    }

    // ── D: S1-catching-up -- one admin POST seeds ac_backfill at today-14 and
    // pages that day: status paging, its own last_add_time (today-14 09:00).
    const post1 = await withUpstream("backfill-1", () => h.api("POST", "/api/admin/audit/backfill", { cookie: admin }));
    expect(post1.status).toBe(200);
    expect(await post1.json()).toMatchObject({ ok: true, done: false, cursor: { status: "paging", end_day: TODAY } });
    expect(notesDays("backfill-1")).toEqual([dayAgo(14)]);
    const backfillPaging = await cursor(BACKFILL_CURSOR);
    expect(backfillPaging).toMatchObject({
      name: BACKFILL_CURSOR, status: "paging", seed_day: dayAgo(14), end_day: TODAY, day: dayAgo(13),
      last_add_time: `${dayAgo(14)}T09:00:00Z`, started_by: "pedro@westpeak.example",
    });
    expect(backfillPaging!.last_add_time).not.toBe(live1!.last_add_time);
    expect(await cursor(LIVE_CURSOR), "the backfill POST leaves the live cursor untouched").toEqual(live1);
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expectWindowAt(body, T, days);
      expect(body.complete, `D (S1-catching-up) days=${days} complete`).toBe(false);
      expect(body.indexed_to, `D days=${days} indexed_to is the LIVE cursor`).toBe(live1!.last_add_time);
      expect(body.indexed_to).not.toBe(backfillPaging!.last_add_time);
      expectS1Totals(body, days);
    }

    // ── E1: S1-complete -- POST until done (one settled day per call).
    const posts: Record<string, any>[] = [];
    await withUpstream("backfill-rest", async () => {
      for (let i = 0; i < 20 && !(posts.at(-1)?.done ?? false); i++) {
        const res = await h.api("POST", "/api/admin/audit/backfill", { cookie: admin });
        expect(res.status).toBe(200);
        posts.push((await res.json()) as Record<string, any>);
      }
    });
    expect(posts.at(-1)).toMatchObject({ ok: true, done: true, cursor: { status: "done", day: dayAgo(1), end_day: TODAY } });
    expect(posts).toHaveLength(13);
    expect(notesDays("backfill-rest")).toEqual(Array.from({ length: 13 }, (_, i) => dayAgo(13 - i)));
    const backfillDone = await cursor(BACKFILL_CURSOR);
    expect(backfillDone).toMatchObject({ status: "done", last_add_time: `${dayAgo(1)}T09:00:00Z` });
    expect(backfillDone!.last_add_time).not.toBe(live1!.last_add_time);
    expect(await cursor(LIVE_CURSOR)).toEqual(live1);
    // The filler notes never gave a rollup row an inbound: S1 is still the whole window.
    expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_deal_rollup WHERE first_inbound_at IS NOT NULL").first<{ n: number }>())
      .toEqual({ n: 11 });
    for (const days of [14, 7] as const) {
      const { body, text } = await getSla(days);
      expectWindowAt(body, T, days);
      expect(body.complete, `E1 (S1-complete) days=${days} complete`).toBe(true);
      expect(body.indexed_to, `E1 days=${days} indexed_to is the LIVE cursor, not ac_backfill`).toBe(live1!.last_add_time);
      expect(body.indexed_to).not.toBe(backfillDone!.last_add_time);
      expectS1Totals(body, days);
      const from = new Date(T.getTime() - days * DAY_MS).toISOString();
      expect(text.startsWith(
        `{"ok":true,"days":${days},"breach_hours":4,"indexed_to":"${TODAY}T11:55:00Z","complete":true,"cursor_exists":true,"last_run_at":${JSON.stringify(live1!.last_run_at ?? null)},"window":{"from":"${from}","to":"${T.toISOString()}"},"overall":{"inbound":${days === 14 ? 11 : 8},`,
      ), `E1 days=${days} serialised metadata block`).toBe(true);
    }

    // ── E2: the next live tick re-reads today's page with one newer note
    // (T-2min): indexed_to follows the live cursor; ac_backfill is untouched.
    liveNotes = () => envelope([
      rawNote(8001, { add_time: `${TODAY} 09:30:00` }),
      rawNote(8002, { add_time: `${TODAY} 11:55:00` }),
      rawNote(8003, { add_time: `${TODAY} 11:58:00` }),
    ], paging(false));
    await withUpstream("tick-2", () => h.tick(AUDIT_CRON));
    expect(notesDays("tick-2")).toEqual([TODAY]);
    const live2 = await cursor(LIVE_CURSOR);
    expect(live2).toMatchObject({ status: "caught_up", offset: 3, last_note_id: 8003, last_add_time: `${TODAY}T11:58:00Z` });
    expect(await cursor(BACKFILL_CURSOR)).toEqual(backfillDone);
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expect(body.indexed_to, `E2 days=${days} indexed_to moved with the live cursor`).toBe(`${TODAY}T11:58:00Z`);
      expect(body.complete).toBe(true);
      expectS1Totals(body, days);
    }

    // ── E3: a full page then a Pipedrive 500 leaves the live cursor PAGING
    // mid-day (last_add_time = the page's newest note, last_error set):
    // complete false even with a done backfill; indexed_to still the live value.
    liveNotes = () => envelope(Array.from({ length: 100 }, (_, i) => rawNote(9_000_000 + i)), paging(true, 100));
    let liveCalls = 0;
    const fullThenFail = liveNotes;
    liveNotes = () => (++liveCalls === 1 ? fullThenFail() : new Response(JSON.stringify({ success: false, error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } }));
    await withUpstream("tick-3", () => h.tick(AUDIT_CRON));
    expect(notesDays("tick-3")).toEqual([TODAY, TODAY]);
    const live3 = await cursor(LIVE_CURSOR);
    expect(live3).toMatchObject({ status: "paging", offset: 100, last_note_id: 9_000_099, last_add_time: `${TODAY}T11:39:00Z` });
    expect(live3!.last_error).not.toBeNull();
    expect(await cursor(BACKFILL_CURSOR)).toEqual(backfillDone);
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expect(body.complete, `E3 days=${days} complete while the live cursor pages`).toBe(false);
      expect(body.indexed_to, `E3 days=${days} indexed_to`).toBe(`${TODAY}T11:39:00Z`);
      expectWindowAt(body, T, days);
    }

    // ── E4: recovery -- the next tick gets a short page (one note at T-1min),
    // the cursor is caught_up again and the page reports complete again.
    liveNotes = () => envelope([rawNote(8004, { add_time: `${TODAY} 11:59:00` })], paging(false));
    await withUpstream("tick-4", () => h.tick(AUDIT_CRON));
    const live4 = await cursor(LIVE_CURSOR);
    expect(live4).toMatchObject({ status: "caught_up", last_note_id: 8004, last_add_time: `${TODAY}T11:59:00Z`, last_error: null });
    expect(await cursor(BACKFILL_CURSOR)).toEqual(backfillDone);
    for (const days of [14, 7] as const) {
      const { body } = await getSla(days);
      expect(body.complete, `E4 days=${days} complete after recovery`).toBe(true);
      expect(body.indexed_to).toBe(`${TODAY}T11:59:00Z`);
      expectS1Totals(body, days);
    }

    // Every phase stayed inside its own upstream window; ticks only ever asked for TODAY's notes.
    expect(calls.filter((c) => c.phase.startsWith("tick") && c.path.endsWith("/notes")).every((c) => c.query.start_date === TODAY)).toBe(true);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  }, SLOW);
});
