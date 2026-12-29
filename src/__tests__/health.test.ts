// GET /api/health (spec §4.11, §15).
//
// The case this file exists to pin is the SPLIT: the route is public so the
// deploy smoke check can read it before a session can exist, but an anonymous
// caller must not be handed a live read on how much traffic this client does.
// Two of these tests are negative assertions about what is NOT in the
// anonymous body, and they are the point of the file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";

let h: AuthHarness;
let admin: string;
let memberCookie: string;

/** Everything §4.11 and §15 put behind the gate. */
const METRIC_KEYS = ["rejections_24h", "rejections_24h_by_code"];

/** The call pipeline's numbers, retired with the Conversations page
 *  (2026-11-03). sdr_conversations no longer exists. */
const RETIRED_KEYS = [
  "fetch_queue_depth",
  "oldest_unfetched_minutes",
  "last_ingest_minutes",
  "pipedrive_queue_depth",
  "pipedrive_queue_failed",
];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
  memberCookie = await h.sessionFor(
    await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }),
  );
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

const health = (cookie: string | null = null) => h.api("GET", "/api/health", { cookie });

describe("the public half -- liveness, and nothing that counts", () => {
  it("answers 200 with no session at all, so the deploy smoke check can read it", async () => {
    const res = await health();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, db: true, r2: true });
  });

  it("NEGATIVE: an anonymous caller gets no queue depth, no ingest age, no rejection count", async () => {
    // These numbers are a live read on this client's call volume and on
    // whether someone probing the ingest bearer is getting anywhere. Serving
    // them to a stranger is the leak this split exists to prevent.
    const body = (await (await health()).json()) as Record<string, unknown>;
    for (const key of METRIC_KEYS) expect(body).not.toHaveProperty(key);
  });

  it("NEGATIVE: an anonymous caller is never answered 401", async () => {
    // A smoke check cannot tell a 401 from a dead Worker. That is the whole
    // reason this route sits above the session gate rather than below it.
    const res = await health();
    expect(res.status).not.toBe(401);
  });

  it("never caches -- a cached 200 would report a Worker that has since died", async () => {
    expect((await health()).headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("the gated half -- §4.11's shape plus §15's two additions", () => {
  it("a session gets every key the implementation plan names", async () => {
    const body = (await (await health(admin)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, db: true, r2: true });
    for (const key of METRIC_KEYS) expect(body).toHaveProperty(key);
  });

  it("a MEMBER session gets them too -- these are operational, not tenant, facts", async () => {
    const body = (await (await health(memberCookie)).json()) as Record<string, unknown>;
    for (const key of METRIC_KEYS) expect(body).toHaveProperty(key);
  });

  it("the call-pipeline keys are gone (sdr_conversations was dropped)", async () => {
    const body = (await (await health(admin)).json()) as Record<string, unknown>;
    for (const key of RETIRED_KEYS) expect(body).not.toHaveProperty(key);
  });

  it("an empty install reports zero rejections, not a 500", async () => {
    expect(await (await health(admin)).json()).toMatchObject({
      rejections_24h: 0,
      rejections_24h_by_code: {},
    });
  });

  it("GAP-5: rejections_24h counts the window, and breaks down by code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    // Two real rejections through the real ingest route.
    for (let i = 0; i < 2; i += 1) {
      await h.fetch(
        new Request(`${ORIGIN}/api/ingest/sdr-event`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
          body: "{}",
        }),
      );
    }
    // And one bucket that has aged out of the window.
    const old = new Date(Date.now() - 30 * 3_600_000).toISOString();
    await h.env.DB.prepare(
      `INSERT INTO sdr_ingest_rejections (hour_bucket, route, code, hits, last_at)
       VALUES (?, 'conversion', 'ancient', 99, ?)`,
    )
      .bind(old.slice(0, 13), old)
      .run();

    const body = (await (await health(admin)).json()) as {
      rejections_24h: number;
      rejections_24h_by_code: Record<string, number>;
    };
    expect(body.rejections_24h).toBe(2);
    expect(body.rejections_24h_by_code).toEqual({ unauthorized: 2 });
    // The 99 outside the window is not in either number.
    expect(body.rejections_24h_by_code).not.toHaveProperty("ancient");
  });
});

describe("when a dependency is down", () => {
  it("reports 503 and ok:false, so a smoke check can assert on the status line", async () => {
    // A D1 binding that throws is what an unreachable database looks like
    // from inside the Worker.
    h.env.DB = {
      prepare: () => {
        throw new Error("D1_ERROR: no connection");
      },
    } as unknown as D1Database;

    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, db: false, r2: true });
  });

  it("a reachable but UN-MIGRATED database is 503, not a 500 out of the health route", async () => {
    // Seen for real while rendering this task: the local D1 lost its tables,
    // `SELECT 1` still answered, and every route 500'd. The one route that has
    // to keep answering when everything else is broken must not be one of them.
    await h.env.DB.prepare("DROP TABLE sdr_ingest_rejections").run();

    const res = await health(admin);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, db: false, r2: true });
  });

  it("NEGATIVE: a session gets no metrics when D1 is down, rather than zeroes", async () => {
    // `rejections_24h: 0` meaning "could not ask" would read as a healthy
    // ingest -- the most dangerous number this endpoint could serve.
    const realDb = h.env.DB;
    h.env.DB = {
      prepare: (sql: string) => {
        if (sql.includes("SELECT 1 AS up")) throw new Error("D1_ERROR");
        return realDb.prepare(sql);
      },
    } as unknown as D1Database;

    const body = (await (await health(admin)).json()) as Record<string, unknown>;
    expect(body.db).toBe(false);
    for (const key of METRIC_KEYS) expect(body).not.toHaveProperty(key);
  });
});
