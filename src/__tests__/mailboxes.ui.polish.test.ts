// QA polish batch (archive/qa-focused.json "polish"): unit
// halves. The browser halves live in e2e/playwright/mailboxes.table.spec.ts
// (UX-POLISH-001/002) and mailboxes.game.spec.ts (UX-POLISH-003).
//
// - UX-POLISH-001 only the sorted header looks active: no CSS rule may paint
//   an unsorted .mh-th in the accent colour (hover included -- a repaint
//   leaves the mouse over the neighbouring header).
// - UX-POLISH-002 a long address is one line: ellipsis + a title tooltip.
// - UX-POLISH-003 a feed row names its mailbox once.
// - UX-POLISH-005 the sign-in / invite pages declare the inline empty icon.
// - UX-POLISH-006 the toggle count is labelled as the 7-day count
//   (actions_open is the summary's fixed 7-day sum, spec 6 / mockup E).

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { renderInvite, renderInviteInvalid, renderSignIn } from "../authpage";

const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
const ctx = vm.createContext({ console, URL, URLSearchParams, fetch: () => new Promise(() => {}),
  document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
  window: { addEventListener() {}, location: { pathname: "/mailboxes", search: "" } } });
for (const f of ["app.js", "mailboxes.js"]) vm.runInContext(src(f), ctx, { filename: f });
const html = (fn: string, ...args: unknown[]) => String(vm.runInContext(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`, ctx));
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const count = (s: string, sub: string) => s.split(sub).length - 1;

/** [selector, body] for every plain rule in app.css (comments dropped). */
const CSS = src("app.css").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]] as const);

const row = (o: Record<string, unknown> = {}) => ({ email: "alex.james@salescanyonappnow.example", domain: "salescanyonappnow.example",
  workspace: "salescanyon", lane: "saleout", score: 80, level: "green", sent_7d: 12, bounce_rate: 0.01, spam_14d: 0,
  warmup_score: 99, status: "active", bench: "none", stale: false, ...o });

describe("QA polish", () => {
  it("UX-POLISH-001 no CSS rule paints an unsorted .mh-th in the accent colour (hover included)", () => {
    const accent = rules.filter(([sel, body]) => sel.includes(".mh-th") && /(^|[;\s])color:\s*var\(--accent\)/.test(body));
    expect(accent.length).toBeGreaterThan(0); // the sorted header IS blue
    for (const [sel] of accent) for (const one of sel.split(",")) expect(one).toContain("is-sorted");
    const t = html("mhTable", [row()], { view: "table", sort: "bounce_rate", dir: "asc" });
    expect(count(t, 'class="is-sorted"')).toBe(1);
  });

  it("UX-POLISH-002 the mailbox cell is one line with an ellipsis and the full address as a title", () => {
    const r = html("mhRow", row({ email: "a\"<b>@x.pro", stale: true }));
    expect(r).toMatch(/<td class="mh-td-email"><span class="mh-email" title="a&quot;&lt;b&gt;@x\.pro">a&quot;&lt;b&gt;@x\.pro<\/span>/);
    expect(text(r)).toContain("STALE");
    const span = rules.find(([sel]) => sel === ".mh-email")?.[1] ?? "";
    expect(span).toMatch(/white-space:\s*nowrap/);
    expect(span).toMatch(/text-overflow:\s*ellipsis/);
    expect(span).toMatch(/overflow:\s*hidden/);
    expect(span).toMatch(/max-width:/);
    const td = rules.filter(([sel]) => sel === ".mh-td-email").map(([, b]) => b).join(";");
    expect(td).not.toMatch(/overflow-wrap:\s*anywhere/);
    expect(td).toMatch(/white-space:\s*nowrap/);
  });

  it("UX-POLISH-003 a spam_report feed row shows its mailbox once; a row whose text lacks it still names it", () => {
    const E = "bettina@growthsalescanyonai.example";
    const f = html("mhFeed", [
      { id: 1, kind: "spam_report", severity: "damage", hp_delta: -18, email: E, domain: "growthsalescanyonai.example",
        text: "Lead reports spam folder · " + E, ago_text: "4 min ago" },
      { id: 2, kind: "warmup_drop", severity: "damage", hp_delta: -5, email: "x@y.pro", domain: "y.pro", text: "Warmup drop", ago_text: "1 h ago" },
    ]);
    const items = f.split("<li").slice(1);
    expect(count(text(items[0]), E)).toBe(1);
    expect(text(items[0])).toContain("4 min ago");
    expect(count(text(items[1]), "x@y.pro")).toBe(1);
  });

  it("UX-POLISH-005 sign-in, invite and invalid-invite pages declare exactly one inline SVG icon in <head>", async () => {
    const inv = { token: "t", email: "a@b.c", role: "member", clientName: null, inviter: "x", expiresAt: "2026-12-01T00:00:00Z" };
    for (const res of [renderSignIn(), renderSignIn("denied"), renderInvite(inv as never), renderInviteInvalid()]) {
      const body = await res.text();
      const head = body.slice(body.indexOf("<head>"), body.indexOf("</head>"));
      const icons = body.match(/<link\b[^>]*\brel="(?:shortcut )?icon"[^>]*>/g) ?? [];
      expect(icons).toHaveLength(1);
      expect(icons[0]).toContain('type="image/svg+xml"');
      expect(icons[0]).toContain('href="data:image/svg+xml,');
      expect(head).toContain(icons[0]);
      expect(body).not.toMatch(/favicon\.ico/);
    }
  });

  it("UX-POLISH-006 the Would-have-acted toggle labels its count as the 7-day count", () => {
    const v = html("mhViews", { view: "cards", tab: "" }, 7);
    expect(text(v)).toContain("Would have acted · 7d 7");
    expect(v).toContain('title="Decisions in the last 7 days"');
    expect(text(html("mhViews", { view: "cards", tab: "actions" }, null))).toMatch(/Would have acted$/);
  });
});

describe("e2e runner guard mode (polish 4)", () => {
  const repo = (f: string) => fs.readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
  it("UX-POLISH-004 run.sh passes MH_GUARD_MODE through (default shadow); CI's default run stays shadow, the active spec has its own step", () => {
    const run = repo("e2e/playwright/run.sh");
    expect(run).toContain('GUARD_MODE="${MH_GUARD_MODE:-shadow}"');
    expect(run).toContain('MH_GUARD_MODE="$GUARD_MODE"');
    expect(run).not.toMatch(/^MH_GUARD_MODE=shadow$/m);
    const ci = repo(".github/workflows/test.yml");
    const e2e = ci.slice(ci.indexOf("  e2e-ui:"));
    const steps = e2e.split(/\n\s+- (?:name: [^\n]*\n\s+)?run: npm run test:e2e:ui\n/).slice(1).map((s) => s.split(/\n\s*\n/)[0]);
    expect(steps).toHaveLength(2);
    expect(steps[0]).not.toContain("MH_GUARD_MODE");
    expect(steps[1]).toMatch(/MH_GUARD_MODE: active/);
    const cfg = repo("e2e/playwright/playwright.config.ts");
    expect(cfg).toContain("testIgnore: GUARD_SPECS");
  });
});

describe("toggle while the screen is still loading (CI 41381783781)", () => {
  it("UX-POLISH-007 a toggle click on the loading skeleton switches the view; the late first answer never paints over it", async () => {
    const { bootSpa } = await import("./helpers/spa");
    const SCRIPTS = ["invites.js", "status.js", "agents.js", "deals.js", "audit.js", "sla.js", "directives.js", "customizer.js",
      "bookings.js", "mailboxes.js", "mailboxactions.js", "mailboxdomain.js", "outbound.js", "outboundlists.js", "aeload.js"];
    let release: (r: { status: number; body: unknown }) => void = () => {};
    let first = true;
    const s = await bootSpa("/mailboxes", SCRIPTS, (c) => {
      if (first && c.url.startsWith("/api/mailboxes")) { first = false; return new Promise((r) => { release = r; }); }
      return { status: 200, body: c.url.startsWith("/api/mailboxes/table") ? { ok: true, filters: {}, total: 0, rows: [] }
        : { ok: true, modes: {}, filters: {}, fleet: { last_sweep: { status: "complete", ever_completed: true, workspaces: [] } },
          domains: [], total_domains: 0, feed: [], actions_open: 3 } };
    });
    const btn = s.dom.query(".mh-view").find((e) => e.dataset.view === "table");
    expect(btn).toBeTruthy(); // the skeleton head already draws the toggle
    btn!.fire("click");
    await s.clock.flush();
    expect(s.location.pathname + s.location.search).toBe("/mailboxes?view=table");
    expect(s.gets("/api/mailboxes/table")).toHaveLength(1);
    release({ status: 200, body: { ok: true, modes: {}, filters: {}, fleet: {}, domains: [], total_domains: 0, feed: [], actions_open: 9 } });
    await s.clock.flush();
    const pressed = s.dom.query(".mh-view").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.view);
    expect(pressed).toEqual(["table"]);
  });
});
