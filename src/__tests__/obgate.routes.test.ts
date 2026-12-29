// Lead quality gate (2026-11-02): LG-RT-001..005. POST /api/ingest/lead-gate
// is bearer-gated on LEADGEN_INGEST_TOKEN above the session gate; the
// Outbound campaign board shows the state; Slack fires once per transition.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { gateAlertText, gateTransition, parseGateRow } from "../obgate";

const TOKEN = "test-leadgen-token";
const SLOW = 30_000;
const C1 = "00000000-0000-4000-8000-000000000001";
const C2 = "00000000-0000-4000-8000-000000000002";
const H1 = "00000000-0000-4000-8000-0000000000aa";
let h: AuthHarness;
let admin: string;
let slack: string[];
let instantly: string[];
type Body = Record<string, any>;

const ingest = (body: unknown, token: string | null = TOKEN, method = "POST") =>
  h.fetch(new Request(`${ORIGIN}/api/ingest/lead-gate`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  }));
const row = (id: string, name: string, gate_state: string, extra: Body = {}) => ({
  campaign_id: id, workspace: "pelicaniq", name, bucket: "pelican", gate_state, pending: 200, pending_verified: 190,
  catchall: 4, moved_total: 10, last_sweep_at: "2026-11-02T21:30:00Z", ...extra,
});
const rows = async () => (await h.env.DB.prepare("SELECT campaign_id, gate_state, alerted_state FROM lg_lead_gate ORDER BY campaign_id").all<Body>()).results;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = TOKEN;
  (h.env as unknown as Body).SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T/B/x";
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  slack = []; instantly = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "hooks.slack.com") {
      slack.push(JSON.parse(String(init?.body)).text);
      return new Response("ok", { status: 200 });
    }
    if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
    instantly.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const all = [
      { campaign_id: C1, campaign_name: "NEW · Pelican · Decision-maker", campaign_status: 2, leads_count: 300, emails_sent_count: 200, bounced_count: 14 },
      { campaign_id: C2, campaign_name: "NEW · Pelican · Generic", campaign_status: 1, leads_count: 500, emails_sent_count: 0, bounced_count: 0 },
      { campaign_id: H1, campaign_name: "HOLD · Pelican", campaign_status: 2, leads_count: 900, emails_sent_count: 0, bounced_count: 0 },
    ];
    const body = url.pathname === "/api/v2/campaigns/analytics"
      ? all.filter((c) => url.searchParams.getAll("ids").includes(c.campaign_id))
      : { items: all.filter((c) => c.campaign_name.includes(String(url.searchParams.get("search"))))
        .map((c) => ({ id: c.campaign_id, name: c.campaign_name, status: c.campaign_status })) };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
}, SLOW);
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); }, SLOW);

describe("lead quality gate ingest", () => {
  it("LG-RT-001: wrong / missing bearer, session alone, unset secret -> 403, nothing written; GET 405; bad bodies 400", async () => {
    const good = { campaigns: [row(C1, "NEW · Pelican · DM", "OK")] };
    expect((await ingest(good, null)).status).toBe(403);
    expect((await ingest(good, "nope")).status).toBe(403);
    expect((await h.api("POST", "/api/ingest/lead-gate", { cookie: admin, body: good })).status).toBe(403);
    h.env.LEADGEN_INGEST_TOKEN = undefined;
    expect((await ingest(good)).status).toBe(403);
    h.env.LEADGEN_INGEST_TOKEN = TOKEN;
    expect(await rows()).toEqual([]);
    expect((await ingest(null, TOKEN, "GET")).status).toBe(405);
    expect((await ingest("{bad")).status).toBe(400);
    expect((await ingest({ campaigns: "x" })).status).toBe(400);
  }, SLOW);

  it("LG-RT-002: stores rows (replace-all), skips junk rows, one Slack alert per transition, first OK is silent", async () => {
    let r = await ingest({ campaigns: [row(C1, "NEW · Pelican · DM", "PAUSED-BY-GATE", { gate_reason: "bucket pelican bounce 7.75% >= 3%" }),
      row(C2, "NEW · Pelican · Generic", "OK"), { campaign_id: "not-a-uuid", gate_state: "OK" }, row(H1, "x", "BOGUS")],
      buckets: [{ bucket: "pelican", catchall_release_ok: false, worst_pct: 7.75 }] });
    expect(await r.json()).toMatchObject({ ok: true, received: 4, applied: 2, buckets: 1, alerts: 1, alert: "sent" });
    expect(slack.length).toBe(1);
    expect(slack[0]).toContain("PAUSED-BY-GATE");
    expect(slack[0]).toContain("7.75%");
    expect(slack[0]).not.toContain("Generic");
    r = await ingest({ campaigns: [row(C1, "NEW · Pelican · DM", "PAUSED-BY-GATE"), row(C2, "NEW · Pelican · Generic", "OK")] });
    expect(slack.length).toBe(1); // unchanged -> no alert
    await ingest({ campaigns: [row(C1, "NEW · Pelican · DM", "OK")] });
    expect(slack.length).toBe(2);
    expect(slack[1]).toContain("cleared (was PAUSED-BY-GATE)");
    expect(await rows()).toEqual([{ campaign_id: C1, gate_state: "OK", alerted_state: "OK" }]); // C2 dropped (replace-all)
  }, SLOW);

  it("LG-RT-003: Slack unset -> logged only, state still stored and marked alerted", async () => {
    (h.env as unknown as Body).SLACK_WEBHOOK_URL = undefined;
    const r = await ingest({ campaigns: [row(C1, "NEW · Pelican · DM", "WARN")] });
    expect(await r.json()).toMatchObject({ alert: "unconfigured" });
    expect(slack).toEqual([]);
    expect(await rows()).toEqual([{ campaign_id: C1, gate_state: "WARN", alerted_state: "WARN" }]);
  }, SLOW);

  it("LG-RT-004: pure helpers: parseGateRow drops objects, gateTransition, alert text escapes", () => {
    expect(parseGateRow({ ...row(C1, "n", "OK"), nested: { a: 1 } })).not.toHaveProperty("nested");
    expect(parseGateRow({ ...row(C1, "n", "OK"), workspace: 3 })).toBeNull();
    expect(gateTransition(null, "OK")).toBe(false);
    expect(gateTransition(null, "WARN")).toBe(true);
    expect(gateTransition("WARN", "WARN")).toBe(false);
    expect(gateTransition("PAUSED-BY-GATE", "OK")).toBe(true);
    const t = gateAlertText([row(C1, "NEW <x>\nnext", "WARN") as never], new Map(), "https://outbound-deck.test");
    expect(t).not.toContain("\nnext");
  });
});

describe("campaign board", () => {
  it("LG-RT-005: /api/outbound/campaigns carries the gate per campaign and bucket; no report -> quality null", async () => {
    (h.env as unknown as Body).INSTANTLY_KEY_PELICANIQ = "k-pq";
    await ingest({ campaigns: [row(C1, "NEW · Pelican · Decision-maker", "PAUSED-BY-GATE", { paused_at: "2026-11-02T21:44:42Z", gate_reason: "bucket" })],
      buckets: [{ bucket: "pelican", catchall_release_ok: false, worst_pct: 7 }] });
    const res = await h.api("GET", "/api/outbound/campaigns", { cookie: admin });
    expect(res.status).toBe(200);
    const b = (await res.json()) as Body;
    const ps = b.buckets.find((x: Body) => x.bucket === "pelican");
    expect(ps.dm[0].quality).toMatchObject({ state: "PAUSED-BY-GATE", pending: 200, verified_pct: 95, catchall: 4, moved_total: 10, reason: "bucket", stale: false });
    expect(ps.generic[0].quality).toBeNull();
    expect(ps.quality).toEqual({ catchall_release_ok: false, worst_pct: 7 });
    expect(instantly.every((c) => c.startsWith("GET "))).toBe(true);
  }, SLOW);
});
