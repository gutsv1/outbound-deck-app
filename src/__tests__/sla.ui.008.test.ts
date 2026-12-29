// SLA-UI-008 -- Escaping: heads and URLs with HTML/quotes render inert; deal
// links open in a new tab.  QA suite for TASK-005-144 (independent of the
// shipped sdrops.ui.test.ts).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// Cross-cutting sweep of EVERY public/sla.js render helper (slaHeadHtml,
// slaBannerHtml, slaTilesHtml, slaLaneTableHtml, slaBreachRowsHtml,
// slaCapRowsHtml, slaEmpty via the empty states, slaPageHtml degraded + all
// three tabs) with hostile strings in EVERY field of the /api/sla body -- the
// string fields (reply_head, cap_head, reply_after_cap_head, lane, label,
// indexed_to, error, pipedrive_url, the ISO timestamps) and, as a hostile
// shape, the numeric fields too (deal_id, counts, hours, breach_hours).
//
// For every rendered string:
//   * a strict tokenizer accepts only the template's own tags and attributes;
//     no raw '<' or '>' in text, every '&' is one of esc()'s five entities,
//     no attribute value contains '<', '>' or a quote that closes it early;
//   * the tag/attribute skeleton is IDENTICAL to the same body rendered with
//     benign strings (a payload cannot add, drop or reorder markup);
//   * each payload decodes back verbatim from its cell (escaped, not mangled);
//   * every <a> is class="dl-deal" target="_blank" rel="noreferrer" and its
//     href decodes to exactly the row's pipedrive_url.
//
// A 'javascript:' pipedrive_url is emitted as the href VERBATIM (no scheme
// filter) -- pinned here as an observation; the server only ever builds
// https://example-co.pipedrive.com/deal/<integer id> (src/sla.ts ->
// pipedriveDealUrl), so it is not reachable from the API.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
// The SLA-UI-001 harness: public/app.js + public/sla.js in one node:vm context
// with a never-settling fetch; esc(), formatDateTime() are the SHIPPED ones.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Run = (expr: string) => unknown;

function load(search = ""): Run {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: {},
    },
    window: { addEventListener() {}, location: { pathname: "/sla", search, origin: "https://outbound-deck.test" } },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run: Run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  return run;
}

/** Calls a render helper in a fresh context; args are JSON-injected. */
function render(fn: string, args: unknown[], setup: { data?: unknown; tab?: string; days?: number } = {}): string {
  const run = load();
  if (setup.data !== undefined) run(`slaUi.data = ${JSON.stringify(setup.data)}`);
  if (setup.tab !== undefined) run(`slaUi.tab = ${JSON.stringify(setup.tab)}`);
  if (setup.days !== undefined) run(`slaUi.days = ${setup.days}`);
  run(`globalThis.__args = ${JSON.stringify(args)}`);
  return String(run(`${fn}(...__args)`));
}

// ---------------------------------------------------------------- payloads

const PAYLOADS = [
  `<img src=x onerror=alert(1)>`,
  `"><svg onload=alert(1)>`,
  `'><script>alert(document.cookie)</script>`,
  `</td></tr></tbody></table><script>alert(2)</script>`,
  `" onmouseover="alert(1)" x="`,
  `' onfocus='alert(1)' autofocus='`,
  `javascript:alert(1)`,
  `<!-- c --><iframe src="javascript:alert(1)"></iframe>`,
  `&lt;pre-escaped&gt; &amp; &quot;q&quot; & AT&T "dq" 'sq'`,
  `<a href="https://evil.test" target="_self">x</a>`,
  `<style>*{display:none}</style><b>bold</b>`,
  ` </a><img src=x onerror=alert(1)//`,
];
const BENIGN = "plain";

const TAGS = new Set(["div", "strong", "span", "b", "small", "table", "thead", "tbody", "tr", "th", "td", "a", "i", "h1", "h3", "p", "button"]);
// Fix round 5b-2 (on purpose): F119b makes the tab strip a real
// tablist -- id, aria-selected, aria-controls, tabindex on each tab, and the
// tabpanel's aria-labelledby.
const ATTRS = new Set(["class", "href", "target", "rel", "style", "type", "role", "aria-label", "aria-pressed", "data-sla-tab", "data-sla-days",
  "id", "aria-selected", "aria-controls", "tabindex", "aria-labelledby"]);
const ENTITY = /&(?:amp|lt|gt|quot|#39);/y;

type Tok = { tag: string; close: boolean; attrs: [string, string][] };

/** Strict tokenizer: throws on anything the shipped templates never emit. */
function tokenize(html: string): { tags: Tok[]; text: string } {
  const tags: Tok[] = [];
  let text = "";
  const tagRe = /<(\/?)([a-z0-9]+)((?:\s+[a-z-]+="[^"<>]*")*)\s*>/y;
  const attrRe = /\s+([a-z-]+)="([^"<>]*)"/g;
  const checkAmp = (s: string, where: string) => {
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== "&") continue;
      ENTITY.lastIndex = i;
      if (!ENTITY.test(s)) throw new Error(`bare '&' in ${where}: ${JSON.stringify(s.slice(i, i + 20))}`);
    }
  };
  let i = 0;
  while (i < html.length) {
    const c = html[i];
    if (c === "<") {
      tagRe.lastIndex = i;
      const m = tagRe.exec(html);
      if (!m) throw new Error(`raw '<' that is not a template tag at ${i}: ${JSON.stringify(html.slice(i, i + 40))}`);
      const tag = m[2];
      if (!TAGS.has(tag)) throw new Error(`unexpected tag <${tag}>`);
      const attrs: [string, string][] = [...m[3].matchAll(attrRe)].map((a) => [a[1], a[2]]);
      for (const [n, v] of attrs) {
        if (!ATTRS.has(n)) throw new Error(`unexpected attribute ${n}= on <${tag}>`);
        if (/^on/i.test(n)) throw new Error(`event handler ${n}`);
        if (v.includes("'")) throw new Error(`raw single quote in ${n}="${v}"`);
        checkAmp(v, `${tag}[${n}]`);
      }
      tags.push({ tag, close: m[1] === "/", attrs });
      i = tagRe.lastIndex;
      text += "\u0000"; // tag boundary
      continue;
    }
    if (c === ">") throw new Error(`raw '>' in text at ${i}: ${JSON.stringify(html.slice(Math.max(0, i - 30), i + 10))}`);
    if (c === '"' || c === "'") throw new Error(`raw quote in text at ${i}: ${JSON.stringify(html.slice(Math.max(0, i - 30), i + 10))}`);
    text += c;
    i++;
  }
  checkAmp(text, "text");
  // Balanced, properly nested (every template element is closed).
  const stack: string[] = [];
  for (const t of tags) {
    if (!t.close) stack.push(t.tag);
    else {
      const top = stack.pop();
      if (top !== t.tag) throw new Error(`mis-nested </${t.tag}> (open <${top}>)`);
    }
  }
  if (stack.length) throw new Error(`unclosed <${stack.join(">, <")}>`);
  return { tags, text };
}

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Tag + attribute names + structural attribute values; href/style values are data. */
function skeleton(html: string): string {
  return tokenize(html).tags.map((t) =>
    (t.close ? "/" : "") + t.tag + t.attrs.map(([n, v]) => " " + n + (n === "href" || n === "style" ? "" : "=" + v)).join(""),
  ).join("|");
}

/** All the inertness assertions for one rendered string. */
function inert(html: string, label: string): Tok[] {
  let toks: Tok[] = [];
  expect(() => { toks = tokenize(html).tags; }, label).not.toThrow();
  expect(html, label).not.toMatch(/<\s*(img|svg|script|iframe|style)\b/i);
  // No on*= attribute inside any tag: with the quoted values removed, the tag
  // must not carry the pattern (inside a value it is just escaped data).
  for (const m of html.matchAll(/<[^>]*>/g)) expect(m[0].replace(/="[^"]*"/g, '=""'), label).not.toMatch(/\son[a-z]+\s*=/i);
  for (const a of toks.filter((t) => t.tag === "a" && !t.close)) {
    const attrs = Object.fromEntries(a.attrs);
    expect(attrs, `${label} anchor`).toEqual({ class: "dl-deal", href: attrs.href, target: "_blank", rel: "noreferrer" });
    expect(a.attrs.map(([n]) => n), label).toEqual(["class", "href", "target", "rel"]);
  }
  return toks;
}

/** Decoded text of each <td> per <tbody> row. */
function cells(html: string): string[][] {
  const body = html.slice(html.indexOf("<tbody>") + 7, html.indexOf("</tbody>"));
  return body.split("</tr>").filter((s) => s.includes("<tr>")).map((tr) =>
    [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => decode(m[1].replace(/<[^>]*>/g, ""))),
  );
}
const hrefs = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => decode(m[1]));

// --------------------------------------------------------------- fixtures

function breachRows(p: unknown) {
  return [
    { deal_id: p, lane: p, inbound_at: p, first_reply_at: p, latency_hours: p, reply_head: p, pipedrive_url: p },
    { deal_id: p, lane: p, inbound_at: p, first_reply_at: null, latency_hours: null, open_hours: p, reply_head: p, pipedrive_url: p },
    { deal_id: p, lane: p, inbound_at: p, first_reply_at: p, latency_hours: p, reply_head: p, pipedrive_url: null }, // no url -> plain id
  ];
}
function capRows(p: unknown) {
  return [
    { deal_id: p, lane: p, cap_at: p, cap_head: p, inbound_after_cap_at: p, gap_hours: p, reply_after_cap_at: p, reply_after_cap_head: p, pipedrive_url: p },
    { deal_id: p, lane: p, cap_at: p, cap_head: p, inbound_after_cap_at: p, gap_hours: p, reply_after_cap_at: p, reply_after_cap_head: null, pipedrive_url: p },
    { deal_id: p, lane: p, cap_at: p, cap_head: p, inbound_after_cap_at: p, gap_hours: p, reply_after_cap_at: p, reply_after_cap_head: p, pipedrive_url: "" }, // no url -> plain id
  ];
}
function lanes(p: unknown) {
  return [
    { lane: p, label: p, inbound: p, answered: p, unanswered: p, p50_hours: p, p90_hours: p, breaching: p },
    { lane: p, inbound: p, answered: p, unanswered: p, p50_hours: p, p90_hours: p, breaching: p },
  ];
}
function overall(p: unknown) {
  return { inbound: p, answered: p, unanswered: p, p50_hours: p, p90_hours: p, breaching: p };
}
function body(p: unknown, extra: Record<string, unknown> = {}) {
  return {
    ok: true, days: p, breach_hours: p, indexed_to: p, complete: false, window: { from: p, to: p },
    overall: overall(p), lanes: lanes(p), breaches: breachRows(p), cap_locked: capRows(p), ...extra,
  };
}

/** Every helper/state pair the sweep renders, for one fill value. */
function sweep(p: unknown): [string, string][] {
  const d = body(p);
  return [
    ["head overview", render("slaHeadHtml", [14, "overview", d])],
    ["head breaching", render("slaHeadHtml", [7, "breaching", d])],
    ["head caplocked", render("slaHeadHtml", [14, "caplocked", d])],
    ["head hostile tab/days", render("slaHeadHtml", [p, p, d])],
    ["banner catching-up", render("slaBannerHtml", [d])],
    ["tiles", render("slaTilesHtml", [d.overall, p], { data: d })],
    ["lane table", render("slaLaneTableHtml", [d.lanes, p])],
    ["breach rows", render("slaBreachRowsHtml", [d.breaches])],
    ["cap rows", render("slaCapRowsHtml", [d.cap_locked])],
    ["page degraded", render("slaPageHtml", [{ ok: false, error: p }])],
    ["page overview", render("slaPageHtml", [d], { tab: "overview" })],
    ["page breaching", render("slaPageHtml", [d], { tab: "breaching" })],
    ["page caplocked", render("slaPageHtml", [d], { tab: "caplocked" })],
  ];
}

// ------------------------------------------------------------------ tests

describe("SLA-UI-008 Escaping: heads and URLs with HTML/quotes render inert; deal links open in a new tab", () => {
  it("SLA-UI-008 tokenizer self-check: it rejects the injections it must catch", () => {
    expect(() => tokenize(`<td><img src=x onerror=alert(1)></td>`)).toThrow();
    expect(() => tokenize(`<a class="dl-deal" href=""><svg onload=x>">1</a>`)).toThrow();
    expect(() => tokenize(`<td>a & b</td>`)).toThrow(/bare '&'/);
    expect(() => tokenize(`<td>"x"</td>`)).toThrow(/raw quote/);
    expect(() => tokenize(`<td>x</td></tr><tr>`)).toThrow();
    expect(() => tokenize(`<a class="dl-deal" href="" onmouseover="alert(1)">x</a>`)).toThrow(/unexpected attribute/);
    expect(tokenize(`<td>&lt;img&gt; &amp; &quot;&#39;</td>`).tags).toHaveLength(2);
  });

  it("SLA-UI-008 baseline: the benign sweep is well-formed and every helper is exercised", () => {
    const out = sweep(BENIGN);
    expect(out).toHaveLength(13);
    for (const [label, html] of out) {
      inert(html, label);
      expect(html.length, label).toBeGreaterThan(0);
    }
    // The non-trivial branches are actually reached (not empty states).
    const m = Object.fromEntries(out);
    expect(m["breach rows"]).toContain("<tbody>");
    expect(cells(m["breach rows"])).toHaveLength(3);
    expect(cells(m["cap rows"])).toHaveLength(3);
    expect(cells(m["lane table"])).toHaveLength(2);
    expect(m["banner catching-up"]).toContain("Index catching up");
    expect(m["page degraded"]).toContain("Reply SLA unavailable");
  });

  for (const [n, p] of PAYLOADS.entries()) {
    it(`SLA-UI-008 payload #${n} ${JSON.stringify(p).slice(0, 48)} -- every helper inert, skeleton unchanged`, () => {
      const benign = Object.fromEntries(sweep(BENIGN));
      for (const [label, html] of sweep(p)) {
        inert(html, `${label} / #${n}`);
        expect(skeleton(html), `${label} / #${n}: markup changed by the payload`).toBe(skeleton(benign[label]));
      }
    });
  }

  it("SLA-UI-008 heads (reply_head, cap_head, reply_after_cap_head) decode back verbatim from their cells", () => {
    for (const p of PAYLOADS) {
      const b = cells(render("slaBreachRowsHtml", [breachRows(p)]));
      expect(b).toHaveLength(3);
      for (const row of b) {
        expect(row).toHaveLength(6);
        expect(row[0]).toBe(p);  // deal id text (anchor)
        expect(row[1]).toBe(p);  // lane pill
        expect(row[2]).toBe(p);  // inbound_at (unparsable -> raw, escaped)
        expect(row[5]).toBe(p);  // reply_head
      }
      expect(b[0][3]).toBe(p);   // first_reply_at
      expect(b[1][3]).toBe("—");
      const c = cells(render("slaCapRowsHtml", [capRows(p)]));
      expect(c).toHaveLength(3);
      for (const row of c) {
        expect(row).toHaveLength(7);
        expect([row[0], row[1], row[2], row[3], row[4]]).toEqual([p, p, p, p, p]); // deal, lane, cap_at, cap_head, inbound noted
        expect(row[6]).toBe(p);  // reply_after_cap_head, else formatted/raw reply_after_cap_at
      }
    }
  });

  it("SLA-UI-008 lane label/key, counts, indexed_to, error and breach_hours decode back verbatim", () => {
    for (const p of PAYLOADS) {
      const lt = cells(render("slaLaneTableHtml", [lanes(p), p]));
      expect(lt[0][0]).toBe(p);  // label
      expect(lt[1][0]).toBe(p);  // no label -> lane key
      expect([lt[0][1], lt[0][2], lt[0][5], lt[0][6]]).toEqual([p, p, p, p]);
      const banner = decode(render("slaBannerHtml", [{ indexed_to: p, complete: false }]).replace(/<[^>]*>/g, ""));
      expect(banner).toContain(`Indexed to ${p}.`);
      const deg = decode(render("slaPageHtml", [{ ok: false, error: p }]).replace(/<[^>]*>/g, ""));
      expect(deg).toContain(p);
      const tiles = decode(render("slaTilesHtml", [overall(p), p], { data: { cap_locked: [] } }).replace(/<[^>]*>/g, ""));
      expect(tiles).toContain(`target ≤ ${p}h`);
      expect(tiles).toContain(`${p} inbound replies, ${p} answered`);
    }
  });

  it("SLA-UI-008 deal links: target=_blank rel=noreferrer, href = esc(pipedrive_url), one per row; no url -> no anchor", () => {
    for (const p of PAYLOADS) {
      for (const html of [render("slaBreachRowsHtml", [breachRows(p)]), render("slaCapRowsHtml", [capRows(p)])]) {
        expect(hrefs(html)).toEqual([p, p]);
        const raw = [...html.matchAll(/<a class="dl-deal" href="([^"]*)" target="_blank" rel="noreferrer">/g)].map((m) => m[1]);
        expect(raw).toHaveLength(2); // the third (url-less) row has no anchor
        expect(html.match(/<tr><td>/g)).toHaveLength(3);
        expect(html).toContain("<tr><td>" + load()(`esc(${JSON.stringify(p)})`) + "</td><td><span"); // plain id, escaped
        // href is esc(url) byte-for-byte (the shipped esc in the same context)
        const esc = load()(`esc(${JSON.stringify(p)})`);
        expect(raw).toEqual([esc, esc]);
      }
    }
    // The real server shape (spec 4.3 / pipedriveDealUrl): https origin + /deal/<id>.
    const real = render("slaBreachRowsHtml", [[{ deal_id: 801466, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-03T18:05:00Z", latency_hours: 59.9, reply_head: "Scenario E", pipedrive_url: "https://example-co.pipedrive.com/deal/801466" }]]);
    expect(real).toContain('<a class="dl-deal" href="https://example-co.pipedrive.com/deal/801466" target="_blank" rel="noreferrer">801466</a>');
    // Missing url -> plain escaped id, no anchor.
    for (const url of [null, undefined, ""]) {
      const h = render("slaCapRowsHtml", [[{ ...capRows("<b>7</b>")[0], pipedrive_url: url }]]);
      inert(h, `no url ${String(url)}`);
      expect(h).not.toContain("<a ");
      expect(h).toContain("<tr><td>&lt;b&gt;7&lt;/b&gt;</td><td><span"); // the DEAL cell itself
    }
    // Every anchor across the full page sweep is a new-tab link.
    for (const [label, html] of sweep(PAYLOADS[1])) {
      const n = (html.match(/<a /g) || []).length;
      expect((html.match(/<a class="dl-deal" href="[^"]*" target="_blank" rel="noreferrer">/g) || []).length, label).toBe(n);
    }
  });

  it("SLA-UI-008 OBSERVATION pin: a javascript: pipedrive_url is emitted as the href verbatim (no scheme filter)", () => {
    const html = render("slaBreachRowsHtml", [[{ ...breachRows(1)[0], deal_id: 1, pipedrive_url: "javascript:alert(1)" }]]);
    expect(html).toContain('<a class="dl-deal" href="javascript:alert(1)" target="_blank" rel="noreferrer">1</a>');
    const cap = render("slaCapRowsHtml", [[{ ...capRows(1)[0], deal_id: 1, pipedrive_url: " JaVaScRiPt:alert(1)" }]]);
    expect(cap).toContain('href=" JaVaScRiPt:alert(1)"');
  });

  it("SLA-UI-008 hostile ?days=&tab= query falls back to the allow-list before any render", () => {
    for (const p of PAYLOADS) {
      const q = "?" + new URLSearchParams({ days: p, tab: p }).toString();
      const run = load(q);
      run("slaReadQuery()");
      expect(run("slaUi.days")).toBe(14);
      expect(run("slaUi.tab")).toBe("overview");
      run(`slaUi.data = ${JSON.stringify(body(p))}`);
      inert(String(run("slaPageHtml(slaUi.data)")), `query ${p}`);
    }
  });

  it("SLA-UI-008 empty states and index-empty banner stay well-formed (constant copy, no data)", () => {
    const outs: [string, string][] = [
      ["breach empty", render("slaBreachRowsHtml", [[]])],
      ["cap empty", render("slaCapRowsHtml", [null])],
      ["lane empty", render("slaLaneTableHtml", [undefined, 4])],
      ["index empty", render("slaBannerHtml", [{ indexed_to: null, complete: false }])],
      ["degraded default", render("slaPageHtml", [null])],
    ];
    for (const [label, html] of outs) inert(html, label);
    expect(outs[0][1]).toContain("No deals are breaching the 4-hour target.");
    expect(outs[1][1]).toContain("No cap-locked replies detected.");
    expect(outs[2][1]).toContain("No lane metrics in this window.");
    expect(outs[3][1]).toContain("Index empty");
    expect(outs[4][1]).toContain("The SLA index could not be loaded.");
  });
});
