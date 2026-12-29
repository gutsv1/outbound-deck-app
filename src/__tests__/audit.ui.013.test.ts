// AUD-AUDIT-UI-013 -- audit.js is safe to load before boot and defines its API.
// QA suite for TASK-005-097 (independent of the shipped sdrops.ui.test.ts),
//.  Plan: test-plan-intent-audit.md
// "Intent Audit screen (public/audit.js, node:vm render tests)"; matrix row
// for /audit (spec §17 A: AUD-AUDIT-UI-001..013); JETHATCH.md "SPA wiring".
//
// -- WHAT IS PINNED (public/audit.js + public/index.html as shipped) -------
//
// Top level of audit.js = "use strict", ONE lexical `const auditUi` and 21
// function declarations.  Nothing runs at load: no fetch, no timer, no DOM
// read or write, no listener, no throw -- not even with no `document` /
// `window` in the realm.  Every app.js helper it needs ($, api, esc,
// formatDateTime, navigate, nfmt, renderShell, state) is read at CALL time,
// so the file loads the same before or after app.js.
// globalThis gains exactly the 21 functions; auditUi is a script-scope
// binding (visible to later scripts, NOT a window property).
// auditUi default: { data: null, filters: {lane,intent,action,deal_id all ""},
//   before: null, beforeNoteId: null, dialog: false, timer: null }.
//   (F43: viewAudit() never resets auditUi.dialog -- referenced, not re-filed,
//   not asserted here.)
// Loading the file twice into one realm throws
//   SyntaxError: Identifier 'auditUi' has already been declared
// at declaration instantiation, before any statement runs: the first copy's
// state and functions survive untouched and nothing is registered twice.
// Re-mounting (/audit -> /sla -> /audit -> filter) clears the previous 30 s
// interval: exactly one live interval, and audit.js adds no document/window
// listeners at all.
// index.html: only plain `<script defer>` tags (no async, no module, no
// inline), audit.js exactly once, in the JETHATCH order.  Because all are
// deferred and app.js waits for DOMContentLoaded, viewAudit is defined before
// route() can call it.
//
// Mirror: sla.js has the same shape (17 functions + `const slaUi`, no load
// side effects, double load throws).  directives.js is the one screen script
// with a load-time effect: ONE document keydown listener (shipped DIR-UI-011
// covers it); a double load cannot stack it.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
// node:vm, no DOM library.  `host()` builds a context whose every host API
// (fetch, timers, document, window, storage, history ...) appends to one log,
// so "audit.js did nothing at load" is `log.slice(mark)` being empty.  The
// SPA boot is the shipped boot(): readyState "loading", app.js registers
// DOMContentLoaded, the test fires it, /api/me -> /api/clients -> route().
// Timers are recorded and never armed.  Navigation goes through the click
// listener boot() registered (the shipped onClick) with a fake anchor event.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { SCRIPTS } from "./helpers/scripts";

const ORIGIN = "https://outbound-deck.test";
const src = (file: string) => fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8");

/** audit.js's top-level functions, in source order -- the documented API. */
const AUDIT_FUNCS = [
  "auditParams", "auditResetCursor", "auditNextCursor", "auditWriteCursor", "auditReadFilters", "auditDealIdOk",
  "auditNavigate", "auditMinutes", "auditIntent", "auditIntentHtml", "auditAction", "auditOutageCopy", "auBannerHtml",
  "auditUpdatedHtml", "auHeadHtml", "auTilesHtml", "auStaleHtml", "auRetryNoteHtml", "auFailedHtml", "retryFailedAudit", "auditRetryAnnounce",
  "auChipsHtml", "auditVerbatim", "auditActivityHtml", "auRowsHtml", "auditReopenCount", "auModeDialogHtml", "auModeHtml",
  "auditFooterCopy", "auditTopHtml", "auditRowsRegionHtml", "auditPageHtml", "auditGo", "auditFilterBlur", "auditBind",
  "auditBindFilters", "openAuditDialog",
  "auditDialogKey", "bindModeDialog", "closeAuditDialog", "auditBackfillServerRunning", "auditBackfillNote",
  "auditBackfillWait", "auditBackfillPaint", "auditBackfillLive", "auditBackfillSleep", "stopBackfill", "runBackfill",
  "auditGet", "loadAudit", "auditPaint", "auditAnnounce", "auditTick", "auditStalePaint", "viewAudit",
];
// Fix round 5b-2 (on purpose): + auditOutageCopy (F97),
// auditUpdatedHtml / auditTick / auditStalePaint (F114), auditTopHtml /
// auditRowsRegionHtml / auditPaint / auditGo / auditFilterBlur /
// auditBindFilters (F113), auditAnnounce (F97 live region), auditBackfillWait (F94).
// Fix round 4: the API grew with F32/F33 (cursor walk), F40
// (dialog open/keys), F52/F55 (backfill brakes), F27/F42/F36 (row helpers).
/** Every top-level declaration in source order: the state object and the
 *  three constant tables are script-scoped (not on globalThis). */
const AUDIT_TOP = [
  "auditUi", "AUDIT_BACKFILL_BACKOFF_MS", "AUDIT_BACKFILL_MAX_CALLS", ...AUDIT_FUNCS.slice(0, 10),
  "AUDIT_ACTION_LABELS", ...AUDIT_FUNCS.slice(10, 16), "auditRetry", "AUDIT_RETRY_NOTE_MS", ...AUDIT_FUNCS.slice(16),
];
// Fix round 5b-3 (on purpose): + auFailedHtml / retryFailedAudit
// and their state (auditRetry, AUDIT_RETRY_NOTE_MS) -- the F84 Failed tile,
// notice and Retry failed button. Follow-up (on purpose): +
// auStaleHtml / auRetryNoteHtml -- the F133 stale-row line, the F132 note.
const AUDIT_ASYNC = ["retryFailedAudit", "runBackfill", "auditGet", "loadAudit"];
const AUDIT_DEFAULT = {
  data: null,
  filters: { lane: "", intent: "", action: "", deal_id: "" },
  before: null,
  beforeNoteId: null,
  dialog: false,
  timer: null,
  walk: 0,
  loadedAt: null,
  backfill: { running: false, stop: false, note: "", wake: null, timer: null },
  gen: 0,
  seq: 0,
  refocus: null,
  inflight: 0,
  missed: 0,
  deferred: false,
  held: false,
  announced: "",
};
// Fix round 5 (on purpose): + slaExcerptCell, the 2-line
// clamped excerpt cell (F70).
const SLA_FUNCS = [
  "slaReadQuery", "slaNavigate", "slaText", "slaHours", "slaGap", "slaExcerpt", "slaExcerptCell", "slaDate", "slaLink", "slaEmpty",
  "slaLaneLabel", "slaBannerHtml", "slaTilesHtml", "slaLaneTableHtml", "slaBreachRowsHtml", "slaCapRowsHtml",
  "slaHeadHtml", "slaPageHtml", "slaGo", "slaTabKey", "slaBind", "loadSla", "viewSla",
];
// Fix round 5b-2: + slaGo (F119a keep focus), slaTabKey (F119b arrow keys).
/** What audit.js reads from app.js at call time (and nothing else outside the host). */
// Fix round 5 (on purpose): + dialogTrapTab, the shared
// Cancel <-> confirm Tab trap that pulls focus back to Cancel (F69/F72a),
// and dialogScrollLock, the body scroll lock behind an open dialog (F74).
// Fix round 5b-2: + focusRestore / focusSnapshot / renderKeepFocus, the shared
// re-render-and-keep-focus helper (F113 / F119a).
const AUDIT_NEEDS_FROM_APP = ["$", "api", "dialogScrollLock", "dialogTrapTab", "esc", "focusRestore", "focusSnapshot", "formatUtc", "navigate", "nfmt", "renderKeepFocus", "renderShell", "state"];
// Fix round 4: Array (code-point slice), Number/NaN (counts), Object (own-key
// action lookup), Promise + set/clearTimeout (the backfill backoff sleep).
const AUDIT_NEEDS_FROM_HOST = [
  "Array", "Date", "JSON", "Math", "NaN", "Number", "Object", "Promise", "String", "URLSearchParams",
  "clearInterval", "clearTimeout", "document", "setInterval", "setTimeout", "window",
];

const ADMIN = { id: 1, email: "pedro@westpeak.example", name: "Pedro Admin", role: "admin", client_id: null, client_name: null };

const AUDIT_BODY = {
  ok: true,
  mode: { value: "shadow", updated_by: null, updated_at: null },
  indexer: { last_run_at: null, cursor_day: "2026-10-05", cursor_offset: 0, quota_level: "green", quota_percent: 12, caught_up: true },
  counts_24h: { flagged: 1, exists: 0, would_create: 1, created: 0, pending: 0 },
  lanes: [{ key: "plqi", label: "Plqi" }],
  rows: [{ detected_at: "2026-10-05T10:00:00Z", deal_id: 800790, lane: "plqi", intent: "PHONE_REQUEST", verbatim: "call me", action: "would_create" }],
  next_before: null,
};

const runIn = (ctx: vm.Context, file: string, code = src(file)) => vm.runInContext(code, ctx, { filename: file });
const keys = (ctx: vm.Context) => vm.runInContext("Object.getOwnPropertyNames(globalThis)", ctx) as string[];
const diff = (after: string[], before: string[]) => after.filter((k) => !before.includes(k));

/** Top-level (column 0) declarations of a plain script. */
function topLevelNames(code: string): string[] {
  return [...code.matchAll(/^(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|var\s+|class\s+)([\w$]+)/gm)].map((m) => m[1]);
}

/** Identifiers audit.js reads from outside itself (comments, strings, object keys and locals removed). */
function externalIdentifiers(code: string): string[] {
  const s = code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, '""')
    .replace(/\/\^[^\n]*?\$\//g, "RE")
    .replace(/([{,]\s*)[\w$]+\s*:(?!:)/g, "$1");
  const own = new Set(topLevelNames(code));
  const locals = new Set<string>();
  for (const m of s.matchAll(/(?:const|let|var)\s+([\w$]+)/g)) locals.add(m[1]);
  for (const m of s.matchAll(/catch\s*\(([\w$]+)\)/g)) locals.add(m[1]);
  for (const m of s.matchAll(/\(([\w$, ]*)\)\s*=>|function\s*[\w$]*\s*\(([\w$, ]*)\)|([\w$]+)\s*=>/g)) {
    for (const p of (m[1] ?? m[2] ?? m[3] ?? "").split(",")) if (p.trim()) locals.add(p.trim());
  }
  const kw = new Set("use strict const let var function async await return if else while for of in new typeof null true false undefined this break continue try catch finally RE".split(" "));
  const ids = new Set([...s.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  return [...ids].filter((i) => !own.has(i) && !locals.has(i) && !kw.has(i)).sort();
}

// ---------------------------------------------------------------------------
// The recording host
// ---------------------------------------------------------------------------

type Listener = (ev: unknown) => void;

function host(opts: { path?: string; readyState?: "loading" | "complete" } = {}) {
  const log: string[] = [];
  const fetches: string[] = [];
  const intervals = { set: [] as Array<{ id: number; ms: number }>, cleared: [] as number[], live: new Set<number>() };
  const docListeners: Record<string, Listener[]> = {};
  const winListeners: Record<string, Listener[]> = {};
  let nextId = 1;
  const u0 = new URL(opts.path ?? "/audit", ORIGIN);
  const loc = {
    pathname: u0.pathname, search: u0.search, origin: ORIGIN,
    get href() { return ORIGIN + loc.pathname + loc.search; },
    replace(href: string) { log.push(`location.replace ${href}`); },
  };
  const apply = (url: unknown) => { const u = new URL(String(url), ORIGIN); loc.pathname = u.pathname; loc.search = u.search; };

  // Elements: #app plus any id that is currently present in #app's markup.
  const inner: Record<string, string> = {};
  const app = {
    className: "boot", textContent: "", _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v: string) { log.push("write #app"); this._html = v; for (const k of Object.keys(inner)) delete inner[k]; },
  };
  const byId = (id: string) => ({
    id, disabled: false, value: "", textContent: "", dataset: {},
    get innerHTML() { return inner[id] ?? ""; },
    set innerHTML(v: string) { log.push(`write #${id}`); inner[id] = v; },
    addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  });
  const inert = () => byId("(inert)");
  const querySelector = (sel: string) => {
    log.push(`querySelector ${sel}`);
    if (sel === "#app") return app;
    if (sel.startsWith("#")) return app._html.includes(`id="${sel.slice(1)}"`) ? byId(sel.slice(1)) : null;
    return inert();
  };

  const reply = (url: string) => {
    const path = url.split("?")[0];
    if (path === "/api/me") return { status: 200, body: { ok: true, user: ADMIN } };
    if (path === "/api/clients") return { status: 200, body: { ok: true, clients: [] } };
    if (path === "/api/audit") return { status: 200, body: AUDIT_BODY };
    return { status: 503, body: { ok: false, error: "unavailable" } };
  };

  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams, Intl,
    fetch: (url: string) => {
      log.push(`fetch ${url}`);
      fetches.push(String(url));
      const r = reply(String(url));
      return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body });
    },
    setInterval: (_fn: unknown, ms: number) => {
      const id = nextId++;
      log.push(`setInterval ${ms}`);
      intervals.set.push({ id, ms });
      intervals.live.add(id);
      return id;
    },
    clearInterval: (id: number) => { log.push(`clearInterval ${id}`); intervals.cleared.push(id); intervals.live.delete(id); },
    setTimeout: (_fn: unknown, ms: number) => { log.push(`setTimeout ${ms}`); return nextId++; },
    clearTimeout: () => { log.push("clearTimeout"); },
    queueMicrotask: () => { log.push("queueMicrotask"); },
    requestAnimationFrame: () => { log.push("requestAnimationFrame"); return 0; },
    localStorage: { getItem: () => { log.push("localStorage"); return null; }, setItem: () => { log.push("localStorage"); } },
    sessionStorage: { getItem: () => { log.push("sessionStorage"); return null; }, setItem: () => { log.push("sessionStorage"); } },
    document: {
      get readyState() { log.push("document.readyState"); return opts.readyState ?? "loading"; },
      querySelector,
      querySelectorAll: (sel: string) => { log.push(`querySelectorAll ${sel}`); return []; },
      getElementById: (id: string) => querySelector(`#${id}`),
      createElement: (t: string) => { log.push(`createElement ${t}`); return inert(); },
      addEventListener: (type: string, fn: Listener) => { log.push(`document.addEventListener ${type}`); (docListeners[type] ||= []).push(fn); },
      removeEventListener: (type: string) => { log.push(`document.removeEventListener ${type}`); },
      get body() { log.push("document.body"); return inert(); },
      get title() { log.push("document.title"); return ""; },
      set title(_v: string) { log.push("write document.title"); },
    },
    window: {
      addEventListener: (type: string, fn: Listener) => { log.push(`window.addEventListener ${type}`); (winListeners[type] ||= []).push(fn); },
      removeEventListener: (type: string) => { log.push(`window.removeEventListener ${type}`); },
      get location() { log.push("window.location"); return loc; },
      history: {
        pushState: (_s: unknown, _t: string, url: unknown) => { log.push(`pushState ${url}`); apply(url); },
        replaceState: (_s: unknown, _t: string, url: unknown) => { log.push(`replaceState ${url}`); apply(url); },
      },
    },
  });

  const run = (expr: string): unknown => vm.runInContext(expr, ctx);
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  /** Loads one public/ script; returns the thrown error (or null) and what it did to the host. */
  const load = (file: string, code?: string) => {
    const mark = log.length;
    const before = keys(ctx);
    let error: unknown = null;
    try { runIn(ctx, file, code); } catch (e) { error = e; }
    return { error, effects: log.slice(mark), added: diff(keys(ctx), before) };
  };
  const fireDomContentLoaded = async () => {
    for (const fn of docListeners.DOMContentLoaded || []) fn({});
    await flush();
  };
  /** A left-click on <a href> through the click listener boot() registered. */
  const click = async (href: string) => {
    const onClick = (docListeners.click ?? []).at(-1); // boot() registers last, after leaddashboard.js
    expect(onClick, "boot() registered the document click handler").toBeDefined();
    const a = { href: new URL(href, ORIGIN).href, target: "", hasAttribute: () => false, getAttribute: (n: string) => (n === "href" ? href : null) };
    onClick!({
      target: { closest: (sel: string) => (sel === "a[href^='/']" ? a : null) },
      metaKey: false, ctrlKey: false, shiftKey: false, button: 0, preventDefault() {},
    });
    await flush();
  };
  const listenerCounts = () => ({
    document: Object.fromEntries(Object.entries(docListeners).map(([k, v]) => [k, v.length])),
    window: Object.fromEntries(Object.entries(winListeners).map(([k, v]) => [k, v.length])),
  });
  return { ctx, run, flush, load, log, fetches, intervals, app, inner, loc, fireDomContentLoaded, click, listenerCounts };
}

/** Boots the SPA on `path` with scripts in `order`; returns the host after route(). */
async function bootWith(order: string[], path = "/audit") {
  const h = host({ path, readyState: "loading" });
  const loads: Record<string, ReturnType<typeof h.load>> = {};
  for (const f of order) loads[f] = h.load(f);
  return { h, loads };
}

function expectAuditDefinedAndPure(load: { error: unknown; effects: string[]; added: string[] }) {
  expect(load.error, "audit.js throws nothing at load").toBeNull();
  expect(load.effects, "audit.js touches no host API at load").toEqual([]);
  expect(load.added, "audit.js adds exactly its functions to globalThis").toEqual(AUDIT_FUNCS);
}

function expectMountedAudit(h: ReturnType<typeof host>) {
  expect(h.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/audit?"]);
  expect(h.run("state.mounted")).toBe("audit");
  expect(h.app.innerHTML).toContain('id="audit-root"');
  expect(h.inner["audit-root"]).toContain("Shadow mode: every flagged reply is recorded here");
  expect(h.inner["audit-root"]).toContain("Would create");
  expect(h.inner["audit-root"]).not.toMatch(/NaN|undefined|\[object Object\]/);
  expect(h.intervals.set.map((i) => i.ms)).toEqual([30000]);
  expect(h.intervals.live.size).toBe(1);
}

// ---------------------------------------------------------------------------

describe("AUD-AUDIT-UI-013: audit.js is safe to load before boot and defines its API", () => {
  it("AUD-AUDIT-UI-013a: alone in an EMPTY realm (no document, window, fetch or timers) it loads, adds exactly its functions and a default auditUi", () => {
    const ctx = vm.createContext({});
    const before = keys(ctx);
    expect(() => runIn(ctx, "audit.js")).not.toThrow();
    expect(diff(keys(ctx), before)).toEqual(AUDIT_FUNCS);
    for (const name of AUDIT_FUNCS) {
      const kind = vm.runInContext(`${name}.constructor.name`, ctx);
      expect(kind, name).toBe(AUDIT_ASYNC.includes(name) ? "AsyncFunction" : "Function");
    }
    expect(vm.runInContext("viewAudit.length", ctx)).toBe(0);
    // auditUi is a script-scope binding, not a window property.
    expect(vm.runInContext("typeof auditUi", ctx)).toBe("object");
    expect(vm.runInContext(`"auditUi" in globalThis`, ctx)).toBe(false);
    expect(JSON.parse(vm.runInContext("JSON.stringify(auditUi)", ctx) as string)).toEqual(AUDIT_DEFAULT);
    expect(vm.runInContext("Object.keys(auditUi)", ctx)).toEqual(Object.keys(AUDIT_DEFAULT));
    expect(vm.runInContext("Object.keys(auditUi.filters)", ctx)).toEqual(["lane", "intent", "action", "deal_id"]);
    // The pure helpers work with no host at all.
    expect(vm.runInContext(`auditDealIdOk("800790") && !auditDealIdOk("abc")`, ctx)).toBe(true);
    expect(vm.runInContext(`auditIntent("PHONE_REQUEST")`, ctx)).toBe("Phone request");
  });

  it("AUD-AUDIT-UI-013b: under a recording host it reads no document/window/storage, fetches nothing and arms no timer at load", () => {
    for (const readyState of ["loading", "complete"] as const) {
      const h = host({ readyState });
      const r = h.load("audit.js");
      expectAuditDefinedAndPure(r);
      expect(h.log).toEqual([]);
      expect(h.listenerCounts()).toEqual({ document: {}, window: {} });
    }
  });

  it("AUD-AUDIT-UI-013c: in index.html order, before boot: audit.js does nothing at load; DOMContentLoaded -> boot -> route('/audit') mounts the screen", async () => {
    const { h, loads } = await bootWith(SCRIPTS);
    for (const f of SCRIPTS) expect(loads[f].error, `${f} loads without throwing`).toBeNull();
    // What each script does at load, so every listener is attributed: audit.js does nothing.
    expect(Object.fromEntries(SCRIPTS.filter((f) => loads[f].effects.length).map((f) => [f, loads[f].effects]))).toEqual({
      "app.js": ["window.addEventListener pageshow", "document.readyState", "document.addEventListener DOMContentLoaded"],
      "agents.js": ["document.addEventListener keydown"],
      "leaddashboard.js": ["document.addEventListener click", "document.addEventListener keydown"],
      "directives.js": ["document.addEventListener keydown"],
    });
    expectAuditDefinedAndPure(loads["audit.js"]);
    // Before boot: app.js deferred boot() to DOMContentLoaded and nothing was fetched yet.
    expect(h.fetches).toEqual([]);
    expect(h.listenerCounts().document.DOMContentLoaded).toBe(1);
    expect(h.intervals.set).toEqual([]);
    expect(JSON.parse(h.run("JSON.stringify(auditUi)") as string)).toEqual(AUDIT_DEFAULT);
    // The scripts after it do not replace its API.
    for (const name of AUDIT_FUNCS) expect(h.run(`typeof ${name}`), name).toBe("function");
    // The globals route() relies on for /audit, with the expected types.
    for (const name of AUDIT_NEEDS_FROM_APP.filter((n) => n !== "state")) expect(h.run(`typeof ${name}`), name).toBe("function");
    expect(h.run("typeof state")).toBe("object");
    expect(h.run("state.mounted")).toBeNull();
    expect(src("app.js")).toMatch(/if \(path === "\/audit"\) \{\s*if \(state\.me\.role !== "admin"\) return viewForbidden\("Intent Audit", SDROPS_WHY\);\s*return viewAudit\(\);/);

    await h.fireDomContentLoaded();
    expectMountedAudit(h);
    expect(h.run("auditUi.timer")).toBe(h.intervals.set[0].id);
    expect(h.run("auditUi.data && auditUi.data.ok")).toBe(true);
    expect(h.run("auditUi.dialog")).toBe(false);
  });

  it("AUD-AUDIT-UI-013d: loaded BEFORE app.js it still loads clean, nothing later overwrites it, and boot mounts /audit identically", async () => {
    const order = ["audit.js", ...SCRIPTS.filter((f) => f !== "audit.js")];
    const h = host({ path: "/audit", readyState: "loading" });
    const first = h.load("audit.js");
    expectAuditDefinedAndPure(first);
    const refs = vm.runInContext(`[${AUDIT_FUNCS.join(",")}]`, h.ctx) as unknown[];
    for (const f of order.slice(1)) {
      const r = h.load(f);
      expect(r.error, f).toBeNull();
      expect(r.added.filter((k) => AUDIT_FUNCS.includes(k)), `${f} redefines none of audit.js`).toEqual([]);
    }
    const after = vm.runInContext(`[${AUDIT_FUNCS.join(",")}]`, h.ctx) as unknown[];
    after.forEach((fn, i) => expect(fn === refs[i], AUDIT_FUNCS[i]).toBe(true));
    await h.fireDomContentLoaded();
    expectMountedAudit(h);
  });

  it("AUD-AUDIT-UI-013e: everything audit.js reads from outside is the host or app.js -- and app.js alone is enough to mount /audit", async () => {
    const ext = externalIdentifiers(src("audit.js"));
    expect(ext).toEqual([...AUDIT_NEEDS_FROM_APP, ...AUDIT_NEEDS_FROM_HOST].sort());
    // Each app-side name is declared at the top of app.js and by no other screen script.
    const owners = (n: string) => SCRIPTS.filter((f) => topLevelNames(src(f)).includes(n));
    for (const n of AUDIT_NEEDS_FROM_APP) expect(owners(n), n).toEqual(["app.js"]);
    // Only app.js + audit.js: the screen mounts and renders with no ReferenceError.
    const h = host({ path: "/audit", readyState: "loading" });
    expect(h.load("app.js").error).toBeNull();
    expectAuditDefinedAndPure(h.load("audit.js"));
    const rejections: unknown[] = [];
    const onRej = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRej);
    try {
      await h.fireDomContentLoaded();
    } finally {
      process.off("unhandledRejection", onRej);
    }
    expect(rejections).toEqual([]);
    expectMountedAudit(h);
  });

  it("AUD-AUDIT-UI-013f: no accidental globals -- audit.js's names collide with no other script, the realm, or a window property", () => {
    const audit = topLevelNames(src("audit.js"));
    expect(audit).toEqual(AUDIT_TOP);
    for (const f of SCRIPTS.filter((x) => x !== "audit.js")) {
      expect(topLevelNames(src(f)).filter((n) => audit.includes(n)), `${f} vs audit.js`).toEqual([]);
    }
    const realm = vm.runInNewContext("Object.getOwnPropertyNames(globalThis)") as string[];
    const windowProps = ["close", "open", "print", "stop", "name", "status", "location", "history", "event", "length", "top", "parent", "self", "frames", "origin", "focus", "blur", "find", "scroll", "alert", "confirm", "prompt", "fetch", "navigator", "screen", "external", "closed", "opener"];
    expect(audit.filter((n) => realm.includes(n) || windowProps.includes(n))).toEqual([]);
    // In the full index.html load, audit.js's contribution to globalThis is exactly the 21 functions.
    const h = host();
    let added: string[] = [];
    for (const f of SCRIPTS) { const r = h.load(f); if (f === "audit.js") added = r.added; }
    expect(added).toEqual(AUDIT_FUNCS);
    expect(h.run(`"auditUi" in globalThis`)).toBe(false);
  });

  it("AUD-AUDIT-UI-013g: loading it twice throws a redeclaration SyntaxError before any statement runs -- no second state, no stacked listener or interval", async () => {
    // (1) Bare realm: the first copy's state and functions survive.
    const ctx = vm.createContext({});
    runIn(ctx, "audit.js");
    vm.runInContext(`auditUi.filters.lane = "plqi"; globalThis.__ui = auditUi; globalThis.__view = viewAudit;`, ctx);
    const before = keys(ctx);
    expect(() => runIn(ctx, "audit.js")).toThrow(/Identifier 'auditUi' has already been declared/);
    expect(vm.runInContext(`auditUi === __ui && viewAudit === __view && auditUi.filters.lane`, ctx)).toBe("plqi");
    expect(keys(ctx)).toEqual(before);

    // (2) A booted SPA mounted on /audit: a second copy changes nothing.
    const { h } = await bootWith(SCRIPTS);
    await h.fireDomContentLoaded();
    expectMountedAudit(h);
    const listeners = h.listenerCounts();
    const timer = h.run("auditUi.timer");
    const second = h.load("audit.js");
    expect(String(second.error)).toMatch(/SyntaxError: Identifier 'auditUi' has already been declared/);
    expect(second.effects).toEqual([]);
    expect(second.added).toEqual([]);
    expect(h.listenerCounts()).toEqual(listeners);
    expect(h.intervals.live.size).toBe(1);
    expect(h.run("auditUi.timer")).toBe(timer);
    expect(h.fetches).toEqual(["/api/me", "/api/users/me", "/api/clients", "/api/audit?"]);
  });

  it("AUD-AUDIT-UI-013h: re-mounting by user navigation (/audit -> /sla -> /audit -> lane chip) keeps exactly one live 30 s interval and adds no document/window listener", async () => {
    const { h } = await bootWith(SCRIPTS);
    await h.fireDomContentLoaded();
    expectMountedAudit(h);
    const afterBoot = h.listenerCounts();
    // audit.js added no document/window listener: these are app.js's (DOMContentLoaded,
    // click, popstate) and the load-time listeners of agents.js, leaddashboard.js and directives.js.
    expect(afterBoot).toEqual({ document: { DOMContentLoaded: 1, keydown: 3, click: 2 }, window: { pageshow: 1, popstate: 1 } }); // pageshow: F125, at load

    await h.click("/sla");
    expect(h.run("state.mounted")).toBe("sla");
    await h.click("/audit");
    expect(h.run("state.mounted")).toBe("audit");
    await h.click("/audit?lane=plqi");
    expect(h.loc.search).toBe("?lane=plqi");
    expect(h.run("auditUi.filters.lane")).toBe("plqi");

    expect(h.fetches.filter((u) => u.startsWith("/api/audit"))).toEqual(["/api/audit?", "/api/audit?", "/api/audit?lane=plqi"]);
    // Three mounts, three intervals set, each earlier one cleared: one live.
    expect(h.intervals.set.map((i) => i.ms)).toEqual([30000, 30000, 30000]);
    expect(h.intervals.cleared).toEqual(h.intervals.set.slice(0, 2).map((i) => i.id));
    expect([...h.intervals.live]).toEqual([h.intervals.set[2].id]);
    expect(h.run("auditUi.timer")).toBe(h.intervals.set[2].id);
    expect(h.listenerCounts()).toEqual(afterBoot);
    // F43 (viewAudit never resets auditUi.dialog) is referenced, not asserted here.
  });

  it("AUD-AUDIT-UI-013i: index.html loads audit.js exactly once as a deferred classic script, after app.js", () => {
    const html = src("index.html");
    const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(tags.map((t) => (t[1].match(/\bsrc="([^"]+)"/) || [])[1])).toEqual(SCRIPTS.map((f) => `/${f}`));
    expect(SCRIPTS[0]).toBe("app.js");
    expect(new Set(SCRIPTS).size, "no script twice").toBe(SCRIPTS.length);
    for (const f of SCRIPTS) expect(() => src(f), f).not.toThrow();
    for (const [, attrs, body] of tags) {
      expect(attrs, attrs).toMatch(/(^|\s)defer(\s|$)/);
      expect(attrs, attrs).not.toMatch(/\basync\b|\btype=|\bnomodule\b/);
      expect(body.trim(), "no inline script").toBe("");
    }
    expect(tags.filter((t) => t[1].includes('src="/audit.js"'))).toHaveLength(1);
    // app.js waits for DOMContentLoaded (fires after every deferred script) unless the document is already
    // "complete". Fix round 7c (F121, on purpose): deferred scripts run while readyState is "interactive",
    // so the old `=== "loading"` gate never waited.
    expect(src("app.js")).toMatch(/if \(document\.readyState === "complete"\) \{\s*domLoaded = true;\s*boot\(\);\s*\} else \{\s*document\.addEventListener\("DOMContentLoaded", \(\) => \{ domLoaded = true; boot\(\); \}, \{ once: true \}\);\s*\}/);
  });

  it("AUD-AUDIT-UI-013j (mirror): sla.js loads the same way; directives.js's only load effect is ONE keydown listener, never stacked", () => {
    // sla.js: no shipped load-safety test exists -- mirrored here.
    const sctx = vm.createContext({});
    const sbefore = keys(sctx);
    expect(() => runIn(sctx, "sla.js")).not.toThrow();
    expect(diff(keys(sctx), sbefore)).toEqual(SLA_FUNCS);
    expect(JSON.parse(vm.runInContext("JSON.stringify(slaUi)", sctx) as string)).toEqual({ data: null, days: 14, tab: "overview", refocus: null, seq: 0 });
    expect(vm.runInContext(`"slaUi" in globalThis`, sctx)).toBe(false);
    expect(() => runIn(sctx, "sla.js")).toThrow(/Identifier 'slaUi' has already been declared/);
    const sh = host();
    const sl = sh.load("sla.js");
    expect(sl.error).toBeNull();
    expect(sl.effects).toEqual([]);

    // directives.js (shipped DIR-UI-011): it needs a document at load -- by design.
    expect(() => runIn(vm.createContext({}), "directives.js")).toThrow(/document is not defined/);
    const dh = host();
    const d1 = dh.load("directives.js");
    expect(d1.error).toBeNull();
    expect(d1.effects).toEqual(["document.addEventListener keydown"]);
    const d2 = dh.load("directives.js");
    expect(String(d2.error)).toMatch(/Identifier 'dirUi' has already been declared/);
    expect(d2.effects).toEqual([]);
    expect(dh.listenerCounts()).toEqual({ document: { keydown: 1 }, window: {} });
  });
});
