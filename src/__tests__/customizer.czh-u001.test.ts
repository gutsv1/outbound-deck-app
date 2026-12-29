// CZH-U-001 (QA): czcore CSV parse/sniff + host filename tokens on real headers.
// Spec CZ-U-001/002/005, plan A13/§5. Pure, no Miniflare.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  countRows, hostFilename, hostFilenameToken, looksSemicolonDelimited,
  newJobId, parseCsv, sniffSource, type CzProfile, type CzSource,
} from "../czcore";

const FX = join(__dirname, "fixtures", "customizer");
const bwRaw = readFileSync(join(FX, "bw-header.csv"), "utf8");
const slRaw = readFileSync(join(FX, "sl-header.csv"), "utf8");

// The pipeline's allowed companies and present templates (recon §2).
const ALLOWED_COMPANIES = ["westpeak", "inlume", "bryt", "wayback", "pelican", "viralnests", "salescanyon"];
const TEMPLATES = ["bryt", "inlume", "plq", "plq-recycled", "plq-retailers", "salescanyon", "vl", "wayback", "wp-b2b", "wp-general", "wp-verticals"];

describe("CZH-U-001 (a) sniffSource on real headers", () => {
  it("CZH-U-001 fixtures are real header-only files (BW has BOM+CRLF)", () => {
    expect(bwRaw.charCodeAt(0)).toBe(0xfeff);
    expect(bwRaw.endsWith("\r\n")).toBe(true);
    const bw = parseCsv(bwRaw);
    const sl = parseCsv(slRaw);
    expect(bw.header[0]).toBe("Name"); // BOM stripped
    expect(bw.header.length).toBe(26);
    expect(sl.header.length).toBe(26);
    expect(bw.rows).toEqual([]);
    expect(sl.rows).toEqual([]);
  });

  it.each([
    ["bw-header.csv", () => parseCsv(bwRaw).header, "builtwith"],
    ["sl-header.csv", () => parseCsv(slRaw).header, "storeleads"],
    ["random header", () => parseCsv("id,first,last,email,phone,website,notes\n1,a,b,c,d,e,f\n").header, null],
    ["random header w/ one BW marker", () => parseCsv("id,Vertical,email\n").header, null],
    ["';'-delimited BW header", () => parseCsv(bwRaw.replace(/,/g, ";")).header, null],
    ["';'-delimited SL header", () => parseCsv(slRaw.replace(/,/g, ";")).header, null],
  ] as const)("CZ-U-001 CZH-U-001 sniff %s", (_n, hdr, want) => {
    expect(sniffSource([...hdr()])).toBe(want);
  });

  it("CZH-U-001 ';'-delimited BW is one column and flagged semicolon", () => {
    const h = parseCsv(bwRaw.replace(/,/g, ";")).header;
    expect(h.length).toBe(1);
    expect(looksSemicolonDelimited(h)).toBe(true);
    expect(looksSemicolonDelimited(parseCsv(bwRaw).header)).toBe(false);
  });
});

describe("CZH-U-001 (b) parseCsv / countRows", () => {
  const bwHeaderLine = bwRaw.replace(/^﻿/, "").replace(/\r\n$/, "");
  const bwRow = (name: string) => [
    `"${name}"`, "CEO", "a@acme.com", "acme.com", "/", "acme.com", "$100", "$1m", "10", "5", '"Acme, Inc."',
    "Retail", "123", '"+1 555; +1 556"', '"a@acme.com;b@acme.com"', "", "", "", "", "", '"Line 1\nLine 2"', "CA", "90210", "US",
    "2020-01-01", "2026-01-01",
  ].join(",");

  const cases: Array<{ name: string; text: string; rows: number; check?: (p: ReturnType<typeof parseCsv>) => void }> = [
    { name: "BOM + CRLF, trailing newline", text: "﻿a,b\r\n1,2\r\n3,4\r\n", rows: 2,
      check: (p) => { expect(p.header).toEqual(["a", "b"]); expect(p.rows).toEqual([["1", "2"], ["3", "4"]]); } },
    { name: "BOM + CRLF, no trailing newline", text: "﻿a,b\r\n1,2\r\n3,4", rows: 2,
      check: (p) => expect(p.rows[1]).toEqual(["3", "4"]) },
    { name: "LF, trailing newline", text: "a,b\n1,2\n", rows: 1 },
    { name: "LF, no trailing newline", text: "a,b\n1,2", rows: 1 },
    { name: "quoted commas", text: 'a,b\n"x, y",z\n', rows: 1, check: (p) => expect(p.rows[0]).toEqual(["x, y", "z"]) },
    { name: "quoted embedded LF newline", text: 'a,b\n"l1\nl2",z\n9,9', rows: 2,
      check: (p) => expect(p.rows[0]).toEqual(["l1\nl2", "z"]) },
    { name: "quoted embedded CRLF newline + CRLF records", text: 'a,b\r\n"l1\r\nl2",z\r\n', rows: 1,
      check: (p) => expect(p.rows[0]).toEqual(["l1\r\nl2", "z"]) },
    { name: "escaped quotes", text: 'a\n"say ""hi"", ok"\n', rows: 1, check: (p) => expect(p.rows[0]).toEqual(['say "hi", ok']) },
    { name: "header only, CRLF", text: bwRaw, rows: 0 },
    { name: "header only, no newline", text: "a,b", rows: 0 },
    { name: "real BW header + 3 messy rows (BOM, CRLF, trailing)", text: `﻿${bwHeaderLine}\r\n${bwRow("Jo")}\r\n${bwRow("Al, Jr")}\r\n${bwRow("Bo")}\r\n`, rows: 3,
      check: (p) => {
        expect(sniffSource(p.header)).toBe("builtwith");
        for (const r of p.rows) expect(r.length).toBe(26);
        expect(p.rows[1][0]).toBe("Al, Jr");
        expect(p.rows[0][10]).toBe("Acme, Inc.");
        expect(p.rows[0][14]).toBe("a@acme.com;b@acme.com");
        expect(p.rows[0][20]).toBe("Line 1\nLine 2");
      } },
    { name: "real BW header + 3 messy rows (no trailing newline)", text: `﻿${bwHeaderLine}\r\n${bwRow("Jo")}\r\n${bwRow("Al")}\r\n${bwRow("Bo")}`, rows: 3 },
  ];

  it.each(cases)("CZ-U-002 CZH-U-001 $name", ({ text, rows, check }) => {
    const p = parseCsv(text);
    expect(p.rows.length).toBe(rows);
    // AC: countRows(text) === parsed record count - 1 (header) === data rows
    expect(countRows(text)).toBe(p.rows.length);
    check?.(p);
  });
});

describe("CZH-U-001 (c) host filename tokens", () => {
  const want: Record<CzProfile, Record<CzSource, string>> = {
    plq: { builtwith: "_clients_builtwith_pelican_plq_", storeleads: "_clients_storeleads_pelican_plq_", cleaned: "_clients_builtwith_pelican_plq_" },
    westpeak: { builtwith: "_customers_builtwith_westpeak_wp-general_", storeleads: "_customers_storeleads_westpeak_wp-general_", cleaned: "_customers_builtwith_westpeak_wp-general_" },
    bryt: { builtwith: "_customers_builtwith_bryt_bryt_", storeleads: "_customers_storeleads_bryt_bryt_", cleaned: "_customers_builtwith_bryt_bryt_" },
    inlume: { builtwith: "_patients_builtwith_inlume_inlume_", storeleads: "_patients_storeleads_inlume_inlume_", cleaned: "_patients_builtwith_inlume_inlume_" },
  };
  const combos = (Object.keys(want) as CzProfile[]).flatMap((p) => (["builtwith", "storeleads", "cleaned"] as CzSource[]).map((s) => [p, s] as const));

  it("CZ-U-005 CZH-U-001 exactly 12 combos", () => expect(combos.length).toBe(12));

  it.each(combos)("CZ-U-005 CZH-U-001 token %s × %s", (profile, source) => {
    const tok = hostFilenameToken(profile, source);
    expect(tok).toBe(want[profile][source]);

    const id = newJobId(new Date("2026-11-12T00:00:00Z"));
    const label = `9801.CZ-${id.replace(/_/g, "-")}`;
    expect(label.includes("_")).toBe(false);
    const built = label + tok + "9801.csv";
    const parts = built.split("_");
    const [cust, src, company, template] = parts.slice(-5, -1);
    expect(cust).toBe(want[profile][source].split("_")[1]);
    expect(src).toBe(source === "cleaned" ? "builtwith" : source);
    expect(ALLOWED_COMPANIES).toContain(company);
    expect(TEMPLATES).toContain(template);
    expect(parts.slice(-1)[0]).toBe("9801.csv");
    expect(parts.length).toBe(6); // label part is one component → contains no '_'
    expect(parts[0]).toBe(label);

    // hostFilename() must produce the same, even when handed the raw cz_ id
    const viaHelper = hostFilename(`9801.CZ-${id}`, profile, source, 9801);
    expect(viaHelper).toBe(built);
    expect(viaHelper.split("_")[0].includes("_")).toBe(false);
    expect(viaHelper.split("_").length).toBe(6);
  });
});
