// SLA-UI-010 -- Rail and route gating: SDR Ops group with "Reply SLA" for
// admins only; /sla as a member renders viewForbidden.  QA suite for
// TASK-005-146 (independent of the shipped sdrops.ui.test.ts).  Matrix: IE-001, ST-005, EC-006 (EC-007 shell half).
//
// -- WHAT IS PINNED (public/app.js + public/sla.js as shipped) ------------
//
// boot()  (app.js L880-901)
//   fetch("/api/me") -> 401 ? location.replace("/signin") and STOP (no route,
//   no /api/clients, #app untouched) : state.me = body.user -> loadClients()
//   -> document click = onClick, window popstate = route -> route().
// rail(active)  (app.js L255-364)
//   groups in order: Calls, Monitoring, SDR Ops (admin only), Administration
//   (admin only).  SDR Ops = Intent Audit /audit, Reply SLA /sla, Directives
//   /directives, in that order; the active one carries "rail-item is-active"
//   + aria-current="page".  For a member the whole group is OMITTED (not
//   disabled), as are Agents, Deals and Administration.
// route()  (app.js L421-469)
//   /sla: state.me.role !== "admin" -> viewForbidden("Reply SLA", SDROPS_WHY)
//   BEFORE viewSla(), so a member never calls GET /api/sla.  The client-side
//   role check is the path the shell takes; the 403 admin_required is never
//   reached from the SPA by a member.
// loadSla()  (sla.js L104-114)
//   does NOT branch on res.status: an admin session whose /api/sla answers 403
//   admin_required gets the "Reply SLA unavailable" degraded panel carrying the
//   error code, not viewForbidden (pinned as shipped; see README O1).
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
// All nine index.html scripts, in index.html order, in one node:vm context.
// The document is "complete" so app.js's boot() starts at load exactly as it
// does after DOMContentLoaded; /api/me is answered per test (admin / member /
// 401).  fetch is URL-keyed and records every call.  window.history is a
// recording shim that applies the URL to window.location, so the shipped
// navigate() / route() run unmodified.  Rail clicks go through the click
// listener boot() registered (the shipped onClick) with a fake anchor event.
// #app / #sla-root hold innerHTML strings; any other selector gets an inert
// stub element so the neighbouring screens (audit, directives, conversations)
// can mount without a DOM.  setInterval is recorded, never armed.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { SCRIPTS } from "./helpers/scripts";

type Body = Record<string, unknown> | null;
type Reply = { status: number; body: Body };

const ORIGIN = "https://outbound-deck.test";

const ADMIN = { id: 1, email: "pedro@westpeak.example", name: "Pedro Admin", role: "admin", client_id: null, client_name: null };
const MEMBER = { id: 7, email: "mia@acme.test", name: "Mia Member", role: "member", client_id: 583, client_name: "Westpeak" };

const SDROPS_WHY = "SDR Ops shows Westpeak’s internal intent and fleet operations, so it’s for administrators.";

function slaBody(days: number): Record<string, unknown> {
  return {
    ok: true, days, breach_hours: 4, indexed_to: "2026-10-05T14:31:05Z", complete: true,
    window: { from: "2026-09-21T00:00:00Z", to: "2026-10-05T14:40:02Z" },
    overall: { inbound: 771, answered: 724, unanswered: 47, p50_hours: 0.5, p90_hours: 4.3, breaching: 1 },
    lanes: [{ lane: "westi", label: "Westi", inbound: 10, answered: 9, unanswered: 1, p50_hours: 0.5, p90_hours: 3.9, breaching: 1 }],
    breaches: [], cap_locked: [],
  };
}

/** Default URL-keyed responder; per-test overrides win. */
function defaultReply(url: string): Reply {
  const path = url.split("?")[0];
  if (path === "/api/clients") return { status: 200, body: { ok: true, clients: [{ id: 583, name: "Westpeak" }] } };
  if (path === "/api/sla") return { status: 200, body: slaBody(url.endsWith("days=7") ? 7 : 14) };
  if (path === "/api/audit") return { status: 503, body: { ok: false, error: "audit_unavailable" } };
  if (path === "/api/directives") return { status: 503, body: { ok: false, error: "directives_unavailable" } };
  if (path === "/api/agents") return { status: 503, body: { ok: false, error: "fleet_unavailable" } };
  if (path === "/api/status") return { status: 503, body: { ok: false, error: "status_unavailable" } };
  if (path === "/api/conversations") return { status: 200, body: { ok: true, conversations: [], total: 0, page: 1, per_page: 25 } };
  return { status: 404, body: { ok: false, error: "not_found" } };
}

/** An inert element for any selector the test does not model. */
function stubEl(): Record<string, unknown> {
  const el: Record<string, unknown> = {
    value: "", textContent: "", innerHTML: "", className: "", disabled: false, hidden: false, checked: false,
    style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    focus() {}, blur() {}, select() {}, scrollIntoView() {}, closest: () => null,
    querySelector: () => stubEl(), querySelectorAll: () => [],
  };
  return el;
}

type RailItem = { key: string; href: string; label: string; active: boolean; current: boolean };
type RailGroup = { label: string; items: RailItem[] };

/** The rail's groups and items, read from the rendered shell markup. */
function parseRail(html: string): RailGroup[] {
  const nav = html.slice(html.indexOf('<nav class="rail">'), html.indexOf("</nav>"));
  const groups: RailGroup[] = [];
  for (const chunk of nav.split('<div class="rail-group">').slice(1)) {
    const label = (chunk.match(/<div class="rail-label">([^<]*)<\/div>/) || [])[1] || "";
    const items: RailItem[] = [];
    for (const m of chunk.matchAll(/<a class="rail-item( is-active)?" href="([^"]*)"\s+data-nav="([^"]*)"( aria-current="page")?>[\s\S]*?<span class="lbl">([^<]*)<\/span>/g)) {
      items.push({ key: m[3], href: m[2], label: m[5], active: !!m[1], current: !!m[4] });
    }
    groups.push({ label, items });
  }
  return groups;
}

const flat = (s: string) => s.replace(/\s+/g, " ");

/** Boots the SPA in a vm on `path`, with /api/me answering `me`. */
function boot(path: string, me: Reply, over: Record<string, Reply> = {}) {
  const fetches: string[] = [];
  const history: { method: string; url: string }[] = [];
  const replaced: string[] = [];
  const intervals: number[] = [];
  const docListeners: Record<string, Array<(ev: unknown) => void>> = {};
  const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
  const u0 = new URL(path, ORIGIN);
  const loc = {
    pathname: u0.pathname, search: u0.search, origin: ORIGIN,
    get href() { return ORIGIN + loc.pathname + loc.search; },
    replace(href: string) { replaced.push(String(href)); },
  };
  const apply = (url: unknown) => { const u = new URL(String(url), ORIGIN); loc.pathname = u.pathname; loc.search = u.search; };
  const root = { _html: "", get innerHTML() { return this._html; }, set innerHTML(v: string) { this._html = v; } };
  const app = {
    className: "", textContent: "", _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v: string) { this._html = v; root._html = ""; },
  };
  const reply = (url: string): Reply => over[url] ?? over[url.split("?")[0]] ?? defaultReply(url);
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Promise,
    setInterval: () => { intervals.push(intervals.length + 1); return intervals.length; },
    clearInterval: () => {},
    fetch: (url: string) => {
      fetches.push(String(url));
      const r = String(url) === "/api/me" ? me : reply(String(url));
      return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body });
    },
    document: {
      readyState: "complete",
      querySelector: (sel: string) =>
        sel === "#app" ? app : sel === "#sla-root" ? (app._html.includes('id="sla-root"') ? root : null) : stubEl(),
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (docListeners[type] ||= []).push(fn); },
      removeEventListener() {},
      createElement: () => stubEl(),
      body: stubEl(),
    },
    window: {
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (winListeners[type] ||= []).push(fn); },
      removeEventListener() {},
      location: loc,
      history: {
        pushState: (_s: unknown, _t: string, url: unknown) => { history.push({ method: "pushState", url: String(url) }); apply(url); },
        replaceState: (_s: unknown, _t: string, url: unknown) => { history.push({ method: "replaceState", url: String(url) }); apply(url); },
      },
    },
  });
  for (const file of SCRIPTS) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string): unknown => vm.runInContext(expr, ctx);
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const shell = () => app.innerHTML;
  const rail = () => parseRail(app.innerHTML);
  const content = () => {
    const h = app.innerHTML;
    const i = h.indexOf('<main class="content">');
    return i < 0 ? "" : h.slice(i);
  };
  /** A real left-click on an <a href> through the click listener boot() registered (onClick). */
  const clickHref = async (href: string) => {
    expect(shell(), `an <a href="${href}"> is on screen`).toContain(`href="${href}"`);
    const onClick = (docListeners.click ?? []).at(-1); // boot() registers last, after leaddashboard.js
    expect(onClick, "boot() registered the document click handler").toBeDefined();
    let prevented = false;
    const a = { href: new URL(href, ORIGIN).href, target: "", hasAttribute: () => false, getAttribute: (n: string) => (n === "href" ? href : null) };
    const ev = {
      target: { closest: (sel: string) => (sel === "a[href^='/']" ? a : null) },
      metaKey: false, ctrlKey: false, shiftKey: false, button: 0,
      preventDefault() { prevented = true; },
    };
    onClick!(ev);
    await flush();
    return prevented;
  };
  const clickRail = async (label: string) => {
    const item = rail().flatMap((g) => g.items).find((i) => i.label === label);
    expect(item, `rail item "${label}"`).toBeDefined();
    return clickHref(item!.href);
  };
  /** Open a page the rail does not list, as a link inside a screen does. */
  const open = async (href: string) => { run(`navigate(${JSON.stringify(href)})`); await flush(); };
  const back = async (to: string) => {
    apply(to);
    for (const fn of winListeners.popstate || []) fn({});
    await flush();
  };
  return { run, flush, fetches, history, replaced, intervals, loc, app, root, shell, rail, content, clickHref, clickRail, open, back, docListeners, winListeners };
}

const okMe = (user: Record<string, unknown>): Reply => ({ status: 200, body: { ok: true, user } });

/** What the rail offers an admin. Intent Audit, Reply SLA, Directives, Bookings
 *  and Outbound left it on 2026-12-04: their pages still open by link. */
const RAIL: Record<string, [key: string, href: string, label: string][]> = {
  Monitoring: [["status", "/status", "Status"], ["agents", "/agents", "Agents"], ["deals", "/deals", "Deals"]],
  "SDR Ops": [
    ["mailboxes", "/mailboxes", "Mailboxes"], ["mailbox-performance", "/mailbox-performance", "Mailbox Performance"],
    ["ae-load", "/ae-load", "AE Load"], ["ae-reminders", "/ae-reminders", "AE Reminders"], ["reports", "/reports", "Reports"],
    ["ab-tests", "/ab-tests", "A/B Tests"], ["cold-calling", "/cold-calling", "SDR Cold Calling"],
    ["cold-campaigns", "/cold-campaigns", "Cold Emailing Campaigns"], ["customizer", "/customizer", "Customizer"],
    ["lead-sources", "/lead-sources", "Lead Sources"], ["lead-automation", "/lead-automation", "Lead Automation"],
    ["leaddashboard", "/lead-dashboard", "Lead Dashboard"],
  ],
  Administration: [
    ["users", "/users", "User Management"], ["invites", "/invites", "Invites"],
    ["integrations", "/integrations", "Integrations"], ["ai-responder", "/ai-responder", "AI Responder"],
  ],
};
const RAIL_HREFS = Object.values(RAIL).flat().map(([, href]) => href);

/** The whole rail, with `active` lit when it is an item the rail has. */
function expectAdminRail(groups: RailGroup[], active: string | null) {
  expect(groups).toEqual(Object.entries(RAIL).map(([label, items]) => ({
    label, items: items.map(([key, href, name]) => ({ key, href, label: name, active: key === active, current: key === active })),
  })));
}

function expectMemberRail(groups: RailGroup[], html: string, active: string | null = null) {
  expect(groups.map((g) => g.label)).toEqual(["Monitoring"]);
  const all = groups.flatMap((g) => g.items);
  expect(all.map((i) => [i.label, i.href])).toEqual([["Status", "/status"]]);
  // The forbidden view highlights nothing; a member screen highlights its own item.
  expect(all.filter((i) => i.active).map((i) => i.key)).toEqual(active ? [active] : []);
  // Markup only: the rail's own HTML comments mention "Administration" and are not rendered.
  const nav = html.slice(html.indexOf('<nav class="rail">'), html.indexOf("</nav>")).replace(/<!--[\s\S]*?-->/g, "");
  // Omitted, not disabled: no label, no href, no data-nav, no inert placeholder.
  for (const needle of ["SDR Ops", "Reply SLA", "Intent Audit", "Directives", 'href="/sla"', 'href="/audit"', 'href="/directives"',
    'data-nav="sla"', 'data-nav="audit"', 'data-nav="directives"', "Administration", 'href="/agents"', 'href="/deals"']) {
    expect(nav, `member rail must not contain ${needle}`).not.toContain(needle);
  }
}

function expectForbidden(content: string, screen: string) {
  const c = flat(content);
  expect(c).toContain('<h1 class="page-title">Not authorized</h1>');
  expect(c).toContain('<div class="page-sub">This screen is for administrators.</div>');
  expect(c).toContain(`<h3>You don’t have access to ${screen}</h3>`);
  expect(c).toContain(`<p>${SDROPS_WHY} <a href="/status">Back to Status</a>.</p>`);
  // Carries no part of the refused screen.
  for (const n of ["sla-root", '<h1 class="page-title">Reply SLA</h1>', "data-sla-tab", "data-sla-days", "sla-tiles", "Reply SLA unavailable"]) {
    expect(c).not.toContain(n);
  }
}

describe("SLA-UI-010 Rail and route gating: SDR Ops group for admins only; /sla as member renders viewForbidden", () => {
  it("SLA-UI-010 admin boots on /sla: rail = Monitoring / SDR Ops / Administration, nothing highlighted (no rail item); GET /api/sla?days=14 is called", async () => {
    const s = boot("/sla", okMe(ADMIN));
    await s.flush();
    expect(s.replaced).toEqual([]);
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/sla?days=14"]);
    expect(s.run("state.mounted")).toBe("sla");
    expectAdminRail(s.rail(), "sla");
    expect(flat(s.shell())).toContain('<div class="rail-label">SDR Ops</div>');
    // The screen itself rendered (not the forbidden view).
    expect(s.root.innerHTML).toContain('<h1 class="page-title">Reply SLA</h1>');
    expect(s.shell()).not.toContain("Not authorized");
    expect(s.history).toEqual([]);
  });

  it("SLA-UI-010 admin deep link with a query (/sla?days=7&tab=breaching): same rail; the API gets days=7", async () => {
    const s = boot("/sla?days=7&tab=breaching", okMe(ADMIN));
    await s.flush();
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/sla?days=7"]);
    expectAdminRail(s.rail(), "sla");
  });

  it("SLA-UI-010 admin opens the unlisted SDR Ops pages by link (Reply SLA -> Intent Audit -> Directives -> Reply SLA) and Back: URL and fetches follow", async () => {
    const s = boot("/sla", okMe(ADMIN));
    await s.flush();
    expectAdminRail(s.rail(), "sla");

    await s.open("/audit");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/audit` });
    expect(s.loc.pathname).toBe("/audit");
    expect(s.run("state.mounted")).toBe("audit");
    expectAdminRail(s.rail(), "audit");
    expect(s.fetches.filter((u) => u.startsWith("/api/audit"))).toHaveLength(1);

    await s.open("/directives");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/directives` });
    expect(s.run("state.mounted")).toBe("directives");
    expectAdminRail(s.rail(), "directives");

    const slaBefore = s.fetches.filter((u) => u.startsWith("/api/sla")).length;
    await s.open("/sla");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/sla` });
    expect(s.loc.pathname + s.loc.search).toBe("/sla");
    expect(s.run("state.mounted")).toBe("sla");
    expectAdminRail(s.rail(), "sla");
    expect(s.fetches.filter((u) => u.startsWith("/api/sla"))).toHaveLength(slaBefore + 1);
    expect(s.fetches.at(-1)).toBe("/api/sla?days=14");
    expect(s.root.innerHTML).toContain('<h1 class="page-title">Reply SLA</h1>');

    // Opening the page you are on is a no-op (navigate() short-circuit).
    const n = s.history.length, f = s.fetches.length;
    await s.open("/sla");
    expect(s.history).toHaveLength(n);
    expect(s.fetches).toHaveLength(f);

    // Browser Back to /directives through the popstate listener boot() registered.
    expect(s.winListeners.popstate).toHaveLength(1);
    await s.back("/directives");
    expectAdminRail(s.rail(), "directives");
    expect(s.history.every((h) => h.method === "pushState")).toBe(true);
  });

  it("SLA-UI-010 member: no SDR Ops group; deep link /sla renders viewForbidden(\"Reply SLA\") with pinned copy and never calls /api/sla (client-side role check is the path the shell takes)", async () => {
    let slaCalls = 0;
    const s = boot("/sla", okMe(MEMBER), { "/api/sla": { status: 403, body: { ok: false, error: "admin_required" } } });
    await s.flush();
    expect(s.replaced).toEqual([]);
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients"]);
    slaCalls = s.fetches.filter((u) => u.startsWith("/api/sla")).length;
    expect(slaCalls, "GET /api/sla is never called for a member").toBe(0);
    expect(s.run("state.mounted")).toBe("forbidden");
    expect(s.loc.pathname + s.loc.search).toBe("/sla"); // the URL stays (no silent redirect)
    expect(s.history).toEqual([]);
    expectMemberRail(s.rail(), s.shell());
    expectForbidden(s.content(), "Reply SLA");
    expect(s.app.innerHTML).not.toContain('id="sla-root"');
    // The member's scope chip on the forbidden view.
    expect(flat(s.content())).toContain('<span class="scope-label">Viewing</span><span>Westpeak (583)</span>');
    expect(flat(s.shell())).toContain('<span class="user-scope">Member · Westpeak</span>');
    expect(s.intervals).toEqual([]); // nothing polling behind the refusal
  });

  it("SLA-UI-010 member: the other two SDR Ops routes refuse the same way (screen named), still no SDR Ops API call; recovery link and rail lead back to member screens", async () => {
    for (const [path, screen] of [["/audit", "Intent Audit"], ["/directives", "Directives"]] as const) {
      const s = boot(path, okMe(MEMBER));
      await s.flush();
      expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients"]);
      expectMemberRail(s.rail(), s.shell());
      expectForbidden(s.content(), screen);
    }

    // Recovery: from the /sla refusal, the in-page link goes back to Status.
    const s = boot("/sla", okMe(MEMBER));
    await s.flush();
    expectForbidden(s.content(), "Reply SLA");
    expect(await s.clickHref("/status")).toBe(true);
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/status` });
    expect(s.run("state.mounted")).toBe("status");
    expect(s.shell()).not.toContain("Not authorized");
    expectMemberRail(s.rail(), s.shell(), "status");
    // Typing /sla again (Back) refuses again, still without calling the API.
    await s.back("/sla");
    expect(s.run("state.mounted")).toBe("forbidden");
    expectForbidden(s.content(), "Reply SLA");
    expect(s.fetches.some((u) => u.startsWith("/api/sla"))).toBe(false);
  });

  it("SLA-UI-010 (pinned as shipped) admin session whose GET /api/sla answers 403 admin_required: loadSla() draws the degraded 'Reply SLA unavailable' panel with the code, NOT viewForbidden", async () => {
    const s = boot("/sla", okMe(ADMIN), { "/api/sla": { status: 403, body: { ok: false, error: "admin_required" } } });
    await s.flush();
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/sla?days=14"]);
    expect(s.run("state.mounted")).toBe("sla");
    expect(s.root.innerHTML).toBe('<div class="panel"><div class="degraded"><h3>Reply SLA unavailable</h3><p>admin_required</p><button class="btn-ghost sla-refresh" type="button">Try again</button></div></div>');
    expect(s.shell()).not.toContain("Not authorized");
    expectAdminRail(s.rail(), "sla"); // the rail is drawn from /api/me, not from the 403
    expect(s.replaced).toEqual([]);
  });

  it("SLA-UI-010 anonymous: /api/me 401 -> location.replace('/signin'); no route, no /api/clients, no /api/sla, no shell", async () => {
    const s = boot("/sla", { status: 401, body: { ok: false, error: "unauthenticated" } });
    await s.flush();
    expect(s.replaced).toEqual(["/signin?next=%2Fsla"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.fetches).toEqual(["/api/me"]);
    expect(s.history).toEqual([]);
    expect(s.app.innerHTML).toBe("");
    expect(s.run("state.mounted")).not.toBe("sla");
    expect(s.winListeners.popstate || []).toHaveLength(0); // boot() stopped before wiring navigation
  });

  it("SLA-UI-010 session lost after boot: GET /api/sla 401 -> api() replaces to /signin (the page is leaving; F125 blanks it first)", async () => {
    const s = boot("/sla", okMe(ADMIN), { "/api/sla": { status: 401, body: { ok: false, error: "unauthenticated" } } });
    await s.flush();
    expect(s.replaced).toEqual(["/signin?next=%2Fsla"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/sla?days=14"]);
    // F125: the leaving page is blanked, no degraded panel (or data) behind it.
    expect(s.root.innerHTML).toBe("");
    expect(s.run("state.mounted")).toBeNull();
  });

  it("SLA-UI-010 rail item hrefs: every rail <a> is a same-origin path; onClick keeps them in-app, and /audit, /sla, /directives open by link", async () => {
    const s = boot("/sla", okMe(ADMIN));
    await s.flush();
    const items = s.rail().flatMap((g) => g.items);
    expect(items.map((i) => i.href)).toEqual(RAIL_HREFS);
    for (const i of items) expect(i.href).toMatch(/^\/[a-z]+(-[a-z]+)*$/);
    // People stays an inert <span>, never a link.
    expect(flat(s.shell())).toMatch(/<span class="rail-item is-inert" data-nav="people" aria-disabled="true"/);
    // In-app links are not handed to the Worker (unlike /signin, /auth/*, /invite/*).
    expect(await s.clickRail("Mailboxes")).toBe(true);
    expectAdminRail(s.rail(), "mailboxes");
    for (const href of ["/audit", "/directives", "/sla"]) {
      await s.open(href);
      expect(s.loc.pathname).toBe(href);
      expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}${href}` });
    }
    expect(s.replaced).toEqual([]);
  });

  it("SLA-UI-010 escaping: hostile /api/me name/email/client_name and hostile railItem() inputs render inert in the rail and the forbidden view", async () => {
    const evil = {
      ...MEMBER,
      name: '<img src=x onerror=alert(1)>',
      email: '"><script>alert(2)</script>@x.test',
      client_name: '<b onmouseover=alert(3)>Acme</b>',
    };
    const s = boot("/sla", okMe(evil));
    await s.flush();
    const html = s.shell();
    expect(html).not.toMatch(/<img|<script|<b onmouseover/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;b onmouseover=alert(3)&gt;Acme&lt;/b&gt;");
    expectMemberRail(s.rail(), html);
    expectForbidden(s.content(), "Reply SLA");

    const a = boot("/sla", okMe({ ...ADMIN, name: '<img src=y onerror=alert(4)>' }));
    await a.flush();
    expect(a.shell()).not.toMatch(/<img src=y/);
    expect(a.shell()).toContain("&lt;img src=y onerror=alert(4)&gt;");
    expectAdminRail(a.rail(), "sla");

    // railItem() itself escapes label, href and key.
    const item = String(a.run(`railItem({ key: '"><x', label: "<i>Reply SLA</i>", href: '/sla" onmouseover="alert(5)', icon: "", active: true })`));
    expect(item).not.toMatch(/<i>|<x|" onmouseover="/);
    expect(item).toContain('href="/sla&quot; onmouseover=&quot;alert(5)"');
    expect(item).toContain('data-nav="&quot;&gt;&lt;x"');
    expect(item).toContain('<span class="lbl">&lt;i&gt;Reply SLA&lt;/i&gt;</span>');
    // viewForbidden() escapes the screen name it is given.
    a.run(`state.me = ${JSON.stringify(MEMBER)}; viewForbidden("<script>x</script>", "<b>why</b>")`);
    expect(a.content()).not.toMatch(/<script>|<b>why/);
    expect(a.content()).toContain("You don’t have access to &lt;script&gt;x&lt;/script&gt;");
  });
});
