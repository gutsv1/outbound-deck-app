// SLA-UI-006 -- Tabs and 7/14 segment: labels with counts, active classes, URL
// written on change.  QA suite for TASK-005-142 (independent of the shipped
// sdrops.ui.test.ts).
//
// -- WHAT IS PINNED (public/sla.js + public/app.js as shipped) ------------
//
// slaHeadHtml(days, tab, data)  (sla.js L80-87)
//   tabs     : "Overview" | "Breaching 4h · N" | "Cap-locked replies · N"
//              N = (data.breaches || []).length / (data.cap_locked || []).length
//              -- the LIST LENGTHS, not overall.breaching (see O2 in the README)
//   segment  : "7 days" | "14 days"
//   active   : class "seg-btn is-on" + aria-pressed="true" on the one tab whose
//              key === tab and the one segment whose value === days; the others
//              are "seg-btn" + aria-pressed="false".  CSS styles
//              .seg-btn[aria-pressed="true"] (app.css L1111); "is-on" carries no
//              rule of its own in app.css but is the class the markup emits.
//
// slaBind() (sla.js L95-103) + slaNavigate() (L12-17) + navigate() (app.js L404-409)
//   days click : slaUi.days = 7|14, slaUi.tab = "overview" (RESET), slaNavigate()
//   tab click  : slaUi.tab = key, slaNavigate()
//   slaNavigate: navigate("/sla?days=<d>" + (tab !== "overview" ? "&tab=<tab>" : ""))
//   navigate   : returns early when pathname+search is unchanged; otherwise
//                window.history.pushState({}, "", url) (never replaceState)
//                and then route() -> viewSla() -> slaReadQuery() + skeleton +
//                loadSla() -> api("/api/sla?days=<d>") -> full re-render + slaBind().
//   => BOTH a tab change and a days change write the URL with pushState and
//      re-fetch GET /api/sla?days=N (the tab is not sent to the API).  There is
//      no fetch-free re-render path for a tab change in the shipped code.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern: public/app.js and
// public/sla.js loaded into one node:vm context.  boot() fires at load (the
// shim's document.readyState is "complete") and parks on a never-settling
// fetch("/api/me"); every other fetch answers from a URL-keyed responder.  The
// shipped navigate() is NOT replaced -- window.history is a recording shim
// that applies the pushed URL to window.location, exactly as a browser would,
// so slaReadQuery() reads back what slaNavigate() wrote.  #app / #sla-root are
// fake elements whose innerHTML is a string; the buttons slaBind() binds are
// parsed out of the rendered HTML, so the handlers the tests click are the
// shipped ones attached to the shipped markup.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Body = Record<string, unknown>;

type Btn = {
  kind: "days" | "tab" | "refresh";
  key: string;
  label: string;
  cls: string;
  on: boolean;
  pressed: string | undefined;
  attrs: Record<string, string>;
  dataset: Record<string, string>;
  handlers: Array<() => void>;
  addEventListener: (type: string, fn: () => void) => void;
  click: () => void;
};

/** Every <button> in an HTML string, as a fake element slaBind() can bind. */
function parseButtons(html: string): Btn[] {
  const out: Btn[] = [];
  for (const m of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const dataset: Record<string, string> = {};
    for (const k of Object.keys(attrs)) {
      if (k.startsWith("data-")) dataset[k.slice(5).replace(/-([a-z])/g, (_s, c: string) => c.toUpperCase())] = attrs[k];
    }
    const cls = attrs.class || "";
    const kind: Btn["kind"] | null = "data-sla-days" in attrs ? "days" : "data-sla-tab" in attrs ? "tab" : /\bsla-refresh\b/.test(cls) ? "refresh" : null;
    if (!kind) continue;
    const btn: Btn = {
      kind, key: attrs["data-sla-days"] ?? attrs["data-sla-tab"] ?? "refresh", label: m[2], cls,
      on: /\bis-on\b/.test(cls), // Fix round 5b-2 (F119b, on purpose): a tab is role=tab + aria-selected,
      // a 7/14 segment keeps aria-pressed.
      pressed: attrs["data-sla-tab"] !== undefined ? attrs["aria-selected"] : attrs["aria-pressed"], attrs, dataset, handlers: [],
      addEventListener(type, fn) { if (type === "click") btn.handlers.push(fn); },
      click() { expect(btn.handlers.length, `${kind}=${btn.key} has a click handler bound by slaBind()`).toBeGreaterThan(0); for (const h of btn.handlers) h(); },
    };
    out.push(btn);
  }
  return out;
}

type Screen = ReturnType<typeof open>;

/** Boots app.js + sla.js in a vm, routes to /sla<search> as an admin. */
function open(search: string, respond: (url: string) => Body) {
  const fetches: string[] = [];
  const history: { method: string; url: string }[] = [];
  const loc = {
    pathname: "/sla", search, origin: "https://outbound-deck.test",
    replace(href: string) { history.push({ method: "location.replace", url: href }); },
  };
  const apply = (url: unknown) => { const u = new URL(String(url), loc.origin); loc.pathname = u.pathname; loc.search = u.search; };
  let live: Btn[] = [];
  const root = {
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v: string) { this._html = v; live = parseButtons(v); },
  };
  const app = {
    className: "", textContent: "", _html: "",
    get innerHTML() { return this._html; },
    // Overwriting #app destroys the previous #sla-root and its buttons, as in a browser.
    set innerHTML(v: string) { this._html = v; root._html = ""; live = []; },
  };
  const signout = { addEventListener() {} };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: (url: string) => {
      if (url === "/api/me") return new Promise(() => {}); // parks boot()
      fetches.push(String(url));
      const body = respond(String(url));
      return Promise.resolve({ status: 200, ok: true, json: async () => body });
    },
    document: {
      readyState: "complete",
      querySelector: (sel: string) =>
        sel === "#app" ? app : sel === "#signout" ? signout : sel === "#sla-root" ? (app._html.includes('id="sla-root"') ? root : null) : null,
      querySelectorAll: (sel: string) =>
        live.filter((b) => (sel === "[data-sla-days]" ? b.kind === "days" : sel === "[data-sla-tab]" ? b.kind === "tab" : sel === ".sla-refresh" ? b.kind === "refresh" : false)),
      addEventListener() {},
      body: {},
    },
    window: {
      addEventListener() {},
      location: loc,
      history: {
        pushState: (_s: unknown, _t: string, url: unknown) => { history.push({ method: "pushState", url: String(url) }); apply(url); },
        replaceState: (_s: unknown, _t: string, url: unknown) => { history.push({ method: "replaceState", url: String(url) }); apply(url); },
      },
    },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
  const btn = (kind: Btn["kind"], key: string) => {
    const b = live.find((x) => x.kind === kind && x.key === key);
    expect(b, `rendered button ${kind}=${key}`).toBeDefined();
    return b!;
  };
  return {
    run, flush, fetches, history, loc, app, root,
    html: () => root.innerHTML,
    buttons: () => live,
    tabs: () => live.filter((b) => b.kind === "tab"),
    segs: () => live.filter((b) => b.kind === "days"),
    btn,
    async click(kind: Btn["kind"], key: string) { btn(kind, key).click(); await flush(); },
    async route() { run("route()"); await flush(); },
  };
}

// -- /api/sla-shaped bodies (spec §4.3) -------------------------------------

const breach = (i: number) => ({
  deal_id: 845000 + i, lane: i % 2 ? "plqi" : "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-01T18:05:00Z",
  latency_hours: 11.9, open_hours: null, reply_head: "Scenario E (r331-P1-B6): Recent contact.", pipedrive_url: `https://example-co.pipedrive.com/deal/${845000 + i}`,
});
const cap = (i: number) => ({
  deal_id: 838000 + i, lane: "westi", cap_at: "2026-09-20T01:54:01Z", cap_head: "FU#5 cap-final sent 2026-09-20 UTC.",
  inbound_after_cap_at: "2026-09-23T20:31:00Z", gap_hours: 90.6, reply_after_cap_at: null, reply_after_cap_head: null,
  pipedrive_url: `https://example-co.pipedrive.com/deal/${838000 + i}`,
});
const lane = (key: string, label: string, p90: number | null) => ({ lane: key, label, inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: p90, breaching: 1 });

function body(days: 7 | 14, nBreach: number, nCap: number, over: Body = {}): Body {
  return {
    ok: true, days, breach_hours: 4, indexed_to: "2026-10-05T14:31:05Z", complete: true,
    window: { from: "2026-09-21T00:00:00Z", to: "2026-10-05T14:40:02Z" },
    overall: { inbound: 771, answered: 724, unanswered: 47, p50_hours: 0.5, p90_hours: 4.3, breaching: nBreach },
    lanes: [lane("westi", "Westi", 3.9), lane("plqi", "Plqi", 4.6), lane("unmapped", "Unmapped", 6.2)],
    breaches: Array.from({ length: nBreach }, (_, i) => breach(i)),
    cap_locked: Array.from({ length: nCap }, (_, i) => cap(i)),
    ...over,
  };
}

/** 14 d answers like mockup C/D (73 breaches, 3 cap-locked); 7 d answers with different counts. */
const respondByDays = (url: string): Body => {
  expect(url).toMatch(/^\/api\/sla\?days=(7|14)$/); // the tab is never sent to the API
  return url.endsWith("days=7") ? body(7, 1, 0) : body(14, 73, 3);
};

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/>null</);
  expect(html).not.toMatch(/· null|· NaN/);
};

/** The active-state invariants every rendered head must satisfy. */
function expectActive(s: Screen, tab: string, days: string) {
  const tabs = s.tabs(), segs = s.segs();
  expect(tabs.map((b) => b.key)).toEqual(["overview", "breaching", "caplocked"]);
  expect(segs.map((b) => b.key)).toEqual(["7", "14"]);
  expect(tabs.filter((b) => b.on).map((b) => b.key), "exactly one tab is-on").toEqual([tab]);
  expect(segs.filter((b) => b.on).map((b) => b.key), "exactly one segment is-on").toEqual([days]);
  expect(tabs.filter((b) => b.pressed === "true").map((b) => b.key)).toEqual([tab]);
  expect(segs.filter((b) => b.pressed === "true").map((b) => b.key)).toEqual([days]);
  for (const b of [...tabs, ...segs]) {
    expect(b.cls).toBe(b.on ? "seg-btn is-on" : "seg-btn");
    expect(b.pressed).toBe(b.on ? "true" : "false");
    expect(b.attrs.type).toBe("button");
  }
  const html = s.html();
  expect(html.match(/\bis-on\b/g), "is-on appears exactly twice on the page").toHaveLength(2);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html.match(/aria-pressed="false"/g)).toHaveLength(1);
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(html.match(/aria-selected="false"/g)).toHaveLength(2);
  for (const b of tabs) {
    expect(b.attrs.role).toBe("tab");
    expect(b.attrs.tabindex).toBe(b.on ? "0" : "-1");
    expect(b.attrs["aria-pressed"]).toBeUndefined();
  }
  clean(html);
}

describe("SLA-UI-006 Tabs and 7/14 segment: labels with counts, active classes, URL written on change", () => {
  it("SLA-UI-006 initial render: tab and segment labels verbatim with counts from the body; Overview + 14 days active (mockup C)", async () => {
    const s = open("?days=14", respondByDays);
    await s.route();
    expect(s.fetches).toEqual(["/api/sla?days=14"]);
    expect(s.history).toEqual([]); // loading does not write history
    // The three tab labels, verbatim, in mockup order, counts = list lengths (73 breaches, 3 cap-locked = mockup C/D).
    expect(s.tabs().map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 73", "Cap-locked replies · 3"]);
    expect(s.segs().map((b) => b.label)).toEqual(["7 days", "14 days"]);
    expect(s.btn("refresh", "refresh").label).toBe("Refresh");
    expectActive(s, "overview", "14");
    // Exact markup of the two groups.
    const html = s.html();
    expect(html).toContain('<div class="seg" role="group" aria-label="SLA window"><button type="button" class="seg-btn" data-sla-days="7" aria-pressed="false">7 days</button><button type="button" class="seg-btn is-on" data-sla-days="14" aria-pressed="true">14 days</button></div><span class="sla-indexed">notes indexed to 2026-10-05 14:31Z</span><button class="btn-ghost sla-refresh" type="button">Refresh</button>'); // F36: mockup C's 'notes indexed to' stamp
    expect(html).toContain('<div class="seg sla-tabs" role="tablist" aria-label="Reply SLA views"><button type="button" role="tab" id="sla-tab-overview" class="seg-btn is-on" data-sla-tab="overview" aria-selected="true" aria-controls="sla-panel" tabindex="0">Overview</button><button type="button" role="tab" id="sla-tab-breaching" class="seg-btn" data-sla-tab="breaching" aria-selected="false" aria-controls="sla-panel" tabindex="-1">Breaching 4h · 73</button><button type="button" role="tab" id="sla-tab-caplocked" class="seg-btn" data-sla-tab="caplocked" aria-selected="false" aria-controls="sla-panel" tabindex="-1">Cap-locked replies · 3</button></div>'); // F119b
    expect(html).toContain('<div class="page-head"><div><h1 class="page-title">Reply SLA</h1>'); // F50: no SDR OPS eyebrow
    // Overview body: tiles + lane table, no breach/cap table.
    expect(html).toContain('class="dl-tiles sla-tiles"');
    expect(html).toContain("PER LANE · LAST 14 DAYS");
    expect(html).not.toContain("<th>DEAL</th>");
    expect(html).not.toContain("sla-cap-banner");
    // dataset the handlers read (b.dataset.slaDays / b.dataset.slaTab).
    expect(s.segs().map((b) => b.dataset.slaDays)).toEqual(["7", "14"]);
    expect(s.tabs().map((b) => b.dataset.slaTab)).toEqual(["overview", "breaching", "caplocked"]);
  });

  it("SLA-UI-006 tab click writes ?days=14&tab=… with history.pushState (never replaceState) and re-fetches GET /api/sla?days=14", async () => {
    const s = open("?days=14", respondByDays);
    await s.route();
    const before = s.html();

    await s.click("tab", "breaching");
    expect(s.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=14&tab=breaching" }]);
    expect(s.loc.pathname + s.loc.search).toBe("/sla?days=14&tab=breaching");
    expect(s.fetches, "a tab change re-fetches (navigate -> route -> viewSla -> loadSla)").toEqual(["/api/sla?days=14", "/api/sla?days=14"]);
    expect(s.html()).not.toBe(before);
    expectActive(s, "breaching", "14");
    expect(s.tabs().map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 73", "Cap-locked replies · 3"]);
    expect(s.html()).toContain("<th>DEAL</th><th>LANE</th><th>INBOUND</th><th>FIRST REPLY</th><th>LATENCY</th><th>REPLY EXCERPT</th>");
    expect(s.html().match(/<tr><td><a class="dl-deal"/g)).toHaveLength(73);
    expect(s.html()).not.toContain("sla-tiles");

    await s.click("tab", "caplocked");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: "https://outbound-deck.test/sla?days=14&tab=caplocked" });
    expect(s.loc.search).toBe("?days=14&tab=caplocked");
    expect(s.fetches).toHaveLength(3);
    expectActive(s, "caplocked", "14");
    expect(s.html()).toContain("sla-cap-banner");
    expect(s.html()).toContain("<th>DEAL</th><th>LANE</th><th>CAP MARKER NOTE</th>");
    expect(s.html().match(/<tr><td><a class="dl-deal"/g)).toHaveLength(3);

    // Back to Overview: the tab key is dropped from the query, days stays.
    await s.click("tab", "overview");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: "https://outbound-deck.test/sla?days=14" });
    expect(s.loc.search).toBe("?days=14");
    expect(s.fetches).toHaveLength(4);
    expectActive(s, "overview", "14");
    expect(s.html()).toContain("sla-tiles");
    expect(s.history.map((h) => h.method)).toEqual(["pushState", "pushState", "pushState"]);
    expect(s.fetches.every((u) => u === "/api/sla?days=14")).toBe(true);
  });

  it("SLA-UI-006 days click writes ?days=7 / ?days=14 with pushState, re-fetches with the new days, and the counts follow the new body", async () => {
    const s = open("?days=14", respondByDays);
    await s.route();
    expectActive(s, "overview", "14");

    await s.click("days", "7");
    expect(s.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=7" }]);
    expect(s.loc.search).toBe("?days=7");
    expect(s.fetches).toEqual(["/api/sla?days=14", "/api/sla?days=7"]);
    expectActive(s, "overview", "7");
    // Counts come from the 7-day body (1 breach, 0 cap-locked), not from the previous render.
    expect(s.tabs().map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 1", "Cap-locked replies · 0"]);
    expect(s.html()).toContain("PER LANE · LAST 7 DAYS");

    await s.click("days", "14");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: "https://outbound-deck.test/sla?days=14" });
    expect(s.loc.search).toBe("?days=14");
    expect(s.fetches).toEqual(["/api/sla?days=14", "/api/sla?days=7", "/api/sla?days=14"]);
    expectActive(s, "overview", "14");
    expect(s.tabs().map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 73", "Cap-locked replies · 3"]);
    expect(s.html()).toContain("PER LANE · LAST 14 DAYS");
    expect(s.history.every((h) => h.method === "pushState")).toBe(true);
  });

  it("SLA-UI-006 (F39, fix round 4) a days click from a list tab KEEPS the tab and carries ?tab= into the URL", async () => {
    // Deep link onto the cap-locked tab, 14 days (mockup D).
    const s = open("?days=14&tab=caplocked", respondByDays);
    await s.route();
    expectActive(s, "caplocked", "14");
    await s.click("days", "7");
    // ST-012 / CSR-004 / E2E-SLA-UX-D-003: the cap-locked tab survives a days switch.
    expect(s.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=7&tab=caplocked" }]);
    expect(s.loc.search).toBe("?days=7&tab=caplocked");
    expect(s.fetches).toEqual(["/api/sla?days=14", "/api/sla?days=7"]);
    expectActive(s, "caplocked", "7");
    expect(s.html()).toContain("sla-cap-banner");

    // The same from the breaching tab at 7 days -> 14 days.
    const t = open("?days=7&tab=breaching", respondByDays);
    await t.route();
    expectActive(t, "breaching", "7");
    await t.click("days", "14");
    expect(t.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=14&tab=breaching" }]);
    expectActive(t, "breaching", "14");
  });

  it("SLA-UI-006 clicking the already-active tab or segment is a no-op: no history entry, no fetch, same HTML (navigate() short-circuit)", async () => {
    const s = open("?days=14", respondByDays);
    await s.route();
    const html = s.html();
    await s.click("days", "14");
    await s.click("tab", "overview");
    expect(s.history).toEqual([]);
    expect(s.fetches).toEqual(["/api/sla?days=14"]);
    expect(s.html()).toBe(html);
    expectActive(s, "overview", "14");

    const t = open("?days=7&tab=caplocked", respondByDays);
    await t.route();
    const h7 = t.html();
    await t.click("tab", "caplocked");
    await t.click("days", "7"); // F39: the tab is kept, so the URL is unchanged -> no-op
    expect(t.history).toEqual([]);
    expect(t.fetches).toEqual(["/api/sla?days=7"]);
    expect(t.html()).toBe(h7);
    expectActive(t, "caplocked", "7");
  });

  it("SLA-UI-006 Refresh re-fetches the same days without touching the URL or history", async () => {
    const s = open("?days=7&tab=breaching", respondByDays);
    await s.route();
    await s.click("refresh", "refresh");
    expect(s.fetches).toEqual(["/api/sla?days=7", "/api/sla?days=7"]);
    expect(s.history).toEqual([]);
    expect(s.loc.search).toBe("?days=7&tab=breaching");
    expectActive(s, "breaching", "7");
  });

  it("SLA-UI-006 slaHeadHtml: exactly one active per group for all 3 tabs × 2 windows; counts from the body (missing/empty/null -> 0, 200/100 at the cap)", () => {
    const s = open("", () => body(14, 0, 0));
    const head = (days: number, tab: string, data: unknown) => {
      s.run(`globalThis.__d = ${JSON.stringify(data)}`);
      return String(s.run(`slaHeadHtml(${days}, ${JSON.stringify(tab)}, __d)`));
    };
    const parse = (html: string) => parseButtons(html);
    for (const tab of ["overview", "breaching", "caplocked"]) {
      for (const days of [7, 14]) {
        const b = parse(head(days, tab, body(days as 7 | 14, 2, 1)));
        expect(b.filter((x) => x.kind === "tab" && x.on).map((x) => x.key)).toEqual([tab]);
        expect(b.filter((x) => x.kind === "days" && x.on).map((x) => x.key)).toEqual([String(days)]);
        expect(b.filter((x) => x.pressed === "true")).toHaveLength(2);
        expect(b.filter((x) => x.kind === "tab").map((x) => x.label)).toEqual(["Overview", "Breaching 4h · 2", "Cap-locked replies · 1"]);
      }
    }
    const labels = (html: string) => parse(html).filter((x) => x.kind === "tab").map((x) => x.label);
    // Counts are the list lengths; absent or null lists count as 0; no NaN / undefined.
    expect(labels(head(14, "overview", undefined))).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    expect(labels(head(14, "overview", null))).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    expect(labels(head(14, "overview", {}))).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    expect(labels(head(14, "overview", { breaches: null, cap_locked: null }))).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    expect(labels(head(14, "overview", { breaches: [], cap_locked: [] }))).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    expect(labels(head(14, "overview", body(14, 200, 100)))).toEqual(["Overview", "Breaching 4h · 200", "Cap-locked replies · 100"]);
    // The count is the LIST length even when overall.breaching says otherwise (lists are capped server-side at 200/100).
    expect(labels(head(14, "overview", body(14, 5, 2, { overall: { inbound: 1, answered: 1, unanswered: 0, p50_hours: 1, p90_hours: 1, breaching: 999 } }))))
      .toEqual(["Overview", "Breaching 4h · 5", "Cap-locked replies · 2"]);
    for (const h of [head(14, "overview", undefined), head(7, "caplocked", {}), head(14, "breaching", body(14, 200, 100))]) {
      clean(h);
      expect(h).toMatch(/Breaching 4h · \d+<\/button>/);
      expect(h).toMatch(/Cap-locked replies · \d+<\/button>/);
      expect(h).toContain('<h1 class="page-title">Reply SLA</h1>');
      expect(h).toContain("Inbound replies → first AI reply latency by lane.");
    }
  });

  it("SLA-UI-006 labels are built through esc() from constants: the head carries no interpolated body text and no markup from the body", () => {
    // A hostile body: HTML in every string field. Nothing from it may reach the head.
    const evil = body(14, 1, 1, {
      days: '<img src=x onerror=alert(1)>', error: '"><script>alert(2)</script>', indexed_to: "<img src=y>",
      lanes: [lane("westi", "<b>Westi</b>", 3.9)],
      breaches: [{ ...breach(0), reply_head: "<img src=z onerror=alert(3)>", lane: "<i>" }],
      cap_locked: [{ ...cap(0), cap_head: "<script>alert(4)</script>" }],
    });
    const s = open("?days=14", () => evil);
    return s.route().then(() => {
      const head = s.html().slice(0, s.html().indexOf('<div class="seg sla-tabs"') + 400);
      expect(head).not.toMatch(/<img|<script/); // raw hostile tags only (<b>/<i> are the tiles' and bar's own markup); "&lt;img … onerror…&gt;" is inert
      expect(s.tabs().map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 1", "Cap-locked replies · 1"]);
      expect(s.segs().map((b) => b.label)).toEqual(["7 days", "14 days"]);
      // days/tab in the head come from slaUi (the URL), not from the body's `days`.
      expectActive(s, "overview", "14");
      expect(s.html()).not.toMatch(/<img|<script/); // raw hostile tags only (<b>/<i> are the tiles' and bar's own markup); "&lt;img … onerror…&gt;" is inert
      expect(s.html()).toContain("&lt;b&gt;Westi&lt;/b&gt;"); // the lane table escapes the hostile label -> the shipped esc() is the one in play
      // The same hostile body on the two list tabs: the head is byte-identical apart from the active tab, nothing leaks.
      return s.click("tab", "breaching").then(() => {
        expect(s.html()).not.toMatch(/<img|<script/); // raw hostile tags only (<b>/<i> are the tiles' and bar's own markup); "&lt;img … onerror…&gt;" is inert
        expect(s.html()).toContain("&lt;img src=z onerror=alert(3)&gt;");
        expectActive(s, "breaching", "14");
        return s.click("tab", "caplocked");
      }).then(() => {
        expect(s.html()).not.toMatch(/<img|<script/); // raw hostile tags only (<b>/<i> are the tiles' and bar's own markup); "&lt;img … onerror…&gt;" is inert
        expect(s.html()).toContain("&lt;script&gt;alert(4)&lt;/script&gt;");
        expectActive(s, "caplocked", "14");
      });
    });
  });
});
