// SLA-UI-011 -- Query-string parsing: days defaults to 14, tab defaults to
// overview, invalid values fall back.  (public/sla.js + public/app.js, node:vm, no browser).
//
// -- WHAT IS PINNED (public/sla.js L6-11 as shipped) ----------------------
//
//   function slaReadQuery() {
//     const q = new URLSearchParams(window.location.search);
//     slaUi.days = q.get("days") === "7" ? 7 : 14;
//     const tab = q.get("tab");
//     slaUi.tab = tab === "breaching" || tab === "caplocked" ? tab : "overview";
//   }
//
//   days : 7 ONLY for the exact string "7" (the FIRST `days` value, after
//          URL-decoding); everything else -- absent, empty, "14", "10", "abc",
//          "07", "7.0", " 7", "-7", "7abc", "Infinity" -- is 14.
//   tab  : "breaching" / "caplocked" exactly (first value, case-sensitive);
//          everything else -- absent, empty, "overview", "Breaching", "bogus",
//          markup -- is "overview".
//   Both fields are overwritten on every viewSla() (no state carried over
//   from a previous visit).  The fallback is NOT written back to the address
//   bar: viewSla() never calls slaNavigate()/navigate(), so `?days=10` stays
//   in the URL while the page shows and fetches 14 (observation O1).  The API
//   is only ever asked for days=7|14, and the next slaNavigate() (any tab or
//   segment click) writes a canonical URL.
//
// -- HOW IT RUNS ----------------------------------------------------------
//
// The TASK-005-142 (SLA-UI-006) harness, unchanged: app.js + sla.js in one
// node:vm context, boot() parked on /api/me, shipped navigate()/route()/
// viewSla()/loadSla() over a recording History shim that applies pushed URLs
// to window.location, URL-keyed recording fetch, buttons parsed out of the
// rendered HTML so clicks run the shipped slaBind() handlers.  Back is
// simulated by restoring location and calling route(), which is exactly the
// popstate listener boot() installs (app.js L899: addEventListener("popstate", route)).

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

// -- SLA-UI-011 helpers ------------------------------------------------------

type Tab = "overview" | "breaching" | "caplocked";

/** Deep-link /sla<search> as an admin through the shipped route() -> viewSla(). */
async function visit(search: string) {
  const s = open(search, respondByDays);
  await s.route();
  return s;
}

/** Everything the parsed (days, tab) pair must drive on a freshly routed page. */
function expectView(s: Screen, days: 7 | 14, tab: Tab, why: string) {
  expect(s.run("slaUi.days"), `${why}: slaUi.days`).toBe(days);
  expect(typeof s.run("slaUi.days"), `${why}: days is a number`).toBe("number");
  expect(s.run("slaUi.tab"), `${why}: slaUi.tab`).toBe(tab);
  expect(s.run("state.mounted")).toBe("sla");
  expectActive(s, tab, String(days)); // exactly one segment + one tab active, no NaN/undefined/null
  const html = s.html();
  expect(html).not.toMatch(/LAST (?!7 DAYS|14 DAYS)/); // never "LAST 10 DAYS" / "LAST abc DAYS"
  if (tab === "overview") {
    expect(html, why).toContain('class="dl-tiles sla-tiles"');
    expect(html, why).toContain(`PER LANE · LAST ${days} DAYS`);
    expect(html).not.toContain("<th>DEAL</th>");
    expect(html).not.toContain("sla-cap-banner");
  } else if (tab === "breaching") {
    expect(html, why).toContain("<th>DEAL</th><th>LANE</th><th>INBOUND</th><th>FIRST REPLY</th><th>LATENCY</th><th>REPLY EXCERPT</th>");
    expect(html.match(/<tr><td><a class="dl-deal"/g), why).toHaveLength(days === 7 ? 1 : 73);
    expect(html).not.toContain("sla-tiles");
    expect(html).not.toContain("sla-cap-banner");
  } else {
    expect(html, why).toContain("sla-cap-banner");
    if (days === 14) {
      expect(html).toContain("<th>DEAL</th><th>LANE</th><th>CAP MARKER NOTE</th>");
      expect(html.match(/<tr><td><a class="dl-deal"/g)).toHaveLength(3);
    } else {
      expect(html).toContain("<strong>No cap-locked replies detected.</strong>");
    }
    expect(html).not.toContain("sla-tiles");
  }
}

/** A plain deep-link load: one fetch with the parsed days, no history written, URL untouched. */
async function expectLoad(search: string, days: 7 | 14, tab: Tab) {
  const s = await visit(search);
  const why = `/sla${search}`;
  expect(s.fetches, `${why}: API asked only for days=7|14`).toEqual([`/api/sla?days=${days}`]);
  expect(s.history, `${why}: loading never writes history`).toEqual([]);
  expect(s.loc.pathname + s.loc.search, `${why}: URL left as typed`).toBe("/sla" + search);
  expectView(s, days, tab, why);
  return s;
}

// [search, expected days] -- tab absent, so overview throughout.
const DAYS_CASES: Array<[string, 7 | 14]> = [
  ["", 14],                   // no query at all -> default
  ["?days=14", 14],
  ["?days=7", 7],
  ["?days=10", 14],           // EC-002 example
  ["?days=abc", 14],          // EC-002 example
  ["?days=", 14],
  ["?days", 14],
  ["?days=0", 14],
  ["?days=-7", 14],
  ["?days=07", 14],           // strict string compare, not Number()
  ["?days=7.0", 14],
  ["?days=7abc", 14],         // not parseInt()
  ["?days=%207", 14],         // " 7"
  ["?days=+7", 14],           // '+' decodes to a space
  ["?days=NaN", 14],
  ["?days=Infinity", 14],
  ["?days=%37", 7],           // percent-encoded "7" decodes to "7"
  ["?Days=7", 14],            // key is case-sensitive
  ["?days=7&days=14", 7],     // first value wins (same rule as the API, SLA-U-007)
  ["?days=14&days=7", 14],
  ["?days=abc&days=7", 14],
  ["?day=7", 14],
];

// [search, expected tab] -- days absent, so 14 throughout.
const TAB_CASES: Array<[string, Tab]> = [
  ["?tab=overview", "overview"],
  ["?tab=breaching", "breaching"],
  ["?tab=caplocked", "caplocked"],
  ["?tab=", "overview"],
  ["?tab", "overview"],
  ["?tab=bogus", "overview"],
  ["?tab=Breaching", "overview"],              // case-sensitive
  ["?tab=CAPLOCKED", "overview"],
  ["?tab=cap-locked", "overview"],             // the label's spelling is not a key
  ["?tab=breaching%20", "overview"],           // no trimming
  ["?tab=breaching&tab=caplocked", "breaching"], // first value wins
  ["?tab=bogus&tab=caplocked", "overview"],
  ["?Tab=caplocked", "overview"],
];

// [search, days, tab] -- both keys together, any order.
const COMBO_CASES: Array<[string, 7 | 14, Tab]> = [
  ["?days=7&tab=caplocked", 7, "caplocked"],
  ["?tab=caplocked&days=7", 7, "caplocked"],
  ["?days=7&tab=breaching", 7, "breaching"],
  ["?days=14&tab=breaching", 14, "breaching"],
  ["?days=10&tab=bogus", 14, "overview"],
  ["?days=abc&tab=breaching", 14, "breaching"], // a bad days does not drop a good tab
  ["?days=7&tab=bogus", 7, "overview"],         // a bad tab does not drop a good days
  ["?days=7&tab=overview", 7, "overview"],
  ["?days=7&tab=caplocked&utm_source=x&foo=bar", 7, "caplocked"], // unrelated keys ignored
];

describe("SLA-UI-011 Query-string parsing: days defaults to 14, tab defaults to overview, invalid values fall back", () => {
  it("SLA-UI-011 days: absent/empty -> 14; exactly '7' -> 7; every other value (10, abc, 07, 7.0, ' 7', 7abc, NaN, duplicates) -> 14, and the API is only ever asked for 7|14", async () => {
    for (const [search, days] of DAYS_CASES) await expectLoad(search, days, "overview");
  });

  it("SLA-UI-011 tab: absent/empty -> overview; exactly 'breaching'/'caplocked' select their tab; any other value (case, spelling, whitespace, duplicates) -> overview", async () => {
    for (const [search, tab] of TAB_CASES) await expectLoad(search, 14, tab);
  });

  it("SLA-UI-011 days and tab parse independently: one invalid key falls back without disturbing the other; key order and unrelated keys don't matter", async () => {
    for (const [search, days, tab] of COMBO_CASES) await expectLoad(search, days, tab);
  });

  it("SLA-UI-011 slaReadQuery() overwrites both fields on every call; there is no carry-over from the previous state", async () => {
    const s = await visit("?days=7&tab=caplocked");
    const set = (search: string) => { s.loc.search = search; s.run("slaReadQuery()"); return [s.run("slaUi.days"), s.run("slaUi.tab")]; };
    expect([s.run("slaUi.days"), s.run("slaUi.tab")]).toEqual([7, "caplocked"]);
    expect(set("")).toEqual([14, "overview"]);
    s.run(`slaUi.days = 7; slaUi.tab = "breaching"`);
    expect(set("?days=99&tab=nope")).toEqual([14, "overview"]);
    s.run(`slaUi.days = 7; slaUi.tab = "caplocked"`);
    expect(set("?tab=breaching")).toEqual([14, "breaching"]); // days absent -> 14, not the old 7
    expect(set("?days=7")).toEqual([7, "overview"]);          // tab absent -> overview, not the old breaching
    // slaReadQuery() itself writes nothing.
    expect(s.history).toEqual([]);
  });

  it("SLA-UI-011 navigating to a bare /sla after a 7-day cap-locked view resets to 14 / overview; Back (popstate -> route) restores 7 / cap-locked from the URL", async () => {
    const s = await expectLoad("?days=7&tab=caplocked", 7, "caplocked");
    // The rail's Reply SLA link is href="/sla" -> onClick -> navigate("/sla").
    s.run(`navigate("/sla")`);
    await s.flush();
    expect(s.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla" }]);
    expect(s.fetches).toEqual(["/api/sla?days=7", "/api/sla?days=14"]);
    expectView(s, 14, "overview", "bare /sla after 7d caplocked");
    // Back: the browser restores the old URL and fires popstate, whose listener is route().
    s.loc.search = "?days=7&tab=caplocked";
    await s.route();
    expect(s.fetches.at(-1)).toBe("/api/sla?days=7");
    expectView(s, 7, "caplocked", "Back to ?days=7&tab=caplocked");
    // Forward to an invalid shared link.
    s.run(`navigate("/sla?days=10&tab=bogus")`);
    await s.flush();
    expect(s.fetches.at(-1)).toBe("/api/sla?days=14");
    expectView(s, 14, "overview", "?days=10&tab=bogus after 7d caplocked");
  });

  it("SLA-UI-011 EC-002 recovery: ?days=10&tab=bogus renders 14 / overview but leaves the address bar alone; the next tab/segment click writes a canonical URL", async () => {
    const s = await expectLoad("?days=10&tab=bogus", 14, "overview");
    expect(s.loc.search, "fallback is not written back (no replaceState)").toBe("?days=10&tab=bogus");

    // Refresh keeps the fallback: same days=14 fetch, no history, URL still as typed.
    await s.click("refresh", "refresh");
    expect(s.fetches).toEqual(["/api/sla?days=14", "/api/sla?days=14"]);
    expect(s.history).toEqual([]);
    expect(s.loc.search).toBe("?days=10&tab=bogus");
    expectView(s, 14, "overview", "after Refresh");

    // Clicking the already-lit "14 days" still navigates, because the canonical URL differs from the typed one.
    await s.click("days", "14");
    expect(s.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=14" }]);
    expect(s.loc.pathname + s.loc.search).toBe("/sla?days=14");
    expectView(s, 14, "overview", "after 14 days click");

    // The user picks the 7-day window, then the Breaching tab: both URLs canonical.
    await s.click("days", "7");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: "https://outbound-deck.test/sla?days=7" });
    expectView(s, 7, "overview", "after 7 days click");
    await s.click("tab", "breaching");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: "https://outbound-deck.test/sla?days=7&tab=breaching" });
    expectView(s, 7, "breaching", "after Breaching click");

    // Back three times: ?days=7 -> ?days=14 -> the original invalid link, which falls back again.
    for (const [search, days] of [["?days=7", 7], ["?days=14", 14], ["?days=10&tab=bogus", 14]] as const) {
      s.loc.search = search;
      await s.route();
      expect(s.fetches.at(-1)).toBe(`/api/sla?days=${days}`);
      expectView(s, days, "overview", `Back to ${search}`);
    }
    // Only the 7|14 values ever reach the API (respondByDays asserts this on every call too).
    expect(new Set(s.fetches)).toEqual(new Set(["/api/sla?days=14", "/api/sla?days=7"]));
    expect(s.history.every((h) => h.method === "pushState")).toBe(true);

    // From the fallback, a tab click writes days=14 explicitly.
    const t = await visit("?days=abc");
    await t.click("tab", "caplocked");
    expect(t.history).toEqual([{ method: "pushState", url: "https://outbound-deck.test/sla?days=14&tab=caplocked" }]);
    expectView(t, 14, "caplocked", "caplocked click from ?days=abc");
  });

  it("SLA-UI-011 hostile query values never reach the markup: they are dropped by the whitelist, not echoed", async () => {
    const hostile = [
      "?days=%3Cscript%3Ealert(1)%3C%2Fscript%3E&tab=%22%3E%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E",
      "?days=7%22%20onmouseover%3D%22x&tab=caplocked%22%3E%3Cb%3E",
      "?tab=__proto__&days=constructor",
    ];
    for (const search of hostile) {
      const s = await expectLoad(search, 14, "overview");
      const html = s.html();
      for (const bad of ["<script", "<img", "onerror", "onmouseover", "alert(", "__proto__", "constructor"]) {
        expect(html, `${search}: ${bad}`).not.toContain(bad);
      }
      expect(html.match(/data-sla-tab="([^"]*)"/g)).toEqual(['data-sla-tab="overview"', 'data-sla-tab="breaching"', 'data-sla-tab="caplocked"']);
      expect(html.match(/data-sla-days="([^"]*)"/g)).toEqual(['data-sla-days="7"', 'data-sla-days="14"']);
    }
  });
});
