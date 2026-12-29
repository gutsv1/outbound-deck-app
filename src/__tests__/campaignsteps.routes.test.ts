// STEPS-RT-* (2026-12-04): Campaign steps report on the real router + D1,
// Instantly stubbed by origin.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { buildSteps } from "../campaignsteps";

const SLOW = 30_000;
const C1 = "7a0e8560-4441-456a-acca-008116164fa2"; // LEGACY · CloudPeak · Store Leads (5 steps)
const P1 = "36fbb5c0-d77c-4dae-ab37-d2accd4c4f42"; // LEGACY · Pelican · BuiltWith (2 steps)
const PAUSED = "e99871b4-a175-42e3-ab1e-323873c9e767";
const SC = "11111111-1111-4111-8111-111111111111";
type Body = Record<string, any>;
let h: AuthHarness; let admin: string; let member: string; let calls: string[];
const get = (path: string, cookie: string | null = admin) => h.api("GET", path, { cookie });
const STEPS: Record<string, number> = { [C1]: 5, [P1]: 2 };

async function seed(id: string, ws: string, name: string, brand: string, status: number, left: number) {
  await h.env.DB.prepare(
    `INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status, leads, contacted, bounced, leads_left, leads_left_capped, fetched_at)
     VALUES (?, ?, ?, 'LEGACY', ?, 'x', ?, 0, 0, 0, ?, 0, '2026-12-04T00:00:00Z')`).bind(id, ws, name, brand, status, left).run();
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_READ_KEY_WESTPEAK = "k-wp"; env.INSTANTLY_READ_KEY_PELICANIQ = "k-pq"; env.INSTANTLY_READ_KEY_SALESCANYON = "k-sc";
  await seed(C1, "westpeak", "LEGACY · CloudPeak · Store Leads", "CloudPeak", 1, 6721);
  await seed(P1, "pelicaniq", "LEGACY · Pelican · BuiltWith", "Pelican", 1, 0);
  await seed(PAUSED, "westpeak", "LEGACY · Inlume · Old", "Inlume", 2, 10);
  await seed(SC, "salescanyon", "LEGACY · SalesCanyon · Shopify", "SalesCanyon", 1, 500);
  calls = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
    calls.push(url.pathname + url.search);
    const res = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v2/campaigns/analytics/steps") {
      const n = STEPS[url.searchParams.get("campaign_id") ?? ""] ?? 0;
      return res([{ step: null, variant: null, sent: 0, unique_replies: 0 },
        ...Array.from({ length: n }, (_, i) => [{ step: String(i), variant: "0", sent: 100 * (n - i), unique_replies: n - i }, { step: String(i), variant: "1", sent: 10, unique_replies: 0 }]).flat()]);
    }
    const id = url.pathname.split("/").pop() ?? "";
    return res({ sequences: [{ steps: Array.from({ length: STEPS[id] ?? 0 }, (_, i) => ({ delay: i + 1, variants: [{ subject: "s", body: "b" }] })) }] });
  });
}, SLOW);

describe("STEPS-RT-001 admin only", () => {
  it("a member gets 403 and Instantly is not called", async () => {
    expect((await get("/api/reports/campaign-steps", member)).status).toBe(403);
    expect(calls.length).toBe(0);
  }, SLOW);
});

describe("STEPS-RT-002 per campaign and step", () => {
  it("sums variants per step, reports configured steps, and leaves SalesCanyon and paused campaigns out", async () => {
    const r = await get("/api/reports/campaign-steps?days=7");
    expect(r.status).toBe(200);
    const d = (await r.json()) as Body;
    expect(d.days).toBe(7);
    expect(d.max_step).toBe(5);
    expect(d.rows.map((x: Body) => x.campaign_id).sort()).toEqual([C1, P1].sort());
    const cp = d.rows.find((x: Body) => x.campaign_id === C1);
    expect(cp.steps_configured).toBe(5);
    expect(cp.steps.map((s: Body) => s.sent)).toEqual([510, 410, 310, 210, 110]);
    expect(cp.steps[0].replies).toBe(5);
    expect(cp.leads_left).toBe(6721);
    const pq = d.rows.find((x: Body) => x.campaign_id === P1);
    expect(pq.steps_configured).toBe(2);
    expect(pq.steps.map((s: Body) => s.sent)).toEqual([210, 110, 0, 0, 0]);
    expect(d.totals.all.steps[0].sent).toBe(720);
    expect(d.totals.by_brand.map((b: Body) => b.brand)).toEqual(["CloudPeak", "Pelican"]);
    expect(calls.some((c) => c.includes(SC) || c.includes(PAUSED))).toBe(false);
    expect(calls.length).toBe(4);
  }, SLOW);

  it("a second read inside the cache window does not call Instantly again; another window does", async () => {
    await get("/api/reports/campaign-steps");
    const n = calls.length;
    const d = (await (await get("/api/reports/campaign-steps")).json()) as Body;
    expect(d.cached).toBe(true);
    expect(calls.length).toBe(n);
    const d30 = (await (await get("/api/reports/campaign-steps?days=30")).json()) as Body;
    expect(d30.days).toBe(30);
    expect(calls.length).toBe(n * 2);
  }, SLOW);
});

describe("STEPS-U-001 buildSteps", () => {
  it("zero-fills to the longest sequence and totals per brand", () => {
    const camp = (id: string, brand: string) => ({ campaign_id: id, workspace: "westpeak", name: id, family: "LEGACY", brand, kind: "k", status: 1, leads_left: 5, leads_left_capped: 1 });
    const out = buildSteps([camp("a", "B1"), camp("b", "B1")], new Map([
      ["a", { configured: 3, delays: [1, 2, 3], steps: [{ step: 1, sent: 9, replies: 1 }, { step: 3, sent: 1, replies: 0 }], error: null }]]));
    expect(out.max_step).toBe(3);
    expect(out.rows[0].steps.map((s) => s.sent)).toEqual([9, 0, 1]);
    expect(out.rows[1].error).toBe("not_read");
    expect(out.totals.by_brand[0]).toMatchObject({ brand: "B1", campaigns: 2, sent: 10, leads_left: 10, leads_left_capped: true });
  });
});
