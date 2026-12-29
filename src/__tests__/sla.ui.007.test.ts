// SLA-UI-007 -- Cap-locked tab: banner verbatim, columns, gap and AC-action
// formatting, empty state.  QA suite for TASK-005-143 (independent of the
// shipped sdrops.ui.test.ts).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// public/sla.js slaCapRowsHtml(rows):
//   banner  = one <div class="notice notice-info sla-cap-banner"> with the
//             lower-bound explainer, ALWAYS first, rows or not
//   empty   = banner + slaEmpty("No cap-locked replies detected.") when rows
//             is missing or has length 0 -- no <table>
//   columns = DEAL | LANE | CAP MARKER NOTE | MARKER EXCERPT | INBOUND NOTED |
//             GAP | AC ACTION SINCE  (7, in that order, header and cells)
//   DEAL    = slaLink(row): <a class="dl-deal" href=esc(url) target="_blank"
//             rel="noreferrer">esc(deal_id)</a>, or bare esc(deal_id) when
//             pipedrive_url is falsy; the href is the input verbatim (escaped)
//   LANE    = esc(row.lane || "unmapped")  -- the raw lane KEY, no label lookup
//   dates   = slaDate(v) = formatDateTime(v) || v, "—" when falsy
//             (formatDateTime = app.js "Mon D, YYYY, h:MM AM" in LOCAL time)
//   excerpt = esc(cap_head || "—")           -- escaped, NOT truncated
//   GAP     = slaHours(gap_hours) = Number(v).toFixed(1) + "h", "—" when
//             null/undefined/non-numeric  -- hours only, never a day unit
//   AC      = esc(reply_after_cap_head || (reply_after_cap_at ?
//             slaDate(reply_after_cap_at) : "—"))   -- EC-020 placeholder "—"
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern (reused from the
// TASK-005-137 harness): public/app.js and public/sla.js are plain scripts
// sharing one global scope, loaded into a node:vm context with a
// never-settling fetch so boot() parks.  esc(), formatDateTime() and the
// sla* helpers are the SHIPPED implementations.  The render helpers build
// HTML strings and touch no DOM.
//
// Date cells are pinned as literals, so the process is forced to UTC first
// (Node honours a runtime TZ change); a guard case proves it took effect.

process.env.TZ = "UTC";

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

/** One cap_locked row the way GET /api/sla serves it (src/sla.ts SlaCapLocked, 9 keys, SLA-U-005). */
type CapRow = {
  deal_id: number | string; lane: string | null; cap_at: string | null; cap_head: string | null;
  inbound_after_cap_at: string | null; gap_hours: number | string | null;
  reply_after_cap_at: string | null; reply_after_cap_head: string | null; pipedrive_url: string | null;
};

const URL_BASE = "https://example-co.pipedrive.com/deal/";

/** The spec 4.3 sample row (deal 800218, ASA Rotu Ubum) -- also mockup D row 1. */
const SPEC_ROW: CapRow = {
  deal_id: 800218, lane: "westi",
  cap_at: "2026-09-20T01:54:01Z",
  cap_head: "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…",
  inbound_after_cap_at: "2026-09-23T20:31:00Z",
  gap_hours: 90.6,
  reply_after_cap_at: "2026-09-23T20:31:00Z",
  reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d",
  pipedrive_url: URL_BASE + "800218",
};

function row(over: Partial<CapRow> = {}): CapRow {
  return { ...SPEC_ROW, ...over };
}

/** Renders the cap-locked tab body with a fresh vm context (slaUi is module state). */
function cap(rows: unknown): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`globalThis.__rows = ${JSON.stringify(rows === undefined ? null : rows)}`);
  return String(run(rows === undefined ? "slaCapRowsHtml(undefined)" : "slaCapRowsHtml(__rows)"));
}

/** Renders the whole page with the cap-locked tab selected. */
function page(data: unknown, days = 14): string {
  const run = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`slaUi.days = ${days}; slaUi.tab = "caplocked"; slaUi.data = ${JSON.stringify(data)}`);
  return String(run("slaPageHtml(slaUi.data)"));
}

const BANNER =
  // F54 (fix round 4): mockup D's blue info box, one paragraph, 'lower bound.' bold.
  '<div class="notice notice-info sla-cap-banner"><div class="notice-ico notice-ico-info"></div><p><strong>How this is detected.</strong> A deal appears here when an Adam Stone note mentions cap-final, GATE-HOLD or zero-send and a later note on the same deal records a prospect reply. Pipedrive only sees a reply once the agent writes about it, so this list is a <strong>lower bound.</strong></p></div>';
const HEADERS = ["DEAL", "LANE", "CAP MARKER NOTE", "MARKER EXCERPT", "INBOUND NOTED", "GAP", "AC ACTION SINCE"];
const THEAD = "<thead><tr>" + HEADERS.map((h) => `<th>${h}</th>`).join("") + "</tr></thead>";
const EMPTY = '<div class="empty-sm"><strong>No cap-locked replies detected.</strong><span>Try another window or return after the note indexer has caught up.</span></div>';

/** Splits the rendered <tbody> into one parsed row: 7 raw <td>s plus their text content. */
function rows(html: string): { tds: string[]; text: string[] }[] {
  expect(html, "a table is rendered").toContain("<tbody>");
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  const trs = body.split("</tr>").filter((s) => s.includes("<tr>"));
  return trs.map((tr) => {
    const tds = [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map((m) => m[0]);
    expect(tds, "every cap-locked row has exactly 7 cells").toHaveLength(7);
    return { tds, text: tds.map((td) => td.replace(/<[^>]+>/g, "")) };
  });
}

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/null/);
  expect(html).not.toMatch(/Infinity/);
};

describe("SLA-UI-007 Cap-locked tab: banner verbatim, columns, gap and AC-action formatting, empty state", () => {
  it("SLA-UI-007 guard: the process renders dates in UTC (date literals below depend on it)", () => {
    expect(new Date("2026-09-20T01:54:01Z").getHours(), "TZ=UTC took effect").toBe(1);
    expect(new Date("2026-09-23T20:31:00Z").getHours()).toBe(20);
    expect(new Date("2026-09-20T01:54:01Z").getTimezoneOffset()).toBe(0);
  });

  it("SLA-UI-007 lower-bound banner is verbatim, first, exactly once -- with rows and without", () => {
    for (const html of [cap([row()]), cap([]), cap(null), cap(undefined)]) {
      expect(html.startsWith(BANNER), "banner is the first thing in the tab body").toBe(true);
      expect(html.split("sla-cap-banner")).toHaveLength(2); // exactly once
      expect(html.split("<strong>How this is detected.</strong>")).toHaveLength(2);
      clean(html);
    }
    // The copy, piece by piece (mockup D explainer, spec 10.2 "lower bound").
    const html = cap([row()]);
    expect(html).toContain("How this is detected.");
    expect(html).toContain("A deal appears here when an Adam Stone note mentions cap-final, GATE-HOLD or zero-send and a later note on the same deal records a prospect reply.");
    expect(html).toContain("Pipedrive only sees a reply once the agent writes about it, so this list is a <strong>lower bound.</strong>");
    expect(html).toContain('class="notice notice-info sla-cap-banner"');
    // The banner is outside the list panel, not a row of the table.
    expect(html.indexOf("sla-cap-banner")).toBeLessThan(html.indexOf('<div class="panel sla-list-panel">'));
  });

  it("SLA-UI-007 column headers are verbatim and in order; every row has the same 7 cells", () => {
    const html = cap([row(), row({ deal_id: 801271, lane: "plqi" }), row({ deal_id: 800166 })]);
    clean(html);
    expect(html).toContain(THEAD);
    expect(html.match(/<th>/g)).toHaveLength(7);
    expect([...html.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1])).toEqual(HEADERS);
    // Table scaffolding: one list panel, one scrollable table, no caption or extra heading.
    expect(html).toContain('<div class="panel sla-list-panel"><div class="table-scroll"><table class="tbl sla-table">');
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html.match(/<tr>/g)).toHaveLength(4); // header + 3 rows
    const r = rows(html);
    expect(r).toHaveLength(3);
    for (const x of r) expect(x.tds).toHaveLength(7);
  });

  it("SLA-UI-007 spec 4.3 sample row (800218): every cell as the code formats it", () => {
    const html = cap([row()]);
    clean(html);
    const [r] = rows(html);
    expect(r.tds[0]).toBe('<td><a class="dl-deal" href="https://example-co.pipedrive.com/deal/800218" target="_blank" rel="noreferrer">800218</a></td>');
    expect(r.tds[1]).toBe('<td><span class="pill dl-lane">westi</span></td>');
    expect(r.tds[2]).toBe("<td>2026-09-20 01:54Z</td>");          // cap_at via formatDateTime, UTC
    expect(r.tds[3]).toBe('<td class="sla-excerpt"><span class="sla-clamp">' + "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…</span></td>");
    expect(r.tds[4]).toBe("<td>2026-09-23 20:31Z</td>");          // inbound_after_cap_at
    expect(r.tds[5]).toBe("<td>3.8d</td>");                             // GAP-5: days (no target in scope -> uncoloured)
    expect(r.tds[6]).toBe('<td class="sla-excerpt"><span class="sla-clamp">Scenario E reply · Follow up #1 due +7d</span></td>');
    expect(r.text).toEqual([
      "800218", "westi", "2026-09-20 01:54Z",
      "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…",
      "2026-09-23 20:31Z", "3.8d", "Scenario E reply · Follow up #1 due +7d",
    ]);
    // Cell order follows the header order (gap is the 6th cell, dates are the 3rd and 5th).
    expect(r.text[5]).toMatch(/^\d+\.\d[hd]$/);
    expect(r.text[2]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z$/); // F41
    expect(r.text[4]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z$/);
    // Only the two excerpt cells carry a class (they wrap, F53); no red gap without a target in scope.
    expect(r.tds.map((td) => /^<td( class="[^"]*")?>/.exec(td)![0])).toEqual(["<td>", "<td>", "<td>", '<td class="sla-excerpt">', "<td>", "<td>", '<td class="sla-excerpt">']);
  });

  it("SLA-UI-007 gap_hours (GAP-5, fix round 4): N.Nh under 24 h, N.Nd from 24 h, dash for null/undefined/non-numeric", () => {
    const gaps: [unknown, string][] = [
      [90.6, "3.8d"], [0.6, "0.6h"], [28.8, "1.2d"], [0, "0.0h"], [4, "4.0h"], [1.26, "1.3h"], [1.24, "1.2h"],
      [23.9, "23.9h"], [24, "1.0d"], [720, "30.0d"], [1000.06, "41.7d"], ["90.6", "3.8d"], ["7", "7.0h"],
      [null, "—"], [undefined, "—"], ["abc", "—"],
      // Shipped quirk (non-contract input): "" passes the isFinite(Number("")) check as 0 -> "0.0h", not a dash.
      ["", "0.0h"],
    ];
    const html = cap(gaps.map(([g], i) => row({ deal_id: 900000 + i, gap_hours: g as CapRow["gap_hours"] })));
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.text[5])).toEqual(gaps.map(([, want]) => want));
    // No breach target in scope here, so no gap cell is coloured (the red rule is in sla.ui.fix4).
    for (const x of r) expect(x.tds[5]).toMatch(/^<td>(\d+\.\d[hd]|—)<\/td>$/);
    // The gap cell is a bare <td> -- no red/bad class is applied regardless of size.
    for (const x of r) expect(x.tds[5].startsWith("<td>")).toBe(true);
    expect(html).not.toMatch(/sla-latency|sla-p90-bad|sla-bad|sla-gap/);
  });

  it("SLA-UI-007 cap_at / inbound_after_cap_at / reply_after_cap_at formatting: formatDateTime, raw string fallback, dash when missing", () => {
    const html = cap([
      row({ deal_id: 1, cap_at: "2026-09-28T11:02:00Z", inbound_after_cap_at: "2026-09-29T15:44:00Z", reply_after_cap_at: "2026-10-01T00:05:00Z", reply_after_cap_head: null }),
      row({ deal_id: 2, cap_at: "2026-09-18T09:02:00Z", inbound_after_cap_at: "2026-09-18T09:36:00Z", reply_after_cap_at: "2026-09-18T12:00:00Z", reply_after_cap_head: null }),
      row({ deal_id: 3, cap_at: "2026-01-05T00:00:00Z", inbound_after_cap_at: "2026-12-31T23:59:00Z", reply_after_cap_at: "2026-06-15T12:30:00Z", reply_after_cap_head: null }),
      // Unparseable timestamps fall back to the raw string (slaDate: formatUtc(v) || v; F41).
      row({ deal_id: 4, cap_at: "not-a-date", inbound_after_cap_at: "also-not", reply_after_cap_at: "nope", reply_after_cap_head: null }),
      // Missing timestamps (non-contract: SLA-U-005 requires both cap_at and inbound) -> dash, never 'null'.
      row({ deal_id: 5, cap_at: null, inbound_after_cap_at: null, reply_after_cap_at: null, reply_after_cap_head: null }),
      row({ deal_id: 6, cap_at: "", inbound_after_cap_at: "", reply_after_cap_at: "", reply_after_cap_head: null }),
    ]);
    clean(html);
    const r = rows(html);
    expect([r[0].text[2], r[0].text[4], r[0].text[6]]).toEqual(["2026-09-28 11:02Z", "2026-09-29 15:44Z", "2026-10-01 00:05Z"]);
    expect([r[1].text[2], r[1].text[4], r[1].text[6]]).toEqual(["2026-09-18 09:02Z", "2026-09-18 09:36Z", "2026-09-18 12:00Z"]);
    expect([r[2].text[2], r[2].text[4], r[2].text[6]]).toEqual(["2026-01-05 00:00Z", "2026-12-31 23:59Z", "2026-06-15 12:30Z"]);
    expect([r[3].text[2], r[3].text[4], r[3].text[6]]).toEqual(["not-a-date", "also-not", "nope"]);
    expect([r[4].text[2], r[4].text[4], r[4].text[6]]).toEqual(["—", "—", "—"]);
    expect([r[5].text[2], r[5].text[4], r[5].text[6]]).toEqual(["—", "—", "—"]);
    // Seconds are dropped; the same minute renders identically whatever the seconds.
    const same = rows(cap([row({ cap_at: "2026-09-20T01:54:00Z" }), row({ cap_at: "2026-09-20T01:54:59Z" })]));
    expect(same[0].text[2]).toBe(same[1].text[2]);
    expect(same[0].text[2]).toBe("2026-09-20 01:54Z");
  });

  it("SLA-UI-007 EC-020: reply_after_cap_* null -> AC ACTION SINCE shows the placeholder '—', never 'null'; head beats date; date when head missing", () => {
    const html = cap([
      row({ deal_id: 1, reply_after_cap_at: null, reply_after_cap_head: null }),                        // EC-020: no AI reply since
      row({ deal_id: 2, reply_after_cap_at: "2026-09-29T15:44:00Z", reply_after_cap_head: null }),      // reply noted, head missing -> date
      row({ deal_id: 3, reply_after_cap_at: "2026-09-29T15:44:00Z", reply_after_cap_head: "Scenario A close-out reply sent" }), // head wins
      row({ deal_id: 4, reply_after_cap_at: null, reply_after_cap_head: "Head without a timestamp" }),  // head alone still shown
      row({ deal_id: 5, reply_after_cap_at: "2026-09-29T15:44:00Z", reply_after_cap_head: "" }),         // empty head -> date
      row({ deal_id: 6, reply_after_cap_at: "", reply_after_cap_head: "" }),                            // both empty -> placeholder
    ]);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.text[6])).toEqual([
      "—",
      "2026-09-29 15:44Z",
      "Scenario A close-out reply sent",
      "Head without a timestamp",
      "2026-09-29 15:44Z",
      "—",
    ]);
    expect(r[0].tds[6]).toBe('<td class="sla-excerpt"><span class="sla-clamp">—</span></td>');
    // The EC-020 row is still a full row: deal link, lane, dates, excerpt and gap all present.
    expect(r[0].text.slice(0, 6)).toEqual([
      "1", "westi", "2026-09-20 01:54Z",
      "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…", "2026-09-23 20:31Z", "3.8d",
    ]);
    // Keys absent altogether (not just null) behave the same -- no 'undefined' leaks.
    const absent = { ...row({ deal_id: 7 }) } as Partial<CapRow>;
    delete absent.reply_after_cap_at; delete absent.reply_after_cap_head;
    const h2 = cap([absent]);
    clean(h2);
    expect(rows(h2)[0].text[6]).toBe("—");
  });

  it("SLA-UI-007 heads are HTML-escaped; a head at the 160-code-point store cut ends in '…' (F53/162), shorter ones pass whole; null head -> dash", () => {
    const evil = '<img src=x onerror=alert(1)>&"Quote"\'s <script>x</script>';
    const long = "L".repeat(1000) + " end";
    const html = cap([
      row({ deal_id: 1, cap_head: evil, reply_after_cap_head: evil }),
      row({ deal_id: 2, cap_head: long, reply_after_cap_head: long }),
      row({ deal_id: 3, cap_head: null, reply_after_cap_head: null, reply_after_cap_at: null }),
      row({ deal_id: 4, cap_head: "", reply_after_cap_head: "", reply_after_cap_at: null }),
    ]);
    clean(html);
    expect(html).not.toMatch(/<img/);
    expect(html).not.toMatch(/<script/);
    expect(html).not.toMatch(/onerror=alert\(1\)>/); // the '>' is escaped, the attribute never closes a tag
    const escaped = "&lt;img src=x onerror=alert(1)&gt;&amp;&quot;Quote&quot;&#39;s &lt;script&gt;x&lt;/script&gt;";
    const r = rows(html);
    expect(r[0].tds[3]).toBe('<td class="sla-excerpt"><span class="sla-clamp">' + escaped + "</span></td>");
    expect(r[0].tds[6]).toBe('<td class="sla-excerpt"><span class="sla-clamp">' + escaped + "</span></td>");
    // A head this long was cut by the server: the renderer marks it, never cuts it again.
    expect(r[1].tds[3]).toBe('<td class="sla-excerpt"><span class="sla-clamp">' + long + "…</span></td>");
    expect(r[1].tds[6]).toBe('<td class="sla-excerpt"><span class="sla-clamp">' + long + "…</span></td>");
    expect(r[1].text[3]).toHaveLength(1005);
    // Null / empty excerpt -> dash in the MARKER EXCERPT cell; AC cell falls to the EC-020 placeholder.
    for (const c of [r[2].tds[3], r[2].tds[6], r[3].tds[3], r[3].tds[6]]) expect(c).toBe('<td class="sla-excerpt"><span class="sla-clamp">—</span></td>');
    // Lane is escaped too.
    const lane = rows(cap([row({ lane: '<b>"x"</b>' })]))[0];
    expect(lane.tds[1]).toBe('<td><span class="pill dl-lane">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</span></td>');
  });

  it("SLA-UI-007 deal link: pipedrive_url verbatim (token-free in, token-free out), target=_blank rel=noreferrer; bare id without a url", () => {
    const html = cap([
      row({ deal_id: 800218, pipedrive_url: URL_BASE + "800218" }),
      row({ deal_id: "801271", pipedrive_url: URL_BASE + "801271" }),
      row({ deal_id: 800166, pipedrive_url: null }),
      row({ deal_id: 800179, pipedrive_url: "" }),
      row({ deal_id: 1, pipedrive_url: 'https://x.test/deal/1"><script>alert(1)</script><a href="' }),
      row({ deal_id: '<i>2</i>', pipedrive_url: "https://x.test/deal/2?a=1&b=<2>" }),
    ]);
    clean(html);
    const r = rows(html);
    expect(r[0].tds[0]).toBe('<td><a class="dl-deal" href="https://example-co.pipedrive.com/deal/800218" target="_blank" rel="noreferrer">800218</a></td>');
    expect(r[1].tds[0]).toBe('<td><a class="dl-deal" href="https://example-co.pipedrive.com/deal/801271" target="_blank" rel="noreferrer">801271</a></td>');
    // Without a url the id is plain text, no anchor at all.
    expect(r[2].tds[0]).toBe("<td>800166</td>");
    expect(r[3].tds[0]).toBe("<td>800179</td>");
    // Quotes/angles in the url cannot break out of the href attribute; the href is otherwise the input, escaped.
    expect(r[4].tds[0]).toBe('<td><a class="dl-deal" href="https://x.test/deal/1&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&quot;" target="_blank" rel="noreferrer">1</a></td>');
    expect(r[5].tds[0]).toBe('<td><a class="dl-deal" href="https://x.test/deal/2?a=1&amp;b=&lt;2&gt;" target="_blank" rel="noreferrer">&lt;i&gt;2&lt;/i&gt;</a></td>');
    expect(html.match(/<a /g)).toHaveLength(4);
    // Every anchor carries BOTH target="_blank" and rel="noreferrer", and nothing is appended to the url.
    for (const a of html.match(/<a [^>]*>/g)!) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noreferrer"');
      expect(a).toMatch(/^<a class="dl-deal" href="[^"]*" target="_blank" rel="noreferrer">$/);
    }
    expect(html).not.toMatch(/api_token/);
    expect(html).not.toMatch(/\?api_token=|&api_token=/);
  });

  it("SLA-UI-007 lane pill shows the raw lane key; missing lane -> 'unmapped' (the key, lowercase -- no label lookup)", () => {
    const html = cap([
      row({ deal_id: 1, lane: "westi" }), row({ deal_id: 2, lane: "plqi" }), row({ deal_id: 3, lane: "unmapped" }),
      row({ deal_id: 4, lane: null }), row({ deal_id: 5, lane: "" }), row({ deal_id: 6, lane: undefined as unknown as string }),
    ]);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.text[1])).toEqual(["westi", "plqi", "unmapped", "unmapped", "unmapped", "unmapped"]);
    for (const x of r) expect(x.tds[1]).toMatch(/^<td><span class="pill dl-lane">[a-z]+<\/span><\/td>$/);
    // Pinned as shipped: the cap-locked tab renders "unmapped" (the lane KEY from the API), not the lane
    // table's title-cased label "Unmapped" -- recorded as an observation in the result.
    expect(html).not.toContain(">Unmapped<");
    expect(html).toContain(">unmapped<");
  });

  it("SLA-UI-007 empty cap_locked ([] / null / undefined) -> banner + empty-state copy verbatim, no table, no panel", () => {
    for (const empty of [[], null, undefined]) {
      const html = cap(empty);
      clean(html);
      expect(html).toBe(BANNER + EMPTY);
      expect(html).toContain("<strong>No cap-locked replies detected.</strong>");
      expect(html).toContain("<span>Try another window or return after the note indexer has caught up.</span>");
      expect(html).not.toContain("<table");
      expect(html).not.toContain("sla-list-panel");
      expect(html).not.toContain("<th>");
    }
    // A single row flips to the table and the empty copy disappears.
    const one = cap([row()]);
    expect(one).not.toContain("No cap-locked replies detected.");
    expect(one).toContain("<table");
  });

  it("SLA-UI-007 rows keep the server's order (newest first from SLA-U-005) and the mockup-D trio renders three full rows", () => {
    const trio: CapRow[] = [
      SPEC_ROW,
      row({ deal_id: 801271, lane: "plqi", cap_at: "2026-09-28T11:02:00Z", cap_head: "GATE-HOLD re-verified (8d gate) — no send…",
        inbound_after_cap_at: "2026-09-29T15:44:00Z", gap_hours: 28.7, reply_after_cap_at: null, reply_after_cap_head: null, pipedrive_url: URL_BASE + "801271" }),
      row({ deal_id: 800166, lane: "westi", cap_at: "2026-09-18T09:02:00Z", cap_head: "ZERO-SEND MGR-ESC hold reconfirmed — 5/5 cap…",
        inbound_after_cap_at: "2026-09-18T09:36:00Z", gap_hours: 0.6, reply_after_cap_at: "2026-09-18T10:00:00Z", reply_after_cap_head: "Scenario A close-out reply sent", pipedrive_url: URL_BASE + "800166" }),
    ];
    const html = cap(trio);
    clean(html);
    const r = rows(html);
    expect(r.map((x) => x.text[0])).toEqual(["800218", "801271", "800166"]);
    expect(r.map((x) => x.text[1])).toEqual(["westi", "plqi", "westi"]);
    expect(r.map((x) => x.text[5])).toEqual(["3.8d", "1.2d", "0.6h"]); // GAP-5
    expect(r.map((x) => x.text[6])).toEqual(["Scenario E reply · Follow up #1 due +7d", "—", "Scenario A close-out reply sent"]);
    expect(r[1].text[3]).toBe("GATE-HOLD re-verified (8d gate) — no send…");
    expect(r[2].text[3]).toBe("ZERO-SEND MGR-ESC hold reconfirmed — 5/5 cap…");
    // The renderer does not re-sort: reversed input renders reversed.
    expect(rows(cap([...trio].reverse())).map((x) => x.text[0])).toEqual(["800166", "801271", "800218"]);
    // 100 rows (SLA_CAPLOCKED_CAP) render 100 rows, nothing dropped or added client-side.
    const many = Array.from({ length: 100 }, (_, i) => row({ deal_id: 100000 + i, pipedrive_url: URL_BASE + (100000 + i) }));
    const big = cap(many);
    clean(big);
    expect(rows(big)).toHaveLength(100);
    expect(big.match(/<a /g)).toHaveLength(100);
  });

  it("SLA-UI-007 page with tab=caplocked: head + cap-locked body only (no tiles/lane table/breach list); banners stack when the index is catching up", () => {
    const data = {
      ok: true, days: 14, breach_hours: 4, indexed_to: "2026-10-02T14:31:05Z", complete: true,
      window: { from: "2026-09-18T00:00:00Z", to: "2026-10-02T14:40:02Z" },
      overall: { inbound: 11, answered: 9, unanswered: 2, p50_hours: 0.7, p90_hours: 6.0, breaching: 3 },
      lanes: [{ lane: "westi", label: "Westi", inbound: 4, answered: 4, unanswered: 0, p50_hours: 0.5, p90_hours: 6.0, breaching: 1 }],
      breaches: [{ deal_id: 9005, lane: "westi", inbound_at: "2026-10-02T05:00:00Z", first_reply_at: null, latency_hours: null, open_hours: 9.0, reply_head: null, pipedrive_url: URL_BASE + "9005" }],
      cap_locked: [SPEC_ROW],
    };
    let html = page(data);
    clean(html);
    expect(html).toContain(BANNER);
    expect(html).toContain(THEAD);
    expect(html).toContain('data-sla-tab="caplocked" aria-selected="true" aria-controls="sla-panel" tabindex="0">Cap-locked replies · 1</button>' /* F119b */);
    expect(html).toContain('class="seg-btn is-on" data-sla-tab="caplocked"');
    expect(html).not.toContain("sla-tiles");
    expect(html).not.toContain("PER LANE");
    expect(html).not.toContain("<th>FIRST REPLY</th>");
    expect(html).not.toContain("sla-banner"); // complete:true -> no catching-up banner
    expect(rows(html)[0].text[0]).toBe("800218");
    // Empty list on the tab (mockup D empty variant, 7 days): banner + empty copy, count 0 in the tab.
    html = page({ ...data, days: 7, cap_locked: [] }, 7);
    clean(html);
    expect(html).toContain(BANNER + EMPTY.replace('Try another window or return after the note indexer has caught up.', 'Nothing in this window. Try the other one.')); // complete:true (F36)
    expect(html).toContain("Cap-locked replies · 0</button>");
    expect(html).toContain('data-sla-days="7" aria-pressed="true"');
    // Catching-up index: the warn banner comes first, then the cap banner, then the table.
    html = page({ ...data, complete: false });
    clean(html);
    const catching = html.indexOf("Index catching up — numbers cover the indexed part only.");
    expect(catching).toBeGreaterThan(-1);
    expect(catching).toBeLessThan(html.indexOf("sla-cap-banner"));
    expect(html.indexOf("sla-cap-banner")).toBeLessThan(html.indexOf("<table"));
    // Missing cap_locked key on the body -> the empty state, no crash, no 'undefined'.
    const noKey = { ...data } as Record<string, unknown>;
    delete noKey.cap_locked;
    html = page(noKey);
    clean(html);
    expect(html).toContain(BANNER + EMPTY.replace('Try another window or return after the note indexer has caught up.', 'Nothing in this window. Try the other one.')); // complete:true (F36)
    expect(html).toContain("Cap-locked replies · 0</button>");
  });
});
