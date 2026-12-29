// COLD-RT-* (2026-11-06): Cold Emailing Campaigns sync + routes, against the
// real D1 schema (createAuthHarness), Instantly stubbed by origin.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { runColdSync } from "../coldcampaigns";

const SLOW = 30_000;
const L1 = "7a0e8560-4441-456a-acca-008116164fa2"; // LEGACY · CloudPeak · Store Leads
const N1 = "e99871b4-a175-42e3-ab1e-323873c9e767"; // NEW · CloudPeak · Decision-maker
const P1 = "36fbb5c0-d77c-4dae-ab37-d2accd4c4f42"; // LEGACY · Pelican · BuiltWith
type Body = Record<string, any>;
let h: AuthHarness; let admin: string; let member: string;
let calls: { method: string; path: string; body: Body | null }[];
const call = (method: string, path: string, cookie: string | null = admin) => h.api(method, path, { cookie });

const CAMPS: Record<string, Body[]> = {
  "k-wp": [{ id: L1, name: "LEGACY · CloudPeak · Store Leads", status: 1 }, { id: N1, name: "NEW · CloudPeak · Decision-maker", status: 1 },
    { id: "11111111-1111-4111-8111-111111111111", name: "HOLD · CloudPeak · Generic (awaiting v3 copy)", status: 0 }],
  "k-pq": [{ id: P1, name: "LEGACY · Pelican · BuiltWith", status: 1 }],
};
const LEFT: Record<string, number> = { [L1]: 250, [N1]: 0, [P1]: 2000 };

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_READ_KEY_WESTPEAK = "k-wp"; env.INSTANTLY_READ_KEY_PELICANIQ = "k-pq";
  calls = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
    const method = init?.method ?? "GET";
    const key = (new Headers(init?.headers).get("Authorization") ?? "").replace("Bearer ", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : null;
    calls.push({ method, path: url.pathname, body });
    const res = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    const mine = CAMPS[key] ?? [];
    if (method === "GET" && url.pathname === "/api/v2/campaigns") {
      const s = url.searchParams.get("search") ?? "";
      return res({ items: mine.filter((c) => c.name.includes(s)).map((c) => ({ ...c, timestamp_created: "2026-11-01T00:00:00Z" })) });
    }
    if (method === "GET" && url.pathname === "/api/v2/campaigns/analytics") {
      return res(url.searchParams.getAll("ids").map((id) => ({ campaign_id: id, campaign_name: mine.find((c) => c.id === id)?.name, campaign_status: 1,
        leads_count: 3000, contacted_count: 1000, emails_sent_count: 1200, reply_count_unique: 20, bounced_count: 10, total_opportunities: 5 })));
    }
    if (method === "GET" && url.pathname === "/api/v2/campaigns/analytics/daily") {
      return res([{ date: "2026-11-02", sent: 400, contacted: 400, new_leads_contacted: 400, unique_replies: 8, unique_replies_automatic: 2, unique_opportunities: 4 },
        { date: "2026-11-03", sent: 300, contacted: 300, new_leads_contacted: 300, unique_replies: 5, unique_replies_automatic: 1, unique_opportunities: 1 }]);
    }
    if (method === "POST" && url.pathname === "/api/v2/leads/list") {
      if (body!.filter === "FILTER_VAL_NOT_CONTACTED") {
        const total = LEFT[body!.campaign] ?? 0;
        const at = body!.starting_after ? Number(body!.starting_after) : 0;
        const n = Math.max(0, Math.min(100, total - at));
        return res({ items: Array.from({ length: n }, (_, i) => ({ id: String(at + i) })), next_starting_after: n === 100 ? String(at + 100) : null });
      }
      return res({ items: [{ email: "ann@shop.co", first_name: "Ann", company_name: "Shop Co", website: "shop.co", payload: { services: "candles" } }] });
    }
    if (method === "GET" && url.pathname.startsWith("/api/v2/campaigns/")) {
      return res({ sequences: [{ steps: [
        { delay: 0, variants: [{ subject: "Quick q, {{firstName}}", body: "<div>Hi {{firstName}},</div><div>Saw {{companyName}} sells {{services}}.</div><div>{{ examples }}</div>" }] },
        { delay: 3, variants: [{ subject: "", body: "<div>Following up, {{firstName}}.</div>" }] },
        { delay: 4, variants: [{ subject: "", body: "<div>Last one.</div>" }] }] }] });
    }
    throw new Error(`unexpected Instantly call: ${method} ${url.pathname}`);
  });
}, SLOW);

afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); }, SLOW);

describe("COLD-RT-001 access", () => {
  it("401 anonymous, 403 member", async () => {
    for (const p of ["/api/cold-campaigns", `/api/cold-campaigns/${L1}/sample`]) {
      expect((await call("GET", p, null)).status).toBe(401);
      expect((await call("GET", p, member)).status).toBe(403);
    }
  }, SLOW);
});

describe("COLD-RT-002 sync + funnel", () => {
  it("syncs only NEW/LEGACY, counts leads left (capped), sums the range, read-only", async () => {
    const r = await runColdSync(h.env, new Date("2026-11-06T13:00:00Z"), true);
    expect(r).toEqual({ ran: true, errors: [] });
    expect(calls.every((c) => c.method === "GET" || c.path === "/api/v2/leads/list")).toBe(true);
    const b = (await (await call("GET", "/api/cold-campaigns?from=2026-11-01&to=2026-11-07")).json()) as Body;
    expect(b.ok).toBe(true);
    expect(b.rows.map((x: Body) => x.name).sort()).toEqual(["LEGACY · CloudPeak · Store Leads", "LEGACY · Pelican · BuiltWith", "NEW · CloudPeak · Decision-maker"]);
    const l1 = b.rows.find((x: Body) => x.campaign_id === L1);
    expect(l1.counts).toMatchObject({ contacted: 700, replies: 13, positive: 5 }); // auto-replies are not subtracted
    expect(l1.leads_left).toBe(250);
    expect(b.rows.find((x: Body) => x.campaign_id === P1)).toMatchObject({ leads_left: 1500, leads_left_capped: true });
    expect(b.totals.all.counts.contacted).toBe(2100);
    // Budget: claimed == calls made (per page, NEW campaigns not paged for leads left).
    const wp = await h.env.DB.prepare("SELECT calls FROM sdr_mh_calls WHERE workspace = 'westpeak'").first<{ calls: number }>();
    expect(calls.filter((c) => c.body?.campaign === N1)).toHaveLength(0);
    expect(wp?.calls).toBe(3 + 3 + 2); // list x2 + analytics, 3 leads-left pages (250 left), 2 daily
  }, SLOW);
});

describe("COLD-RT-003 sample copy", () => {
  it("renders the first 2 steps for a lead and flags missing variables", async () => {
    await runColdSync(h.env, new Date("2026-11-06T13:00:00Z"), true);
    const b = (await (await call("GET", `/api/cold-campaigns/${L1}/sample`)).json()) as Body;
    expect(b.ok).toBe(true);
    expect(b.total_steps).toBe(3);
    expect(b.samples[0].steps).toHaveLength(2);
    expect(b.samples[0].steps[0].subject).toBe("Quick q, Ann");
    expect(b.samples[0].steps[0].body).toBe("Hi Ann,\nSaw Shop Co sells candles.\n[[examples]]");
    expect(b.samples[0].missing).toEqual(["examples"]);
  }, SLOW);
});

describe("COLD-RT-004 cron wiring", () => {
  it("own cron string runs the sync; the audit slot does not", async () => {
    const { readFileSync } = await import("node:fs");
    const { COLD_CRON } = await import("../coldcampaigns");
    const toml = readFileSync(new URL("../../wrangler.toml", import.meta.url), "utf8");
    expect(toml).toContain(`"${COLD_CRON}"`);
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const cold = src.indexOf("controller.cron === COLD_CRON"), audit = src.indexOf("controller.cron === AUDIT_CRON");
    expect(cold).toBeGreaterThan(0);
    expect(src.indexOf("await runColdSync(env)")).toBeGreaterThan(cold);
    expect(src.indexOf("await runColdSync(env)")).toBeLessThan(audit);
  });
});
