// Fix round 4 -- Fleet Directives layout and picker (F57,
// F62, mockup E). node:vm, string-builder renders, the DIR-UI loader shape.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load(els: Record<string, unknown> = {}) {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder,
    fetch: () => new Promise(() => {}),
    document: { querySelector: (sel: string) => els[sel] ?? null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "" } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  return run;
}
const LIMITS = { cooldown_minutes: 10, daily_cap: 20, sent_today: 3, max_bytes: 4096 };
const LANES = ["westi", "saleout", "salein", "bry", "inlu", "plqi"];
const target = (lane: string, over: Record<string, unknown> = {}) => ({
  lane, label: lane[0].toUpperCase() + lane.slice(1),
  agent: { id: `agent-${lane}`, name: lane[0].toUpperCase() + lane.slice(1), status: "running" },
  session: { id: `sess-${lane}`, updated_at: new Date(Date.now() - 3 * 60000).toISOString() },
  available: true, blocked: null, cooldown_minutes: null, last: null, ...over,
});
const fleet = () => LANES.map((l) => target(l));
const masterOf = (html: string) => /<input type="checkbox" data-dir-all="1"[^>]*>/.exec(html)![0];

describe("F62 'All six SDR agents' is tri-state", () => {
  it("F62 all -> checked + aria-checked=true; 1/6 and 5/6 -> aria-checked=mixed with 'N of 6 selected'; none -> false", () => {
    const run = load();
    const t = (sel: unknown) => String(run(`dirTargetsHtml(${JSON.stringify(fleet())}, ${JSON.stringify(sel)})`));
    expect(masterOf(t({ all: true, lanes: [] }))).toMatch(/ checked aria-checked="true"/);
    for (const lanes of [["westi"], ["westi", "saleout", "salein", "bry", "inlu"]]) {
      const html = t({ all: false, lanes });
      expect(masterOf(html)).toContain('aria-checked="mixed"');
      expect(masterOf(html)).not.toContain(" checked ");
      expect(html).toContain(`${lanes.length} of 6 selected`);
      expect(html).toContain("dir-target-all is-mixed");
    }
    const none = t({ all: false, lanes: [] });
    expect(masterOf(none)).toContain('aria-checked="false"');
    expect(none).toContain("6 orchestrator sessions found");
  });
  it("F62 with one target blocked, 4 of the 5 open chosen is still 'mixed'", () => {
    const run = load();
    const ts = fleet();
    ts[5] = target("plqi", { available: false, blocked: "no_orchestrator_session", session: null });
    const html = String(run(`dirTargetsHtml(${JSON.stringify(ts)}, ${JSON.stringify({ all: false, lanes: ["westi", "saleout", "salein", "bry"] })})`));
    expect(masterOf(html)).toContain('aria-checked="mixed"');
    expect(html).toContain("4 of 5 selected · blocked agents are skipped");
  });
  it("F62 paintDirectives sets .indeterminate on the master checkbox from aria-checked", () => {
    const root: Record<string, unknown> = { innerHTML: "" };
    const master: Record<string, unknown> = { indeterminate: false, getAttribute: () => /aria-checked="(\w+)"/.exec(String(root.innerHTML).match(/data-dir-all="1"[^>]*/)![0])![1] };
    const run = load({ "#dir-root": root, "[data-dir-all]": master });
    run(`dirUi.data = ${JSON.stringify({ ok: true, snapshot: { age_minutes: 2, stale: false, configured: true }, limits: LIMITS, targets: fleet(), history: [] })}`);
    run(`dirUi.all = false; dirUi.lanes = ["bry"]; paintDirectives()`);
    expect(master.indeterminate).toBe(true);
    run(`dirUi.all = true; dirUi.lanes = []; paintDirectives()`);
    expect(master.indeterminate).toBe(false);
  });
  it("F62 with no snapshot the name is the lane's label, not the lane key twice", () => {
    const run = load();
    const name = (t: unknown) => run(`dirName(${JSON.stringify(t)})`);
    expect(name(target("westi", { agent: { id: "a", name: "westi" } }))).toBe("Westi");
    expect(name(target("westi", { agent: null }))).toBe("Westi");
    expect(name(target("westi", { agent: { id: "a", name: "Westi bot" } }))).toBe("Westi bot");
    expect(name({ lane: "westi", label: null, agent: { name: "westi" } })).toBe("westi");
  });
  it("F62 no snapshot at all: the notice does not claim a cron sample", () => {
    const run = load();
    const html = String(run(`dirNoticesHtml(${JSON.stringify({ snapshot: { age_minutes: null, stale: true, configured: true }, targets: [], limits: LIMITS })})`));
    expect(html).toContain("No fleet snapshot yet.");
    expect(html).not.toContain("last cron sample");
  });
});

describe("F57 page layout per mockup E", () => {
  const page = () => {
    const run = load();
    run(`dirUi.data = ${JSON.stringify({ ok: true, snapshot: { age_minutes: 2, stale: false, configured: true }, limits: LIMITS, targets: fleet(), history: [] })}`);
    return String(run(`dirPageHtml(dirUi.data)`));
  };
  it("F57 page head carries the green snapshot badge and Refresh (inside #dir-root, so the delegated click works)", () => {
    const html = page();
    expect(html.startsWith('<div class="page-head"><div><h1 class="page-title">Fleet Directives</h1>')).toBe(true);
    expect(html.indexOf("pill-ready dir-snap")).toBeLessThan(html.indexOf("dir-grid"));
    expect(html.match(/data-dir-refresh="1"/g)).toHaveLength(1);
  });
  it("F57 one left panel: directive, counter row, SEND TO grid, then Clear / Review bottom-right", () => {
    const html = page();
    const left = html.slice(html.indexOf('<div class="dir-col">'), html.indexOf('<div class="dir-col">', html.indexOf('<div class="dir-col">') + 1));
    expect(left.match(/class="panel /g)).toHaveLength(1);
    const order = ["dir-body", "dir-count-row", "SEND TO", "dir-target-grid", "data-dir-clear", "dir-review"].map((k) => left.indexOf(k));
    expect(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(html).toContain("per-agent result in <code>sdr_directives</code>");
  });
  it("F57 CSS: two-column target grid, counter flush right, not-allowed cursor on a not-ready Review", () => {
    const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
    expect(css).toContain(".dir-target-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));");
    expect(css).toContain(".dir-count-row { margin-top: 8px; text-align: right; }");
    expect(css).toContain("#dir-review:disabled { cursor: not-allowed; }");
  });
});

// Fix round 5 (F66): with no snapshot, the cron run samples can still vouch
// for sessions (F59); the notice then names that source, and the footnote
// names both.
describe("F66 no snapshot but fresh cron samples", () => {
  it("F66 a target with a session -> 'Session ids come from the last cron sample.'", () => {
    const run = load();
    const html = String(run(`dirNoticesHtml(${JSON.stringify({ snapshot: { age_minutes: null, stale: true, configured: true }, targets: fleet(), limits: LIMITS })})`));
    expect(html).toContain("<strong>No fleet snapshot yet.</strong> Session ids come from the last cron sample. Refresh to read the fleet before sending.");
  });
  it("F66 no target has a session -> no cron-sample claim", () => {
    const run = load();
    const ts = fleet().map((t) => ({ ...t, session: null, available: false, blocked: "no_orchestrator_session" }));
    const html = String(run(`dirNoticesHtml(${JSON.stringify({ snapshot: { age_minutes: null, stale: true, configured: true }, targets: ts, limits: LIMITS })})`));
    expect(html).toContain("<strong>No fleet snapshot yet.</strong> Refresh to read the fleet before sending.");
    expect(html).not.toContain("cron sample");
  });
  it("F66 the targets footnote names both sources", () => {
    const run = load();
    const html = String(run(`dirTargetsHtml(${JSON.stringify(fleet())}, { all: true, lanes: [] })`));
    expect(html).toContain("taken from the fleet snapshot the Agents page already has, or from the last cron sample when that snapshot is missing or stale.");
  });
});
