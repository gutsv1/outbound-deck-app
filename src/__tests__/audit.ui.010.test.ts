// AUD-AUDIT-UI-010 -- Polling is scheduled every 30 s and deferred while the dialog is open.
// QA suite for TASK-005-094 (independent of the shipped sdrops.ui.test.ts),
//. node:vm, fake clock, recording fetch. No browser.
//
// -- DERIVED AC (original test-builder AC lost in the results wipe) ------------
// Sources: test-plan-intent-audit.md "Intent Audit screen" (UI-010, E2E-AUD-015),
// test-coverage-intent-audit.md IE-017 / EC-043 / CSR-010, spec.md file table
// ("30 s poll while mounted") and the Audit-page state paragraph ("polls GET
// /api/audit every 30 s while mounted ... the mode-switch dialog is torn down on
// navigation and is never left open across a poll (the poll is deferred while
// the dialog is open)").
//
//  AC1 One mount registers exactly one 30000 ms interval; each 30 s tick issues
//      exactly one GET /api/audit; nothing fires before 30 s.
//  AC2 Each tick carries the CURRENT filters (URL on mount, then chip / select /
//      deal-id changes); a filter change remounts without stacking intervals.
//  AC3 EC-043 / CSR-010: while the mode dialog is open no tick fetches and the
//      dialog is left intact; polling resumes after Cancel, after a successful
//      confirm, and after a failed confirm followed by Cancel.
//  AC4 Leaving /audit stops polling; remounting never stacks intervals (one GET
//      per tick after any number of leave/return cycles).
//  AC5 "Torn down on navigation": leaving with the dialog open and coming back
//      gives a mounted page that polls again.
//  AC6 Refresh / Try again / Older never add an interval.
//  AC7 Overlapping slow responses: shipped behaviour pinned (last to RESOLVE paints).
//  AC8 F32: a tick after an Older walk keeps the on-screen list.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Call = { url: string; method: string; body?: string };
type Resp = { status: number; body: unknown };
type Fake = {
  sel: string; innerHTML: string; textContent: string; value: string; disabled: boolean;
  dataset: Record<string, string>; handlers: Record<string, ((ev?: unknown) => unknown)[]>;
  addEventListener(t: string, f: (ev?: unknown) => unknown): void;
  fire(t: string): Promise<void>; click(): Promise<void>;
};

function fake(sel: string, dataset: Record<string, string> = {}): Fake {
  const el: Fake = {
    sel, innerHTML: "", textContent: "", value: "", disabled: false, dataset, handlers: {},
    addEventListener(t, f) { (el.handlers[t] ||= []).push(f); },
    async fire(t) { await Promise.all((el.handlers[t] || []).map((f) => f({}))); },
    click() { return el.fire("click"); },
  };
  return el;
}

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

function load(search = "") {
  // -- fake clock: real ids, real clearInterval, advance() fires due callbacks.
  let now = 0, nextId = 0;
  const timers = new Map<number, { fn: () => unknown; ms: number; due: number }>();
  const registered: { id: number; ms: number }[] = [];
  const cleared: number[] = [];
  const clock = {
    setInterval: (fn: () => unknown, ms: number) => { const id = ++nextId; timers.set(id, { fn, ms, due: now + ms }); registered.push({ id, ms }); return id; },
    clearInterval: (id: number) => { cleared.push(id); timers.delete(id); },
  };
  async function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      let pick: [number, { fn: () => unknown; ms: number; due: number }] | null = null;
      for (const e of timers) if (e[1].due <= end && (!pick || e[1].due < pick[1].due)) pick = e;
      if (!pick) break;
      now = pick[1].due; pick[1].due += pick[1].ms;
      pick[1].fn();
      await flush();
    }
    now = end;
  }

  // -- fake DOM: #audit-root / #au-dialog exist only while the audit shell is in #app.
  let root: Fake | null = null, dialog: Fake | null = null;
  const last: Record<string, Fake[]> = {};
  const app = {
    className: "", textContent: "", _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v: string) {
      this._html = v;
      root = v.includes('id="audit-root"') ? fake("#audit-root") : null;
      dialog = v.includes('id="au-dialog"') ? fake("#au-dialog") : null;
    },
  };
  const html = () => (root ? root.innerHTML : "") + (dialog ? dialog.innerHTML : "");
  const has = (cls: string) => new RegExp('class="[^"]*\\b' + cls + '\\b').test(html());
  const keep = (sel: string, els: Fake[]) => { last[sel] = els; return els; };
  const one = (sel: string, present: boolean, ds: Record<string, string> = {}) => present ? keep(sel, [fake(sel, ds)])[0] : null;
  const document = {
    readyState: "complete",
    querySelector(sel: string) {
      if (sel === "#app") return app;
      if (sel === "#signout") return fake("#signout");
      if (sel === "#audit-root") return root;
      if (sel === "#au-dialog") return dialog;
      if (sel === "#au-intent") return one(sel, html().includes('id="au-intent"'));
      if (sel === "#au-action") return one(sel, html().includes('id="au-action"'));
      if (sel === "#au-deal") return one(sel, html().includes('id="au-deal"'));
      if (sel === ".au-confirm") {
        const m = /class="btn-primary au-confirm" data-mode="(\w+)"/.exec(html());
        return one(sel, !!m, m ? { mode: m[1] } : {});
      }
      if (sel.startsWith(".")) return one(sel, has(sel.slice(1)));
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === ".au-refresh") return keep(sel, Array.from({ length: (html().match(/class="[^"]*\bau-refresh\b/g) || []).length }, () => fake(sel)));
      if (sel === "[data-au-lane]") return keep(sel, [...html().matchAll(/data-au-lane="([^"]*)"/g)].map((m) => fake(sel, { auLane: m[1] })));
      if (sel === "[data-au-action]") return keep(sel, [...html().matchAll(/data-au-action="([^"]*)"/g)].map((m) => fake(sel, { auAction: m[1] })));
      return [];
    },
    addEventListener() {},
    body: {},
  };

  const calls: Call[] = [];
  let responder: (c: Call) => Resp | Promise<Resp> = () => ({ status: 200, body: page([]) });
  const location = { pathname: "/audit", search, origin: "https://outbound-deck.test", replace() {} };
  const setUrl = (u: URL) => { location.pathname = u.pathname; location.search = u.search; };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, document,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    fetch: (url: string, opts?: { method?: string; body?: string }) => {
      if (url === "/api/me") return new Promise(() => {}); // boot() parks; the test drives route()
      const c: Call = { url, method: opts?.method || "GET", body: opts?.body };
      calls.push(c);
      return Promise.resolve(responder(c)).then((r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, // A fresh object per read, like a real body: loadAudit(true) mutates body.rows.
        json: () => Promise.resolve(JSON.parse(JSON.stringify(r.body))) }));
    },
    window: {
      addEventListener() {}, location,
      history: { pushState: (_s: unknown, _t: string, u: URL) => setUrl(u), replaceState: (_s: unknown, _t: string, u: URL) => setUrl(u) },
    },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin", name: "Pedro" }`);
  const gets = () => calls.filter((c) => c.method === "GET" && c.url.startsWith("/api/audit?"));
  return {
    run, calls, gets, registered, cleared, advance, last, location,
    live: () => timers.size,
    root: () => root, dialog: () => dialog,
    respond: (f: typeof responder) => { responder = f; },
    /** A real route change: pushState + route(), as app.js navigate() / popstate do. */
    go: async (href: string) => { run(`navigate(${JSON.stringify(href)})`); await flush(); },
    back: async (href: string) => { setUrl(new URL(href, location.origin)); run(`route()`); await flush(); },
    btn: (sel: string, i = 0) => { const els = last[sel]; expect(els && els[i], `${sel} bound by auditBind`).toBeTruthy(); return els[i]; },
  };
}

function row(id: number, iso: string) {
  return { note_id: id, deal_id: 801479 + id, lane: "westi", intent: "PHONE_REQUEST", verbatim: "call me " + id, action: "would_create", detected_at: iso };
}
function page(rows: unknown[], over: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: { value: "shadow", updated_by: null, updated_at: null },
    indexer: { cursor_day: "2026-10-05", cursor_offset: 0, last_run_at: null, caught_up: true, quota_level: "ok", quota_percent: 10, backfill: null },
    counts_24h: { flagged: 5, exists: 0, would_create: 3, created: 0, pending: 2, skipped_closed: 0, skipped_stale: 0, failed: 0 },
    lanes: [{ key: "westi", label: "Westi" }],
    rows, next_before: null, next_before_note_id: null,
    ...over,
  };
}
const shown = (h: string) => /Showing (\d+)/.exec(h)?.[1];
const rowCount = (h: string) => (h.match(/<tr><td class="au-time">/g) || []).length;

describe("AUD-AUDIT-UI-010 polling is scheduled every 30 s and deferred while the dialog is open", () => {
  it("AUD-AUDIT-UI-010 AC1 one mount = one 30000 ms interval; one GET per 30 s tick, none before", async () => {
    const t = load();
    t.run(`route()`); await flush();
    expect(t.registered.map((r) => r.ms)).toEqual([30000]);
    expect(t.live()).toBe(1);
    expect(t.gets().map((c) => c.url)).toEqual(["/api/audit?"]);
    await t.advance(29999);
    expect(t.gets()).toHaveLength(1);
    await t.advance(1);
    expect(t.gets()).toHaveLength(2);
    await t.advance(90000);
    expect(t.gets()).toHaveLength(5);
    expect(t.calls.every((c) => c.method === "GET" && c.url === "/api/audit?")).toBe(true);
    expect(t.registered).toHaveLength(1);
  });

  it("AUD-AUDIT-UI-010 AC2 every tick carries the current filters; chip / select / deal changes remount without stacking", async () => {
    const t = load("?lane=westi&intent=PHONE_REQUEST&deal_id=801531");
    t.run(`route()`); await flush();
    await t.advance(30000);
    expect(t.gets().map((c) => c.url)).toEqual(Array(2).fill("/api/audit?lane=westi&intent=PHONE_REQUEST&deal_id=801531"));

    // User clicks the "Task existed" action chip -> navigate -> route -> viewAudit remount.
    await t.btn("[data-au-action]", 0).click(); await flush();
    expect(t.location.search).toBe("?lane=westi&intent=PHONE_REQUEST&action=exists&deal_id=801531");
    expect(t.registered).toHaveLength(2);
    expect(t.cleared).toEqual([t.registered[0].id]);
    expect(t.live()).toBe(1);
    const before = t.gets().length;
    await t.advance(30000);
    expect(t.gets().slice(before).map((c) => c.url)).toEqual(["/api/audit?lane=westi&intent=PHONE_REQUEST&action=exists&deal_id=801531"]);

    // Intent select -> "All intents".
    const intent = t.btn("#au-intent"); intent.value = ""; await intent.fire("change"); await flush();
    // Deal box -> invalid text is dropped from the filter (F26 rule).
    const deal = t.btn("#au-deal"); deal.value = "abc"; await deal.fire("change"); await flush();
    // Lane chip "All".
    await t.btn("[data-au-lane]", 0).click(); await flush();
    expect(t.location.search).toBe("?action=exists");
    expect(t.live()).toBe(1);
    const mark = t.gets().length;
    await t.advance(60000);
    expect(t.gets().slice(mark).map((c) => c.url)).toEqual(["/api/audit?action=exists", "/api/audit?action=exists"]);
  });

  it("AUD-AUDIT-UI-010 AC3 EC-043/CSR-010 no poll while the dialog is open; resumes after Cancel, confirm, and failed-confirm+Cancel", async () => {
    const t = load();
    t.respond((c) => c.method === "PUT" ? { status: 200, body: { ok: true, mode: "active" } } : { status: 200, body: page([row(1, "2026-10-05T10:00:00Z")]) });
    t.run(`route()`); await flush();

    // Open -> 3 ticks -> no GET, dialog untouched.
    await t.btn(".au-mode").click();
    const open = t.dialog()!.innerHTML;
    expect(open).toContain('role="dialog"');
    expect(open).toContain("3 rows currently marked");
    const g0 = t.gets().length;
    await t.advance(90000);
    expect(t.gets()).toHaveLength(g0);
    expect(t.dialog()!.innerHTML).toBe(open);
    // Cancel -> next tick fetches.
    await t.btn(".au-cancel").click();
    expect(t.dialog()!.innerHTML).toBe("");
    await t.advance(30000);
    expect(t.gets()).toHaveLength(g0 + 1);

    // Open -> confirm (200) -> PUT then one GET; then the poll resumes.
    await t.btn(".au-mode").click();
    await t.advance(30000);
    const g1 = t.gets().length;
    expect(g1).toBe(g0 + 1);
    await t.btn(".au-confirm").click(); await flush();
    expect(t.calls.filter((c) => c.method === "PUT").map((c) => [c.url, c.body])).toEqual([["/api/audit/mode", '{"mode":"active"}']]);
    expect(t.dialog()!.innerHTML).toBe("");
    expect(t.gets()).toHaveLength(g1 + 1);
    await t.advance(30000);
    expect(t.gets()).toHaveLength(g1 + 2);

    // Failed confirm -> dialog stays, poll still deferred -> Cancel -> resumes.
    t.respond((c) => c.method === "PUT" ? { status: 500, body: { ok: false } } : { status: 200, body: page([]) });
    await t.btn(".au-mode").click();
    const confirm = t.btn(".au-confirm");
    await confirm.click(); await flush();
    expect(confirm.disabled).toBe(false);
    expect(t.dialog()!.innerHTML).toContain('role="dialog"');
    const g2 = t.gets().length;
    await t.advance(60000);
    expect(t.gets()).toHaveLength(g2);
    await t.btn(".au-cancel").click();
    await t.advance(30000);
    expect(t.gets()).toHaveLength(g2 + 1);
    expect(t.registered).toHaveLength(1);
  });

  it("AUD-AUDIT-UI-010 AC4 leaving /audit stops polling; remounts never stack (one GET per tick after 5 cycles)", async () => {
    const t = load();
    t.run(`route()`); await flush();
    await t.go("/nowhere");
    expect(t.run(`state.mounted`)).toBe("notfound");
    const g = t.gets().length;
    await t.advance(120000);
    expect(t.gets()).toHaveLength(g); // no request while another screen is mounted
    for (let i = 0; i < 5; i++) {
      await t.go("/audit");
      expect(t.live()).toBe(1);
      const m = t.gets().length;
      await t.advance(30000);
      expect(t.gets()).toHaveLength(m + 1);
      await t.back("/nowhere");
      await t.advance(30000);
      expect(t.gets()).toHaveLength(m + 1);
    }
    expect(t.registered).toHaveLength(6);
    expect(t.registered.every((r) => r.ms === 30000)).toBe(true);
  });

  it("AUD-AUDIT-UI-010 AC4 (F43 O1, fix round 4): the first tick after leaving the route clears the interval; the next mount arms one", async () => {
    const t = load();
    t.run(`route()`); await flush();
    const id = t.registered[0].id;
    await t.go("/nowhere");
    const g = t.gets().length;
    await t.advance(90000);              // ticks on another screen
    expect(t.gets()).toHaveLength(g);    // fetch nothing ...
    expect(t.cleared).toEqual([id]);     // ... and the first one clears the timer, like directives.js
    expect(t.live()).toBe(0);
    await t.go("/audit");
    expect(t.live()).toBe(1);
  });

  it("AUD-AUDIT-UI-010 AC5 (F43, fixed in round 4): dialog torn down on navigation; poll while mounted", async () => {
    const t = load();
    t.run(`route()`); await flush();
    await t.btn(".au-mode").click();
    await t.back("/nowhere");
    await t.go("/audit");
    const g = t.gets().length;
    await t.advance(30000);
    expect(t.gets()).toHaveLength(g + 1);
  });

  it("AUD-AUDIT-UI-010 AC6 Refresh, Try again and Older never add an interval", async () => {
    const t = load();
    const q: Resp[] = [
      { status: 200, body: page([row(1, "2026-10-05T10:00:00Z")], { next_before: "2026-10-05T10:00:00Z", next_before_note_id: 1 }) },
      { status: 200, body: page([row(1, "2026-10-05T10:00:00Z")], { next_before: "2026-10-05T10:00:00Z", next_before_note_id: 1 }) },
      { status: 503, body: { ok: false, error: "audit_unavailable" } },
      { status: 200, body: page([row(1, "2026-10-05T10:00:00Z")], { next_before: "2026-10-05T10:00:00Z", next_before_note_id: 1 }) },
      { status: 200, body: page([row(2, "2026-10-04T10:00:00Z")]) },
    ];
    t.respond(() => q.shift()!);
    t.run(`route()`); await flush();
    await t.btn(".au-refresh").click(); await flush();
    await t.btn(".au-refresh").click(); await flush();
    expect(t.root()!.innerHTML).toContain("Intent Audit unavailable");
    await t.btn(".au-refresh").click(); await flush(); // Try again
    await t.btn(".au-more").click(); await flush();
    expect(t.gets().map((c) => c.url)).toEqual([
      "/api/audit?", "/api/audit?", "/api/audit?", "/api/audit?",
      "/api/audit?before=2026-10-05T10%3A00%3A00Z&before_note_id=1",
    ]);
    expect(t.registered).toHaveLength(1);
    expect(t.live()).toBe(1);
    expect(t.calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("AUD-AUDIT-UI-010 AC7 (F43 O2, fix round 4): overlapping responses paint in REQUEST order -- a stale slow body is dropped", async () => {
    const t = load();
    let release: ((r: Resp) => void) | null = null;
    let n = 0;
    t.respond(() => {
      n++;
      if (n === 1) return { status: 200, body: page([row(1, "2026-10-05T09:00:00Z")]) };
      if (n === 2) return new Promise<Resp>((r) => { release = r; }); // Refresh: slow
      return { status: 200, body: page([row(3, "2026-10-05T11:00:00Z"), row(4, "2026-10-05T10:30:00Z")]) }; // tick: fast
    });
    t.run(`route()`); await flush();
    void t.btn(".au-refresh").click(); await flush();
    // Fix round 5b-2 (F114, on purpose): a tick never overtakes a GET in
    // flight -- it is skipped and the head says the data may be stale.
    await t.advance(30000);
    expect(t.gets()).toHaveLength(2);
    expect(t.run(`auditUi.missed`)).toBe(1);
    expect(t.run(`auditUpdatedHtml(auditUi.loadedAt, auditUi.missed > 0)`)).toContain("data may be stale");
    // Request order still rules between user actions: a second Refresh
    // lands first and the slow first body is dropped (F43 O2).
    void t.btn(".au-refresh").click(); await flush();
    expect(t.gets()).toHaveLength(3);
    expect(shown(t.root()!.innerHTML)).toBe("2");
    release!({ status: 200, body: page([row(2, "2026-10-05T09:30:00Z")]) }); await flush();
    // The OLDER request's body arrives last and is ignored.
    expect(shown(t.root()!.innerHTML)).toBe("2");
    expect(t.root()!.innerHTML).not.toContain("call me 2");
    expect(t.run(`auditUi.data.rows.length`)).toBe(2);
    // Nothing is out any more: the next tick polls again, and paints fresh.
    expect(t.run(`auditUi.missed`)).toBe(0);
    expect(t.root()!.innerHTML).not.toContain("data may be stale");
    await t.advance(30000);
    expect(t.gets()).toHaveLength(4);
  });

  it("AUD-AUDIT-UI-010 AC8 (F32, fixed in round 4): the poll keeps the 5 on-screen rows after an Older walk", async () => {
    const t = load();
    const first = page([1, 2, 3].map((i) => row(i, `2026-10-05T1${i}:00:00Z`)), { next_before: "2026-10-05T11:00:00Z", next_before_note_id: 1 });
    const older = page([row(9, "2026-10-04T08:00:00Z"), row(8, "2026-10-04T07:00:00Z")]);
    t.respond((c) => ({ status: 200, body: c.url.includes("before=") ? older : first }));
    t.run(`route()`); await flush();
    await t.btn(".au-more").click(); await flush();
    await t.advance(30000);
    expect(rowCount(t.root()!.innerHTML)).toBe(5);
  });
});
