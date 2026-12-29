// Fix round 5 -- confirm-dialog safety on Fleet Directives.
// F72a: the dialog opens on Cancel (a stray Enter must not post to the
// production orchestrators), Tab stays on Cancel <-> Send, and every close
// path hands focus back to "Review and send…" instead of <body>.
// node:vm, string-builder renders, a tiny fake DOM; no browser.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type El = { sel: string; disabled: boolean; focus: () => void; innerHTML: string; textContent?: string; setAttribute?: () => void };
type Ev = { key?: string; shiftKey?: boolean; target?: unknown; preventDefault: () => void };

const LIMITS = { cooldown_minutes: 10, daily_cap: 20, sent_today: 3, max_bytes: 4096 };
const target = (lane: string, over: Record<string, unknown> = {}) => ({
  lane, label: lane, agent: { id: `agent-${lane}`, name: lane, status: "running" },
  session: { id: `sess-${lane}`, updated_at: new Date().toISOString() },
  available: true, blocked: null, cooldown_minutes: null, last: null, ...over,
});

function load() {
  const doc: Record<string, unknown> = { activeElement: null };
  const locks = new Set<string>();
  const keys: Array<(ev: Ev) => void> = [];
  const clicks: Array<(ev: Ev) => void> = [];
  const make = (sel: string): El => {
    const e: El = { sel, disabled: false, innerHTML: "", setAttribute() {}, focus() { if (!e.disabled) doc.activeElement = e; } };
    return e;
  };
  const host = Object.assign(make("#dir-dialog"), { addEventListener: (_: string, fn: (ev: Ev) => void) => clicks.push(fn) });
  const review = make("#dir-review");
  const cancel = make(".dir-cancel");
  const send = make("[data-dir-send]");
  const inDialog = (e: El, needle: string) => {
    if (!host.innerHTML.includes(needle)) return null;
    if (e === send) e.disabled = /data-dir-send="1" disabled/.test(host.innerHTML);
    return e;
  };
  Object.assign(doc, {
    querySelector: (sel: string) => ({
      "#dir-dialog": host, "#dir-review": review, "#dir-root": { addEventListener() {} },
      ".dir-cancel": inDialog(cancel, "dir-cancel"), "[data-dir-send]": inDialog(send, "data-dir-send"),
    } as Record<string, unknown>)[sel] ?? null,
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (ev: Ev) => void) => { if (type === "keydown") keys.push(fn); },
    body: { classList: { toggle: (c: string, on: boolean) => { if (on) locks.add(c); else locks.delete(c); } } },
  });
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder,
    fetch: () => new Promise(() => {}),
    document: doc,
    window: { addEventListener() {}, location: { pathname: "/directives", search: "" } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }; state.mounted = "directives"`);
  const open = (targets = [target("westi"), target("bry")]) => {
    run(`dirUi.data = ${JSON.stringify({ ok: true, snapshot: { age_minutes: 2, stale: false, configured: true }, limits: LIMITS, targets, history: [] })}`);
    run(`dirUi.draft = "Stop booking on Fridays."; dirUi.all = true; dirUi.lanes = []; dirUi.busy = false`);
    review.focus();
    run("dirBind(); openDirConfirm()");
  };
  const key = (k: string, shiftKey = false) => {
    let prevented = false;
    for (const fn of keys) fn({ key: k, shiftKey, preventDefault() { prevented = true; } });
    return prevented;
  };
  // A click inside #dir-dialog, delegated like the real one: closest(sel)
  // answers for the attribute the clicked element carries.
  const click = (attr: string) => {
    for (const fn of clicks) fn({ target: { closest: (sel: string) => (sel === `[${attr}]` ? {} : null) }, preventDefault() {} });
  };
  return { run, host, review, cancel, send, open, key, click, focused: () => doc.activeElement as El | null, doc, locked: () => locks.has("dialog-open") };
}

describe("F72a Directives confirm dialog: focus opens on Cancel", () => {
  it("F72a opening focuses Cancel, never 'Send to N agents'", () => {
    const t = load();
    t.open();
    expect(t.run("dirUi.dialog")).toBe(true);
    expect(t.host.innerHTML).toContain('class="btn-ghost dir-cancel"');
    expect(t.focused()?.sel).toBe(".dir-cancel");
  });

  it("F72a Tab wraps Send -> Cancel, Shift+Tab Cancel -> Send; escaped focus returns to Cancel", () => {
    const t = load();
    t.open();
    expect(t.key("Tab")).toBe(false); // Cancel -> Send is the browser's own move
    t.send.focus();
    expect(t.key("Tab")).toBe(true);
    expect(t.focused()?.sel).toBe(".dir-cancel");
    expect(t.key("Tab", true)).toBe(true);
    expect(t.focused()?.sel).toBe("[data-dir-send]");
    t.doc.activeElement = null;
    expect(t.key("Tab", true)).toBe(true);
    expect(t.focused()?.sel).toBe(".dir-cancel");
  });

  it("F72a with no agent available the disabled Send is not a stop: Tab stays on Cancel", () => {
    const t = load();
    t.open([target("westi", { available: false, blocked: "cooldown", session: null })]);
    t.run("openDirConfirm()");
    // dirCanReview refuses with nothing sendable, so force the dialog the
    // way a target going blocked between review and confirm would leave it.
    t.run(`dirUi.dialog = true; $("#dir-dialog").innerHTML = dirConfirmHtml("x", [{ name: "westi", blocked: true, reason: "cooldown" }], 1)`);
    t.cancel.focus();
    expect(t.key("Tab")).toBe(true);
    expect(t.focused()?.sel).toBe(".dir-cancel");
  });
});

describe("F72a every close path returns focus to 'Review and send…'", () => {
  for (const [name, act] of [
    ["Escape", (t: ReturnType<typeof load>) => t.key("Escape")],
    ["Cancel / scrim (data-dir-close)", (t: ReturnType<typeof load>) => t.click("data-dir-close")],
    ["Send (dialog closes before the POST)", (t: ReturnType<typeof load>) => t.click("data-dir-send")],
  ] as const) {
    it(`F72a ${name}`, () => {
      const t = load();
      t.open();
      act(t);
      expect(t.run("dirUi.dialog")).toBe(false);
      expect(t.host.innerHTML).toBe("");
      expect(t.focused()?.sel).toBe("#dir-review");
    });
  }

  it("F72a after the send settles: focus returns to the repainted button, or to the draft when cooldown disabled it", async () => {
    for (const disabled of [false, true]) {
      const t = load();
      const body = { sel: "#dir-body", focus() { t.doc.activeElement = body; } };
      const q = t.doc.querySelector as (s: string) => unknown;
      t.doc.querySelector = (s: string) => (s === "#dir-body" ? body : q(s));
      t.open();
      t.run(`api = async () => ({ json: async () => ({ ok: true, recorded: 2, directive_id: 1 }) })`);
      t.review.disabled = false;
      const loaded = () => { t.review.disabled = disabled; };
      t.run("loadDirectives = async () => { __loaded() }".replace("__loaded", "globalThis.__loaded"));
      (t.run("globalThis") as Record<string, unknown>).__loaded = loaded;
      await t.run("sendDirective()");
      expect(t.focused()?.sel, `disabled=${disabled}`).toBe(disabled ? "#dir-body" : "#dir-review");
    }
  });

  it("F72a a close with no dialog open does not steal focus", () => {
    const t = load();
    t.doc.activeElement = null;
    t.run("closeDirConfirm()");
    expect(t.focused()).toBe(null);
  });
});

const css = () => fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");

describe("F68 dialog buttons size to their label, bottom-right (mockups B and F)", () => {
  it("F68 .btn-primary inside .nudge-acts is width:auto; the row stays right-aligned", () => {
    expect(css()).toMatch(/\.nudge-acts \.btn-primary \{[^}]*width: auto;/);
    expect(css()).toMatch(/\.nudge-acts \{[^}]*justify-content: flex-end;/);
  });
  it("F68 the Directives confirm puts Cancel then the primary in one .nudge-acts row", () => {
    const t = load();
    t.open();
    expect(t.host.innerHTML).toMatch(/<div class="nudge-acts"><button class="btn-ghost dir-cancel"[^>]*>Cancel<\/button><button class="btn-primary"/);
  });
});

describe("F74 the page behind an open dialog does not scroll", () => {
  it("F74 body.dialog-open is the lock; html stays overflow:visible so it holds the viewport", () => {
    expect(css()).toMatch(/body\.dialog-open \{ overflow: hidden; \}/);
  });
  for (const [name, act] of [
    ["Escape", (t: ReturnType<typeof load>) => t.key("Escape")],
    ["Cancel / scrim", (t: ReturnType<typeof load>) => t.click("data-dir-close")],
    ["Send", (t: ReturnType<typeof load>) => t.click("data-dir-send")],
  ] as const) {
    it(`F74 Directives: locked while open, released on ${name}`, () => {
      const t = load();
      t.open();
      expect(t.locked()).toBe(true);
      act(t);
      expect(t.locked()).toBe(false);
    });
  }
  it("F74 renderShell releases the lock (a dialog never survives a route change)", () => {
    const src = fs.readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(/function renderShell\([^)]*\) \{\n  dialogScrollLock\(false\);/.test(src)).toBe(true);
  });
  it("F74 every .nudge-scrim dialog takes and releases the lock (audit, directives, agents)", () => {
    for (const f of ["audit.js", "directives.js", "agents.js"]) {
      const src = fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
      expect(src, f).toContain("dialogScrollLock(true)");
      expect(src, f).toContain("dialogScrollLock(false)");
    }
  });
});

describe("F71 selected Directives cards and the master row are tinted (mockup E)", () => {
  it("F71 one rule: .is-on cards and the all-row get --accent-wash and a 1px blue edge", () => {
    expect(css()).toMatch(/\.dir-target\.is-on, \.dir-target-all\.is-on \{ background: var\(--accent-wash\); box-shadow: inset 0 0 0 1px #8caff6; \}/);
  });
  it("F71 .is-on marks chosen open rows only -- never a blocked one, even under 'all'", () => {
    const t = load();
    const ts = [target("westi"), target("bry"), target("plqi", { available: false, blocked: "no_orchestrator_session", session: null })];
    const rowClass = (html: string, lane: string) => new RegExp(`<label class="([^"]*)" data-dir-row="${lane}"`).exec(html)![1];
    const all = String(t.run(`dirTargetsHtml(${JSON.stringify(ts)}, { all: true, lanes: [] })`));
    expect(rowClass(all, "westi")).toContain("is-on");
    expect(rowClass(all, "plqi")).not.toContain("is-on");
    expect(all).toContain('class="dir-target dir-target-all is-on"');
    const one = String(t.run(`dirTargetsHtml(${JSON.stringify(ts)}, { all: false, lanes: ["bry"] })`));
    expect(rowClass(one, "bry")).toContain("is-on");
    expect(rowClass(one, "westi")).not.toContain("is-on");
    expect(one).not.toContain("dir-target-all is-on");
  });
});

describe("F72b Directives confirm copy and width per mockup F", () => {
  const html = (agents: unknown[]) => String(load().run(`dirConfirmHtml("x", ${JSON.stringify(agents)}, 1)`));
  it("F72b one regular-weight paragraph: names, then the recorded-with-your-email sentence", () => {
    const h = html([{ name: "Westi" }, { name: "Bry" }]);
    expect(h).toContain('<p class="nudge-what dir-confirm-what">It is posted as a message into each agent’s orchestrator session: <strong>Westi, Bry</strong>. Each delivery is recorded with your email; a failed delivery does not start that agent’s cooldown.</p>');
    expect(h).not.toContain("nudge-lede");
    expect(h.split("<p ")).toHaveLength(2);
  });
  it("F72b singular question and skipped agents stay in the same paragraph", () => {
    const h = html([{ name: "Westi" }, { name: "Plqi", blocked: true, reason: "cooldown" }]);
    expect(h).toContain("Send this directive to 1 agent?");
    expect(h).toContain("cooldown. Skipped: Plqi (cooldown).</p>");
  });
  it("F72b the dialog is ~680 px wide", () => {
    expect(css()).toContain(".dir-modal { width: min(680px, calc(100vw - 48px)); }");
  });
});
