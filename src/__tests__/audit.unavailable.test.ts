// AUD-AUDIT-U-024: GET /api/audit degrades to 503
// `audit_unavailable` when D1 is unavailable, and its 24-hour counts are
// windowed. Independent QA suite -- it does not touch audit.routes.test.ts.
//
// D1 failure is injected three ways, all against the real router through
// createAuthHarness():
//   1. a fault-injecting wrapper swapped in for env.DB whose prepare()/
//      batch()/first()/all()/run() throw for statements that name selected
//      audit tables (one table at a time, then all five);
//   2. a dropped table on the real database (sdr_intent_audit,
//      sdr_ac_note_cursor, sdr_settings -- one per fresh harness);
//   3. a throw on the Nth audit-table statement only, so the handler has
//      already collected partial results when the failure lands.
// Pipedrive is stubbed BY ORIGIN and THROWS on any call: no Pipedrive request
// is expected on any of these paths. The token IS set on the env so the
// `pipedrive_unconfigured` gate cannot mask a call that would otherwise go
// out. Nothing printed may carry the token.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { BACKFILL_CURSOR, LIVE_CURSOR, utcDay } from "../acnotes";
import { readAuditMode } from "../audit";

const TEST_ID = "AUD-AUDIT-U-024";

// ── D1 fault injection ─────────────────────────────────────────────────────

/** Every table GET /api/audit, PUT /api/audit/mode and the backfill POST read
 *  or write. A statement is "an audit statement" when it names one of them;
 *  the session lookup (sdr_sessions / sdr_users) is deliberately not. */
const AUDIT_TABLES = ["sdr_intent_audit", "sdr_lanes", "sdr_ac_note_cursor", "sdr_pipedrive_quota", "sdr_settings"] as const;
type AuditTable = (typeof AUDIT_TABLES)[number];
const tablesIn = (sql: string): AuditTable[] => AUDIT_TABLES.filter((t) => sql.includes(t));

interface Executed {
  sql: string;
  via: "first" | "all" | "run" | "raw" | "batch";
  /** 1-based position among audit-table executions since the last reset(). */
  audit_n: number | null;
  threw: boolean;
}

interface FaultyDb {
  db: D1Database;
  /** Every executed statement (a batch is one entry), in order. */
  log: Executed[];
  /** Tables whose statements throw. */
  tables: Set<AuditTable>;
  /** When set, ONLY the Nth audit-table execution throws (tables ignored). */
  nth: number | null;
  reset(): void;
  auditLog(): Executed[];
}

function faultyDb(real: D1Database): FaultyDb {
  const state: FaultyDb = {
    db: real,
    log: [],
    tables: new Set<AuditTable>(),
    nth: null,
    reset() {
      state.log.length = 0;
      state.tables.clear();
      state.nth = null;
      n = 0;
    },
    auditLog: () => state.log.filter((e) => e.audit_n !== null),
  };
  let n = 0;

  const check = (sql: string, via: Executed["via"]): void => {
    const hit = tablesIn(sql);
    if (hit.length === 0) {
      state.log.push({ sql, via, audit_n: null, threw: false });
      return;
    }
    n += 1;
    const throws = state.nth !== null ? n === state.nth : hit.some((t) => state.tables.has(t));
    state.log.push({ sql, via, audit_n: n, threw: throws });
    if (throws) throw new Error(`D1_ERROR: simulated outage on ${hit.join("+")} (audit statement #${n}, ${via})`);
  };

  class Stmt {
    constructor(readonly real: D1PreparedStatement, readonly sql: string) {}
    bind(...values: unknown[]): Stmt {
      return new Stmt(this.real.bind(...values), this.sql);
    }
    first(colName?: string): Promise<unknown> {
      check(this.sql, "first");
      return colName === undefined ? this.real.first() : this.real.first(colName);
    }
    all(): Promise<D1Result> {
      check(this.sql, "all");
      return this.real.all();
    }
    run(): Promise<D1Result> {
      check(this.sql, "run");
      return this.real.run();
    }
    raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
      check(this.sql, "raw");
      return this.real.raw(options as { columnNames?: false });
    }
  }

  const db = {
    prepare: (sql: string) => new Stmt(real.prepare(sql), sql),
    batch: (stmts: D1PreparedStatement[]) => {
      const mine = stmts as unknown as Stmt[];
      check(mine.map((s) => s.sql).join(" ;; "), "batch");
      return real.batch(mine.map((s) => s.real));
    },
    exec: (q: string) => real.exec(q),
    dump: () => real.dump(),
    withSession: (c?: D1SessionBookmark | D1SessionConstraint) => real.withSession(c),
  };
  state.db = db as unknown as D1Database;
  return state;
}

// ── Fixtures ───────────────────────────────────────────────────────────────

let h: AuthHarness;
let real: D1Database;
let admin: string;
let member: string;
let printed: string[];
let pdCalls: string[];

const TODAY = utcDay(new Date());
const get = (path: string, cookie: string | null) => h.api("GET", path, { cookie });
const put = (body: unknown, cookie: string | null) => h.api("PUT", "/api/audit/mode", { cookie, body });
const backfill = (cookie: string | null) => h.api("POST", "/api/admin/audit/backfill", { cookie });
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;

const seedAudit = (dealId: number, action: string, detectedAt: string, lane = "plqi") =>
  real.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, " +
      "check_after, action, verbatim) VALUES (?, 'PHONE_REQUEST', ?, 583000, ?, ?, ?, ?, ?, 'Call me at 555-0134')",
  )
    .bind(dealId, 70000 + dealId, lane, detectedAt, detectedAt, detectedAt, action)
    .run();

/** The live cursor the backfill route needs to get past 409 live_cursor_unseeded. */
const seedLiveCursor = () =>
  real.prepare(
    "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, pages_total) VALUES (?, ?, 0, 'caught_up', ?, 1)",
  )
    .bind(LIVE_CURSOR, TODAY, TODAY)
    .run();

/** The degraded answer, byte-shape checked: exactly {ok,error,last_error},
 *  no rows/counts/mode leaking beside it, no-store, token-free, no stack. */
async function expectUnavailable(res: Response, label: string): Promise<Record<string, any>> {
  expect(res.status, label).toBe(503);
  expect(res.headers.get("Cache-Control"), label).toBe("no-store");
  expect(res.headers.get("Content-Type"), label).toBe("application/json");
  const text = await res.text();
  const body = JSON.parse(text) as Record<string, any>;
  expect(Object.keys(body).sort(), `${label}: no partial body`).toEqual(["error", "last_error", "ok"]);
  expect(body.ok, label).toBe(false);
  expect(body.error, label).toBe("audit_unavailable");
  expect(typeof body.last_error, label).toBe("string");
  expect(body.last_error.length, label).toBeLessThanOrEqual(200);
  expect(body.last_error, `${label}: no stack trace`).not.toMatch(/\n\s+at /);
  expect(text, `${label}: no stack trace`).not.toMatch(/\\n\s+at /);
  for (const secret of ["api_token", PIPEDRIVE_TOKEN, "pipedrive.com"]) expect(text, `${label}: token-free`).not.toContain(secret);
  return body;
}

beforeEach(async () => {
  h = await createAuthHarness();
  real = h.env.DB;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  // 72 %: `ok`, so a backfill that reaches the budget gate would pass it
  // from the cache without a probe -- any Pipedrive call is then a bug.
  await h.seedQuota(3_000_000, 4_130_000);
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;

  // Pipedrive by origin, THROWING: nothing in this suite may call it.
  pdCalls = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.hostname.endsWith("pipedrive.com")) {
      pdCalls.push(`${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`);
      throw new Error(`${TEST_ID}: unexpected Pipedrive call ${url.pathname}`);
    }
    return previous(input as RequestInfo, init);
  });

  printed = [];
  for (const level of ["log", "warn"] as const) {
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
  expect(pdCalls, "no Pipedrive call on any degraded path").toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

// ── Cases ──────────────────────────────────────────────────────────────────

describe(`${TEST_ID}: GET /api/audit degrades to 503 when D1 is unavailable`, () => {
  it(`${TEST_ID} (1) every query the list depends on fails independently => 503 audit_unavailable; PUT and the backfill degrade the same way for the tables they touch`, async () => {
    await seedAudit(801531, "pending", new Date().toISOString());
    await seedLiveCursor();
    const fault = faultyDb(real);
    h.env.DB = fault.db;

    // Healthy first: 200, and the list's audit statements in order.
    fault.reset();
    const healthy = await get("/api/audit", admin);
    expect(healthy.status).toBe(200);
    const sequence = fault.auditLog().map((e) => `${e.via}:${tablesIn(e.sql).join("+")}`);
    console.info(`${TEST_ID} evidence: GET /api/audit audit-table statement sequence = ${JSON.stringify(sequence)}`);
    expect(sequence).toEqual([
      "batch:sdr_intent_audit+sdr_lanes",
      "first:sdr_ac_note_cursor",
      "first:sdr_ac_note_cursor",
      "first:sdr_pipedrive_quota",
      "first:sdr_settings",
      // F112: the switch history, never fatal (see (2)).
      "all:sdr_settings",
      // F84 (fix round 5b-3): the last Retry failed (sdr_settings_log), read last, never fatal.
      "first:sdr_settings",
    ]);

    for (const table of AUDIT_TABLES) {
      fault.reset();
      fault.tables.add(table);
      const body = await expectUnavailable(await get("/api/audit", admin), `GET with ${table} failing`);
      expect(body.last_error, table).toContain(`simulated outage on`);
      expect(body.last_error, table).toContain(table);
      // The failing statement is the LAST audit statement executed: nothing ran after the throw.
      const log = fault.auditLog();
      expect(log.at(-1)?.threw, table).toBe(true);
      expect(log.filter((e) => e.threw), table).toHaveLength(1);
    }

    // PUT /api/audit/mode: settings read/write and the reopen UPDATE on sdr_intent_audit.
    for (const table of ["sdr_settings", "sdr_intent_audit"] as const) {
      fault.reset();
      fault.tables.add(table);
      await expectUnavailable(await put({ mode: "active" }, admin), `PUT with ${table} failing`);
    }
    const modeAfter = await readAuditMode(h.env);
    console.info(`${TEST_ID} evidence: stored mode after PUT active failed on the reopen UPDATE = ${modeAfter}`);
    await real.prepare("UPDATE sdr_settings SET value = 'shadow' WHERE key = 'intent_audit.mode'").run();

    // POST backfill: live cursor read, then the quota cache -- both before any Pipedrive call.
    for (const table of ["sdr_ac_note_cursor", "sdr_pipedrive_quota"] as const) {
      fault.reset();
      fault.tables.add(table);
      await expectUnavailable(await backfill(admin), `backfill with ${table} failing`);
      expect(pdCalls, table).toEqual([]);
    }
    expect(await real.prepare("SELECT COUNT(*) AS n FROM sdr_ac_note_cursor WHERE name = ?").bind(BACKFILL_CURSOR).first<{ n: number }>()).toEqual({ n: 0 });
  }, 30_000);

  it(`${TEST_ID} (2) a throw on the Nth statement only: partial results already collected never leak; the 6th and 7th positions (the F112 history read, the F84 last-retry read) are tolerated and the list is 200 again`, async () => {
    const now = Date.now();
    await seedAudit(801531, "pending", new Date(now - 60_000).toISOString());
    await seedAudit(801544, "would_create", new Date(now - 3_600_000).toISOString());
    await seedLiveCursor();
    const fault = faultyDb(real);
    h.env.DB = fault.db;

    for (let nth = 1; nth <= 5; nth++) {
      fault.reset();
      fault.nth = nth;
      const res = await get("/api/audit", admin);
      const body = await expectUnavailable(res, `GET throwing on audit statement #${nth}`);
      expect(body.last_error).toContain(`audit statement #${nth}`);
      const log = fault.auditLog();
      expect(log, `#${nth}`).toHaveLength(nth);
      expect(log.slice(0, nth - 1).every((e) => !e.threw), `#${nth}: the first ${nth - 1} succeeded`).toBe(true);
      expect(log[nth - 1].threw, `#${nth}`).toBe(true);
    }
    fault.reset();
    fault.nth = 6;
    const ok = await get("/api/audit", admin);
    expect(ok.status).toBe(200);
    const body = await bodyOf(ok);
    // F112: an unreadable switch history is an empty one, never a 503.
    expect(body.mode.history).toEqual([]);
    expect(body.rows.map((r: { deal_id: number }) => r.deal_id)).toEqual([801531, 801544]);
    // reopen_eligible (F45): the would_create row's note is 1 h old.
    expect(body.counts_24h).toEqual({ flagged: 2, pending: 1, exists: 0, would_create: 1, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0, reopen_eligible: 1 });
    expect(fault.auditLog()).toHaveLength(7);

    // F84: the 7th, the last Retry failed read, is tolerated the same way.
    fault.reset();
    fault.nth = 7;
    const ok7 = await get("/api/audit", admin);
    expect(ok7.status).toBe(200);
    expect((await bodyOf(ok7)).failed).toEqual({ open: 0, stale: 0, stale_deals: [], last_retry: null });
    expect(fault.auditLog()).toHaveLength(7);

    // PUT active throwing on its Nth statement: 1 = mode read, 2 = mode write, 3 = reopen.
    for (let nth = 1; nth <= 3; nth++) {
      await real.prepare("UPDATE sdr_settings SET value = 'shadow' WHERE key = 'intent_audit.mode'").run();
      fault.reset();
      fault.nth = nth;
      await expectUnavailable(await put({ mode: "active" }, admin), `PUT throwing on audit statement #${nth}`);
      const stored = await real.prepare("SELECT value FROM sdr_settings WHERE key = 'intent_audit.mode'").first<{ value: string }>();
      const reopened = await real.prepare("SELECT action FROM sdr_intent_audit WHERE deal_id = 801544").first<{ action: string }>();
      console.info(`${TEST_ID} evidence: PUT active failed on statement #${nth} (${fault.auditLog().at(-1)?.via}:${tablesIn(fault.auditLog().at(-1)?.sql ?? "").join("+")}) -> stored mode=${stored?.value}, deal 801544 action=${reopened?.action}`);
    }

    // Backfill throwing on its Nth statement: live cursor read, quota read, backfill cursor read -- all before Pipedrive.
    for (let nth = 1; nth <= 3; nth++) {
      fault.reset();
      fault.nth = nth;
      await expectUnavailable(await backfill(admin), `backfill throwing on audit statement #${nth}`);
      expect(pdCalls).toEqual([]);
    }
  }, 30_000);

  it(`${TEST_ID} (3) with every audit table down: anonymous is 401 with zero D1 statements, a member is 403 before any audit statement, /api/health and /api/me stay 200 while GET /api/audit is 503`, async () => {
    const fault = faultyDb(real);
    h.env.DB = fault.db;
    for (const t of AUDIT_TABLES) fault.tables.add(t);

    // Anonymous: the gate answers from the cookie alone.
    for (const res of [await get("/api/audit", null), await put({ mode: "active" }, null), await backfill(null)]) {
      expect(res.status).toBe(401);
      expect((await bodyOf(res)).error).toBe("unauthenticated");
    }
    expect(fault.log, "no D1 statement for an anonymous request").toEqual([]);

    // Member: the session lookup (and the page permission, where the page gate asks) are the only statements; the refusal comes before any audit table.
    const refused = async (res: Response, error: string): Promise<void> => {
      expect(res.status).toBe(403);
      expect((await bodyOf(res)).error).toBe(error);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    };
    await refused(await get("/api/audit", member), "admin_required");
    await refused(await put({ mode: "active" }, member), "forbidden_page");
    await refused(await backfill(member), "admin_required");
    expect(fault.auditLog(), "no audit-table statement for a member").toEqual([]);
    expect(fault.log.map((e) => (e.sql.match(/sdr_sessions|sdr_page_perms/) || [e.sql])[0]))
      .toEqual(["sdr_sessions", "sdr_page_perms", "sdr_sessions", "sdr_page_perms", "sdr_sessions"]);

    // Admin: the list is down ...
    await expectUnavailable(await get("/api/audit", admin), "GET with every audit table failing");
    await expectUnavailable(await get("/api/audit?lane=plqi&limit=5", admin), "GET (filtered) with every audit table failing");
    await expectUnavailable(await put({ mode: "active" }, admin), "PUT with every audit table failing");
    await expectUnavailable(await backfill(admin), "backfill with every audit table failing");
    // ... query validation still answers first (no D1 needed): 400, not 503.
    const bad = await get("/api/audit?limit=0", admin);
    expect(bad.status).toBe(400);
    expect((await bodyOf(bad)).error).toBe("bad_query");

    // ... while the product's other routes are untouched, same harness, same fault.
    const health = await get("/api/health", null);
    expect(health.status).toBe(200);
    expect(await bodyOf(health)).toEqual({ ok: true, db: true, r2: true });
    const me = await get("/api/me", admin);
    expect(me.status).toBe(200);
    expect(await bodyOf(me)).toEqual({ ok: true, user: { email: "pedro@westpeak.example", name: "Seeded User", role: "admin", client_id: null, client_name: null } });
    const meMember = await get("/api/me", member);
    expect(meMember.status).toBe(200);
    expect((await bodyOf(meMember)).user).toMatchObject({ role: "member", client_id: CLIENT_ID });
  }, 30_000);

  for (const table of ["sdr_intent_audit", "sdr_ac_note_cursor", "sdr_settings"] as const) {
    it(`${TEST_ID} (4) DROP TABLE ${table} on the real database => GET /api/audit 503 audit_unavailable, D1's own message token-free, no stack trace`, async () => {
      await seedAudit(801531, "pending", new Date().toISOString());
      await seedLiveCursor();
      await real.prepare(`DROP TABLE ${table}`).run();

      const body = await expectUnavailable(await get("/api/audit", admin), `GET after DROP TABLE ${table}`);
      expect(body.last_error).toMatch(/no such table/);
      expect(body.last_error).toContain(table);
      console.info(`${TEST_ID} evidence: DROP TABLE ${table} -> GET /api/audit 503 last_error=${JSON.stringify(body.last_error)}`);

      if (table === "sdr_ac_note_cursor") {
        await expectUnavailable(await backfill(admin), `backfill after DROP TABLE ${table}`);
        expect(pdCalls).toEqual([]);
      } else {
        await expectUnavailable(await put({ mode: "active" }, admin), `PUT after DROP TABLE ${table}`);
      }
      if (table === "sdr_settings") expect(await readAuditMode(h.env)).toBe("shadow");

      // Health and /api/me do not depend on the dropped table.
      expect((await get("/api/health", null)).status).toBe(200);
      expect((await get("/api/me", admin)).status).toBe(200);
    }, 30_000);
  }

  it(`${TEST_ID} (5) counts_24h is windowed on detected_at: rows detected 23 h and 25 h ago count only the 23 h one per action; skipped_stale and skipped_closed keys are present even at 0; lanes[] lists unmapped last`, async () => {
    const now = Date.now();
    const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
    const actions = ["pending", "exists", "would_create", "created", "skipped_closed", "skipped_stale", "failed"];
    let dealId = 801479;
    for (const action of actions) {
      await seedAudit(++dealId, action, ago(23));
      await seedAudit(++dealId, action, ago(25), "unmapped");
    }

    let res = await get("/api/audit", admin);
    expect(res.status).toBe(200);
    let body = await bodyOf(res);
    expect(body.counts_24h).toEqual({
      flagged: 7, pending: 1, exists: 1, would_create: 1, created: 1, skipped_closed: 1, skipped_stale: 1, failed: 1,
      // F45: by note_add_time (= detected_at here): the 23 h would_create row only.
      reopen_eligible: 1,
    });
    expect(Object.keys(body.counts_24h).sort()).toEqual(
      ["created", "exists", "failed", "flagged", "pending", "reopen_eligible", "skipped_closed", "skipped_stale", "would_create"],
    );
    // The 25 h rows are still LISTED (newest first), just not counted.
    expect(body.rows).toHaveLength(14);
    expect(body.rows.slice(0, 7).every((r: { detected_at: string }) => r.detected_at === ago(23))).toBe(true);
    expect(body.rows.slice(7).every((r: { detected_at: string }) => r.detected_at === ago(25))).toBe(true);
    expect(body.lanes.at(-1)).toEqual({ key: "unmapped", label: "Unmapped" });
    expect(body.lanes.map((l: { key: string }) => l.key)).toEqual(["westi", "saleout", "salein", "plqi", "inlu", "bry", "unmapped"]);

    // Empty 24 h window: every key present at 0 (the UI tiles divide by these).
    await real.prepare("DELETE FROM sdr_intent_audit WHERE detected_at = ?").bind(ago(23)).run();
    body = await bodyOf(await get("/api/audit", admin));
    expect(body.counts_24h).toEqual({
      flagged: 0, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0,
      reopen_eligible: 0,
    });
    expect(body.rows).toHaveLength(7);
    expect(body.lanes.at(-1)).toEqual({ key: "unmapped", label: "Unmapped" });

    // A filter does not change the window counts (they are global, by detected_at).
    await seedAudit(845999, "exists", ago(1));
    res = await get("/api/audit?lane=unmapped", admin);
    body = await bodyOf(res);
    expect(body.rows.map((r: { deal_id: number }) => r.deal_id)).toHaveLength(7);
    expect(body.counts_24h).toMatchObject({ flagged: 1, exists: 1, skipped_stale: 0, skipped_closed: 0 });
  }, 30_000);
});
