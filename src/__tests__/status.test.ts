// STATUS-U-* for TASK-004-021 -- GET /api/status, and the Pipedrive quota
// cache. TASK-004-022 opened the route to every signed-in user; the
// conversation counts and call-pipeline queues were removed on 2026-11-03
// (STATUS-U-003 pins their absence).
//
// THE REAL PIPEDRIVE API IS NEVER CALLED FROM HERE: the production token
// writes to Westpeak's live CRM. The stub here also COUNTS its calls, because "the cache prevents repeat
// upstream calls" is a property about a number of requests and cannot be
// asserted any other way.
//
// The negative assertion that is the point of the file: the anonymous
// /api/health body must not have changed one byte. The member cases are no
// longer negative -- a member is let in, and the numbers they see are
// identical to an admin's.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { quotaLevel, quotaPercent, QUOTA_TTL_SECONDS } from "../quota";

let h: AuthHarness;
let admin: string;
let member: string;

/** The real figures from the last live check: 1.28M remaining of 5.09M.
 *
 *  THE BRIEF CONTRADICTS ITSELF HERE, AND THIS FIXTURE IS WHERE IT SHOWS.
 *  It asks for "amber under 20%, red under 10%" and then says this reading
 *  "will render amber immediately". It will not: 1,280,000 / 5,090,000 is
 *  25.1%, which is above 20 and therefore `ok`.
 *
 *  The thresholds win, because they are the stated POLICY and this was a
 *  prediction about its output. Raising the amber band to 30% to make the
 *  sentence true would mean a fifth of the budget left reads as fine -- the
 *  opposite of what was asked for. One constant in src/quota.ts
 *  (QUOTA_AMBER_PERCENT) changes it if the prediction was the intent. */
const DAILY_LIMIT = 5_090_000;
const DAILY_REMAINING = 1_280_000;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
  member = await h.sessionFor(
    await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }),
  );
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

// ── The Pipedrive stub ─────────────────────────────────────────────────────

interface Stub {
  /** Every Pipedrive request this test made. Its LENGTH is the assertion. */
  calls: string[];
}

/** Routes the Pipedrive origin to a stub and CHAINS everything else onto the
 *  fetch already in place.
 *
 *  Chaining rather than replacing matters: createAuthHarness() has itself
 *  stubbed `fetch` to reach the fake Google IdP and the Mailgun sink, and
 *  Miniflare's own bindings speak HTTP. Swallowing those would break the very
 *  row reads these cases assert on. */
function stubPipedrive(
  respond: (path: string) => Response = () => quotaResponse(),
): Stub {
  const stub: Stub = { calls: [] };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.hostname.endsWith("pipedrive.com")) {
      stub.calls.push(url.pathname);
      return respond(url.pathname);
    }
    return previous(input as RequestInfo, init);
  });
  return stub;
}

/** A Pipedrive 200 carrying the four rate-limit headers. The HEADERS are the
 *  payload as far as this feature is concerned; the body is thrown away. */
function quotaResponse(
  remaining = DAILY_REMAINING,
  limit = DAILY_LIMIT,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ success: true, data: { id: 1 } }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "x-daily-ratelimit-token-limit": String(limit),
      "x-daily-ratelimit-token-remaining": String(remaining),
      "x-ratelimit-limit": "100",
      "x-ratelimit-remaining": "98",
      ...extra,
    },
  });
}

const status = (cookie: string | null = null) =>
  h.api("GET", "/api/status", { cookie });

interface StatusBody {
  ok: boolean;
  worker: { ok: boolean; db: boolean; r2: boolean };
  pipedrive: {
    configured: boolean;
    daily: { limit: number | null; remaining: number | null; percent: number | null; level: string };
    window: { limit: number | null; remaining: number | null };
    cached: boolean;
    last_error: string | null;
    observed_at: string | null;
  };
  ingest: { total_24h: number; by_code_24h: Record<string, number> };
}

const read = async (cookie: string): Promise<StatusBody> =>
  (await (await status(cookie)).json()) as StatusBody;

/** Writes the cache row directly, so a case about THRESHOLDS does not have to
 *  go through an upstream call to place a number. `ageSeconds` controls whether
 *  the route considers it fresh. */
async function seedQuota(remaining: number | null, limit: number | null, ageSeconds = 0) {
  const at = new Date(Date.now() - ageSeconds * 1000).toISOString();
  await h.env.DB.prepare(
    `INSERT INTO sdr_pipedrive_quota
       (name, daily_limit, daily_remaining, window_limit, window_remaining,
        observed_at, checked_at, last_error)
     VALUES ('current', ?, ?, 100, 98, ?, ?, NULL)
     ON CONFLICT(name) DO UPDATE SET
       daily_limit = excluded.daily_limit,
       daily_remaining = excluded.daily_remaining,
       observed_at = excluded.observed_at,
       checked_at = excluded.checked_at,
       last_error = NULL`,
  )
    .bind(limit, remaining, at, at)
    .run();
}

// ── The gate ───────────────────────────────────────────────────────────────

describe("who may read the status", () => {
  it("STATUS-U-001: no session is 401 unauthenticated, from the router's gate", async () => {
    stubPipedrive();
    const res = await status();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthenticated" });
  });

  it("STATUS-U-002: a MEMBER is let IN -- a session is the whole requirement", async () => {
    // INVERTED BY TASK-004-022. This case previously asserted 403
    // admin_required. Monitoring stopped being an administrative privilege.
    stubPipedrive();
    const res = await status(member);
    expect(res.status).toBe(200);
    const body = (await res.json()) as StatusBody;
    expect(body.ok).toBe(true);
    // Every section, not a stub: a member reads the same page an admin does.
    for (const key of ["worker", "pipedrive", "ingest"]) {
      expect(body).toHaveProperty(key);
    }
  });

  it("STATUS-U-003: the call-pipeline sections are gone for every caller (2026-11-03)", async () => {
    // The conversation counts, their tenant scope and the transcript /
    // Demo Held queue depths went with the Conversations page; the table
    // they read (sdr_conversations) is dropped by 0037.
    stubPipedrive();
    for (const cookie of [member, admin]) {
      const body = (await read(cookie)) as unknown as Record<string, unknown>;
      for (const key of ["queues", "conversations", "scope"]) expect(body).not.toHaveProperty(key);
    }
  });

  it("STATUS-U-008: the INFRASTRUCTURE half is identical for a member and an admin", async () => {
    // The other half of the TASK-004-022 decision, and the reason it is not
    // simply "members see less". Worker liveness, rejections and Pipedrive's
    // budget describe the SYSTEM, not a tenant. Two of these numbers are
    // already served to a member by /api/health (STATUS-U-007), so withholding
    // them here would be theatre rather than isolation.
    stubPipedrive();

    const mine = await read(member);
    const theirs = await read(admin);
    expect(mine.worker).toEqual(theirs.worker);
    expect(mine.pipedrive.daily).toEqual(theirs.pipedrive.daily);
    expect(mine.ingest).toEqual(theirs.ingest);
  });

  it("STATUS-U-009: a member with NO client still sees the system", async () => {
    // A corrupt member row (0001's CHECK suspended) is not refused: every
    // number left on this page is an infrastructure fact.
    await h.env.DB.prepare("PRAGMA ignore_check_constraints = ON").run();
    await h.env.DB.prepare(
      `INSERT INTO sdr_users (email, name, role, client_id, status, invited_by)
       VALUES ('broken@acme.com', 'Broken Row', 'member', NULL, 'active', 'toby@westpeak.example')`,
    ).run();
    await h.env.DB.prepare("PRAGMA ignore_check_constraints = OFF").run();
    const row = await h.env.DB.prepare(
      "SELECT id FROM sdr_users WHERE email = 'broken@acme.com'",
    ).first<{ id: number }>();
    const orphan = await h.sessionFor(row!.id);
    stubPipedrive();

    const body = await read(orphan);
    expect(body.worker).toEqual({ ok: true, db: true, r2: true });
  });

  it("STATUS-U-004: an ADMIN gets every section", async () => {
    stubPipedrive();
    const body = await read(admin);
    expect(body.ok).toBe(true);
    expect(body.worker).toEqual({ ok: true, db: true, r2: true });
    expect(body.ingest).toMatchObject({ total_24h: 0, by_code_24h: {} });
  });

  it("never caches -- a cached status page is a status page about the past", async () => {
    stubPipedrive();
    expect((await status(admin)).headers.get("Cache-Control")).toBe("no-store");
  });
});

// ── /api/health must not have moved ────────────────────────────────────────

describe("the anonymous health payload is unchanged", () => {
  it("STATUS-U-005 NEGATIVE: still EXACTLY {ok,db,r2}, byte for byte", async () => {
    // The deploy smoke check reads this. Two numbers were added to health's
    // GATED half by this task, and this is the case that proves none of them
    // leaked past the gate on the way in.
    const res = await h.api("GET", "/api/health", { cookie: null });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true,"db":true,"r2":true}');
  });

  it("STATUS-U-006: the gated half no longer carries the call-pipeline queues", async () => {
    const body = (await (await h.api("GET", "/api/health", { cookie: admin })).json()) as Record<
      string,
      unknown
    >;
    for (const key of ["pipedrive_queue_depth", "pipedrive_queue_failed", "fetch_queue_depth", "last_ingest_minutes"]) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it("STATUS-U-007: a MEMBER still sees health's numbers -- that gate did not tighten", async () => {
    const body = (await (await h.api("GET", "/api/health", { cookie: member })).json()) as Record<
      string,
      unknown
    >;
    expect(body).toHaveProperty("rejections_24h");
  });
});

// ── The cache: the property this feature lives or dies on ──────────────────

describe("the Pipedrive quota cache", () => {
  it("STATUS-U-010: reads the four headers off a real response", async () => {
    stubPipedrive();
    const body = await read(admin);
    expect(body.pipedrive.configured).toBe(true);
    expect(body.pipedrive.daily).toMatchObject({
      limit: DAILY_LIMIT,
      remaining: DAILY_REMAINING,
      percent: 25,
      // `ok`, not amber -- see the note on DAILY_REMAINING above. 25% is not
      // under 20%, and this assertion is the one that says so out loud.
      level: "ok",
    });
    expect(body.pipedrive.window).toEqual({ limit: 100, remaining: 98 });
    expect(body.pipedrive.observed_at).not.toBeNull();
  });

  it("STATUS-U-011: TWO page loads cost ONE upstream call -- the whole point", async () => {
    // Pipedrive's daily budget is only readable by spending some of it, and it
    // is already ~75% consumed. A page that probed per load, with one admin
    // watching and a poller beside them, would be the problem it reports.
    const stub = stubPipedrive();

    const first = await read(admin);
    const second = await read(admin);

    expect(stub.calls).toEqual(["/api/v1/users/me"]);
    // Same numbers both times, and the second says where they came from.
    expect(second.pipedrive.daily).toEqual(first.pipedrive.daily);
    expect(first.pipedrive.cached).toBe(false);
    expect(second.pipedrive.cached).toBe(true);
  });

  it("STATUS-U-012: ten loads in a row still cost ONE call", async () => {
    const stub = stubPipedrive();
    for (let i = 0; i < 10; i += 1) await read(admin);
    expect(stub.calls).toHaveLength(1);
  });

  it("STATUS-U-013: once the TTL has passed it DOES ask again", async () => {
    // A cache that never expired would report a budget from the previous day.
    const stub = stubPipedrive();
    await read(admin);
    expect(stub.calls).toHaveLength(1);

    // Age the row past the TTL rather than faking timers around a live
    // Miniflare -- the freshness test is arithmetic on `checked_at`.
    await h.env.DB.prepare("UPDATE sdr_pipedrive_quota SET checked_at = ? WHERE name = 'current'")
      .bind(new Date(Date.now() - (QUOTA_TTL_SECONDS + 5) * 1000).toISOString())
      .run();

    await read(admin);
    expect(stub.calls).toHaveLength(2);
  });

  it("STATUS-U-014: the DRAIN's own calls warm the cache, for free", async () => {
    // Every Pipedrive response carries the headers, so a Worker that is doing
    // real work never needs to probe at all. This is why the recording lives in
    // src/pipedrive.ts's call() rather than only in the status route.
    const stub = stubPipedrive(() => quotaResponse(4_000_000, DAILY_LIMIT));

    // One real drain call is enough: the person search alone carries them.
    const { probeQuota } = await import("../pipedrive");
    await probeQuota(h.env);
    expect(stub.calls).toHaveLength(1);

    const body = await read(admin);
    // No SECOND call: the page was answered entirely from what the drain saw.
    expect(stub.calls).toHaveLength(1);
    expect(body.pipedrive.cached).toBe(true);
    expect(body.pipedrive.daily.remaining).toBe(4_000_000);
  });
});

// ── The thresholds ─────────────────────────────────────────────────────────

describe("the amber and red thresholds", () => {
  it("STATUS-U-020: quotaLevel() at and around both boundaries", async () => {
    // Pure arithmetic, asserted directly as well as through the route: these two
    // numbers decide what colour somebody sees at 3am and they are exactly the
    // kind of thing that gets mistyped.
    const at = (pct: number) => quotaLevel(pct, 100);

    expect(at(100)).toBe("ok");
    expect(at(50)).toBe("ok");
    // STRICTLY under, both times. 20 is ok and 10 is amber.
    expect(at(21)).toBe("ok");
    expect(at(20)).toBe("ok");
    expect(at(19)).toBe("amber");
    expect(at(11)).toBe("amber");
    expect(at(10)).toBe("amber");
    expect(at(9)).toBe("red");
    expect(at(0)).toBe("red");
  });

  it("STATUS-U-021: a missing reading is `unknown`, NEVER red", async () => {
    // "Not measured" and "the budget is gone" are different facts, and painting
    // the first one red trains whoever is on call to ignore the only colour that
    // has to mean something.
    expect(quotaLevel(null, 100)).toBe("unknown");
    expect(quotaLevel(50, null)).toBe("unknown");
    // A zero limit would be a division by zero, not an emergency.
    expect(quotaLevel(0, 0)).toBe("unknown");
    expect(quotaPercent(50, 0)).toBeNull();
  });

  it("STATUS-U-022: the percentage is FLOORED, so 19.9% cannot round out of amber", async () => {
    expect(quotaPercent(199, 1000)).toBe(19);
    expect(quotaLevel(199, 1000)).toBe("amber");
  });

  for (const [remaining, limit, level] of [
    [4_000_000, 5_090_000, "ok"],
    [1_000_000, 5_090_000, "amber"],
    [400_000, 5_090_000, "red"],
  ] as const) {
    it(`STATUS-U-023: the route reports ${level} for ${remaining} of ${limit}`, async () => {
      // Through the real route, from a cached row -- and therefore with NO
      // upstream call, which also re-proves the cache on the threshold path.
      const stub = stubPipedrive();
      await seedQuota(remaining, limit);
      const body = await read(admin);
      expect(body.pipedrive.daily.level).toBe(level);
      expect(stub.calls).toHaveLength(0);
    });
  }
});

// ── When Pipedrive will not answer ─────────────────────────────────────────

describe("an unreadable budget", () => {
  it("STATUS-U-030: an unset token is `configured: false` and costs NO call", async () => {
    // Fails closed, like every other Pipedrive path: no token means no call,
    // not a call that 401s. The drain is holding every deal in this state, and
    // the tile says so.
    delete h.env.PIPEDRIVE_API_TOKEN;
    const stub = stubPipedrive();
    const body = await read(admin);
    expect(body.pipedrive.configured).toBe(false);
    expect(body.pipedrive.daily.level).toBe("unknown");
    expect(stub.calls).toHaveLength(0);
    // The rest of the page still renders -- one unreachable third party must
    // not take the queues and the counts with it.
    expect(body.worker.ok).toBe(true);
  });

  it("STATUS-U-031: a failed probe is recorded, and is NOT retried within the TTL", async () => {
    // The case that stops a rotated token from being probed once per page load.
    const stub = stubPipedrive(() => new Response("nope", { status: 401 }));

    const first = await read(admin);
    expect(stub.calls).toHaveLength(1);
    expect(first.pipedrive.last_error).toContain("pipedrive_401");
    expect(first.pipedrive.daily.level).toBe("unknown");

    const second = await read(admin);
    expect(stub.calls).toHaveLength(1);
    expect(second.pipedrive.last_error).toContain("pipedrive_401");
  });

  it("STATUS-U-034: a checked_at in the FUTURE is stale, not infinitely fresh", async () => {
    // FOUND BY RENDERING. A row whose timestamp was ahead of the clock made
    // `now - checked_at` negative, which is below any TTL -- so the cache
    // reported itself fresh forever and the budget silently stopped refreshing.
    // A host with a fast clock, a hand-reconciled row or a D1 restore all
    // produce it, and a monitor that quietly freezes is the worst failure it has.
    const stub = stubPipedrive();
    await seedQuota(DAILY_REMAINING, DAILY_LIMIT);
    await h.env.DB.prepare("UPDATE sdr_pipedrive_quota SET checked_at = ? WHERE name = 'current'")
      .bind(new Date(Date.now() + 6 * 3_600_000).toISOString())
      .run();

    await read(admin);
    // It refreshed rather than trusting the impossible timestamp.
    expect(stub.calls).toHaveLength(1);
    // And the refresh healed the row, so the next load is cached again.
    expect((await read(admin)).pipedrive.cached).toBe(true);
    expect(stub.calls).toHaveLength(1);
  });

  it("STATUS-U-035: an unparseable checked_at is stale too", async () => {
    const stub = stubPipedrive();
    await seedQuota(DAILY_REMAINING, DAILY_LIMIT);
    await h.env.DB.prepare("UPDATE sdr_pipedrive_quota SET checked_at = 'not a date'").run();
    await read(admin);
    expect(stub.calls).toHaveLength(1);
  });

  it("STATUS-U-032: a failed refresh KEEPS the last known numbers", async () => {
    // `checked_at` moves and `observed_at` does not, which is the entire reason
    // they are two columns: the page can still show yesterday's budget while
    // saying plainly that the last check failed.
    await seedQuota(DAILY_REMAINING, DAILY_LIMIT, QUOTA_TTL_SECONDS + 10);
    stubPipedrive(() => new Response("gone", { status: 500 }));

    const body = await read(admin);
    expect(body.pipedrive.daily.remaining).toBe(DAILY_REMAINING);
    expect(body.pipedrive.last_error).toContain("pipedrive_500");
  });

  it("STATUS-U-033: a 200 with no rate-limit headers does not overwrite a good reading", async () => {
    await seedQuota(DAILY_REMAINING, DAILY_LIMIT, QUOTA_TTL_SECONDS + 10);
    stubPipedrive(() => new Response(JSON.stringify({ success: true, data: {} }), { status: 200 }));

    const body = await read(admin);
    // Pipedrive changing its header names must degrade to "stale", not to null.
    expect(body.pipedrive.daily.remaining).toBe(DAILY_REMAINING);
  });
});

describe("ingest rejections", () => {
  it("STATUS-U-054: rejections are broken down by code over 24h", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 3; i += 1) {
      await h.fetch(
        new Request(`${ORIGIN}/api/ingest/sdr-event`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
          body: "{}",
        }),
      );
    }
    stubPipedrive();
    const body = await read(admin);
    expect(body.ingest.total_24h).toBe(3);
    expect(body.ingest.by_code_24h).toEqual({ unauthorized: 3 });
  });
});

// ── When D1 is the thing that is down ──────────────────────────────────────

describe("the page reporting its own outage", () => {
  it("STATUS-U-060: a D1 that fails its liveness probe is a 503 with NO numbers", async () => {
    // `pending: 0` that actually means "could not ask" reads as a healthy empty
    // queue, which is the most dangerous thing a monitoring page could say.
    //
    // The session lookup is left working on purpose -- see STATUS-U-062 for why
    // it has to be. This is the partial failure: the binding answers some
    // statements and not others, which is what a half-broken D1 looks like.
    stubPipedrive();
    const realDb = h.env.DB;
    h.env.DB = {
      prepare: (sql: string) => {
        if (sql.includes("SELECT 1 AS up")) throw new Error("D1_ERROR: no connection");
        return realDb.prepare(sql);
      },
    } as unknown as D1Database;

    const res = await h.api("GET", "/api/status", { cookie: admin });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body).toMatchObject({ worker: { ok: false, db: false } });
    expect(body).not.toHaveProperty("ingest");
    expect(body).not.toHaveProperty("pipedrive");
  });

  it("STATUS-U-062: a TOTALLY dead D1 cannot authenticate anyone, so this route is a 500", async () => {
    // Worth pinning rather than pretending otherwise: sessions live in D1, so
    // when D1 is gone there is no way to know the caller has one at all, and
    // the router's own catch answers first. Every gated route in the product
    // behaves this way, and it is why the thing a smoke check reads is the
    // ANONYMOUS half of /api/health and not this page.
    stubPipedrive();
    h.env.DB = {
      prepare: () => {
        throw new Error("D1_ERROR: no connection");
      },
    } as unknown as D1Database;

    const res = await h.api("GET", "/api/status", { cookie: admin });
    expect(res.status).toBe(500);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      ok: false,
      error: "server_error",
    });
  });

  it("STATUS-U-061: a reachable but UN-MIGRATED database is 503, not a 500", async () => {
    // Seen for real while rendering TASK-004-011: the local D1 lost its tables,
    // `SELECT 1` still answered, and every route 500'd. This page saying it is
    // broken is more useful than this page being broken.
    stubPipedrive();
    await h.env.DB.prepare("DROP TABLE sdr_ingest_rejections").run();

    const res = await h.api("GET", "/api/status", { cookie: admin });
    expect(res.status).toBe(503);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      ok: false,
      error: "metrics_unavailable",
    });
  });
});
