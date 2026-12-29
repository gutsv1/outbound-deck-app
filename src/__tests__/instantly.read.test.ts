// Mailbox Health -- Instantly GET-only readers (MH-1) and the
// shared write-trapping stub. Test plan: test-plan-sweep.md "Instantly GET-only
// readers" (SWEEP-IN-001..005) + MH-IN-U-00x (implementation-plan section 6).
// No Miniflare: the readers only need `fetch`, which stubInstantly replaces.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyticsBatches, dailyAccountAnalytics, getEmail, instantlyReadKey, listAccounts, sendReply } from "../instantly";
import { runKeyGuard } from "../keyguard";
import { MH_ANALYTICS_URL_MAX, type Env } from "../types";
import { nonGetCalls, rawAccount, rawDaily, stubInstantly, type IxCall } from "./helpers/instantlystub";

const KEY = "ixk-SECRET-westpeak-7f3a";
const KEY2 = "ixk-SECRET-ws2-91bc";
const env = (extra: Record<string, string> = {}): Env => ({ ...extra }) as unknown as Env;
const E = env();
const emails = (n: number, pad = ""): string[] => Array.from({ length: n }, (_, i) => `m${i}${pad}@westpeakmail.example`);

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("instantlyReadKey", () => {
  it("SWEEP-IN-004 / MH-IN-U-001: READ key first, then the send key, else null", () => {
    expect(instantlyReadKey(env({ INSTANTLY_READ_KEY_WESTPEAK: "r", INSTANTLY_KEY_WESTPEAK: "s" }), "westpeak")).toBe("r");
    expect(instantlyReadKey(env({ INSTANTLY_KEY_WESTPEAK: "s" }), "westpeak")).toBe("s");
    expect(instantlyReadKey(env({ INSTANTLY_READ_KEY_WESTPEAK: "", INSTANTLY_KEY_WESTPEAK: "s" }), "westpeak")).toBe("s");
    expect(instantlyReadKey(env({ INSTANTLY_READ_KEY_SALESCANYON_WS2: "r2" }), "salescanyon_ws2")).toBe("r2");
    expect(instantlyReadKey(env({ INSTANTLY_KEY_WESTPEAK: "s" }), "bryt")).toBeNull();
    expect(instantlyReadKey(env(), "westpeak")).toBeNull();
  });
});

describe("listAccounts", () => {
  it("SWEEP-IN-001: one GET per page, limit=100, starting_after, normalised items", async () => {
    const all = [rawAccount("Ann@WestpeakMail.example", { status: -2, junk: "x" }), ...emails(149).map((e) => rawAccount(e))];
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" }, accounts: { westpeak: all } });
    const p1 = await listAccounts(E, KEY, null);
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.data.items).toHaveLength(100);
    expect(p1.data.items[0]).toEqual({
      email: "ann@westpeakmail.example", first_name: "Adam", last_name: "Stone", status: -2, warmup_status: 1,
      stat_warmup_score: 98, provider_code: 2, daily_limit: 30, timestamp_created: "2026-01-01T00:00:00.000Z", setup_pending: false,
    });
    expect(p1.data.next_starting_after).toBe(all[99].email);
    const p2 = await listAccounts(E, KEY, p1.data.next_starting_after);
    expect(p2.ok && p2.data.items.length).toBe(50);
    expect(p2.ok && p2.data.next_starting_after).toBeNull();
    expect(calls).toEqual<IxCall[]>([
      { method: "GET", path: "/api/v2/accounts", query: { limit: "100" }, ws: "westpeak" },
      { method: "GET", path: "/api/v2/accounts", query: { limit: "100", starting_after: all[99].email as string }, ws: "westpeak" },
    ]);
  });

  it("MH-IN-U-002: honours INSTANTLY_API_BASE and skips rows without an email", async () => {
    const calls = stubInstantly({ origin: "http://127.0.0.1:8799", workspaces: { [KEY]: "inlume" }, accounts: { inlume: [{ first_name: "x" }, rawAccount("a@b.co")] } });
    const r = await listAccounts(env({ INSTANTLY_API_BASE: "http://127.0.0.1:8799" }), KEY, null);
    expect(r.ok && r.data.items.map((a) => a.email)).toEqual(["a@b.co"]);
    expect(calls.map((c) => c.ws)).toEqual(["inlume"]);
  });
});

describe("getEmail", () => {
  it("SWEEP-IN-005: GET /api/v2/emails/{id} -> eaccount (lower-cased); 404 -> not_found", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" }, emails: { westpeak: { "em-1": { id: "em-1", eaccount: "Adam@WestpeakMail.example", ue_type: 2, lead: "l@x.com" } } } });
    expect(await getEmail(E, KEY, "em-1", 2500)).toEqual({ ok: true, data: { id: "em-1", eaccount: "adam@westpeakmail.example", ue_type: 2, lead: "l@x.com" } });
    expect(await getEmail(E, KEY, "em-404", 2500)).toEqual({ ok: false, status: 404, retryable: false, error: "not_found" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/v2/emails/em-1", "GET /api/v2/emails/em-404"]);
  });
});

describe("dailyAccountAnalytics", () => {
  const ix = () => stubInstantly({
    workspaces: { [KEY]: "westpeak" },
    daily: { westpeak: [rawDaily("m0@westpeakmail.example", "2026-10-25", 30, 1), rawDaily("m1@westpeakmail.example", "2026-10-26", 12, 0), rawDaily("m0@westpeakmail.example", "2026-09-01", 99, 9), rawDaily("zz@other.co", "2026-10-25", 5, 5)] },
  });

  it("MH-IN-U-004: one GET with a literal-comma emails= list and the date range; rows normalised", async () => {
    const calls = ix();
    const r = await dailyAccountAnalytics(E, KEY, ["m0@westpeakmail.example", "M1@westpeakmail.example"], "2026-10-25", "2026-10-31");
    expect(r).toEqual({ ok: true, data: [
      { email: "m0@westpeakmail.example", date: "2026-10-25", sent: 30, bounced: 1, contacted: 30, replies: 0, opened: 0 },
      { email: "m1@westpeakmail.example", date: "2026-10-26", sent: 12, bounced: 0, contacted: 12, replies: 0, opened: 0 },
    ] });
    expect(calls).toEqual([{ method: "GET", path: "/api/v2/accounts/analytics/daily", ws: "westpeak", query: { emails: "m0@westpeakmail.example,M1@westpeakmail.example", start_date: "2026-10-25", end_date: "2026-10-31" } }]);
  });

  it("SWEEP-IN-003: > 200 emails or > 31 days -> batch_too_large with no call; 200 x 31 is allowed", async () => {
    const calls = ix();
    const tooLarge = { ok: false, status: 0, retryable: false, error: "batch_too_large" };
    expect(await dailyAccountAnalytics(E, KEY, emails(201), "2026-10-25", "2026-10-31")).toEqual(tooLarge);
    expect(await dailyAccountAnalytics(E, KEY, emails(2), "2026-10-01", "2026-11-01")).toEqual(tooLarge);
    expect(calls).toHaveLength(0);
    expect((await dailyAccountAnalytics(E, KEY, emails(200), "2026-10-01", "2026-10-31")).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("MH-IN-U-005: a URL over MH_ANALYTICS_URL_MAX is refused without a call; bad range and empty list never call", async () => {
    const calls = ix();
    const long = emails(150, "-a-rather-long-mailbox-local-part");
    expect(await dailyAccountAnalytics(E, KEY, long, "2026-10-25", "2026-10-31")).toMatchObject({ ok: false, error: "batch_too_large" });
    expect(await dailyAccountAnalytics(E, KEY, emails(1), "2026-10-31", "2026-10-25")).toMatchObject({ ok: false, error: "bad_range" });
    expect(await dailyAccountAnalytics(E, KEY, emails(1), "2026-10-31T00:00", "2026-11-01")).toMatchObject({ ok: false, error: "bad_range" });
    expect(await dailyAccountAnalytics(E, KEY, [], "2026-10-25", "2026-10-31")).toEqual({ ok: true, data: [] });
    expect(calls).toHaveLength(0);
  });

  it("MH-IN-U-006: analyticsBatches packs <= 200 under the URL cap, keeps order, honours a halved maxBatch", () => {
    const list = [...emails(450), ...emails(150, "-a-rather-long-mailbox-local-part")];
    const b = analyticsBatches(E, list, "2026-10-25", "2026-10-31");
    expect(b.flat()).toEqual(list);
    for (const batch of b) {
      expect(batch.length).toBeLessThanOrEqual(200);
      const url = `https://api.instantly.ai/api/v2/accounts/analytics/daily?emails=${batch.join(",")}&start_date=2026-10-25&end_date=2026-10-31`;
      expect(url.length).toBeLessThanOrEqual(MH_ANALYTICS_URL_MAX);
    }
    expect(b[0]).toHaveLength(200);
    expect(b.some((x) => x.length < 200 && x[0].includes("long"))).toBe(true);
    expect(analyticsBatches(E, emails(100), "2026-10-25", "2026-10-31", 25).map((x) => x.length)).toEqual([25, 25, 25, 25]);
    expect(analyticsBatches(E, [], "2026-10-25", "2026-10-31")).toEqual([]);
  });

  it("MH-IN-U-007 (R8): a 414 maps to batch_too_large; the packed halves then succeed", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" }, maxUrlLength: 3000, daily: { westpeak: [] } });
    const list = emails(200);
    const big = await dailyAccountAnalytics(E, KEY, list, "2026-10-25", "2026-10-31");
    expect(big).toEqual({ ok: false, status: 414, retryable: false, error: "batch_too_large" });
    for (const half of analyticsBatches(E, list, "2026-10-25", "2026-10-31", 100)) {
      expect((await dailyAccountAnalytics(E, KEY, half, "2026-10-25", "2026-10-31")).ok).toBe(true);
    }
    expect(calls).toHaveLength(3);
    expect(nonGetCalls(calls)).toEqual([]);
  });
});

describe("failures are results, never throws", () => {
  const readers = (key: string, t = 50) => [
    () => listAccounts(E, key, null, t),
    () => dailyAccountAnalytics(E, key, ["m0@westpeakmail.example"], "2026-10-25", "2026-10-31", t),
    () => getEmail(E, key, "em-1", t),
  ];
  const cases: [string, () => Response | Error | "hang", Record<string, unknown>][] = [
    ["401", () => new Response("no", { status: 401 }), { status: 401, retryable: false, error: "scope_missing" }],
    ["403", () => new Response("no", { status: 403 }), { status: 403, retryable: false, error: "scope_missing" }],
    ["429", () => new Response("slow", { status: 429 }), { status: 429, retryable: true, error: "rate_limited" }],
    ["500", () => new Response("x", { status: 500 }), { status: 500, retryable: true, error: "upstream_error" }],
    ["503", () => new Response("x", { status: 503 }), { status: 503, retryable: true, error: "upstream_error" }],
    ["400", () => new Response("x", { status: 400 }), { status: 400, retryable: false, error: "http_400" }],
    ["network", () => new TypeError("fetch failed"), { status: 0, retryable: true, error: "network" }],
    ["timeout", () => "hang", { status: 0, retryable: true, error: "timeout" }],
    ["bad json", () => new Response("<html>", { status: 200 }), { status: 200, retryable: true, error: "bad_json" }],
  ];
  for (const [name, fault, want] of cases) {
    it(`SWEEP-IN-002 / MH-IN-U-008: ${name} -> {ok:false} from every reader`, async () => {
      const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" }, faults: fault });
      for (const read of readers(KEY)) await expect(read()).resolves.toEqual({ ok: false, ...want });
      expect(calls).toHaveLength(3);
      expect(nonGetCalls(calls)).toEqual([]);
    });
  }

  it("MH-IN-U-009: an unknown key reads as scope_missing (stub answers 401)", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" } });
    for (const read of readers("ixk-unknown")) expect(await read()).toMatchObject({ ok: false, error: "scope_missing" });
    expect(calls.every((c) => c.ws === null)).toBe(true);
  });

  it("MH-IN-U-010: no key value and no emails= list ever reaches a log line", async () => {
    let n = 0;
    const faults = (): Response | Error | "hang" => [new Response("x", { status: 401 }), new Response("x", { status: 503 }), new TypeError(`boom ${KEY}`), "hang" as const][n++ % 4];
    stubInstantly({ workspaces: { [KEY]: "westpeak", [KEY2]: "salescanyon_ws2" }, faults });
    for (let i = 0; i < 4; i++) for (const k of [KEY, KEY2]) for (const read of readers(k, 20)) await read();
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).toMatch(/^sdr_mailbox_health instantly_read /);
      expect(line).not.toContain("SECRET");
      expect(line).not.toContain("westpeakmail.example");
      expect(line).not.toContain("?");
    }
  });
});

describe("read-only proof (instantly.ts source)", () => {
  const src = readFileSync(new URL("../instantly.ts", import.meta.url), "utf8");
  const body = (name: string): string => {
    const at = src.search(new RegExp(`\\n(export )?(async )?function ${name}\\b`));
    const end = src.indexOf("\n}\n", at);
    return src.slice(at, end + 2);
  };
  it("MH-IN-U-003 (SWEEP-RO-001, instantly.ts part): the only method: values are GET in instantlyGet, POST in sendReply, the leads/list search and leads/add", () => {
    // sc-00001 adds the third: the leads/list SEARCH, path hard-coded (AB-RO-001).
    // Customizer (CZL-001) adds exactly one more: POST /api/v2/leads/add, path hard-coded.
    expect([...src.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1])).toEqual(["POST", "GET", "POST", "POST"]);
    expect(body("sendReply")).toContain('method: "POST"');
    expect(body("instantlyGet")).toContain('method: "GET"');
    expect(src.match(/\bfetch\(/g)).toHaveLength(4);
    expect(body("instantlyLeadsAdd")).toContain('const path = "/api/v2/leads/add";');
    expect(body("instantlyLeadsAdd")).toContain('method: "POST"');
    expect(body("instantlyLeadsAdd")).not.toMatch(/path:\s*string/);
    expect(body("addLeads")).toContain("instantlyLeadsAdd(");
    expect(body("addLeads")).toContain("skip_if_in_workspace: true");
    expect(body("addLeads")).not.toMatch(/\bfetch\(|method:/);
    expect(body("instantlyLeadsList")).toContain('const path = "/api/v2/leads/list";');
    expect(body("instantlyLeadsList")).not.toMatch(/path:\s*string/);
    expect(body("listLeadsPage")).toContain("instantlyLeadsList(");
    expect(body("listLeadsPage")).not.toMatch(/\bfetch\(|method:/);
    for (const r of ["listAccounts", "dailyAccountAnalytics", "getEmail"]) {
      expect(body(r)).toContain("instantlyGet(");
      expect(body(r)).not.toMatch(/\bfetch\(|method:/);
    }
  });
});

describe("stubInstantly", () => {
  it("IXSTUB-U-001: any non-GET is recorded and throws; the readers would see it as a network error", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" } });
    const h = { Authorization: `Bearer ${KEY}` };
    await expect(fetch("https://api.instantly.ai/api/v2/accounts/a@b.co/pause", { method: "POST", headers: h })).rejects.toThrow(/unexpected Instantly write: POST/);
    await expect(fetch("https://api.instantly.ai/api/v2/api-keys/x", { method: "DELETE", headers: h })).rejects.toThrow(/DELETE/);
    await expect(fetch("https://api.instantly.ai/api/v2/emails/reply", { method: "POST", headers: h, body: "{}" })).rejects.toThrow(/write/);
    expect(nonGetCalls(calls).map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/v2/accounts/a@b.co/pause", "DELETE /api/v2/api-keys/x", "POST /api/v2/emails/reply"]);
  });

  it("IXSTUB-U-002: allowReply opens POST /api/v2/emails/reply only; sendReply works through it unchanged", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak" }, allowReply: (b) => new Response(JSON.stringify({ id: `em-${String(b.eaccount)}` })) });
    const r = await sendReply(E, KEY, { reply_to_uuid: "u", eaccount: "a@b.co", subject: "s", body: { text: "t" } });
    expect(r).toEqual({ ok: true, id: "em-a@b.co" });
    await expect(fetch("https://api.instantly.ai/api/v2/accounts/pause", { method: "POST", headers: { Authorization: `Bearer ${KEY}` } })).rejects.toThrow(/write/);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/v2/emails/reply", ws: "westpeak" });
    expect(JSON.parse(calls[0].body ?? "")).toEqual({ reply_to_uuid: "u", eaccount: "a@b.co", subject: "s", body: { text: "t" } });
  });

  it("IXSTUB-U-003: GET /api/v2/api-keys answers {items:[]} so runKeyGuard deletes nothing", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak", [KEY2]: "salescanyon_ws2" } });
    const r = await runKeyGuard(env({ INSTANTLY_KEY_WESTPEAK: KEY, INSTANTLY_KEY_SALESCANYON_WS2: KEY2 }));
    expect(r).toEqual({ deleted: [], unknown: [] });
    expect(calls.map((c) => `${c.method} ${c.path} ${c.ws}`)).toEqual(["GET /api/v2/api-keys westpeak", "GET /api/v2/api-keys salescanyon_ws2"]);
  });

  it("IXSTUB-U-004: maps the Bearer key to its workspace, never records the key, passes other origins through", async () => {
    const prev = vi.fn(async () => new Response("other"));
    vi.stubGlobal("fetch", prev);
    const calls = stubInstantly({ workspaces: { [KEY]: "westpeak", [KEY2]: "salescanyon_ws2" }, accounts: { salescanyon_ws2: [rawAccount("w2@x.co")] } });
    expect((await listAccounts(E, KEY2, null)).ok).toBe(true);
    expect((await listAccounts(E, KEY, null)).ok).toBe(true);
    expect(await (await fetch("https://cloudflare-dns.com/dns-query?name=x")).text()).toBe("other");
    expect(prev).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.ws)).toEqual(["salescanyon_ws2", "westpeak"]);
    expect(JSON.stringify(calls)).not.toContain("SECRET");
  });

  it("IXSTUB-U-005: an unknown GET path throws (a new endpoint cannot slip past the stub)", async () => {
    stubInstantly({ workspaces: { [KEY]: "westpeak" } });
    await expect(fetch("https://api.instantly.ai/api/v2/emails?limit=1", { headers: { Authorization: `Bearer ${KEY}` } })).rejects.toThrow(/unexpected Instantly path/);
  });
});
