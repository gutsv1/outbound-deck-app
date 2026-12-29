// MCP-RT-* (2026-11-08): personal API tokens + the /mcp server, real router + D1.

import { beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { TOOLS, buildPath, MCP_RATE_PER_MIN } from "../mcp";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let adminId: number;
let member: string;
type Body = Record<string, any>;

const mcp = (token: string | null, body: unknown) =>
  h.fetch(new Request("https://outbound-deck.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));

async function newToken(name = "Claude", cookie = admin, expires_days?: number): Promise<Body> {
  const res = await h.api("POST", "/api/integrations/tokens", { cookie, body: { name, ...(expires_days === undefined ? {} : { expires_days }) } });
  expect(res.status).toBe(201);
  return (await res.json()) as Body;
}

beforeEach(async () => {
  h = await createAuthHarness();
  adminId = await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null });
  admin = await h.sessionFor(adminId);
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
});

describe("tokens", () => {
  it("MCP-RT-001 create shows the raw token once and stores only its hash", async () => {
    const t = await newToken();
    expect(t.token).toMatch(/^obd_[A-Za-z0-9_-]{40,}$/);
    expect(t.token_hint).toBe("obd_…" + t.token.slice(-4));
    const row = await h.env.DB.prepare("SELECT * FROM sdr_api_tokens").first<Body>();
    expect(row!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(t.token);
    const list = (await (await h.api("GET", "/api/integrations/tokens", { cookie: admin })).json()) as Body;
    expect(list.tokens).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(t.token);
    expect(list.tokens[0]).toMatchObject({ name: "Claude", state: "active", mine: true, owner_email: "pedro@westpeak.example" });
  }, SLOW);

  it("MCP-RT-002 default expiry is 90 days; 0 = never; other values refused", async () => {
    const t = await newToken();
    const days = (Date.parse(t.expires_at) - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    expect((await newToken("forever", admin, 0)).expires_at).toBeNull();
    const bad = await h.api("POST", "/api/integrations/tokens", { cookie: admin, body: { name: "x", expires_days: 7 } });
    expect(bad.status).toBe(400);
    const noName = await h.api("POST", "/api/integrations/tokens", { cookie: admin, body: { name: "  " } });
    expect(noName.status).toBe(400);
  }, SLOW);

  it("MCP-RT-003 members are refused every token and integrations route", async () => {
    expect((await h.api("GET", "/api/integrations/tokens", { cookie: member })).status).toBe(403);
    expect((await h.api("POST", "/api/integrations/tokens", { cookie: member, body: { name: "x" } })).status).toBe(403);
    expect((await h.api("GET", "/api/integrations", { cookie: member })).status).toBe(403);
    expect((await h.api("DELETE", "/api/integrations/tokens/1", { cookie: member })).status).toBe(403);
  }, SLOW);

  it("MCP-RT-004 revoke kills the token at /mcp; revoke is idempotent", async () => {
    const t = await newToken();
    expect((await mcp(t.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    expect((await h.api("DELETE", `/api/integrations/tokens/${t.id}`, { cookie: admin })).status).toBe(200);
    expect((await h.api("DELETE", `/api/integrations/tokens/${t.id}`, { cookie: admin })).status).toBe(200);
    expect((await mcp(t.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await h.api("DELETE", "/api/integrations/tokens/999", { cookie: admin })).status).toBe(404);
  }, SLOW);

  it("MCP-RT-005 a demoted or disabled creator's token stops working", async () => {
    const t = await newToken();
    await h.env.DB.prepare("UPDATE sdr_users SET role = 'member', client_id = ? WHERE id = ?").bind(CLIENT_ID, adminId).run();
    expect((await mcp(t.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    await h.env.DB.prepare("UPDATE sdr_users SET role = 'admin', client_id = NULL, status = 'disabled' WHERE id = ?").bind(adminId).run();
    expect((await mcp(t.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  }, SLOW);

  it("MCP-RT-006 an expired token is refused", async () => {
    const t = await newToken();
    await h.env.DB.prepare("UPDATE sdr_api_tokens SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await mcp(t.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  }, SLOW);
});

describe("/mcp protocol", () => {
  it("MCP-RT-010 no / bad bearer -> 401 with WWW-Authenticate; a session cookie is not enough", async () => {
    const res = await mcp(null, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect((await mcp("obd_" + "x".repeat(43), { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    const withCookie = await h.fetch(new Request("https://outbound-deck.test/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: `sdr_session=${admin}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }));
    expect(withCookie.status).toBe(401);
  }, SLOW);

  it("MCP-RT-011 initialize negotiates the protocol and advertises tools", async () => {
    const { token } = await newToken();
    const r = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).json()) as Body;
    expect(r.result.protocolVersion).toBe("2025-03-26");
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.serverInfo.name).toBe("outbound-deck");
    const odd = (await (await mcp(token, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } })).json()) as Body;
    expect(odd.result.protocolVersion).toBe("2025-06-18");
  }, SLOW);

  it("MCP-RT-012 notifications get 202 and no body; unknown method -32601; GET 405", async () => {
    const { token } = await newToken();
    const n = await mcp(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(n.status).toBe(202);
    expect(await n.text()).toBe("");
    const u = (await (await mcp(token, { jsonrpc: "2.0", id: 9, method: "nope" })).json()) as Body;
    expect(u.error.code).toBe(-32601);
    const g = await h.fetch(new Request("https://outbound-deck.test/mcp", { headers: { Authorization: `Bearer ${token}` } }));
    expect(g.status).toBe(405);
    const bad = await mcp(token, "{not json");
    expect(bad.status).toBe(400);
  }, SLOW);

  it("MCP-RT-013 tools/list: every tool maps to an /api path; only the marked Customizer tools are not read-only", async () => {
    const { token } = await newToken();
    const r = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as Body;
    expect(r.result.tools.length).toBe(TOOLS.length);
    const writers = new Set(["customize_leads", "customize_builtwith", "search_builtwith"]);
    for (const t of r.result.tools) {
      expect(t.annotations.readOnlyHint).toBe(!writers.has(t.name));
      expect(t.inputSchema.type).toBe("object");
    }
    expect(TOOLS.filter((t) => t.method === "POST").map((t) => t.name).sort()).toEqual(["customize_builtwith", "customize_leads"]);
    for (const t of TOOLS) expect(t.path.startsWith("/api/")).toBe(true);
  }, SLOW);

  it("MCP-RT-014 tools/call returns the same JSON as the page route and logs the call", async () => {
    const { token, id } = await newToken();
    const r = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_deals", arguments: { limit: 5 } } })).json()) as Body;
    expect(r.result.isError).toBe(false);
    const viaTool = JSON.parse(r.result.content[0].text);
    const viaPage = (await (await h.api("GET", "/api/deals?limit=5", { cookie: admin })).json()) as Body;
    delete viaTool.generated_at; delete viaPage.generated_at;
    expect(viaTool).toEqual(viaPage);
    const log = await h.env.DB.prepare("SELECT tool, status, token_id FROM sdr_mcp_calls").all<Body>();
    expect(log.results).toEqual([{ tool: "list_deals", status: 200, token_id: id }]);
    const tok = await h.env.DB.prepare("SELECT last_used_at FROM sdr_api_tokens").first<Body>();
    expect(tok!.last_used_at).not.toBeNull();
  }, SLOW);

  it("MCP-RT-021 get_report_cold_calling: per-SDR cold calling, the same JSON as the page route", async () => {
    const { token } = await newToken();
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const insert = (sdr_id: number, sdr_name: string, co: string, dialed: number, booked: number) =>
      h.env.DB.prepare(
        `INSERT INTO sdr_call_stats_by_sdr (day, sdr_id, co, sdr_name, dialed, connected, booked, talk_sec,
           voicemail, callback, dnc, bad_number, active_min, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 600, 0, 0, 0, 0, 30, ?)`,
      ).bind(day, sdr_id, co, sdr_name, dialed, Math.round(dialed / 10), booked, new Date().toISOString());
    await h.env.DB.batch([insert(924, "Ara", "WP", 100, 4), insert(925, "Ken", "INV", 50, 1)]);
    const call = async (args: Record<string, unknown>) =>
      ((await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_report_cold_calling", arguments: args } })).json()) as Body);
    const r = await call({ from: day, to: day });
    expect(r.result.isError).toBe(false);
    const viaTool = JSON.parse(r.result.content[0].text);
    const viaPage = (await (await h.api("GET", `/api/reports/cold-calling?from=${day}&to=${day}`, { cookie: admin })).json()) as Body;
    expect(viaTool).toEqual(viaPage);
    expect(viaTool.sdrs.map((s: Body) => s.name)).toEqual(["Ara", "Ken"]);
    expect(viaTool.sdrs[0]).toMatchObject({ dialed: 100, connected: 10, booked: 4, days_active: 1, talk_sec: 600 });
    expect(viaTool.sdrs[0].daily).toEqual([{ day, dialed: 100, connected: 10, booked: 4, talk_sec: 600,
      voicemail: 0, callback: 0, dnc: 0, bad_number: 0, active_min: 30 }]);
    expect(viaTool.totals).toMatchObject({ dialed: 150, booked: 5, sdrs_active: 2 });
    // An unrouted argument and an impossible range are tool errors, never a 500.
    expect((await call({ yesterday: "1" })).result.isError).toBe(true);
    expect((await call({ from: day, to: "nope" })).result.isError).toBe(true);
  }, SLOW);

  it("MCP-RT-015 bad arguments are a tool error, unknown tool a protocol error", async () => {
    const { token } = await newToken();
    const call = async (name: string, args: unknown) =>
      ((await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as Body);
    expect((await call("get_deal", { deal_id: "../../invites" })).result.isError).toBe(true);
    expect((await call("get_deal", {})).result.isError).toBe(true);
    expect((await call("list_deals", { evil: "1" })).result.isError).toBe(true);
    expect((await call("get_reply_sla", { days: 30 })).result.isError).toBe(true);
    expect((await call("delete_everything", {})).error.code).toBe(-32602);
  }, SLOW);

  it("MCP-RT-016 rate limit: call 61 within a minute is refused and logged as 429", async () => {
    const { token, id } = await newToken();
    const now = new Date().toISOString();
    const stmt = h.env.DB.prepare("INSERT INTO sdr_mcp_calls (token_id, tool, status, called_at) VALUES (?, 'get_status', 200, ?)");
    await h.env.DB.batch(Array.from({ length: MCP_RATE_PER_MIN }, () => stmt.bind(id, now)));
    const r = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_status", arguments: {} } })).json()) as Body;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("Rate limit");
    const last = await h.env.DB.prepare("SELECT status FROM sdr_mcp_calls ORDER BY id DESC LIMIT 1").first<Body>();
    expect(last!.status).toBe(429);
  }, SLOW);

  it("MCP-RT-017 batch requests answer in an array", async () => {
    const { token } = await newToken();
    const r = (await (await mcp(token, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }])).json()) as Body[];
    expect(r.map((x) => x.id)).toEqual([1, 2]);
  }, SLOW);
});

describe("buildPath", () => {
  const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
  it("MCP-U-001 fills path params and query strings", () => {
    expect(buildPath(tool("get_deal"), { deal_id: "123" })).toBe("/api/deals/123");
    expect(buildPath(tool("list_deals"), { lane: "westi", limit: 10 })).toBe("/api/deals?lane=westi&limit=10");
    expect(buildPath(tool("get_mailbox_domain"), { domain: "a.b.com" })).toBe("/api/mailboxes/domains/a.b.com");
    expect(buildPath(tool("get_status"), {})).toBe("/api/status");
    expect(buildPath(tool("get_reply_sla"), {})).toBe("/api/sla?days=14");
    expect(buildPath(tool("get_reply_sla"), { days: 7 })).toBe("/api/sla?days=7");
  });
});

describe("/api/integrations", () => {
  it("MCP-RT-020 services report configured booleans and never echo a secret", async () => {
    (h.env as unknown as Record<string, string>).INSTANTLY_READ_KEY_PELICANIQ = "very-secret-instantly";
    await newToken();
    const res = await h.api("GET", "/api/integrations", { cookie: admin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    const text = JSON.stringify(body);
    expect(text).not.toContain("very-secret-instantly");
    expect(body.mcp.endpoint).toBe("https://outbound-deck.test/mcp");
    expect(body.mcp.active_tokens).toBe(1);
    const keys = body.services.map((s: Body) => s.key);
    expect(keys).toEqual(expect.arrayContaining(["pipedrive", "instantly", "calendly", "jethatch", "slack", "google", "mailgun"]));
    expect(body.services.find((s: Body) => s.key === "instantly").configured).toBe(true);
  }, SLOW);
});
