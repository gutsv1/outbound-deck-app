// SLA-UI-005 -- Lane table: headers, every lane incl. Unmapped, zero-row lane,
// footnote wording.  QA suite for TASK-005-141 (independent of the shipped
// sdrops.ui.test.ts).
//
// Matrix rows (test-coverage-reply-sla.md): IE-012 (per-lane table / bar),
// EC-013 (lane with zero rows -> zeros, p50/p90 "—"), EC-014 (Unmapped bucket
// always present, last).  Spec 4.3 / mockup C: caption "PER LANE · LAST N DAYS",
// eight columns, one row per lane, footnote under the table.
//
// SLA-UI-001 already pins the p90 colour rule and the bar width
// formula -- NOT repeated here.  This suite pins STRUCTURE and WORDING:
//
//   public/sla.js slaLaneTableHtml(lanes, breachHours), first version L51-64:
//   - !lanes || !lanes.length  -> slaEmpty("No lane metrics in this window.")
//   - one <tr> per lane, in the ARRAY ORDER the server sent (no re-sort)
//   - label cell: esc(l.label || l.lane || "Unmapped")
//   - counts: esc(l.inbound || 0), esc(l.answered || 0), esc(l.breaching || 0),
//     esc(l.unanswered || 0); p50/p90: slaHours() -> "N.Nh" or "—"
//   - caption: PER LANE · LAST <slaUi.days> DAYS / note: First inbound to first AI reply
//   - header: LANE INBOUND ANSWERED P50 P90 > 4H UNANSWERED P90 VS 4H TARGET
//   - footnote: Lane from the Pipedrive pipeline, else the bot report, else the
//     campaign name; otherwise unmapped.
//
// How the browser code runs: the agents.ui.test.ts / sdrops.ui.test.ts pattern.
// public/app.js and public/sla.js are plain scripts sharing one global scope,
// loaded into a node:vm context with a never-settling fetch so boot() parks.
// esc() and slaHours() are the SHIPPED implementations; no DOM.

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

/** The six active lanes exactly as migrations/0011 seeds sdr_lanes (sort_order 1..6). */
const SEED: [string, string][] = [
  ["westi", "Westi"], ["saleout", "Saleout"], ["salein", "Salein"], ["plqi", "plqi"], ["inlu", "Inlu"], ["bry", "Bry"],
];

/** A lane bucket the way GET /api/sla serves it (src/sla.ts SlaBucket). */
function lane(key: string, label: string, over: Partial<Lane> = {}): Lane {
  return {
    lane: key, label, inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: 1.5, breaching: 0,
    ...over,
  };
}

/** What computeSla() returns for `lanes`: the active lanes in sort_order, then Unmapped (src/sla.ts L87-91). */
function serverLanes(over: Record<string, Partial<Lane>> = {}): Lane[] {
  return [...SEED.map(([k, l]) => lane(k, l, over[k])), lane("unmapped", "Unmapped", over.unmapped)];
}

/** Renders the lane table with a fresh vm context (slaUi is module state). */
function table(lanes: unknown, breachHours: unknown = 4, days?: number): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  if (days !== undefined) run(`slaUi.days = ${days}`);
  run(`globalThis.__lanes = ${JSON.stringify(lanes)}; globalThis.__bh = ${JSON.stringify(breachHours)}`);
  return String(run("slaLaneTableHtml(__lanes, __bh)"));
}

const strip = (s: string) => s.replace(/<[^>]+>/g, "");

/** Splits the rendered <tbody> into one parsed row per lane: the 8 raw <td>s, their text, and the label. */
function rows(html: string): { tds: string[]; text: string[]; label: string }[] {
  expect(html.match(/<tbody>/g), "exactly one <tbody>").toHaveLength(1);
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  const trs = body.split("</tr>").filter((s) => s.includes("<tr>"));
  return trs.map((tr) => {
    const tds = [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map((m) => m[0]);
    expect(tds, "every lane row has exactly 8 cells (one per header)").toHaveLength(8);
    const labelCell = /^<td><span class="pill dl-lane">([^<]*)<\/span><\/td>$/.exec(tds[0]);
    expect(labelCell, "label cell is a single lane pill").not.toBeNull();
    return { tds, text: tds.map(strip), label: labelCell![1] };
  });
}

/** Every string the renderer could leak: NaN, undefined, null, [object. */
const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/null/);
  expect(html).not.toMatch(/Infinity/);
};

// -- Pinned wording (verbatim, byte for byte) ---------------------------------
const HEADER_ROW =
  "<thead><tr><th>LANE</th><th>INBOUND</th><th>ANSWERED</th><th>P50</th><th>P90</th><th>&gt; 4H</th><th>UNANSWERED</th><th>P90 VS 4H TARGET</th></tr></thead>";
const HEADERS = ["LANE", "INBOUND", "ANSWERED", "P50", "P90", "> 4H", "UNANSWERED", "P90 VS 4H TARGET"];
const CAPTION = (days: number) => `<div class="panel-label">PER LANE · LAST ${days} DAYS</div>`;
const NOTE = '<div class="panel-note">First inbound to first AI reply</div>';
const FOOTNOTE =
  '<div class="sla-footnote">Lane from the Pipedrive pipeline, else the bot report, else the campaign name; otherwise unmapped.</div>';
const EMPTY =
  '<div class="empty-sm"><strong>No lane metrics in this window.</strong><span>Try another window or return after the note indexer has caught up.</span></div>';

describe("SLA-UI-005 Lane table: headers, every lane incl. Unmapped, zero-row lane, footnote wording", () => {
  it("SLA-UI-005 header row: eight <th> in the pinned order and wording, exactly once, before the body", () => {
    const html = table(serverLanes(), 4, 14);
    clean(html);
    expect(html).toContain(HEADER_ROW);
    expect(html.match(/<thead>/g)).toHaveLength(1);
    expect(html.match(/<th>/g), "exactly eight header cells").toHaveLength(8);
    // Decoded header texts, in order (the > is HTML-escaped in the source, renders as "> 4H").
    const ths = [...html.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1].replace(/&gt;/g, ">"));
    expect(ths).toEqual(HEADERS);
    expect(html.indexOf("<thead>")).toBeLessThan(html.indexOf("<tbody>"));
    // The table is one element with the SLA classes, inside the scroll wrapper, inside the lane panel.
    expect(html.match(/<table class="tbl sla-table">/g)).toHaveLength(1);
    expect(html.startsWith('<div class="panel sla-lane-panel"><div class="panel-head">')).toBe(true);
    expect(html).toContain('<div class="table-scroll"><table class="tbl sla-table">' + HEADER_ROW + "<tbody>");
    expect(html.endsWith("</tbody></table></div>" + FOOTNOTE + "</div>")).toBe(true);
    // Every data row has as many cells as the header has columns.
    for (const r of rows(html)) expect(r.tds).toHaveLength(HEADERS.length);
  });

  it("SLA-UI-005 caption 'PER LANE · LAST N DAYS' follows the selected window (14 default, 7) and carries the note", () => {
    const def = table(serverLanes());                 // slaUi.days default = 14
    expect(def).toContain(CAPTION(14));
    expect(def).toContain('<div class="panel-head"><div>' + CAPTION(14) + NOTE + "</div></div>");
    expect(def.match(/PER LANE/g), "caption appears once").toHaveLength(1);
    const seven = table(serverLanes(), 4, 7);
    expect(seven).toContain(CAPTION(7));
    expect(seven).not.toContain("LAST 14 DAYS");
    expect(seven).toContain(NOTE);
    const fourteen = table(serverLanes(), 4, 14);
    expect(fourteen).toContain(CAPTION(14));
    expect(fourteen).not.toContain("LAST 7 DAYS");
    // The caption is the only place the window appears in the table, and the rest of the panel is window-independent.
    expect(seven.replace(CAPTION(7), "")).toBe(fourteen.replace(CAPTION(14), ""));
  });

  it("SLA-UI-005 every lane the server sends renders, in server order, with its own label; Unmapped is last", () => {
    const body = serverLanes({
      westi: { inbound: 412, answered: 391, unanswered: 21, p50_hours: 0.4, p90_hours: 3.9, breaching: 31 },
      saleout: { inbound: 84, answered: 79, unanswered: 5, p50_hours: 0.6, p90_hours: 4.6, breaching: 12 },
      salein: { inbound: 23, answered: 22, unanswered: 1, p50_hours: 0.5, p90_hours: 2.8, breaching: 1 },
      plqi: { inbound: 131, answered: 122, unanswered: 9, p50_hours: 0.5, p90_hours: 4.3, breaching: 10 },
      inlu: { inbound: 44, answered: 41, unanswered: 3, p50_hours: 0.5, p90_hours: 4.1, breaching: 6 },
      bry: { inbound: 58, answered: 54, unanswered: 4, p50_hours: 0.7, p90_hours: 4.4, breaching: 9 },
      unmapped: { inbound: 19, answered: 15, unanswered: 4, p50_hours: 0.9, p90_hours: 6.2, breaching: 4 },
    });
    const html = table(body, 4, 14);
    clean(html);
    const r = rows(html);
    expect(r).toHaveLength(7);
    expect(html.match(/<tr>/g), "1 header row + 7 lane rows, nothing else").toHaveLength(8);
    // Labels come from the bucket's label (sdr_lanes.label), not from the key: "plqi" stays lowercase, "Westi" capitalised.
    expect(r.map((x) => x.label)).toEqual(["Westi", "Saleout", "Salein", "plqi", "Inlu", "Bry", "Unmapped"]);
    expect(r[r.length - 1].label).toBe("Unmapped");
    expect(html.match(/>Unmapped</g), "Unmapped appears exactly once").toHaveLength(1);
    // Each row's cells carry that lane's numbers, column by column (LANE, INBOUND, ANSWERED, P50, P90, > 4H, UNANSWERED).
    expect(r.map((x) => x.text.slice(0, 7))).toEqual([
      ["Westi", "412", "391", "0.4h", "3.9h", "31", "21"],
      ["Saleout", "84", "79", "0.6h", "4.6h", "12", "5"],
      ["Salein", "23", "22", "0.5h", "2.8h", "1", "1"],
      ["plqi", "131", "122", "0.5h", "4.3h", "10", "9"],
      ["Inlu", "44", "41", "0.5h", "4.1h", "6", "3"],
      ["Bry", "58", "54", "0.7h", "4.4h", "9", "4"],
      ["Unmapped", "19", "15", "0.9h", "6.2h", "4", "4"],
    ]);
    // Last column is the bar only (no text).
    for (const x of r) expect(x.text[7]).toBe("");
    // No overall / total row is injected (overall lives in the tiles, mockup C / spec 4.3).
    expect(html).not.toMatch(/Overall|Total|TOTAL/);
  });

  it("SLA-UI-005 the renderer does not re-sort: array order is row order (shuffled, Unmapped-first, duplicates, one lane)", () => {
    const body = serverLanes();
    const shuffled = [body[6], body[3], body[0], body[5]];
    expect(rows(table(shuffled)).map((x) => x.label)).toEqual(["Unmapped", "plqi", "Westi", "Bry"]);
    const reversed = [...body].reverse();
    expect(rows(table(reversed)).map((x) => x.label)).toEqual(["Unmapped", "Bry", "Inlu", "plqi", "Salein", "Saleout", "Westi"]);
    // One lane only -> one row, still full chrome (caption, header, footnote).
    const one = table([body[6]]);
    expect(rows(one).map((x) => x.label)).toEqual(["Unmapped"]);
    expect(one).toContain(HEADER_ROW);
    expect(one).toContain(FOOTNOTE);
    expect(one.match(/<tr>/g)).toHaveLength(2);
    // Two lanes sharing a label (or a key) are two rows -- the renderer never merges or deduplicates.
    const dup = rows(table([lane("a", "Same"), lane("b", "Same", { inbound: 3 }), lane("a", "Other")]));
    expect(dup.map((x) => x.label)).toEqual(["Same", "Same", "Other"]);
    expect(dup.map((x) => x.text[1])).toEqual(["10", "3", "10"]);
    const twoUnmapped = rows(table([lane("unmapped", "Unmapped"), lane("unmapped", "Unmapped")]));
    expect(twoUnmapped).toHaveLength(2);
    // Row count always equals lanes.length -- nothing dropped, nothing merged, nothing deduplicated.
    for (const n of [1, 2, 6, 7, 12]) {
      const many = Array.from({ length: n }, (_, i) => lane(`l${i}`, `Lane ${i}`));
      const got = rows(table(many));
      expect(got).toHaveLength(n);
      expect(got.map((x) => x.label)).toEqual(many.map((x) => x.label));
    }
  });

  it("SLA-UI-005 a zero-row lane renders 0 / 0 / — / — / 0 / 0 with an empty bar, no NaN, and stays in its place", () => {
    // EC-013: salein absent from the rollup -> bucket present with zeros, p50/p90 null.
    const body = serverLanes({
      salein: { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 },
      unmapped: { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 },
    });
    const html = table(body, 4, 14);
    clean(html);
    const r = rows(html);
    expect(r).toHaveLength(7);
    expect(r[2].text.slice(0, 7)).toEqual(["Salein", "0", "0", "—", "—", "0", "0"]);
    // EC-014: Unmapped bucket at zero is still present, still last.
    expect(r[6].text.slice(0, 7)).toEqual(["Unmapped", "0", "0", "—", "—", "0", "0"]);
    // The zero cells are literal "0" text, not blank cells and not dashes.
    expect(r[2].tds[1]).toBe("<td>0</td>");
    expect(r[2].tds[2]).toBe("<td>0</td>");
    expect(r[2].tds[5]).toBe("<td>0</td>");
    expect(r[2].tds[6]).toBe("<td>0</td>");
    // p50 / p90 null -> the em dash, and the p90 cell is not flagged.
    expect(r[2].tds[3]).toBe("<td>—</td>");
    expect(r[2].tds[4]).toBe('<td class="">—</td>');
    // Empty bar for a lane with no latency.
    expect(r[2].tds[7]).toBe('<td><div class="sla-bar"><i style="width:0%"></i></div></td>');
    // Neighbours are unaffected by the zero lane.
    expect(r[1].text.slice(0, 7)).toEqual(["Saleout", "10", "9", "0.5h", "1.5h", "0", "1"]);
    expect(r[3].text.slice(0, 7)).toEqual(["plqi", "10", "9", "0.5h", "1.5h", "0", "1"]);
    // Entire table of zero lanes (the S0-empty index still returns every bucket) -> seven rows of zeros, no NaN.
    const allZero = serverLanes(Object.fromEntries(
      [...SEED.map(([k]) => k), "unmapped"].map((k) => [k, { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 }]),
    ));
    const z = table(allZero);
    clean(z);
    const zr = rows(z);
    expect(zr).toHaveLength(7);
    for (const x of zr) expect(x.text.slice(1, 7)).toEqual(["0", "0", "—", "—", "0", "0"]);
    expect(zr.map((x) => x.label)).toEqual(["Westi", "Saleout", "Salein", "plqi", "Inlu", "Bry", "Unmapped"]);
    expect(z).toContain(FOOTNOTE);
  });

  it("SLA-UI-005 lane labels are HTML-escaped; label falls back to the lane key, then to 'Unmapped'", () => {
    const html = table([
      lane("evil", '<img src=x onerror=alert(1)>&"Quote" \'single\''),
      lane("amp", "R&D <Lane>"),
      { ...lane("keyonly", "x"), label: undefined as unknown as string },
      { ...lane("empty", "x"), label: "" },
      { ...lane("x", "x"), lane: null as unknown as string, label: null as unknown as string },
    ]);
    clean(html);
    expect(html).not.toMatch(/<img/);
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    // The hostile text survives only as escaped text inside the pill span (no raw < > " ' reach the markup).
    expect(html).not.toMatch(/onerror=alert\(1\)>/);
    expect(html.match(/onerror=alert\(1\)&gt;/g)).toHaveLength(1);
    const r = rows(html);
    expect(r[0].label).toBe("&lt;img src=x onerror=alert(1)&gt;&amp;&quot;Quote&quot; &#39;single&#39;");
    expect(r[1].label).toBe("R&amp;D &lt;Lane&gt;");
    expect(r[2].label).toBe("keyonly");
    expect(r[3].label).toBe("empty");
    expect(r[4].label).toBe("Unmapped");
    // The pill markup survives a hostile label intact (no attribute or tag injection).
    expect(r[0].tds[0]).toBe('<td><span class="pill dl-lane">&lt;img src=x onerror=alert(1)&gt;&amp;&quot;Quote&quot; &#39;single&#39;</span></td>');
    expect(html.match(/<span class="pill dl-lane">/g)).toHaveLength(5);
  });

  it("SLA-UI-005 footnote / legend wording verbatim, exactly once, after the table, inside the panel", () => {
    const html = table(serverLanes());
    expect(html).toContain(FOOTNOTE);
    expect(html.match(/sla-footnote/g), "one footnote").toHaveLength(1);
    const foot = /<div class="sla-footnote">([^<]*)<\/div>/.exec(html);
    expect(foot).not.toBeNull();
    expect(foot![1]).toBe("Lane from the Pipedrive pipeline, else the bot report, else the campaign name; otherwise unmapped.");
    // Pipeline-first precedence (clarifications decision 1, acnotes laneForNote: pipeline > bot > campaign > unmapped).
    const words = foot![1];
    expect(words.indexOf("Pipedrive pipeline")).toBeLessThan(words.indexOf("bot report"));
    expect(words.indexOf("bot report")).toBeLessThan(words.indexOf("campaign name"));
    expect(words.indexOf("campaign name")).toBeLessThan(words.indexOf("unmapped"));
    // Position: after </table></div>, as the last child of the panel.
    expect(html.indexOf("</table>")).toBeLessThan(html.indexOf('<div class="sla-footnote">'));
    expect(html.endsWith(FOOTNOTE + "</div>")).toBe(true);
    // Same wording regardless of window, lane count, or breach_hours.
    expect(table(serverLanes(), 4, 7)).toContain(FOOTNOTE);
    expect(table([serverLanes()[0]], 2)).toContain(FOOTNOTE);
  });

  it("SLA-UI-005 empty lanes[] (and missing lanes) -> the empty-state block verbatim; no table, no header, no footnote", () => {
    for (const empty of [[], null, undefined]) {
      const e = table(empty, 4, 14);
      expect(e).toBe(EMPTY);
      expect(e).not.toContain("<table");
      expect(e).not.toContain("<th>");
      expect(e).not.toContain("PER LANE");
      expect(e).not.toContain("sla-footnote");
      clean(e);
    }
    expect(table([], 4, 7)).toBe(EMPTY);
    // A non-empty array never shows the empty state, even when every lane is at zero.
    const zero = table([lane("unmapped", "Unmapped", { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 })]);
    expect(zero).not.toContain("empty-sm");
    expect(zero).toContain("<table");
  });

  it("SLA-UI-005 no 'undefined' / 'null' / 'NaN' anywhere for server-shaped bodies, zero lanes, and sparse buckets", () => {
    clean(table(serverLanes(), 4, 14));
    clean(table(serverLanes(), 4, 7));
    // Sparse bucket: only lane + label present (every count missing) -> zeros and dashes, never "undefined".
    const sparse = table([{ lane: "unmapped", label: "Unmapped" }, { lane: "westi" }]);
    clean(sparse);
    const r = rows(sparse);
    expect(r[0].text.slice(0, 7)).toEqual(["Unmapped", "0", "0", "—", "—", "0", "0"]);
    expect(r[1].text.slice(0, 7)).toEqual(["westi", "0", "0", "—", "—", "0", "0"]);
    // A bucket whose nulls are explicit (the API's JSON for a lane with no answered deals).
    const nulls = table([{ lane: "bry", label: "Bry", inbound: 3, answered: 0, unanswered: 3, p50_hours: null, p90_hours: null, breaching: 2 }]);
    clean(nulls);
    expect(rows(nulls)[0].text.slice(0, 7)).toEqual(["Bry", "3", "0", "—", "—", "2", "3"]);
  });
});
