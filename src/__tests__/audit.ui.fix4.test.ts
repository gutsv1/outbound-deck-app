// Fix round 4 -- Intent Audit client behaviours that the QA
// suites did not cover: the mode dialog's keyboard / scrim / focus contract
// (F40, mockup B) and the page-level copy fixes (F27, F34, F36, F42).
// node:vm, string-builder renders, a tiny fake DOM; no browser.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type El = {
  sel: string; disabled: boolean; dataset: Record<string, string>; innerHTML: string;
  handlers: Array<() => unknown>; focus: () => void;
  addEventListener: (type: string, fn: () => unknown) => void;
};

function load() {
  const keys: Array<(ev: unknown) => void> = [];
  const doc: Record<string, unknown> = { activeElement: null };
  const make = (sel: string, dataset: Record<string, string> = {}): El => {
    const e: El = {
      sel, disabled: false, dataset, innerHTML: "", handlers: [],
      focus() { doc.activeElement = e; },
      addEventListener(type, fn) { if (type === "click") e.handlers.push(fn); },
    };
    return e;
  };
  const host = make("#au-dialog");
  const opener = make(".au-mode");
  const els: Record<string, El> = {};
  const inDialog = (sel: string) => {
    const cls = sel.slice(1);
    if (!host.innerHTML.includes(cls)) return null;
    if (!els[sel]) els[sel] = make(sel, sel === ".au-confirm" ? { mode: /data-mode="(\w+)"/.exec(host.innerHTML)![1] } : {});
    return els[sel];
  };
  Object.assign(doc, {
    querySelector: (sel: string) => sel === "#au-dialog" ? host : sel === ".au-mode" ? opener : [".au-cancel", ".au-confirm", ".au-scrim"].includes(sel) ? inDialog(sel) : null,
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (ev: unknown) => void) => { if (type === "keydown") keys.push(fn); },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => { const i = keys.indexOf(fn); if (type === "keydown" && i >= 0) keys.splice(i, 1); },
    body: {},
  });
  const ctx = vm.createContext({
    console, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    fetch: () => new Promise(() => {}),
    document: doc,
    window: { addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test" } },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }; state.mounted = "audit"`);
  run(`auditUi.data = { ok: true, mode: { value: "shadow" }, indexer: {}, counts_24h: { would_create: 3, reopen_eligible: 2 }, lanes: [], rows: [] }`);
  const reset = () => { for (const k of Object.keys(els)) delete els[k]; };
  const key = (k: string, shiftKey = false) => {
    let prevented = false;
    for (const fn of keys.slice()) fn({ key: k, shiftKey, preventDefault() { prevented = true; } });
    return prevented;
  };
  const open = () => { reset(); run("openAuditDialog()"); };
  return { run, host, opener, els, keys, key, open, doc, focused: () => doc.activeElement as El | null };
}

describe("F40 mode dialog: scrim, Escape, focus in/out (mockup B, agents.js pattern)", () => {
  // Fix round 5 (F69) changed this on purpose: the dialog opened on the
  // destructive "Switch to active"; it now opens on Cancel.
  it("F40/F69 opening moves focus to Cancel (never the switch) and binds one keydown listener", () => {
    const t = load();
    t.open();
    expect(t.run("auditUi.dialog")).toBe(true);
    expect(t.host.innerHTML).toContain("nudge-scrim au-scrim");
    expect(t.focused()?.sel).toBe(".au-cancel");
    expect(t.keys).toHaveLength(1);
    expect(t.host.innerHTML).toContain(" 2 rows currently marked");
  });

  it("F40 Escape closes without a request, unbinds, and returns focus to 'Switch to active…'", () => {
    const t = load();
    t.open();
    t.key("Escape");
    expect(t.run("auditUi.dialog")).toBe(false);
    expect(t.host.innerHTML).toBe("");
    expect(t.keys).toHaveLength(0);
    expect(t.focused()?.sel).toBe(".au-mode");
  });

  it("F40 a click on the scrim closes the dialog", () => {
    const t = load();
    t.open();
    for (const h of t.els[".au-scrim"].handlers) h();
    expect(t.run("auditUi.dialog")).toBe(false);
    expect(t.host.innerHTML).toBe("");
  });

  // Fix round 5 (F69): focus that escaped is now pulled back to Cancel, not
  // to the confirm button. The wrap moves are unchanged.
  it("F40/F69 Tab stays inside the dialog: confirm -> Cancel, Shift+Tab Cancel -> confirm, focus outside is pulled back to Cancel", () => {
    const t = load();
    t.open();
    t.els[".au-confirm"].focus();
    expect(t.key("Tab")).toBe(true);
    expect(t.focused()?.sel).toBe(".au-cancel");
    expect(t.key("Tab", true)).toBe(true);
    expect(t.focused()?.sel).toBe(".au-confirm");
    t.doc.activeElement = t.opener;
    expect(t.key("Tab")).toBe(true);
    expect(t.focused()?.sel).toBe(".au-cancel");
    t.els[".au-confirm"].focus();
    // confirm -> Cancel backwards is the browser's own move inside the card.
    expect(t.key("Tab", true)).toBe(false);
  });

  // Fix round 5 (F74): the page behind the dialog is scroll-locked while it
  // is open and released on every close path.
  it("F74 body.dialog-open while open; released by Escape, Cancel, scrim", () => {
    for (const close of ["Escape", ".au-cancel", ".au-scrim"]) {
      const t = load();
      const locks = new Set<string>();
      t.doc.body = { classList: { toggle: (c: string, on: boolean) => { if (on) locks.add(c); else locks.delete(c); } } };
      t.open();
      expect(locks.has("dialog-open"), close).toBe(true);
      if (close === "Escape") t.key("Escape");
      else for (const h of t.els[close].handlers) h();
      expect(locks.has("dialog-open"), close).toBe(false);
    }
  });

  it("F40 remounting /audit with the dialog open unbinds the Escape handler (no stacking across visits)", () => {
    const t = load();
    t.open();
    t.run(`renderShell = function () {}; loadAudit = function () {}; viewAudit()`);
    expect(t.keys).toHaveLength(0);
    expect(t.run("auditUi.dialog")).toBe(false);
  });
});

describe("F27 verbatim is cut by code points, not UTF-16 units", () => {
  it("F27 a 300-code-point emoji verbatim renders whole, with no lone surrogate", () => {
    const t = load();
    const v = "😀".repeat(300);
    const html = String(t.run(`auRowsHtml([{ deal_id: 1, intent: "PHONE_REQUEST", verbatim: ${JSON.stringify(v)}, action: "pending" }])`));
    const cell = /<td class="au-verbatim">([\s\S]*?)<\/td>/.exec(html)![1];
    expect(Array.from(cell.replace(/[“”"]/g, ""))).toHaveLength(300);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cell)).toBe(false);
  });
  it("F27 longer input is still capped at 300 code points; escaping kept", () => {
    const t = load();
    const v = "<b>" + "é".repeat(400);
    const cell = /<td class="au-verbatim">([\s\S]*?)<\/td>/.exec(String(t.run(`auRowsHtml([{ deal_id: 1, verbatim: ${JSON.stringify(v)}, action: "pending" }])`)))![1];
    expect(cell).toContain("&lt;b&gt;");
    expect(Array.from(cell.replace(/&lt;b&gt;/, "<b>").replace(/[“”"]/g, ""))).toHaveLength(300);
  });
});

describe("F41 formatUtc: 'YYYY-MM-DD HH:MMZ' in every zone", () => {
  it("F41 ISO with Z / ms, Pipedrive's zone-less stamp (read as UTC), invalid -> null", () => {
    const t = load();
    const f = (v: unknown) => t.run(`formatUtc(${JSON.stringify(v)})`);
    expect(f("2026-10-01T06:12:00Z")).toBe("2026-10-01 06:12Z");
    expect(f("2026-10-01T06:12:59.999Z")).toBe("2026-10-01 06:12Z");
    expect(f("2026-10-02 14:58:00")).toBe("2026-10-02 14:58Z");
    expect(f("2026-10-02T14:58")).toBe("2026-10-02 14:58Z");
    expect(f("2026-10-02T07:58:00-07:00")).toBe("2026-10-02 14:58Z");
    for (const bad of [null, "", "garbage", undefined]) expect(f(bad)).toBeNull();
  });
  it("F41 the Audit 'Switched by … at' stamp is UTC", () => {
    const t = load();
    const html = String(t.run(`auBannerHtml({ value: "active", updated_by: "a@b.c", updated_at: "2026-10-01T06:12:00Z" }, {})`));
    expect(html).toContain("Switched by a@b.c at 2026-10-01 06:12Z.");
  });
});

describe("F35 / F38 layout hooks", () => {
  it("F35 the rows table sits in a horizontal scroller (.table-scroll has overflow-x:auto)", () => {
    const t = load();
    const html = String(t.run(`auRowsHtml([{ deal_id: 1, action: "pending" }])`));
    expect(html.startsWith('<div class="table-scroll au-scroll"><table class="tbl au-table">')).toBe(true);
    expect(html.endsWith("</table></div>")).toBe(true);
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
    expect(css).toContain(".table-scroll { overflow-x: auto; }");
  });
  it("F38 .sr-only is defined, so the Intent / Action select labels are visually hidden", () => {
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.sr-only \{ position:absolute; width:1px; height:1px;[^}]*clip:rect\(0,0,0,0\)/);
    const t = load();
    expect(String(t.run(`auChipsHtml([], {})`))).toContain('<span class="sr-only">Intent</span>');
  });
});

describe("Audit footer / banner guards (089/090 observations)", () => {
  const page = (t: ReturnType<typeof load>, body: Record<string, unknown>) =>
    String(t.run(`auditPageHtml(${JSON.stringify({ ok: true, mode: { value: "shadow" }, indexer: {}, lanes: [], next_before: null, ...body })})`));
  const foot = (html: string) => /<div class="au-footer">([^<]*)/.exec(html)![1];
  it("footer quotes 'of M' only unfiltered and when M covers the rows on screen", () => {
    const t = load();
    const rows = Array.from({ length: 50 }, (_, i) => ({ deal_id: i + 1, action: "pending" }));
    expect(foot(page(t, { rows, counts_24h: { flagged: 1234 } }))).toBe("Showing 50 of 1,234 · newest first");
    expect(foot(page(t, { rows, counts_24h: { flagged: 9 } }))).toBe("Showing 50 · newest first");
    t.run(`auditUi.filters = { lane: "westi", intent: "", action: "", deal_id: "" }`);
    expect(foot(page(t, { rows, counts_24h: { flagged: 1234 } }))).toBe("Showing 50 · newest first");
  });
  it("'catching up' only after a first run; a null notes_scanned never renders 'null'", () => {
    const t = load();
    const banner = (idx: Record<string, unknown>) => String(t.run(`auBannerHtml({ value: "shadow" }, ${JSON.stringify(idx)})`));
    expect(banner({ caught_up: false, last_run_at: null })).not.toContain("catching up");
    expect(banner({ caught_up: false, last_run_at: "2026-10-06T18:00:00Z" })).toContain("catching up");
    expect(banner({ notes_scanned: null })).not.toMatch(/null|NaN/);
    expect(banner({ notes_scanned: 1400 })).toContain("1,400 new notes scanned");
  });
});

describe("F36 Intent Audit copy / format parity with mockup A", () => {
  it("F36 pills, intent pill, header, title-case action options, thousands separators", () => {
    const t = load();
    const rows = String(t.run(`auRowsHtml([{ deal_id: 1, intent: "PHONE_REQUEST", action: "exists", existing_activity_id: 9 }, { deal_id: 2, intent: "AVAILABILITY", action: "skipped_closed" }])`));
    expect(rows).toContain('<span class="pill pill-ready">Task existed</span>');
    expect(rows).toContain('<span class="pill pill-muted">Skipped · deal closed</span>');
    expect(rows).toContain('<span class="pill au-intent au-intent-phone">Phone request</span>');
    expect(rows).toContain('<span class="pill au-intent au-intent-avail">Availability</span>');
    expect(rows).toContain("<th>VERBATIM (FIRST 300 CHARS)</th>");
    const chips = String(t.run(`auChipsHtml([], {})`));
    expect(chips).toContain('<option value="exists">Task existed</option>');
    expect(chips).toContain('<option value="skipped_stale">Skipped · stale</option>');
    expect(String(t.run(`auTilesHtml({ flagged: 1900, exists: 0, would_create: 12345, pending: 1 }, { value: "shadow" })`))).toContain("<b>1,900</b>");
    const banner = String(t.run(`auBannerHtml({ value: "shadow" }, { cursor_offset: 1900 })`));
    expect(banner).toContain("Shadow mode: every flagged reply");
    expect(banner).toContain("@ offset 1,900");
  });
  it("F36 (091 latent) a prototype-key action is an unknown action, not 'pill undefined'", () => {
    const t = load();
    for (const a of ["toString", "constructor", "__proto__"]) {
      const html = String(t.run(`auditAction(${JSON.stringify(a)})`));
      expect(html).toBe(`<span class="pill pill-muted">${a}</span>`);
    }
  });
});
