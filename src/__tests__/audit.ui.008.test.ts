// AUD-AUDIT-UI-008 -- Pagination footer and the Older link follow next_before.
// QA suite for TASK-005-092 (independent of the shipped sdrops.ui.test.ts),
//.
//
// -- WHAT IS PINNED (derived AC; the original test-builder AC was lost) -----
//
// spec §4.1: next_before / next_before_note_id are the last row's detected_at /
//   note_id when the page was full, else both null; the SPA's Older link passes
//   both back as before + before_note_id.  Matrix IE-011 ("Older ›" pager uses
//   next_before) -> AUD-AUDIT-UI-008.  IE-016 lists `before=` as URL state.
//   spec §20: the page polls GET /api/audit every 30 s while mounted.
//
//   AC1 footer reads "Showing N of M · newest first" (N = rows on screen,
//       fix round 4: "of M" only with no filter set and M >= N, since M is the
//       unfiltered 24 h count -- never "Showing 50 of 9")
//       M = counts_24h.flagged); without counts it reads "Showing N · newest first"
//       (GAP-2: render cleanly when absent).  No NaN/undefined/null.
//   AC2 "Older ›" is rendered iff next_before is non-null.
//   AC3 Older click -> exactly one GET /api/audit carrying the current filters
//       plus before=<next_before>&before_note_id=<next_before_note_id>.
//   AC4 the older page is APPENDED below the rows already on screen.
//   AC5 at the end of the list (next_before null) Older is hidden; the walk saw
//       every row exactly once (compound cursor across tie groups, F17).
//   AC6 Newest (shown while a cursor is set) resets to page 1: one GET without
//       the cursor, filters kept, page-1 rows only, Older back. (F33)
//   AC7 the paged list survives the 30 s poll the page runs while mounted. (F32)
//   AC8 the cursor is URL state (IE-016): a deep link with before/before_note_id
//       resumes there, Older writes it to the URL, a filter change drops it.
//
// -- HOW IT RUNS ----------------------------------------------------------
//
// public/app.js + public/audit.js share one global scope in a node:vm context
// (agents.ui / sdrops.ui / TASK-005-088 pattern).  route() -> viewAudit() runs
// the shipped code end to end.  A fake document builds elements from the HTML
// the shipped render functions wrote (class / id / data-* attributes); a
// window.history shim moves window.location like a browser; fetch is a
// URL-keyed fake of src/audit.ts handleAuditList (ORDER BY detected_at DESC,
// note_id DESC, default limit 50, compound cursor, unfiltered counts_24h).
// The 30 s poll runs on vitest fake timers.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── fake server (src/audit.ts handleAuditList semantics) ─────────────────

type Row = {
  id: number; note_id: number; deal_id: number; detected_at: string; lane: string;
  intent: string; action: string; verbatim: string; ac_reply_status: string;
  note_add_time: string; created_activity_id: number | null; existing_activity_id: number | null;
  last_error: string | null; pipedrive_url: string | null;
};

const PAGE = 50; // AUDIT_LIST_DEFAULT; the SPA never sends limit

/** n rows, newest first; detected_at shared by groups of 6 so every page
 *  boundary (50, 100) cuts through a tie group.  Every 4th row (i % 4 === 3)
 *  is acme / AVAILABILITY / exists, the rest westi / PHONE_REQUEST / would_create. */
function dataset(n: number): Row[] {
  const base = Date.parse("2026-10-05T12:00:00.000Z");
  const rows: Row[] = [];
  for (let i = 0; i < n; i++) {
    const odd = i % 4 === 3;
    rows.push({
      id: n - i, note_id: 1061000 + (n - i), deal_id: 840000 + i,
      detected_at: new Date(base - Math.floor(i / 6) * 60000).toISOString(),
      lane: odd ? "acme" : "westi", intent: odd ? "AVAILABILITY" : "PHONE_REQUEST",
      action: odd ? "exists" : "would_create", verbatim: "call me " + i, ac_reply_status: "none",
      note_add_time: "2026-10-05 11:00:00", created_activity_id: null, existing_activity_id: odd ? 7000 + i : null,
      last_error: null, pipedrive_url: null,
    });
  }
  return rows.sort((a, b) => (a.detected_at === b.detected_at ? b.note_id - a.note_id : a.detected_at < b.detected_at ? 1 : -1));
}

type Call = { url: string; path: string; params: Record<string, string> };

function server(rows: Row[], opts: { page?: number; fail?: (c: Call) => boolean } = {}) {
  const page = opts.page ?? PAGE;
  return (c: Call): { status: number; body: unknown } => {
    if (c.path !== "/api/audit") return { status: 404, body: { ok: false, error: "not_found" } };
    if (opts.fail && opts.fail(c)) return { status: 503, body: { ok: false, error: "audit_unavailable" } };
    const p = c.params;
    if (p.before_note_id !== undefined && p.before === undefined) return { status: 400, body: { ok: false, error: "bad_query", field: "before_note_id" } };
    let list = rows.filter((r) =>
      (!p.lane || r.lane === p.lane) && (!p.intent || r.intent === p.intent) &&
      (!p.action || r.action === p.action) && (!p.deal_id || String(r.deal_id) === p.deal_id));
    if (p.before !== undefined) {
      list = list.filter((r) => p.before_note_id === undefined
        ? r.detected_at < p.before
        : r.detected_at < p.before || (r.detected_at === p.before && r.note_id < Number(p.before_note_id)));
    }
    const out = list.slice(0, page);
    const counts: Record<string, number> = { flagged: 0, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0 };
    for (const r of rows) { counts[r.action] += 1; counts.flagged += 1; }
    return {
      status: 200,
      body: {
        ok: true,
        mode: { value: "shadow", updated_by: null, updated_at: null },
        indexer: { cursor_day: "2026-10-05", cursor_offset: 100, last_note_id: 1, last_add_time: null, last_run_at: null, pages_last_run: 1, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 80, backfill: null },
        counts_24h: counts,
        lanes: [{ key: "westi", label: "westi" }, { key: "acme", label: "acme" }, { key: "unmapped", label: "Unmapped" }],
        rows: out,
        next_before: out.length === page ? out[out.length - 1].detected_at : null,
        next_before_note_id: out.length === page ? out[out.length - 1].note_id : null,
      },
    };
  };
}

// ── fake DOM + vm load ───────────────────────────────────────────────────

type FakeEl = {
  sel: string; dataset: Record<string, string>; value: string; disabled: boolean;
  innerHTML: string; textContent: string; className: string;
  handlers: Record<string, ((ev?: unknown) => unknown)[]>;
  addEventListener(t: string, f: (ev?: unknown) => unknown): void;
  fire(t: string): void;
};

function fakeEl(sel: string, dataset: Record<string, string> = {}, value = ""): FakeEl {
  const el: FakeEl = {
    sel, dataset, value, disabled: false, innerHTML: "", textContent: "", className: "", handlers: {},
    addEventListener(t, f) { (el.handlers[t] ||= []).push(f); },
    fire(t) { for (const f of el.handlers[t] || []) f({}); },
  };
  return el;
}

function datasetOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/data-([a-z-]+)="([^"]*)"/g)) out[m[1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = m[2];
  return out;
}

function tagMatches(tag: string, sel: string): boolean {
  if (sel.startsWith("#")) return new RegExp(`\\bid="${sel.slice(1)}"`).test(tag);
  if (sel.startsWith(".")) return new RegExp(`class="[^"]*(?<![\\w-])${sel.slice(1)}(?![\\w-])[^"]*"`).test(tag);
  const attr = /^\[([a-z-]+)\]$/.exec(sel);
  if (attr) return new RegExp(`\\s${attr[1]}="`).test(tag);
  return false;
}

function load(opts: { search?: string; respond: (c: Call) => { status: number; body: unknown } }) {
  const app = fakeEl("#app");
  const signout = fakeEl("#signout");
  const root = fakeEl("#audit-root");
  const host = fakeEl("#au-dialog");
  // Every innerHTML write builds NEW elements, as in a browser: handlers bound
  // to a previous render must not survive a re-render of identical markup.
  let gen = 0;
  let html = "";
  Object.defineProperty(root, "innerHTML", { get: () => html, set: (v: string) => { html = v; gen += 1; } });
  const cache = new Map<string, FakeEl[]>();
  const all = (sel: string): FakeEl[] => {
    const key = sel + "|" + gen;
    if (!cache.has(key)) {
      const tags = [...root.innerHTML.matchAll(/<[a-z]+\b[^>]*>/g)].map((m) => m[0]).filter((t) => tagMatches(t, sel));
      cache.set(key, tags.map((t) => fakeEl(sel, datasetOf(t), (/\svalue="([^"]*)"/.exec(t) || [])[1] || "")));
    }
    return cache.get(key)!;
  };
  const document = {
    querySelector(sel: string): FakeEl | null {
      if (sel === "#app") return app;
      if (sel === "#signout") return signout;
      if (sel === "#audit-root") return root;
      if (sel === "#au-dialog") return host;
      return all(sel)[0] || null;
    },
    querySelectorAll: (sel: string) => all(sel),
    addEventListener() {},
    body: {},
    readyState: "loading",
  };
  const location = { pathname: "/audit", search: opts.search || "", origin: "https://outbound-deck.test", replace() {} };
  const pushes: string[] = [];
  // Like the History API: accepts a URL or a string, resolved against the origin.
  const move = (url: URL | string, tag: string) => {
    const u = new URL(String(url), location.origin);
    location.pathname = u.pathname; location.search = u.search; pushes.push(tag + u.pathname + u.search);
  };
  const history = {
    pushState(_s: unknown, _t: string, url: URL | string) { move(url, ""); },
    replaceState(_s: unknown, _t: string, url: URL | string) { move(url, "replace:"); },
  };
  const calls: Call[] = [];
  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams,
    // Resolved at call time so vi.useFakeTimers() governs the page's 30 s poll.
    setTimeout: (f: () => void, ms?: number) => globalThis.setTimeout(f, ms),
    clearTimeout: (h: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(h),
    setInterval: (f: () => void, ms?: number) => globalThis.setInterval(f, ms),
    clearInterval: (h: ReturnType<typeof setInterval>) => globalThis.clearInterval(h),
    fetch: (url: string) => {
      const u = new URL(url, location.origin);
      const c: Call = { url, path: u.pathname, params: Object.fromEntries(u.searchParams) };
      calls.push(c);
      const r = opts.respond(c);
      return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    },
    document,
    window: { addEventListener() {}, location, history },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
  const click = async (sel: string) => {
    const el = all(sel)[0];
    expect(el, `${sel} is on screen to click`).toBeTruthy();
    el.fire("click");
    await settle();
  };
  const ids = () => [...root.innerHTML.matchAll(/<tr><td class="au-time">[^<]*<\/td><td>(\d+)<\/td>/g)].map((m) => Number(m[1]));
  const footer = () => {
    const m = /<div class="au-footer">([\s\S]*?)<\/div><\/div><\/div>$/ /* fix round 5b-2: + #au-rows */.exec(root.innerHTML);
    expect(m, "the list has an au-footer").not.toBeNull();
    const html = m![1];
    return {
      html,
      copy: html.split("<button")[0].replace(/&middot;/g, "·").trim(),
      older: [...html.matchAll(/<button class="btn-ghost au-more" type="button">([^<]*)<\/button>/g)].map((x) => x[1]),
      newest: [...html.matchAll(/<button class="btn-ghost au-newest" type="button">([^<]*)<\/button>/g)].map((x) => x[1]),
    };
  };
  const open = async () => { run("route()"); await settle(); };
  return { run, root, calls, pushes, location, click, ids, footer, open, settle, all };
}

const audits = (calls: Call[]) => calls.filter((c) => c.path === "/api/audit");
const idsOf = (rows: Row[]) => rows.map((r) => r.deal_id);
const FILTERS = { lane: "westi", intent: "PHONE_REQUEST", action: "would_create" };

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("AUD-AUDIT-UI-008 pagination footer and the Older link follow next_before", () => {
  it("AUD-AUDIT-UI-008 AC1 footer copy is 'Showing N of M · newest first' (N = rows on screen, M = counts_24h.flagged)", async () => {
    const rows = dataset(120);
    const t = load({ respond: server(rows) });
    await t.open();
    expect(t.ids()).toHaveLength(50);
    expect(t.footer().copy).toBe("Showing 50 of 120 · newest first");
    expect(t.root.innerHTML).not.toMatch(/NaN|undefined|\bnull\b|\[object/);

    // Short list: N < page, nothing older.
    const t2 = load({ respond: server(dataset(7)) });
    await t2.open();
    expect(t2.footer().copy).toBe("Showing 7 of 7 · newest first");

    // Empty list.
    const t3 = load({ respond: server([]) });
    await t3.open();
    expect(t3.footer().copy).toBe("Showing 0 of 0 · newest first");
    expect(t3.root.innerHTML).toContain("No flagged replies match these filters.");

    // GAP-2: counts absent -> no "of", still clean.
    const t4 = load({ respond: server([]) });
    t4.run(`auditUi.before = null`);
    const html = String(t4.run(`auditPageHtml(${JSON.stringify({ ok: true, mode: { value: "shadow" }, indexer: {}, lanes: [], rows: dataset(3), next_before: null, next_before_note_id: null })})`));
    const foot = /<div class="au-footer">([\s\S]*?)<\/div><\/div><\/div>$/ /* fix round 5b-2: + #au-rows */.exec(html)![1];
    expect(foot.split("<button")[0].trim()).toBe("Showing 3 · newest first");
    expect(html).not.toMatch(/NaN|undefined|\[object/);
  });

  it("AUD-AUDIT-UI-008 AC2 'Older ›' is rendered iff next_before is non-null", async () => {
    const full = load({ respond: server(dataset(120)) });
    await full.open();
    expect(full.footer().older).toEqual(["Older ›"]);
    expect(full.footer().newest).toEqual([]); // no cursor yet

    for (const n of [0, 1, 49]) {
      const t = load({ respond: server(dataset(n)) });
      await t.open();
      expect(t.footer().older, `${n} rows: last page, no Older`).toEqual([]);
    }
    // next_before null but a stray note id -> still no Older (next_before drives it).
    const t = load({ respond: server([]) });
    const html = String(t.run(`auditPageHtml(${JSON.stringify({ ok: true, mode: { value: "shadow" }, indexer: {}, counts_24h: { flagged: 3 }, lanes: [], rows: dataset(3), next_before: null, next_before_note_id: 1061003 })})`));
    expect(html).not.toContain("au-more");
  });

  it("AUD-AUDIT-UI-008 AC3-AC5 Older walks the whole filtered list: one GET per click with filters + before/before_note_id, rows appended, Older hidden at the end", async () => {
    const rows = dataset(120);
    const filtered = rows.filter((r) => r.lane === "westi" && r.intent === "PHONE_REQUEST" && r.action === "would_create");
    expect(filtered).toHaveLength(90); // 50 + 40
    const t = load({ search: "?lane=westi&intent=PHONE_REQUEST&action=would_create", respond: server(rows) });
    await t.open();
    expect(audits(t.calls).map((c) => c.params)).toEqual([FILTERS]);
    expect(t.ids()).toEqual(idsOf(filtered.slice(0, 50)));
    expect(t.footer().copy).toBe("Showing 50 · newest first"); // filtered: the unfiltered 24 h total is not quoted
    expect(t.footer().older).toEqual(["Older ›"]);

    const last = filtered[49];
    await t.click(".au-more");
    expect(audits(t.calls)).toHaveLength(2);
    expect(audits(t.calls)[1].params).toEqual({ ...FILTERS, before: last.detected_at, before_note_id: String(last.note_id) });
    expect(t.calls[1].url).toBe(`/api/audit?lane=westi&intent=PHONE_REQUEST&action=would_create&before=${encodeURIComponent(last.detected_at)}&before_note_id=${last.note_id}`);
    // Appended, in order, nothing skipped across the tie group at the boundary.
    expect(t.ids()).toEqual(idsOf(filtered));
    expect(new Set(t.ids()).size).toBe(90);
    expect(t.footer().copy).toBe("Showing 90 · newest first"); // filtered: the unfiltered 24 h total is not quoted
    expect(t.footer().older, "end of list: Older hidden").toEqual([]);
    expect(t.footer().newest).toEqual(["Newest"]);
  });

  it("AUD-AUDIT-UI-008 AC3-AC5 unfiltered three-page walk (ties straddle 50 and 100) and deal_id is carried with the cursor", async () => {
    const rows = dataset(120);
    const t = load({ respond: server(rows) });
    await t.open();
    await t.click(".au-more");
    expect(audits(t.calls)[1].params).toEqual({ before: rows[49].detected_at, before_note_id: String(rows[49].note_id) });
    expect(rows[49].detected_at).toBe(rows[50].detected_at); // the boundary cuts a tie group
    expect(t.ids()).toEqual(idsOf(rows.slice(0, 100)));
    expect(t.footer().copy).toBe("Showing 100 of 120 · newest first");
    expect(t.footer().older).toEqual(["Older ›"]);
    await t.click(".au-more");
    expect(audits(t.calls)[2].params).toEqual({ before: rows[99].detected_at, before_note_id: String(rows[99].note_id) });
    expect(t.ids()).toEqual(idsOf(rows));
    expect(t.footer().copy).toBe("Showing 120 of 120 · newest first");
    expect(t.footer().older).toEqual([]);
    expect(audits(t.calls)).toHaveLength(3);

    // deal_id filter rides along (page size 1 so a single deal still pages).
    const d = load({ search: "?deal_id=840070", respond: server(rows, { page: 1 }) });
    await d.open();
    expect(audits(d.calls)[0].params).toEqual({ deal_id: "840070" });
    const only = rows.find((r) => r.deal_id === 840070)!;
    await d.click(".au-more");
    expect(audits(d.calls)[1].params).toEqual({ deal_id: "840070", before: only.detected_at, before_note_id: String(only.note_id) });
    expect(d.ids()).toEqual([840070]); // nothing older for that deal; still listed once
    expect(d.footer().older).toEqual([]);
  });

  it("AUD-AUDIT-UI-008 AC3 legacy body without next_before_note_id sends before only (never a lone before_note_id)", async () => {
    const rows = dataset(120);
    const base = server(rows);
    const t = load({ respond: (c) => { const r = base(c); (r.body as Record<string, unknown>).next_before_note_id = null; return r; } });
    await t.open();
    await t.click(".au-more");
    expect(audits(t.calls)[1].params).toEqual({ before: rows[49].detected_at });
  });

  it("AUD-AUDIT-UI-008 AC8 deep link ?before=&before_note_id= resumes at the cursor; a filter change after Older drops it", async () => {
    const rows = dataset(120);
    const t = load({ search: `?lane=westi&before=${encodeURIComponent(rows[49].detected_at)}&before_note_id=${rows[49].note_id}`, respond: server(rows) });
    await t.open();
    expect(audits(t.calls)[0].params).toEqual({ lane: "westi", before: rows[49].detected_at, before_note_id: String(rows[49].note_id) });
    expect(t.footer().newest).toEqual(["Newest"]);

    const f = load({ respond: server(rows) });
    await f.open();
    await f.click(".au-more");
    const chip = f.all("[data-au-lane]").find((b) => b.dataset.auLane === "acme")!;
    chip.fire("click");
    await f.settle();
    expect(f.location.search).toBe("?lane=acme");
    const lastCall = audits(f.calls).at(-1)!;
    expect(lastCall.params).toEqual({ lane: "acme" });
    expect(f.ids()).toEqual(idsOf(rows.filter((r) => r.lane === "acme").slice(0, 50)));
    expect(f.footer().newest).toEqual([]);
  });

  it("AUD-AUDIT-UI-008 AC3 error path: Older on a 503 paints the degraded panel (nothing appended), Try again re-walks from page 1 (F32, fix round 4) and repaints the list", async () => {
    const rows = dataset(120);
    let down = false;
    const t = load({ search: "?lane=westi", respond: server(rows, { fail: () => down }) });
    await t.open();
    const last = rows.filter((r) => r.lane === "westi")[49];
    down = true;
    await t.click(".au-more");
    expect(audits(t.calls)[1].params).toEqual({ lane: "westi", before: last.detected_at, before_note_id: String(last.note_id) });
    expect(t.root.innerHTML).toContain("<h3>Intent Audit unavailable</h3><p>audit_unavailable</p>");
    expect(t.root.innerHTML).not.toContain("au-footer");
    expect(t.ids()).toEqual([]);
    expect(t.run("auditUi.data.rows === undefined")).toBe(true); // error body is not merged with the rows
    down = false;
    await t.click(".au-refresh"); // "Try again"
    // The failed Older never joined the walk, so Try again restores page 1.
    expect(audits(t.calls)[2].params).toEqual({ lane: "westi" });
    expect(t.root.innerHTML).not.toContain("Intent Audit unavailable");
    expect(t.ids().length).toBeGreaterThan(0);
    expect(t.footer().copy).toBe(`Showing ${t.ids().length} · newest first`); // ?lane=westi
  });

  it("AUD-AUDIT-UI-008 AC6 [F33] Newest after an Older walk resets to page 1 (one GET, filters kept, cursor dropped)", async () => {
    const rows = dataset(120);
    const filtered = rows.filter((r) => r.lane === "westi" && r.intent === "PHONE_REQUEST" && r.action === "would_create");
    const t = load({ search: "?lane=westi&intent=PHONE_REQUEST&action=would_create", respond: server(rows) });
    await t.open();
    await t.click(".au-more");
    expect(t.ids()).toHaveLength(90);
    const before = audits(t.calls).length;
    await t.click(".au-newest");
    const after = audits(t.calls).slice(before);
    expect(after.map((c) => c.params), "Newest requests page 1 with the filters and no cursor").toEqual([FILTERS]);
    expect(t.ids()).toEqual(idsOf(filtered.slice(0, 50)));
    expect(t.footer().copy).toBe("Showing 50 · newest first"); // filtered: the unfiltered 24 h total is not quoted
    expect(t.footer().newest).toEqual([]);
    expect(t.footer().older).toEqual(["Older ›"]);
  });

  it("AUD-AUDIT-UI-008 AC7b [F32] Refresh after an Older walk re-walks: page 1 then the same cursor, 100 rows kept", async () => {
    const rows = dataset(120);
    const t = load({ respond: server(rows) });
    await t.open();
    await t.click(".au-more");
    const before = audits(t.calls).length;
    await t.click(".au-refresh");
    const walk = audits(t.calls).slice(before).map((c) => c.params);
    expect(walk).toEqual([{}, { before: rows[49].detected_at, before_note_id: String(rows[49].note_id) }]);
    expect(t.ids()).toEqual(idsOf(rows.slice(0, 100)));
    expect(t.footer().newest).toEqual(["Newest"]);
  });

  it("AUD-AUDIT-UI-008 AC8 [F33] Older writes the cursor to the URL (IE-016: before is URL state)", async () => {
    const rows = dataset(120);
    const t = load({ search: "?lane=westi", respond: server(rows) });
    await t.open();
    await t.click(".au-more");
    const q = new URLSearchParams(t.location.search);
    expect({ lane: q.get("lane"), before: q.get("before"), before_note_id: q.get("before_note_id") }).toEqual({
      lane: "westi", before: rows.filter((r) => r.lane === "westi")[49].detected_at, before_note_id: String(rows.filter((r) => r.lane === "westi")[49].note_id),
    });
  });

  it("AUD-AUDIT-UI-008 AC7 [F32] the 30 s poll keeps the paged list (no reversion to the older page alone)", async () => {
    const rows = dataset(120);
    const t = load({ respond: server(rows) });
    await t.open();
    // Sanity: on page 1 the poll refreshes page 1 in place.
    await vi.advanceTimersByTimeAsync(30000);
    await t.settle();
    expect(audits(t.calls)).toHaveLength(2);
    expect(audits(t.calls)[1].params).toEqual({});
    expect(t.ids()).toEqual(idsOf(rows.slice(0, 50)));

    await t.click(".au-more");
    expect(t.ids()).toEqual(idsOf(rows.slice(0, 100)));
    expect(t.footer().copy).toBe("Showing 100 of 120 · newest first");
    await vi.advanceTimersByTimeAsync(30000);
    await t.settle();
    // Whatever the poll does, the admin must not lose the rows they paged through.
    expect(t.ids(), "after the poll the list still starts at the newest row").toEqual(expect.arrayContaining(idsOf(rows.slice(0, 50))));
    expect(t.ids()[0]).toBe(rows[0].deal_id);
    expect(t.ids().length).toBeGreaterThanOrEqual(100);
    expect(t.footer().copy).toBe("Showing 100 of 120 · newest first");
  });
});
