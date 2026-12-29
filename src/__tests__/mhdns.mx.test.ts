// mhdns.mx.test.ts — Lead Automation MX reader (test-plan-engine
// "Verifying"): ENG-UNIT-010 (reader side), ENG-UNIT-029, ENG-INT-033.
// Pure + stubbed fetch (helpers/dohstub.ts). No Miniflare, no real DNS lookup.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mxVerdict } from "../lacore";
import { lookupMx, mxHost, mxRetryable, newDnsBudget, newLaDnsBudget, parseMxAnswers } from "../mhdns";
import { DOH_API_BASE_DEFAULT, LA_DNS_LOOKUPS_PER_TICK, MH_DOH_LOOKUPS_PER_TICK, type Env } from "../types";
import { nonGetDoh, stubDoh } from "./helpers/dohstub";

const E = {} as Env;
let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("MX parsing", () => {
  it("parses priority + host, drops the trailing dot, null MX and junk; sorts and dedupes", () => {
    expect(mxHost("10 MX1.Example.COM.")).toBe("mx1.example.com");
    expect(mxHost("0 .")).toBeNull();
    expect(mxHost("garbage")).toBeNull();
    expect(parseMxAnswers(["20 b.example.", "10 a.example.", "30 a.example.", "0 ."])).toEqual(["a.example", "b.example"]);
  });
});

describe("ENG-UNIT-010 Microsoft-hosted MX is recognised from all three host patterns (reader)", () => {
  it("ENG-UNIT-010: mail.protection.outlook.com, olc.protection.outlook.com and mx.microsoft are microsoft; Google is other", async () => {
    const calls = stubDoh({
      "a.example": { mx: ["0 a-example.mail.protection.outlook.com."] },
      "b.example": { mx: ["10 b-example.olc.protection.outlook.com."] },
      "c.example": { mx: ["10 c-example.c-v1.mx.microsoft."] },
      "d.example": { mx: ["1 aspmx.l.google.com.", "5 alt1.aspmx.l.google.com."] },
      "e.example": { mx: ["10 mx.other.example.", "20 e-example.mail.protection.outlook.com."] },
    });
    const b = newLaDnsBudget();
    const r = await Promise.all(["a.example", "b.example", "c.example", "d.example", "e.example"].map((d) => lookupMx(E, d, b)));
    expect(r.map((x) => (x.ok ? x.kind : x.error))).toEqual(["microsoft", "microsoft", "microsoft", "other", "microsoft"]);
    expect(r.map((x) => x.cls)).toEqual(["microsoft", "microsoft", "microsoft", "other", "microsoft"]);
    expect(r[3].ok && r[3].hosts).toEqual(["aspmx.l.google.com", "alt1.aspmx.l.google.com"]);
    expect(nonGetDoh(calls)).toEqual([]);
  });

  it("ENG-UNIT-010: NXDOMAIN, no MX record and a null MX are no_mx (class unknown, fails closed)", async () => {
    stubDoh({ "gone.example": "nxdomain", "txtonly.example": ["v=spf1 -all"], "null.example": { mx: ["0 ."] } });
    for (const d of ["gone.example", "txtonly.example", "null.example"]) {
      const r = await lookupMx(E, d, newLaDnsBudget());
      expect(r).toMatchObject({ ok: true, kind: "no_mx", hosts: [], cls: "unknown" });
      expect(mxVerdict("cloudpeak", r.cls)).toBe("mx_unknown");
      expect(mxVerdict("inlume", r.cls)).toBeNull();
    }
  });
});

describe("ENG-UNIT-029 MX reader uses the DoH base and the shared per-tick budget", () => {
  it("ENG-UNIT-029: one GET type=MX with Accept dns-json to the default base; a DOH_API_BASE override is used when set", async () => {
    let calls = stubDoh({ "x.example": { mx: ["10 mx.x.example."] } });
    await lookupMx(E, "X.Example.", newLaDnsBudget());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", name: "x.example", type: "MX", accept: "application/dns-json" });
    expect(calls[0].url.startsWith(DOH_API_BASE_DEFAULT)).toBe(true);
    vi.unstubAllGlobals();
    calls = stubDoh({ "x.example": { mx: ["10 mx.x.example."] } }, { origin: "http://127.0.0.1:8799" });
    const r = await lookupMx({ DOH_API_BASE: "http://127.0.0.1:8799/dns-query" } as Env, "x.example", newLaDnsBudget());
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:8799/dns-query?name=x.example&type=MX"]);
  });

  it("ENG-UNIT-029: one budget object is shared by every lookup of a tick; an empty budget sends nothing", async () => {
    expect(newLaDnsBudget().remaining).toBe(LA_DNS_LOOKUPS_PER_TICK);
    expect(LA_DNS_LOOKUPS_PER_TICK).toBeLessThan(MH_DOH_LOOKUPS_PER_TICK);
    const calls = stubDoh({}, { fallback: { mx: ["10 mx.any.example."] } });
    const b = newLaDnsBudget(2);
    expect((await lookupMx(E, "a.example", b)).ok).toBe(true);
    expect((await lookupMx(E, "b.example", b)).ok).toBe(true);
    const third = await lookupMx(E, "c.example", b);
    expect(third).toEqual({ ok: false, domain: "c.example", error: "budget", cls: "unknown" });
    expect(b.remaining).toBe(0);
    expect(calls).toHaveLength(2);
    // The MH budget type is the same object shape: a caller may hand in one budget for both readers.
    const shared = newDnsBudget(1);
    expect((await lookupMx(E, "d.example", shared)).ok).toBe(true);
    expect(shared.remaining).toBe(0);
  });

  it("ENG-UNIT-029: a bad domain is refused before any request and spends no budget", async () => {
    const calls = stubDoh({});
    const b = newLaDnsBudget(1);
    for (const d of ["", "localhost", "not a domain", "127.0.0.1", "a..example"]) {
      expect(await lookupMx(E, d, b)).toMatchObject({ ok: false, error: "bad_domain", cls: "unknown" });
    }
    expect(calls).toHaveLength(0);
    expect(b.remaining).toBe(1);
    expect(mxRetryable("bad_domain")).toBe(false);
  });

  it("ENG-UNIT-029: the MX reader reuses dohQuery (no second fetch path in mhdns.ts)", () => {
    const src = readFileSync(new URL("../mhdns.ts", import.meta.url), "utf8");
    expect(src.match(/\bfetch\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
  });
});

describe("ENG-INT-033 MX lookups are budgeted per tick and fail closed", () => {
  it("ENG-INT-033: 45 domains on one tick budget -> 40 requests, 5 budget failures, all failures unknown and retryable", async () => {
    const calls = stubDoh({}, { fallback: { mx: ["10 mx.host.example."] } });
    const b = newLaDnsBudget();
    const domains = Array.from({ length: 45 }, (_, i) => `d${i}.example`);
    const out = [];
    for (const d of domains) out.push(await lookupMx(E, d, b));
    expect(calls).toHaveLength(LA_DNS_LOOKUPS_PER_TICK);
    const failed = out.filter((r) => !r.ok);
    expect(failed).toHaveLength(45 - LA_DNS_LOOKUPS_PER_TICK);
    for (const r of failed) {
      expect(r).toMatchObject({ error: "budget", cls: "unknown" });
      if (!r.ok) expect(mxRetryable(r.error)).toBe(true);
    }
  });

  it("ENG-INT-033: servfail, 5xx, 4xx, network, bad JSON and a hung resolver are unknown -> CloudPeak/PelicanIQ excluded, Inlume kept", async () => {
    stubDoh({
      "sf.example": "servfail", "e503.example": 503, "e400.example": 400, "net.example": "network",
      "bj.example": "bad_json", "hang.example": "hang",
    });
    const want: Record<string, string> = {
      "sf.example": "servfail", "e503.example": "upstream_error", "e400.example": "http_error",
      "net.example": "network", "bj.example": "bad_json", "hang.example": "timeout",
    };
    for (const [d, err] of Object.entries(want)) {
      const r = await lookupMx(E, d, newLaDnsBudget(), 50);
      expect(r).toEqual({ ok: false, domain: d, error: err, cls: "unknown" });
      expect(mxVerdict("cloudpeak", r.cls)).toBe("mx_unknown");
      expect(mxVerdict("pelicaniq", r.cls)).toBe("mx_unknown");
      expect(mxVerdict("inlume", r.cls)).toBeNull();
    }
    expect(logs.some((l) => l.startsWith("sdr_lead_automation mx "))).toBe(true);
    expect(logs.every((l) => !/sdr_mh_dns/.test(l))).toBe(true);
  });
});
