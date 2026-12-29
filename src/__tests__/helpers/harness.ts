// Test harness: a real D1 (and R2) from an in-process Miniflare, with the
// real migrations applied, driven through the real router in src/index.ts.
//
// One Miniflare per test keeps every case on a fresh schema. The migrations
// run once into a template database on disk and each test gets its own copy:
// applying them per test cost over a second every time.

import { Miniflare } from "miniflare";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../index";
import type { Env } from "../../types";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "migrations");

/** The bearer every test posts with. Tests that assert the fail-closed path
 *  build an Env without it, or present something else. */
export const TOKEN = "test-ingest-secret";

/** The seeded tenant from 0001_sdr_core.sql. */
export const CLIENT_ID = 583;

/** A FAKE Pipedrive token. The real one is a Worker secret against Westpeak's
 *  PRODUCTION CRM, and a test that reached the live API would create real
 *  deals in it -- so every test here stubs `globalThis.fetch` and this string
 *  exists only to get the drain past its fail-closed check. */
export const PIPEDRIVE_TOKEN = "test-pipedrive-token";

/** Splits a migration into executable statements. Line comments are stripped
 *  rather than passed through: D1's prepare() takes one statement at a time,
 *  and no migration puts a `--` inside a string literal.
 *
 *  TRIGGER-AWARE, as of 0004. A `CREATE TRIGGER ... BEGIN <body>; END` contains
 *  semicolons INSIDE its body, so a naive split on `;` hands D1 a truncated
 *  `CREATE TRIGGER ... BEGIN UPDATE ...` and a stray `END`, and every test in
 *  the suite dies on a syntax error at harness construction. Chunks are
 *  therefore re-joined until the buffer's BEGIN is closed by an END. */
function statements(sql: string): string[] {
  const chunks = sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";");

  const out: string[] = [];
  let buffer = "";
  for (const chunk of chunks) {
    buffer = buffer === "" ? chunk : `${buffer};${chunk}`;
    // Inside a trigger body until an END closes the BEGIN that opened it.
    if (/\bBEGIN\b/i.test(buffer) && !/\bEND\s*$/i.test(buffer.trim())) continue;
    const stmt = buffer.trim();
    if (stmt.length > 0) out.push(stmt);
    buffer = "";
  }
  const tail = buffer.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function miniflare(d1Persist: string): Miniflare {
  return new Miniflare({
    modules: true,
    script: "export default { fetch: () => new Response('unused') };",
    d1Databases: { DB: "outbound-deck-test" },
    d1Persist,
    r2Buckets: ["MEDIA"],
  });
}

let template: Promise<string> | null = null;

/** A directory holding a freshly migrated D1, shared by every test process
 *  that sees the same migrations within the hour (some seed the current time). */
async function migrated(): Promise<string> {
  const sql = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()
    .map((f) => readFileSync(join(MIGRATIONS, f), "utf8"));
  const hour = new Date(performance.timeOrigin).toISOString().slice(0, 13);
  const key = createHash("sha256").update(hour).update(sql.join("\0")).digest("hex").slice(0, 16);
  const dir = join(tmpdir(), `outbound-deck-d1-${key}`);
  if (existsSync(dir)) return dir;
  const build = mkdtempSync(`${dir}-`);
  const mf = miniflare(build);
  const DB = await mf.getD1Database("DB");
  // One batch is one round trip to workerd.
  await DB.batch(sql.flatMap(statements).map((stmt) => DB.prepare(stmt)));
  await mf.dispose();
  // Another process may have finished first; its copy is as good as this one.
  try { renameSync(build, dir); } catch { rmSync(build, { recursive: true, force: true }); }
  return dir;
}

export interface Harness {
  env: Env;
  /** Fires a request at the real router, exactly as the runtime would. */
  fetch(request: Request): Promise<Response>;
  /** Drives the REAL `scheduled()` export -- the cron wiring included -- and
   *  awaits whatever it handed to `waitUntil`. The production ctx drops that
   *  promise on the floor from the test's point of view, so a `tick()` that
   *  did not await it would assert against a job still in flight. */
  tick(cron?: string): Promise<void>;
  /** SDR deal rows / events / drift / reconcile runs (0011), for TASK-004-001. */
  deals(): Promise<Record<string, unknown>[]>;
  dealEvents(dealId?: number): Promise<Record<string, unknown>[]>;
  drift(): Promise<Record<string, unknown>[]>;
  reconcileRuns(): Promise<Record<string, unknown>[]>;
  /** A quota reading, so the reconcile's budget gate can be placed on either
   *  side of a threshold without a Pipedrive call. */
  seedQuota(remaining: number, limit: number, checkedAt?: string): Promise<void>;
  /** The hourly ingest-rejection counters (0005), newest bucket first. This
   *  is what `rejections_24h` on /api/health sums. */
  rejections(): Promise<Record<string, unknown>[]>;
  dispose(): Promise<void>;
}

/** `withToken: false` builds an Env whose OUTBOUND_DECK_INGEST_TOKEN is unset, so
 *  the fail-closed path (R-4) can be exercised against a real router.
 *  `withPipedrive` defaults to FALSE: Pipedrive-backed jobs fail closed on an
 *  unset token, and tests that want them opt in. */
export async function createHarness(withToken = true, withPipedrive = false): Promise<Harness> {
  const data = mkdtempSync(join(tmpdir(), "outbound-deck-test-"));
  cpSync(await (template ??= migrated()), data, { recursive: true });
  const mf = miniflare(data);
  const DB = (await mf.getD1Database("DB")) as unknown as D1Database;
  const MEDIA = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;

  const env: Env = {
    DB,
    MEDIA,
    ASSETS: { fetch: async () => new Response("spa-shell") } as unknown as Fetcher,
    APP_BASE_URL: "https://outbound-deck.test",
    MAILGUN_FROM: "Outbound Deck <notifications@test>",
    ADMIN_EMAIL_DOMAIN: "westpeak.example",
    // The 10-minute second-send guard is off by default in tests (they send to
    // one deal repeatedly); replyguard.trivial.test.ts turns it on.
    SDR_RECENT_SEND_MS: "0",
    ...(withToken ? { OUTBOUND_DECK_INGEST_TOKEN: TOKEN } : {}),
    ...(withPipedrive ? { PIPEDRIVE_API_TOKEN: PIPEDRIVE_TOKEN } : {}),
  };

  // Collects what the Worker defers instead of discarding it, so `tick()`
  // can await the drain the same way the runtime does before tearing the
  // isolate down.
  const deferred: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      deferred.push(p);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  return {
    env,
    fetch: (request) => worker.fetch(request, env, ctx),
    tick: async (cron = "* * * * *") => {
      const controller = {
        scheduledTime: Date.now(),
        cron,
        noRetry: () => {},
      } as unknown as ScheduledController;
      await worker.scheduled(controller, env, ctx);
      await Promise.all(deferred.splice(0));
    },
    deals: async () =>
      (await DB.prepare("SELECT * FROM sdr_deals ORDER BY deal_id").all<Record<string, unknown>>())
        .results ?? [],
    dealEvents: async (dealId) => {
      const q = dealId === undefined
        ? DB.prepare("SELECT * FROM sdr_deal_events ORDER BY id")
        : DB.prepare("SELECT * FROM sdr_deal_events WHERE deal_id = ? ORDER BY id").bind(dealId);
      return (await q.all<Record<string, unknown>>()).results ?? [];
    },
    drift: async () =>
      (await DB.prepare("SELECT * FROM sdr_deal_drift ORDER BY deal_id").all<Record<string, unknown>>())
        .results ?? [],
    reconcileRuns: async () =>
      (await DB.prepare("SELECT * FROM sdr_reconcile_runs ORDER BY id").all<Record<string, unknown>>())
        .results ?? [],
    seedQuota: async (remaining, limit, checkedAt = new Date().toISOString()) => {
      await DB.prepare(
        "INSERT INTO sdr_pipedrive_quota (name, daily_limit, daily_remaining, observed_at, checked_at) " +
          "VALUES ('current', ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET daily_limit = excluded.daily_limit, " +
          "daily_remaining = excluded.daily_remaining, observed_at = excluded.observed_at, checked_at = excluded.checked_at",
      )
        .bind(limit, remaining, checkedAt, checkedAt)
        .run();
    },
    rejections: async () =>
      (
        await DB.prepare(
          "SELECT * FROM sdr_ingest_rejections ORDER BY hour_bucket DESC, route, code",
        ).all<Record<string, unknown>>()
      ).results ?? [],
    dispose: async () => {
      await mf.dispose();
      rmSync(data, { recursive: true, force: true });
    },
  };
}

// -- Request builders --------------------------------------------------------

let counter = 0;

const URL_SDR_EVENT = "https://outbound-deck.test/api/ingest/sdr-event";

/** An SDR event POST. `auth` defaults to the good bearer; pass null for no
 *  Authorization header at all, or a string to present a different one. */
export function sdrEventRequest(
  body: unknown,
  auth: string | null = `Bearer ${TOKEN}`,
  method = "POST",
): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth !== null) headers.Authorization = auth;
  return new Request(URL_SDR_EVENT, {
    method,
    headers,
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A minimal valid kind=deal event, spread-overridable. `event_id` is
 *  derived from the deal and action so two calls with the same arguments
 *  REPLAY, which is what the exactly-once tests are about. */
export function dealEvent(
  dealId: number,
  action: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event_id: `westi-${dealId}-${action}`,
    agent: "westi",
    kind: "deal",
    deal_id: dealId,
    occurred_at: "2026-09-25T14:03:11Z",
    action,
    ...extra,
  };
}

export function cycleEvent(agent: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: `${agent}-cycle-${Date.now()}-${++counter}`,
    agent,
    kind: "cycle",
    occurred_at: "2026-09-25T15:00:04Z",
    cycle: { queue_added: 14, overdue: 9, phase1: 40, budget_guard: false },
    summary: "Final Manager report",
    ...extra,
  };
}
