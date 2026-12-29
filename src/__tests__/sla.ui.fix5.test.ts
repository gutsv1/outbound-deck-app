// Fix round 5 -- Reply SLA polish: F70 (cap-locked explainer
// icon, 2-line excerpt clamp) and the F36 remainder (only 'above target' is
// red). node:vm, string-builder renders, the SLA-UI loader shape.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load() {
  const ctx = vm.createContext({
    console, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/sla", search: "" } },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}
const css = () => fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");

describe("F70 cap-locked explainer and excerpt clamp (mockup D)", () => {
  it("F70 the banner leads with the ringed info icon, drawn in CSS", () => {
    const run = load();
    const html = String(run(`slaCapRowsHtml([], 4)`));
    expect(html.startsWith('<div class="notice notice-info sla-cap-banner"><div class="notice-ico notice-ico-info"></div><p>')).toBe(true);
    expect(css()).toMatch(/\.notice-ico-info \{[^}]*border-radius: 50%;/);
    expect(css()).toMatch(/\.notice-ico-info::before \{ content: "i"; \}/);
  });
  it("F70 every excerpt/head cell clamps to two lines; text still escaped", () => {
    const run = load();
    const row = { deal_id: 1, lane: "westi", cap_at: null, cap_head: "<b>x</b>", inbound_after_cap_at: null, gap_hours: null, reply_after_cap_head: null, reply_after_cap_at: null };
    const html = String(run(`slaCapRowsHtml(${JSON.stringify([row])}, 4)`));
    expect(html).toContain('<td class="sla-excerpt"><span class="sla-clamp">&lt;b&gt;x&lt;/b&gt;</span></td>');
    expect(html.split('class="sla-excerpt"')).toHaveLength(3);
    expect(html.split('<span class="sla-clamp">')).toHaveLength(3);
    const breach = String(run(`slaBreachRowsHtml([{ deal_id: 2, lane: "bry", inbound_at: null, first_reply_at: null, open_hours: 5, reply_head: null }])`));
    expect(breach).toContain('<td class="sla-excerpt"><span class="sla-clamp">—</span></td>');
    expect(css()).toMatch(/\.sla-clamp \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/);
  });
});

describe("F36 remainder: only 'above target' is red (mockup C)", () => {
  const tiles = (p90: number | null, breaching: number) => {
    const run = load();
    run(`slaUi.data = { cap_locked: [] }`);
    return String(run(`slaTilesHtml(${JSON.stringify({ inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: p90, breaching, breach_percent: 10 })}, 4)`));
  };
  it("F36 P90 above target: the words alone sit in .sla-over; the rest of the sub-line is plain", () => {
    expect(tiles(4.3, 0)).toContain('<span>P90</span><small>target ≤ 4h · <span class="sla-over">above target</span></small>');
  });
  it("F36 P90 within target and the Breaching sub-line carry no red span", () => {
    const html = tiles(4, 3);
    expect(html).toContain("<small>target ≤ 4h · within target</small>");
    expect(html).toContain("<small>10% of answered · 1 still unanswered</small>");
    expect(html).not.toContain("sla-over");
  });
  it("F36 CSS reddens .sla-over only, never a whole tile sub-line", () => {
    expect(css()).toContain(".sla-tile small .sla-over, .sla-p90-bad, .sla-latency { color: var(--dead-fg); }");
    expect(css()).not.toMatch(/\.sla-bad small[ ,{]/);
  });
});
