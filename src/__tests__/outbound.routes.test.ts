// OB-RT-* : the Outbound control center routes (slice 1) through the real
// router with createAuthHarness(): admin-only gate, validation,
// normalization, the 0031 seed (65 rows, idempotent), and the GET-only,
// cached, budget-claimed Campaign board.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { normBlockValue, splitPaste } from "../obblock";
import { gateFor, parseCampaignName } from "../obcampaigns";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;
type Body = Record<string, any>;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
}, SLOW);

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
}, SLOW);

const call = (method: string, path: string, body?: unknown, cookie: string | null = admin) => h.api(method, path, { cookie, body });
const ok = async (res: Response, status = 200): Promise<Body> => {
  expect(res.status).toBe(status);
  return (await res.json()) as Body;
};

describe("access", () => {
  it("OB-RT-001: every Outbound route is 401 anonymous, 403 for a member, no-store", async () => {
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/outbound/keywords"], ["POST", "/api/outbound/keywords", { phrase: "x y", bucket: "inlume" }],
      ["PATCH", "/api/outbound/keywords/1", { status: "drop" }], ["GET", "/api/outbound/blocklist"],
      ["POST", "/api/outbound/blocklist", { kind: "dnc", values: "a.com" }], ["DELETE", "/api/outbound/blocklist/1"],
      ["GET", "/api/outbound/blocklist/export"], ["GET", "/api/outbound/campaigns"],
    ];
    for (const [m, p, b] of routes) {
      expect((await call(m, p, b, null)).status, `${m} ${p}`).toBe(401);
      const res = await call(m, p, b, member);
      expect(res.status, `${m} ${p}`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ ok: false, error: expect.stringMatching(/^(admin_required|forbidden_page)$/) });
    }
    expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_blocklist").first("n")).toBe(0);
  }, SLOW);
});

describe("keyword bank", () => {
  it("OB-RT-010: migration 0031 seeds Usman's 65 phrases, and re-running it changes nothing (idempotent)", async () => {
    const count = async () => (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_keywords").first("n")) as number;
    expect(await count()).toBe(65);
    await h.env.DB.prepare("UPDATE lg_keywords SET status = 'drop', note = 'edited' WHERE phrase = 'auto body'").run();
    const sql = readFileSync(new URL("../../migrations/0031_lg_outbound.sql", import.meta.url), "utf8");
    const stmts = sql.split("\n").filter((l) => !l.startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
    for (const s of stmts) await h.env.DB.prepare(s).run();
    expect(await count()).toBe(65);
    const row = await h.env.DB.prepare("SELECT status, note FROM lg_keywords WHERE phrase = 'auto body'").first();
    expect(row).toEqual({ status: "drop", note: "edited" });
    const b = await ok(await call("GET", "/api/outbound/keywords"));
    expect(b.total).toBe(65);
    expect(b.counts.cloudpeak.total + b.counts.inlume.total + b.counts.pelican.total).toBe(65);
    expect(b.counts).toMatchObject({ cloudpeak: { total: 27 }, inlume: { total: 20 }, pelican: { total: 18 } });
    expect(b.keywords[0].fit).toEqual({ pct: 85, level: "green", label: "low risk" });
  }, SLOW);

  it("OB-RT-011: POST normalizes the phrase, defaults status test, logs the add; a duplicate is 409", async () => {
    const b = await ok(await call("POST", "/api/outbound/keywords", { phrase: "  Roofing   CONTRACTOR ", bucket: "Inlume" }), 201);
    expect(b.keyword).toMatchObject({ phrase: "roofing contractor", bucket: "inlume", status: "test", api_ok: 0, source: "manual", updated_by: "pedro@westpeak.example" });
    const dup = await call("POST", "/api/outbound/keywords", { phrase: "roofing contractor", bucket: "inlume" });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ ok: false, error: "duplicate" });
    // same phrase in another bucket is a different row
    const other = await ok(await call("POST", "/api/outbound/keywords", { phrase: "roofing contractor", bucket: "pelican" }), 201);
    const log = await h.env.DB.prepare("SELECT keyword_id, action, actor FROM lg_keyword_log ORDER BY id").all();
    expect(log.results).toEqual([
      { keyword_id: b.keyword.id, action: "add", actor: "pedro@westpeak.example" },
      { keyword_id: other.keyword.id, action: "add", actor: "pedro@westpeak.example" },
    ]);
  }, SLOW);

  it("OB-RT-012: validation -> 400 with a stable code, nothing written", async () => {
    const cases: [unknown, string][] = [
      [{ phrase: "x", bucket: "inlume" }, "invalid_phrase"], [{ phrase: "a".repeat(81), bucket: "inlume" }, "invalid_phrase"],
      [{ phrase: "ok phrase", bucket: "acme" }, "invalid_bucket"], [{ phrase: "ok phrase", bucket: "inlume", status: "maybe" }, "invalid_status"],
      [{ phrase: "ok phrase", bucket: "inlume", fit_rate: 1.5 }, "invalid_fit_rate"], [{ phrase: "ok phrase", bucket: "inlume", api_ok: "yes" }, "invalid_api_ok"],
      [{ phrase: "ok phrase", bucket: "inlume", sites_found: -1 }, "invalid_sites_found"], [[1, 2], "invalid_json"],
    ];
    for (const [body, error] of cases) {
      const res = await call("POST", "/api/outbound/keywords", body);
      expect(res.status, error).toBe(400);
      expect(((await res.json()) as Body).error).toBe(error);
    }
    expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_keywords").first("n")).toBe(65);
  }, SLOW);

  it("OB-RT-013: PATCH edits and drops by id (path or body), logs the diff, 404 unknown, 409 on a clashing rename", async () => {
    const id = (await h.env.DB.prepare("SELECT id FROM lg_keywords WHERE phrase = 'auto body'").first("id")) as number;
    const e = await ok(await call("PATCH", `/api/outbound/keywords/${id}`, { fit_rate: 0.42, note: "re-tested", api_ok: false }));
    expect(e.keyword).toMatchObject({ fit_rate: 0.42, note: "re-tested", api_ok: 0, updated_by: "pedro@westpeak.example" });
    expect(e.keyword.fit).toEqual({ pct: 42, level: "yellow", label: "42% fit" });
    const d = await ok(await call("PATCH", "/api/outbound/keywords", { id, status: "drop" }));
    expect(d.keyword.status).toBe("drop");
    const log = await h.env.DB.prepare("SELECT action, diff_json FROM lg_keyword_log WHERE keyword_id = ?1 ORDER BY id").bind(id).all<Body>();
    expect(log.results.map((r) => r.action)).toEqual(["edit", "drop"]);
    expect(JSON.parse(log.results[1].diff_json)).toEqual({ status: ["keep", "drop"] });
    expect((await call("PATCH", "/api/outbound/keywords/999999", { status: "keep" })).status).toBe(404);
    expect((await call("PATCH", `/api/outbound/keywords/${id}`, { phrase: "auto repair" })).status).toBe(409);
    expect((await call("PATCH", `/api/outbound/keywords/${id}`, {})).status).toBe(400);
  }, SLOW);
});

describe("block lists", () => {
  it("OB-RT-020: normBlockValue folds URLs and sub-domains to the root domain, lower-cases emails, refuses junk", () => {
    expect(normBlockValue("https://www.Acme.com/about?x=1")).toBe("acme.com");
    expect(normBlockValue("mail.shop.acme.co.uk")).toBe("acme.co.uk");
    expect(normBlockValue("ACME.COM.")).toBe("acme.com");
    expect(normBlockValue("acme.com:8080/path")).toBe("acme.com");
    expect(normBlockValue("<Bob.Smith@Mail.Acme.com>")).toBe("bob.smith@mail.acme.com");
    expect(normBlockValue("mailto:jo@acme.io")).toBe("jo@acme.io");
    for (const junk of ["acme", "not a domain", "@acme.com", "bob@", "a..b@acme.com", "acme.c0m", ""]) expect(normBlockValue(junk), junk).toBeNull();
    expect(splitPaste("a.com, b.com;c.com\n d.com\te.com")).toEqual(["a.com", "b.com", "c.com", "d.com", "e.com"]);
  });

  it("OB-RT-021: paste adds normalized values once, counts duplicates and invalid lines, search + kind filter, delete", async () => {
    const r = await ok(await call("POST", "/api/outbound/blocklist", {
      kind: "client", reason: "current client", values: "https://www.Acme.com/x\nacme.com\nshop.beta.io, jo@Gamma.com\nnope",
    }));
    expect(r).toMatchObject({ ok: true, kind: "client", received: 5, normalized: 3, added: 3, duplicates: 0, invalid_count: 1, invalid: ["nope"] });
    const again = await ok(await call("POST", "/api/outbound/blocklist", { kind: "client", values: ["acme.com", "new.org"] }));
    expect(again).toMatchObject({ added: 1, duplicates: 1 });
    await ok(await call("POST", "/api/outbound/blocklist", { kind: "dnc", values: "acme.com" })); // same value, other list
    const all = await ok(await call("GET", "/api/outbound/blocklist"));
    expect(all.total).toBe(5);
    expect(all.counts).toEqual({ client: 4, dnc: 1 });
    expect(all.items[0]).toMatchObject({ added_by: "pedro@westpeak.example" });
    const q = await ok(await call("GET", "/api/outbound/blocklist?q=ACME&kind=client"));
    expect(q.items.map((i: Body) => i.value)).toEqual(["acme.com"]);
    const del = await ok(await call("DELETE", `/api/outbound/blocklist/${q.items[0].id}`));
    expect(del).toEqual({ ok: true, deleted: 1 });
    expect((await call("DELETE", `/api/outbound/blocklist/${q.items[0].id}`)).status).toBe(404);
    const exp = await call("GET", "/api/outbound/blocklist/export");
    expect(exp.headers.get("content-type")).toContain("text/plain");
    expect(await exp.text()).toBe("acme.com\nbeta.io\njo@gamma.com\nnew.org\n");
    expect(await (await call("GET", "/api/outbound/blocklist/export?kind=dnc")).text()).toBe("acme.com\n");
  }, SLOW);

  it("OB-RT-022: paste validation: bad kind, no values, too many values", async () => {
    for (const [body, error] of [[{ kind: "x", values: "a.com" }, "invalid_kind"], [{ kind: "dnc", values: " " }, "no_values"],
      [{ kind: "dnc", values: Array.from({ length: 5001 }, (_, i) => `d${i}.com`) }, "too_many_values"]] as [unknown, string][]) {
      const res = await call("POST", "/api/outbound/blocklist", body);
      expect(res.status, error).toBe(400);
      expect(((await res.json()) as Body).error).toBe(error);
    }
  }, SLOW);

  it("OB-RT-023: export with a Bearer is judged on LEADGEN_INGEST_TOKEN alone (fails closed)", async () => {
    await ok(await call("POST", "/api/outbound/blocklist", { kind: "dnc", values: "x.com" }));
    const get = (auth: string) => h.fetch(new Request("https://outbound-deck.test/api/outbound/blocklist/export", { headers: { Authorization: auth } }));
    expect((await get("Bearer anything")).status).toBe(401); // secret unset
    (h.env as unknown as Record<string, string>).LEADGEN_INGEST_TOKEN = "lg-secret";
    expect((await get("Bearer wrong")).status).toBe(401);
    const res = await get("Bearer lg-secret");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("x.com\n");
  }, SLOW);
});

describe("campaign board", () => {
  const stat = (id: string, name: string, status: number, leads: number, sent: number, bounced: number, replies = 0) => ({
    campaign_id: id, campaign_name: name, campaign_status: status, leads_count: leads, contacted_count: sent,
    emails_sent_count: sent, reply_count_unique: replies, bounced_count: bounced, completed_count: 0,
  });
  const DATA: Record<string, unknown[]> = {
    "k-wp": [
      stat("c1", "NEW · Cloudpeak · DM", 1, 500, 1000, 10, 7), stat("c2", "NEW · Cloudpeak · Generic", 1, 400, 400, 10),
      stat("c3", "NEW · Inlume · Decision-maker", 1, 300, 200, 8), stat("c4", "NEW · Inlume · Generic", 0, 300, 0, 0),
      stat("h1", "HOLD · Cloudpeak", 2, 2500, 0, 0), stat("x1", "Old campaign", 1, 9, 9, 9),
    ],
    "k-pq": [stat("c5", "NEW · Pelican · DM", 1, 100, 50, 0), stat("c6", "NEW · Pelican · Generic", 1, 100, 0, 0), stat("h2", "HOLD · Pelican", 2, 800, 0, 0)],
  };
  let calls: string[];
  beforeEach(() => {
    calls = [];
    const env = h.env as unknown as Record<string, string>;
    env.INSTANTLY_KEY_WESTPEAK = "k-wp"; env.INSTANTLY_READ_KEY_PELICANIQ = "k-pq";
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
      const key = (new Headers(init?.headers).get("Authorization") ?? "").replace("Bearer ", "");
      calls.push(`${init?.method ?? "GET"} ${url.pathname} ${key}`);
      const all = DATA[key] as Body[];
      const body = url.pathname === "/api/v2/campaigns/analytics"
        ? all.filter((c) => url.searchParams.getAll("ids").includes(c.campaign_id))
        : { items: all.filter((c) => c.campaign_name.toLowerCase().includes(String(url.searchParams.get("search")).toLowerCase()))
          .map((c) => ({ id: c.campaign_id, name: c.campaign_name, status: c.campaign_status, timestamp_created: "2026-10-30T00:00:00.000Z", campaign_schedule: { start_date: "2026-11-01" } })) };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
  });

  it("OB-RT-030: board per bucket: DM / Generic, bounce %, gates, HOLD leads, launched_at; GET only; cached 10 min; budget claimed", async () => {
    const b = await ok(await call("GET", "/api/outbound/campaigns"));
    expect(calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(calls.length).toBe(6);
    expect(calls.filter((c) => c.includes("/analytics")).length).toBe(2);
    const cp = b.buckets.find((x: Body) => x.bucket === "cloudpeak");
    expect(cp.dm[0]).toMatchObject({ id: "c1", leads: 500, sent: 1000, bounced: 10, replies: 7, bounce_pct: 1, gate: { level: "green", label: "ready to scale" }, status_text: "Active", live: true });
    expect(cp.dm[0].launched_at).toBe("2026-11-01T00:00:00.000Z");
    expect(cp.generic[0]).toMatchObject({ bounce_pct: 2.5, gate: { level: "yellow" } });
    expect(cp.hold).toMatchObject({ leads: 2500 });
    expect(cp.totals).toMatchObject({ sent: 1400, bounced: 20, bounce_pct: 1.43, gate: { level: "green" } });
    const inv = b.buckets.find((x: Body) => x.bucket === "inlume");
    expect(inv.dm[0].gate.level).toBe("red");
    expect(inv.generic[0]).toMatchObject({ gate: { level: "waiting" }, launched_at: null, live: false });
    const ps = b.buckets.find((x: Body) => x.bucket === "pelican");
    expect(ps.hold.leads).toBe(800);
    expect(b.workspaces.map((w: Body) => [w.workspace, w.state])).toEqual([["westpeak", "ok"], ["pelicaniq", "ok"]]);
    expect(JSON.stringify(b)).not.toContain("Old campaign");
    const budget = await h.env.DB.prepare("SELECT workspace, calls FROM sdr_mh_calls ORDER BY workspace").all();
    expect(budget.results).toEqual([{ workspace: "pelicaniq", calls: 3 }, { workspace: "westpeak", calls: 3 }]);
    await ok(await call("GET", "/api/outbound/campaigns")); // inside 10 min: served from D1
    expect(calls.length).toBe(6);
  }, SLOW);

  it("OB-RT-031: over the daily budget or without a key: no Instantly call, a state per workspace, never a 500", async () => {
    const env = h.env as unknown as Record<string, string>;
    delete env.INSTANTLY_READ_KEY_PELICANIQ;
    const day = new Date().toISOString().slice(0, 10);
    await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('westpeak', ?1, 3000)").bind(day).run();
    const b = await ok(await call("GET", "/api/outbound/campaigns"));
    expect(calls).toEqual([]);
    expect(b.workspaces.map((w: Body) => [w.workspace, w.state, w.stale])).toEqual([["westpeak", "budget", true], ["pelicaniq", "no_key", true]]);
    expect(b.buckets.every((x: Body) => x.dm.length === 0 && x.generic.length === 0)).toBe(true);
  }, SLOW);

  it("OB-RT-032: parseCampaignName / gateFor", () => {
    expect(parseCampaignName("NEW · Inlume · DM")).toEqual({ stage: "new", bucket: "inlume", kind: "dm" });
    expect(parseCampaignName("HOLD · PelicanIQ")).toEqual({ stage: "hold", bucket: "pelican", kind: null });
    expect(parseCampaignName("NEW · Pelican · Decision-maker")).toEqual({ stage: "new", bucket: "pelican", kind: "dm" });
    expect(parseCampaignName("HOLD · CloudPeak · Generic (awaiting v3 copy)")).toEqual({ stage: "hold", bucket: "cloudpeak", kind: "generic" });
    expect(parseCampaignName("New campaign")).toBeNull();
    expect(gateFor(0, 0).level).toBe("waiting");
    expect(gateFor(100, 1)).toEqual({ level: "green", label: "ready to scale", bounce_pct: 1 });
    expect(gateFor(100, 2).level).toBe("yellow");
    expect(gateFor(100, 3)).toEqual({ level: "red", label: "pause", bounce_pct: 3 });
  });
});
