// F84 (fix round 5b-3) -- /audit shows failed rows and offers
// Retry failed. node:vm + a recording fetch, the audit.ui.005 pattern: one
// Failed tile (every failed row, from GET /api/audit `failed.open`), a
// role=status notice while any exist, and the button that POSTs
// /api/admin/audit/retry-failed then re-reads the page.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Call = { url: string; method: string };
type Btn = { disabled: boolean; textContent: string; handlers: (() => unknown)[]; addEventListener(t: string, f: () => unknown): void };

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

function load() {
  const el = () => ({ innerHTML: "", className: "", textContent: "", addEventListener() {} });
  const app = el();
  const signout = el();
  const root = el();
  const dialog = el();
  let retryBtn: Btn | null = null;
  const calls: Call[] = [];
  let responder: (c: Call) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
  const document = {
    readyState: "complete",
    querySelector(sel: string) {
      if (sel === "#app") return app;
      if (sel === "#signout") return signout;
      if (sel === "#audit-root") return root;
      if (sel === "#au-dialog") return dialog;
      if (sel === ".au-retry-failed" && root.innerHTML.includes("au-retry-failed")) {
        const b: Btn = { disabled: false, textContent: "", handlers: [], addEventListener(t, f) { if (t === "click") b.handlers.push(f); } };
        retryBtn = b;
        return b;
      }
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    body: {},
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, document,
    setInterval: () => 1, clearInterval: () => {},
    fetch: (url: string, opts?: { method?: string }) => {
      if (url === "/api/me") return new Promise(() => {});
      const c: Call = { url, method: opts?.method || "GET" };
      calls.push(c);
      const r = responder(c);
      return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    },
    window: {
      addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} },
      history: { pushState() {}, replaceState() {} },
    },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin", name: "Pedro" }`);
  return { run, root, calls, button: () => retryBtn, respond: (f: typeof responder) => { responder = f; } };
}

const clean = (html: string) => expect(html).not.toMatch(/NaN|undefined|\[object|\bnull\b|Infinity/);
const failedHtml = (failed: unknown) => String(load().run(`auFailedHtml(${JSON.stringify(failed)})`));

function page(failed: unknown) {
  return {
    ok: true,
    mode: { value: "active", updated_by: "ken@westpeak.example", updated_at: "2026-10-07T15:02:11Z", history: [] },
    indexer: { cursor_day: "2026-10-07", cursor_offset: 0, last_run_at: null, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 71, backfill: null },
    counts_24h: { flagged: 1, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 1, reopen_eligible: 0 },
    ...(failed === "__absent__" ? {} : { failed }),
    lanes: [], rows: [], next_before: null, next_before_note_id: null,
  };
}

describe("F84 /audit: the Failed tile and notice", () => {
  it("F84-UI-1 none failed: the tile reads 0, no notice, no button", () => {
    const html = failedHtml({ open: 0, last_retry: null });
    clean(html);
    expect(html).toContain('<b>0</b><span>Failed · all time</span><small>Not retried automatically</small>');
    expect(html).not.toMatch(/notice|au-retry-failed/);
  });

  it("F84-UI-2 N failed: role=status notice 'N task creations failed — Retry failed' and the button; singular for 1", () => {
    const three = failedHtml({ open: 3, last_retry: null });
    clean(three);
    expect(three).toContain('au-failed-bad" data-focus-key="au-failed-tile" tabindex="-1"><b>3</b>');
    expect(three).toMatch(/class="notice notice-bad au-failed-notice" role="status"/);
    expect(three).toContain("<strong>3 task creations failed — Retry failed</strong>");
    expect(three).toContain('<button class="btn-primary au-retry-failed" type="button">Retry failed</button>');
    expect(failedHtml({ open: 1, last_retry: null })).toContain("<strong>1 task creation failed — Retry failed</strong>");
  });

  it("F84-UI-3 the last retry (who/when/how many) is under the tile, escaped", () => {
    const html = failedHtml({ open: 0, last_retry: { rows: 2, by: "<b>x</b>@westpeak.example", at: "2026-10-07T16:40:00.000Z" } });
    clean(html);
    expect(html).toMatch(/Last retry 2026-10-07 16:40[^<]* by &lt;b&gt;x&lt;\/b&gt;@westpeak\.example · 2 re-armed/);
    expect(html, "F130: under the block, not in the tile").toMatch(/<p class="au-failed-last">Last retry /);
  });

  it("F84-UI-4 the page carries the block after the 24 h tiles; an old Worker without `failed` still renders 0", () => {
    const { run } = load();
    const html = String(run(`auditPageHtml(${JSON.stringify(page({ open: 2, last_retry: null }))})`));
    expect(html.indexOf("au-failed")).toBeGreaterThan(html.indexOf("au-tiles"));
    const old = String(run(`auditPageHtml(${JSON.stringify(page("__absent__"))})`));
    clean(old.replace(/data-[a-z-]+=""/g, ""));
    expect(old).toContain('<b>0</b><span>Failed · all time</span>');
  });
});

describe("F84 /audit: Retry failed", () => {
  it("F84-UI-5 click -> one POST /api/admin/audit/retry-failed (no body), then the page is re-read and says what happened", async () => {
    const s = load();
    let open = 2;
    s.respond((c) => {
      if (c.method === "POST") { open = 0; return { status: 200, body: { ok: true, rows_rearmed: 2 } }; }
      return { status: 200, body: page({ open, last_retry: open ? null : { rows: 2, by: "pedro@westpeak.example", at: "2026-10-07T16:40:00.000Z" } }) };
    });
    s.run("viewAudit()");
    await flush();
    const btn = s.button();
    expect(btn, "the Retry failed button is bound").not.toBeNull();
    await Promise.all(btn!.handlers.map((f) => f()));
    await flush();
    expect(s.calls.filter((c) => c.method === "POST")).toEqual([{ url: "/api/admin/audit/retry-failed", method: "POST" }]);
    expect(s.calls.at(-1)!.method).toBe("GET");
    const html = s.root.innerHTML;
    expect(html).not.toContain("au-retry-failed");
    expect(String(s.run("auRetryNoteHtml()"))).toBe("Re-armed 2 — the next audit tick (within 10 min) re-checks them.");
    expect(html).toContain("Last retry 2026-10-07 16:40Z by pedro@westpeak.example · 2 re-armed");
  });

  it("F84-UI-6 a refused retry keeps the notice and button and says why", async () => {
    const s = load();
    s.respond((c) => (c.method === "POST"
      ? { status: 403, body: { ok: false, error: "cross_origin" } }
      : { status: 200, body: page({ open: 1, last_retry: null }) }));
    s.run("viewAudit()");
    await flush();
    await Promise.all(s.button()!.handlers.map((f) => f()));
    await flush();
    expect(String(s.run("auRetryNoteHtml()"))).toBe("Retry did not run: cross_origin.");
    expect(s.root.innerHTML).toContain(">Retry failed</button>");
  });
});
