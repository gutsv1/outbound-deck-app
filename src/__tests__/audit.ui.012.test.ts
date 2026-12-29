// AUD-AUDIT-UI-012 -- The backfill control reflects the backfill cursor and
// loops until done.
// QA suite for TASK-005-096 (independent of the shipped sdrops.ui.test.ts),
//. node:vm + fake timers + a URL-keyed
// recording fetch; no browser, no network.
//
// -- DERIVED AC (original test-builder AC lost in the 2026-10-05 wipe) --------
// Sources: implementation-plan decision 4 ("ac_backfill ... advanced only by
// POST /api/admin/audit/backfill (<= 8 pages per call; the SPA button loops
// until `done`)"), plan route table (POST response {ok, done, cursor, ...};
// GET /api/audit indexer.backfill {status, day, end_day, pages_total, ...}),
// plan risk 4 ("the SPA loops"), test-plan GAP-3 ("Run 14-day backfill" ->
// progress -> done), coverage IE-015 (control, loops until done), CSR-008
// (backfill started -> interrupted (navigate away) -> return -> resume ->
// done), EC-035 (member gating), EC-036 (escaping), EC-044 (no NaN/undefined),
// src/audit.ts handleAuditBackfill ("one at a time ... a second loop in
// another tab would double the spend"), spec.md decision "manual-only, own
// cursor" (clarifications 4).
//
//  AC1 Idle: no backfill row (null/absent/indexer missing) -> one button
//      .au-backfill reading exactly "Run 14-day backfill".
//  AC2 Running: backfill.status "paging" -> "Backfilling <day> · <pages_total>
//      pages" (day falls back to "…", pages_total to 0).
//  AC3 Done / error cursor states render without crashing; copy pinned (done
//      reads like idle; cursor last_error is not rendered -- TASK-005-090 O2,
//      graded literally below: no UI-012 source line requires it).
//  AC4 Click -> POST /api/admin/audit/backfill (no body); the UI loops by
//      RE-POSTING (not by polling GET) until a body says done:true, then stops
//      and reloads GET /api/audit once.
//  AC5 The control is disabled while the loop runs, INCLUDING after any
//      re-render during the loop (30 s poll, Refresh): no second concurrent
//      loop can be started from the page.
//  AC6 A non-ok step stops the loop (no further POSTs) and the page reloads.
//  AC7 Leaving the route stops the loop (CSR-008 "interrupted (navigate
//      away)"); returning shows the server cursor and offers resume.
//  AC8 Admin-only: a member gets the forbidden view, no control, no POST.
//  AC9 Escaping + no NaN/undefined/null/[object across cursor shapes.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

type Reply = { status: number; body?: unknown; badJson?: boolean } | { reject: Error };
type Call = { url: string; method: string; body?: string; settled: boolean };
type Pending = { call: Call; resolve: (r: Reply) => void };

type Btn = {
  cls: string; label: string; disabled: boolean; textContent: string; dataset: Record<string, string>;
  handlers: Array<() => unknown>;
  addEventListener: (type: string, fn: () => unknown) => void;
};

function parseButtons(html: string): Btn[] {
  const out: Btn[] = [];
  for (const m of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? "";
    const btn: Btn = {
      cls: attrs.class || "", label: m[2], disabled: "disabled" in attrs, textContent: m[2],
      dataset: { mode: attrs["data-mode"] } as Record<string, string>,
      handlers: [],
      addEventListener(type, fn) { if (type === "click") btn.handlers.push(fn); },
    };
    if ("data-au-lane" in attrs) btn.cls += " [lane]";
    if ("data-au-action" in attrs) btn.cls += " [action]";
    out.push(btn);
  }
  return out;
}
const hasClass = (b: Btn, c: string) => new RegExp(`(^|\\s)${c.replace(/[.[\]]/g, "\\$&")}(\\s|$)`).test(b.cls);

/** Boots app.js + audit.js in a vm and routes to /audit as `role`.
 *  `respond` returns a Reply, or "defer" to hold the response until the test
 *  releases it (so the test can observe the page mid-step). */
function open(respond: (c: Call, n: number) => Reply | "defer", role = "admin") {
  const calls: Call[] = [];
  const pending: Pending[] = [];
  const intervals: Array<{ fn: () => unknown; ms: number; live: boolean }> = [];
  const timeouts: Array<{ fn: () => unknown; ms: number }> = [];
  const loc = { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} };
  const apply = (url: unknown) => { const u = new URL(String(url), loc.origin); loc.pathname = u.pathname; loc.search = u.search; };
  let rootBtns: Btn[] = [];
  let dialogBtns: Btn[] = [];
  const root = { _html: "", get innerHTML() { return this._html; }, set innerHTML(v: string) { this._html = v; rootBtns = parseButtons(v); } };
  const dialog = { _html: "", get innerHTML() { return this._html; }, set innerHTML(v: string) { this._html = v; dialogBtns = parseButtons(v); } };
  const app = {
    className: "", _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v: string) {
      this._html = v;
      const m = /<div id="audit-root">([\s\S]*)<\/div><div id="au-dialog"><\/div>/.exec(v);
      root.innerHTML = m ? m[1] : "";
      dialog.innerHTML = "";
    },
  };
  const mounted = () => app._html.includes('id="audit-root"');
  const all = () => (mounted() ? rootBtns.concat(dialogBtns) : []);
  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams,
    // Fake timers: nothing fires unless the test fires it.
    setTimeout: (fn: () => unknown, ms = 0) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout: () => {},
    setInterval: (fn: () => unknown, ms = 0) => { intervals.push({ fn, ms, live: true }); return intervals.length; },
    clearInterval: (id: number) => { if (intervals[id - 1]) intervals[id - 1].live = false; },
    fetch: (url: string, opts?: { method?: string; body?: string }) => {
      if (url === "/api/me") return new Promise(() => {}); // parks boot()
      const c: Call = { url: String(url), method: opts?.method || "GET", body: opts?.body, settled: false };
      if (/^https?:/.test(c.url)) throw new Error(`absolute URL fetched: ${c.url}`);
      // Runaway guard: a loop that never stops fails on an assertion instead of hanging the worker.
      if (calls.length >= 2000) return Promise.reject(new Error("runaway fetch loop"));
      calls.push(c);
      const toRes = (r: Reply) => {
        c.settled = true;
        if ("reject" in r) return Promise.reject(r.reject);
        return Promise.resolve({
          status: r.status, ok: r.status >= 200 && r.status < 300,
          json: async () => { if (r.badJson) throw new SyntaxError("Unexpected token '<'"); return r.body; },
        });
      };
      const r = respond(c, calls.length);
      if (r === "defer") return new Promise((res) => pending.push({ call: c, resolve: (rr) => res(toRes(rr)) })).then((x) => x);
      return toRes(r);
    },
    document: {
      readyState: "complete",
      querySelector: (sel: string) => {
        if (sel === "#app") return app;
        if (sel === "#signout") return { addEventListener() {} };
        if (sel === "#audit-root") return mounted() ? root : null;
        if (sel === "#au-dialog") return mounted() ? dialog : null;
        if (sel.startsWith(".")) return all().find((b) => hasClass(b, sel.slice(1))) || null;
        return null;
      },
      querySelectorAll: (sel: string) =>
        sel === "[data-au-lane]" ? all().filter((b) => hasClass(b, "[lane]"))
          : sel === "[data-au-action]" ? all().filter((b) => hasClass(b, "[action]"))
            : sel.startsWith(".") ? all().filter((b) => hasClass(b, sel.slice(1))) : [],
      addEventListener() {},
      body: {},
    },
    window: {
      addEventListener() {}, location: loc,
      history: { pushState: (_s: unknown, _t: string, url: unknown) => apply(url), replaceState: (_s: unknown, _t: string, url: unknown) => apply(url) },
    },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = ${JSON.stringify(role === "admin" ? { email: "pedro@westpeak.example", role, client_id: null } : { email: "m@client.com", role, client_id: 583, client_name: "Acme" })}`);
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  const backfillBtn = () => all().find((b) => hasClass(b, "au-backfill"));
  return {
    run, flush, calls, pending, intervals, timeouts, app, root, loc,
    posts: () => calls.filter((c) => c.method === "POST"),
    gets: () => calls.filter((c) => c.method === "GET" && c.url.startsWith("/api/audit")),
    backfillBtn,
    async click(b: Btn | undefined) {
      expect(b, "a rendered .au-backfill button").toBeDefined();
      expect(b!.handlers.length, ".au-backfill has a click handler").toBeGreaterThan(0);
      for (const h of b!.handlers) h();
      await flush();
    },
    async release(r: Reply) {
      const p = pending.shift();
      expect(p, "a deferred request to release").toBeDefined();
      p!.resolve(r);
      await flush();
      return p!.call;
    },
    async route() { run("route()"); await flush(); },
    /** Fire the 30 s audit poll (fake timer). */
    async poll() { for (const t of intervals) if (t.live && t.ms === 30000) t.fn(); await flush(); },
  };
}

// -- bodies (plan GET /api/audit + POST /api/admin/audit/backfill) ------------
function full(backfill: unknown) {
  return {
    ok: true,
    mode: { value: "shadow", updated_by: null, updated_at: null },
    indexer: {
      cursor_day: "2026-10-02", cursor_offset: 1900, last_note_id: 1061234, last_add_time: "2026-10-02T14:31:05Z",
      last_run_at: "2026-10-02T14:40:02Z", pages_last_run: 1, caught_up: true, last_error: null,
      quota_level: "ok", quota_percent: 71, backfill,
    },
    counts_24h: { flagged: 0, exists: 0, would_create: 0, created: 0, pending: 0, skipped_closed: 0, skipped_stale: 0, failed: 0 },
    lanes: [{ key: "westi", label: "Westi" }], rows: [], next_before: null, next_before_note_id: null,
  };
}
/** indexer.backfill exactly as src/audit.ts backfillView() builds it. */
const bf = (over: Record<string, unknown> = {}) => ({
  status: "paging", day: "2026-09-21", end_day: "2026-10-02", offset: 200, pages_total: 3,
  started_by: "pedro@westpeak.example", started_at: "2026-10-02T15:00:00.000Z", last_error: null, ...over,
});
/** One POST response exactly as backfillStep() builds it. */
const step = (pages: number, done: boolean, day = "2026-09-22", over: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: {
    ok: true, done, cursor: { day, end_day: "2026-10-02", offset: 0, status: done ? "done" : "paging", pages_total: pages },
    pages_this_call: 8, notes_indexed: 640, quota_level: "ok", last_error: null, ...over,
  },
});

const IDLE_BTN = '<button class="btn-ghost au-backfill" type="button">Run 14-day backfill</button>';
const RUN_BTN = (day: string, n: string) => `<button class="btn-ghost au-backfill" type="button">Backfilling ${day} · ${n} pages</button>`;
const BAD = /NaN|undefined|null|\[object|Invalid Date|Infinity/;

let unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => { unhandled.push(r); };
beforeEach(() => { unhandled = []; process.on("unhandledRejection", onUnhandled); });
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", onUnhandled);
});

const pure = open(() => "defer");
const bannerOf = (indexer: unknown): string =>
  String(pure.run(`auBannerHtml({value:"shadow"}, ${indexer === undefined ? "undefined" : JSON.stringify(indexer)})`));
const controls = (html: string) => html.match(/<button class="btn-ghost au-backfill"[^>]*>[^<]*<\/button>/g) || [];

describe("AUD-AUDIT-UI-012 render -- the control reflects the backfill cursor", () => {
  it("AC1 idle: no backfill row / indexer missing -> exactly one 'Run 14-day backfill'", () => {
    for (const idx of [{ backfill: null }, {}, null, undefined]) {
      expect(controls(bannerOf(idx)), JSON.stringify(idx)).toEqual([IDLE_BTN]);
    }
  });

  it("AC2 running: paging cursor -> 'Backfilling <day> · <pages_total> pages', verbatim", () => {
    expect(controls(bannerOf({ backfill: bf() }))).toEqual([RUN_BTN("2026-09-21", "3")]);
    expect(controls(bannerOf({ backfill: bf({ day: "2026-09-30", pages_total: 47 }) }))).toEqual([RUN_BTN("2026-09-30", "47")]);
    expect(controls(bannerOf({ backfill: bf({ pages_total: 0 }) }))).toEqual([RUN_BTN("2026-09-21", "0")]);
    expect(controls(bannerOf({ backfill: bf({ day: null, pages_total: null }) }))).toEqual([RUN_BTN("…", "0")]);
    expect(controls(bannerOf({ backfill: bf({ day: "" }) }))).toEqual([RUN_BTN("…", "3")]);
  });

  it("AC3 done cursor: pinned as shipped -- reads exactly like idle ('Run 14-day backfill'), no progress copy", () => {
    const html = bannerOf({ backfill: bf({ status: "done", day: "2026-10-01", pages_total: 41 }) });
    expect(controls(html)).toEqual([IDLE_BTN]);
    expect(html).not.toContain("Backfilling");
    expect(html).not.toContain("41");
  });

  it("AC3 error cursor (F51 O-F, fix round 4): backfill.last_error is shown beside the control, never inside it", () => {
    const err = "pipedrive_429: Too Many Requests";
    const paging = bannerOf({ backfill: bf({ last_error: err }) });
    expect(controls(paging)).toEqual([RUN_BTN("2026-09-21", "3")]);
    expect(paging).toContain('<span class="au-backfill-note" role="status">Backfill: pipedrive_429: Too Many Requests</span>');
    const done = bannerOf({ backfill: bf({ status: "done", last_error: err }) });
    expect(controls(done)).toEqual([IDLE_BTN]);
    expect(bannerOf({ backfill: bf() })).toContain('<span class="au-backfill-note" role="status"></span>');
  });

  it("AC9 escaping: day / pages_total payloads are inert; a non-'paging' status falls back to idle", () => {
    const x = `<img src=x onerror="alert(1)">&'`;
    const enc = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;";
    expect(controls(bannerOf({ backfill: bf({ day: x }) }))).toEqual([RUN_BTN(enc, "3")]);
    expect(controls(bannerOf({ backfill: bf({ pages_total: x }) }))).toEqual([RUN_BTN("2026-09-21", enc)]);
    expect(controls(bannerOf({ backfill: bf({ status: x }) }))).toEqual([IDLE_BTN]);
    expect(bannerOf({ backfill: bf({ day: x, pages_total: x }) })).not.toContain("<img");
  });

  it("AC9 sweep: day × pages_total × status × last_error -> one control, no NaN/undefined/null/[object", () => {
    let n = 0;
    for (const day of ["2026-09-21", null, "", undefined])
      for (const pages_total of [0, 3, 320, null, undefined, "12"])
        for (const status of ["paging", "done", null, "weird", undefined])
          for (const last_error of [null, "pipedrive_500: upstream"]) {
            const b: Record<string, unknown> = bf({ day, pages_total, status, last_error });
            for (const k of Object.keys(b)) if (b[k] === undefined) delete b[k];
            const c = controls(bannerOf({ backfill: b }));
            expect(c.length).toBe(1);
            expect(c[0]).not.toMatch(BAD);
            n++;
          }
    expect(n).toBe(240);
    for (const b of [{}, { status: "paging" }]) expect(controls(bannerOf({ backfill: b }))[0]).not.toMatch(BAD);
  });
});

describe("AUD-AUDIT-UI-012 loop -- Start POSTs and loops until done", () => {
  it("AC4 start -> re-POSTs (not GET polling) until done:true, disabled + progress copy each step, then one reload", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method === "POST") { posts++; return "defer"; }
      return { status: 200, body: posts >= 4 ? full(bf({ status: "done", day: "2026-10-01", pages_total: 30 })) : full(null) };
    });
    await p.route();
    expect(p.gets().length).toBe(1);
    const btn = p.backfillBtn()!;
    expect(btn.textContent).toBe("Run 14-day backfill");
    expect(btn.disabled).toBe(false);
    await p.click(btn);

    const want = [step(8, false, "2026-09-22"), step(16, false, "2026-09-25"), step(24, false, "2026-09-29"), step(30, true, "2026-10-01")];
    for (let i = 0; i < want.length; i++) {
      expect(p.posts().length, `POST #${i + 1} sent`).toBe(i + 1);
      expect(p.pending.length, "exactly one request in flight").toBe(1);
      expect(btn.disabled, `disabled during step ${i + 1}`).toBe(true);
      const c = await p.release(want[i]);
      expect(c.url).toBe("/api/admin/audit/backfill");
      expect(c.method).toBe("POST");
      expect(c.body).toBeUndefined();
      if (i < 3) {
        expect(btn.textContent).toBe("Backfill in progress…");
        expect(p.gets().length, "loops by re-POST, no GET between steps").toBe(1);
      }
    }
    // done:true -> stop: 4 POSTs, no 5th; exactly one reload GET.
    expect(p.posts().length).toBe(4);
    expect(p.pending.length).toBe(0);
    expect(btn.textContent).toBe("Backfill complete");
    expect(p.gets().length).toBe(2);
    expect(p.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([
      "GET /api/audit", "POST /api/admin/audit/backfill", "POST /api/admin/audit/backfill",
      "POST /api/admin/audit/backfill", "POST /api/admin/audit/backfill", "GET /api/audit",
    ]);
    // The reload repaints from the server cursor: a done cursor reads "Run 14-day backfill" (AC3 pin);
    // the in-session "Backfill complete" lived on the replaced node only.
    expect(controls(p.root.innerHTML)).toEqual([IDLE_BTN]);
    expect(p.root.innerHTML).not.toMatch(BAD);
    expect(p.timeouts.length, "no setTimeout used between steps").toBe(0);
    expect(unhandled).toEqual([]);
  });

  it("AC4 a single step that is already done (window_empty) -> one POST, stop, reload", async () => {
    const p = open((c) => c.method === "POST"
      ? { status: 200, body: { ok: true, done: true, skipped: "window_empty", cursor: null, pages_this_call: 0, notes_indexed: 0, quota_level: "ok" } }
      : { status: 200, body: full(null) });
    await p.route();
    await p.click(p.backfillBtn());
    expect(p.posts().length).toBe(1);
    expect(p.gets().length).toBe(2);
    expect(controls(p.root.innerHTML)).toEqual([IDLE_BTN]);
    expect(unhandled).toEqual([]);
  });

  it("AC5 the control stays disabled across a 30 s poll re-render mid-loop (no second loop)", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method === "POST") { posts++; return "defer"; }
      return { status: 200, body: full(posts ? bf({ day: "2026-09-22", pages_total: 8 }) : null) };
    });
    await p.route();
    await p.click(p.backfillBtn());
    expect(p.posts().length).toBe(1);
    await p.poll(); // the 30 s interval fires while POST #1 is still in flight
    const fresh = p.backfillBtn()!;
    expect(fresh.label).toBe("Backfilling 2026-09-22 · 8 pages");
    expect(fresh.disabled, "re-rendered control must stay disabled while the loop runs").toBe(true);
    if (!fresh.disabled) for (const h of fresh.handlers) h(); // a browser does not dispatch click on a disabled button
    await p.flush();
    expect(p.posts().length, "no second concurrent backfill POST").toBe(1);
  });

  it("AC5 re-running a done backfill: a poll mid-loop still reads the old done cursor -> idle copy, still disabled", async () => {
    const p = open((c) => c.method === "POST" ? "defer" : { status: 200, body: full(bf({ status: "done", day: "2026-10-01", pages_total: 41 })) });
    await p.route();
    await p.click(p.backfillBtn());
    await p.poll();
    const fresh = p.backfillBtn()!;
    expect(fresh.label).toBe("Run 14-day backfill");
    expect(fresh.disabled, "idle-copy control re-rendered mid-loop must stay disabled").toBe(true);
    if (!fresh.disabled) for (const h of fresh.handlers) h();
    await p.flush();
    expect(p.posts().length).toBe(1);
  });

  it("AC5 the control stays disabled across a Refresh re-render mid-loop", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method === "POST") { posts++; return "defer"; }
      return { status: 200, body: full(posts ? bf() : null) };
    });
    await p.route();
    await p.click(p.backfillBtn());
    p.run(`document.querySelectorAll(".au-refresh")[0].handlers.forEach((h) => h())`);
    await p.flush();
    expect(p.gets().length).toBe(2);
    expect(p.backfillBtn()!.disabled, "Refresh-rendered control must stay disabled while the loop runs").toBe(true);
  });

  it("AC6 a non-ok step (409 backfill_quota_amber) stops the loop and reloads once; error copy pinned", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method === "POST") {
        posts++;
        return posts === 1 ? step(8, false) : { status: 409, body: { ok: false, error: "backfill_quota_amber", quota_level: "amber" } };
      }
      return { status: 200, body: full(posts ? bf({ day: "2026-09-22", pages_total: 8 }) : null) };
    });
    await p.route();
    const btn = p.backfillBtn()!;
    await p.click(btn);
    expect(p.posts().length, "stopped after the failed step").toBe(2);
    expect(p.gets().length, "one reload").toBe(2);
    // In-session the raw code is written to the OLD node ...
    expect(btn.textContent).toBe("backfill_quota_amber");
    // ... and the reload shows the cursor AND why the run stopped (F51 O-F, fix round 4).
    expect(controls(p.root.innerHTML)).toEqual([RUN_BTN("2026-09-22", "8")]);
    expect(p.root.innerHTML).toContain("Backfill stopped: backfill_quota_amber");
    expect(p.backfillBtn()!.disabled, "resumable after the failure").toBe(false);
    expect(unhandled).toEqual([]);
  });

  it("AC6 every gate error stops after one POST (503 / 409 x2 / 403)", async () => {
    for (const [status, error] of [[503, "audit_unavailable"], [503, "pipedrive_unconfigured"], [409, "live_cursor_unseeded"], [409, "backfill_running"], [403, "admin_required"]] as const) {
      const p = open((c) => c.method === "POST" ? { status, body: { ok: false, error } } : { status: 200, body: full(null) });
      await p.route();
      const btn = p.backfillBtn()!;
      await p.click(btn);
      expect(p.posts().length, error).toBe(1);
      expect(p.gets().length, error).toBe(2);
      expect(btn.textContent, error).toBe(error);
      expect(p.root.innerHTML).not.toMatch(BAD);
    }
    expect(unhandled).toEqual([]);
  });

  it("AC7 leaving the route mid-loop stops the loop (no further backfill POST)", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method === "POST") { posts++; return "defer"; }
      return { status: 200, body: full(posts ? bf({ day: "2026-09-22", pages_total: 8 }) : null) };
    });
    await p.route();
    await p.click(p.backfillBtn());
    p.run(`navigate("/elsewhere")`); // SPA route change -> viewNotFound, state.mounted = "notfound"
    await p.flush();
    expect(p.run("state.mounted")).toBe("notfound");
    await p.release(step(8, false));
    expect(p.posts().length, "no backfill POST after leaving /audit").toBe(1);
  });

  it("AC8 admin-only: a member is shown the forbidden view, no control, never a POST", async () => {
    const p = open(() => ({ status: 200, body: full(bf()) }), "member");
    await p.route();
    expect(p.run("state.mounted")).toBe("forbidden");
    expect(p.app.innerHTML).not.toContain("au-backfill");
    expect(p.app.innerHTML).not.toContain("Run 14-day backfill");
    expect(p.calls.length).toBe(0);
    // An admin whose list call fails sees the degraded panel -- no control there either.
    const q = open(() => ({ status: 503, body: { ok: false, error: "audit_unavailable" } }));
    await q.route();
    expect(q.backfillBtn()).toBeUndefined();
    expect(q.posts().length).toBe(0);
  });
});

// -- OBSERVATIONS: shipped behaviour pinned (not AC lines; quantify impact) ----
// The observations QA pinned as shipped (O-A..O-E) were the F51/F52/F55
// defects. Fix round 4 turns each into the behaviour it asked for.
describe("AUD-AUDIT-UI-012 F51/F52/F55 -- one loop, brakes, Stop, state survives repaints", () => {
  const stopShown = (html: string) => /<button class="btn-ghost au-backfill-stop" type="button">Stop<\/button>/.test(html);
  const fire = async (p: ReturnType<typeof open>) => { const t = p.timeouts.shift(); expect(t, "a pending backoff timer").toBeDefined(); t!.fn(); await p.flush(); return t!.ms; };

  it("F55 poll and Refresh mid-loop repaint a DISABLED control with a visible Stop; no second loop", async () => {
    let posts = 0;
    const p = open((c) => { if (c.method === "POST") { posts++; return "defer"; } return { status: 200, body: full(bf()) }; });
    await p.route();
    expect(stopShown(p.root.innerHTML)).toBe(false);
    await p.click(p.backfillBtn());
    await p.poll();
    expect(p.backfillBtn()!.disabled).toBe(true);
    expect(stopShown(p.root.innerHTML)).toBe(true);
    for (const h of p.backfillBtn()!.handlers) h();
    await p.flush();
    expect(posts).toBe(1);
  });

  it("F55 a server-reported running backfill renders the control disabled (indexer.backfill.running or indexer.backfill_running)", () => {
    for (const idx of [{ backfill: bf({ running: true }) }, { backfill: bf(), backfill_running: true }, { backfill: null, backfill_running: true }]) {
      expect(controls(bannerOf(idx))[0], JSON.stringify(idx)).toContain(" disabled>");
    }
    expect(controls(bannerOf({ backfill: bf({ running: false }) }))[0]).not.toContain("disabled");
  });

  it("F51 leaving /audit mid-loop stops the loop: no POST after the one in flight", async () => {
    let posts = 0;
    const p = open((c) => c.method === "POST" ? (posts++, step(posts * 8, posts >= 5, `2026-09-2${posts}`)) : { status: 200, body: full(null) });
    await p.route();
    for (const h of p.backfillBtn()!.handlers) h();
    p.run(`navigate("/elsewhere")`);
    await p.flush();
    expect(posts).toBe(1);
    expect(p.run("auditUi.backfill.running")).toBe(false);
  });

  it("F51 returning while the old loop's POST is in flight: control disabled, the old loop ends without another POST, control re-enabled", async () => {
    let posts = 0;
    const p = open((c) => { if (c.method === "POST") { posts++; return "defer"; } return { status: 200, body: full(bf({ day: "2026-09-22", pages_total: 8 })) }; });
    await p.route();
    await p.click(p.backfillBtn());
    p.run(`navigate("/elsewhere")`); await p.flush();
    p.run(`navigate("/audit")`); await p.flush();
    expect(p.backfillBtn()!.disabled).toBe(true);
    await p.release(step(16, false, "2026-09-23"));
    expect(posts).toBe(1);
    expect(p.backfillBtn()!.disabled).toBe(false);
  });

  it("F52 a step with last_error and no progress backs off 5/15/30/60 s, then stops and says why (never a tight loop)", async () => {
    let posts = 0;
    const p = open((c) => {
      if (c.method !== "POST") return { status: 200, body: full(null) };
      posts++;
      return step(8, false, "2026-09-22", { pages_this_call: 0, notes_indexed: 0, last_error: "pipedrive_500: upstream" });
    });
    await p.route();
    for (const h of p.backfillBtn()!.handlers) h();
    await p.flush();
    expect(posts).toBe(1);
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) waits.push(await fire(p));
    expect(waits).toEqual([5000, 15000, 30000, 60000]);
    expect(posts).toBe(5);
    expect(p.timeouts.length).toBe(0);
    expect(p.gets().length).toBe(2);
    expect(p.root.innerHTML).toContain("Backfill paused after 5 calls: the last 5 failed (pipedrive_500: upstream). Run it again later." /* F94 */);
    expect(p.backfillBtn()!.disabled).toBe(false);
  });

  it("F52 the 6,097-call case: done:false, cursor unchanged, nothing indexed -> backoff, not an immediate re-POST", async () => {
    let posts = 0;
    const p = open((c) => c.method === "POST"
      ? (posts++, step(posts, false, "2026-10-05", { pages_this_call: 1, notes_indexed: 0 }))
      : { status: 200, body: full(bf({ day: "2026-10-05", offset: 0 })) });
    await p.route();
    for (const h of p.backfillBtn()!.handlers) h();
    await p.flush();
    expect(posts).toBe(1);
    expect(p.timeouts.map((t) => t.ms)).toEqual([5000]);
  });

  it("F52 a run is capped at 60 calls even while every step advances", async () => {
    let posts = 0;
    const p = open((c) => c.method === "POST" ? (posts++, step(posts * 8, false, "2026-09-22", { cursor: { day: "2026-09-22", offset: posts * 100, status: "paging" } })) : { status: 200, body: full(null) });
    await p.route();
    for (const h of p.backfillBtn()!.handlers) h();
    for (let i = 0; i < 40; i++) await p.flush();
    expect(posts).toBe(60);
    expect(p.root.innerHTML).toContain("Backfill paused after 60 calls.");
  });

  it("F52 Stop ends the loop after the step in flight, and cuts a backoff wait short", async () => {
    let posts = 0;
    const p = open((c) => { if (c.method === "POST") { posts++; return "defer"; } return { status: 200, body: full(null) }; });
    await p.route();
    await p.click(p.backfillBtn());
    const stop = () => { const s = p.run(`$(".au-backfill-stop")`) as Btn; for (const h of s.handlers) h(); };
    stop();
    await p.release(step(16, false, "2026-09-23"));
    expect(posts).toBe(1);
    expect(p.root.innerHTML).toContain("Backfill stopped.");

    let n = 0;
    const q = open((c) => c.method === "POST" ? (n++, step(8, false, "2026-09-22", { notes_indexed: 0, cursor: { day: "2026-09-22", offset: 0 } })) : { status: 200, body: full(bf({ day: "2026-09-22", offset: 0 })) });
    await q.route();
    for (const h of q.backfillBtn()!.handlers) h();
    await q.flush();
    expect(q.timeouts.length).toBe(1);
    const s = q.run(`$(".au-backfill-stop")`) as Btn;
    for (const h of s.handlers) h();
    await q.flush();
    expect(n).toBe(1);
    expect(q.run("auditUi.backfill.running")).toBe(false);
  });

  it("F44 transport failure mid-loop (reject / non-JSON 502): loop stops, no unhandled rejection, page reloads with the reason", async () => {
    for (const bad of [{ reject: new TypeError("Failed to fetch") }, { status: 502, badJson: true }] as Reply[]) {
      let posts = 0;
      const p = open((c) => c.method === "POST" ? (++posts === 1 ? step(8, false) : bad) : { status: 200, body: full(null) });
      await p.route();
      for (const h of p.backfillBtn()!.handlers) h();
      await p.flush();
      expect(p.posts().length).toBe(2);
      expect(p.gets().length).toBe(2);
      expect(p.backfillBtn()!.disabled).toBe(false);
      expect(p.root.innerHTML).toContain("Backfill stopped: backfill_unavailable");
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  });
});
