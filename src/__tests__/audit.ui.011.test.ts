// AUD-AUDIT-UI-011 -- The rail and route gate the Intent Audit screen to
// admins.  QA suite for TASK-005-095 (independent of the shipped
// sdrops.ui.test.ts).
// Matrix (test-coverage-intent-audit.md): IE-001, EC-035.  Spec: §3 SPA table
// (app.js row), §11 preamble (SDR Ops group, admin-only), §4.1 (member 403).
//
// -- WHAT IS PINNED (public/app.js + public/audit.js as shipped) ----------
//
// boot()  (app.js)
//   fetch("/api/me") -> 401 ? location.replace("/signin") and STOP : state.me
//   -> loadClients() -> document click = onClick, popstate = route -> route().
// rail(active)
//   SDR Ops (admin only) = Intent Audit /audit, Reply SLA /sla, Directives
//   /directives; on /audit "Intent Audit" is the one item with
//   "rail-item is-active" + aria-current="page".  Omitted for a member.
// route()
//   /audit: state.me.role !== "admin" -> viewForbidden("Intent Audit",
//   SDROPS_WHY) BEFORE viewAudit(), so a member never calls GET /api/audit and
//   no 30 s poll is armed.
// viewAudit() / loadAudit()  (audit.js)
//   viewAudit: state.mounted = "audit", renderShell("audit", skeleton),
//   loadAudit() -> GET "/api/audit?" + auditParams(), then clearInterval(old)
//   + setInterval(poll, 30000).  loadAudit returns early unless
//   state.mounted === "audit" (so a poll left behind by navigating away
//   fetches nothing).  It does NOT branch on res.status: an admin whose
//   /api/audit answers 403 admin_required gets auditPageHtml's
//   "Intent Audit unavailable" degraded panel, not viewForbidden (pinned as
//   shipped; README O1).  It has no catch: a 401 rejects with
//   "unauthenticated" after api() has sent the page to /signin (README O2).
//
// -- HOW IT RUNS THE BROWSER CODE (SLA-UI-010 / TASK-005-146 harness) -----
// All nine index.html scripts, in index.html order, in one node:vm context;
// document.readyState "complete" so the shipped boot() starts at load.
// fetch is URL-keyed and records every call.  window.history applies the URL
// to window.location so the shipped navigate()/route() run unmodified.  Rail
// clicks go through the click listener boot() registered (onClick); Back
// goes through the popstate listener boot() registered.  #app and the active
// screen root (#audit-root / #sla-root) hold innerHTML strings; any other
// selector gets an inert stub.  setInterval records (fn, ms) and is never
// armed; tests fire the recorded callback by hand.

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

/** A §4.1-shaped 200 body. */
function auditBody(): Record<string, unknown> {
  return {
    ok: true,
    mode: { value: "shadow", updated_by: null, updated_at: null },
    indexer: {
      cursor_day: "2026-10-05", cursor_offset: 1900, last_note_id: 1061234, last_add_time: "2026-10-05T14:31:05Z",
      last_run_at: "2026-10-05T14:40:02Z", pages_last_run: 1, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 71,
    },
    counts_24h: { flagged: 1, exists: 0, would_create: 0, created: 0, pending: 1, skipped_closed: 0, failed: 0 },
    lanes: [{ key: "westi", label: "Westi" }],
    rows: [{
      deal_id: 801531, intent: "PHONE_REQUEST", note_id: 1061201, lane: "westi", detected_at: "2026-10-05T14:31:40Z",
      note_add_time: "2026-10-05T14:31:05Z", check_after: "2026-10-05T15:01:05Z", checked_at: null, action: "pending",
      created_activity_id: null, existing_activity_id: null, ac_reply_status: "none", verbatim: "Call me at 555-0134",
      attempts: 0, last_error: null, pipedrive_url: "https://example-co.pipedrive.com/deal/801531",
    }],
    next_before: null, next_before_note_id: null,
  };
}

function defaultReply(url: string): Reply {
  const path = url.split("?")[0];
  if (path === "/api/clients") return { status: 200, body: { ok: true, clients: [{ id: 583, name: "Westpeak" }] } };
  if (path === "/api/audit") return { status: 200, body: auditBody() };
  if (path === "/api/sla") return { status: 503, body: { ok: false, error: "sla_unavailable" } };
  if (path === "/api/directives") return { status: 503, body: { ok: false, error: "directives_unavailable" } };
  if (path === "/api/agents") return { status: 503, body: { ok: false, error: "fleet_unavailable" } };
  if (path === "/api/status") return { status: 503, body: { ok: false, error: "status_unavailable" } };
  if (path === "/api/conversations") return { status: 200, body: { ok: true, conversations: [], total: 0, page: 1, per_page: 25 } };
  return { status: 404, body: { ok: false, error: "not_found" } };
}

function stubEl(): Record<string, unknown> {
  return {
    value: "", textContent: "", innerHTML: "", className: "", disabled: false, hidden: false, checked: false,
    style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    focus() {}, blur() {}, select() {}, scrollIntoView() {}, closest: () => null,
    querySelector: () => stubEl(), querySelectorAll: () => [],
  };
}

type RailItem = { key: string; href: string; label: string; active: boolean; current: boolean };
type RailGroup = { label: string; items: RailItem[] };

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

function boot(path: string, me: Reply, over: Record<string, Reply> = {}) {
  const fetches: string[] = [];
  const history: { method: string; url: string }[] = [];
  const replaced: string[] = [];
  const intervals: { id: number; fn: () => void; ms: number }[] = [];
  const cleared: unknown[] = [];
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
  const rootFor = (id: string) => (app._html.includes(`id="${id}"`) ? root : null);
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Promise,
    setInterval: (fn: () => void, ms: number) => { const id = intervals.length + 1; intervals.push({ id, fn, ms }); return id; },
    clearInterval: (id: unknown) => { cleared.push(id); },
    fetch: (url: string) => {
      fetches.push(String(url));
      const r = String(url) === "/api/me" ? me : reply(String(url));
      return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body });
    },
    document: {
      readyState: "complete",
      querySelector: (sel: string) =>
        sel === "#app" ? app : sel === "#audit-root" ? rootFor("audit-root") : sel === "#sla-root" ? rootFor("sla-root") : stubEl(),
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
  const content = () => { const h = app.innerHTML; const i = h.indexOf('<main class="content">'); return i < 0 ? "" : h.slice(i); };
  const auditFetches = () => fetches.filter((u) => u.startsWith("/api/audit"));
  const clickHref = async (href: string) => {
    expect(shell(), `an <a href="${href}"> is on screen`).toContain(`href="${href}"`);
    const onClick = (docListeners.click ?? []).at(-1); // boot() registers last, after leaddashboard.js
    expect(onClick, "boot() registered the document click handler").toBeDefined();
    let prevented = false;
    const a = { href: new URL(href, ORIGIN).href, target: "", hasAttribute: () => false, getAttribute: (n: string) => (n === "href" ? href : null) };
    onClick!({
      target: { closest: (sel: string) => (sel === "a[href^='/']" ? a : null) },
      metaKey: false, ctrlKey: false, shiftKey: false, button: 0,
      preventDefault() { prevented = true; },
    });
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
  const back = async (to: string) => { apply(to); for (const fn of winListeners.popstate || []) fn({}); await flush(); };
  return { run, flush, fetches, auditFetches, history, replaced, intervals, cleared, loc, app, root, shell, rail, content, clickHref, clickRail, open, back, docListeners, winListeners };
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
  expect(all.filter((i) => i.active).map((i) => i.key)).toEqual(active ? [active] : []);
  const nav = html.slice(html.indexOf('<nav class="rail">'), html.indexOf("</nav>")).replace(/<!--[\s\S]*?-->/g, "");
  for (const needle of ["SDR Ops", "Intent Audit", "Reply SLA", "Directives", 'href="/audit"', 'href="/sla"', 'href="/directives"',
    'data-nav="audit"', 'data-nav="sla"', 'data-nav="directives"', "Administration", 'href="/agents"', 'href="/deals"']) {
    expect(nav, `member rail must not contain ${needle}`).not.toContain(needle);
  }
}

function expectForbidden(content: string, screen: string) {
  const c = flat(content);
  expect(c).toContain('<h1 class="page-title">Not authorized</h1>');
  expect(c).toContain('<div class="page-sub">This screen is for administrators.</div>');
  expect(c).toContain(`<h3>You don’t have access to ${screen}</h3>`);
  expect(c).toContain(`<p>${SDROPS_WHY} <a href="/status">Back to Status</a>.</p>`);
  // Carries no part of the refused screen, not even its skeleton.
  for (const n of ["audit-root", "au-dialog", "FLAGGED INBOUND REPLIES", "Shadow mode", "Switch to active", "au-tiles", "Intent Audit unavailable", "sk-line"]) {
    expect(c).not.toContain(n);
  }
}

describe("AUD-AUDIT-UI-011 The shell and route gate the Intent Audit screen to admins", () => {
  it("AUD-AUDIT-UI-011 admin boots on /audit: full admin rail, nothing highlighted (no rail item), GET /api/audit called once, screen painted, one 30 s poll armed", async () => {
    const s = boot("/audit", okMe(ADMIN));
    await s.flush();
    expect(s.replaced).toEqual([]);
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/audit?"]);
    expect(s.run("state.mounted")).toBe("audit");
    expectAdminRail(s.rail(), "audit");
    expect(flat(s.shell())).toContain('<div class="rail-label">SDR Ops</div>');
    expect(s.shell()).toContain('<div id="audit-root">');
    expect(s.root.innerHTML).toContain('<h1 class="page-title">Intent Audit</h1>');
    expect(s.root.innerHTML).toContain("Shadow mode · recording only");
    expect(s.root.innerHTML).toContain("Switch to active…");
    expect(s.shell()).not.toContain("Not authorized");
    expect(s.history).toEqual([]);
    expect(s.intervals.map((i) => i.ms)).toEqual([30000]);
    // The armed poll re-fetches while still mounted on /audit.
    s.intervals[0].fn();
    await s.flush();
    expect(s.auditFetches()).toEqual(["/api/audit?", "/api/audit?"]);
  });

  it("AUD-AUDIT-UI-011 admin deep link with filters (/audit?lane=westi&action=would_create): same rail, the filters reach the API", async () => {
    const s = boot("/audit?lane=westi&action=would_create", okMe(ADMIN));
    await s.flush();
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/audit?lane=westi&action=would_create"]);
    expectAdminRail(s.rail(), "audit");
    expect(s.root.innerHTML).toContain('class="dl-chip is-on" data-au-lane="westi"');
  });

  it("AUD-AUDIT-UI-011 admin navigation Intent Audit -> Reply SLA -> Directives -> Intent Audit, re-open no-op, Back/forward; a poll left behind fetches nothing off /audit", async () => {
    const s = boot("/audit", okMe(ADMIN));
    await s.flush();
    expectAdminRail(s.rail(), "audit");

    await s.open("/sla");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/sla` });
    expect(s.run("state.mounted")).toBe("sla");
    expectAdminRail(s.rail(), "sla");
    // The /audit poll is still registered (viewAudit never clears it on leave)
    // but loadAudit()'s mounted guard makes it fetch nothing.
    s.intervals[0].fn();
    await s.flush();
    expect(s.auditFetches()).toHaveLength(1);

    await s.open("/directives");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/directives` });
    expectAdminRail(s.rail(), "directives");

    await s.open("/audit");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/audit` });
    expect(s.loc.pathname + s.loc.search).toBe("/audit");
    expect(s.run("state.mounted")).toBe("audit");
    expectAdminRail(s.rail(), "audit");
    expect(s.auditFetches()).toEqual(["/api/audit?", "/api/audit?"]);
    expect(s.root.innerHTML).toContain('<h1 class="page-title">Intent Audit</h1>');
    // Re-mount clears the previous poll before arming a new one: one live timer.
    const auditTimers = s.intervals.filter((i) => i.ms === 30000);
    expect(auditTimers).toHaveLength(2);
    expect(s.cleared).toContain(auditTimers[0].id);

    // Opening the page you are on is a no-op.
    const n = s.history.length, f = s.fetches.length;
    await s.open("/audit");
    expect(s.history).toHaveLength(n);
    expect(s.fetches).toHaveLength(f);

    // Back to /directives, forward to /audit, both through popstate -> route().
    expect(s.winListeners.popstate).toHaveLength(1);
    await s.back("/directives");
    expectAdminRail(s.rail(), "directives");
    await s.back("/audit");
    expectAdminRail(s.rail(), "audit");
    expect(s.run("state.mounted")).toBe("audit");
    expect(s.auditFetches()).toHaveLength(3);
    expect(s.history.every((h) => h.method === "pushState")).toBe(true);
  });

  it("AUD-AUDIT-UI-011 member: no SDR Ops group; deep link /audit renders viewForbidden(\"Intent Audit\") with pinned copy, /api/audit is never called and no poll is armed", async () => {
    const s = boot("/audit", okMe(MEMBER), { "/api/audit": { status: 403, body: { ok: false, error: "admin_required" } } });
    await s.flush();
    expect(s.replaced).toEqual([]);
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients"]);
    expect(s.auditFetches(), "GET /api/audit is never called for a member").toEqual([]);
    expect(s.run("state.mounted")).toBe("forbidden");
    expect(s.loc.pathname + s.loc.search).toBe("/audit"); // no silent redirect
    expect(s.history).toEqual([]);
    expectMemberRail(s.rail(), s.shell());
    expectForbidden(s.content(), "Intent Audit");
    expect(flat(s.content())).toContain('<span class="scope-label">Viewing</span><span>Westpeak (583)</span>');
    expect(flat(s.shell())).toContain('<span class="user-scope">Member · Westpeak</span>');
    expect(s.intervals).toEqual([]);
    // Even a direct loadAudit() is inert while the forbidden view is mounted.
    await s.run("loadAudit()");
    expect(s.auditFetches()).toEqual([]);
    // Filtered deep link refuses identically.
    const q = boot("/audit?lane=westi&deal_id=801531", okMe(MEMBER));
    await q.flush();
    expect(q.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients"]);
    expectForbidden(q.content(), "Intent Audit");
  });

  it("AUD-AUDIT-UI-011 member recovery: 'Back to Status' mounts Status; Back to /audit refuses again; still no /api/audit", async () => {
    const s = boot("/audit", okMe(MEMBER));
    await s.flush();
    expectForbidden(s.content(), "Intent Audit");
    expect(await s.clickHref("/status")).toBe(true);
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/status` });
    expect(s.run("state.mounted")).toBe("status");
    expect(s.shell()).not.toContain("Not authorized");
    expectMemberRail(s.rail(), s.shell(), "status");
    await s.clickRail("Status");
    expectMemberRail(s.rail(), s.shell(), "status");
    await s.back("/audit");
    expect(s.run("state.mounted")).toBe("forbidden");
    expectForbidden(s.content(), "Intent Audit");
    expectMemberRail(s.rail(), s.shell());
    expect(s.auditFetches()).toEqual([]);
    expect(s.intervals).toEqual([]);
  });

  it("AUD-AUDIT-UI-011 (pinned as shipped) admin session whose GET /api/audit answers 403 admin_required: degraded 'Intent Audit unavailable' panel with the code under the admin rail, NOT viewForbidden", async () => {
    const s = boot("/audit", okMe(ADMIN), { "/api/audit": { status: 403, body: { ok: false, error: "admin_required" } } });
    await s.flush();
    expect(s.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/audit?"]);
    expect(s.run("state.mounted")).toBe("audit");
    expect(s.root.innerHTML).toBe('<div class="panel"><div class="degraded"><h3>Intent Audit unavailable</h3><p>admin_required</p><button class="btn-ghost au-refresh" type="button">Try again</button></div></div>');
    expect(s.shell()).not.toContain("Not authorized");
    expectAdminRail(s.rail(), "audit");
    expect(s.replaced).toEqual([]);
    expect(s.intervals.map((i) => i.ms)).toEqual([30000]); // the poll keeps re-asking
    // The server's error code is escaped in that panel.
    const e = boot("/audit", okMe(ADMIN), { "/api/audit": { status: 403, body: { ok: false, error: "<img src=x onerror=alert(9)>" } } });
    await e.flush();
    expect(e.root.innerHTML).not.toContain("<img");
    expect(e.root.innerHTML).toContain("<p>&lt;img src=x onerror=alert(9)&gt;</p>");
  });

  it("AUD-AUDIT-UI-011 anonymous: /api/me 401 -> location.replace('/signin'); no /api/clients, no /api/audit, no shell, no poll", async () => {
    const s = boot("/audit", { status: 401, body: { ok: false, error: "unauthenticated" } });
    await s.flush();
    expect(s.replaced).toEqual(["/signin?next=%2Faudit"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.fetches).toEqual(["/api/me"]);
    expect(s.history).toEqual([]);
    expect(s.app.innerHTML).toBe("");
    expect(s.run("state.mounted")).toBeNull();
    expect(s.intervals).toEqual([]);
    expect(s.winListeners.popstate || []).toHaveLength(0); // boot() stopped before wiring navigation
  });

  it("AUD-AUDIT-UI-011 (F44, fix round 4) session lost after boot: GET /api/audit 401 -> api() replaces to /signin and loadAudit() resolves quietly (no unhandled rejection)", async () => {
    // Boot elsewhere so viewAudit()'s own uncaught rejection does not surface
    // as an unhandled rejection in the runner; drive loadAudit() as viewAudit
    // and the poll do, with the mounted state viewAudit sets.
    const s = boot("/status", okMe(ADMIN), { "/api/audit": { status: 401, body: { ok: false, error: "unauthenticated" } } });
    await s.flush();
    const outcome = await s.run(`state.mounted = "audit"; loadAudit().then(() => "resolved", (e) => "rejected:" + e.message)`);
    expect(outcome).toBe("resolved");
    expect(s.replaced).toEqual(["/signin?next=%2Fstatus"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.auditFetches()).toEqual(["/api/audit?"]);
  });

  it("AUD-AUDIT-UI-011 hrefs: every rail <a> is a same-origin path; from Status, a rail click stays in-app (pushState, not handed to the Worker) and /audit opens by link", async () => {
    const s = boot("/status", okMe(ADMIN));
    await s.flush();
    const items = s.rail().flatMap((g) => g.items);
    expect(items.map((i) => i.href)).toEqual(RAIL_HREFS);
    expect(flat(s.shell())).toMatch(/<span class="rail-item is-inert" data-nav="people" aria-disabled="true"/);
    expect(s.auditFetches()).toEqual([]);
    expect(await s.clickRail("Agents"), "onClick preventDefault()s an in-app link").toBe(true);
    expect(s.history).toEqual([{ method: "pushState", url: `${ORIGIN}/agents` }]);
    expectAdminRail(s.rail(), "agents");
    await s.open("/audit");
    expect(s.history.at(-1)).toEqual({ method: "pushState", url: `${ORIGIN}/audit` });
    expect(s.run("state.mounted")).toBe("audit");
    expectAdminRail(s.rail(), "audit");
    expect(s.auditFetches()).toEqual(["/api/audit?"]);
    expect(s.replaced).toEqual([]);
  });

  it("AUD-AUDIT-UI-011 escaping: hostile /api/me fields render inert on member /audit (forbidden) and admin /audit; railItem() and viewForbidden() escape their inputs", async () => {
    const evil = { ...MEMBER, name: "<img src=x onerror=alert(1)>", email: '"><script>alert(2)</script>@x.test', client_name: "<b onmouseover=alert(3)>Acme</b>" };
    const s = boot("/audit", okMe(evil));
    await s.flush();
    const html = s.shell();
    expect(html).not.toMatch(/<img|<script|<b onmouseover/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;b onmouseover=alert(3)&gt;Acme&lt;/b&gt;");
    expectMemberRail(s.rail(), html);
    expectForbidden(s.content(), "Intent Audit");

    const a = boot("/audit", okMe({ ...ADMIN, name: "<img src=y onerror=alert(4)>", email: "<svg onload=alert(6)>@w.test" }));
    await a.flush();
    expect(a.shell()).not.toMatch(/<img src=y|<svg onload/);
    expect(a.shell()).toContain("&lt;img src=y onerror=alert(4)&gt;");
    expectAdminRail(a.rail(), "audit");

    const item = String(a.run(`railItem({ key: '"><x', label: "<i>Intent Audit</i>", href: '/audit" onmouseover="alert(5)', icon: "", active: true })`));
    expect(item).not.toMatch(/<i>|<x|" onmouseover="/);
    expect(item).toContain('href="/audit&quot; onmouseover=&quot;alert(5)"');
    expect(item).toContain('data-nav="&quot;&gt;&lt;x"');
    expect(item).toContain('<span class="lbl">&lt;i&gt;Intent Audit&lt;/i&gt;</span>');
    a.run(`state.me = ${JSON.stringify(MEMBER)}; viewForbidden("<script>x</script>", "<b>why</b>")`);
    expect(a.content()).not.toMatch(/<script>|<b>why/);
    expect(a.content()).toContain("You don’t have access to &lt;script&gt;x&lt;/script&gt;");
    expect(a.content()).toContain("&lt;b&gt;why&lt;/b&gt;");
  });
});
