// Outbound Deck Customizer pure rules (src/czcore.ts): CZ-U-001..005 + CZH-U-002.
// CZ-U-001 sniffing, CZ-U-002 parsing and CZ-U-005 tokens are table-driven in
// customizer.czh-u001.test.ts. No Miniflare.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CZ_JOB_ID, CZ_PROFILES, countRows, czInputKey, czResultKey, findColumns, isStale,
  loadable, newJobId, normalizeDomain, parseCsv, renderPreview,
} from "../czcore";

const FX = join(__dirname, "fixtures", "customizer");
const bwHeader = readFileSync(join(FX, "bw-header.csv"), "utf8");
const slHeader = readFileSync(join(FX, "sl-header.csv"), "utf8");

describe("findColumns", () => {
  it("CZ-U-001 missing email/domain columns are named per source", () => {
    expect(findColumns("builtwith", parseCsv(bwHeader).header)).toEqual([]);
    expect(findColumns("storeleads", parseCsv(slHeader).header)).toEqual([]);
    expect(findColumns("builtwith", ["Vertical", "Primary Domain", "Email"])).toEqual(["Domain"]);
    expect(findColumns("storeleads", ["merchant_name", "platform", "domain"])).toEqual(["emails"]);
  });
});

describe("parseCsv / countRows", () => {
  it("CZ-U-002 countRows equals the parsed length on edge shapes", () => {
    for (const t of ["h\n", "h", "", "h\nv", "h\r\nv\r\n", "h,i\n\"a\nb\",c\n\n\nd,e", "h\n,\n"]) {
      expect(countRows(t)).toBe(parseCsv(t).rows.length);
    }
    expect(parseCsv("h\n1\n2\n3\n", 2).rows).toEqual([["1"]]);
  });
});

describe("loadable", () => {
  it("CZ-U-003 domains normalise for the one-lead-per-company rule", () => {
    expect(normalizeDomain("https://www.Acme.com/shop?x=1")).toBe("acme.com");
    expect(normalizeDomain("acme.com")).toBe("acme.com");
    expect(normalizeDomain("")).toBe("");
  });
});

describe("renderPreview", () => {
  it("CZ-U-004 substitutes the four vars and leaves unknown ones verbatim, unescaped", () => {
    const out = renderPreview({ subject: "Hi {{firstName}}", body: "{{companyName}}: {{services}} / {{examples}} {{other}}" },
      { first_name: "Jane", company: "<b>Acme</b>", services: "rings", examples: "ex" });
    expect(out).toEqual({ subject: "Hi Jane", body: "<b>Acme</b>: rings / ex {{other}}" });
    for (const p of Object.values(CZ_PROFILES)) expect(p.preview.body).toContain("{{services}}");
  });
});

describe("ids, keys, staleness", () => {
  it("job ids are cz_ + ULID and sort by time; R2 keys are fixed", () => {
    const a = newJobId(new Date("2026-11-12T00:00:00Z"));
    const b = newJobId(new Date("2026-11-12T00:00:01Z"));
    expect(a).toMatch(CZ_JOB_ID);
    expect(a < b).toBe(true);
    expect(czInputKey(a)).toBe(`customizer/${a}/input.csv`);
    expect(czResultKey(a)).toBe(`customizer/${a}/result.csv`);
  });

  it("stale only while running with no heartbeat for 30 min", () => {
    const now = new Date("2026-11-12T12:00:00Z");
    expect(isStale({ state: "running", heartbeat_at: "2026-11-12T11:29:00Z" }, now)).toBe(true);
    expect(isStale({ state: "running", heartbeat_at: "2026-11-12T11:31:00Z" }, now)).toBe(false);
    expect(isStale({ state: "ready", heartbeat_at: "2026-11-01T00:00:00Z" }, now)).toBe(false);
  });
});

// ── CZH-U-002 (QA): loadable() exclusion matrix mirrors ab_load.py strict-ok rules ──
describe("CZ-U-003 CZH-U-002 loadable exclusion matrix", () => {
  const PERFECT = { email: "jane@acme.com", services: "engraved jewelry", examples: "We recently worked with Acme and Beta", elv_result: "ok", dnc: false };
  const P = (o: Partial<typeof PERFECT> = {}) => ({ ...PERFECT, ...o });
  const words = (n: number) => ["We", "recently", "worked", "with", ...Array.from({ length: n - 4 }, (_, i) => `brand${i}`)].join(" ");
  type Case = [string, ReturnType<typeof P>, { loadable: boolean; exclude_reason: string | null }];
  const OK = { loadable: true, exclude_reason: null };
  const no = (r: string) => ({ loadable: false, exclude_reason: r });
  const cases: Case[] = [
    ["perfect row elv 'ok'", P(), OK],
    ["perfect row elv ' OK '", P({ elv_result: " OK " }), OK],
    ...(["ok_for_all", "smtp_protocol", "catch_all"].map((e): Case => [`elv '${e}'`, P({ elv_result: e }), no("elv_catch_all")])),
    ...(["", "unknown", "error"].map((e): Case => [`elv '${e}'`, P({ elv_result: e }), no("elv_unknown")])),
    ...(["email_disabled", "spamtrap", "invalid_mx", "disposable"].map((e): Case => [`elv '${e}'`, P({ elv_result: e }), no("elv_invalid")])),
    ["services whitespace", P({ services: "   " }), no("nothing_extracted")],
    ["examples wrong prefix", P({ examples: "Recently we worked with Acme and Beta" }), no("bad_examples")],
    ["examples Westpeak/CloudPeak opening is loadable", P({ examples: "We recently launched a marketing campaign for one of our clients and they saw 150 new orders in just 30 days." }), { loadable: true, exclude_reason: null }],
    ["examples 'Sure!' opening", P({ examples: "Sure! We recently worked with Acme" }), no("bad_examples")],
    ["examples 46 words", P({ examples: words(46) }), no("bad_examples")],
    ["examples straight quote", P({ examples: 'We recently worked with "Acme" and Beta' }), no("bad_examples")],
    ["examples ###", P({ examples: "We recently worked with Acme ### Beta" }), no("bad_examples")],
    ["examples 'here is'", P({ examples: "We recently worked with Acme, here is Beta" }), no("bad_examples")],
    ["examples \"here's\"", P({ examples: "We recently worked with Acme, here's Beta" }), no("bad_examples")],
    ["examples 'updated email'", P({ examples: "We recently worked with Acme. Updated email below" }), no("bad_examples")],
    ["email 'jane@acme'", P({ email: "jane@acme" }), no("bad_email")],
    ["email 'ja ne@acme.com'", P({ email: "ja ne@acme.com" }), no("bad_email")],
    ["dnc=true on perfect row", P({ dnc: true }), no("dnc")],
    // precedence (plan A14: dnc -> ELV -> services -> examples -> email)
    ["dnc beats elv invalid", P({ dnc: true, elv_result: "spamtrap" }), no("dnc")],
    ["dnc beats elv catch_all", P({ dnc: true, elv_result: "catch_all" }), no("dnc")],
    ["elv beats empty services", P({ elv_result: "unknown", services: " " }), no("elv_unknown")],
    ["services beats bad examples", P({ services: "", examples: "nope" }), no("nothing_extracted")],
    ["examples beats bad email", P({ examples: "nope", email: "x" }), no("bad_examples")],
    // boundaries
    ["examples exactly 45 words is fine", P({ examples: words(45) }), OK],
  ];
  it.each(cases)("CZ-U-003 CZH-U-002 %s", (_n, input, want) => {
    expect(loadable(input)).toEqual(want);
  });
  it("CZ-U-003 CZH-U-002 only the 'ok' perfect rows (and the 45-word boundary) are loadable", () => {
    const loadables = cases.filter(([, i]) => loadable(i).loadable).map(([n]) => n);
    expect(loadables).toEqual(["perfect row elv 'ok'", "perfect row elv ' OK '", "examples Westpeak/CloudPeak opening is loadable", "examples exactly 45 words is fine"]);
  });
});
