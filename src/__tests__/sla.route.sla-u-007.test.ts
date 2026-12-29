// SLA-U-007: GET /api/sla route gates -- admin only, days
// validation, 503 on D1 failure, zero upstream calls. Independent QA suite;
// it does not touch sla.test.ts. Everything goes through the REAL router via
// createAuthHarness() (Miniflare D1, real migrations, real index.ts).
//
// Pinned from src/sla.ts handleSla + src/index.ts as shipped:
//   router: no cookie -> 401 unauthenticated before any D1 statement;
//           session lookup is the only statement for a signed-in caller;
//   handler order: admin gate -> days validation -> three D1 reads -> body;
//   days: the literal strings "7" and "14" only (URLSearchParams.get = FIRST
//         value of a repeated key); anything else incl. absent -> 400 bad_days
//         {ok:false,error:"bad_days"} (no default, no `field` key);
//   503: {ok:false,error:"sla_unavailable"} (no last_error key; the diagnostic
//        is the console.warn line `sdr_sla_read_failed <= 200 chars`).
//
// D1 failure is injected three ways:
//   1. a Proxy-based fault wrapper swapped in for env.DB that logs every
//      statement and throws for statements naming selected SLA tables;
//   2. DROP TABLE on the real database (one table per fresh harness);
//   3. a throw on the Nth SLA-table statement only.
// Pipedrive AND JetHatch are stubbed BY ORIGIN and THROW on any call; both
// secrets are set so no `unconfigured` gate can mask a call that would
// otherwise go out. Nothing printed or returned may carry a token.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { JETHATCH_API_BASE_DEFAULT, PIPEDRIVE_API_BASE_DEFAULT, SLA_BREACH_HOURS } from "../types";

const TEST_ID = "SLA-U-007";
const JETHATCH_KEY = "test-jethatch-key";

// ── D1 fault injection (Proxy) ────────────────────────────────────────────

/** The three tables handleSla reads. The session lookup (sdr_sessions /
 *  sdr_users) is deliberately NOT an SLA statement. */
const SLA_TABLES = ["sdr_ac_deal_rollup", "sdr_lanes", "sdr_ac_note_cursor"] as const;
type SlaTable = (typeof SLA_TABLES)[number];
const tablesIn = (sql: string): SlaTable[] => SLA_TABLES.filter((t) => sql.includes(t));

interface Executed {
  sql: string;
  via: "first" | "all" | "run" | "raw" | "batch";
  /** 1-based position among SLA-table executions since the last reset(). */
  sla_n: number | null;
  threw: boolean;
}

interface FaultyDb {
  db: D1Database;
  /** Every executed statement (a batch is one entry), in order. */
  log: Executed[];
  /** Tables whose statements throw. */
  tables: Set<SlaTable>;
  /** When set, ONLY the Nth SLA-table execution throws (tables ignored). */
  nth: number | null;
  reset(): void;
  slaLog(): Executed[];
  seq(): string[];
}

function faultyDb(real: D1Database): FaultyDb {
  let n = 0;
  const state: FaultyDb = {
    db: real,
    log: [],
    tables: new Set<SlaTable>(),
    nth: null,
    reset() {
      state.log.length = 0;
      state.tables.clear();
      state.nth = null;
      n = 0;
    },
    slaLog: () => state.log.filter((e) => e.sla_n !== null),
    seq: () => state.slaLog().map((e) => `${e.via}:${tablesIn(e.sql).join("+")}`),
  };

  const check = (sql: string, via: Executed["via"]): void => {
    const hit = tablesIn(sql);
    if (hit.length === 0) {
      state.log.push({ sql, via, sla_n: null, threw: false });
      return;
    }
    n += 1;
    const throws = state.nth !== null ? n === state.nth : hit.some((t) => state.tables.has(t));
    state.log.push({ sql, via, sla_n: n, threw: throws });
    if (throws) throw new Error(`D1_ERROR: simulated outage on ${hit.join("+")} (sla statement #${n}, ${via})`);
  };

  // proxy -> real statement, so batch() can hand Miniflare its own objects.
  const unwrap = new WeakMap<object, { real: D1PreparedStatement; sql: string }>();
  const EXEC = new Set(["first", "all", "run", "raw"]);

  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrapStmt(target.bind(...values), sql);
        if (typeof prop === "string" && EXEC.has(prop)) {
          return (...args: unknown[]) => {
            check(sql, prop as Executed["via"]);
            return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    unwrap.set(proxy, { real: stmt, sql });
    return proxy;
  };

  state.db = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrapStmt(target.prepare(sql), sql);
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          const entries = stmts.map((s) => unwrap.get(s) ?? { real: s, sql: "?" });
          check(entries.map((e) => e.sql).join(" ;; "), "batch");
          return target.batch(entries.map((e) => e.real));
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return state;
}

// ── Fixtures ──────────────────────────────────────────────────────────────

let h: AuthHarness;
let real: D1Database;
let admin: string;
let member: string;
let printed: string[];
let upstreamCalls: string[];

const get = (path: string, cookie: string | null) => h.api("GET", path, { cookie });
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;
const hoursAgo = (hours: number, now = Date.now()) => new Date(now - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const dayOf = (iso: string) => iso.slice(0, 10);

interface RollupSeed {
  deal_id: number; lane?: string; inbound: string; reply?: string | null;
  cap_at?: string | null; cap_head?: string | null; inbound_after_cap_at?: string | null;
  reply_after_cap_at?: string | null; reply_after_cap_head?: string | null;
}
const seedRollup = (r: RollupSeed) =>
  real.prepare(
    "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, lane_source, first_inbound_at, first_inbound_head, first_reply_at, " +
      "first_reply_head, cap_at, cap_head, inbound_after_cap_at, reply_after_cap_at, reply_after_cap_head, updated_at) " +
      "VALUES (?, ?, 'pipeline', ?, 'inbound head', ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      r.deal_id, r.lane ?? "westi", r.inbound, r.reply ?? null, r.reply ? "reply head" : null,
      r.cap_at ?? null, r.cap_head ?? null, r.inbound_after_cap_at ?? null,
      r.reply_after_cap_at ?? null, r.reply_after_cap_head ?? null, r.inbound,
    )
    .run();

const seedCursor = (name: string, status: string, seedDay: string, lastAddTime: string | null) =>
  real.prepare(
    "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, pages_total, last_add_time) VALUES (?, ?, 0, ?, ?, 1, ?)",
  )
    .bind(name, seedDay, status, seedDay, lastAddTime)
    .run();

/** Common headers every /api/sla answer must carry, whatever the status. */
function expectJsonNoStore(res: Response, label: string): void {
  expect(res.headers.get("Cache-Control"), `${label}: Cache-Control`).toBe("no-store");
  expect(res.headers.get("Content-Type"), `${label}: Content-Type`).toBe("application/json");
}

async function expectBadDays(res: Response, label: string): Promise<void> {
  expect(res.status, label).toBe(400);
  expectJsonNoStore(res, label);
  const body = await bodyOf(res);
  expect(body, `${label}: exact body`).toEqual({ ok: false, error: "bad_days" });
  expect(Object.keys(body).sort(), `${label}: key set`).toEqual(["error", "ok"]);
}

/** The degraded answer, byte-shape checked: exactly {ok,error}, no partial
 *  overall/lanes/window beside it, no-store, token-free, no stack. */
async function expectUnavailable(res: Response, label: string): Promise<void> {
  expect(res.status, label).toBe(503);
  expectJsonNoStore(res, label);
  const text = await res.text();
  const body = JSON.parse(text) as Record<string, any>;
  expect(Object.keys(body).sort(), `${label}: no partial body`).toEqual(["error", "ok"]);
  expect(body, label).toEqual({ ok: false, error: "sla_unavailable" });
  expect(text, `${label}: no stack trace`).not.toMatch(/\\n\s+at /);
  for (const secret of ["api_token", PIPEDRIVE_TOKEN, JETHATCH_KEY, "pipedrive.com", "jethatch.example"]) {
    expect(text, `${label}: token-free body`).not.toContain(secret);
  }
}

/** The warn line handleSla prints on the 503 path: tagged, bounded, token-free. */
function expectReadFailedLogged(label: string, contains?: string): string {
  const lines = printed.filter((l) => l.startsWith("sdr_sla_read_failed"));
  expect(lines.length, `${label}: exactly one sdr_sla_read_failed line`).toBe(1);
  const detail = lines[0].slice("sdr_sla_read_failed ".length);
  expect(detail.length, `${label}: detail <= 200 chars`).toBeLessThanOrEqual(200);
  expect(detail, `${label}: no stack trace in the log`).not.toMatch(/\n\s+at /);
  if (contains) expect(detail, label).toContain(contains);
  return lines[0];
}

// Fix round 5b-2 (F122, on purpose): + cursor_exists, last_run_at.
const HAPPY_KEYS = ["breach_hours", "breaches", "cap_locked", "complete", "cursor_exists", "days", "indexed_to", "lanes", "last_run_at", "ok", "overall", "window"];
const BUCKET_KEYS = ["answered", "breach_percent", "breaching", "inbound", "p50_hours", "p90_hours", "unanswered"]; // breach_percent: F28
const LANE_KEYS = ["label", "lane", ...BUCKET_KEYS].sort();
const BREACH_KEYS_ANSWERED = ["deal_id", "first_reply_at", "inbound_at", "lane", "latency_hours", "pipedrive_url", "reply_head"];
const BREACH_KEYS_OPEN = [...BREACH_KEYS_ANSWERED, "open_hours"].sort();
const CAP_KEYS = ["cap_at", "cap_head", "deal_id", "gap_hours", "inbound_after_cap_at", "lane", "pipedrive_url", "reply_after_cap_at", "reply_after_cap_head"];
const LANE_ORDER = ["westi", "saleout", "salein", "plqi", "inlu", "bry", "unmapped"];

beforeEach(async () => {
  h = await createAuthHarness();
  real = h.env.DB;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  // Both secrets SET so an `unconfigured` short-circuit cannot hide a call;
  // base URLs left at their production defaults so the origin stub below
  // is what any escaped call would hit.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  delete h.env.PIPEDRIVE_API_BASE;
  delete h.env.JETHATCH_API_BASE;

  // Pipedrive + JetHatch by origin, THROWING: nothing in this suite may call them.
  upstreamCalls = [];
  const upstreamHosts = [new URL(PIPEDRIVE_API_BASE_DEFAULT).hostname, new URL(JETHATCH_API_BASE_DEFAULT).hostname];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (upstreamHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host.split(".").slice(-2).join(".")}`))) {
      upstreamCalls.push(`${(init?.method ?? "GET").toUpperCase()} ${url.hostname}${url.pathname}`);
      throw new Error(`${TEST_ID}: unexpected upstream call ${url.hostname}${url.pathname}`);
    }
    return previous(input as RequestInfo, init);
  });

  printed = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  for (const line of printed) {
    for (const secret of ["api_token", PIPEDRIVE_TOKEN, JETHATCH_KEY]) expect(line, "token-free log").not.toContain(secret);
  }
  expect(upstreamCalls, "zero Pipedrive / JetHatch calls on every request in this suite").toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

// ── Cases ─────────────────────────────────────────────────────────────────

describe(`${TEST_ID}: GET /api/sla route gates -- admin only, days validation, 503 on D1 failure, zero upstream calls`, () => {
  it(`${TEST_ID} (1) gates before any D1 read: anonymous 401 with zero statements, member 403 with only the session and permission lookups, admin bad days 400 before any SLA statement -- all with every SLA table down; /api/health and /api/me stay 200`, async () => {
    const fault = faultyDb(real);
    h.env.DB = fault.db;
    for (const t of SLA_TABLES) fault.tables.add(t);

    // Anonymous: the router answers from the cookie alone.
    for (const path of ["/api/sla", "/api/sla?days=7", "/api/sla?days=abc"]) {
      fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
      const res = await get(path, null);
      expect(res.status, path).toBe(401);
      expectJsonNoStore(res, path);
      expect(await bodyOf(res), path).toEqual({ ok: false, error: "unauthenticated" });
      expect(fault.log, `${path}: no D1 statement for an anonymous request`).toEqual([]);
    }
    // A cookie that matches no session row is still 401 (one lookup, no SLA statement).
    fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
    const stale = await get("/api/sla?days=7", "not-a-real-session-token");
    expect(stale.status).toBe(401);
    expect(fault.log.length).toBe(1);
    expect(fault.slaLog()).toEqual([]);

    // Member: admin_required comes before days validation and before any SLA table.
    for (const path of ["/api/sla", "/api/sla?days=7", "/api/sla?days=14", "/api/sla?days=abc"]) {
      fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
      const res = await get(path, member);
      expect(res.status, path).toBe(403);
      expectJsonNoStore(res, path);
      expect(await bodyOf(res), path).toEqual({ ok: false, error: "admin_required" });
      expect(fault.slaLog(), `${path}: no SLA-table statement for a member`).toEqual([]);
      expect(fault.log.length, `${path}: session and page-permission lookups only`).toBe(2);
      expect(fault.log[1].sql).toContain("sdr_page_perms");
      expect(fault.log[0].via).toBe("first");
      expect(fault.log[0].sql).toContain("sdr_sessions");
      expect(fault.log[0].sql).toContain("sdr_users");
    }

    // Admin with a bad / absent days: validation answers before D1 -> 400, not 503.
    for (const path of ["/api/sla", "/api/sla?days=abc", "/api/sla?days=0"]) {
      fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
      await expectBadDays(await get(path, admin), `${path} with every SLA table down`);
      expect(fault.slaLog(), `${path}: no SLA-table statement on a 400`).toEqual([]);
      expect(fault.log.length, `${path}: session lookup only`).toBe(1);
    }
    expect(printed.filter((l) => l.startsWith("sdr_sla_read_failed"))).toEqual([]);

    // Admin with a good days: the first SLA statement throws -> 503.
    fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
    await expectUnavailable(await get("/api/sla?days=14", admin), "GET days=14 with every SLA table down");
    expect(fault.slaLog().length).toBe(1);
    expect(fault.slaLog()[0].threw).toBe(true);
    expectReadFailedLogged("every table down", "simulated outage on sdr_ac_deal_rollup");

    // Wrong method falls through the router: 404 not_found, no SLA statement.
    fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
    const post = await h.api("POST", "/api/sla?days=7", { cookie: admin, body: {} });
    expect(post.status).toBe(404);
    expect(await bodyOf(post)).toEqual({ ok: false, error: "not_found" });
    expect(fault.slaLog()).toEqual([]);

    // ... while the product's other routes are untouched, same harness, same fault.
    fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
    const health = await get("/api/health", null);
    expect(health.status).toBe(200);
    expect(await bodyOf(health)).toEqual({ ok: true, db: true, r2: true });
    const me = await get("/api/me", admin);
    expect(me.status).toBe(200);
    expect(await bodyOf(me)).toEqual({ ok: true, user: { email: "pedro@westpeak.example", name: "Seeded User", role: "admin", client_id: null, client_name: null } });
    const meMember = await get("/api/me", member);
    expect(meMember.status).toBe(200);
    expect((await bodyOf(meMember)).user).toMatchObject({ role: "member", client_id: CLIENT_ID });
    expect(fault.slaLog(), "health + me touch no SLA table").toEqual([]);
    console.info(`${TEST_ID} evidence: gates with every SLA table down -> anon 401 (0 stmts), member 403 (1 stmt: sdr_sessions), admin bad days 400 (0 SLA stmts), admin days=14 503, POST 404, /api/health 200, /api/me 200`);
  }, 30_000);

  it(`${TEST_ID} (2) days accepted set pinned from code: only the literal "7" and "14" (first value of a repeated key); absent/0/30/-7/abc/7.0/" 7 "/07/empty -> 400 bad_days {ok:false,error:"bad_days"}; every answer is no-store JSON`, async () => {
    const fault = faultyDb(real);
    h.env.DB = fault.db;

    const accepted: Array<[string, 7 | 14]> = [
      ["/api/sla?days=7", 7],
      ["/api/sla?days=14", 14],
      ["/api/sla?days=7&days=14", 7],     // repeated key: FIRST value wins
      ["/api/sla?days=14&days=7", 14],
      ["/api/sla?days=7&days=abc", 7],    // a bad SECOND value is ignored
      ["/api/sla?days=14&tab=caplocked", 14],
      ["/api/sla?tab=overview&days=7", 7],
    ];
    for (const [path, days] of accepted) {
      fault.reset();
      const res = await get(path, admin);
      expect(res.status, path).toBe(200);
      expectJsonNoStore(res, path);
      const body = await bodyOf(res);
      expect(body.ok, path).toBe(true);
      expect(body.days, path).toBe(days);
      expect(Object.keys(body).sort(), `${path}: key set`).toEqual(HAPPY_KEYS);
      expect(fault.seq(), `${path}: the three D1 reads, in order`).toEqual(["all:sdr_ac_deal_rollup", "all:sdr_lanes", "all:sdr_ac_note_cursor"]);
    }

    const rejected = [
      "/api/sla",                          // absent: no default
      "/api/sla?days=",                    // empty
      "/api/sla?days",                     // key without value
      "/api/sla?days=0",
      "/api/sla?days=30",
      "/api/sla?days=-7",
      "/api/sla?days=abc",
      "/api/sla?days=7.0",
      "/api/sla?days=%207%20",             // " 7 "
      "/api/sla?days=07",
      "/api/sla?days=7%0A",                // trailing newline
      "/api/sla?days=1e1",
      "/api/sla?days=7,14",
      "/api/sla?days=abc&days=7",          // repeated key: a bad FIRST value is the one read
      "/api/sla?days=21&days=7&days=14",   // repeated key: first = 21
      "/api/sla?Days=7",                   // case-sensitive key
      "/api/sla?d=7",
      "/api/sla?days[]=7",
    ];
    for (const path of rejected) {
      fault.reset();
      await expectBadDays(await get(path, admin), path);
      expect(fault.slaLog(), `${path}: no SLA-table statement on a 400`).toEqual([]);
    }
    expect(printed.filter((l) => l.startsWith("sdr_sla_read_failed")), "a 400 is not a read failure").toEqual([]);
    console.info(`${TEST_ID} evidence: accepted=${JSON.stringify(accepted.map(([p]) => p))} rejected=${JSON.stringify(rejected)}`);
  }, 30_000);

  it(`${TEST_ID} (3) happy path key set exactly as documented (spec 4.3): top-level, overall, lanes[] (six lanes + unmapped last), breaches[] answered/open shapes, cap_locked[] shape, window echo, token-free pipedrive_url; days=7 narrows the window; empty index -> complete:false, indexed_to:null, zero counts`, async () => {
    // Empty index first: 200, zero counts, lanes still present.
    let res = await get("/api/sla?days=14", admin);
    expect(res.status).toBe(200);
    expectJsonNoStore(res, "empty index");
    let body = await bodyOf(res);
    expect(Object.keys(body).sort()).toEqual(HAPPY_KEYS);
    expect(body).toMatchObject({ ok: true, days: 14, breach_hours: SLA_BREACH_HOURS, indexed_to: null, complete: false, breaches: [], cap_locked: [] });
    expect(body.overall).toEqual({ inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null });
    expect(body.lanes.map((l: { lane: string }) => l.lane)).toEqual(LANE_ORDER);
    expect(body.lanes.at(-1)).toEqual({ lane: "unmapped", label: "Unmapped", inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null });
    expect(Object.keys(body.window).sort()).toEqual(["from", "to"]);
    expect(Date.parse(body.window.to) - Date.parse(body.window.from)).toBe(14 * 86_400_000);
    expect(Math.abs(Date.now() - Date.parse(body.window.to))).toBeLessThan(60_000);

    // Seed: an answered breach (60 h), an open breach (9.7 h), a cap-locked
    // deal answered in 1 h whose inbound is 300 h ago (inside 14 d, outside 7 d),
    // an unmapped deal, and one deal 20 d ago that is outside both windows.
    const now = Date.now();
    await seedRollup({ deal_id: 801466, lane: "westi", inbound: hoursAgo(100, now), reply: hoursAgo(40, now) });
    await seedRollup({ deal_id: 801609, lane: "plqi", inbound: hoursAgo(9.7, now), reply: null });
    await seedRollup({
      deal_id: 800218, lane: "westi", inbound: hoursAgo(300, now), reply: hoursAgo(299, now),
      cap_at: hoursAgo(250, now), cap_head: "FU#5 cap-final sent", inbound_after_cap_at: hoursAgo(160, now),
      reply_after_cap_at: hoursAgo(159, now), reply_after_cap_head: "Scenario E reply",
    });
    await seedRollup({ deal_id: 900001, lane: "unmapped", inbound: hoursAgo(2, now), reply: hoursAgo(1, now) });
    await seedRollup({ deal_id: 900002, lane: "bry", inbound: hoursAgo(20 * 24, now), reply: hoursAgo(20 * 24 - 1, now) });
    const lastAddTime = hoursAgo(0.5, now);
    await seedCursor("ac_notes", "caught_up", dayOf(hoursAgo(30 * 24, now)), lastAddTime);
    await seedCursor("ac_backfill", "done", dayOf(hoursAgo(30 * 24, now)), null);

    res = await get("/api/sla?days=14", admin);
    expect(res.status).toBe(200);
    expectJsonNoStore(res, "seeded 14d");
    const text = await res.text();
    body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(HAPPY_KEYS);
    expect(body).toMatchObject({ ok: true, days: 14, breach_hours: 4, indexed_to: lastAddTime, complete: true });
    expect(Object.keys(body.overall).sort()).toEqual(BUCKET_KEYS);
    expect(body.overall).toEqual({ inbound: 4, answered: 3, unanswered: 1, p50_hours: 1, p90_hours: 60, breaching: 2, breach_percent: 66.7 });
    expect(body.lanes).toHaveLength(7);
    expect(body.lanes.map((l: { lane: string }) => l.lane)).toEqual(LANE_ORDER);
    for (const lane of body.lanes) expect(Object.keys(lane).sort(), `lane ${lane.lane}`).toEqual(LANE_KEYS);
    expect(body.lanes[0]).toEqual({ lane: "westi", label: "Westi", inbound: 2, answered: 2, unanswered: 0, p50_hours: 1, p90_hours: 60, breaching: 1, breach_percent: 50 });
    expect(body.lanes[3]).toEqual({ lane: "plqi", label: "plqi", inbound: 1, answered: 0, unanswered: 1, p50_hours: null, p90_hours: null, breaching: 1, breach_percent: null });
    expect(body.lanes[5]).toMatchObject({ lane: "bry", label: "Bry", inbound: 0 });
    expect(body.lanes[6]).toEqual({ lane: "unmapped", label: "Unmapped", inbound: 1, answered: 1, unanswered: 0, p50_hours: 1, p90_hours: 1, breaching: 0, breach_percent: 0 });
    // breaches: open first, then answered by latency desc.
    expect(body.breaches.map((b: { deal_id: number }) => b.deal_id)).toEqual([801609, 801466]);
    expect(Object.keys(body.breaches[0]).sort()).toEqual(BREACH_KEYS_OPEN);
    expect(body.breaches[0]).toMatchObject({ deal_id: 801609, lane: "plqi", first_reply_at: null, latency_hours: null, open_hours: 9.7, reply_head: null, pipedrive_url: "https://example-co.pipedrive.com/deal/801609" });
    expect(Object.keys(body.breaches[1]).sort()).toEqual(BREACH_KEYS_ANSWERED);
    expect(body.breaches[1]).toEqual({ deal_id: 801466, lane: "westi", inbound_at: hoursAgo(100, now), first_reply_at: hoursAgo(40, now), latency_hours: 60, reply_head: "reply head", pipedrive_url: "https://example-co.pipedrive.com/deal/801466" });
    expect(body.cap_locked).toHaveLength(1);
    expect(Object.keys(body.cap_locked[0]).sort()).toEqual(CAP_KEYS);
    expect(body.cap_locked[0]).toEqual({
      deal_id: 800218, lane: "westi", cap_at: hoursAgo(250, now), cap_head: "FU#5 cap-final sent",
      inbound_after_cap_at: hoursAgo(160, now), gap_hours: 90, reply_after_cap_at: hoursAgo(159, now),
      reply_after_cap_head: "Scenario E reply", pipedrive_url: "https://example-co.pipedrive.com/deal/800218",
    });
    for (const secret of ["api_token", PIPEDRIVE_TOKEN, JETHATCH_KEY]) expect(text, "token-free body").not.toContain(secret);
    expect(text).not.toContain("/api/v1");

    // days=7: the 300 h deal drops out (and with it the only cap-locked row).
    res = await get("/api/sla?days=7", admin);
    expect(res.status).toBe(200);
    body = await bodyOf(res);
    expect(Object.keys(body).sort()).toEqual(HAPPY_KEYS);
    expect(body).toMatchObject({ ok: true, days: 7, indexed_to: lastAddTime, complete: true });
    expect(body.overall).toEqual({ inbound: 3, answered: 2, unanswered: 1, p50_hours: 1, p90_hours: 60, breaching: 2, breach_percent: 100 });
    expect(body.cap_locked).toEqual([]);
    expect(Date.parse(body.window.to) - Date.parse(body.window.from)).toBe(7 * 86_400_000);
    console.info(`${TEST_ID} evidence: happy-path keys=${JSON.stringify(Object.keys(body).sort())} overall14=${JSON.stringify({ inbound: 4, answered: 3, unanswered: 1, p50_hours: 1, p90_hours: 60, breaching: 2 })} breaches14=[801609 open 9.7h, 801466 60h] cap_locked14=[800218 gap 90h] cap_locked7=[]`);
  }, 30_000);

  it(`${TEST_ID} (4) fault wrapper: each of the three reads failing independently -> 503 sla_unavailable with no partial body; nothing runs after the throw; the Nth-statement throw N=1..3 is 503 and N=4 does not exist (200 again); /api/health and /api/me stay 200`, async () => {
    const now = Date.now();
    await seedRollup({ deal_id: 801466, inbound: hoursAgo(100, now), reply: hoursAgo(40, now) });
    await seedCursor("ac_notes", "caught_up", dayOf(hoursAgo(30 * 24, now)), hoursAgo(0.5, now));
    const fault = faultyDb(real);
    h.env.DB = fault.db;

    // Healthy first: 200 and the statement sequence.
    fault.reset();
    const healthy = await get("/api/sla?days=14", admin);
    expect(healthy.status).toBe(200);
    expect(fault.seq()).toEqual(["all:sdr_ac_deal_rollup", "all:sdr_lanes", "all:sdr_ac_note_cursor"]);
    console.info(`${TEST_ID} evidence: GET /api/sla SLA-table statement sequence = ${JSON.stringify(fault.seq())}`);

    for (const table of SLA_TABLES) {
      fault.reset();
      fault.tables.add(table);
      printed.length = 0;
      await expectUnavailable(await get("/api/sla?days=14", admin), `GET with ${table} failing`);
      const log = fault.slaLog();
      expect(log.at(-1)?.threw, table).toBe(true);
      expect(log.filter((e) => e.threw), table).toHaveLength(1);
      expect(tablesIn(log.at(-1)!.sql), table).toContain(table);
      const line = expectReadFailedLogged(table, `simulated outage on ${table}`);
      console.info(`${TEST_ID} evidence: ${table} failing -> 503 after ${log.length} SLA statement(s); log=${JSON.stringify(line)}`);
      // days=7 degrades the same way.
      fault.reset(); fault.tables.add(table); printed.length = 0;
      await expectUnavailable(await get("/api/sla?days=7", admin), `GET days=7 with ${table} failing`);
      expectReadFailedLogged(`${table} days=7`);
    }

    // Nth statement only: partial results already collected never leak.
    for (let nth = 1; nth <= 3; nth++) {
      fault.reset();
      fault.nth = nth;
      printed.length = 0;
      await expectUnavailable(await get("/api/sla?days=14", admin), `GET throwing on SLA statement #${nth}`);
      const log = fault.slaLog();
      expect(log, `#${nth}`).toHaveLength(nth);
      expect(log.slice(0, nth - 1).every((e) => !e.threw), `#${nth}: the first ${nth - 1} succeeded`).toBe(true);
      expect(log[nth - 1].threw, `#${nth}`).toBe(true);
      expectReadFailedLogged(`#${nth}`, `sla statement #${nth}`);
    }
    fault.reset();
    fault.nth = 4;
    printed.length = 0;
    const ok = await get("/api/sla?days=14", admin);
    expect(ok.status).toBe(200);
    const body = await bodyOf(ok);
    expect(Object.keys(body).sort()).toEqual(HAPPY_KEYS);
    expect(body.overall).toMatchObject({ inbound: 1, answered: 1, breaching: 1 });
    expect(body.breaches.map((b: { deal_id: number }) => b.deal_id)).toEqual([801466]);
    expect(fault.slaLog()).toHaveLength(3);
    expect(printed.filter((l) => l.startsWith("sdr_sla_read_failed"))).toEqual([]);

    // Other routes under the same fault (all three tables down).
    fault.reset(); for (const t of SLA_TABLES) fault.tables.add(t);
    expect((await get("/api/health", null)).status).toBe(200);
    expect(await bodyOf(await get("/api/health", null))).toEqual({ ok: true, db: true, r2: true });
    expect((await get("/api/me", admin)).status).toBe(200);
    await expectUnavailable(await get("/api/sla?days=7", admin), "GET days=7 with every SLA table down");
  }, 30_000);

  for (const table of SLA_TABLES) {
    it(`${TEST_ID} (5) DROP TABLE ${table} on the real database -> GET /api/sla 503 sla_unavailable, D1's own message only in the token-free log line, /api/health and /api/me still 200`, async () => {
      const now = Date.now();
      await seedRollup({ deal_id: 801466, inbound: hoursAgo(100, now), reply: hoursAgo(40, now) });
      await seedCursor("ac_notes", "caught_up", dayOf(hoursAgo(30 * 24, now)), hoursAgo(0.5, now));
      // Healthy before the drop.
      expect((await get("/api/sla?days=14", admin)).status).toBe(200);
      await real.prepare(`DROP TABLE ${table}`).run();

      for (const path of ["/api/sla?days=14", "/api/sla?days=7"]) {
        printed.length = 0;
        await expectUnavailable(await get(path, admin), `${path} after DROP TABLE ${table}`);
        const line = expectReadFailedLogged(`${path} after DROP ${table}`, `no such table: ${table}`);
        console.info(`${TEST_ID} evidence: DROP TABLE ${table} -> ${path} 503; log=${JSON.stringify(line)}`);
      }
      // Gates and validation still answer first.
      expect((await get("/api/sla?days=14", null)).status).toBe(401);
      expect((await get("/api/sla?days=14", member)).status).toBe(403);
      await expectBadDays(await get("/api/sla", admin), `absent days after DROP TABLE ${table}`);

      // Health and /api/me do not depend on the dropped table.
      const health = await get("/api/health", null);
      expect(health.status).toBe(200);
      expect(await bodyOf(health)).toEqual({ ok: true, db: true, r2: true });
      expect((await get("/api/me", admin)).status).toBe(200);
      expect((await get("/api/me", member)).status).toBe(200);
    }, 30_000);
  }
});
