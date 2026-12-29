// SLA-UI-004 -- Four tiles: labels, values and sub-lines verbatim; above/within
// target; percent of answered without NaN.  QA suite for TASK-005-140
// (independent of the shipped suites).
//
// -- WHAT IS PINNED (public/sla.js slaTilesHtml(overall, breachHours), L40-50) --
//
//   o      = overall || {}
//   p90Bad = p90_hours not null/undefined && Number(p90_hours) > Number(breachHours)      (strict >)
//   pct    = answered ? Math.round(Number(breaching || 0) / Number(answered) * 100) : 0   (EC-022: 0 answered -> 0)
//   tile(label, value, sub, bad) =
//     <div class="dl-tile sla-tile[ sla-bad]"><b>{value}</b><span>{label}</span><small>{sub}</small></div>
//   1. "Inbound → first AI reply · P50"   slaHours(p50)        "{inbound} inbound replies, {answered} answered"
//   2. "P90"                               slaHours(p90)        "target ≤ {breachHours}h · above target|within target"  bad = p90Bad
//   3. "Breaching 4h"                      breaching || 0       "{pct}% of answered · {unanswered} still unanswered"     bad = breaching > 0
//   4. "Replies on cap-locked threads"     slaUi.data.cap_locked.length                                 "lower bound · see tab"
//   slaHours(v) = null/undefined/non-finite -> "—", else Number(v).toFixed(1) + "h"
//   Every value, label and sub-line goes through the shipped esc(); the wrapper is
//   <div class="dl-tiles sla-tiles">…</div> and holds exactly the four tiles.
//
// SLA-UI-001 already pinned the P90 tile strict-> rule in depth; it is
// re-asserted here only as far as the matrix row ("above/within target") needs it.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern, same harness as SLA-UI-001:
// public/app.js and public/sla.js are plain scripts sharing one global scope,
// loaded into a node:vm context with a never-settling fetch so boot() parks.
// esc() and slaHours() are the SHIPPED implementations.  The render helper
// builds an HTML string and touches no DOM.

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

/** The `overall` block of spec §4.3 / mockup C (771 inbound, 724 answered, 47 open, p50 0.5, p90 4.3, 73 breaching). */
const MOCKUP_C = { inbound: 771, answered: 724, unanswered: 47, p50_hours: 0.5, p90_hours: 4.3, breaching: 73, breach_percent: 10.1 };

/** The four labels as shipped, in tile order (mockup C renders them upper-case via CSS). */
const LABELS = ["Inbound → first AI reply · P50", "P90", "Breaching 4h", "Replies on cap-locked threads"];

type Opts = { capLocked?: unknown[]; data?: unknown; days?: number };

/** Renders the tiles in a fresh vm context (slaUi is module state). `data` overrides the whole slaUi.data. */
function tiles(overall: unknown, breachHours: unknown = 4, opts: Opts = {}): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  const data = "data" in opts ? opts.data : { ok: true, cap_locked: opts.capLocked || [] };
  run(`slaUi.data = ${JSON.stringify(data)}`);
  if (opts.days !== undefined) run(`slaUi.days = ${opts.days}`);
  run(`globalThis.__o = ${JSON.stringify(overall)}; globalThis.__bh = ${JSON.stringify(breachHours)}`);
  return String(run("slaTilesHtml(__o, __bh)"));
}

type Tile = { bad: boolean; value: string; label: string; sub: string };

// Fix round 5 (F36, on purpose): only 'above target' is red, so the
// P90 sub-line may carry one <span class="sla-over">; compare its text.
const TILE_RE = /<div class="dl-tile sla-tile( sla-bad)?"><b>([^<]*)<\/b><span>([^<]*)<\/span><small>((?:[^<]|<\/?span[^>]*>)*)<\/small><\/div>/g;

/** Parses the wrapper into exactly four tiles and proves the wrapper holds nothing else. */
function parse(html: string): Tile[] {
  const matches = [...html.matchAll(TILE_RE)];
  expect(matches, "exactly four tiles").toHaveLength(4);
  expect(html, "wrapper = dl-tiles sla-tiles holding the four tiles and nothing else")
    .toBe('<div class="dl-tiles sla-tiles">' + matches.map((m) => m[0]).join("") + "</div>");
  return matches.map((m) => ({ bad: m[1] === " sla-bad", value: m[2], label: m[3], sub: m[4].replace(/<[^>]+>/g, "") }));
}

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/Infinity/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/null/);
};

describe("SLA-UI-004 Four tiles: labels, values and sub-lines verbatim; above/within target; percent of answered without NaN", () => {
  it("SLA-UI-004 mockup C / spec 4.3 body: four tiles in order with labels, values and sub-lines verbatim", () => {
    const html = tiles(MOCKUP_C, 4, { capLocked: [{ deal_id: 800218 }, { deal_id: 800231 }, { deal_id: 800244 }] });
    clean(html);
    expect(parse(html)).toEqual([
      { bad: false, value: "0.5h", label: "Inbound → first AI reply · P50", sub: "771 inbound replies, 724 answered" },
      { bad: true, value: "4.3h", label: "P90", sub: "target ≤ 4h · above target" },
      { bad: true, value: "73", label: "Breaching 4h", sub: "10.1% of answered · 47 still unanswered" },
      { bad: false, value: "3", label: "Replies on cap-locked threads", sub: "lower bound · see tab" },
    ]);
    // Two red tiles on this body: P90 (4.3 > 4) and Breaching (73 > 0). Nothing else carries sla-bad.
    expect(html.match(/sla-bad/g)).toHaveLength(2);
    // The arrow, middle dot and ≤ are raw Unicode in the markup -- esc() touches only & < > " ' -- and no
    // entity is emitted for a plain numeric body.
    expect(html).toContain("<span>Inbound → first AI reply · P50</span>");
    expect(html).toContain('<small>target ≤ 4h · <span class="sla-over">above target</span></small>'); // F36 (fix round 5)
    expect(html).not.toMatch(/&(#\d+|[a-z]+);/);
    // Exact byte-level pin of tile 1 and tile 4 markup (class, element order b/span/small).
    expect(html).toContain('<div class="dl-tile sla-tile"><b>0.5h</b><span>Inbound → first AI reply · P50</span><small>771 inbound replies, 724 answered</small></div>');
    expect(html).toContain('<div class="dl-tile sla-tile"><b>3</b><span>Replies on cap-locked threads</span><small>lower bound · see tab</small></div>');
    // NOTE (observation O1, README): mockup C prints "9.5% of answered" for this body, which is 73/771 (inbound)
    // to one decimal; the shipped code prints round(73/724 x 100) = "10%" per the brief's formula.
  });

  it("SLA-UI-004 labels and the fixed sub-line are the same strings for any body; only the numbers change", () => {
    const bodies: unknown[] = [
      MOCKUP_C,
      { inbound: 1, answered: 1, unanswered: 0, p50_hours: 0.1, p90_hours: 0.1, breaching: 0 },
      { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 },
      {},
      null,
    ];
    for (const body of bodies) {
      const t = parse(tiles(body));
      expect(t.map((x) => x.label)).toEqual(LABELS);
      expect(t[3].sub).toBe("lower bound · see tab");
      expect(t[0].sub).toMatch(/^\d+ inbound replies, \d+ answered$/);
      expect(t[1].sub).toMatch(/^target ≤ 4h · (above|within) target$/);
      expect(t[2].sub).toMatch(/^\d+(\.\d)?% of answered · \d+ still unanswered$/);
    }
  });

  it("SLA-UI-004 values: p50/p90 as 'N.Nh' with one decimal (EC-025); breach count, cap-locked count and sub-line counts as plain integers", () => {
    const t = parse(tiles({ inbound: 12345, answered: 9876, unanswered: 2469, p50_hours: 1.24, p90_hours: 1.26, breaching: 73, breach_percent: 0.7 }, 4, { capLocked: new Array(105).fill({ deal_id: 1 }) }));
    expect(t[0].value).toBe("1.2h");                                 // 1.24 -> 1.2
    expect(t[1].value).toBe("1.3h");                                 // 1.26 -> 1.3
    expect(t[0].sub).toBe("12345 inbound replies, 9876 answered");   // no thousands separators
    expect(t[2].value).toBe("73");
    expect(t[2].sub).toBe("0.7% of answered · 2469 still unanswered"); // F36: one decimal, round(73/9876*1000)/10
    expect(t[3].value).toBe("105");
    // Whole hours still carry the decimal; zero is "0.0h"; a numeric string is accepted; the "h" suffix is lower-case.
    const whole = parse(tiles({ inbound: 2, answered: 2, unanswered: 0, p50_hours: 12, p90_hours: 0, breaching: 0 }));
    expect([whole[0].value, whole[1].value]).toEqual(["12.0h", "0.0h"]);
    const str = parse(tiles({ inbound: 2, answered: 2, unanswered: 0, p50_hours: "0.51", p90_hours: "100.04", breaching: 0 }));
    expect([str[0].value, str[1].value]).toEqual(["0.5h", "100.0h"]);
    // A float breach count is displayed as given (the server sends integers); 12.0 is the integer 12.
    expect(parse(tiles({ answered: 24, breaching: 12.0 }))[2].value).toBe("12");
    // Value cells never carry the "h" on the counting tiles.
    expect(t[2].value).not.toMatch(/h$/);
    expect(t[3].value).not.toMatch(/h$/);
  });

  it("SLA-UI-004 P90 tile: 'above target' + sla-bad only on strict > breach_hours; exactly 4.0 is 'within target'; breach_hours in the sub-line", () => {
    const body = (p90: unknown) => ({ inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: p90, breaching: 0 });
    const p90 = (p: unknown, bh: unknown = 4) => { const t = parse(tiles(body(p), bh)); return { bad: t[1].bad, value: t[1].value, sub: t[1].sub, reds: (tiles(body(p), bh).match(/sla-bad/g) || []).length }; };
    expect(p90(4.0)).toEqual({ bad: false, value: "4.0h", sub: "target ≤ 4h · within target", reds: 0 });
    expect(p90(4.1)).toEqual({ bad: true, value: "4.1h", sub: "target ≤ 4h · above target", reds: 1 });
    expect(p90(3.9)).toEqual({ bad: false, value: "3.9h", sub: "target ≤ 4h · within target", reds: 0 });
    expect(p90(0)).toEqual({ bad: false, value: "0.0h", sub: "target ≤ 4h · within target", reds: 0 });
    expect(p90(null)).toEqual({ bad: false, value: "—", sub: "target ≤ 4h · within target", reds: 0 });
    // The threshold and the sub-line both come from the body's breach_hours, not a hard-coded 4.
    expect(p90(2.0, 2)).toEqual({ bad: false, value: "2.0h", sub: "target ≤ 2h · within target", reds: 0 });
    expect(p90(2.1, 2)).toEqual({ bad: true, value: "2.1h", sub: "target ≤ 2h · above target", reds: 1 });
    expect(p90(4.5, "4")).toEqual({ bad: true, value: "4.5h", sub: "target ≤ 4h · above target", reds: 1 });
    // The P50 tile has no target wording and is never red, whatever p50 is.
    const big = parse(tiles({ inbound: 10, answered: 9, unanswered: 1, p50_hours: 9.9, p90_hours: 9.9, breaching: 0 }));
    expect(big[0]).toEqual({ bad: false, value: "9.9h", label: "Inbound → first AI reply · P50", sub: "10 inbound replies, 9 answered" });
    expect(big[1].bad).toBe(true);
  });

  it("SLA-UI-004 null / missing percentiles render '—' (no NaN, no 'null'); p50 and p90 are independent", () => {
    let html = tiles({ inbound: 3, answered: 0, unanswered: 3, p50_hours: null, p90_hours: null, breaching: 0 });
    clean(html);
    let t = parse(html);
    expect([t[0].value, t[1].value]).toEqual(["—", "—"]);
    expect(t[1]).toMatchObject({ bad: false, sub: "target ≤ 4h · within target" });
    // Keys missing altogether (undefined) behave like null.
    html = tiles({ inbound: 3, answered: 0, unanswered: 3, breaching: 0 });
    clean(html);
    expect(parse(html).slice(0, 2).map((x) => x.value)).toEqual(["—", "—"]);
    // One null, one number.
    t = parse(tiles({ inbound: 5, answered: 4, unanswered: 1, p50_hours: null, p90_hours: 2.0, breaching: 0 }));
    expect([t[0].value, t[1].value, t[1].bad]).toEqual(["—", "2.0h", false]);
    t = parse(tiles({ inbound: 5, answered: 4, unanswered: 1, p50_hours: 0.4, p90_hours: null, breaching: 0 }));
    expect([t[0].value, t[1].value, t[1].bad, t[1].sub]).toEqual(["0.4h", "—", false, "target ≤ 4h · within target"]);
    // The dash is the shipped em dash (U+2014), the same glyph the lane table uses.
    expect(t[1].value).toBe("—");
  });

  it("SLA-UI-004 breach tile (F36: one decimal; F28: the server breach_percent, capped at 100, never recomputed); null → 0% (EC-022); no NaN/Infinity; red only when breaching > 0", () => {
    const cases: [number, number, string][] = [
      [73, 724, "10.1"], [1, 8, "12.5"], [1, 3, "33.3"], [2, 3, "66.7"], [0, 9, "0"], [5, 5, "100"],
      [7, 200, "3.5"], [1, 200, "0.5"], [1, 1000, "0.1"], [0, 0, "0"], [3, 0, "0"],
    ];
    for (const [breaching, answered, pct] of cases) {
      // F28: the percentage is the server's breach_percent (null when nothing is answered).
      const breach_percent = answered ? Number(pct) : null;
      const html = tiles({ inbound: answered + 2, answered, unanswered: 2, p50_hours: 0.5, p90_hours: 1.0, breaching, breach_percent });
      clean(html);
      const t = parse(html)[2];
      expect(t, `breaching ${breaching} / answered ${answered}`).toEqual({
        bad: breaching > 0, value: String(breaching), label: "Breaching 4h", sub: `${pct}% of answered · 2 still unanswered`,
      });
    }
    // EC-022 in full: every inbound is unanswered, three of them older than 4h. Tiles show "—" for the
    // percentiles, 3 breaching, "0% of answered", and the three still-unanswered -- never NaN or Infinity.
    const ec22 = tiles({ inbound: 3, answered: 0, unanswered: 3, p50_hours: null, p90_hours: null, breaching: 3, breach_percent: null });
    clean(ec22);
    expect(parse(ec22)).toEqual([
      { bad: false, value: "—", label: "Inbound → first AI reply · P50", sub: "3 inbound replies, 0 answered" },
      { bad: false, value: "—", label: "P90", sub: "target ≤ 4h · within target" },
      { bad: true, value: "3", label: "Breaching 4h", sub: "0% of answered · 3 still unanswered" },
      { bad: false, value: "0", label: "Replies on cap-locked threads", sub: "lower bound · see tab" },
    ]);
    // breaching 0 -> black; breaching missing -> "0", "0% … 0 still unanswered", black; unanswered missing -> 0.
    expect(parse(tiles({ inbound: 9, answered: 9, unanswered: 0, p50_hours: 0.5, p90_hours: 1, breaching: 0 }))[2])
      .toEqual({ bad: false, value: "0", label: "Breaching 4h", sub: "0% of answered · 0 still unanswered" });
    expect(parse(tiles({ inbound: 9, answered: 9, p50_hours: 0.5, p90_hours: 1 }))[2])
      .toEqual({ bad: false, value: "0", label: "Breaching 4h", sub: "0% of answered · 0 still unanswered" });
    // Only the breach tile goes red for breaching > 0 -- the P50 and cap-locked tiles never do.
    const red = tiles({ inbound: 9, answered: 9, unanswered: 0, p50_hours: 0.5, p90_hours: 1, breaching: 4 });
    expect(parse(red).map((x) => x.bad)).toEqual([false, false, true, false]);
    // F28 (fixed): breaching counts answered-late PLUS unanswered-old deals while the denominator
    // is answered only, so a local ratio printed 125% here. The tile now shows the server's breach_percent,
    // capped at 100, and never recomputes it (a server value that disagrees with breaching/answered wins).
    const f28 = tiles({ inbound: 9, answered: 4, unanswered: 5, p50_hours: 5.0, p90_hours: 6.0, breaching: 5, breach_percent: 100 });
    clean(f28);
    expect(parse(f28)[2].sub).toBe("100% of answered · 5 still unanswered");
    const server = tiles({ inbound: 9, answered: 9, unanswered: 0, p50_hours: 0.5, p90_hours: 1, breaching: 1, breach_percent: 42.5 });
    expect(parse(server)[2].sub).toBe("42.5% of answered · 0 still unanswered");
  });

  it("SLA-UI-004 cap-locked tile counts slaUi.data.cap_locked (lower bound), not the overall block; null data → 0; never red", () => {
    const cap = (opts: Opts, overall: unknown = MOCKUP_C) => parse(tiles(overall, 4, opts))[3];
    expect(cap({ capLocked: [] })).toEqual({ bad: false, value: "0", label: "Replies on cap-locked threads", sub: "lower bound · see tab" });
    expect(cap({ capLocked: [{ deal_id: 1 }, { deal_id: 2 }, { deal_id: 3 }] }).value).toBe("3");
    expect(cap({ capLocked: new Array(100).fill({ deal_id: 1 }) })).toMatchObject({ bad: false, value: "100" });
    // The page has no data yet (slaUi.data null) or the body lacks cap_locked -> 0, no crash, no NaN.
    const noData = tiles(MOCKUP_C, 4, { data: null });
    clean(noData);
    expect(parse(noData)[3].value).toBe("0");
    const noKey = tiles(MOCKUP_C, 4, { data: { ok: true } });
    clean(noKey);
    expect(parse(noKey)[3].value).toBe("0");
    // A cap_locked field inside `overall` is ignored -- the count is the list behind the Cap-locked tab.
    expect(cap({ capLocked: [{ deal_id: 1 }] }, { ...MOCKUP_C, cap_locked: new Array(99).fill(1) }).value).toBe("1");
    // The tile is never red, however long the list, and never carries the P90/breach wording.
    const long = cap({ capLocked: new Array(100).fill({ deal_id: 1 }) });
    expect(long.bad).toBe(false);
    expect(long.sub).not.toMatch(/target|answered/);
  });

  it("SLA-UI-004 null / undefined / empty overall renders dashes and zeros, identically, with no NaN", () => {
    const expected = [
      { bad: false, value: "—", label: "Inbound → first AI reply · P50", sub: "0 inbound replies, 0 answered" },
      { bad: false, value: "—", label: "P90", sub: "target ≤ 4h · within target" },
      { bad: false, value: "0", label: "Breaching 4h", sub: "0% of answered · 0 still unanswered" },
      { bad: false, value: "0", label: "Replies on cap-locked threads", sub: "lower bound · see tab" },
    ];
    const outputs = [null, undefined, {}].map((o) => tiles(o));
    for (const html of outputs) {
      clean(html);
      expect(parse(html)).toEqual(expected);
      expect(html).not.toMatch(/sla-bad/);
    }
    expect(new Set(outputs).size).toBe(1);
  });

  it("SLA-UI-004 the tiles carry no 7/14-day wording; the output is byte-identical for days 7 and 14", () => {
    const seven = tiles(MOCKUP_C, 4, { days: 7, capLocked: [{ deal_id: 1 }] });
    const fourteen = tiles(MOCKUP_C, 4, { days: 14, capLocked: [{ deal_id: 1 }] });
    expect(seven).toBe(fourteen);
    expect(seven).not.toMatch(/\b(7|14) days\b|LAST \d+ DAYS|\bdays?\b|window/i);
    // The window lives in the page head (7 days / 14 days segment) and the lane panel ("LAST N DAYS"), not here.
  });

  it("SLA-UI-004 every tile string goes through esc(): hostile breach_hours, counts and percentile strings render inert", () => {
    const hostile = {
      inbound: '<img src=x onerror=alert(1)>', answered: 9, unanswered: '"><script>x</script>',
      p50_hours: "<b>1</b>", p90_hours: "'7'", breaching: 2, breach_percent: 22.2,
    };
    const html = tiles(hostile, '4"><u>pwn</u>');
    const t = parse(html);
    // Non-numeric percentile strings are not finite -> "—"; nothing from them reaches the markup.
    expect([t[0].value, t[1].value]).toEqual(["—", "—"]);
    expect(t[0].sub).toBe("&lt;img src=x onerror=alert(1)&gt; inbound replies, 9 answered");
    // Number('4"><u>…') is NaN, so 2 > NaN is false: "within target"; the raw string is escaped in the sub-line.
    expect(t[1].sub).toBe("target ≤ 4&quot;&gt;&lt;u&gt;pwn&lt;/u&gt;h · within target");
    expect(t[1].bad).toBe(false);
    expect(t[2].sub).toBe("22.2% of answered · &quot;&gt;&lt;script&gt;x&lt;/script&gt; still unanswered");
    // No injected element survives; the only <b> tags are the four value cells.
    expect(html).not.toMatch(/<(img|script|u)\b/);
    expect(html.match(/<b>/g)).toHaveLength(4);
    // The attack strings survive only as inert text: no `onerror=` inside a tag, no live </script>.
    expect(html).not.toMatch(/<[^>]*onerror=|<\/script>/);
    expect(html).toContain("onerror=alert(1)&gt;");
    // A hostile value in the breach count itself is escaped too (the server sends integers; pct is then
    // non-numeric, which is recorded as observation O3 -- non-contract input).
    const count = tiles({ inbound: 9, answered: 9, unanswered: 0, p50_hours: 0.5, p90_hours: 1, breaching: "<s>5</s>" });
    expect(count).toContain("<b>&lt;s&gt;5&lt;/s&gt;</b>");
    expect(count).not.toMatch(/<s>/);
    // Hostile cap-locked rows cannot leak: only the array length is rendered.
    const capHtml = tiles(MOCKUP_C, 4, { capLocked: [{ deal_id: "<img src=x>" }] });
    expect(capHtml).not.toMatch(/<img/);
    expect(parse(capHtml)[3].value).toBe("1");
  });
});
