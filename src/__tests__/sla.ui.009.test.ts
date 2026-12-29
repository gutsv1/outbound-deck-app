// SLA-UI-009 -- Empty states per tab and degraded panel on sla_unavailable /
// bad_days.  QA suite for TASK-005-145 (independent of the shipped
// sdrops.ui.test.ts).
//
// -- WHAT IS PINNED (public/sla.js + public/app.js as shipped) ------------
//
// Empty states (slaEmpty, sla.js L30-32): one shape for every tab --
//   <div class="empty-sm"><strong>{copy}</strong>
//     <span>Try another window or return after the note indexer has caught up.</span></div>
//   Overview   (lanes empty)      : "No lane metrics in this window."  (tiles still render, zeros)
//   Breaching  (breaches empty)   : "No deals are breaching the 4-hour target."
//   Cap-locked (cap_locked empty) : the "How this is detected." banner + "No cap-locked replies detected."
//
// Degraded panel (slaPageHtml L89), drawn whenever the body is falsy or ok === false:
//   <div class="panel"><div class="degraded"><h3>Reply SLA unavailable</h3>
//     <p>{esc(data.error) || "The SLA index could not be loaded."}</p>
//     <button class="btn-ghost sla-refresh" type="button">Try again</button></div></div>
//   -- the <p> is the RAW error code ("sla_unavailable" / "bad_days" / "admin_required");
//      503 and 400 differ ONLY in that word.  No head, no tabs, no 7/14 segment.
//   loadSla() (L104-114) never looks at res.status / res.ok: it renders whatever
//   JSON came back.  fetch rejecting or res.json() throwing -> catch ->
//   { ok:false, error:"sla_unavailable" }.
//
// 401 (app.js api() L166-179): toSignIn() = window.location.replace("/signin"),
//   then throws -> loadSla's catch paints the degraded panel behind the redirect.
// 403 for a member: route() L443-446 draws viewForbidden("Reply SLA", SDROPS_WHY)
//   without fetching.  A 403 body reaching an ADMIN session (role revoked mid-
//   session) is NOT the forbidden view: it is the degraded panel with "admin_required".
//
// Harness = the SLA-UI-006 node:vm harness with a responder that
// can answer any status, reject, or answer a non-JSON body.

import fs from "node:fs";
import vm from "node:vm";

// Fix round 5 (F70, on purpose): mockup D's ringed info icon leads the banner
// and excerpt/head text sits in a 2-line .sla-clamp span inside its cell.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

type Body = unknown;
type Reply = { status: number; body?: Body; badJson?: boolean } | { reject: Error };

type Btn = {
  kind: "days" | "tab" | "refresh";
  key: string;
  label: string;
  cls: string;
  handlers: Array<() => void>;
  addEventListener: (type: string, fn: () => void) => void;
  click: () => void;
};

function parseButtons(html: string): Btn[] {
  const out: Btn[] = [];
  for (const m of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const cls = attrs.class || "";
    const kind: Btn["kind"] | null = "data-sla-days" in attrs ? "days" : "data-sla-tab" in attrs ? "tab" : /\bsla-refresh\b/.test(cls) ? "refresh" : null;
    if (!kind) continue;
    const btn: Btn = {
      kind, key: attrs["data-sla-days"] ?? attrs["data-sla-tab"] ?? "refresh", label: m[2], cls, handlers: [],
      addEventListener(type, fn) { if (type === "click") btn.handlers.push(fn); },
      click() { expect(btn.handlers.length, `${kind}=${btn.key} has a click handler bound by slaBind()`).toBeGreaterThan(0); for (const h of btn.handlers) h(); },
    };
    (btn as Btn & { dataset: Record<string, string> }).dataset = { slaDays: attrs["data-sla-days"], slaTab: attrs["data-sla-tab"] } as Record<string, string>;
    out.push(btn);
  }
  return out;
}

/** Boots app.js + sla.js in a vm, routes to /sla<search> as `role`. */
function open(search: string, respond: (url: string, n: number) => Reply, role = "admin") {
  const fetches: string[] = [];
  const replaced: string[] = [];
  const loc = {
    pathname: "/sla", search, origin: "https://outbound-deck.test",
    replace(href: string) { replaced.push(href); },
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
    set innerHTML(v: string) { this._html = v; root._html = ""; live = []; },
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: (url: string) => {
      if (url === "/api/me") return new Promise(() => {}); // parks boot()
      fetches.push(String(url));
      const r = respond(String(url), fetches.length);
      if ("reject" in r) return Promise.reject(r.reject);
      return Promise.resolve({
        status: r.status, ok: r.status >= 200 && r.status < 300,
        json: async () => { if (r.badJson) throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"); return r.body; },
      });
    },
    document: {
      readyState: "complete",
      querySelector: (sel: string) =>
        sel === "#app" ? app : sel === "#signout" ? { addEventListener() {} } : sel === "#sla-root" ? (app._html.includes('id="sla-root"') ? root : null) : null,
      querySelectorAll: (sel: string) =>
        live.filter((b) => (sel === "[data-sla-days]" ? b.kind === "days" : sel === "[data-sla-tab]" ? b.kind === "tab" : sel === ".sla-refresh" ? b.kind === "refresh" : false)),
      addEventListener() {},
      body: {},
    },
    window: {
      addEventListener() {},
      location: loc,
      history: { pushState: (_s: unknown, _t: string, url: unknown) => apply(url), replaceState: (_s: unknown, _t: string, url: unknown) => apply(url) },
    },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = ${JSON.stringify(role === "admin" ? { email: "pedro@westpeak.example", role, client_id: null } : { email: "m@client.com", role, client_id: 583, client_name: "Acme" })}`);
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
  return {
    run, flush, fetches, replaced, loc, app, root,
    html: () => root.innerHTML,
    buttons: () => live,
    async click(kind: Btn["kind"], key: string) {
      const b = live.find((x) => x.kind === kind && x.key === key);
      expect(b, `rendered button ${kind}=${key}`).toBeDefined();
      b!.click(); await flush();
    },
    async route() { run("route()"); await flush(); },
  };
}

// -- bodies (spec §4.3) ------------------------------------------------------

const breach = (i: number) => ({
  deal_id: 845000 + i, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-01T18:05:00Z",
  latency_hours: 11.9, open_hours: null, reply_head: "Scenario E", pipedrive_url: `https://example-co.pipedrive.com/deal/${845000 + i}`,
});
const cap = (i: number) => ({
  deal_id: 838000 + i, lane: "westi", cap_at: "2026-09-20T01:54:01Z", cap_head: "FU#5 cap-final sent.",
  inbound_after_cap_at: "2026-09-23T20:31:00Z", gap_hours: 90.6, reply_after_cap_at: null, reply_after_cap_head: null,
  pipedrive_url: `https://example-co.pipedrive.com/deal/${838000 + i}`,
});
const lane = (key: string, label: string) => ({ lane: key, label, inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: 3.9, breaching: 1 });

/** A complete, indexed window (no banner) -- so the empty states are not SLA-UI-002's empty-index case. */
function full(over: Record<string, unknown> = {}) {
  return {
    ok: true, days: 14, breach_hours: 4, indexed_to: "2026-10-05T14:31:05Z", complete: true,
    window: { from: "2026-09-21T00:00:00Z", to: "2026-10-05T14:40:02Z" },
    overall: { inbound: 12, answered: 10, unanswered: 2, p50_hours: 0.5, p90_hours: 3.9, breaching: 2 },
    lanes: [lane("westi", "Westi"), lane("unmapped", "Unmapped")],
    breaches: [breach(0), breach(1)],
    cap_locked: [cap(0)],
    ...over,
  };
}
/** Zero rows everywhere, index complete. */
const zero = (over: Record<string, unknown> = {}) =>
  full({ overall: { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 }, lanes: [], breaches: [], cap_locked: [], ...over });

// F36: the routed bodies here are complete, so the subline no longer blames the indexer.
const EMPTY_SUB = "<span>Nothing in this window. Try the other one.</span>";
const emptyHtml = (copy: string) => `<div class="empty-sm"><strong>${copy}</strong>${EMPTY_SUB}</div>`;
const EMPTY_OVERVIEW = emptyHtml("No lane metrics in this window.");
const EMPTY_BREACHING = emptyHtml("No deals are breaching the 4-hour target.");
const EMPTY_CAPLOCKED = emptyHtml("No cap-locked replies detected.");
// F54 (fix round 4): blue info paragraph, 'lower bound.' bold.
const CAP_BANNER = '<div class="notice notice-info sla-cap-banner"><div class="notice-ico notice-ico-info"></div><p><strong>How this is detected.</strong> A deal appears here when an Adam Stone note mentions cap-final, GATE-HOLD or zero-send and a later note on the same deal records a prospect reply. Pipedrive only sees a reply once the agent writes about it, so this list is a <strong>lower bound.</strong></p></div>';
const degraded = (p: string) =>
  `<div class="panel"><div class="degraded"><h3>Reply SLA unavailable</h3><p>${p}</p><button class="btn-ghost sla-refresh" type="button">Try again</button></div></div>`;
const DEFAULT_P = "The SLA index could not be loaded.";

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/>null</);
  expect(html).not.toMatch(/Infinity/);
};
const ok = (body: Body): Reply => ({ status: 200, body });

// Any unhandled rejection (from the vm realm too) fails the case it happened in.
let unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => { unhandled.push(r); };
beforeEach(() => { unhandled = []; process.on("unhandledRejection", onUnhandled); });
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

describe("SLA-UI-009 Empty states per tab and degraded panel on sla_unavailable / bad_days", () => {
  it("SLA-UI-009 per-tab empty states verbatim with zero rows (Overview / Breaching 4h / Cap-locked), reached by tab clicks", async () => {
    const s = open("?days=14", () => ok(zero()));
    await s.route();
    let html = s.html();
    // Overview: tiles at zero + the lane empty state; no banner (index complete), no table.
    expect(html).toContain(EMPTY_OVERVIEW);
    expect(html.match(/class="empty-sm"/g)).toHaveLength(1);
    expect(html).toContain('class="dl-tiles sla-tiles"');
    expect(html).toContain("<b>—</b><span>Inbound → first AI reply · P50</span><small>0 inbound replies, 0 answered</small>");
    expect(html).toContain("<b>0</b><span>Breaching 4h</span><small>0% of answered · 0 still unanswered</small>");
    expect(html).not.toContain("<table");
    expect(html).not.toContain("sla-banner");
    expect(html).not.toContain("degraded");
    expect(s.buttons().filter((b) => b.kind === "tab").map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 0", "Cap-locked replies · 0"]);
    clean(html);

    await s.click("tab", "breaching");
    html = s.html();
    expect(s.loc.search).toBe("?days=14&tab=breaching");
    expect(html.endsWith(EMPTY_BREACHING + "</div>") /* F119b: inside the tabpanel */, "breaching body is exactly the empty state").toBe(true);
    expect(html.match(/class="empty-sm"/g)).toHaveLength(1);
    expect(html).not.toContain("<table");
    expect(html).not.toContain("sla-tiles");
    expect(html).not.toContain("sla-cap-banner");
    clean(html);

    await s.click("tab", "caplocked");
    html = s.html();
    expect(html.endsWith(CAP_BANNER + EMPTY_CAPLOCKED + "</div>") /* F119b: inside the tabpanel */, "cap-locked body = detection banner + empty state").toBe(true);
    expect(html.match(/class="empty-sm"/g)).toHaveLength(1);
    expect(html).not.toContain("<table");
    clean(html);

    // Back to Overview -> lane empty state again.
    await s.click("tab", "overview");
    expect(s.html()).toContain(EMPTY_OVERVIEW);
    expect(s.fetches).toEqual(["/api/sla?days=14", "/api/sla?days=14", "/api/sla?days=14", "/api/sla?days=14"]);
  });

  it("SLA-UI-009 each tab's empty state is independent: only the empty list shows its empty state; null / missing lists count as empty", async () => {
    // Only breaches empty.
    for (const [over, tab, expectEmpty, expectNot] of [
      [{ breaches: [] }, "breaching", EMPTY_BREACHING, [EMPTY_OVERVIEW]],
      [{ breaches: null }, "breaching", EMPTY_BREACHING, []],
      [{ breaches: undefined }, "breaching", EMPTY_BREACHING, []],
      [{ cap_locked: [] }, "caplocked", CAP_BANNER + EMPTY_CAPLOCKED, []],
      [{ cap_locked: null }, "caplocked", CAP_BANNER + EMPTY_CAPLOCKED, []],
      [{ lanes: [] }, "overview", EMPTY_OVERVIEW, []],
      [{ lanes: null }, "overview", EMPTY_OVERVIEW, []],
    ] as const) {
      const body = full(over as Record<string, unknown>);
      const s = open(tab === "overview" ? "?days=7" : `?days=7&tab=${tab}`, () => ok(body));
      await s.route();
      expect(s.html(), `${JSON.stringify(over)} on ${tab}`).toContain(expectEmpty);
      for (const n of expectNot) expect(s.html()).not.toContain(n);
      clean(s.html());
    }
    // Non-empty lists never show an empty state on any tab.
    for (const tab of ["overview", "breaching", "caplocked"]) {
      const s = open(tab === "overview" ? "?days=14" : `?days=14&tab=${tab}`, () => ok(full()));
      await s.route();
      expect(s.html(), tab).not.toContain("empty-sm");
      expect(s.html()).toContain("<table");
    }
    // Overview with lanes but empty lists: lane table shows, no empty state (lists live on their tabs).
    const o = open("?days=14", () => ok(full({ breaches: [], cap_locked: [] })));
    await o.route();
    expect(o.html()).not.toContain("empty-sm");
    expect(o.html()).toContain("PER LANE · LAST 14 DAYS");
  });

  it("SLA-UI-009 503 {ok:false,error:'sla_unavailable'} -> degraded panel verbatim; Try again re-fetches and the next 200 repaints the page", async () => {
    let n503 = 1;
    const s = open("?days=7&tab=breaching", (_u, n) => (n <= n503 ? { status: 503, body: { ok: false, error: "sla_unavailable" } } : ok(full({ days: 7 }))));
    await s.route();
    expect(s.fetches).toEqual(["/api/sla?days=7"]);
    expect(s.html()).toBe(degraded("sla_unavailable"));
    // The panel replaces the whole page: no head, tabs, 7/14 segment, banner or empty state.
    expect(s.buttons().map((b) => `${b.kind}:${b.label}`)).toEqual(["refresh:Try again"]);
    expect(s.html()).not.toMatch(/Reply SLA<\/h1>|sla-tabs|data-sla-days|empty-sm|sla-banner/);
    expect(s.replaced).toEqual([]);
    clean(s.html());

    // Retry while still down: same panel, re-bound, URL untouched.
    n503 = 2;
    await s.click("refresh", "refresh");
    expect(s.fetches).toEqual(["/api/sla?days=7", "/api/sla?days=7"]);
    expect(s.html()).toBe(degraded("sla_unavailable"));
    expect(s.loc.search).toBe("?days=7&tab=breaching");

    // Recovery: next answer is 200 -> full page on the same tab and window.
    await s.click("refresh", "refresh");
    expect(s.fetches).toEqual(["/api/sla?days=7", "/api/sla?days=7", "/api/sla?days=7"]);
    const html = s.html();
    expect(html).not.toContain("degraded");
    expect(html).toContain('<h1 class="page-title">Reply SLA</h1>');
    expect(s.buttons().filter((b) => b.kind === "tab").map((b) => b.label)).toEqual(["Overview", "Breaching 4h · 2", "Cap-locked replies · 1"]);
    expect(html).toMatch(/data-sla-tab="breaching" aria-selected="true"/);
    expect(html).toMatch(/data-sla-days="7" aria-pressed="true"/);
    expect(html.match(/<tr><td><a class="dl-deal"/g)).toHaveLength(2);
    expect(s.buttons().map((b) => b.label)).toContain("Refresh");
    clean(html);
  });

  it("SLA-UI-009 400 bad_days -> the same degraded panel, distinct from 503 only by the error code in <p>", async () => {
    const s = open("?days=14", () => ({ status: 400, body: { ok: false, error: "bad_days" } }));
    await s.route();
    expect(s.html()).toBe(degraded("bad_days"));
    const t = open("?days=14", () => ({ status: 503, body: { ok: false, error: "sla_unavailable" } }));
    await t.route();
    expect(s.html().replace("bad_days", "X")).toBe(t.html().replace("sla_unavailable", "X"));
    // The SPA only ever asks for 7 or 14: a hand-edited ?days=10 is normalised before the fetch (EC-002).
    const u = open("?days=10", () => ok(full()));
    await u.route();
    expect(u.fetches).toEqual(["/api/sla?days=14"]);
    // Recovery from bad_days via Try again.
    let first = true;
    const v = open("?days=14", () => { const r: Reply = first ? { status: 400, body: { ok: false, error: "bad_days" } } : ok(full()); first = false; return r; });
    await v.route();
    expect(v.html()).toBe(degraded("bad_days"));
    await v.click("refresh", "refresh");
    expect(v.html()).toContain('<h1 class="page-title">Reply SLA</h1>');
    expect(v.html()).toContain("PER LANE · LAST 14 DAYS");
  });

  it("SLA-UI-009 network failure (fetch rejects) and a non-JSON error page -> degraded 'sla_unavailable', no uncaught rejection, retry recovers", async () => {
    let calls = 0;
    const s = open("?days=14&tab=caplocked", () => (++calls === 1 ? { reject: new TypeError("Failed to fetch") } : ok(full())));
    await s.route();
    expect(s.html()).toBe(degraded("sla_unavailable"));
    expect(s.html()).not.toContain("Failed to fetch"); // the exception text is not shown
    await s.click("refresh", "refresh");
    expect(s.html()).toContain(CAP_BANNER);
    expect(s.html()).toMatch(/data-sla-tab="caplocked" aria-selected="true"/);

    // A 502 from the edge with an HTML body: res.json() throws -> same panel.
    const t = open("?days=7", () => ({ status: 502, badJson: true }));
    await t.route();
    expect(t.html()).toBe(degraded("sla_unavailable"));
    expect(t.html()).not.toContain("DOCTYPE");
    // Missing / empty error -> default sentence; null body -> default sentence.
    for (const body of [{ ok: false }, { ok: false, error: "" }, { ok: false, error: null }, null]) {
      const u = open("?days=7", () => ({ status: 503, body }));
      await u.route();
      expect(u.html(), JSON.stringify(body)).toBe(degraded(DEFAULT_P));
      clean(u.html());
    }
  });

  it("SLA-UI-009 401 -> window.location.replace('/signin') (api() in app.js), no uncaught rejection; nothing painted behind the redirect (F125)", async () => {
    const s = open("?days=14", () => ({ status: 401, body: { ok: false, error: "unauthenticated" } }));
    await s.route();
    expect(s.replaced).toEqual(["/signin?next=%2Fsla%3Fdays%3D14"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.fetches).toEqual(["/api/sla?days=14"]);
    // api() blanks the screen before redirecting (F125, clearSession), so the
    // catch has no #sla-root left to paint: nothing stays behind the redirect.
    expect(s.html()).toBe("");
    expect(s.html()).not.toContain("unauthenticated");
  });

  it("SLA-UI-009 403: a member gets viewForbidden('Reply SLA') with no fetch; an admin whose API answers 403 admin_required gets the degraded panel", async () => {
    const m = open("?days=14", () => { throw new Error("member must not fetch /api/sla"); }, "member");
    await m.route();
    expect(m.fetches).toEqual([]);
    expect(m.run("state.mounted")).toBe("forbidden");
    const shell = m.app.innerHTML;
    expect(shell).toContain('<h1 class="page-title">Not authorized</h1>');
    expect(shell).toContain("<h3>You don’t have access to Reply SLA</h3>");
    expect(shell).toContain("SDR Ops shows Westpeak’s internal intent and fleet operations, so it’s for administrators.");
    expect(shell).not.toContain('id="sla-root"');
    expect(shell).not.toContain("Reply SLA unavailable");
    clean(shell);

    const a = open("?days=14", () => ({ status: 403, body: { ok: false, error: "admin_required" } }));
    await a.route();
    expect(a.html()).toBe(degraded("admin_required"));
    expect(a.run("state.mounted")).toBe("sla");
    expect(a.replaced).toEqual([]);
  });

  it("SLA-UI-009 the error string is escaped in the degraded panel (HTML, quotes, ampersand)", async () => {
    const cases: Array<[string, string]> = [
      ['<img src=x onerror=alert(1)>', "&lt;img src=x onerror=alert(1)&gt;"],
      ['"><script>alert(2)</script>', "&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"],
      ["a & b", "a &amp; b"],
    ];
    for (const [raw, escaped] of cases) {
      const s = open("?days=14", () => ({ status: 503, body: { ok: false, error: raw } }));
      await s.route();
      expect(s.html()).toBe(degraded(escaped));
      expect(s.html()).not.toMatch(/<img|<script/);
      expect(s.buttons().map((b) => b.label)).toEqual(["Try again"]);
    }
  });

  it("SLA-UI-009 slaPageHtml / slaEmpty direct: every empty and degraded branch is free of NaN / undefined / [object", () => {
    const s = open("", () => ok(zero()));
    const page = (tab: string, data: unknown) => {
      s.run(`slaUi.tab = ${JSON.stringify(tab)}; slaUi.data = globalThis.__d = ${JSON.stringify(data ?? null)}`);
      return String(s.run("slaPageHtml(__d)"));
    };
    for (const tab of ["overview", "breaching", "caplocked"]) {
      // Contract-shaped zero bodies (breach_hours is always sent on 200); overall null / {} tolerated.
      for (const d of [zero(), zero({ overall: null }), zero({ overall: {} }), zero({ days: 7, indexed_to: null, complete: false })]) clean(page(tab, d));
      expect(page(tab, null)).toBe(degraded(DEFAULT_P));
      expect(page(tab, { ok: false, error: "sla_unavailable" })).toBe(degraded("sla_unavailable"));
    }
    expect(String(s.run('slaUi.data = { complete: true }, slaEmpty("x < y")'))).toBe(emptyHtml("x &lt; y"));
  });
});
