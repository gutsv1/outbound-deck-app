// EmailListVerify bulk client (Lead Automation Phase 2, task 15, AD-8,
// spec 6.3 / 12): ENG-UNIT-027 (LA-ELV-001), ENG-UNIT-028 (LA-ELV-002/003)
// and ENG-UNIT-013 (LA-U-013) through the client. No test reaches the real
// ELV: the fetch stub below throws on any host other than loopback. The result
// fixtures (src/__tests__/fixtures/elv-result-*.csv) use fictional .example
// addresses in the column layout lg_elv.py reads (email / ELV Email, ELV Result).
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  elvDownload, elvProgress, elvRetryable, elvUpload, normaliseEmails, parseResultFile,
  type ElvFail,
} from "../elv";
import { failureText } from "../lacore";
import type { Env } from "../types";

const BASE = "http://127.0.0.1:8796";
const KEY = "elv-test-key-6f3a9c";
const env = (over: Partial<Env> = {}) =>
  ({ ELV_API_KEY: KEY, ELV_API_BASE: BASE, ...over }) as unknown as Env;
const fx = (name: string) => readFileSync(new URL(`./fixtures/elv-result-${name}.csv`, import.meta.url), "utf8");

interface Sent {
  url: string; method: string; headers: Record<string, string>;
  file?: { name: string; type: string; text: string }; quality?: string | null;
}
const realFetch = globalThis.fetch;
let sent: Sent[] = [];
afterEach(() => { globalThis.fetch = realFetch; sent = []; });

/** Recording stub. `answer` gets the URL and returns a Response (or throws). */
function stub(answer: (url: string, n: number) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`test tried a real host: ${url}`);
    const s: Sent = { url, method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()) };
    if (init?.body instanceof FormData) {
      const f = init.body.get("file_contents") as unknown as File;
      s.file = { name: f.name, type: f.type, text: await f.text() };
      s.quality = init.body.get("quality") as string | null;
    }
    sent.push(s);
    return answer(url, sent.length);
  }) as typeof fetch;
}
const res = (status: number, body: string, type = "text/plain") =>
  new Response(body, { status, headers: { "Content-Type": type } });
const code = (r: { ok: true } | ElvFail) => (r.ok ? "ok" : r.code);
const EMAILS = ["ok1@alpha.example", "ok2@beta.example", "info@gamma.example"];

describe("elv client surface", () => {
  it("ENG-UNIT-027 three network calls, one fetch, the key never in a URL, no logging", () => {
    const src = readFileSync(new URL("../elv.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
    const net = [...src.matchAll(/^export\s+async\s+function\s+(\w+)/gm)].map((m) => m[1]).sort();
    expect(net).toEqual(["elvDownload", "elvProgress", "elvUpload"]);
    expect(src.match(/\bfetch\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/console\.|secret=|[?&]key=|apps\.emaillistverify/);
    expect(src).toMatch(/"x-api-key": String\(env\.ELV_API_KEY\)/);
  });
});

describe("elv bulk flow (ENG-UNIT-027 / LA-ELV-001)", () => {
  it("ENG-UNIT-027 upload -> progress -> download in order, key header on each, list id reused", async () => {
    const csv = "email,ELV Result\nok1@alpha.example,ok\nok2@beta.example,ok\ninfo@gamma.example,ok_for_all\n";
    stub((url, n) => {
      if (n === 1) return res(200, '"4808801"');
      if (n === 2) return res(200, JSON.stringify({ status: "processing", progress: 40 }), "application/json");
      if (n === 3) return res(200, JSON.stringify({ status: "finished", progress: 100 }), "application/json");
      return res(200, csv, "text/csv");
    });
    const up = await elvUpload(env(), [" OK2@Beta.example", "ok1@alpha.example", "info@gamma.example", "ok1@alpha.example"], "run-42");
    expect(up).toEqual({ ok: true, list_id: "4808801", emails: ["info@gamma.example", "ok1@alpha.example", "ok2@beta.example"] });
    if (!up.ok) return;
    const p1 = await elvProgress(env(), up.list_id);
    expect(p1).toEqual({ ok: true, finished: false, status: "processing", percent: 40 });
    const p2 = await elvProgress(env(), up.list_id);
    expect(p2).toMatchObject({ ok: true, finished: true, status: "finished" });
    const dl = await elvDownload(env(), up.list_id, up.emails);
    expect(dl).toEqual({
      ok: true, verified: ["ok1@alpha.example", "ok2@beta.example"], missing: 0,
      results: { "info@gamma.example": "ok_for_all", "ok1@alpha.example": "ok", "ok2@beta.example": "ok" },
      counts: { ok: 2, ok_for_all: 1 },
    });
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST ${BASE}/api/verifyApiFile`,
      `GET ${BASE}/api/maillists/4808801/progress`,
      `GET ${BASE}/api/maillists/4808801/progress`,
      `GET ${BASE}/api/maillists/4808801?format=csv&addEmail=true`,
    ]);
    for (const s of sent) {
      expect(s.headers["x-api-key"]).toBe(KEY);
      expect(s.url).not.toContain(KEY);
    }
    expect(sent[0].file).toEqual({
      name: "la_run-42.csv", type: "text/csv",
      text: "email\ninfo@gamma.example\nok1@alpha.example\nok2@beta.example\n",
    });
    expect(sent[0].quality).toBe("standard");
  });

  it("ENG-UNIT-027 addresses that could break the CSV are not sent; the default base is the production API", async () => {
    expect(normaliseEmails(["a@b.example", "x,y@b.example", "no-at", 'q"@b.example', "two@a@b.example", "", null, 7, "s p@b.example"]))
      .toEqual(["a@b.example"]);
    let url = "";
    globalThis.fetch = (async (u: RequestInfo | URL) => { url = String(u); return res(200, "77"); }) as typeof fetch;
    const r = await elvUpload(env({ ELV_API_BASE: undefined }), ["a@b.example"], "t");
    expect(r).toMatchObject({ ok: true, list_id: "77" });
    expect(url).toBe("https://api.emaillistverify.com/api/verifyApiFile");
  });
});

describe("elv results fail closed (ENG-UNIT-028 / LA-ELV-002, ENG-UNIT-013)", () => {
  const ASKED = [
    "ok1@alpha.example", "ok2@beta.example", "info@gamma.example", "sales@delta.example", "old@epsilon.example",
    "upper@zeta.example", "weird@eta.example", "dup@theta.example", "noise@iota.example", "absent@kappa.example",
  ];
  it("ENG-UNIT-013 only the exact 'ok' verifies: ok_for_all, unknown, OK, junk, conflicting duplicates and absent do not", () => {
    const r = parseResultFile(fx("mixed"), ASKED);
    expect(r?.verified).toEqual(["ok1@alpha.example", "ok2@beta.example"]);
    expect(r?.results).toEqual({
      "absent@kappa.example": "error", "dup@theta.example": "dead_server", "info@gamma.example": "ok_for_all",
      "noise@iota.example": "error", "ok1@alpha.example": "ok", "ok2@beta.example": "ok",
      "old@epsilon.example": "email_disabled", "sales@delta.example": "unknown",
      "upper@zeta.example": "error", "weird@eta.example": "error",
    });
    expect(r?.missing).toBe(1);
    expect(Object.values(r?.counts ?? {}).reduce((a, b) => a + b, 0)).toBe(ASKED.length);
  });

  it("ENG-UNIT-028 a partial file: every address it lacks is 'error', never 'ok'", async () => {
    stub(() => res(200, fx("partial"), "text/csv"));
    const r = await elvDownload(env(), "9001", ["first@alpha.example", "second@beta.example", "third@gamma.example"]);
    expect(r).toMatchObject({ ok: true, verified: ["first@alpha.example", "second@beta.example"], missing: 1 });
    if (r.ok) expect(r.results["third@gamma.example"]).toBe("error");
  });

  it("ENG-UNIT-028 the 'ELV Email' column layout is read too", () => {
    const r = parseResultFile(fx("elvemail"), ["alt@alpha.example", "alt2@beta.example"]);
    expect(r?.verified).toEqual(["alt@alpha.example"]);
    expect(r?.results["alt2@beta.example"]).toBe("ok_for_all");
  });

  it.each([
    ["an HTML page", "<html><body>maintenance</body></html>"],
    ["JSON", '{"status":"ok"}'],
    ["empty", ""],
    ["a header without ELV Result", "email,result\na@b.example,ok\n"],
  ])("ENG-UNIT-028 an unreadable file (%s) is elv_bad_response with no results", async (_l, body) => {
    stub(() => res(200, body, "text/csv"));
    const r = await elvDownload(env(), "9001", ["a@b.example"]);
    expect(code(r)).toBe("elv_bad_response");
    expect(r).not.toHaveProperty("results");
    expect(elvRetryable("elv_bad_response")).toBe(false);
  });

  it("ENG-UNIT-028 a file where every row is error_credit is elv_out_of_credits", async () => {
    stub(() => res(200, fx("credit"), "text/csv"));
    expect(code(await elvDownload(env(), "9001", ["first@alpha.example"]))).toBe("elv_out_of_credits");
  });

  it("ENG-UNIT-028 an oversized file is elv_bad_response", async () => {
    stub(() => new Response("x", { status: 200, headers: { "Content-Length": "6000000" } }));
    expect(code(await elvDownload(env(), "9001", ["a@b.example"]))).toBe("elv_bad_response");
  });
});

describe("elv errors (ENG-UNIT-028 / LA-ELV-003)", () => {
  const calls = [
    ["upload", () => elvUpload(env(), EMAILS, "t")],
    ["progress", () => elvProgress(env(), "9001")],
    ["download", () => elvDownload(env(), "9001", EMAILS)],
  ] as const;

  it("ENG-UNIT-028 unset or blank key -> elv_unconfigured on every call, nothing sent", async () => {
    stub(() => res(200, "1"));
    for (const k of [undefined, "", "   "]) {
      const e = env({ ELV_API_KEY: k });
      expect(code(await elvUpload(e, EMAILS, "t"))).toBe("elv_unconfigured");
      expect(code(await elvProgress(e, "9001"))).toBe("elv_unconfigured");
      expect(code(await elvDownload(e, "9001", EMAILS))).toBe("elv_unconfigured");
    }
    expect(sent).toHaveLength(0);
  });

  it("ENG-UNIT-028 out of credits (403 NOT_ENOUGH_CREDIT, 402, 2xx credit sentence) is its own terminal code", async () => {
    for (const [status, body] of [[403, '{"error":"NOT_ENOUGH_CREDIT"}'], [402, "Payment Required"], [200, "Not enough credits"]] as const) {
      stub(() => res(status, body));
      const r = await elvUpload(env(), EMAILS, "t");
      expect(code(r), `${status} ${body}`).toBe("elv_out_of_credits");
      expect(elvRetryable("elv_out_of_credits")).toBe(false);
    }
    expect(failureText("elv_out_of_credits")).toMatch(/out of credits/);
  });

  it.each([
    [401, '{"error":"INVALID_API_KEY"}', "elv_auth"],
    [403, "Forbidden", "elv_auth"],
    [404, "list not found", "elv_bad_response"],
    [400, "bad request", "elv_bad_response"],
    [408, "", "elv_unavailable"],
    [429, "slow down", "elv_unavailable"],
    [500, "oops", "elv_unavailable"],
    [503, "Service Unavailable", "elv_unavailable"],
  ] as const)("ENG-UNIT-028 HTTP %i on all three calls -> %s", async (status, body, want) => {
    stub(() => res(status, body));
    for (const [name, run] of calls) {
      const r = await run();
      expect(code(r), name).toBe(want);
      expect(r).toMatchObject({ status });
    }
    expect(elvRetryable(want)).toBe(want === "elv_unavailable");
  });

  it("ENG-UNIT-028 network error, timeout and a body that cannot be read are elv_unavailable (retryable); nothing throws", async () => {
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    for (const [, run] of calls) expect(code(await run())).toBe("elv_unavailable");
    globalThis.fetch = (async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }) as typeof fetch;
    for (const [, run] of calls) expect(code(await run())).toBe("elv_unavailable");
    globalThis.fetch = (async () => { throw "a string"; }) as typeof fetch;
    for (const [, run] of calls) expect(code(await run())).toBe("elv_unavailable");
    globalThis.fetch = (async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw new Error("reset"); } })) as unknown as typeof fetch;
    for (const [, run] of calls) expect(code(await run())).toBe("elv_unavailable");
  });

  it("ENG-UNIT-028 an unusable list id from upload, or as an argument, is elv_bad_response (no call for the argument)", async () => {
    stub(() => res(200, "<html>login</html>"));
    expect(code(await elvUpload(env(), EMAILS, "t"))).toBe("elv_bad_response");
    sent = [];
    for (const id of ["", "../credits", "1?x=1", "a b", "x".repeat(65)]) {
      expect(code(await elvProgress(env(), id))).toBe("elv_bad_response");
      expect(code(await elvDownload(env(), id, EMAILS))).toBe("elv_bad_response");
    }
    expect(code(await elvUpload(env(), [], "t"))).toBe("elv_bad_response");
    expect(code(await elvUpload(env(), ["not-an-email"], "t"))).toBe("elv_bad_response");
    expect(sent).toHaveLength(0);
  });

  it("ENG-UNIT-028 progress: status error, no status or not JSON is elv_bad_response; any other status is still running", async () => {
    for (const body of ['{"status":"error"}', "{}", "<html/>", "[]"]) {
      stub(() => res(200, body));
      expect(code(await elvProgress(env(), "9001")), body).toBe("elv_bad_response");
    }
    stub(() => res(200, '{"status":"queued"}'));
    expect(await elvProgress(env(), "9001")).toEqual({ ok: true, finished: false, status: "queued", percent: null });
  });

  it("ENG-UNIT-028 every ELV code has a failure sentence", () => {
    for (const c of ["elv_unconfigured", "elv_auth", "elv_out_of_credits", "elv_unavailable", "elv_bad_response", "elv_timeout"]) {
      expect(failureText(c)).not.toBe(c);
    }
  });
});

describe("elv key redaction (failure_reason safety)", () => {
  it("ENG-UNIT-028 the key and any URL never appear in detail, whatever the upstream echoes", async () => {
    const echo = `bad key ${KEY} at https://api.emaillistverify.com/api/verifyApiFile?secret=${KEY} x-api-key: ${KEY}`;
    const cases: Array<() => void> = [
      () => stub(() => res(401, echo)),
      () => stub(() => res(503, echo)),
      () => stub(() => res(200, echo)),
      () => { globalThis.fetch = (async () => { throw new Error(echo); }) as typeof fetch; },
    ];
    for (const set of cases) {
      set();
      for (const r of [await elvUpload(env(), EMAILS, "t"), await elvProgress(env(), "9001"), await elvDownload(env(), "9001", EMAILS)]) {
        expect(r.ok).toBe(false);
        if (r.ok) continue;
        expect(r.detail).not.toContain(KEY);
        expect(r.detail).not.toMatch(/https?:\/\//);
        expect(r.detail.length).toBeLessThanOrEqual(200);
      }
    }
  });
});
