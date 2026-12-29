// SLA-UI-012 -- Timestamp formatting 'YYYY-MM-DD HH:MMZ' and hour suffixes in
// breach and cap rows.  (hotfix 3).  node:vm only, no browser.
//
// -- THE CONTRACT ---------------------------------------------------------
//
// test-coverage-reply-sla.md EC-025: "1.24 -> 1.2, 1.26 -> 1.3; gap 90.6;
//   ISO -> `YYYY-MM-DD HH:MMZ` | 0.1h rounding everywhere; seconds dropped in
//   rendered timestamps".
// Mockups C and D draw every timestamp as UTC 'YYYY-MM-DD HH:MMZ'
//   ("notes indexed to 2026-10-02 14:31Z", cap rows "2026-09-20 01:54Z") and
//   the cap GAP column as 3.8d / 1.2d / 0.6h (GAP-5: >= 24h -> 'N.Nd').
//
// -- TWO BLOCKS -----------------------------------------------------------
//
// [pin] -- whas shipped ACTUALLY renders, per timezone (UTC,
//          America/Vancouver, Asia/Kolkata literals).  Must pass in every TZ;
//          it is the target of the mutation check.
// [AC]  -- the plan/matrix/mockup format, asserted literally.  Every
//          timestamp case is EXPECTED TO FAIL as shipped (the renderer uses
//          app.js formatDateTime: viewer-local, 12-hour, no 'Z').  The AC
//          block is proven satisfiable by the positive control in
//          results/TASK-005-148-evidence (reference patch -> all AC green).
//
// Harness reused from results/TASK-005-143-evidence/sla.ui.sla-ui-007.test.ts:
// public/app.js + public/sla.js in one vm context, never-settling fetch so
// boot() parks; formatDateTime/slaDate/slaHours/sla*Html are the SHIPPED code.
// The timezone comes from the TZ env var on the command line (not forced
// here), so the same file runs under each zone.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load(): (expr: string) => unknown {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: {},
    },
    window: { addEventListener() {}, location: { pathname: "/sla", search: "", origin: "https://outbound-deck.test" } },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}

function call(fn: string, arg: unknown): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`globalThis.__arg = ${JSON.stringify(arg === undefined ? null : arg)}`);
  return String(run(arg === undefined ? `${fn}(undefined)` : `${fn}(__arg)`));
}
const breachHtml = (rows: unknown) => call("slaBreachRowsHtml", rows);
const capHtml = (rows: unknown) => call("slaCapRowsHtml", rows);
const bannerHtml = (data: unknown) => call("slaBannerHtml", data);
/** slaHours with a raw JS literal (so Infinity/NaN/undefined survive). */
function hours(lit: string): string { return String(load()(`slaHours(${lit})`)); }

/** Text of every <td> of every <tbody> row. */
function cells(html: string, width: number): string[][] {
  expect(html, "a table is rendered").toContain("<tbody>");
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  return body.split("</tr>").filter((s) => s.includes("<tr>")).map((tr) => {
    const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ""));
    expect(tds, `row has ${width} cells`).toHaveLength(width);
    return tds;
  });
}
const B = { DEAL: 0, LANE: 1, INBOUND: 2, FIRST_REPLY: 3, LATENCY: 4, EXCERPT: 5 };
const C = { DEAL: 0, LANE: 1, CAP: 2, EXCERPT: 3, INBOUND: 4, GAP: 5, AC: 6 };

// -- fixtures (spec 4.3 sample + mockup D rows) ---------------------------
const URL_BASE = "https://example-co.pipedrive.com/deal/";
const BREACH_ANSWERED = {
  deal_id: 801466, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-03T18:05:00Z",
  latency_hours: 59.9, reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied…", pipedrive_url: URL_BASE + "801466",
};
const BREACH_OPEN = {
  deal_id: 801609, lane: "plqi", inbound_at: "2026-10-02T05:00:00Z", first_reply_at: null,
  latency_hours: null, open_hours: 9.7, reply_head: null, pipedrive_url: URL_BASE + "801609",
};
const CAP_ROWS = [
  { deal_id: 800218, lane: "westi", cap_at: "2026-09-20T01:54:01Z", cap_head: "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…",
    inbound_after_cap_at: "2026-09-23T20:31:00Z", gap_hours: 90.6, reply_after_cap_at: "2026-09-23T20:31:00Z",
    reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d", pipedrive_url: URL_BASE + "800218" },
  { deal_id: 801154, lane: "plqi", cap_at: "2026-09-28T11:02:00Z", cap_head: "GATE-HOLD", inbound_after_cap_at: "2026-09-29T15:44:00Z",
    gap_hours: 28.8, reply_after_cap_at: null, reply_after_cap_head: null, pipedrive_url: URL_BASE + "801154" },
  { deal_id: 800192, lane: "westi", cap_at: "2026-09-18T09:02:00Z", cap_head: "zero-send", inbound_after_cap_at: "2026-09-18T09:36:00Z",
    gap_hours: 0.6, reply_after_cap_at: "2026-09-18T09:36:00Z", reply_after_cap_head: null, pipedrive_url: URL_BASE + "800192" },
];
const INDEXED_TO = "2026-10-02T14:31:05Z";

// -- [pin] expected literals per timezone (probed as shipped, Node 20) ----
type Zone = "UTC" | "America/Vancouver" | "Asia/Kolkata";
const LOCAL: Record<string, Record<Zone, string>> = {
  "2026-10-01T06:12:00Z": { UTC: "Oct 1, 2026, 6:12 AM", "America/Vancouver": "Sep 30, 2026, 11:12 PM", "Asia/Kolkata": "Oct 1, 2026, 11:42 AM" },
  "2026-10-03T18:05:00Z": { UTC: "Oct 3, 2026, 6:05 PM", "America/Vancouver": "Oct 3, 2026, 11:05 AM", "Asia/Kolkata": "Oct 3, 2026, 11:35 PM" },
  "2026-10-02T05:00:00Z": { UTC: "Oct 2, 2026, 5:00 AM", "America/Vancouver": "Oct 1, 2026, 10:00 PM", "Asia/Kolkata": "Oct 2, 2026, 10:30 AM" },
  "2026-09-20T01:54:01Z": { UTC: "Sep 20, 2026, 1:54 AM", "America/Vancouver": "Sep 19, 2026, 6:54 PM", "Asia/Kolkata": "Sep 20, 2026, 7:24 AM" },
  "2026-09-23T20:31:00Z": { UTC: "Sep 23, 2026, 8:31 PM", "America/Vancouver": "Sep 23, 2026, 1:31 PM", "Asia/Kolkata": "Sep 24, 2026, 2:01 AM" },
  "2026-09-28T11:02:00Z": { UTC: "Sep 28, 2026, 11:02 AM", "America/Vancouver": "Sep 28, 2026, 4:02 AM", "Asia/Kolkata": "Sep 28, 2026, 4:32 PM" },
  "2026-09-29T15:44:00Z": { UTC: "Sep 29, 2026, 3:44 PM", "America/Vancouver": "Sep 29, 2026, 8:44 AM", "Asia/Kolkata": "Sep 29, 2026, 9:14 PM" },
  "2026-09-18T09:02:00Z": { UTC: "Sep 18, 2026, 9:02 AM", "America/Vancouver": "Sep 18, 2026, 2:02 AM", "Asia/Kolkata": "Sep 18, 2026, 2:32 PM" },
  "2026-09-18T09:36:00Z": { UTC: "Sep 18, 2026, 9:36 AM", "America/Vancouver": "Sep 18, 2026, 2:36 AM", "Asia/Kolkata": "Sep 18, 2026, 3:06 PM" },
  "2026-10-02T14:31:05Z": { UTC: "Oct 2, 2026, 2:31 PM", "America/Vancouver": "Oct 2, 2026, 7:31 AM", "Asia/Kolkata": "Oct 2, 2026, 8:01 PM" },
  "2026-12-31T23:59:59Z": { UTC: "Dec 31, 2026, 11:59 PM", "America/Vancouver": "Dec 31, 2026, 3:59 PM", "Asia/Kolkata": "Jan 1, 2027, 5:29 AM" },
  "2026-10-05T00:00:00Z": { UTC: "Oct 5, 2026, 12:00 AM", "America/Vancouver": "Oct 4, 2026, 5:00 PM", "Asia/Kolkata": "Oct 5, 2026, 5:30 AM" },
  "2026-10-05T12:00:00Z": { UTC: "Oct 5, 2026, 12:00 PM", "America/Vancouver": "Oct 5, 2026, 5:00 AM", "Asia/Kolkata": "Oct 5, 2026, 5:30 PM" },
  "2026-03-08T10:30:00Z": { UTC: "Mar 8, 2026, 10:30 AM", "America/Vancouver": "Mar 8, 2026, 3:30 AM", "Asia/Kolkata": "Mar 8, 2026, 4:00 PM" },
  "2026-11-01T09:30:00Z": { UTC: "Nov 1, 2026, 9:30 AM", "America/Vancouver": "Nov 1, 2026, 1:30 AM", "Asia/Kolkata": "Nov 1, 2026, 3:00 PM" },
};

// -- [AC] the format the plan, matrix EC-025 and mockups C/D specify ------
/** Reference 'YYYY-MM-DD HH:MMZ' in UTC, seconds dropped (independent of the code under test). */
const utcZ = (iso: string) => iso.slice(0, 10) + " " + iso.slice(11, 16) + "Z";

// Fix round 4 (F41): the local-time date pins of first version are gone; the [AC]
// block below is now the contract. The hour-suffix pins still hold.
describe("SLA-UI-012 [pin] shipped hour-suffix rendering", () => {


  it("SLA-UI-012 [pin] breach rows: LATENCY 'N.Nh' / 'open N.Nh'", () => {
    const [a, o] = cells(breachHtml([BREACH_ANSWERED, BREACH_OPEN]), 6);
    expect(a[B.LATENCY]).toBe("59.9h");
    expect(o[B.FIRST_REPLY]).toBe("—");
    expect(o[B.LATENCY]).toBe("open 9.7h");
    const [n] = cells(breachHtml([{ ...BREACH_OPEN, open_hours: null }]), 6);
    expect(n[B.LATENCY], "null open_hours").toBe("open —");
    const [z] = cells(breachHtml([{ ...BREACH_ANSWERED, latency_hours: 0 }]), 6);
    expect(z[B.LATENCY]).toBe("0.0h");
    const [ln] = cells(breachHtml([{ ...BREACH_ANSWERED, latency_hours: null }]), 6);
    expect(ln[B.LATENCY], "answered but null latency").toBe("—");
  });



  it("SLA-UI-012 [pin] slaHours rounding: toFixed(1) on the binary double (x.x5 ties are NOT all half-up)", () => {
    const table: [string, string][] = [
      ["1.24", "1.2h"], ["1.26", "1.3h"], ["1.25", "1.3h"], ["0.25", "0.3h"], ["0.05", "0.1h"], ["0.45", "0.5h"],
      ["1.05", "1.1h"], ["1.35", "1.4h"], ["2.45", "2.5h"],
      // below are ties whose double sits just under .x5 -> round DOWN (Math.round(x*10)/10 on the server rounds UP)
      ["0.15", "0.1h"], ["0.35", "0.3h"], ["1.45", "1.4h"], ["4.05", "4.0h"], ["4.35", "4.3h"], ["9.95", "9.9h"],
    ];
    for (const [lit, want] of table) expect(hours(lit), lit).toBe(want);
  });

  it("SLA-UI-012 [pin] slaHours zero, negative, large, numeric strings, non-numbers", () => {
    const table: [string, string][] = [
      ["0", "0.0h"], ["-0", "0.0h"], ["-0.04", "-0.0h"], ["90.6", "90.6h"], ["1234.5", "1234.5h"], ["99999.94", "99999.9h"],
      ["1e21", "1e+21h"], ['"90.6"', "90.6h"], ['""', "0.0h"], ["true", "1.0h"],
      ["null", "—"], ["undefined", "—"], ["NaN", "—"], ["Infinity", "—"], ["-Infinity", "—"], ['"abc"', "—"],
    ];
    for (const [lit, want] of table) expect(hours(lit), lit).toBe(want);
  });

  it("SLA-UI-012 [pin] server values are already 0.1h-rounded, so client toFixed(1) is identity for every 1-dp input 0..200h", () => {
    const run = load();
    const bad: string[] = [];
    for (let t = 0; t <= 2000; t++) {
      const v = Math.round((t / 10) * 10) / 10; // what src/sla.ts roundHours() emits
      const s = String(run(`slaHours(${v})`));
      if (s !== (t / 10).toFixed(1) + "h") bad.push(`${v}->${s}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("SLA-UI-012 [AC] 'YYYY-MM-DD HH:MMZ' (UTC, seconds dropped) and hour/day suffixes per EC-025 + mockups C/D", () => {
  it("SLA-UI-012 [AC] reference formatter sanity (test-side only)", () => {
    expect(utcZ("2026-09-20T01:54:01Z")).toBe("2026-09-20 01:54Z");
  });

  it("SLA-UI-012 [AC] breach row INBOUND cell is 'YYYY-MM-DD HH:MMZ'", () => {
    const [a, o] = cells(breachHtml([BREACH_ANSWERED, BREACH_OPEN]), 6);
    expect([a[B.INBOUND], o[B.INBOUND]]).toEqual(["2026-10-01 06:12Z", "2026-10-02 05:00Z"]);
  });

  it("SLA-UI-012 [AC] breach row FIRST REPLY cell is 'YYYY-MM-DD HH:MMZ'", () => {
    const [a] = cells(breachHtml([BREACH_ANSWERED]), 6);
    expect(a[B.FIRST_REPLY]).toBe("2026-10-03 18:05Z");
  });

  it("SLA-UI-012 [AC] cap row CAP MARKER NOTE cells match mockup D ('2026-09-20 01:54Z', '2026-09-28 11:02Z', '2026-09-18 09:02Z')", () => {
    const r = cells(capHtml(CAP_ROWS), 7);
    expect(r.map((c) => c[C.CAP])).toEqual(["2026-09-20 01:54Z", "2026-09-28 11:02Z", "2026-09-18 09:02Z"]);
  });

  it("SLA-UI-012 [AC] cap row INBOUND NOTED cells match mockup D ('2026-09-23 20:31Z', '2026-09-29 15:44Z', '2026-09-18 09:36Z')", () => {
    const r = cells(capHtml(CAP_ROWS), 7);
    expect(r.map((c) => c[C.INBOUND])).toEqual(["2026-09-23 20:31Z", "2026-09-29 15:44Z", "2026-09-18 09:36Z"]);
  });

  it("SLA-UI-012 [AC] cap row AC ACTION SINCE date fallback is 'YYYY-MM-DD HH:MMZ'", () => {
    const r = cells(capHtml(CAP_ROWS), 7);
    expect(r[2][C.AC]).toBe("2026-09-18 09:36Z");
  });

  it("SLA-UI-012 [AC] catching-up banner date is 'YYYY-MM-DD HH:MMZ' (mockups C/D: 'indexed to 2026-10-02 14:31Z')", () => {
    expect(bannerHtml({ indexed_to: INDEXED_TO, complete: false })).toContain("2026-10-02 14:31Z");
  });

  it("SLA-UI-012 [AC] rendered timestamps are timezone-independent and day-correct (every LOCAL fixture == its UTC 'Z' form)", () => {
    const run = load();
    const got = Object.keys(LOCAL).map((iso) => String(run(`slaDate(${JSON.stringify(iso)})`)));
    expect(got).toEqual(Object.keys(LOCAL).map(utcZ));
  });

  it("SLA-UI-012 [AC] breach-row hour suffixes: one decimal + 'h', 1.24->1.2h, 1.26->1.3h, 0->0.0h, open prefix, null->dash", () => {
    const rows = [1.24, 1.26, 0, 59.9, 4.3].map((h, i) => ({ ...BREACH_ANSWERED, deal_id: 900 + i, latency_hours: h }));
    expect(cells(breachHtml(rows), 6).map((c) => c[B.LATENCY])).toEqual(["1.2h", "1.3h", "0.0h", "59.9h", "4.3h"]);
    expect(cells(breachHtml([BREACH_OPEN]), 6)[0][B.LATENCY]).toBe("open 9.7h");
    expect(cells(breachHtml([{ ...BREACH_ANSWERED, latency_hours: null }]), 6)[0][B.LATENCY]).toBe("—");
  });

  it("SLA-UI-012 [AC] cap GAP uses mockup D units (GAP-5: >= 24h -> 'N.Nd', else 'N.Nh'): 3.8d / 1.2d / 0.6h", () => {
    expect(cells(capHtml(CAP_ROWS), 7).map((c) => c[C.GAP])).toEqual(["3.8d", "1.2d", "0.6h"]);
  });
});
