// mhdns.test.ts — SPF/DKIM/DMARC via DoH (MH-4), test-plan-alerts "DNS checks".
// Pure + stubbed fetch (helpers/dohstub.ts). No Miniflare, no real DNS lookup.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkDomainDns, dkimSelectors, dnsLookupsNeeded, isDkimKey, newDnsBudget, parseDmarc, parseSpf, txtStrings,
} from "../mhdns";
import { dnsHealth, scoreMailbox, rollupDomain } from "../mailboxhealth";
import { MH_DOH_LOOKUPS_PER_TICK, type Env } from "../types";
import { nonGetDoh, stubDoh, type DohAnswer, type DohCall } from "./helpers/dohstub";

const E = {} as Env;
const NOW = new Date("2026-11-01T03:10:00.000Z");
const IN_1H = "2026-11-01T04:10:00.000Z";
const IN_24H = "2026-11-02T03:10:00.000Z";

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("parseSpf", () => {
  it("ALERT-DNS-U-001 / MH-DNS-U-001: provider include passes, ~all / -all / ?all / no all pass", () => {
    expect(parseSpf(["v=spf1 include:_spf.google.com ~all"])).toEqual({ state: "pass", reason: null });
    expect(parseSpf(["v=spf1 include:spf.protection.outlook.com -all"]).state).toBe("pass");
    expect(parseSpf(["V=SPF1 ip4:203.0.113.4 ?all"]).state).toBe("pass");
    expect(parseSpf(["v=spf1 mx a include:x.example"]).state).toBe("pass");
    expect(parseSpf(["v=spf1 redirect=_spf.example.com"]).state).toBe("pass");
    expect(parseSpf(["google-site-verification=abc", "v=spf1 include:_spf.google.com ~all"]).state).toBe("pass");
  });
  it("ALERT-DNS-U-001: +all / bare all fail (allows anyone)", () => {
    expect(parseSpf(["v=spf1 include:_spf.google.com +all"])).toEqual({ state: "fail", reason: "spf_allows_all" });
    expect(parseSpf(["v=spf1 include:_spf.google.com all"]).reason).toBe("spf_allows_all");
  });
  it("ALERT-DNS-U-001: missing record fails no_spf; a non-SPF prefix lookalike is not SPF", () => {
    expect(parseSpf([])).toEqual({ state: "fail", reason: "no_spf" });
    expect(parseSpf(["v=spf10 include:x.example ~all", "spf1 include:x"]).reason).toBe("no_spf");
  });
  it("ALERT-DNS-U-001 / MH-DNS-U-001: two SPF records fail multiple_spf, even when each is valid", () => {
    const one = "v=spf1 include:_spf.google.com ~all";
    expect(parseSpf([one, "v=spf1 include:spf.protection.outlook.com -all"]))
      .toEqual({ state: "fail", reason: "multiple_spf" });
    expect(parseSpf([one, one]).reason).toBe("multiple_spf");
  });
  it("ALERT-DNS-U-001: -all with no sender fails spf_no_senders; lookup failure is unknown", () => {
    expect(parseSpf(["v=spf1 -all"]).reason).toBe("spf_no_senders");
    expect(parseSpf(null)).toEqual({ state: "unknown", reason: "lookup_failed" });
  });
  it("txtStrings joins multi-string TXT data without a separator and unescapes quotes", () => {
    expect(txtStrings('"v=spf1 include:a.example " "include:b.example ~all"')).toBe("v=spf1 include:a.example include:b.example ~all");
    expect(txtStrings('"say \\"hi\\""')).toBe('say "hi"');
    expect(txtStrings("v=spf1 -all")).toBe("v=spf1 -all");
  });
});

describe("parseDmarc", () => {
  it("ALERT-DNS-U-002 / MH-DNS-U-002: p=none, p=quarantine, p=reject all pass and report the policy", () => {
    for (const p of ["none", "quarantine", "reject"] as const) {
      expect(parseDmarc([`v=DMARC1; p=${p}; rua=mailto:d@example.com`])).toEqual({ state: "pass", reason: null, policy: p });
    }
    expect(parseDmarc(["v=dmarc1;p=REJECT"]).policy).toBe("reject");
  });
  it("ALERT-DNS-U-002 / MH-DNS-U-002: missing record fails no_dmarc", () => {
    expect(parseDmarc([])).toEqual({ state: "fail", reason: "no_dmarc", policy: null });
    expect(parseDmarc(["some-other=txt"]).reason).toBe("no_dmarc");
  });
  it("ALERT-DNS-U-002: no / bad p= tag and duplicate records fail", () => {
    expect(parseDmarc(["v=DMARC1; rua=mailto:d@example.com"]).reason).toBe("dmarc_bad_policy");
    expect(parseDmarc(["v=DMARC1; p=monitor"]).reason).toBe("dmarc_bad_policy");
    expect(parseDmarc(["v=DMARC1; p=none", "v=DMARC1; p=reject"]).reason).toBe("multiple_dmarc");
  });
  it("ALERT-DNS-U-002: lookup failure is unknown, not fail", () => {
    expect(parseDmarc(null)).toEqual({ state: "unknown", reason: "lookup_failed", policy: null });
  });
});

describe("dkimSelectors", () => {
  it("ALERT-DNS-U-003 / MH-DNS-U-003: selectors by provider, fallback list otherwise", () => {
    expect(dkimSelectors([2])).toEqual(["google"]);
    expect(dkimSelectors([3])).toEqual(["selector1", "selector2"]);
    expect(dkimSelectors([1])).toEqual(["default", "s1", "k1"]);
    expect(dkimSelectors([])).toEqual(["default", "s1", "k1"]);
    expect(dkimSelectors([null])).toEqual(["default", "s1", "k1"]);
  });
  it("ALERT-DNS-U-003: mixed providers probe in order google, selector1/2, fallback; no duplicates", () => {
    expect(dkimSelectors([3, 2, 2, 3])).toEqual(["google", "selector1", "selector2"]);
    expect(dkimSelectors([1, 3, 2])).toEqual(["google", "selector1", "selector2", "default", "s1", "k1"]);
    expect(dnsLookupsNeeded([2])).toBe(3);
    expect(dnsLookupsNeeded([1, 2, 3])).toBe(8);
  });
  it("isDkimKey: a key or v=DKIM1 is a hit; a revoked key (empty p=) is not", () => {
    expect(isDkimKey(["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3"])).toBe(true);
    expect(isDkimKey(["k=rsa; p=MIGf"])).toBe(true);
    expect(isDkimKey(["v=DKIM1; k=rsa; p="])).toBe(false);
    expect(isDkimKey(["v=spf1 -all"])).toBe(false);
    expect(isDkimKey([])).toBe(false);
  });
});

const KEY = "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEB";
const SPF_G = "v=spf1 include:_spf.google.com ~all";
const DMARC_Q = "v=DMARC1; p=quarantine";
const zone = (d: string, spf: DohAnswer, dmarc: DohAnswer, dkim: Record<string, DohAnswer> = {}): Record<string, DohAnswer> => {
  const out: Record<string, DohAnswer> = { [d]: spf, [`_dmarc.${d}`]: dmarc };
  for (const [s, a] of Object.entries(dkim)) out[`${s}._domainkey.${d}`] = a;
  return out;
};
const names = (calls: DohCall[]): string[] => calls.map((c) => c.name);
const getOnly = (calls: DohCall[]): void => {
  expect(nonGetDoh(calls)).toEqual([]);
  for (const c of calls) { expect(c.accept).toBe("application/dns-json"); expect(c.type).toBe("TXT"); }
};

describe("checkDomainDns", () => {
  it("all pass: GET-only DoH JSON, three lookups, next check in 24 h", async () => {
    const calls = stubDoh(zone("acme.io", [SPF_G], [DMARC_Q], { google: [KEY] }));
    const r = await checkDomainDns(E, "ACME.io.", [2, 2], { now: NOW });
    expect(r).toMatchObject({
      domain: "acme.io", spf: "pass", dkim: "pass", dmarc: "pass", dkim_selector: "google", dmarc_policy: "quarantine",
      dmarc_missing: false, detail: null, doh_failed: false, lookups: 3, checked_at: NOW.toISOString(), due_at: IN_24H,
    });
    expect(names(calls)).toEqual(["acme.io", "_dmarc.acme.io", "google._domainkey.acme.io"]);
    expect(calls[0].url.startsWith("https://cloudflare-dns.com/dns-query?name=acme.io&type=TXT")).toBe(true);
    getOnly(calls);
  });
  it("ALERT-DNS-U-004: DKIM probing goes in provider order and stops at the first hit", async () => {
    const calls = stubDoh(zone("ms.io", [SPF_G], [DMARC_Q], { selector1: "nxdomain", selector2: [KEY], default: [KEY] }));
    const r = await checkDomainDns(E, "ms.io", [3, 1], { now: NOW });
    expect(r.dkim).toBe("pass");
    expect(r.dkim_selector).toBe("selector2");
    expect(names(calls).slice(2)).toEqual(["selector1._domainkey.ms.io", "selector2._domainkey.ms.io"]);
    getOnly(calls);
  });
  it("ALERT-DNS-U-004 / MH-DNS-U-003: no key at any selector = unknown (not fail), no penalty, 24 h", async () => {
    const calls = stubDoh(zone("custom.io", [SPF_G], [DMARC_Q], { default: [], s1: ["v=DKIM1; p="] }));
    const r = await checkDomainDns(E, "custom.io", [1], { now: NOW });
    expect(r).toMatchObject({ dkim: "unknown", dkim_selector: null, doh_failed: false, due_at: IN_24H });
    expect(r.reasons.dkim).toBe("not_found");
    expect(r.detail).toBe("DKIM not verifiable");
    expect(names(calls).slice(2)).toEqual(["default._domainkey.custom.io", "s1._domainkey.custom.io", "k1._domainkey.custom.io"]);
    expect(dnsHealth(r)).toBe(1);
    getOnly(calls);
  });
  it("ALERT-DNS-U-001 via DoH: two SPF records fail multiple_spf", async () => {
    stubDoh(zone("two.io", [SPF_G, "v=spf1 include:mailgun.org ~all"], [DMARC_Q], { google: [KEY] }));
    const r = await checkDomainDns(E, "two.io", [2], { now: NOW });
    expect(r.spf).toBe("fail");
    expect(r.reasons.spf).toBe("multiple_spf");
    expect(r.detail).toBe("multiple SPF records");
    expect(r.due_at).toBe(IN_24H);
  });
  it("A3: DMARC missing (NXDOMAIN) -> dmarc fail + dmarc_missing, detail names it, 24 h", async () => {
    stubDoh(zone("nod.io", [SPF_G], "nxdomain", { google: [KEY] }));
    const r = await checkDomainDns(E, "nod.io", [2], { now: NOW });
    expect(r).toMatchObject({ dmarc: "fail", dmarc_missing: true, dmarc_policy: null, detail: "no _dmarc TXT record", due_at: IN_24H });
  });
});

describe("checkDomainDns: DoH failure (ALERT-DNS-U-005 / MH-DNS-U-004)", () => {
  const outages: [string, DohAnswer][] = [["503", 503], ["500", 500], ["network", "network"], ["timeout", "hang"],
    ["SERVFAIL", "servfail"], ["bad JSON", "bad_json"], ["429", 429]];
  for (const [label, a] of outages) {
    it(`${label}: all three unknown, retry in 1 h, no throw, DKIM not probed`, async () => {
      const calls = stubDoh(zone("down.io", a, a, { google: a }));
      const r = await checkDomainDns(E, "down.io", [2], { now: NOW, timeoutMs: 25 });
      expect(r).toMatchObject({ spf: "unknown", dkim: "unknown", dmarc: "unknown", doh_failed: true, dmarc_missing: false, due_at: IN_1H, lookups: 2 });
      expect(r.detail).toBe("SPF lookup failed; DKIM lookup failed; DMARC lookup failed");
      expect(names(calls)).toEqual(["down.io", "_dmarc.down.io"]);
      expect(dnsHealth(r)).toBe(1);
      expect(logs.some((l) => l.startsWith("sdr_mh_dns doh "))).toBe(true);
      getOnly(calls);
    });
  }
  it("one failed lookup is enough for the 1 h retry; the answered records keep their state", async () => {
    stubDoh(zone("half.io", [SPF_G], 502, { google: [KEY] }));
    const r = await checkDomainDns(E, "half.io", [2], { now: NOW });
    expect(r).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "unknown", doh_failed: true, due_at: IN_1H });
  });
  it("a failed DKIM probe with no later hit is unknown + 1 h; with a later hit it is pass + 24 h", async () => {
    stubDoh(zone("dk.io", [SPF_G], [DMARC_Q], { selector1: 503, selector2: "nxdomain" }));
    const a = await checkDomainDns(E, "dk.io", [3], { now: NOW });
    expect(a).toMatchObject({ dkim: "unknown", doh_failed: true, due_at: IN_1H });
    expect(a.reasons.dkim).toBe("lookup_failed");
    stubDoh(zone("dk.io", [SPF_G], [DMARC_Q], { selector1: 503, selector2: [KEY] }));
    const b = await checkDomainDns(E, "dk.io", [3], { now: NOW });
    expect(b).toMatchObject({ dkim: "pass", dkim_selector: "selector2", doh_failed: false, due_at: IN_24H });
  });
  it("never throws on bad input or a fetch that throws a non-Error; no request for a non-domain", async () => {
    const calls = stubDoh({});
    for (const bad of ["", "not a domain", "a..b.io", 42 as unknown as string, null as unknown as string]) {
      const r = await checkDomainDns(E, bad, [2], { now: NOW });
      expect(r).toMatchObject({ spf: "unknown", dkim: "unknown", dmarc: "unknown", lookups: 0 });
    }
    expect(calls).toEqual([]);
    vi.stubGlobal("fetch", () => { throw "boom"; });
    const r = await checkDomainDns(E, "x.io", [2], { now: NOW });
    expect(r).toMatchObject({ spf: "unknown", dmarc: "unknown", due_at: IN_1H });
  });
  it("ignores non-TXT and malformed answers (CNAME chain to Microsoft's key)", async () => {
    vi.stubGlobal("fetch", async (u: string) => {
      const name = new URL(u).searchParams.get("name");
      const Answer = name?.startsWith("selector1.")
        ? [null, 7, { type: 5, data: "selector1-x._domainkey.y.onmicrosoft.com." }, { type: 16, data: `"${KEY}"` }]
        : name?.startsWith("_dmarc.") ? [{ type: 16, data: `"${DMARC_Q}"` }] : [{ type: 16, data: `"${SPF_G}"` }];
      return new Response(JSON.stringify({ Status: 0, Answer }), { status: 200 });
    });
    const r = await checkDomainDns(E, "cn.io", [3], { now: NOW });
    expect(r).toMatchObject({ spf: "pass", dmarc: "pass", dkim: "pass", dkim_selector: "selector1" });
  });
});

describe("checkDomainDns: own DoH budget (S6) and endpoint", () => {
  it("default budget is MH_DOH_LOOKUPS_PER_TICK, separate from the 25 Instantly calls", () => {
    expect(newDnsBudget()).toEqual({ remaining: MH_DOH_LOOKUPS_PER_TICK });
    expect(MH_DOH_LOOKUPS_PER_TICK).toBe(60);
  });
  it("a shared budget is spent across domains; a spent budget is unknown + 1 h with no request", async () => {
    const calls = stubDoh({ ...zone("a.io", [SPF_G], [DMARC_Q], { google: [KEY] }), ...zone("b.io", [SPF_G], [DMARC_Q], { google: [KEY] }) });
    const budget = newDnsBudget(4);
    const a = await checkDomainDns(E, "a.io", [2], { now: NOW, budget });
    expect(a).toMatchObject({ lookups: 3, due_at: IN_24H });
    const b = await checkDomainDns(E, "b.io", [2], { now: NOW, budget });
    expect(budget.remaining).toBe(0);
    expect(b.lookups).toBe(1);
    expect(b.doh_failed).toBe(true);
    expect(b.due_at).toBe(IN_1H);
    const c = await checkDomainDns(E, "b.io", [2], { now: NOW, budget });
    expect(c).toMatchObject({ spf: "unknown", dkim: "unknown", dmarc: "unknown", lookups: 0, due_at: IN_1H });
    expect(calls.length).toBe(4);
  });
  it("DKIM probing stops when the budget runs out mid-domain", async () => {
    const calls = stubDoh(zone("c.io", [SPF_G], [DMARC_Q], {}));
    const r = await checkDomainDns(E, "c.io", [1], { now: NOW, budget: newDnsBudget(3) });
    expect(names(calls)).toEqual(["c.io", "_dmarc.c.io", "default._domainkey.c.io"]);
    expect(r).toMatchObject({ dkim: "unknown", doh_failed: true, due_at: IN_1H });
  });
  it("DOH_API_BASE overrides the endpoint; blank falls back to the default", async () => {
    const calls = stubDoh(zone("o.io", [SPF_G], [DMARC_Q], { google: [KEY] }), { origin: "http://127.0.0.1:8799" });
    const r = await checkDomainDns({ DOH_API_BASE: "http://127.0.0.1:8799/dns-query" } as Env, "o.io", [2], { now: NOW });
    expect(r.spf).toBe("pass");
    expect(calls.every((c) => c.url.startsWith("http://127.0.0.1:8799/dns-query?"))).toBe(true);
    const dflt = stubDoh(zone("o.io", [SPF_G], [DMARC_Q], { google: [KEY] }));
    await checkDomainDns({ DOH_API_BASE: "  " } as Env, "o.io", [2], { now: NOW });
    expect(dflt.length).toBe(3);
    getOnly([...calls, ...dflt]);
  });
});

describe("DNS feeds the score (ALERT-DNS-U-006)", () => {
  it("SPF/DKIM/DMARC are thirds of the DNS component; unknown is never a penalty", async () => {
    stubDoh(zone("d.io", [SPF_G], "nxdomain", {}));
    const r = await checkDomainDns(E, "d.io", [1], { now: NOW });
    expect([r.spf, r.dkim, r.dmarc]).toEqual(["pass", "unknown", "fail"]);
    expect(dnsHealth(r)).toBeCloseTo(2 / 3, 10);
    const sig = { sent_7d: 100, bounced_7d: 0, spam_14d: 0, sibling_spam: false, threads_gone_7d: 0, status: 1, warmup_status: 1, warmup_score: 100 };
    const allUnknown = { spf: "unknown", dkim: "unknown", dmarc: "unknown" } as const;
    const allPass = { spf: "pass", dkim: "pass", dmarc: "pass" } as const;
    expect(scoreMailbox({ ...sig, dns: allUnknown }).score).toBe(scoreMailbox({ ...sig, dns: allPass }).score);
    expect(scoreMailbox({ ...sig, dns: r }).components.dns).toBeCloseTo(2 / 3, 10);
  });
  it("C4: all-unknown never triggers the SPF+DMARC cap; explicit fails do", () => {
    const mb = [{ sent_7d: 100, score: 95 }];
    expect(rollupDomain(mb, { spf: "unknown", dkim: "unknown", dmarc: "unknown" }).dns_capped).toBe(false);
    expect(rollupDomain(mb, { spf: "fail", dkim: "pass", dmarc: "fail" }).dns_capped).toBe(true);
  });
});

describe("static read-only proof", () => {
  it("MH-IN-U-003 (mhdns.ts part): one fetch( in the file, and its only method: value is GET", () => {
    const src = readFileSync(new URL("../mhdns.ts", import.meta.url), "utf8");
    expect([...src.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1])).toEqual(["GET"]);
    expect(src.match(/\bfetch\(/g)).toHaveLength(1);
  });
});
