// SLA-UI-001 -- p90 cell is red when above breach_hours; bar width
// proportional to p90.  QA suite for TASK-005-137 (independent of the shipped
// sdrops.ui.test.ts).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// public/sla.js slaLaneTableHtml(lanes, breachHours):
//   bad   = p90 !== null && p90 > Number(breachHours)            (strict >)
//   width = p90 === null ? 0 : min(100, max(0, p90 / (2 * breachHours) * 100))
// i.e. the bar is linear in p90 against a FIXED scale of 2 x breach_hours
// (8 h at breach_hours 4 = full track), NOT against the max lane p90 and NOT
// against breach_hours itself; the track is capped at 100 %.
//
// public/sla.js slaTilesHtml(overall, breachHours): the overall P90 tile gets
// class "sla-bad" + "above target" on the same strict > rule (there is no
// overall row in the lane table -- mockup C / spec 4.3 keep overall in the
// tiles).
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern: public/app.js and
// public/sla.js are plain scripts sharing one global scope, loaded into a
// node:vm context with a never-settling fetch so boot() parks.  esc(),
// formatDateTime() and friends are the SHIPPED implementations.  The render
// helpers build HTML strings and touch no DOM.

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

type Lane = {
  lane: string; label: string; inbound: number; answered: number; unanswered: number;
  p50_hours: number | null; p90_hours: number | null; breaching: number;
};

/** A lane bucket the way GET /api/sla serves it (src/sla.ts SlaBucket). */
function lane(key: string, p90: number | null, over: Partial<Lane> = {}): Lane {
  return {
    lane: key, label: key === "unmapped" ? "Unmapped" : key[0].toUpperCase() + key.slice(1),
    inbound: 10, answered: 9, unanswered: 1,
    p50_hours: p90 === null ? null : Math.min(p90, 0.5), p90_hours: p90, breaching: 0,
    ...over,
  };
}

/** Renders the lane table with a fresh vm context (slaUi is module state). */
function table(lanes: unknown, breachHours: unknown = 4, days?: number): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  if (days !== undefined) run(`slaUi.days = ${days}`);
  run(`globalThis.__lanes = ${JSON.stringify(lanes)}; globalThis.__bh = ${JSON.stringify(breachHours)}`);
  return String(run("slaLaneTableHtml(__lanes, __bh)"));
}

function tiles(overall: unknown, breachHours: unknown = 4, capLocked: unknown[] = []): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`slaUi.data = ${JSON.stringify({ ok: true, cap_locked: capLocked })}`);
  run(`globalThis.__o = ${JSON.stringify(overall)}; globalThis.__bh = ${JSON.stringify(breachHours)}`);
  return String(run("slaTilesHtml(__o, __bh)"));
}

/** Splits the rendered <tbody> into one parsed row per lane. */
function rows(html: string): { tds: string[]; p90Class: string; p90Text: string; width: number; label: string }[] {
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  const trs = body.split("</tr>").filter((s) => s.includes("<tr>"));
  return trs.map((tr) => {
    const tds = [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map((m) => m[0]);
    expect(tds).toHaveLength(8);
    const p90 = /<td class="([^"]*)">([^<]*)<\/td>/.exec(tds[4]);
    expect(p90, "p90 cell carries a class attribute").not.toBeNull();
    const w = /<div class="sla-bar( sla-bar-over| sla-bar-under)?"><i style="width:([^"%]+)%"><\/i><\/div>/.exec(tds[7]);
    expect(w, "bar is <div class=sla-bar[ sla-bar-over|under]><i style=width:N%>").not.toBeNull();
    // F49 (fix round 4): the bar is red exactly when the P90 cell is, green when a P90 is on target.
    const p90Bad = /sla-p90-bad/.test(/<td class="([^"]*)">/.exec(tds[4])![1]);
    const p90None = />—<\/td>$/.test(tds[4]);
    expect(w![1] || "", "bar colour follows the P90 verdict").toBe(p90Bad ? " sla-bar-over" : p90None ? "" : " sla-bar-under");
    const width = Number(w![2]);
    expect(Number.isFinite(width), `bar width is a finite number, got ${w![2]}`).toBe(true);
    const label = />([^<]*)<\/span>/.exec(tds[0])![1];
    return { tds, p90Class: p90![1], p90Text: p90![2], width, label };
  });
}

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/null/);
};

describe("SLA-UI-001 p90 cell is red when above breach_hours; bar width proportional to p90", () => {
  it("SLA-UI-001 p90 exactly breach_hours (4.0) is NOT red; 4.1 IS red; null p90 is a neutral dash", () => {
    const html = table([lane("westi", 4.0), lane("saleout", 4.1), lane("salein", null), lane("bry", 3.9), lane("unmapped", 4.01)]);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.p90Text)).toEqual(["4.0h", "4.1h", "—", "3.9h", "4.0h"]);
    expect(r[0].p90Class).toBe("");                 // 4.0 == breach_hours -> not red (strict >)
    expect(r[1].p90Class).toBe("sla-p90-bad");      // 4.1 > 4 -> red
    expect(r[2].p90Class).toBe("");                 // null -> neutral, no class
    expect(r[3].p90Class).toBe("");                 // 3.9 -> not red
    expect(r[4].p90Class).toBe("sla-p90-bad");      // 4.01 > 4 -> red even though it DISPLAYS as 4.0h
    // Exactly one red class per red lane, nothing else carries it.
    expect(html.match(/sla-p90-bad/g)).toHaveLength(2);
    // The display rounding uses toFixed(1) (4.01 -> "4.0h") while the colour uses the raw number.
    expect(r[4].p90Text).toBe("4.0h");
    // The red class is on the p90 <td> only -- the same row's p50 cell stays neutral.
    expect(r[1].tds[3]).toBe("<td>0.5h</td>");
  });

  it("SLA-UI-001 red rule follows breach_hours from the body, not a hard-coded 4", () => {
    const two = rows(table([lane("westi", 2.0), lane("saleout", 2.1), lane("unmapped", 3.9)], 2));
    expect(two.map((x) => x.p90Class)).toEqual(["", "sla-p90-bad", "sla-p90-bad"]);
    const six = rows(table([lane("westi", 4.1), lane("saleout", 6.0), lane("unmapped", 6.1)], 6));
    expect(six.map((x) => x.p90Class)).toEqual(["", "", "sla-p90-bad"]);
    // breach_hours arriving as a numeric string still compares numerically.
    const str = rows(table([lane("westi", 4.0), lane("saleout", 4.5)], "4"));
    expect(str.map((x) => x.p90Class)).toEqual(["", "sla-p90-bad"]);
  });

  it("SLA-UI-001 bar width = p90 / (2 x breach_hours) x 100, capped at 100, null -> 0 (fixed scale, not max-lane)", () => {
    const html = table([
      lane("westi", 0), lane("saleout", 1.0), lane("salein", 2.0), lane("bry", 4.0),
      lane("inlu", 6.0), lane("plqi", 8.0), lane("x1", 12.0), lane("x2", null), lane("unmapped", 3.0),
    ]);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.width)).toEqual([0, 12.5, 25, 50, 75, 100, 100, 0, 37.5]);
    // Proportionality: below the cap, width ratios equal p90 ratios.
    expect(r[2].width / r[1].width).toBeCloseTo(2.0 / 1.0, 10);
    expect(r[4].width / r[2].width).toBeCloseTo(6.0 / 2.0, 10);
    expect(r[3].width / r[8].width).toBeCloseTo(4.0 / 3.0, 10);
    // The scale is 2 x breach_hours: breach_hours itself lands at exactly half the track.
    expect(r[3].width).toBe(50);
    // Over the cap the bar saturates rather than overflowing the track.
    expect(r[6].width).toBe(100);
    expect(r[5].width).toBe(100);
    // Every bar is a plain inline width -- no other inline style and no colour class on the bar.
    for (const x of r) expect(x.tds[7]).toMatch(/^<td><div class="sla-bar( sla-bar-over| sla-bar-under)?"><i style="width:[0-9.]+%"><\/i><\/div><\/td>$/);
  });

  it("SLA-UI-001 bar scale follows breach_hours: 2 h breach -> full track at 4 h; 6 h breach -> 12 h", () => {
    expect(rows(table([lane("westi", 1.0), lane("saleout", 2.0), lane("unmapped", 4.0), lane("x", 5.0)], 2)).map((x) => x.width))
      .toEqual([25, 50, 100, 100]);
    expect(rows(table([lane("westi", 3.0), lane("saleout", 6.0), lane("unmapped", 12.0)], 6)).map((x) => x.width))
      .toEqual([25, 50, 100]);
  });

  it("SLA-UI-001 single-lane body: the bar is NOT stretched to 100 % (proves the scale is fixed, not relative to the max lane)", () => {
    const one = rows(table([lane("unmapped", 3.0)]));
    expect(one).toHaveLength(1);
    expect(one[0].width).toBe(37.5);
    expect(one[0].p90Class).toBe("");
    // The same lane renders the same width whether or not a bigger lane sits beside it.
    const two = rows(table([lane("westi", 7.0), lane("unmapped", 3.0)]));
    expect(two[1].width).toBe(37.5);
    expect(two[0].width).toBe(87.5);
    expect(two[0].p90Class).toBe("sla-p90-bad");
    // Single lane that is exactly at the cap and red.
    const big = rows(table([lane("westi", 9.5)]));
    expect(big[0]).toMatchObject({ width: 100, p90Class: "sla-p90-bad", p90Text: "9.5h" });
  });

  it("SLA-UI-001 zero-row lane and null-p90 lane render a dash, no red, an empty bar, zeros for counts, no NaN", () => {
    const html = table([
      lane("westi", 6.0, { inbound: 4, answered: 4, unanswered: 0, breaching: 1 }),
      lane("salein", null, { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, breaching: 0 }),
      lane("plqi", null, { inbound: 2, answered: 0, unanswered: 2, p50_hours: null, breaching: 1 }),
    ]);
    clean(html);
    const r = rows(html);
    expect(r[1].tds.slice(0, 7).map((td) => td.replace(/<[^>]+>/g, ""))).toEqual(["Salein", "0", "0", "—", "—", "0", "0"]);
    expect(r[1]).toMatchObject({ p90Class: "", p90Text: "—", width: 0 });
    // Two inbound, both unanswered: no latency, so no p90, no red, empty bar; counts still shown.
    expect(r[2].tds.slice(0, 7).map((td) => td.replace(/<[^>]+>/g, ""))).toEqual(["Plqi", "2", "0", "—", "—", "1", "2"]);
    expect(r[2]).toMatchObject({ p90Class: "", p90Text: "—", width: 0 });
    // A zero (not null) p90 is a real number: "0.0h", not a dash, width 0, not red.
    const zero = rows(table([lane("westi", 0)]));
    expect(zero[0]).toMatchObject({ p90Class: "", p90Text: "0.0h", width: 0 });
  });

  it("SLA-UI-001 matrix fixture (14 d): red on westi 6.0 and unmapped 5.0 only, inlu 4.0 not red, salein dash; Unmapped last", () => {
    // Per-lane expectations from test-coverage-reply-sla.md "Per-lane, 14 days".
    const body = [
      lane("westi", 6.0, { inbound: 4, answered: 4, unanswered: 0, p50_hours: 0.5, breaching: 1 }),
      lane("saleout", 0.3, { inbound: 1, answered: 1, unanswered: 0, p50_hours: 0.3 }),
      lane("salein", null, { inbound: 0, answered: 0, unanswered: 0, p50_hours: null }),
      lane("bry", 0.7, { inbound: 1, answered: 1, unanswered: 0, p50_hours: 0.7 }),
      lane("inlu", 4.0, { inbound: 2, answered: 1, unanswered: 1, p50_hours: 4.0 }),
      lane("plqi", 0.4, { inbound: 2, answered: 1, unanswered: 1, p50_hours: 0.4, breaching: 1 }),
      lane("unmapped", 5.0, { inbound: 1, answered: 1, unanswered: 0, p50_hours: 5.0, breaching: 1 }),
    ];
    const html = table(body, 4, 14);
    clean(html);
    const r = rows(html);
    expect(r).toHaveLength(7);
    expect(r.map((x) => x.label)).toEqual(["Westi", "Saleout", "Salein", "Bry", "Inlu", "Plqi", "Unmapped"]);
    expect(r[6].label).toBe("Unmapped");
    expect(r.map((x) => x.p90Text)).toEqual(["6.0h", "0.3h", "—", "0.7h", "4.0h", "0.4h", "5.0h"]);
    expect(r.map((x) => x.p90Class)).toEqual(["sla-p90-bad", "", "", "", "", "", "sla-p90-bad"]);
    expect(r.map((x) => x.width)).toEqual([75, 3.75, 0, 8.75, 50, 5, 62.5]);
    // The table is exactly the lanes -- no overall/total row is injected (overall is a tile, mockup C).
    expect(html).not.toMatch(/Overall/);
    expect(html.match(/<tr>/g)).toHaveLength(8); // 1 header + 7 lanes
    // Row order is the server's order (sort_order + Unmapped last) -- the renderer does not re-sort.
    const shuffled = rows(table([body[6], body[0], body[4]]));
    expect(shuffled.map((x) => x.label)).toEqual(["Unmapped", "Westi", "Inlu"]);
    // Header and footnote wording and the days label.
    expect(html).toContain("<th>LANE</th><th>INBOUND</th><th>ANSWERED</th><th>P50</th><th>P90</th><th>&gt; 4H</th><th>UNANSWERED</th><th>P90 VS 4H TARGET</th>");
    expect(html).toContain("PER LANE · LAST 14 DAYS");
    expect(table(body, 4, 7)).toContain("PER LANE · LAST 7 DAYS");
  });

  it("SLA-UI-001 overall P90 tile: red (sla-bad, 'above target') on strict > breach_hours; 4.0 within; null dash within", () => {
    const overall = (p90: number | null) => ({ inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: p90, breaching: 0 });
    const p90Tile = (html: string) => {
      // Fix round 5 (F36, on purpose): only 'above target' is red, so the
      // P90 sub-line may carry one <span class="sla-over">; compare its text.
      const m = /<div class="dl-tile sla-tile( sla-bad)?"><b>([^<]*)<\/b><span>P90<\/span><small>((?:[^<]|<\/?span[^>]*>)*)<\/small><\/div>/.exec(html);
      expect(m, "P90 tile present").not.toBeNull();
      return { bad: m![1] === " sla-bad", value: m![2], sub: m![3].replace(/<[^>]+>/g, "") };
    };
    let html = tiles(overall(4.3));
    clean(html);
    expect(p90Tile(html)).toEqual({ bad: true, value: "4.3h", sub: "target ≤ 4h · above target" });
    html = tiles(overall(4.0));
    clean(html);
    expect(p90Tile(html)).toEqual({ bad: false, value: "4.0h", sub: "target ≤ 4h · within target" });
    html = tiles(overall(4.1));
    expect(p90Tile(html)).toEqual({ bad: true, value: "4.1h", sub: "target ≤ 4h · above target" });
    html = tiles(overall(null));
    clean(html);
    expect(p90Tile(html)).toEqual({ bad: false, value: "—", sub: "target ≤ 4h · within target" });
    // breach_hours drives the tile too.
    expect(p90Tile(tiles(overall(2.5), 2))).toEqual({ bad: true, value: "2.5h", sub: "target ≤ 2h · above target" });
    expect(p90Tile(tiles(overall(2.0), 2)).bad).toBe(false);
    // Only the P90 tile carries sla-bad here (breaching is 0, so the breach tile is not red).
    expect(tiles(overall(4.3)).match(/sla-bad/g)).toHaveLength(1);
  });

  it("SLA-UI-001 labels are HTML-escaped; label falls back to lane key, then 'Unmapped'; empty lanes -> empty state", () => {
    const html = table([
      lane("evil", 5.0, { label: '<img src=x onerror=alert(1)>&"Quote"' }),
      { ...lane("keyonly", 1.0), label: undefined as unknown as string },
      { ...lane("x", 1.0), lane: null as unknown as string, label: null as unknown as string },
    ]);
    expect(html).not.toMatch(/<img/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&amp;&quot;Quote&quot;');
    const r = rows(html);
    expect(r[0]).toMatchObject({ p90Class: "sla-p90-bad", width: 62.5 });
    expect(r[1].label).toBe("keyonly");
    expect(r[2].label).toBe("Unmapped");
    expect(html).not.toMatch(/undefined/);
    expect(html).not.toMatch(/NaN/);
    // Empty / missing lanes -> the empty-state block, no table, no NaN.
    for (const empty of [[], null, undefined]) {
      const e = table(empty);
      expect(e).toContain('<div class="empty-sm"><strong>No lane metrics in this window.</strong>');
      expect(e).not.toContain("<table");
      clean(e);
    }
  });
});
