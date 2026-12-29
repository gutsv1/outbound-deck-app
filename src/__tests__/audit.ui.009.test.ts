// AUD-AUDIT-UI-009 -- Error responses paint the page's degraded panel.
// QA suite for TASK-005-093 (independent of the shipped sdrops.ui.test.ts),
//.
//
// -- DERIVED AC (original test-builder AC lost in the results wipe) ------------
// Sources: test-plan-intent-audit.md "Intent Audit screen" (UI-009 + "error
// panels"), test-coverage-intent-audit.md EC-028 (400 bad_query -> UI shows
// notice), EC-031 (503 audit_unavailable on list / mode / backfill -> SPA
// degraded panel), EC-035 (member -> forbidden view), mockup-A row "Error
// notice ... 503 panel"; spec 4.1/4.2 error tables, spec 16 "D1 down on page
// load -> the SPA paints its degraded panel", spec 20 "401 -> /signin".
// Structure mirrors the Reply SLA sibling SLA-UI-009.
//
//  AC1 503 audit_unavailable -> #audit-root is exactly the degraded panel
//      (<h3>Intent Audit unavailable</h3><p>{esc(error)}</p> + Try again); no
//      banner, tiles, chips, rows or mode button; the server's raw last_error
//      (D1 exception text) is not shown.
//  AC2 Try again re-fetches the SAME query, the URL is untouched, and the next
//      200 repaints the full page (filters from the URL still applied).
//  AC3 400 bad_query (deep link ?deal_id=abc / ?before=junk) -> the same panel,
//      distinct only by the code; recovery via Try again + 200.
//  AC4 fetch rejects / res.json() throws (HTML 502 page) -> a degraded panel
//      (with Try again), exception text hidden, no unhandled rejection;
//      Try again recovers.
//  AC5 401 -> window.location.replace("/signin"), body never rendered, no
//      unhandled rejection.
//  AC6 403: member -> route() draws viewForbidden("Intent Audit") with zero
//      fetches to /api/audit; admin receiving 403 admin_required -> degraded
//      panel with admin_required (pinned as shipped; not the forbidden view).
//  AC7 Error string escaped; {ok:false} / error ""/null / null body -> the
//      default sentence; no NaN / undefined / [object / null.
//  AC8 Older (append) failing -> degraded panel, no unhandled rejection; Try
//      again re-fetches the same cursor and a 200 repaints.
//  AC9 PUT /api/audit/mode failing (EC-031 "mode") -> the admin is told
//      (error code visible in the dialog or a degraded panel), the dialog stays
//      recoverable (confirm re-enabled, Cancel works, retry + 200 closes it and
//      reloads), no unhandled rejection.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

type Reply = { status: number; body?: unknown; badJson?: boolean } | { reject: Error };
type Call = { url: string; method: string; body?: string };

type Btn = {
  cls: string; label: string; disabled: boolean; textContent: string; dataset: Record<string, string>;
  handlers: Array<() => unknown>;
  addEventListener: (type: string, fn: () => unknown) => void;
};

function parseButtons(html: string): Btn[] {
  const out: Btn[] = [];
  for (const m of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const btn: Btn = {
      cls: attrs.class || "", label: m[2], disabled: false, textContent: m[2],
      dataset: { mode: attrs["data-mode"], auLane: attrs["data-au-lane"], auAction: attrs["data-au-action"] } as Record<string, string>,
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

/** Boots app.js + audit.js in a vm and routes to /audit<search> as `role`. */
function open(search: string, respond: (c: Call, n: number) => Reply, role = "admin") {
  const calls: Call[] = [];
  const replaced: string[] = [];
  const intervals: Array<() => unknown> = [];
  const loc = { pathname: "/audit", search, origin: "https://outbound-deck.test", replace(href: string) { replaced.push(href); } };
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
  const all = () => rootBtns.concat(dialogBtns);
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams,
    setInterval: (fn: () => unknown) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    fetch: (url: string, opts?: { method?: string; body?: string }) => {
      if (url === "/api/me") return new Promise(() => {}); // parks boot()
      const c: Call = { url: String(url), method: opts?.method || "GET", body: opts?.body };
      calls.push(c);
      const r = respond(c, calls.length);
      if ("reject" in r) return Promise.reject(r.reject);
      return Promise.resolve({
        status: r.status, ok: r.status >= 200 && r.status < 300,
        json: async () => { if (r.badJson) throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"); return r.body; },
      });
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
        sel === "[data-au-lane]" ? rootBtns.filter((b) => hasClass(b, "[lane]"))
          : sel === "[data-au-action]" ? rootBtns.filter((b) => hasClass(b, "[action]"))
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
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const find = (cls: string, label?: string) => all().find((b) => hasClass(b, cls) && (label === undefined || b.label === label));
  return {
    run, flush, calls, replaced, loc, app, root, dialog, intervals,
    html: () => root.innerHTML,
    labels: () => rootBtns.map((b) => b.label),
    find,
    /** Clicks like a browser: listeners fire, returned promises are NOT caught by the harness. */
    async click(cls: string, label?: string) {
      const b = find(cls, label);
      expect(b, `rendered button .${cls}${label ? ` "${label}"` : ""}`).toBeDefined();
      expect(b!.handlers.length, `.${cls} has a click handler`).toBeGreaterThan(0);
      for (const h of b!.handlers) h();
      await flush();
      return b!;
    },
    async route() { run("route()"); await flush(); },
    async poll() { for (const f of intervals) f(); await flush(); },
  };
}

// -- bodies (spec 4.1 / plan GET /api/audit) ----------------------------------
const row = (i: number) => ({
  deal_id: 801479 + i, intent: i % 2 ? "AVAILABILITY" : "PHONE_REQUEST", note_id: 1061200 - i, lane: "westi",
  detected_at: `2026-10-02T14:${String(40 - i).padStart(2, "0")}:00Z`, note_add_time: "2026-10-02T14:31:05Z",
  check_after: "2026-10-02T15:01:05Z", checked_at: null, action: "would_create", created_activity_id: null, existing_activity_id: null,
  ac_reply_status: "none", verbatim: `Call me ${i}`, attempts: 0, last_error: null, pipedrive_url: `https://example-co.pipedrive.com/deal/${801479 + i}`,
});
function full(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: { value: "shadow", updated_by: "pedro@westpeak.example", updated_at: "2026-10-02T15:02:11Z" },
    indexer: { cursor_day: "2026-10-02", cursor_offset: 1900, last_note_id: 1061234, last_add_time: "2026-10-02T14:31:05Z", last_run_at: "2026-10-02T14:40:02Z", pages_last_run: 1, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 71, backfill: null },
    counts_24h: { flagged: 9, exists: 3, would_create: 5, created: 0, pending: 1, skipped_closed: 0, skipped_stale: 0, failed: 0 },
    lanes: [{ key: "westi", label: "Westi" }, { key: "unmapped", label: "Unmapped" }],
    rows: [row(0), row(1), row(2)],
    next_before: null, next_before_note_id: null,
    ...over,
  };
}
const ok = (body: unknown = full()): Reply => ({ status: 200, body });
const E503: Reply = { status: 503, body: { ok: false, error: "audit_unavailable", last_error: "D1_ERROR: no such table: sdr_intent_audit" } };

const degraded = (p: string) =>
  `<div class="panel"><div class="degraded"><h3>Intent Audit unavailable</h3><p>${p}</p><button class="btn-ghost au-refresh" type="button">Try again</button></div></div>`;
const DEFAULT_P = "The audit index could not be loaded.";
/** Any degraded panel (AC4 does not dictate the sentence for a transport failure). */
const DEGRADED_ANY = /^<div class="panel"><div class="degraded"><h3>Intent Audit unavailable<\/h3><p>[^<]*<\/p><button class="btn-ghost au-refresh" type="button">Try again<\/button><\/div><\/div>$/;
const FULL_PAGE = '<h1 class="page-title">Intent Audit</h1>'; // F34: the page head marks a full page

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/>null</);
  expect(html).not.toMatch(/Infinity/);
};

// Any unhandled rejection (vm realm included) fails the case it happened in.
let unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => { unhandled.push(r); };
beforeEach(() => { unhandled = []; process.on("unhandledRejection", onUnhandled); });
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled.map((e) => String(e)), "no unhandled promise rejection").toEqual([]);
});

describe("AUD-AUDIT-UI-009 Error responses paint the page's degraded panel", () => {
  it("AUD-AUDIT-UI-009 AC1+AC2 503 audit_unavailable -> degraded panel verbatim; Try again keeps the URL and the next 200 repaints", async () => {
    let down = 1;
    const search = "?lane=westi&intent=PHONE_REQUEST";
    const s = open(search, (_c, n) => (n <= down ? E503 : ok()));
    await s.route();
    expect(s.calls.map((c) => c.url)).toEqual(["/api/audit?lane=westi&intent=PHONE_REQUEST"]);
    expect(s.html()).toBe(degraded("audit_unavailable"));
    expect(s.labels()).toEqual(["Try again"]);
    expect(s.html()).not.toMatch(/notice|au-tiles|au-chips|au-table|au-mode|au-backfill|empty-sm/);
    expect(s.html()).not.toContain("D1_ERROR"); // server last_error is not leaked
    expect(s.replaced).toEqual([]);
    clean(s.html());

    down = 2; // retry while still down
    await s.click("au-refresh", "Try again");
    expect(s.html()).toBe(degraded("audit_unavailable"));
    expect(s.loc.search).toBe(search);

    await s.click("au-refresh", "Try again"); // recovery
    expect(s.calls.map((c) => c.url)).toEqual(Array(3).fill("/api/audit?lane=westi&intent=PHONE_REQUEST"));
    expect(s.loc.pathname + s.loc.search).toBe("/audit" + search);
    const html = s.html();
    expect(html).not.toContain("degraded");
    expect(html).toContain(FULL_PAGE);
    expect(html).toContain("Shadow mode: every flagged reply");
    expect(html).toContain('data-au-lane="westi" type="button"');
    expect(html).toMatch(/class="dl-chip is-on" data-au-lane="westi"/);
    expect(html.match(/<tr><td class="au-time">/g)).toHaveLength(3);
    expect(s.labels()).toContain("Switch to active…");
    clean(html);
  });

  it("AUD-AUDIT-UI-009 AC3 400 bad_query from a hand-edited deep link -> same panel, distinct only by the code; Try again + 200 recovers", async () => {
    for (const q of ["?deal_id=abc", "?before=junk"]) {
      let first = true;
      const s = open(q, () => { const r: Reply = first ? { status: 400, body: { ok: false, error: "bad_query", field: q.slice(1, q.indexOf("=")) } } : ok(); first = false; return r; });
      await s.route();
      expect(s.calls[0].url).toBe("/api/audit" + q);
      expect(s.html()).toBe(degraded("bad_query"));
      expect(s.html()).not.toMatch(/deal_id|before"/);
      const t = open("", () => E503);
      await t.route();
      expect(s.html().replace("bad_query", "X")).toBe(t.html().replace("audit_unavailable", "X"));
      await s.click("au-refresh", "Try again");
      expect(s.calls.map((c) => c.url)).toEqual(["/api/audit" + q, "/api/audit" + q]);
      expect(s.loc.search).toBe(q);
      expect(s.html()).toContain(FULL_PAGE);
    }
  });

  it("AUD-AUDIT-UI-009 AC4 fetch rejects (network down) -> degraded panel with Try again, no unhandled rejection, retry recovers", async () => {
    let n = 0;
    const s = open("", () => (++n === 1 ? { reject: new TypeError("Failed to fetch") } : ok()));
    await s.route();
    expect(s.calls).toHaveLength(1);
    expect(s.html(), "a transport failure must not leave the loading skeleton").toMatch(DEGRADED_ANY);
    expect(s.html()).not.toContain("Failed to fetch");
    await s.click("au-refresh", "Try again");
    expect(s.html()).toContain(FULL_PAGE);
  });

  it("AUD-AUDIT-UI-009 AC4 non-JSON 502 error page (res.json throws) -> degraded panel, DOCTYPE hidden, no unhandled rejection, retry recovers", async () => {
    let n = 0;
    const s = open("?action=failed", () => (++n === 1 ? { status: 502, badJson: true } : ok()));
    await s.route();
    expect(s.html(), "a non-JSON body must not leave the loading skeleton").toMatch(DEGRADED_ANY);
    expect(s.html()).not.toContain("DOCTYPE");
    await s.click("au-refresh", "Try again");
    expect(s.calls.map((c) => c.url)).toEqual(["/api/audit?action=failed", "/api/audit?action=failed"]);
    expect(s.html()).toContain(FULL_PAGE);
  });

  it("AUD-AUDIT-UI-009 AC5 401 -> window.location.replace('/signin'); the 401 body is never rendered", async () => {
    const s = open("", () => ({ status: 401, body: { ok: false, error: "unauthenticated" } }));
    await s.route();
    expect(s.replaced).toEqual(["/signin?next=%2Faudit"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(s.calls.map((c) => c.url)).toEqual(["/api/audit?"]);
    expect(s.html()).not.toContain("unauthenticated");
    // (no-unhandled-rejection half of AC5 is enforced by afterEach)
  });

  it("AUD-AUDIT-UI-009 AC6 member -> viewForbidden('Intent Audit') with zero /api/audit fetches; admin 403 admin_required -> degraded panel", async () => {
    const m = open("", () => { throw new Error("member must not fetch /api/audit"); }, "member");
    await m.route();
    expect(m.calls).toEqual([]);
    expect(m.run("state.mounted")).toBe("forbidden");
    const shell = m.app.innerHTML;
    expect(shell).toContain('<h1 class="page-title">Not authorized</h1>');
    expect(shell).toContain("<h3>You don’t have access to Intent Audit</h3>");
    expect(shell).toContain("SDR Ops shows Westpeak’s internal intent and fleet operations, so it’s for administrators.");
    expect(shell).not.toContain('id="audit-root"');
    expect(shell).not.toContain("Intent Audit unavailable");
    expect(m.intervals).toHaveLength(0); // no poll for a member
    clean(shell);

    const a = open("", () => ({ status: 403, body: { ok: false, error: "admin_required" } }));
    await a.route();
    expect(a.html()).toBe(degraded("admin_required"));
    expect(a.run("state.mounted")).toBe("audit");
    expect(a.replaced).toEqual([]);
  });

  it("AUD-AUDIT-UI-009 AC7 error string escaped; missing / empty error and null body -> default sentence; clean output", async () => {
    const cases: Array<[unknown, string]> = [
      ['<img src=x onerror=alert(1)>', "&lt;img src=x onerror=alert(1)&gt;"],
      ['"><script>alert(2)</script>', "&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"],
      ["a & b's", "a &amp; b&#39;s"],
    ];
    for (const [raw, escaped] of cases) {
      const s = open("", () => ({ status: 503, body: { ok: false, error: raw } }));
      await s.route();
      expect(s.html()).toBe(degraded(escaped));
      expect(s.html()).not.toMatch(/<img|<script/);
    }
    for (const body of [{ ok: false }, { ok: false, error: "" }, { ok: false, error: null }, null]) {
      const s = open("", () => ({ status: 503, body }));
      await s.route();
      expect(s.html(), JSON.stringify(body)).toBe(degraded(DEFAULT_P));
      clean(s.html());
    }
    // Direct render: the panel branch is pure.
    const s = open("", () => ok());
    expect(String(s.run("auditPageHtml(null)"))).toBe(degraded(DEFAULT_P));
    expect(String(s.run('auditPageHtml({ ok: false, error: "audit_unavailable" })'))).toBe(degraded("audit_unavailable"));
  });

  it("AUD-AUDIT-UI-009 AC8 Older (append) answering 503 -> degraded panel; Try again re-walks page 1 (F32, fix round 4); Older then works", async () => {
    let olderDown = true;
    const s = open("", (c) => {
      if (!c.url.includes("before=")) return ok(full({ next_before: "2026-10-02T14:38:00Z", next_before_note_id: 1061198 }));
      return olderDown ? E503 : ok(full({ rows: [row(7), row(8)], next_before: null, next_before_note_id: null }));
    });
    await s.route();
    expect(s.html()).toContain("Older ›");
    await s.click("au-more");
    const olderUrl = "/api/audit?before=2026-10-02T14%3A38%3A00Z&before_note_id=1061198";
    expect(s.calls.map((c) => c.url)).toEqual(["/api/audit?", olderUrl]);
    expect(s.html()).toBe(degraded("audit_unavailable"));
    expect(s.loc.search).toBe("");
    olderDown = false;
    await s.click("au-refresh", "Try again");
    expect(s.calls[2].url).toBe("/api/audit?");
    expect(s.html()).toContain(FULL_PAGE);
    expect(s.labels()).not.toContain("Newest");
    await s.click("au-more");
    expect(s.calls[3].url).toBe(olderUrl);
    expect(s.labels()).toContain("Newest");
    clean(s.html());
  });

  it("AUD-AUDIT-UI-009 AC8 Older (append) with the network down -> degraded panel, no unhandled rejection", async () => {
    const s = open("", (c) => (c.url.includes("before=") ? { reject: new TypeError("Failed to fetch") } : ok(full({ next_before: "2026-10-02T14:38:00Z", next_before_note_id: 1061198 }))));
    await s.route();
    await s.click("au-more");
    expect(s.calls).toHaveLength(2);
    expect(s.html(), "an Older failure must surface, not leave the stale page silently").toMatch(DEGRADED_ANY);
  });

  it("AUD-AUDIT-UI-009 AC9 PUT /api/audit/mode answering 503 -> failure visible, dialog recoverable; retry + 200 closes and reloads", async () => {
    let putDown = true;
    const s = open("", (c) => (c.method === "PUT" ? (putDown ? E503 : { status: 200, body: { ok: true, mode: { value: "active" }, backfill: { rows_reopened: 5 } } }) : ok()));
    await s.route();
    await s.click("au-mode");
    expect(s.dialog.innerHTML).toContain("Switch Intent Audit to active mode?");
    const confirm = await s.click("au-confirm");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(s.calls[1].body).toBe('{"mode":"active"}');
    const confirmNow = s.find("au-confirm");
    expect(confirmNow, "dialog still open after a failed switch").toBeDefined();
    expect(confirmNow!.disabled, "confirm re-enabled").toBe(false);
    expect(confirm.disabled).toBe(false);
    const visible = s.dialog.innerHTML.includes("audit_unavailable") || /class="degraded"/.test(s.html());
    expect(visible, "the 503 audit_unavailable is shown to the admin (EC-031 'mode')").toBe(true);
    expect(s.dialog.innerHTML + s.html()).not.toContain("D1_ERROR");

    putDown = false; // retry recovers
    await s.click("au-confirm");
    expect(s.dialog.innerHTML).toBe("");
    expect(s.calls.map((c) => c.method + " " + c.url).slice(-2)).toEqual(["PUT /api/audit/mode", "GET /api/audit?"]);
    expect(s.html()).toContain(FULL_PAGE);
  });

  it("AUD-AUDIT-UI-009 AC9 PUT /api/audit/mode with the network down -> confirm re-enabled, failure visible, Cancel closes, no unhandled rejection", async () => {
    const s = open("", (c) => (c.method === "PUT" ? { reject: new TypeError("Failed to fetch") } : ok()));
    await s.route();
    await s.click("au-mode");
    const confirm = await s.click("au-confirm");
    expect(confirm.disabled, "confirm must not stay disabled forever").toBe(false);
    expect(s.dialog.innerHTML + s.html()).not.toContain("Failed to fetch");
    expect(s.dialog.innerHTML.includes("audit_unavailable") || /class="degraded"/.test(s.html()), "failure visible").toBe(true);
    await s.click("au-cancel");
    expect(s.dialog.innerHTML).toBe("");
    expect(s.run("auditUi.dialog")).toBe(false);
  });
});
