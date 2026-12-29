// AUD-AUDIT-UI-004 -- The mode-change dialog quotes the facts and the confirm
// verb.  QA suite for TASK-005-088 (independent of the shipped
// sdrops.ui.test.ts).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// public/audit.js auModeDialogHtml(mode, author, count, nowIso):
//   next   = mode.value === "active" ? "shadow" : "active"   (anything else is shadow)
//   title  = "Switch Intent Audit to <next> mode?"
//   body   = shadow->active: "This writes to production Pipedrive. N row(s) currently
//            marked "would create" will be created on the next tick."  (N = count || 0,
//            singular at exactly 1)
//            active->shadow: "Shadow mode keeps recording findings without creating
//            Pipedrive tasks."  (count is not quoted)
//   record = "intent_audit.mode = <next> · set by <author> · <nowIso>"
//   confirm button: class au-confirm, data-mode="<next>", text "Switch to <next>"
//   cancel button : class au-cancel, text "Cancel"
//
// auditBind() .au-mode click: auModeDialogHtml(auditUi.data.mode, state.me.email,
//   auditUi.data.counts_24h.would_create || 0) -- i.e. the facts come from the
//   GET /api/audit body plus the signed-in admin.
// bindModeDialog(): confirm -> PUT /api/audit/mode {"mode": data-mode}; on 2xx the
//   dialog closes and the list reloads; on non-2xx the dialog stays and confirm is
//   re-enabled.  cancel -> closeAuditDialog(), no request.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// agents.ui.test.ts / sdrops.ui.test.ts pattern: public/app.js + public/audit.js
// share one global scope in a node:vm context; fetch never settles during load so
// boot() parks.  For the binding cases a tiny fake document builds elements from
// the HTML the SHIPPED render functions produced (class + data-* attributes), and
// fetch is swapped for a recorder.

import { vi } from "vitest";
// These state-machine tests are written on a 30-minute grace timeline; the
// production value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Call = { url: string; method: string; body: unknown };

type FakeEl = {
  sel: string;
  dataset: Record<string, string>;
  disabled: boolean;
  innerHTML: string;
  textContent: string;
  handlers: Record<string, ((ev?: unknown) => unknown)[]>;
  addEventListener(t: string, f: (ev?: unknown) => unknown): void;
  click(): Promise<void>;
};

function fakeEl(sel: string, dataset: Record<string, string> = {}): FakeEl {
  const el: FakeEl = {
    sel, dataset, disabled: false, innerHTML: "", textContent: "", handlers: {},
    addEventListener(t, f) { (el.handlers[t] ||= []).push(f); },
    async click() { await Promise.all((el.handlers.click || []).map((f) => f({}))); },
  };
  return el;
}

/** data-foo-bar="x" -> { fooBar: "x" } (DOMStringMap rules, enough for these attrs). */
function datasetOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
    out[m[1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = m[2];
  }
  return out;
}

function load() {
  const root = fakeEl("#audit-root");
  const host = fakeEl("#au-dialog");
  const cache = new Map<string, FakeEl>();
  const document = {
    querySelector(sel: string): FakeEl | null {
      if (sel === "#audit-root") return root;
      if (sel === "#au-dialog") return host;
      if (!sel.startsWith(".")) return null;
      const cls = sel.slice(1);
      for (const c of [root, host]) {
        const tag = [...c.innerHTML.matchAll(/<[a-z]+\b[^>]*>/g)].map((m) => m[0])
          .find((t) => new RegExp(`class="[^"]*\\b${cls}\\b[^"]*"`).test(t));
        if (!tag) continue;
        const key = c.sel + "|" + sel + "|" + c.innerHTML;
        if (!cache.has(key)) cache.set(key, fakeEl(sel, datasetOf(tag)));
        return cache.get(key)!;
      }
      return null;
    },
    querySelectorAll: () => [],
    addEventListener() {},
    body: {},
  };
  const calls: Call[] = [];
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document,
    window: { addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} } },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  /** Swap in a recording fetch. `respond` decides each response. */
  const record = (respond: (c: Call) => { status: number; body: unknown }) => {
    (ctx as { fetch: unknown }).fetch = (url: string, opts?: { method?: string; body?: string }) => {
      const c: Call = { url, method: opts?.method || "GET", body: opts?.body === undefined ? undefined : JSON.parse(opts.body) };
      calls.push(c);
      const r = respond(c);
      return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    };
  };
  return { run, root, host, calls, record };
}

const ADMIN = "pedro@westpeak.example";
const NOW = "2026-10-02T15:02:11Z";

/** A GET /api/audit body as src/audit.ts handleAuditList serves it. */
function auditBody(mode: "shadow" | "active" | string | null, counts: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  return {
    ok: true,
    // updated_by is a DIFFERENT admin than the one signed in: the dialog must quote
    // who is switching now (state.me), not who switched last (mode.updated_by).
    mode: mode === null ? null : { value: mode, updated_by: "ken.admin@westpeak.example", updated_at: "2026-10-01T09:00:00Z" },
    indexer: {
      cursor_day: "2026-10-02", cursor_offset: 1900, last_note_id: 991, last_add_time: "2026-10-02 14:58:00",
      last_run_at: "2026-10-02T15:00:00Z", pages_last_run: 1, caught_up: true, last_error: null,
      quota_level: "ok", quota_percent: 71, backfill: null,
    },
    counts_24h: { flagged: 14, pending: 3, exists: 4, would_create: 5, created: 0, skipped_closed: 1, skipped_stale: 1, failed: 0, ...counts },
    lanes: [{ key: "westi", label: "westi" }, { key: "unmapped", label: "Unmapped" }],
    rows: [],
    next_before: null,
    next_before_note_id: null,
    ...over,
  };
}

/** Renders the dialog straight from the render helper with a fresh vm context. */
function dialog(mode: unknown, author: unknown, count: unknown, nowIso?: unknown): string {
  const { run } = load();
  run(`state.me = { email: ${JSON.stringify(ADMIN)}, role: "admin" }`);
  run(`globalThis.__a = ${JSON.stringify([mode, author, count === undefined ? "__U__" : count, nowIso === undefined ? "__U__" : nowIso])}
       .map((v) => v === "__U__" ? undefined : v)`);
  return String(run("auModeDialogHtml(__a[0], __a[1], __a[2], __a[3])"));
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => unescape(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

function parts(html: string) {
  // Mockup B structure (F40, fix round 4): the quoted fact is the element
  // marked au-modal-what -- the warning box going active, the lede going shadow.
  const title = /<h2 class="nudge-title" id="au-mode-title">([^<]*)<\/h2>/.exec(html);
  const body = /class="[^"]*\bau-modal-what\b[^"]*">([^<]*)</.exec(html);
  const rec = /<p class="au-recorded">([^<]*)<\/p>/.exec(html);
  const confirm = /<button class="btn-primary au-confirm" data-mode="([^"]*)" type="button">([^<]*)<\/button>/.exec(html);
  const cancel = /<button class="btn-ghost au-cancel" type="button">([^<]*)<\/button>/.exec(html);
  expect(title, "dialog has an <h2> title").not.toBeNull();
  expect(body, "dialog has a body paragraph after the title").not.toBeNull();
  expect(rec, "dialog has the au-recorded line").not.toBeNull();
  expect(confirm, "dialog has exactly-shaped confirm button").not.toBeNull();
  expect(cancel, "dialog has a cancel button").not.toBeNull();
  expect(html.match(/au-confirm/g)).toHaveLength(1);
  expect(html.match(/au-cancel/g)).toHaveLength(1);
  return {
    title: unescape(title![1]), body: unescape(body![1]), recorded: unescape(rec![1]),
    confirmMode: confirm![1], confirmText: unescape(confirm![2]), cancelText: unescape(cancel![1]),
  };
}

const clean = (html: string) => {
  expect(html).not.toMatch(/NaN/);
  expect(html).not.toMatch(/undefined/);
  expect(html).not.toMatch(/\[object/);
  expect(html).not.toMatch(/\bnull\b/);
};

describe("AUD-AUDIT-UI-004 the mode-change dialog quotes the facts and the confirm verb", () => {
  it("AUD-AUDIT-UI-004 shadow -> active: title, would_create count, target mode, admin, time, and 'Switch to active' (exact copy)", () => {
    const b = auditBody("shadow", { would_create: 5 });
    const html = dialog(b.mode, ADMIN, b.counts_24h.would_create, NOW);
    clean(html);
    expect(html).toMatch(/^<div class="nudge-scrim au-scrim" data-au-close="1"><\/div><div class="nudge-modal au-modal" role="dialog" aria-modal="true" aria-labelledby="au-mode-title">/);
    const p = parts(html);
    expect(p.title).toBe("Switch Intent Audit to active mode?");
    expect(p.body).toBe('This writes to production Pipedrive. 5 rows currently marked "would create" will be created on the next tick.');
    expect(p.recorded).toBe(`intent_audit.mode = active · set by ${ADMIN} · ${NOW}`);
    expect(p.confirmMode).toBe("active");
    expect(p.confirmText).toBe("Switch to active");
    expect(p.cancelText).toBe("Cancel");
    // Task names, assignee and due date (spec §5.8 / mockup B) are quoted.
    expect(text(html)).toContain("From the next cron tick, every flagged inbound reply that still has no matching Pipedrive task (Call to Book, Lead Gave Availability, or any call) after 2 hours gets one created: Call to Book or Lead Gave Availability - Book ASAP , assigned to Kip Carlson (10000121), due today.");
    expect(text(html)).toContain("Mode change");
    expect(text(html)).toContain("Records as");
    expect(text(html)).toContain("Shadow rows stay in the history as “would create”");
    expect(html).toMatch(/<div class="nudge-warn"><span class="nudge-warn-ico">!<\/span><span class="au-modal-what">This writes to production Pipedrive\./);
  });

  it("AUD-AUDIT-UI-004 the quoted count equals counts_24h.would_create for many bodies (not pending/flagged/created)", () => {
    for (const n of [2, 5, 17, 1234]) {
      const b = auditBody("shadow", { would_create: n, pending: n + 1, flagged: n + 7, created: n + 3 });
      const p = parts(dialog(b.mode, ADMIN, b.counts_24h.would_create, NOW));
      expect(p.body).toBe(`This writes to production Pipedrive. ${n} rows currently marked "would create" will be created on the next tick.`);
    }
  });

  it("AUD-AUDIT-UI-004 singular at exactly 1 row, plural at 0 and 2", () => {
    expect(parts(dialog({ value: "shadow" }, ADMIN, 1, NOW)).body)
      .toBe('This writes to production Pipedrive. 1 row currently marked "would create" will be created on the next tick.');
    expect(parts(dialog({ value: "shadow" }, ADMIN, 0, NOW)).body)
      .toBe('This writes to production Pipedrive. 0 rows currently marked "would create" will be created on the next tick.');
    expect(parts(dialog({ value: "shadow" }, ADMIN, 2, NOW)).body)
      .toBe('This writes to production Pipedrive. 2 rows currently marked "would create" will be created on the next tick.');
  });

  it("AUD-AUDIT-UI-004 active -> shadow: title, shadow body, target mode, admin, and 'Switch to shadow' (exact copy)", () => {
    const b = auditBody("active", { would_create: 0, created: 9 });
    const html = dialog(b.mode, ADMIN, b.counts_24h.would_create, NOW);
    clean(html);
    const p = parts(html);
    expect(p.title).toBe("Switch Intent Audit to shadow mode?");
    expect(p.body).toBe("Shadow mode keeps recording findings without creating Pipedrive tasks.");
    expect(p.recorded).toBe(`intent_audit.mode = shadow · set by ${ADMIN} · ${NOW}`);
    expect(p.confirmMode).toBe("shadow");
    expect(p.confirmText).toBe("Switch to shadow");
    expect(p.cancelText).toBe("Cancel");
    // No production-write warning and no task paragraph when going to shadow (F40 / 088 O1).
    expect(html).not.toContain("writes to production");
    expect(html).not.toContain("nudge-warn");
    expect(html).not.toContain("Call to Book");
    expect(html).not.toContain("Switch to active");
  });

  it("AUD-AUDIT-UI-004 zero / null / undefined / NaN counts render as 0, never NaN/undefined/null", () => {
    for (const c of [0, null, undefined, Number.NaN]) {
      const { run } = load();
      run(`state.me = { email: ${JSON.stringify(ADMIN)}, role: "admin" }`);
      const html = String(run(`auModeDialogHtml({ value: "shadow" }, ${JSON.stringify(ADMIN)}, ${String(c)}, ${JSON.stringify(NOW)})`));
      clean(html);
      expect(parts(html).body).toBe('This writes to production Pipedrive. 0 rows currently marked "would create" will be created on the next tick.');
    }
  });

  it("AUD-AUDIT-UI-004 missing author falls back to the signed-in admin; missing time is a real ISO timestamp", () => {
    for (const a of [null, undefined, ""]) {
      const { run } = load();
      run(`state.me = { email: ${JSON.stringify(ADMIN)}, role: "admin" }`);
      const html = String(run(`auModeDialogHtml({ value: "shadow" }, ${a === undefined ? "undefined" : JSON.stringify(a)}, 3)`));
      clean(html);
      const rec = parts(html).recorded;
      const m = /^intent_audit\.mode = active · set by (.+) · (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/.exec(rec);
      expect(m, `recorded line shape: ${rec}`).not.toBeNull();
      expect(m![1]).toBe(ADMIN);
      expect(Math.abs(Date.parse(m![2]) - Date.now())).toBeLessThan(60_000);
    }
  });

  it("AUD-AUDIT-UI-004 null / missing / unknown mode is treated as shadow (offers 'Switch to active', fail-safe §5.1)", () => {
    for (const m of [null, undefined, {}, { value: null }, { value: "banana" }, { value: "ACTIVE" }]) {
      const html = dialog(m, ADMIN, 2, NOW);
      clean(html);
      const p = parts(html);
      expect(p.confirmMode).toBe("active");
      expect(p.confirmText).toBe("Switch to active");
      expect(p.title).toBe("Switch Intent Audit to active mode?");
    }
  });

  it("AUD-AUDIT-UI-004 hostile author / time / count are escaped; data-mode can only be shadow|active", () => {
    const evil = `<img src=x onerror=alert(1)>"'&`;
    const html = dialog({ value: `active" onclick="x` }, evil, `<b>5</b>`, `</p><script>alert(2)</script>`);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>5</b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    expect(html).toContain("&lt;/p&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;5&lt;/b&gt; rows");
    const p = parts(html);
    expect(p.confirmMode).toBe("active"); // hostile mode.value is not "active" -> shadow -> next active
    expect(p.recorded).toBe(`intent_audit.mode = active · set by ${evil} · </p><script>alert(2)</script>`);
    // Exactly the expected tags, nothing injected.
    const tags = [...html.matchAll(/<([a-z0-9]+)\b/g)].map((m) => m[1]);
    // Mockup B (F40): scrim, card, eyebrow, title, lead, warning box, reassurance, RECORDS AS, actions.
    expect(tags).toEqual(["div", "div", "div", "h2", "p", "strong", "strong", "div", "span", "span", "p", "div", "div", "p", "div", "button", "button"]);
    // Going to shadow: no lead, no warning, no reassurance.
    const tagsActive = [...dialog({ value: "active" }, evil, 0, NOW).matchAll(/<([a-z0-9]+)\b/g)].map((m) => m[1]);
    expect(tagsActive).toEqual(["div", "div", "div", "h2", "p", "div", "div", "p", "div", "button", "button"]);
  });
});

describe("AUD-AUDIT-UI-004 the dialog wired through the page: facts from GET /api/audit, confirm posts the mode, cancel posts nothing", () => {
  function mount(body: ReturnType<typeof auditBody>) {
    const h = load();
    h.run(`state.me = { email: ${JSON.stringify(ADMIN)}, role: "admin" }; state.mounted = "audit"`);
    h.run(`auditUi.data = ${JSON.stringify(body)}`);
    h.root.innerHTML = String(h.run("auditPageHtml(auditUi.data)"));
    h.run("auditBind()");
    return h;
  }
  const modeBtn = (h: ReturnType<typeof load>) => {
    const b = h.run(`$(".au-mode")`) as FakeEl | null;
    expect(b, "page renders an .au-mode button").not.toBeNull();
    return b!;
  };

  it("AUD-AUDIT-UI-004 shadow page: banner button opens the dialog quoting counts_24h.would_create and the signed-in admin; Cancel posts nothing and closes", async () => {
    const h = mount(auditBody("shadow", { would_create: 7, pending: 3 }));
    expect(h.root.innerHTML).toContain(">Switch to active…</button>");
    h.record(() => { throw new Error("no request may be made"); });
    await modeBtn(h).click();
    expect(h.run("auditUi.dialog")).toBe(true);
    clean(h.host.innerHTML);
    const p = parts(h.host.innerHTML);
    expect(p.body).toBe('This writes to production Pipedrive. 7 rows currently marked "would create" will be created on the next tick.');
    expect(p.recorded).toMatch(new RegExp(`^intent_audit\\.mode = active · set by ${ADMIN.replace(/\./g, "\\.")} · \\d{4}-\\d{2}-\\d{2}T`));
    expect(p.confirmText).toBe("Switch to active");
    expect(h.host.innerHTML).not.toContain("ken.admin@westpeak.example");

    const cancel = h.run(`$(".au-cancel")`) as FakeEl;
    expect(cancel).not.toBeNull();
    await cancel.click();
    expect(h.calls).toEqual([]);
    expect(h.host.innerHTML).toBe("");
    expect(h.run("auditUi.dialog")).toBe(false);

    // Recovery: reopen -> confirm works (CSR-005).
    h.record((c) => c.method === "PUT"
      ? { status: 200, body: { ok: true, mode: { value: "active", updated_by: ADMIN, updated_at: NOW }, rows_reopened: 7 } }
      : { status: 200, body: auditBody("active", { would_create: 0 }) });
    await modeBtn(h).click();
    const confirm = h.run(`$(".au-confirm")`) as FakeEl;
    await confirm.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.calls[0]).toEqual({ url: "/api/audit/mode", method: "PUT", body: { mode: "active" } });
    expect(h.calls.filter((c) => c.method !== "GET")).toHaveLength(1);
    expect(h.calls.slice(1).every((c) => c.method === "GET" && c.url.startsWith("/api/audit?"))).toBe(true);
    expect(h.host.innerHTML).toBe("");
    expect(h.run("auditUi.dialog")).toBe(false);
  });

  it("AUD-AUDIT-UI-004 F45 the dialog quotes counts_24h.reopen_eligible, not would_create, when the server sends it", async () => {
    for (const [counts, want] of [
      [{ would_create: 50, reopen_eligible: 13 }, 13],
      [{ would_create: 50, reopen_eligible: 0 }, 0],
      [{ would_create: 4, reopen_eligible: null }, 4],
      [{ would_create: 4 }, 4],
    ] as Array<[Record<string, unknown>, number]>) {
      const h = mount(auditBody("shadow", counts as Record<string, number>));
      h.record(() => { throw new Error("no request"); });
      await modeBtn(h).click();
      clean(h.host.innerHTML);
      expect(parts(h.host.innerHTML).body, JSON.stringify(counts)).toBe(`This writes to production Pipedrive. ${want} row${want === 1 ? "" : "s"} currently marked "would create" will be created on the next tick.`);
    }
  });

  it("AUD-AUDIT-UI-004 F45 a body without counts_24h opens the dialog with 0, no throw", async () => {
    const b: Record<string, unknown> = auditBody("shadow", {});
    delete b.counts_24h;
    const h = mount(b as ReturnType<typeof auditBody>);
    h.record(() => { throw new Error("no request"); });
    await modeBtn(h).click();
    expect(parts(h.host.innerHTML).body).toContain(" 0 rows ");
  });

  it("AUD-AUDIT-UI-004 zero would_create in the body quotes 0 rows through the binding", async () => {
    const h = mount(auditBody("shadow", { would_create: 0 }));
    h.record(() => { throw new Error("no request"); });
    await modeBtn(h).click();
    clean(h.host.innerHTML);
    expect(parts(h.host.innerHTML).body).toBe('This writes to production Pipedrive. 0 rows currently marked "would create" will be created on the next tick.');
  });

  it("AUD-AUDIT-UI-004 active page: 'Switch to shadow' dialog; confirm posts {mode:'shadow'}; cancel posts nothing", async () => {
    const h = mount(auditBody("active", { would_create: 4 }));
    expect(h.root.innerHTML).toContain(">Switch to shadow</button>");
    h.record(() => { throw new Error("no request"); });
    await modeBtn(h).click();
    const p = parts(h.host.innerHTML);
    expect(p.title).toBe("Switch Intent Audit to shadow mode?");
    expect(p.confirmText).toBe("Switch to shadow");
    expect(p.confirmMode).toBe("shadow");
    expect(p.recorded).toMatch(new RegExp(`^intent_audit\\.mode = shadow · set by ${ADMIN.replace(/\./g, "\\.")} · \\d{4}-\\d{2}-\\d{2}T`));
    expect(h.host.innerHTML).not.toContain("ken.admin@westpeak.example");
    await (h.run(`$(".au-cancel")`) as FakeEl).click();
    expect(h.calls).toEqual([]);

    h.record((c) => c.method === "PUT"
      ? { status: 200, body: { ok: true, mode: { value: "shadow", updated_by: ADMIN, updated_at: NOW } } }
      : { status: 200, body: auditBody("shadow") });
    await modeBtn(h).click();
    await (h.run(`$(".au-confirm")`) as FakeEl).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.calls[0]).toEqual({ url: "/api/audit/mode", method: "PUT", body: { mode: "shadow" } });
    expect(h.calls.filter((c) => c.method !== "GET")).toHaveLength(1);
  });

  it("AUD-AUDIT-UI-004 a failed PUT keeps the dialog open and re-enables confirm; retry posts once more", async () => {
    const h = mount(auditBody("shadow", { would_create: 2 }));
    h.record(() => ({ status: 500, body: { ok: false, error: "audit_unavailable" } }));
    await modeBtn(h).click();
    const html = h.host.innerHTML;
    const confirm = h.run(`$(".au-confirm")`) as FakeEl;
    await confirm.click();
    expect(h.calls).toEqual([{ url: "/api/audit/mode", method: "PUT", body: { mode: "active" } }]);
    // F44 (fix round 4): the same dialog, now saying why nothing changed.
    expect(h.host.innerHTML).toContain('<p class="au-dialog-error" role="alert">The mode was not changed: audit_unavailable.</p>');
    expect(html).not.toContain("au-dialog-error");
    expect(h.run("auditUi.dialog")).toBe(true);
    expect(confirm.disabled).toBe(false);
    await confirm.click();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]).toEqual({ url: "/api/audit/mode", method: "PUT", body: { mode: "active" } });
  });
});
