// Fix round 4 -- Reply SLA client behaviours not pinned by the
// QA SLA-UI suites: GAP-5 red rule, excerpt ellipsis, F49 bar colours, F50
// tile cards, F54 explainer. node:vm, string-builder renders.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load() {
  const ctx = vm.createContext({
    console, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/sla", search: "", origin: "https://outbound-deck.test" } },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  return run;
}
const cap = (over: Record<string, unknown>) => ({
  deal_id: 1, lane: "westi", cap_at: "2026-09-20T01:54:01Z", cap_head: "x", inbound_after_cap_at: "2026-09-23T20:31:00Z",
  gap_hours: 1, reply_after_cap_at: null, reply_after_cap_head: null, pipedrive_url: "https://example-co.pipedrive.com/deal/1", ...over,
});
const gapCell = (html: string) => html.split("<tr>").slice(2).map((tr) => tr.split("</td>")[5] + "</td>");

describe("GAP-5 cap-locked GAP: days from 24 h, red over the server's breach target", () => {
  it("GAP-5 red iff gap_hours > breach_hours (4.0h is on target)", () => {
    const run = load();
    const rows = [0.6, 4, 4.1, 28.8, 90.6, null].map((g, i) => cap({ deal_id: i + 1, gap_hours: g }));
    const html = String(run(`slaCapRowsHtml(${JSON.stringify(rows)}, 4)`));
    expect(gapCell(html)).toEqual([
      "<td>0.6h</td>", "<td>4.0h</td>", '<td class="sla-gap-bad">4.1h</td>', '<td class="sla-gap-bad">1.2d</td>',
      '<td class="sla-gap-bad">3.8d</td>', "<td>—</td>",
    ]);
  });
  it("GAP-5 the target defaults to the loaded body's breach_hours (slaPageHtml passes it)", () => {
    const run = load();
    run(`slaUi.tab = "caplocked"`);
    const html = String(run(`slaPageHtml(${JSON.stringify({ ok: true, breach_hours: 2, indexed_to: "2026-10-02T14:31:00Z", complete: true, overall: {}, lanes: [], breaches: [], cap_locked: [cap({ gap_hours: 3 })] })})`));
    expect(html).toContain('<td class="sla-gap-bad">3.0h</td>');
  });
});

describe("162 excerpt ellipsis", () => {
  it("a head at the 160-code-point store cut ends in '…'; 159 does not; astral counted as one", () => {
    const run = load();
    const ex = (v: unknown) => run(`slaExcerpt(${JSON.stringify(v)})`);
    expect(ex("a".repeat(160))).toBe("a".repeat(160) + "…");
    expect(ex("a".repeat(159))).toBe("a".repeat(159));
    expect(ex("😀".repeat(159))).toBe("😀".repeat(159));
    expect(ex("b".repeat(159) + " ")).toBe("b".repeat(159) + "…");
    for (const v of [null, undefined, ""]) expect(ex(v)).toBe("—");
  });
});

describe("F49 lane bars: red over the target, green at or under", () => {
  it("F49 4.1h -> sla-bar-over, 4.0h and 0.3h -> sla-bar-under, null -> uncoloured", () => {
    const run = load();
    const lanes = [4.1, 4, 0.3, null].map((p, i) => ({ lane: "l" + i, label: "L" + i, inbound: 1, answered: 1, p50_hours: 0.1, p90_hours: p, breaching: 0, unanswered: 0 }));
    const html = String(run(`slaLaneTableHtml(${JSON.stringify(lanes)}, 4)`));
    expect([...html.matchAll(/<div class="(sla-bar[^"]*)">/g)].map((m) => m[1])).toEqual(["sla-bar sla-bar-over", "sla-bar sla-bar-under", "sla-bar sla-bar-under", "sla-bar"]);
  });
  it("F49 the colours are the mockup's red and the app's green", () => {
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
    expect(css).toContain(".sla-bar-over i { background: #b42323; }");
    expect(css).toContain(".sla-bar-under i { background: var(--ok-fg); }");
  });
});

describe("F36 Reply SLA copy / format parity with mockups C and D", () => {
  it("F36 breaching % has one decimal; only the verdict words are red (CSS), lane headers follow breach_hours", () => {
    const run = load();
    run(`slaUi.data = { cap_locked: [] }`);
    expect(String(run(`slaTilesHtml({ inbound: 771, answered: 724, unanswered: 47, p50_hours: 0.5, p90_hours: 4.3, breaching: 73, breach_percent: 10.1 }, 4)`))).toContain("<small>10.1% of answered · 47 still unanswered</small>");
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
    // Fix round 5 (F36 remainder): the rule now reddens only the .sla-over words.
    expect(css).toContain(".sla-tile small .sla-over, .sla-p90-bad, .sla-latency { color: var(--dead-fg); }");
    expect(css).not.toContain(".sla-tile.sla-bad small");
    expect(css).not.toContain(".sla-tile.sla-bad b");
    const lanes = [{ lane: "westi", label: "Westi", inbound: 1, answered: 1, p50_hours: 1, p90_hours: 1, breaching: 0, unanswered: 0 }];
    const table = String(run(`slaLaneTableHtml(${JSON.stringify(lanes)}, 6)`));
    expect(table).toContain("<th>&gt; 6H</th>");
    expect(table).toContain("<th>P90 VS 6H TARGET</th>");
  });
  it("F36 Breaching / Cap-locked lane pills use the lane label from lanes[]", () => {
    const run = load();
    run(`slaUi.data = { lanes: [{ lane: "westi", label: "Westi" }] }`);
    const row = { deal_id: 1, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: null, latency_hours: null, open_hours: 5, reply_head: null };
    expect(String(run(`slaBreachRowsHtml([${JSON.stringify(row)}, ${JSON.stringify({ ...row, deal_id: 2, lane: "zzz" })}])`))).toMatch(/>Westi<\/span>[\s\S]*>zzz<\/span>/);
  });
  it("F36 the head shows 'notes indexed to <UTC>'; the empty subline does not blame a caught-up indexer", () => {
    const run = load();
    expect(String(run(`slaHeadHtml(14, "overview", { indexed_to: "2026-10-02T14:31:05Z" })`))).toContain('<span class="sla-indexed">notes indexed to 2026-10-02 14:31Z</span>');
    run(`slaUi.data = { complete: true }`);
    expect(String(run(`slaEmpty("x")`))).toContain("Nothing in this window. Try the other one.");
    run(`slaUi.data = { complete: false }`);
    expect(String(run(`slaEmpty("x")`))).toContain("return after the note indexer has caught up.");
  });
});
