// BuiltWith MCP client (Lead Automation Phase 2, task 14, spec 6.1 / 6.3):
// ENG-UNIT-023..026 and ENG-INT-046. No test reaches the real BuiltWith: the
// fetch stub below throws on any host other than the loopback stub base.
// Fixtures are SYNTHETIC (built from the verified 2026-12-03 shape, fictional
// .example domains; LA-BW-003 "synthetic, re-record", plan R-4).
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTWITH_TOOL, buildListRequest, isAllowedMcpBody, listTechnology, parseListAnswer, type BwResult,
} from "../builtwith";
import { failureText } from "../lacore";
import type { Env } from "../types";

const BASE = "http://127.0.0.1:8796/mcp";
const KEY = "bw-test-key-123";
const env = (over: Partial<Env> = {}) =>
  ({ BUILTWITH_API_KEY: KEY, BUILTWITH_MCP_BASE: BASE, ...over }) as unknown as Env;
const fx = (name: string) => readFileSync(new URL(`./fixtures/builtwith-list-${name}.json`, import.meta.url), "utf8");

interface Sent { url: string; headers: Record<string, string>; body: Record<string, unknown> }
const realFetch = globalThis.fetch;
let sent: Sent[] = [];
afterEach(() => { globalThis.fetch = realFetch; sent = []; });

/** Recording stub. `answer` gets the parsed body and returns a Response (or throws). */
function stub(answer: (body: Record<string, unknown>) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`test tried a real host: ${url}`);
    const body = JSON.parse(String(init?.body ?? "{}"));
    sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
    return answer(body);
  }) as typeof fetch;
}
const ok = (text: string, type = "application/json") => () => new Response(text, { status: 200, headers: { "Content-Type": type } });
const rpcText = (text: string, isError = false) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) } });
const code = (r: BwResult) => (r.ok ? "ok" : r.code);

describe("builtwith client surface", () => {
  it("ENG-UNIT-023 one network function; the only tool literal is list-api; no purchase tool in code", () => {
    const code = readFileSync(new URL("../builtwith.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
    const exported = [...code.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)/gm)].map((m) => m[1]).sort();
    expect(exported).toEqual(["buildListRequest", "isAllowedMcpBody", "listTechnology", "parseListAnswer"]);
    expect(code.match(/\bfetch\(/g)).toHaveLength(1);
    expect(BUILTWITH_TOOL).toBe("list-api");
    expect(code.match(/["'`]list-api["'`]/g)).toHaveLength(1);
    expect(code.match(/["'`]tools\/call["'`]/g)).toHaveLength(1);
    expect(code).not.toMatch(/mpp-|payment-|x402|purchase|usage-api|tools\/list|initialize/i);
    // No exported function takes a tool name or a method.
    for (const m of code.matchAll(/^export\s+(?:async\s+)?function\s+\w+\(([^)]*)\)/gm)) {
      expect(m[1]).not.toMatch(/\b(tool|name|method|params)\b/i);
    }
  });
});

describe("builtwith request (ENG-UNIT-024)", () => {
  it("ENG-UNIT-024 JSON-RPC tools/call list-api {tech, country, meta:true} first page; GB goes out as UK", async () => {
    stub(ok(fx("empty")));
    const r = await listTechnology(env(), "Shopify", "GB");
    expect(code(r)).toBe("ok");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(BASE);
    expect(sent[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(sent[0].headers["content-type"]).toBe("application/json");
    expect(sent[0].headers.accept).toContain("text/event-stream");
    expect(sent[0].body).toEqual({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "list-api", arguments: { tech: "Shopify", country: "UK", meta: true } },
    });
    expect((sent[0].body.params as { arguments: { meta: unknown } }).arguments.meta).toBe(true);
  });

  it("ENG-UNIT-024 later pages send the exact NextOffset; bad arguments send nothing", async () => {
    stub(ok(fx("last")));
    await listTechnology(env(), "  Google-Analytics ", "us", "oQEwEnH2FJuIzeXOEk2T");
    expect(sent[0].body.params).toEqual({
      name: "list-api", arguments: { tech: "Google-Analytics", country: "US", meta: true, offset: "oQEwEnH2FJuIzeXOEk2T" },
    });
    expect(buildListRequest("Shopify", "UK")).not.toBeNull();
    for (const [t, c, o] of [["", "US"], ["Shopify", "BR"], ["Shopify", ""], ["x".repeat(81), "US"],
      ["Shop\nify", "US"], ["Shopify", "US", "bad offset!"]] as [string, string, string?][]) {
      const res = await listTechnology(env(), t, c, o);
      expect(res).toMatchObject({ ok: false, code: "builtwith_bad_response", detail: "invalid_argument" });
    }
    expect(sent).toHaveLength(1);
  });
});

describe("builtwith answers (ENG-UNIT-025)", () => {
  it("ENG-UNIT-025 a page parses into normalised records + the exact NextOffset; UK maps to GB", async () => {
    stub(ok(fx("page1")));
    const r = await listTechnology(env(), "Shopify", "US");
    if (!r.ok) throw new Error(r.code);
    expect(r.page.next_offset).toBe("oQEwEnH2FJuIzeXOEk2T");
    expect(r.page.exhausted).toBe(false);
    expect(r.page.records.map((x) => [x.domain, x.country])).toEqual([
      ["acme-plumbing.example", "US"], ["brightsmile-dental.example", "GB"],
      ["nometa-shop.example", "CA"], ["quiet-cafe.example", null],
    ]);
    const [acme, bright, nometa, quiet] = r.page.records;
    expect(acme).toMatchObject({ company: "Acme Plumbing LLC", vertical: "Business And Industrial", city: "Austin" });
    expect(acme.contacts.map((c) => c.email)).toEqual(
      ["info@acme-plumbing.example", "jane@acme-plumbing.example", "acme.plumbing@gmail.com"]);
    // Emails[] objects and META.Names[] both feed named contacts.
    expect(bright.country_raw).toBe("UK");
    expect(bright.contacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ email: "owner@brightsmile-dental.example", first_name: "Tom", title: "Owner" }),
      expect.objectContaining({ email: "ann@brightsmile-dental.example", first_name: "Ann" }),
    ]));
    expect(nometa).toMatchObject({ company: "Nometa Shop", vertical: "", contacts: [] });
    expect(quiet).toMatchObject({ company: "Quiet Cafe", vertical: "Unknown" });
  });

  it("ENG-UNIT-025 END and an empty page are exhausted; SSE framing and null Results are read", () => {
    const last = parseListAnswer(fx("last"));
    expect(last).toMatchObject({ ok: true, page: { next_offset: null, exhausted: true } });
    if (last.ok) expect(last.page.records[0]).toMatchObject({ domain: "lastpage-books.example", country: "IE" });
    expect(parseListAnswer(fx("empty"))).toEqual({ ok: true, page: { records: [], next_offset: null, exhausted: true } });
    const sse = `event: message\ndata: ${JSON.stringify(JSON.parse(fx("page1")))}\n\n`;
    const p = parseListAnswer(sse);
    expect(p.ok && p.page.records.length).toBe(4);
    expect(p.ok && p.page.next_offset).toBe("oQEwEnH2FJuIzeXOEk2T");
    const nul = parseListAnswer(rpcText(JSON.stringify({ NextOffset: "END", Results: null })));
    expect(nul).toMatchObject({ ok: true, page: { records: [], exhausted: true } });
  });
});

describe("builtwith errors (ENG-UNIT-026)", () => {
  it("ENG-UNIT-026 unset or blank key fails closed without a request", async () => {
    stub(ok(fx("empty")));
    for (const k of [undefined, "", "   "]) {
      expect(await listTechnology(env({ BUILTWITH_API_KEY: k }), "Shopify", "US"))
        .toMatchObject({ ok: false, code: "builtwith_unconfigured" });
    }
    expect(sent).toHaveLength(0);
  });

  it("ENG-UNIT-026 HTTP status, network and timeout map to stable codes", async () => {
    const cases: [number | "throw" | "abort", string][] = [
      [401, "builtwith_auth"], [403, "builtwith_auth"], [429, "builtwith_rate_limited"],
      [500, "builtwith_unavailable"], [502, "builtwith_unavailable"], [503, "builtwith_unavailable"],
      [408, "builtwith_unavailable"], [400, "builtwith_bad_response"], [404, "builtwith_bad_response"],
      ["throw", "builtwith_unavailable"], ["abort", "builtwith_unavailable"],
    ];
    for (const [st, want] of cases) {
      stub(() => {
        if (st === "throw") throw new TypeError("fetch failed");
        if (st === "abort") throw new DOMException("The operation timed out.", "TimeoutError");
        return new Response(`upstream says Bearer ${KEY} nope`, { status: st });
      });
      const r = await listTechnology(env(), "Shopify", "US");
      expect(code(r), String(st)).toBe(want);
      if (!r.ok) {
        expect(r.detail).not.toContain(KEY);
        expect(r.status).toBe(typeof st === "number" ? st : null);
      }
    }
  });

  it("ENG-UNIT-026 'Over technology limit of 190' is its own code (Errors[], plain text, rpc error, 4xx)", async () => {
    const answers = [
      () => new Response(fx("techlimit"), { status: 200 }),
      () => new Response(rpcText("Over technology limit of Unlimited", true), { status: 200 }),
      () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Over technology limit of 190" } })),
      () => new Response("Over technology limit of 190", { status: 400 }),
    ];
    for (const a of answers) {
      stub(a);
      const r = await listTechnology(env(), "repuvup.example", "US");
      expect(r).toMatchObject({ ok: false, code: "builtwith_tech_limit" });
      if (!r.ok) expect(r.detail).toMatch(/Over technology limit/);
    }
    expect(failureText("builtwith_tech_limit")).toMatch(/technology limit/);
  });

  it("ENG-UNIT-026 unknown tech, tool errors and bad shapes; never throws", async () => {
    expect(code(parseListAnswer(fx("unknown-tech")))).toBe("builtwith_unknown_tech");
    const bad = ["", "<html>proxy</html>", "{}", JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }), rpcText("not json at all"),
      rpcText(JSON.stringify({ Results: "x" })), rpcText(JSON.stringify({ foo: 1 })), rpcText("[]"),
      rpcText(JSON.stringify({ Results: [] }), true), "data: nope\n\n"];
    for (const b of bad) {
      stub(ok(b));
      expect(code(await listTechnology(env(), "Shopify", "US")), b).toBe("builtwith_bad_response");
    }
    stub(() => ({ status: 200, ok: true, text: () => Promise.reject(new Error("reset")) }) as unknown as Response);
    expect(code(await listTechnology(env(), "Shopify", "US"))).toBe("builtwith_unavailable");
    for (const c of ["builtwith_tech_limit", "builtwith_unknown_tech", "builtwith_tool_blocked"]) {
      expect(failureText(c)).not.toBe(c);
    }
  });
});

describe("builtwith purchase-tool block (ENG-INT-046)", () => {
  const call = (name: unknown, args: Record<string, unknown> = { tech: "Shopify", country: "US", meta: true }) =>
    ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

  it("ENG-INT-046 the send guard accepts only a tools/call of list-api", () => {
    expect(isAllowedMcpBody(call("list-api"))).toBe(true);
    expect(isAllowedMcpBody(call("list-api", { tech: "Shopify", country: "UK", meta: true, offset: "abc" }))).toBe(true);
    for (const name of ["mpp-purchase", "mpp-buy-list", "mpp-checkout", "payment-create", "payment-intent",
      "payment-confirm", "x402-pay", "x402-purchase", "usage-api", "domain-api", "lists-api", "List-api",
      " list-api", "list-api ", "list-api\u0000", "", null, 7, ["list-api"], { name: "list-api" }]) {
      expect(isAllowedMcpBody(call(name)), JSON.stringify(name)).toBe(false);
    }
    expect(isAllowedMcpBody({ ...call("list-api"), method: "tools/list" })).toBe(false);
    expect(isAllowedMcpBody({ ...call("list-api"), method: "initialize" })).toBe(false);
    expect(isAllowedMcpBody({ ...call("list-api"), jsonrpc: "1.0" })).toBe(false);
    expect(isAllowedMcpBody({ ...call("list-api"), params: { name: "list-api", arguments: {}, tool: "mpp-buy" } })).toBe(false);
    expect(isAllowedMcpBody(call("list-api", { tech: "Shopify", country: "US", meta: true, amount: 5 }))).toBe(false);
    expect(isAllowedMcpBody(call("list-api", { tech: "Shopify", country: "US", meta: "true" }))).toBe(false);
    expect(isAllowedMcpBody(call("list-api", { tech: "Shopify", country: "US" }))).toBe(false);
    for (const v of [null, undefined, "list-api", [], [call("list-api")], 0]) expect(isAllowedMcpBody(v)).toBe(false);
  });

  it("ENG-INT-046 every request the client can send is list-api, whatever the arguments say", async () => {
    stub(ok(fx("page1")));
    const techs = ["Shopify", "mpp-purchase", "payment-create", "x402-pay", "usage-api", "tools/list"];
    for (const t of techs) {
      for (const c of ["US", "GB", "DE"]) await listTechnology(env(), t, c, "oQEwEnH2FJuIzeXOEk2T");
    }
    expect(sent.length).toBe(techs.length * 3);
    for (const s of sent) {
      expect(isAllowedMcpBody(s.body)).toBe(true);
      expect(s.body.method).toBe("tools/call");
      const p = s.body.params as { name: string; arguments: Record<string, unknown> };
      expect(p.name).toBe("list-api");
      expect(Object.keys(p.arguments).sort()).toEqual(["country", "meta", "offset", "tech"]);
    }
    // A tool name smuggled in as the technology stays an argument, never the tool.
    expect(sent.filter((s) => (s.body.params as { arguments: { tech: string } }).arguments.tech === "mpp-purchase"))
      .toHaveLength(3);
  });
});
