// AUD-AUDIT-UI-005 -- Tiles are computed from counts_24h without NaN.
// QA suite for TASK-005-089 (independent of the shipped sdrops.ui.test.ts),
//.
//
// -- DERIVED AC (original test-builder AC lost in the results wipe) ------------
// Sources: test-plan-intent-audit.md "Intent Audit screen" + GAP-2 + GAP-9,
// test-coverage-intent-audit.md EC-044, spec section 4.1 (counts_24h example
// 9/3/5/1 = mockup A tile values), section 11 mockup A, implementation-plan
// row 14 (auTilesHtml), src/audit.ts handleAuditList (server counts shape).
//
//  AC1 Four tiles, in mockup-A order, each reading its own key:
//      Flagged . 24h = flagged | Task already existed = exists |
//      Would create (shadow) = would_create, Created (active) = created |
//      Awaiting 2-hour check = pending. Exact labels and sub-lines pinned.
//  AC2 No tile shows a non-tile key (skipped_closed / skipped_stale / failed),
//      and tile 3 follows mode.value, not which keys are present (F25).
//  AC3 EC-044 fresh deploy: the server's all-zero counts render 0/0/0/0.
//      counts_24h null / undefined / {} / individual keys missing or null
//      render 0. Never NaN / undefined / null / [object in the tiles.
//  AC4 GAP-2: counts_24h.inbound present or absent renders cleanly.
//  AC5 Values pass through esc(): a hostile string cannot inject markup.
//  AC6 Through the real page: viewAudit() issues one GET /api/audit, the tiles
//      in #audit-root show that body's counts; the 30 s poll callback and the
//      Refresh button re-fetch and the tiles follow the NEW counts; an ok:false
//      body paints the degraded panel (no tiles, no NaN) and the next good
//      response restores the tiles (recovery). Footer "of" uses
//      counts_24h.flagged and is omitted (not "of undefined") when absent.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Call = { url: string; method: string };
type Fake = {
  sel: string; innerHTML: string; className: string; textContent: string; value: string; disabled: boolean;
  dataset: Record<string, string>; handlers: Record<string, (() => unknown)[]>;
  addEventListener(t: string, f: () => unknown): void; click(): Promise<void>;
};

function fake(sel: string): Fake {
  const el: Fake = {
    sel, innerHTML: "", className: "", textContent: "", value: "", disabled: false, dataset: {}, handlers: {},
    addEventListener(t, f) { (el.handlers[t] ||= []).push(f); },
    async click() { await Promise.all((el.handlers.click || []).map((f) => f())); },
  };
  return el;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function load() {
  const app = fake("#app");
  const signout = fake("#signout");
  const root = fake("#audit-root");
  const dialog = fake("#au-dialog");
  const refreshes: Fake[] = [];
  const intervals: { fn: () => unknown; ms: number }[] = [];
  const pushes: string[] = [];
  const calls: Call[] = [];
  let responder: (c: Call) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
  const location = { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} };
  const document = {
    readyState: "complete",
    querySelector(sel: string) {
      if (sel === "#app") return app;
      if (sel === "#signout") return signout;
      if (sel === "#audit-root") return root;
      if (sel === "#au-dialog") return dialog;
      return null;
    },
    // Only .au-refresh is needed (Refresh path); one fake per rendered button.
    querySelectorAll(sel: string) {
      if (sel !== ".au-refresh") return [];
      const n = (root.innerHTML.match(/class="[^"]*\bau-refresh\b/g) || []).length;
      const els = Array.from({ length: n }, () => fake(".au-refresh"));
      refreshes.splice(0, refreshes.length, ...els);
      return els;
    },
    addEventListener() {},
    body: {},
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, document,
    // The poll: recorded, never actually scheduled; the test fires it.
    setInterval: (fn: () => unknown, ms: number) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    // boot()'s /api/me parks forever; everything after is the recorder.
    fetch: (url: string, opts?: { method?: string }) => {
      if (url === "/api/me") return new Promise(() => {});
      const c: Call = { url, method: opts?.method || "GET" };
      calls.push(c);
      const r = responder(c);
      return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    },
    window: {
      addEventListener() {}, location,
      history: { pushState: (_s: unknown, _t: string, u: URL) => { pushes.push(String(u)); }, replaceState() {} },
    },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin", name: "Pedro" }`);
  const respond = (f: typeof responder) => { responder = f; };
  return { run, root, app, calls, intervals, pushes, refreshes, respond };
}

const TILE_RE = /<div class="dl-tile au-tile"><b>([^<]*)<\/b><span>([^<]*)<\/span><small>([^<]*)<\/small><\/div>/g;
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function tiles(html: string) {
  const block = /<div class="dl-tiles au-tiles">((?:<div class="dl-tile au-tile">.*?<\/div>){4})<\/div>/.exec(html);
  expect(block, "a .au-tiles block with exactly four tiles").not.toBeNull();
  const t = [...block![1].matchAll(TILE_RE)].map((m) => ({ value: m[1], label: unescape(m[2]), sub: unescape(m[3]) }));
  expect(t).toHaveLength(4);
  return t;
}
const values = (html: string) => tiles(html).map((t) => t.value);

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/\bnull\b/);
  expect(html).not.toMatch(/Infinity/);
};

const tilesHtml = (counts: unknown, mode: unknown) => {
  const { run } = load();
  return String(run(`auTilesHtml(${counts === undefined ? "undefined" : JSON.stringify(counts)}, ${mode === undefined ? "undefined" : JSON.stringify(mode)})`));
};

/** spec 4.1 example, = mockup A tile values 9 / 3 / 5 / 1. */
const SPEC_COUNTS = { flagged: 9, exists: 3, would_create: 5, created: 0, pending: 1, skipped_closed: 0, failed: 0 };
/** What handleAuditList sends on a fresh deploy (AUDIT-U-015). */
const ZERO_COUNTS = { flagged: 0, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0 };
const PRIMES = { flagged: 11, exists: 13, would_create: 17, created: 19, pending: 23, skipped_closed: 29, skipped_stale: 31, failed: 37 };

function body(counts: unknown, mode = "shadow", over: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: { value: mode, updated_by: "ken.admin@westpeak.example", updated_at: "2026-10-02T15:02:11Z" },
    indexer: { cursor_day: "2026-10-02", cursor_offset: 1900, last_note_id: 1, last_add_time: null, last_run_at: null,
      pages_last_run: 1, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 71, backfill: null },
    ...(counts === "__absent__" ? {} : { counts_24h: counts }),
    lanes: [{ key: "westi", label: "Westi" }, { key: "unmapped", label: "Unmapped" }],
    rows: [], next_before: null, next_before_note_id: null,
    ...over,
  };
}

describe("AUD-AUDIT-UI-005 tiles are computed from counts_24h without NaN", () => {
  it("AUD-AUDIT-UI-005 AC1 spec 4.1 counts render mockup A's 9 / 3 / 5 / 1 with the exact labels and sub-lines (shadow)", () => {
    const html = tilesHtml(SPEC_COUNTS, { value: "shadow" });
    clean(html);
    expect(tiles(html)).toEqual([
      { value: "9", label: "Flagged · 24h", sub: "Inbound replies with a classified intent" },
      { value: "3", label: "Task already existed", sub: "AC or Ken got there first" },
      { value: "5", label: "Would create", sub: "held by shadow mode" },
      { value: "1", label: "Awaiting 2-hour check", sub: "Next cron tick checks the grace window" },
    ]);
    expect(html).toBe('<div class="dl-tiles au-tiles">' +
      '<div class="dl-tile au-tile"><b>9</b><span>Flagged · 24h</span><small>Inbound replies with a classified intent</small></div>' +
      '<div class="dl-tile au-tile"><b>3</b><span>Task already existed</span><small>AC or Ken got there first</small></div>' +
      '<div class="dl-tile au-tile"><b>5</b><span>Would create</span><small>held by shadow mode</small></div>' +
      '<div class="dl-tile au-tile"><b>1</b><span>Awaiting 2-hour check</span><small>Next cron tick checks the grace window</small></div></div>');
  });

  it("AUD-AUDIT-UI-005 AC1/AC2 each tile reads its own key; tile 3 follows mode.value; skipped/failed never appear", () => {
    const shadow = tilesHtml(PRIMES, { value: "shadow" });
    const active = tilesHtml(PRIMES, { value: "active" });
    clean(shadow); clean(active);
    expect(values(shadow)).toEqual(["11", "13", "17", "23"]);
    expect(values(active)).toEqual(["11", "13", "19", "23"]);
    expect(tiles(active)[2]).toEqual({ value: "19", label: "Created", sub: "created this period" });
    for (const h of [shadow, active]) for (const n of ["29", "31", "37"]) expect(values(h)).not.toContain(n);
    // F25 guard: active with both keys present (as the server always sends) -> created.
    expect(values(tilesHtml({ ...ZERO_COUNTS, flagged: 6, created: 6 }, { value: "active" }))).toEqual(["6", "0", "6", "0"]);
    expect(values(tilesHtml({ ...ZERO_COUNTS, flagged: 6, would_create: 6 }, { value: "active" }))).toEqual(["6", "0", "0", "0"]);
    // Only the literal "active" is active (mirrors readAuditMode); anything else is the shadow tile.
    for (const m of [null, undefined, {}, { value: null }, { value: "ACTIVE" }, { value: "banana" }]) {
      const h = tilesHtml(PRIMES, m);
      clean(h);
      expect(tiles(h)[2]).toEqual({ value: "17", label: "Would create", sub: "held by shadow mode" });
    }
  });

  it("AUD-AUDIT-UI-005 AC3 EC-044 fresh deploy: the server's all-zero counts render 0 / 0 / 0 / 0 in both modes", () => {
    for (const m of ["shadow", "active"]) {
      const h = tilesHtml(ZERO_COUNTS, { value: m });
      clean(h);
      expect(values(h)).toEqual(["0", "0", "0", "0"]);
    }
  });

  it("AUD-AUDIT-UI-005 AC3 null / undefined / {} counts and missing or null keys render 0, never NaN/undefined/null", () => {
    for (const c of [null, undefined, {}, { flagged: null, exists: null, would_create: null, created: null, pending: null }]) {
      for (const m of [{ value: "shadow" }, { value: "active" }]) {
        const h = tilesHtml(c, m);
        clean(h);
        expect(values(h)).toEqual(["0", "0", "0", "0"]);
      }
    }
    // One key at a time missing: only that tile falls to 0, the rest keep their numbers.
    const keys = ["flagged", "exists", "would_create", "pending"] as const;
    keys.forEach((k, i) => {
      const c: Record<string, number> = { flagged: 9, exists: 3, would_create: 5, pending: 1 };
      delete c[k];
      const v = values(tilesHtml(c, { value: "shadow" }));
      const want = ["9", "3", "5", "1"]; want[i] = "0";
      expect(v).toEqual(want);
    });
    const v = values(tilesHtml({ flagged: 4, exists: 1, would_create: 3, pending: 0 }, { value: "active" }));
    expect(v).toEqual(["4", "1", "0", "0"]); // active, created missing -> 0, not would_create's 3
  });

  it("AUD-AUDIT-UI-005 AC4 GAP-2 counts_24h.inbound present or absent: tiles render cleanly and unchanged", () => {
    const without = tilesHtml(SPEC_COUNTS, { value: "shadow" });
    const withInbound = tilesHtml({ ...SPEC_COUNTS, inbound: 61 }, { value: "shadow" });
    clean(withInbound);
    expect(values(withInbound)).toEqual(["9", "3", "5", "1"]);
    expect(withInbound).toBe(without); // inbound is not rendered (observation, mockup sub-line 'of 61 inbound replies scanned')
  });

  it("AUD-AUDIT-UI-005 AC5 values cannot add markup: a non-numeric count reads 0, numbers get thousands separators (F36)", () => {
    const evil = '<img src=x onerror=alert(1)>"\'&';
    const h = tilesHtml({ flagged: evil, exists: "7", would_create: 1234, pending: 0 }, { value: "shadow" });
    expect(h).not.toContain("<img");
    const tagsOf = (s: string) => [...s.matchAll(/<\/?[a-z]+\b[^>]*>/g)].map((m) => m[0]);
    expect(tagsOf(h)).toEqual(tagsOf(tilesHtml(SPEC_COUNTS, { value: "shadow" })));
    expect(tiles(h)[0].value).toBe("0");
    expect(values(h).slice(1)).toEqual(["7", "1,234", "0"]);
  });

  it("AUD-AUDIT-UI-005 AC6 real page: viewAudit -> one GET -> tiles; the 30 s poll and Refresh re-fetch and the tiles follow; error panel then recovery", async () => {
    const { run, root, calls, intervals, respond, refreshes } = load();
    const queue: unknown[] = [
      body(SPEC_COUNTS, "shadow", { rows: [{ deal_id: 801531, intent: "PHONE_REQUEST", action: "pending", verbatim: "Call me", lane: "westi" }] }),
      body({ ...SPEC_COUNTS, flagged: 12, would_create: 7, pending: 2 }, "shadow"),
      body({ ...SPEC_COUNTS, flagged: 12, exists: 4, would_create: 0, created: 6, pending: 2 }, "active"),
      { ok: false, error: "audit_unavailable" },
      body(ZERO_COUNTS, "shadow"),
      body("__absent__", "shadow"),
    ];
    respond(() => { const b = queue.shift(); return { status: (b as { ok: boolean }).ok ? 200 : 503, body: b }; });

    // Mount the screen exactly as route() would.
    run(`viewAudit()`);
    await tick(); await tick();
    expect(calls.map((c) => c.method + " " + c.url)).toEqual(["GET /api/audit?"]);
    expect(intervals.map((i) => i.ms)).toEqual([30000]);
    clean(root.innerHTML);
    expect(values(root.innerHTML)).toEqual(["9", "3", "5", "1"]);
    expect(root.innerHTML).toContain('<div class="au-footer">Showing 1 of 9 · newest first</div>');

    // The poll (the captured setInterval callback) re-fetches; tiles follow the new body.
    await intervals[0].fn(); await tick();
    expect(calls).toHaveLength(2);
    clean(root.innerHTML);
    expect(values(root.innerHTML)).toEqual(["12", "3", "7", "2"]);

    // The Refresh button (bound by the shipped auditBind) re-fetches; mode went active -> Created tile.
    expect(refreshes.length).toBeGreaterThanOrEqual(1);
    await refreshes[0].click(); await tick();
    expect(calls).toHaveLength(3);
    clean(root.innerHTML);
    expect(tiles(root.innerHTML)[2]).toEqual({ value: "6", label: "Created", sub: "created this period" });
    expect(values(root.innerHTML)).toEqual(["12", "4", "6", "2"]);

    // Error: degraded panel, no tiles, no NaN.
    await intervals[0].fn(); await tick();
    expect(root.innerHTML).toContain("Intent Audit unavailable");
    expect(root.innerHTML).toContain("audit_unavailable");
    expect(root.innerHTML).not.toContain("au-tiles");
    clean(root.innerHTML);

    // Recovery: the degraded panel's "Try again" (.au-refresh) brings tiles back.
    await refreshes[0].click(); await tick();
    expect(calls).toHaveLength(5);
    clean(root.innerHTML);
    expect(values(root.innerHTML)).toEqual(["0", "0", "0", "0"]);
    expect(root.innerHTML).toContain("Showing 0 of 0 · newest first");

    // A body without counts_24h at all: 0 tiles, footer drops the "of" clause.
    await intervals[0].fn(); await tick();
    clean(root.innerHTML);
    expect(values(root.innerHTML)).toEqual(["0", "0", "0", "0"]);
    expect(root.innerHTML).toContain('<div class="au-footer">Showing 0 · newest first</div>');
    expect(calls.every((c) => c.method === "GET" && c.url === "/api/audit?")).toBe(true);
  });

  it("AUD-AUDIT-UI-005 AC6 tiles are 24h totals, not the filtered page: a lane/action filter changes the query but the tiles show the body's counts_24h", async () => {
    const { run, root, calls, respond } = load();
    run(`window.location.search = "?lane=westi&action=exists"`);
    respond(() => ({ status: 200, body: body(SPEC_COUNTS, "shadow", { rows: [] }) }));
    run(`viewAudit()`);
    await tick(); await tick();
    expect(calls.map((c) => c.url)).toEqual(["/api/audit?lane=westi&action=exists"]);
    expect(values(root.innerHTML)).toEqual(["9", "3", "5", "1"]);
    clean(root.innerHTML);
  });
});
