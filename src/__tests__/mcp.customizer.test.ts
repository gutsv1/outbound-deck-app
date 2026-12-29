// MCP-CZ-* (2026-12-07): the Customizer over MCP -- search BuiltWith, queue a
// job from BuiltWith or a CSV, watch it, read the personalized rows back.
// Real router + Miniflare D1/R2; BuiltWith is a loopback fetch stub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czInputKey } from "../czcore";
import { leadsOf, leadsCsv } from "../czbuiltwith";
import { bwRecord } from "../lacore";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";

const SLOW = 30_000;
const BW_BASE = "http://127.0.0.1:8797/mcp";
type Body = Record<string, any>;
let h: AuthHarness;
let admin: string;
let token: string;
const realFetch = globalThis.fetch;
let bwCalls: Body[] = [];

const site = (d: string, emails: Body[] = [{ Email: `jane@${d}`, Name: "Jane Doe", Title: "Owner" }], vertical = "Shopping") => ({
  D: d, Country: "US", META: { CompanyName: `${d.split(".")[0]} Co`, Vertical: vertical, City: "Austin", Emails: emails },
});
/** Serve successive BuiltWith pages, one per call. */
function bwPages(pages: { rows: Body[]; next: string }[]) {
  let i = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("http://127.0.0.1:8797")) return realFetch(input as RequestInfo, init);
    bwCalls.push(JSON.parse(String(init?.body ?? "{}")));
    const pg = pages[Math.min(i++, pages.length - 1)];
    const text = JSON.stringify({ NextOffset: pg.next, Results: pg.rows });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}
function bw(results: Body[], next = "END", errors?: string) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("http://127.0.0.1:8797")) return realFetch(input as RequestInfo, init);
    bwCalls.push(JSON.parse(String(init?.body ?? "{}")));
    const text = errors ? JSON.stringify({ Errors: [{ Message: errors }] }) : JSON.stringify({ NextOffset: next, Results: results });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const mcp = (body: unknown, t = token) => h.fetch(new Request(`${ORIGIN}/mcp`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${t}` },
  body: JSON.stringify(body),
}));
async function call(name: string, args: Body): Promise<{ isError: boolean; data: Body }> {
  const r = (await (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as Body;
  const text = r.result.content[0].text;
  let data: Body;
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { isError: r.result.isError, data };
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.BUILTWITH_API_KEY = "bw-test-key";
  h.env.BUILTWITH_MCP_BASE = BW_BASE;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "marisa@pelicaniq.example", role: "admin", client_id: null }));
  const res = await h.api("POST", "/api/integrations/tokens", { cookie: admin, body: { name: "Claude" } });
  token = ((await res.json()) as Body).token;
});
afterEach(async () => {
  globalThis.fetch = realFetch; bwCalls = [];
  vi.restoreAllMocks();
  await h.dispose();
});

describe("tool list", () => {
  it("MCP-CZ-001 customize tools are POST + not read-only; search spends a slot; the rest stay read-only", async () => {
    const r = (await (await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as Body;
    const by = Object.fromEntries(r.result.tools.map((t: Body) => [t.name, t]));
    expect(by.customize_leads.annotations.readOnlyHint).toBe(false);
    expect(by.customize_builtwith.annotations.readOnlyHint).toBe(false);
    expect(by.search_builtwith.annotations.readOnlyHint).toBe(false);
    expect(by.search_builtwith.annotations.openWorldHint).toBe(true);
    expect(by.get_customized_leads.annotations.readOnlyHint).toBe(true);
    expect(by.list_deals.annotations.readOnlyHint).toBe(true);
  }, SLOW);
});

describe("customize_leads (CSV)", () => {
  it("MCP-CZ-002 queues a job as the token owner, input stored in R2", async () => {
    const csv = "website,company_name,email\nacme.example,Acme,jane@acme.example\nbeta.example,Beta,bo@beta.example\n";
    const { isError, data } = await call("customize_leads", { csv, profile: "plq", filename: "list.csv" });
    expect(isError).toBe(false);
    expect(data.job.state).toBe("queued");
    expect(data.job.input_rows).toBe(2);
    const row = await h.env.DB.prepare("SELECT profile, created_by, workspace FROM lg_cz_jobs WHERE id = ?").bind(data.job.id).first<Body>();
    expect(row).toMatchObject({ profile: "plq", created_by: "marisa@pelicaniq.example", workspace: "pelicaniq" });
    expect(await (await h.env.MEDIA.get(czInputKey(data.job.id)))!.text()).toBe(csv);
  }, SLOW);

  it("MCP-CZ-003 an unknown layout or empty csv is an error result, nothing queued", async () => {
    expect((await call("customize_leads", { csv: "foo,bar\n1,2\n", profile: "plq" })).data.error).toBe("unknown_source");
    expect((await call("customize_leads", { csv: "  ", profile: "plq" })).isError).toBe(true);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs").first<Body>();
    expect(n!.n).toBe(0);
  }, SLOW);

  it("MCP-CZ-004 job status and the rows tool answer like the page routes", async () => {
    const { data } = await call("customize_leads", { csv: "website,company_name,email\na.example,A,x@a.example\n", profile: "plq" });
    const job = await call("get_customizer_job", { job_id: data.job.id });
    expect(job.isError).toBe(false);
    expect(job.data.job.id).toBe(data.job.id);
    const rows = await call("get_customized_leads", { job_id: data.job.id });
    expect(rows.isError).toBe(false);
    expect(rows.data.filter).toBe("loadable");
    expect(rows.data.rows).toEqual([]);
    expect((await call("get_customizer_job", { job_id: "nope" })).isError).toBe(true);
  }, SLOW);
});

describe("BuiltWith", () => {
  it("MCP-CZ-005 search returns one lead per site with the best contact, and meters the slot once per period", async () => {
    bw([site("acme.example", [{ Email: "info@acme.example" }, { Email: "jane@acme.example", Name: "Jane Doe", Title: "Founder" }]),
      site("nomail.example", []), site("beta.example")], "abc123");
    const r = await call("search_builtwith", { technology: "Shopify", country: "US" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sites: 3, leads: 2, next_offset: "abc123", exhausted: false });
    expect(r.data.rows[0]).toMatchObject({ website: "acme.example", email: "jane@acme.example", first_name: "Jane", title: "Founder" });
    expect(bwCalls[0].params.name).toBe("list-api");
    await call("search_builtwith", { technology: "shopify", country: "US", offset: "abc123" });
    const meter = await h.env.DB.prepare("SELECT tech, calls, via FROM lg_la_tech_usage").all<Body>();
    expect(meter.results).toHaveLength(1);
    expect(meter.results[0]).toMatchObject({ calls: 2, via: "outbound-deck" });
  }, SLOW);

  it("MCP-CZ-006 a new technology is refused when the period's slots are full; a used one still works", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_at) VALUES ('lead_automation.bw_tech_limit', '1', '2026-12-01T00:00:00Z')").run()
      .catch(() => h.env.DB.prepare("INSERT INTO sdr_settings (key, value) VALUES ('lead_automation.bw_tech_limit', '1')").run());
    bw([site("a.example")]);
    expect((await call("search_builtwith", { technology: "Shopify" })).isError).toBe(false);
    const full = await call("search_builtwith", { technology: "Klaviyo" });
    expect(full.isError).toBe(true);
    expect(full.data.error).toBe("tech_slots_exhausted");
    expect(bwCalls).toHaveLength(1);
    expect((await call("search_builtwith", { technology: "Shopify" })).isError).toBe(false);
  }, SLOW);

  it("MCP-CZ-007 BuiltWith's own tech limit comes back as a readable error", async () => {
    bw([], "END", "Over technology limit of 190");
    const r = await call("search_builtwith", { technology: "Shopify" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toBe("builtwith_tech_limit");
  }, SLOW);

  it("MCP-CZ-008 customize_builtwith queues a cleaned-list job from the page", async () => {
    bw([site("acme.example"), site("beta.example"), site("nomail.example", [])], "next1");
    const r = await call("customize_builtwith", { technology: "Shopify", country: "CA", max_leads: 1 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ ok: true, leads: 1, sites: 3, next_offset: "next1" });
    const job = await h.env.DB.prepare("SELECT source, profile, input_rows, filename FROM lg_cz_jobs WHERE id = ?").bind(r.data.job.id).first<Body>();
    expect(job).toMatchObject({ source: "cleaned", profile: "plq", input_rows: 1 });
    expect(String(job!.filename)).toMatch(/^bw-shopify-ca-/);
    const input = await (await h.env.MEDIA.get(czInputKey(r.data.job.id)))!.text();
    expect(input.split("\n")[0]).toBe("website,company_name,email,first_name,last_name,title,country,city,industry");
    expect(input).toContain("acme.example,acme Co,jane@acme.example,Jane,Doe,Owner,");
  }, SLOW);

  it("MCP-CZ-009 no usable email on the page -> no_leads, nothing queued", async () => {
    bw([site("nomail.example", [])]);
    const r = await call("customize_builtwith", { technology: "Shopify" });
    expect(r.data.error).toBe("no_leads");
    expect((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs").first<Body>())!.n).toBe(0);
  }, SLOW);
});

describe("industry", () => {
  it("MCP-CZ-012 industry filter walks pages, keeps matching categories, reports industries_seen", async () => {
    bwPages([
      { rows: [site("pizza.example", undefined, "Food And Drink"), site("shoe.example", undefined, "Style And Fashion")], next: "p2" },
      { rows: [site("cafe.example", undefined, "Food And Drink"), site("dent.example", undefined, "Health")], next: "p3" },
      { rows: [site("bar.example", undefined, "Food And Drink")], next: "END" },
    ]);
    const r = await call("search_builtwith", { technology: "Toast", country: "CA", industry: "food and drink" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ pages: 3, sites: 5, sites_in_industry: 3, leads: 3, exhausted: true, next_offset: null });
    expect(r.data.rows.map((x: Body) => x.website)).toEqual(["pizza.example", "cafe.example", "bar.example"]);
    expect(r.data.industries_seen["Food And Drink"]).toBe(3);
    expect(bwCalls.map((c) => c.params.arguments.offset ?? null)).toEqual([null, "p2", "p3"]);
    const meter = await h.env.DB.prepare("SELECT calls FROM lg_la_tech_usage").first<Body>();
    expect(meter!.calls).toBe(3);
  }, SLOW);

  it("MCP-CZ-013 several categories, comma separated; no match -> customize says no_leads with industries_seen", async () => {
    bwPages([{ rows: [site("a.example", undefined, "Health"), site("b.example", undefined, "Business And Industrial")], next: "END" }]);
    const r = await call("search_builtwith", { technology: "Jobber", industry: "Business And Industrial, Home And Garden" });
    expect(r.data.rows.map((x: Body) => x.website)).toEqual(["b.example"]);
    const none = await call("customize_builtwith", { technology: "Jobber", industry: "Travel" });
    expect(none.data.error).toBe("no_leads");
    expect(none.data.industries_seen).toMatchObject({ Health: 1 });
  }, SLOW);

  it("MCP-CZ-014 BuiltWith's tech limit answers with a hint and the technologies still unlocked this period", async () => {
    bwPages([{ rows: [site("a.example")], next: "END" }]);
    await call("search_builtwith", { technology: "Shopify" });
    bw([], "END", "Over technology limit of 190");
    const r = await call("search_builtwith", { technology: "TouchBistro", country: "CA" });
    expect(r.data.error).toBe("builtwith_tech_limit");
    expect(r.data.unlocked).toEqual(["Shopify"]);
    expect(r.data.hint).toMatch(/allowance/);
  }, SLOW);

  it("MCP-CZ-015 pages out of range is refused", async () => {
    expect((await h.api("GET", "/api/customizer/builtwith?technology=Shopify&pages=9", { cookie: admin })).status).toBe(400);
  }, SLOW);
});

describe("routes", () => {
  it("MCP-CZ-010 members get 403; a cross-origin POST is refused; bad input is 400", async () => {
    const member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
    expect((await h.api("GET", "/api/customizer/builtwith?technology=Shopify", { cookie: member })).status).toBe(403);
    const xo = await h.fetch(new Request(`${ORIGIN}/api/customizer/builtwith/jobs?technology=Shopify`, {
      method: "POST", headers: { Cookie: `sdr_session=${admin}`, Origin: "https://evil.example" } }));
    expect(xo.status).toBe(403);
    expect((await h.api("GET", "/api/customizer/builtwith?technology=%3Cx%3E", { cookie: admin })).status).toBe(400);
    expect((await h.api("GET", "/api/customizer/builtwith?technology=Shopify&country=ZZ", { cookie: admin })).status).toBe(400);
  }, SLOW);

  it("MCP-CZ-011 leadsCsv escapes commas and quotes", () => {
    const leads = leadsOf([{ ...bwRecord({ D: "x.example", META: { CompanyName: 'Acme, "Best" Inc', Emails: [{ Email: "a@x.example", Name: "Al" }] } }), country: "US" }]);
    expect(leadsCsv(leads).split("\n")[1]).toBe('x.example,"Acme, ""Best"" Inc",a@x.example,Al,,,US,,');
    const noCountry = leadsOf([{ ...bwRecord({ D: "y.example", META: { Emails: [{ Email: "b@y.example" }] } }), country: null }], "CA");
    expect(noCountry[0].country).toBe("CA");
  });
});
