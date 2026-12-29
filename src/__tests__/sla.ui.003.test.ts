// SLA-UI-003 -- Unanswered breach rows show "open Nh" instead of a latency.
// QA suite for TASK-005-139 (independent of any shipped suite).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// public/sla.js slaBreachRowsHtml(rows), LATENCY cell (L69):
//   esc(r.first_reply_at ? slaHours(r.latency_hours) : "open " + slaHours(r.open_hours))
// slaHours(v) (L21-23):
//   null/undefined/non-finite -> "—", else Number(v).toFixed(1) + "h"
//
// So the branch is decided by first_reply_at (spec 4.3: unanswered rows carry
// first_reply_at:null, latency_hours:null and an extra open_hours; answered
// rows carry latency_hours and no open_hours -- SLA-U-011 pinned 7 vs 8 keys).
// Unanswered -> "open N.Nh" (lowercase "open", one space, one decimal, bare
// "h" suffix); answered -> "N.Nh".  FIRST REPLY and REPLY EXCERPT are "—" on
// an unanswered row.  The renderer keeps the API's order (unanswered first by
// age, then answered by latency desc -- the server sorts, the SPA does not).
// Deal id is a token-free link to pipedrive_url with target=_blank
// rel=noreferrer; head / lane / url go through the shipped esc().
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern (same harness as the
// SLA-UI-001 QA suite): public/app.js and public/sla.js are loaded into one
// node:vm context with a never-settling fetch so boot() parks.  esc(),
// formatDateTime(), slaHours() are the SHIPPED implementations.  No DOM.

import fs from "node:fs";
import vm from "node:vm";

// Fix round 5 (F70, on purpose): mockup D's ringed info icon leads the banner
// and excerpt/head text sits in a 2-line .sla-clamp span inside its cell.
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

/** Spec 4.3 answered breach row -- exactly the 7 keys GET /api/sla serves. */
type Answered = {
  deal_id: number; lane: string; inbound_at: string; first_reply_at: string;
  latency_hours: number; reply_head: string | null; pipedrive_url: string;
};
/** Spec 4.3 unanswered breach row -- the 8-key shape (open_hours, latency_hours null). */
type Unanswered = {
  deal_id: number; lane: string; inbound_at: string; first_reply_at: null;
  latency_hours: null; open_hours: number; reply_head: null; pipedrive_url: string;
};
const URL_OF = (id: number) => `https://example-co.pipedrive.com/deal/${id}`;

function answered(id: number, latency: number, over: Partial<Answered> = {}): Answered {
  return {
    deal_id: id, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-03T18:05:00Z",
    latency_hours: latency, reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied…",
    pipedrive_url: URL_OF(id), ...over,
  };
}
function unanswered(id: number, open: number, over: Partial<Unanswered> = {}): Unanswered {
  return {
    deal_id: id, lane: "plqi", inbound_at: "2026-10-02T05:00:00Z", first_reply_at: null,
    latency_hours: null, open_hours: open, reply_head: null, pipedrive_url: URL_OF(id), ...over,
  };
}

type Ctx = { run: (expr: string) => unknown; html: string };

/** Renders the breach table in a fresh vm context (slaUi is module state). */
function render(rows: unknown): Ctx {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`globalThis.__rows = ${JSON.stringify(rows)}`);
  return { run, html: String(run("slaBreachRowsHtml(__rows)")) };
}

type Row = { tds: string[]; deal: string; lane: string; inbound: string; reply: string; latency: string; latencyClass: string; head: string };

/** Splits the rendered <tbody> into one parsed row per breach. */
function rows(html: string): Row[] {
  expect(html, "a table is rendered").toContain("<tbody>");
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  const trs = body.split("</tr>").filter((s) => s.includes("<tr>"));
  return trs.map((tr) => {
    const tds = [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map((m) => m[0]);
    expect(tds, "six cells per breach row").toHaveLength(6);
    const text = (td: string) => td.replace(/<[^>]+>/g, "");
    const lat = /^<td class="([^"]*)">([\s\S]*)<\/td>$/.exec(tds[4]);
    expect(lat, "LATENCY cell carries a class attribute").not.toBeNull();
    return {
      tds, deal: text(tds[0]), lane: text(tds[1]), inbound: text(tds[2]), reply: text(tds[3]),
      latency: lat![2], latencyClass: lat![1], head: text(tds[5]),
    };
  });
}

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/null/);
  expect(html).not.toMatch(/Infinity/);
};

const OPEN_RE = /^open \d+\.\dh$/;      // "open 9.7h": lowercase, one space, one decimal, bare h
const LATENCY_RE = /^\d+\.\dh$/;        // "59.9h"

describe("SLA-UI-003 Unanswered breach rows show 'open Nh' instead of a latency", () => {
  it("SLA-UI-003 spec 4.3 unanswered row (801609, open 9.7): LATENCY is exactly 'open 9.7h', FIRST REPLY and REPLY EXCERPT are dashes", () => {
    const { html } = render([unanswered(801609, 9.7)]);
    clean(html);
    const r = rows(html);
    expect(r).toHaveLength(1);
    expect(r[0].latency).toBe("open 9.7h");
    expect(r[0].latency).toMatch(OPEN_RE);
    expect(r[0].latencyClass).toBe("sla-latency");
    expect(r[0].tds[4]).toBe('<td class="sla-latency">open 9.7h</td>');
    // No latency is shown anywhere in the row: the only "h" value is the open one.
    expect(r[0].tds.join("").match(/\d\.\dh/g)).toEqual(["9.7h"]);
    expect(r[0].tds.join("")).not.toMatch(/>9\.7h</); // never a bare "9.7h" cell without the "open " prefix
    // Reply column (FIRST REPLY) and excerpt are the neutral dash, never "null".
    expect(r[0].tds[3]).toBe("<td>—</td>");
    expect(r[0].tds[5]).toBe('<td class="sla-excerpt"><span class="sla-clamp">—</span></td>'); // F53: excerpt cells wrap
    expect(r[0].reply).toBe("—");
    expect(r[0].head).toBe("—");
    // Inbound is rendered (not a dash), lane is the API key, deal is the id.
    expect(r[0].inbound).not.toBe("—");
    expect(r[0].inbound.length).toBeGreaterThan(0);
    expect(r[0].lane).toBe("plqi");
    expect(r[0].deal).toBe("801609");
  });

  it("SLA-UI-003 'open Nh' copy/format: one decimal via 0.1h rounding, bare 'h', lowercase 'open', no day switch", () => {
    const cases: [number, string][] = [
      [9.7, "open 9.7h"], [9, "open 9.0h"], [9.0, "open 9.0h"], [4.1, "open 4.1h"],
      [4.26, "open 4.3h"], [4.24, "open 4.2h"], [9.96, "open 10.0h"], [0.04, "open 0.0h"],
      [23.9, "open 23.9h"], [24, "open 24.0h"], [90.6, "open 90.6h"], [200, "open 200.0h"],
      [336.5, "open 336.5h"],
    ];
    const { html } = render(cases.map(([h], i) => unanswered(9000 + i, h)));
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.latency)).toEqual(cases.map(([, s]) => s));
    for (const x of r) {
      expect(x.latency).toMatch(OPEN_RE);
      expect(x.latency).not.toMatch(/d$|days|hours|hrs|Open|OPEN| h$/);
      expect(x.latencyClass).toBe("sla-latency");
      expect(x.reply).toBe("—");
      expect(x.head).toBe("—");
    }
    // open_hours arriving as a numeric string still formats (defensive; the API sends a number).
    const str = rows(render([{ ...unanswered(9100, 0), open_hours: "9.7" as unknown as number }]).html);
    expect(str[0].latency).toBe("open 9.7h");
  });

  it("SLA-UI-003 spec 4.3 answered row (801466, 59.9h): LATENCY is 'N.Nh' without 'open', FIRST REPLY is a timestamp, REPLY EXCERPT is the head", () => {
    const { run, html } = render([answered(801466, 59.9)]);
    clean(html);
    const r = rows(html);
    expect(r).toHaveLength(1);
    expect(r[0].latency).toBe("59.9h");
    expect(r[0].latency).toMatch(LATENCY_RE);
    expect(r[0].latency).not.toMatch(/open/);
    expect(r[0].latencyClass).toBe("sla-latency");
    expect(r[0].tds[4]).toBe('<td class="sla-latency">59.9h</td>');
    // FIRST REPLY shows the shipped formatDateTime() of first_reply_at (format itself is SLA-UI-012's).
    const expectedReply = String(run(`formatUtc("2026-10-03T18:05:00Z")`));
    expect(expectedReply).not.toBe("null");
    expect(r[0].reply).toBe(expectedReply);
    expect(r[0].reply).not.toBe("—");
    const expectedInbound = String(run(`formatUtc("2026-10-01T06:12:00Z")`));
    expect(r[0].inbound).toBe(expectedInbound);
    // REPLY EXCERPT is the head, escaped (the ellipsis is a literal U+2026, not an entity).
    expect(r[0].tds[5]).toBe('<td class="sla-excerpt"><span class="sla-clamp">Scenario E (r331-P1-B6): Recent contact. Prospect replied…</span></td>');
    expect(r[0].head).not.toBe("—");
    expect(r[0].lane).toBe("westi");
    expect(r[0].deal).toBe("801466");
    // Format pins on the answered side too.
    const more = rows(render([answered(1, 4.1), answered(2, 6), answered(3, 4.26), answered(4, 100.25 + 0.001)]).html);
    expect(more.map((x) => x.latency)).toEqual(["4.1h", "6.0h", "4.3h", "100.3h"]);
  });

  it("SLA-UI-003 mixed list keeps the API order (unanswered first, then answered by latency desc); the renderer never re-sorts", () => {
    // The matrix's 14-day S1 expectation: 9005 open 9.0h first, then 9004 6.0h, 9007 5.0h.
    const api = [
      unanswered(9005, 9.0),
      answered(9004, 6.0, { lane: "westi" }),
      answered(9007, 5.0, { lane: "unmapped", reply_head: "FU#2 sent. Prospect replied with availability…" }),
    ];
    const { html } = render(api);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.deal)).toEqual(["9005", "9004", "9007"]);
    expect(r.map((x) => x.latency)).toEqual(["open 9.0h", "6.0h", "5.0h"]);
    expect(r.map((x) => x.reply === "—")).toEqual([true, false, false]);
    expect(r.map((x) => x.head === "—")).toEqual([true, false, false]);
    expect(r.map((x) => x.lane)).toEqual(["plqi", "westi", "unmapped"]);
    // Exactly one "open " cell, and it is the first row.
    expect(html.match(/>open /g)).toHaveLength(1);
    expect(html.indexOf(">open ")).toBeLessThan(html.indexOf(">6.0h<"));
    // Two unanswered of different ages, interleaved with answered rows: order is the input order, byte for byte.
    const shuffled = [answered(1, 5.0), unanswered(2, 30.0), answered(3, 80.0), unanswered(4, 9.0)];
    const s = rows(render(shuffled).html);
    expect(s.map((x) => x.deal)).toEqual(["1", "2", "3", "4"]);
    expect(s.map((x) => x.latency)).toEqual(["5.0h", "open 30.0h", "80.0h", "open 9.0h"]);
    // Row count equals input length -- the SPA applies no cap of its own (server caps at 200).
    const twoHundred = Array.from({ length: 200 }, (_, i) => (i < 3 ? unanswered(i, 50 - i) : answered(i, 200 - i)));
    const big = render(twoHundred).html;
    expect(big.match(/<tr>/g)).toHaveLength(201); // 1 header + 200
    expect(big.match(/>open /g)).toHaveLength(3);
  });

  it("SLA-UI-003 null/undefined open_hours or latency never prints 'undefined' / 'NaN' / 'null'", () => {
    const bad = [
      { ...unanswered(1, 9.7), open_hours: null as unknown as number },             // open_hours null
      (() => { const { open_hours: _o, ...rest } = unanswered(2, 9.7); return rest; })(), // open_hours missing (7-key but unanswered)
      { ...answered(3, 5.0), latency_hours: null as unknown as number },             // answered, latency null
      (() => { const { latency_hours: _l, ...rest } = answered(4, 5.0); return rest; })(), // answered, latency missing
      { ...unanswered(5, 9.7), open_hours: "abc" as unknown as number },             // non-numeric string
      { ...unanswered(6, 9.7), open_hours: NaN },                                    // NaN (JSON-stringifies to null)
      { ...answered(7, 5.0), reply_head: null },                                     // answered with a null head
      { ...answered(8, 5.0), reply_head: "" },                                       // answered with an empty head
      { ...answered(9, 5.0), lane: null as unknown as string },                      // null lane
      { ...answered(10, 5.0), lane: undefined as unknown as string },                // missing lane
    ];
    const { html } = render(bad);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.latency)).toEqual([
      "open —", "open —", "—", "—", "open —", "open —", "5.0h", "5.0h", "5.0h", "5.0h",
    ]);
    // Unanswered rows still read as open even without a usable age; answered rows show a bare dash.
    for (const x of r.slice(0, 2)) { expect(x.reply).toBe("—"); expect(x.head).toBe("—"); }
    expect(r[6].head).toBe("—");
    expect(r[7].head).toBe("—");
    // Lane fallback is the literal key "unmapped" (never "null"/"undefined").
    expect(r[8].lane).toBe("unmapped");
    expect(r[9].lane).toBe("unmapped");
    // Every cell is free of leaked literals.
    for (const x of r) for (const td of x.tds) expect(td).not.toMatch(/undefined|NaN|null|Infinity/);
  });

  it("SLA-UI-003 deal link: token-free href = pipedrive_url, text = deal_id, target=_blank rel=noreferrer; no url -> plain id", () => {
    const { html } = render([unanswered(801609, 9.7), answered(801466, 59.9)]);
    const links = [...html.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({ attrs: m[1], text: m[2] }));
    expect(links).toHaveLength(2);
    expect(links[0]).toEqual({ attrs: 'class="dl-deal" href="https://example-co.pipedrive.com/deal/801609" target="_blank" rel="noreferrer"', text: "801609" });
    expect(links[1]).toEqual({ attrs: 'class="dl-deal" href="https://example-co.pipedrive.com/deal/801466" target="_blank" rel="noreferrer"', text: "801466" });
    for (const l of links) {
      expect(l.attrs).toContain('target="_blank"');
      expect(l.attrs).toContain('rel="noreferrer"');
      expect(l.attrs).not.toMatch(/api_token|\?|token/);          // the href is the server's host-only URL, untouched
      expect(l.attrs).not.toMatch(/javascript:/);
    }
    expect(html.match(/<a /g)).toHaveLength(2);                     // exactly one link per row, nothing else is a link
    // The href is passed through verbatim -- the renderer never builds a URL of its own or appends a query.
    const custom = render([answered(1, 5, { pipedrive_url: "https://example.test/deal/1" })]).html;
    expect(custom).toContain('href="https://example.test/deal/1"');
    expect(custom).not.toContain("example-co.pipedrive.com");
    // Missing / empty pipedrive_url: the deal id is plain text, no anchor at all.
    for (const url of [undefined, null, ""]) {
      const h = render([{ ...answered(77, 5), pipedrive_url: url as unknown as string }]).html;
      expect(h).not.toContain("<a ");
      expect(rows(h)[0].tds[0]).toBe("<td>77</td>");
      clean(h);
    }
  });

  it("SLA-UI-003 escaping: reply_head, lane, pipedrive_url and deal_id with HTML/quotes render inert", () => {
    const evil = answered(1, 5, {
      reply_head: '<img src=x onerror=alert(1)>&"Quote" it\'s',
      lane: '<b>westi</b>',
      pipedrive_url: 'https://example-co.pipedrive.com/deal/1" onclick="alert(1)',
    });
    const evilOpen = { ...unanswered(2, 9.7), lane: '"><script>x</script>', pipedrive_url: 'https://example-co.pipedrive.com/deal/2"><img src=x onerror=alert(2)>' };
    const { html } = render([evil, evilOpen, { ...answered(3, 5), deal_id: '<i>3</i>' as unknown as number, pipedrive_url: "" }]);
    // No raw tag survives and no attribute is closed early (a real `"` before onclick / onerror); the payloads only
    // ever appear as entity-escaped text or inside a still-quoted href value.
    expect(html).not.toMatch(/<img|<script|<b>|<i>|" onclick=|" onerror=/);
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html.match(/<tr>/g)).toHaveLength(4); // header + 3 rows -- nothing injected a row or a tag
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;&amp;&quot;Quote&quot; it&#39;s");
    expect(html).toContain('<span class="pill dl-lane">&lt;b&gt;westi&lt;/b&gt;</span>');
    expect(html).toContain('href="https://example-co.pipedrive.com/deal/1&quot; onclick=&quot;alert(1)"');
    expect(html).toContain('<span class="pill dl-lane">&quot;&gt;&lt;script&gt;x&lt;/script&gt;</span>');
    expect(html).toContain('href="https://example-co.pipedrive.com/deal/2&quot;&gt;&lt;img src=x onerror=alert(2)&gt;"');
    expect(html).toContain("<td>&lt;i&gt;3&lt;/i&gt;</td>");
    const r = rows(html);
    expect(r.map((x) => x.latency)).toEqual(["5.0h", "open 9.7h", "5.0h"]);
    // Attribute values stay inside their quotes: every <a> has exactly the four attributes.
    for (const m of html.matchAll(/<a ([^>]*)>/g)) {
      expect(m[1].match(/="/g)).toHaveLength(4);
    }
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it("SLA-UI-003 table chrome: six headers verbatim, empty state copy, and the Breaching tab page renders the rows", () => {
    const { html } = render([unanswered(9005, 9.0), answered(9004, 6.0)]);
    expect(html).toContain("<thead><tr><th>DEAL</th><th>LANE</th><th>INBOUND</th><th>FIRST REPLY</th><th>LATENCY</th><th>REPLY EXCERPT</th></tr></thead>");
    expect(html).toMatch(/^<div class="panel sla-list-panel"><div class="table-scroll"><table class="tbl sla-table">/);
    // Empty / missing breaches -> the empty-state block, no table, no NaN.
    for (const empty of [[], null, undefined]) {
      const e = render(empty).html;
      expect(e).toBe('<div class="empty-sm"><strong>No deals are breaching the 4-hour target.</strong><span>Try another window or return after the note indexer has caught up.</span></div>');
      clean(e);
    }
    // Through slaPageHtml with tab=breaching (mockup C's "Breaching 4h · N" tab, selected): the same rows, the tab
    // button is on and counts the list, and the overview tiles/lane table are not rendered.
    const run = load();
    run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
    run(`slaUi.days = 14; slaUi.tab = "breaching"`);
    const data = {
      ok: true, days: 14, breach_hours: 4, indexed_to: "2026-10-02T14:31:05Z", complete: true,
      overall: { inbound: 11, answered: 9, unanswered: 2, p50_hours: 0.7, p90_hours: 6.0, breaching: 3 },
      lanes: [], breaches: [unanswered(9005, 9.0), answered(9004, 6.0), answered(9007, 5.0, { lane: "unmapped" })], cap_locked: [],
    };
    run(`slaUi.data = ${JSON.stringify(data)}`);
    const page = String(run("slaPageHtml(slaUi.data)"));
    clean(page);
    expect(page).toContain('<button type="button" role="tab" id="sla-tab-breaching" class="seg-btn is-on" data-sla-tab="breaching" aria-selected="true" aria-controls="sla-panel" tabindex="0">Breaching 4h · 3</button>' /* F119b */);
    expect(page).toContain('<button type="button" role="tab" id="sla-tab-overview" class="seg-btn" data-sla-tab="overview" aria-selected="false" aria-controls="sla-panel" tabindex="-1">Overview</button>');
    expect(page).toContain('<button type="button" role="tab" id="sla-tab-caplocked" class="seg-btn" data-sla-tab="caplocked" aria-selected="false" aria-controls="sla-panel" tabindex="-1">Cap-locked replies · 0</button>');
    expect(page).toContain("<th>LATENCY</th>");
    expect(page).toContain('<td class="sla-latency">open 9.0h</td>');
    expect(page).toContain('<td class="sla-latency">6.0h</td>');
    expect(page).toContain('<td class="sla-latency">5.0h</td>');
    expect(page.indexOf("open 9.0h")).toBeLessThan(page.indexOf(">6.0h<"));
    expect(page).not.toContain("PER LANE");          // overview body not rendered on this tab
    expect(page).not.toContain("sla-tiles");
    expect(page).not.toContain("sla-banner");        // complete:true -> no catching-up banner
    expect(rows(page).map((x) => x.deal)).toEqual(["9005", "9004", "9007"]);
  });
});
