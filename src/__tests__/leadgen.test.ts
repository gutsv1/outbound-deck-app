// Leadgen snapshots (2026-10-27): POST /api/ingest/leadgen is bearer-gated on
// its own secret and sits above the session gate; the host reads its knobs at
// GET /api/ingest/leadgen/settings. The admin Leadgen screen and its
// /api/leadgen{,/settings} routes were removed 2026-11-13. Real router,
// Miniflare D1, real migrations via createAuthHarness().
import { beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";

const TOKEN = "test-leadgen-token";
let h: AuthHarness;
let admin: string;

const ingest = (body: unknown, token: string | null = TOKEN) =>
  h.fetch(new Request(`${ORIGIN}/api/ingest/leadgen`, {
    method: "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = TOKEN;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});

describe("POST /api/ingest/leadgen", () => {
  it("refuses a missing or wrong bearer, and an unset secret, without writing", async () => {
    expect((await ingest({ a: 1 }, null)).status).toBe(403);
    expect((await ingest({ a: 1 }, "wrong")).status).toBe(403);
    delete h.env.LEADGEN_INGEST_TOKEN;
    expect((await ingest({ a: 1 })).status).toBe(403);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM leadgen_snapshots").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("rejects non-object JSON and non-POST", async () => {
    expect((await ingest("[1,2]")).status).toBe(400);
    expect((await ingest("{nope")).status).toBe(400);
    const get = await h.fetch(new Request(`${ORIGIN}/api/ingest/leadgen`, { headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(get.status).toBe(405);
  });

  it("stores the snapshots newest-last", async () => {
    expect((await ingest({ totals: { loaded_all: 1 } })).status).toBe(200);
    expect((await ingest({ totals: { loaded_all: 2 } })).status).toBe(200);
    const row = await h.env.DB.prepare("SELECT received_at, body FROM leadgen_snapshots ORDER BY id DESC LIMIT 1")
      .first<{ received_at: string; body: string }>();
    expect(JSON.parse(row!.body).totals.loaded_all).toBe(2);
    expect(typeof row!.received_at).toBe("string");
  });
});

describe("removed admin Leadgen routes (2026-11-13)", () => {
  it("GET/PUT /api/leadgen{,/settings} no longer answer, even for an admin", async () => {
    for (const [m, path] of [["GET", "/api/leadgen"], ["GET", "/api/leadgen/settings"], ["PUT", "/api/leadgen/settings"]] as const) {
      const res = await h.api(m, path, { cookie: admin, body: m === "PUT" ? { enabled: false } : undefined });
      expect(res.status, `${m} ${path}`).toBe(404);
    }
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM leadgen_settings").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("leadgen host settings", () => {
  const getHost = (token: string | null = TOKEN) => h.fetch(new Request(`${ORIGIN}/api/ingest/leadgen/settings`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }));
  const save = (body: unknown) => h.env.DB.prepare(
    "INSERT INTO leadgen_settings (id, body, updated_by, updated_at) VALUES (1, ?, 'pedro@westpeak.example', '2026-11-01T00:00:00.000Z')",
  ).bind(JSON.stringify(body)).run();

  it("defaults before anything is stored", async () => {
    const hs = await (await getHost()).json() as { settings: { enabled: boolean; max_backlog_days: number }; updated_by: null };
    expect(hs.settings.enabled).toBe(true);
    expect(hs.settings.max_backlog_days).toBe(21);
    expect(hs.updated_by).toBeNull();
  });

  it("the host reads the stored row with who and when", async () => {
    const good = { enabled: false, max_backlog_days: 14, max_bad_rows_pct: 5, daily_cap_wp: 20000, daily_cap_plq: 0,
      disabled_campaigns: ["plq:781fef46", "wp:36867c03"] };
    await save(good);
    const hs = await (await getHost()).json() as { settings: typeof good; updated_by: string; updated_at: string };
    expect(hs.settings).toEqual(good);
    expect(hs.updated_by).toBe("pedro@westpeak.example");
  });

  it("falls back to defaults when the stored row is invalid", async () => {
    await save({ enabled: "yes" });
    const hs = await (await getHost()).json() as { settings: { enabled: boolean } };
    expect(hs.settings.enabled).toBe(true);
  });

  it("needs the bearer and is GET only", async () => {
    expect((await getHost(null)).status).toBe(403);
    expect((await getHost("wrong")).status).toBe(403);
    const post = await h.fetch(new Request(`${ORIGIN}/api/ingest/leadgen/settings`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(post.status).toBe(405);
  });
});
