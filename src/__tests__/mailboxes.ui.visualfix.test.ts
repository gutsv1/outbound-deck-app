// Visual fix batch (archive/qa-focused.json "visual_fix_batch"):
// the unit halves. The computed-colour check of the four screens at 1440x900
// and 1280x800 is e2e/playwright/mailboxes.contrast.spec.ts (MH-E2E-CONTRAST-*).
//
// - VFIX-D1  an unrated bar (drill-down signal or HP) never shows a fill: the
//            CSS cascade for its <i> resolves to display:none.
// - VFIX-GG1 Mailboxes-scoped greys/blue are AA; the app-wide tokens are untouched.
// - VFIX-B3  level fills >= 3:1 on every track, solid; stale never uses opacity;
//            the first-scan bar never fades (C1).
// - VFIX-G1  banners: error above warn above info, then by workspace.
// - VFIX-G4  the bryt banner has ONE separator between text and fix.
// - VFIX-C2/C3 first-scan headline counts parallel workspaces; one-line rows.
// - VFIX-M1  drill feed: "Would bench landon.rhodes@", local-part addresses.
// - VFIX-E1  Would-have-acted: fixed layout, TIME/DEAL right-aligned.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bannerFor } from "../mbxfleet";
import { contrast } from "./helpers/contrast";

const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
const ctx = vm.createContext({ console, URL, URLSearchParams, fetch: () => new Promise(() => {}),
  document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
  window: { addEventListener() {}, location: { pathname: "/mailboxes", search: "" } } });
for (const f of ["app.js", "mailboxes.js", "mailboxactions.js", "mailboxdomain.js"]) vm.runInContext(src(f), ctx, { filename: f });
const html = (fn: string, ...args: unknown[]) => String(vm.runInContext(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`, ctx));
const text = (s: string) => s.replace(/<wbr>/g, "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]);

const CSS = src("app.css").replace(/\/\*[\s\S]*?\*\//g, "");
const RULES = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]] as const);
const decl = (body: string, prop: string) => new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+)`).exec(body)?.[1].trim() ?? null;

/** The winning `prop` for the <i> child of an element with `classes` inside
 *  #`root`, over rules of the form `[#root ].a.b > i` (specificity, then
 *  source order, as in the browser cascade). */
function childWins(classes: string[], root: string, prop: string): string | null {
  let best: { spec: number; idx: number; v: string } | null = null;
  RULES.forEach(([sels, body], idx) => {
    const v = decl(body, prop);
    if (v === null) return;
    for (const sel of sels.split(",").map((x) => x.trim())) {
      const m = /^(?:#([\w-]+)\s+)?((?:\.[\w-]+)+)\s*>\s*i$/.exec(sel);
      if (!m || (m[1] && m[1] !== root)) continue;
      const cls = m[2].split(".").filter(Boolean);
      if (!cls.every((c) => classes.includes(c))) continue;
      const spec = (m[1] ? 100 : 0) + cls.length * 10 + 1;
      if (!best || spec > best.spec || (spec === best.spec && idx >= best.idx)) best = { spec, idx, v };
    }
  });
  return best ? (best as { v: string }).v : null;
}

/** `prop` in the LAST rule whose selector is exactly `sel` that sets it. */
function lastDecl(sel: string, prop: string): string | null {
  let v: string | null = null;
  for (const [s, body] of RULES) if (s === sel && decl(body, prop) !== null) v = decl(body, prop);
  return v;
}
/** A custom property, as the cascade resolves it for `sel`. */
function varIn(sel: string, name: string): string {
  const v = lastDecl(sel, `--${name}`);
  if (!v) throw new Error(`no --${name} in ${sel}`);
  return v;
}
const ROOTS = "#mh-root, #md-root";
const STALE_TINT = "#edf0f6";

describe("visual fix batch -- CSS", () => {
  it("VFIX-D1 an unrated drill-down signal bar and an unrated HP bar never show a fill", () => {
    const comp = html("mdComponent", { components: { spam: null }, component_levels: { spam: "unrated" } }, "spam", "Spam");
    expect(comp).toContain('<span class="md-bar mh-hp-unrated"><i></i></span>');
    expect(childWins(["md-bar", "mh-hp-unrated"], "md-root", "display")).toBe("none");
    expect(childWins(["mh-hp", "mh-hp-unrated"], "md-root", "display")).toBe("none");
    expect(childWins(["mh-hp", "mh-hp-unrated"], "mh-root", "display")).toBe("none");
    expect(childWins(["md-bar"], "md-root", "display")).toBe("block"); // a rated bar still fills
  });

  it("VFIX-GG1 the Mailboxes greys and blue are AA on white, the page and the table header; app-wide tokens unchanged", () => {
    const root = RULES.find(([s]) => s === ":root")![1];
    expect(decl(root, "--muted")).toBe("#79849c");
    expect(decl(root, "--faint")).toBe("#9aa4ba");
    expect(decl(root, "--accent")).toBe("#2f6fed");
    for (const name of ["muted", "faint", "accent"]) {
      for (const bg of ["#ffffff", "#f4f7fc", "#f9fbfe", "#f4f6fa", STALE_TINT]) expect(contrast(varIn(ROOTS, name), bg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(lastDecl("#mh-root .tbl th, #md-root .tbl th", "color")).toBe("var(--muted)");
  });

  it("VFIX-B3 / D3 / C1 every light-surface level fill is >= 3:1 on every track and solid; nothing fades", () => {
    const track = (sel: string) => lastDecl(sel, "background")!;
    const tracks = [track(".mh-hp"), track(".md-bar"), track(".mh-prog-bar")];
    expect(tracks).toEqual(["#e9edf5", "#edf0f5", "#eef1f7"]);
    for (const lvl of ["mh-red", "mh-yellow", "mh-green"]) {
      for (const t of tracks) expect(contrast(varIn(ROOTS, lvl), t)).toBeGreaterThanOrEqual(3);
    }
    // the dark fleet panel's fills against its track (12% white on #1a2238..#232d4a)
    for (const lvl of ["mh-red", "mh-yellow", "mh-green"]) {
      for (const t of ["#373e51", "#3d4660"]) expect(contrast(varIn("#mh-root .mh-fleet", lvl), t)).toBeGreaterThanOrEqual(3);
    }
    expect(childWins(["mh-hp", "mh-lvl-red"], "mh-root", "background-image")).toBe("none");
    expect(childWins(["mh-hp", "mh-lvl-red"], "md-root", "background-image")).toBe("none");
    for (const [sel, body] of RULES) {
      if (sel.includes("is-stale") && /\.m[hd]-/.test(sel)) expect(decl(body, "opacity"), sel).toBeNull();
      if (/mh-prog-bar\s+i/.test(sel)) expect(decl(body, "animation"), sel).toBeNull();
    }
  });

  it("VFIX-E1 Would-have-acted: fixed layout, long tokens wrap, TIME and DEAL right-aligned", () => {
    const t = html("maTable", [{ key: "k1", source: "bench", time_text: "09:58 UTC", lane: "westi", deal_id: 42,
      eaccount: "a@b.com", domain: "b.com", reason: "x".repeat(200), what_happened: "Not paused (shadow)" }]);
    expect(all(t, /<th scope="col" class="([^"]*)"/g)).toEqual(["ma-c-time num", "ma-c-type", "ma-c-lane", "ma-c-deal num",
      "ma-c-mbx", "ma-c-reason", "ma-c-what"]);
    expect(lastDecl(".ma-table", "table-layout")).toBe("fixed");
    expect(lastDecl(".ma-table td", "overflow-wrap")).toBe("anywhere");
  });
});

const NOW = new Date("2026-11-01T15:00:00Z");
const wsb = (workspace: string, level: string) => ({ workspace, banner: { level, text: workspace + " text", fix: "fix" } });

describe("visual fix batch -- rendering", () => {
  it("VFIX-G1 banners sort error, warn, info, then by workspace (server order ignored)", () => {
    const out = html("mhBanners", [wsb("pelicaniq", "warn"), wsb("zeta", "info"), wsb("inlume", "error"), wsb("bryt", "warn"),
      { workspace: "westpeak", banner: null }]);
    expect(all(out, /data-workspace="([^"]*)"/g)).toEqual(["inlume", "bryt", "pelicaniq", "zeta"]);
    expect(all(out, /mh-banner mh-banner-(\w+)/g)).toEqual(["error", "warn", "warn", "warn"]);
  });

  it("VFIX-G4 the bryt (no key) banner has one separator between its text and its fix", () => {
    const b = bannerFor("bryt", "bry", "unconfigured", null, 0, null, NOW)!;
    const t = text(html("mhBanners", [{ workspace: "bryt", banner: b }]));
    expect(t.split("—")).toHaveLength(2);
    expect(t).toBe("bry lane (bryt workspace): no Instantly key, so its mailboxes are not monitored — " +
      "Set INSTANTLY_READ_KEY_BRYT (wrangler secret put); see DEPLOY.md.");
  });

  it("VFIX-C2 / C3 first scan: parallel workspaces are counted, each row is one short line with the long text as its title", () => {
    const five = ["westpeak", "salescanyon", "pelicaniq", "inlume", "bryt"];
    const data = (phase: (w: string) => string) => ({ ok: true, fleet: { last_sweep: { status: "running", ever_completed: false,
      started_at: "2026-11-01T14:41:00Z", workspaces: five.map((w) => ({ workspace: w, state: "ok" })),
      progress: { workspaces: five.map((w) => ({ workspace: w, phase: phase(w), read: 25, bar_pct: 25 })) } } } });
    const running = html("mhFirstScan", data(() => "accounts"));
    expect(text(running)).toContain("Scanning 5 workspaces…");
    expect(text(running)).not.toMatch(/Scanning 1 of|done/);
    expect(all(running, /<span title="([^"]*)">running · 25 read<\/span>/g)).toEqual(
      Array(5).fill("running · reading accounts · 25 mailboxes read so far"));
    const two = html("mhFirstScan", data((w) => (w === "westpeak" || w === "inlume" ? "done" : "analytics")));
    expect(text(two)).toContain("Scanning 5 workspaces… 2 of 5 done");
    expect(two).toContain('<span title="done · 25 mailboxes read">done · 25 mailboxes read</span>');
  });

  it("VFIX-M1 drill feed: shadow events lead with the server's label, addresses show as the local part, the domain is implied", () => {
    const D = "westpeakorder.example";
    const ev = [
      { kind: "would_bench", label: "Would bench", severity: "info", hp_delta: null, domain: D, email: "landon.rhodes@" + D,
        text: "Red on 2 sweeps (HP 30) · 2 spam reports", shadow: true, ago_text: "6 min ago" },
      { kind: "level_red", label: "Turned red", severity: "damage", hp_delta: -25, domain: D, email: null,
        text: "Domain turned red (39)", shadow: false, ago_text: "6 min ago" },
      { kind: "bounce_spike", label: "Bounce spike", severity: "damage", hp_delta: -12, domain: D, email: "landon.rhodes@" + D,
        text: "Bounce rate 4.9% (7 d)", shadow: false, ago_text: "23 h ago" },
    ];
    const rows = (s: string) => all(s, /<li [^>]*>([\s\S]*?)<\/li>/g).map(text);
    expect(rows(html("mhFeed", ev, D))).toEqual([
      "◆ Would bench landon.rhodes@ Red on 2 sweeps (HP 30) · 2 spam reports · 6 min ago",
      "−25 Domain turned red (39) 6 min ago",
      "−12 Bounce rate 4.9% (7 d) landon.rhodes@ · 23 h ago",
    ]);
    expect(html("mhFeed", ev, D)).toContain("landon.<wbr>rhodes@<wbr>");
    // The Cards feed (no domain) keeps full addresses and the server's text.
    expect(rows(html("mhFeed", ev))[0]).toBe("◆ Red on 2 sweeps (HP 30) · 2 spam reports landon.rhodes@westpeakorder.example · 6 min ago");
  });

  it("VFIX-M5 / M4 drill mailbox: an unrated row hides its 0.0% bounce; the address breaks at @ and dots", () => {
    const m = { email: "ella.ward@westpeakorder.example", first_name: "Ella", score: null, level: "unrated", sent_7d: 12,
      bounce_rate: 0, spam_14d: 0, threads_gone_7d: 0, rate_note: "needs 20 to rate", components: {}, component_levels: {}, bench: "none" };
    const out = html("mdMailbox", m);
    expect(text(out)).toContain("Persona: Ella · 12 sends · needs 20 to rate");
    expect(text(out)).not.toContain("bounce");
    expect(out).toContain('<b class="md-mbx-email" title="ella.ward@westpeakorder.example">ella.<wbr>ward@<wbr>westpeakorder.<wbr>example</b>');
    expect(text(html("mdMailbox", { ...m, score: 40, level: "red", bounce_rate: 0.049 }))).toContain("4.9% bounce");
  });
});

// Visual fix batch 3 (archive/qa-focused.json "visual_fix_batch_3").
describe("visual fix batch 3 -- CSS and markup", () => {
  it("VFIX3-R1 a drill-down signal label is never cut with an ellipsis or forced to one line", () => {
    for (const [sel, body] of RULES) {
      if (!sel.split(",").some((x) => /\.md-comp-name\b/.test(x))) continue;
      expect(decl(body, "text-overflow"), sel).toBeNull();
      expect(decl(body, "white-space"), sel).toBeNull();
      expect(decl(body, "overflow"), sel).toBeNull();
    }
    // Above 1500px a signal column is never narrower than its longest word (CI's wider fallback font).
    expect(lastDecl("#md-root .md-comps", "grid-template-columns")).toBe("repeat(5, minmax(min-content, 1fr))");
    expect(lastDecl("#md-root .md-mbx", "grid-template-columns")).toContain("minmax(min-content, 1.3fr)");
  });

  it("VFIX3-R2 a drill-down address carries the full address as its title (HH1)", () => {
    const out = html("mdMailbox", { email: "a.very.long.persona@example-domain.pro", level: "green", score: 90,
      components: {}, component_levels: {}, bench: "none" });
    expect(out).toContain('<b class="md-mbx-email" title="a.very.long.persona@example-domain.pro">');
  });

  it("VFIX3-N1 Would-have-acted TYPE is ~140px, taken from MAILBOX, and the fixed columns still leave REASON room at 1280", () => {
    const type = parseFloat(lastDecl(".ma-c-type", "width")!);
    const mbx = parseFloat(lastDecl(".ma-c-mbx", "width")!);
    expect(type).toBeGreaterThanOrEqual(140);
    expect(type).toBeLessThanOrEqual(148);
    expect(mbx).toBeLessThan(24);
    const fixed = ["time", "type", "lane", "deal", "what"].map((c) => parseFloat(lastDecl(`.ma-c-${c}`, "width")!));
    expect(958 - fixed.reduce((a, b) => a + b, 0) - 958 * mbx / 100).toBeGreaterThanOrEqual(180); // REASON at 1280
  });

  it("VFIX3-FOCUS keyboard focus on the Mailboxes roots is a solid 2px outline >= 3:1 on the page and white", () => {
    const sel = "#mh-root :focus-visible, #md-root :focus-visible";
    expect(lastDecl(sel, "outline")).toBe("2px solid var(--accent)");
    expect(lastDecl(sel, "box-shadow")).toBe("none");
    for (const bg of ["#f4f7fc", "#ffffff", "#f9fbfe", STALE_TINT]) expect(contrast(varIn(ROOTS, "accent"), bg)).toBeGreaterThanOrEqual(3);
  });

  it("VFIX3-STALE stale cards are tinted visibly off the page, keeping AA text; the app tokens are untouched", () => {
    const sel = "#mh-root .mh-card.is-stale, #md-root .md-mbx.is-stale";
    expect(lastDecl(sel, "background")).toBe(STALE_TINT);
    expect(contrast(STALE_TINT, "#f4f7fc")).toBeGreaterThanOrEqual(1.05);
    for (const fg of [varIn(ROOTS, "muted"), "#46506a", "#131a2a", varIn(ROOTS, "mh-red"), varIn(ROOTS, "mh-yellow"), varIn(ROOTS, "mh-green")]) {
      expect(contrast(fg, STALE_TINT), fg).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("code-review fix batch -- stale tracks (post_review_fix N1)", () => {
  it("VFIX4-STALE-TRACK an empty bar track on a stale card, row or drill mailbox is visible (>= 1.5:1); fills keep >= 3:1", () => {
    const sel = "#mh-root .mh-card.is-stale .mh-hp, #mh-root .mh-row.is-stale .mh-hp,\n#md-root .md-mbx.is-stale .mh-hp, #md-root .md-mbx.is-stale .md-bar";
    const shadow = lastDecl(sel.replace(/\n/g, " "), "box-shadow") ?? lastDecl(sel, "box-shadow");
    const edge = /inset 0 0 0 1px (#[0-9a-f]{6})/i.exec(String(shadow))?.[1];
    expect(edge, String(shadow)).toBeDefined();
    const rowTint = /\.mh-row\.is-stale\s*\{[^}]*background:\s*(#[0-9a-f]{6})/i.exec(CSS)?.[1];
    expect(rowTint).toBeDefined();
    for (const tint of [STALE_TINT, rowTint!]) expect(contrast(edge!, tint), tint).toBeGreaterThanOrEqual(1.5);
    for (const track of ["#edf0f5", "#e9edf5"]) {
      for (const fill of [varIn(ROOTS, "mh-red"), varIn(ROOTS, "mh-yellow"), varIn(ROOTS, "mh-green")]) {
        expect(contrast(fill, track), `${fill} on ${track}`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe("code-review fix batch -- cadence (S1, II3)", () => {
  it("MH-CAD-UI-001 the fleet footer shows the server's cadence words, escaped; nothing when every workspace reads each sweep", () => {
    const fleet = (cadence_text: string | null) => ({ hp: 70, mailboxes: 2600, domains: 9, green: 1, yellow: 0, red: 0, unrated: 0,
      last_sweep: { status: "complete", calls_today: 12, workspaces: [], cadence_text } });
    const on = html("mhFleetBar", fleet("westpeak read every 30 min (daily call budget) <b>"), { guards: "shadow", bench: "shadow" }, false);
    expect(on).toContain('<span class="mh-cadence">westpeak read every 30 min (daily call budget) &lt;b&gt;</span>');
    const off = html("mhFleetBar", fleet(null), { guards: "shadow", bench: "shadow" }, false);
    expect(off).not.toContain("mh-cadence");
  });
});
