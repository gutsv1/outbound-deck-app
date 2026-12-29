// AB-RT-* (sc-00001): A/B Tests routes + the */10 snapshot, real router + D1
// (createAuthHarness), Instantly stubbed by origin. Any Instantly call other
// than GET analytics / POST leads/list throws: the feature is read-only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { runAbSnapshots } from "../abtests";

const SLOW = 30_000;
const A = "5a8d4c6a-ad88-4007-a5c9-c71d06147431";
const B = "bce9c58e-d087-4d29-ae19-56d9c56ffff8";
const C = "0e0e0e0e-1111-4222-8333-444455556666";
let h: AuthHarness;
let admin: string;
let member: string;
type Body = Record<string, any>;

const call = (method: string, path: string, body?: unknown, cookie: string | null = admin) => h.api(method, path, { cookie, body });
const ok = async (res: Response, status = 200): Promise<Body> => {
  expect(res.status).toBe(status);
  return (await res.json()) as Body;
};

/** n leads; `pos` = the lt_interest_status values of the first leads. */
const leads = (cid: string, n: number, pos: (number | null)[]) =>
  Array.from({ length: n }, (_, i) => ({ id: `${cid.slice(0, 4)}-${i}`, email: `l${i}@x.co`, ...(i < pos.length && pos[i] !== null ? { lt_interest_status: pos[i] } : {}) }));
const stat = (id: string, contacted: number, replies: number, extra: Body = {}) => ({
  campaign_id: id, campaign_name: `camp ${id.slice(0, 4)}`, campaign_status: 1, leads_count: 1000, contacted_count: contacted,
  emails_sent_count: contacted * 2, reply_count_unique: replies, reply_count: replies + 9, bounced_count: 20, total_opportunities: 3, ...extra,
});

let STATS: Body[];
let LEADS: Record<string, Body[]>;
let FAIL_PAGE: number | null;
let calls: { method: string; path: string; key: string; body: Body | null }[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  (h.env as unknown as Record<string, string>).INSTANTLY_READ_KEY_PELICANIQ = "k-pq";
  STATS = [stat(A, 1000, 35), stat(B, 1000, 60)];
  LEADS = { [A]: leads(A, 1000, [1, 2, 3, 4, 1, 2, -3, 0, -1]), [B]: leads(B, 1000, Array(20).fill(1)) };
  FAIL_PAGE = null;
  calls = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
    const method = init?.method ?? "GET";
    const key = (new Headers(init?.headers).get("Authorization") ?? "").replace("Bearer ", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : null;
    calls.push({ method, path: url.pathname, key, body });
    const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/api/v2/campaigns/analytics") return res(STATS.filter((c) => url.searchParams.getAll("ids").includes(c.campaign_id)));
    if (method === "POST" && url.pathname === "/api/v2/leads/list") {
      const page = calls.filter((c) => c.path === url.pathname && c.body?.campaign === body!.campaign).length;
      if (FAIL_PAGE === page && body!.campaign === A) return res({ error: "boom" }, 500);
      const all = LEADS[body!.campaign] ?? [];
      const at = body!.starting_after ? all.findIndex((l) => l.id === body!.starting_after) + 1 : 0;
      const items = all.slice(at, at + body!.limit);
      return res({ items, next_starting_after: items.length === body!.limit ? items[items.length - 1].id : null });
    }
    throw new Error(`unexpected Instantly call: ${method} ${url.pathname}`);
  });
}, SLOW);

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
}, SLOW);

describe("AB-RT-001 access", () => {
  it("every A/B route: 401 anonymous, 403 admin_required for a member, no-store", async () => {
    const routes: [string, string, unknown?][] = [["GET", "/api/ab-tests"], ["GET", "/api/ab-tests/1"], ["POST", "/api/ab-tests", {}], ["POST", "/api/ab-tests/1/end"]];
    for (const [m, p, b] of routes) {
      expect((await call(m, p, b, null)).status, `${m} ${p}`).toBe(401);
      const res = await call(m, p, b, member);
      expect(res.status, `${m} ${p}`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: false, error: "admin_required" });
    }
    expect(calls).toEqual([]);
    const t = await h.env.DB.prepare("SELECT status FROM sdr_ab_tests WHERE id = 1").first<{ status: string }>();
    expect(t?.status).toBe("active");
  }, SLOW);
});

describe("AB-RT-002 the 0039 seed", () => {
  it("the PLQ source test with BuiltWith (A) and StoreLeads (B); no numbers before the first snapshot", async () => {
    const b = await ok(await call("GET", "/api/ab-tests"));
    expect(b.thresholds).toMatchObject({ alpha: 0.05, min_contacted: 200, min_events: 5 });
    expect(b.tests).toHaveLength(1);
    const t = b.tests[0];
    expect(t).toMatchObject({ id: 1, name: "PLQ source test: BuiltWith vs StoreLeads (old personalisation)", workspace: "pelicaniq", status: "active", fetched_at: null });
    expect(t.arms.map((a: Body) => [a.label, a.campaign_id])).toEqual([["BuiltWith", A], ["StoreLeads", B]]);
    expect(t.arms[0]).toMatchObject({ contacted: 0, positive: null, reply_pct: null });
    expect(t.verdicts.positive.state).toBe("unavailable");
    expect(t.trend.days).toEqual([]);
    expect((await ok(await call("GET", "/api/ab-tests/1"))).test.id).toBe(1);
    expect(await ok(await call("GET", "/api/ab-tests/999"), 404)).toEqual({ ok: false, error: "not_found" });
  }, SLOW);
});

describe("AB-RT-003 the */10 snapshot", () => {
  it("real tick: today's row per arm, positives counted by paging, rates on contacted, winners, read-only, hourly", async () => {
    await h.tick("*/10 * * * *");
    expect(calls.every((c) => (c.method === "GET" && c.path === "/api/v2/campaigns/analytics") || (c.method === "POST" && c.path === "/api/v2/leads/list"))).toBe(true);
    expect(calls.every((c) => c.key === "k-pq")).toBe(true);
    expect(calls.filter((c) => c.path.endsWith("/analytics"))).toHaveLength(1);
    const pages = calls.filter((c) => c.body?.campaign === A);
    expect(pages).toHaveLength(11); // 10 full pages + the empty last one
    expect(pages[0].body).toEqual({ campaign: A, limit: 100 });
    expect(pages[1].body).toEqual({ campaign: A, limit: 100, starting_after: `${A.slice(0, 4)}-99` });
    const budget = await h.env.DB.prepare("SELECT calls FROM sdr_mh_calls WHERE workspace = 'ab:pelicaniq'").first<{ calls: number }>();
    expect(budget?.calls).toBe(1 + 11 + 11);
    const t = (await ok(await call("GET", "/api/ab-tests/1"))).test;
    expect(t.arms[0]).toMatchObject({ contacted: 1000, sent: 2000, replies: 35, positive: 6, bounced: 20, opportunities: 3, positive_complete: true,
      reply_pct: 3.5, positive_pct: 0.6, bounce_pct: 2, campaign_status_text: "Active" });
    expect(t.arms[0].positive_of_replies_pct).toBeCloseTo(17.14, 2);
    expect(t.arms[1]).toMatchObject({ replies: 60, positive: 20, reply_pct: 6, positive_pct: 2 });
    expect(t.verdicts.reply).toMatchObject({ state: "significant", winner: 1 });
    expect(t.verdicts.positive).toMatchObject({ state: "significant", winner: 1 });
    expect(t.verdicts.positive.p).toBeLessThan(0.05);
    expect(t.verdicts.bounce).toMatchObject({ kpi: "bounce", state: "no_difference", winner: null });
    const day = new Date().toISOString().slice(0, 10);
    expect(t.trend).toEqual({ days: [day], arms: [{ label: "BuiltWith", reply_pct: [3.5], positive_pct: [0.6], bounce_pct: [2] }, { label: "StoreLeads", reply_pct: [6], positive_pct: [2], bounce_pct: [2] }] });
    const n = calls.length;
    await h.tick("*/10 * * * *"); // inside AB_SYNC_EVERY_MIN: nothing
    expect(calls.length).toBe(n);
  }, SLOW);

  it("a failed page keeps the last full positive count, marked incomplete; the day row is upserted, not duplicated", async () => {
    await runAbSnapshots(h.env, new Date(), true);
    LEADS[A] = leads(A, 1000, Array(50).fill(1));
    FAIL_PAGE = 14; // arm A, page 3 of the second run (11 + 3)
    const r = await runAbSnapshots(h.env, new Date(), true);
    expect(r.errors).toEqual(["1:upstream_error"]);
    const t = (await ok(await call("GET", "/api/ab-tests/1"))).test;
    expect(t.arms[0]).toMatchObject({ positive: 6, positive_complete: false });
    expect(t.arms[1]).toMatchObject({ positive: 20, positive_complete: true });
    const rows = await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_ab_snapshots").first<{ n: number }>();
    expect(rows?.n).toBe(2);
  }, SLOW);

  it("the mailbox-health budget being spent does NOT starve the A/B snapshot (own ledger row ab:<ws>)", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('pelicaniq', ?1, 3000)").bind(day).run();
    expect((await runAbSnapshots(h.env, new Date(), true)).errors).toEqual([]);
    expect((await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_ab_snapshots").first<{ n: number }>())?.n).toBe(2);
    const rows = (await h.env.DB.prepare("SELECT workspace, calls FROM sdr_mh_calls WHERE day = ?1 ORDER BY workspace").bind(day).all<{ workspace: string; calls: number }>()).results;
    expect(rows.find((r) => r.workspace === "pelicaniq")?.calls).toBe(3000);
    expect(rows.find((r) => r.workspace === "ab:pelicaniq")?.calls).toBeGreaterThan(0);
  }, SLOW);

  it("over the A/B budget or without a key: no Instantly call, no snapshot, never throws", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('ab:pelicaniq', ?1, 3000)").bind(day).run();
    expect((await runAbSnapshots(h.env, new Date(), true)).errors).toEqual(["1:budget"]);
    delete (h.env as unknown as Record<string, string>).INSTANTLY_READ_KEY_PELICANIQ;
    expect((await runAbSnapshots(h.env, new Date(), true)).errors).toEqual(["1:no_key"]);
    expect(calls).toEqual([]);
    expect((await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_ab_snapshots").first<{ n: number }>())?.n).toBe(0);
  }, SLOW);
});

describe("AB-RT-004 create and end (admin)", () => {
  const good = { name: "WP copy test", hypothesis: "short wins", workspace: "pelicaniq", arms: [{ label: "Short", campaign_id: A }, { label: "Long", campaign_id: C }] };
  it("validation: 400 with a stable code, nothing stored", async () => {
    const bad: [unknown, string][] = [
      [{ ...good, name: " " }, "invalid_name"], [{ ...good, workspace: "acme" }, "invalid_workspace"],
      [{ ...good, arms: [good.arms[0]] }, "invalid_arms"], [{ ...good, arms: [...good.arms, ...good.arms, good.arms[0]] }, "invalid_arms"],
      [{ ...good, arms: [{ label: "", campaign_id: A }, good.arms[1]] }, "invalid_arm_label"],
      [{ ...good, arms: [{ label: "x", campaign_id: "nope" }, good.arms[1]] }, "invalid_campaign_id"],
      [{ ...good, arms: [good.arms[0], { label: "y", campaign_id: A }] }, "duplicate_campaign"],
      [{ ...good, arms: [good.arms[0], { label: "short", campaign_id: C }] }, "duplicate_label"],
    ];
    for (const [body, error] of bad) expect(await ok(await call("POST", "/api/ab-tests", body), 400), error).toEqual({ ok: false, error });
    expect(await ok(await call("POST", "/api/ab-tests", good), 400)).toEqual({ ok: false, error: "campaign_not_found", missing: [C] });
    expect((await h.env.DB.prepare("SELECT count(*) AS n FROM sdr_ab_tests").first<{ n: number }>())?.n).toBe(1);
  }, SLOW);

  it("201: test + arms stored, first snapshot taken at once; end -> 200, then 409; unknown -> 404", async () => {
    STATS.push(stat(C, 300, 9));
    LEADS[C] = leads(C, 40, [2]);
    const b = await ok(await call("POST", "/api/ab-tests", { ...good, workspace: "PelicanIQ" }), 201);
    expect(b.refresh).toBe("ok");
    expect(b.test).toMatchObject({ id: 2, name: "WP copy test", hypothesis: "short wins", workspace: "pelicaniq", status: "active", created_by: "pedro@westpeak.example" });
    expect(b.test.arms.map((a: Body) => [a.position, a.label, a.campaign_id, a.contacted, a.positive])).toEqual([[0, "Short", A, 1000, 6], [1, "Long", C, 300, 1]]);
    expect(calls.some((c) => c.method !== "GET" && c.path !== "/api/v2/leads/list")).toBe(false);
    const list = await ok(await call("GET", "/api/ab-tests"));
    expect(list.tests.map((t: Body) => t.id).sort()).toEqual([1, 2]);
    const end = await ok(await call("POST", "/api/ab-tests/2/end"));
    expect(end.test).toMatchObject({ id: 2, status: "ended" });
    expect(end.test.ended_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await ok(await call("POST", "/api/ab-tests/2/end"), 409)).toEqual({ ok: false, error: "already_ended" });
    expect(await ok(await call("POST", "/api/ab-tests/77/end"), 404)).toEqual({ ok: false, error: "not_found" });
    const after = await ok(await call("GET", "/api/ab-tests"));
    expect(after.tests.map((t: Body) => [t.id, t.status])).toEqual([[1, "active"], [2, "ended"]]);
    calls = [];
    await runAbSnapshots(h.env, new Date(), true);
    expect(calls.some((c) => c.body?.campaign === C)).toBe(false); // ended tests are not refreshed
  }, SLOW);
});

describe("AB-RT-005 D1 failure", () => {
  it("a missing table is a 503 ab_tests_unavailable, and the cron does not throw", async () => {
    await h.env.DB.prepare("DROP TABLE sdr_ab_snapshots").run();
    expect(await ok(await call("GET", "/api/ab-tests"), 503)).toEqual({ ok: false, error: "ab_tests_unavailable" });
    expect(await runAbSnapshots(h.env, new Date(), true)).toEqual({ ran: false, skipped: "error" });
  }, SLOW);
});
