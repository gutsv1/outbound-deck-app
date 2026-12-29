// AB-UI-* (sc-00001): public/abtests.js draws what the server decided.
// Bare node:vm load (the bookings.ui pattern): render helpers are DOM-free.
import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, URL, URLSearchParams, fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/reports", search: "?tab=abtests" } },
  });
  for (const f of ["app.js", "funnel.js", "abtests.js", "reports.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8"), ctx, { filename: f });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

const arm = (label: string, extra: Record<string, unknown> = {}) => ({
  position: 0, label, campaign_id: "c-" + label, campaign_status_text: "Active", leads: 1000, contacted: 1000, sent: 2000, replies: 35,
  positive: 6, bounced: 20, opportunities: 3, positive_complete: true, reply_pct: 3.5, positive_pct: 0.6, positive_of_replies_pct: 17.14, bounce_pct: 2, ...extra,
});
const verdict = (kpi: string, state: string, extra: Record<string, unknown> = {}) => ({ kpi, state, p: null, z: null, leader: null, winner: null, reason: null, ...extra });
const body = (verdicts: Record<string, unknown>, arms = [arm("BuiltWith"), arm("StoreLeads", { reply_pct: 6 })]) => ({
  ok: true, thresholds: { alpha: 0.05, min_contacted: 200, min_events: 5 },
  tests: [{ id: 1, name: "PLQ <source> test", hypothesis: "h", workspace: "pelicaniq", status: "active", started_at: "2026-11-04T00:00:00Z",
    ended_at: null, fetched_at: "2026-11-04T21:00:00Z", arms, verdicts,
    trend: { days: ["2026-11-04", "2026-11-05"], arms: [{ label: "BuiltWith", reply_pct: [3, 3.5], positive_pct: [0.5, 0.6] }, { label: "StoreLeads", reply_pct: [5, 6], positive_pct: [1.8, 2] }] } }],
});

describe("AB-UI-001 tab + render", () => {
  it("A/B Tests is its own admin rail item at /ab-tests, no longer a Reports tab", () => {
    const run = load();
    expect(run("RP_TABS.map((t) => t[0]).join(',')")).toBe("funnel,cold_call,demos,daily,trend,bookings,steps");   // Cold Calling added 2026-11-xx; Campaign steps 2026-12-04
    expect(run("rpParse('?tab=abtests').tab")).toBe("funnel");
    expect(run("typeof viewAbTests")).toBe("function");
    const app = fs.readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toMatch(/railItem\(\{ key: "ab-tests", label: "A\/B Tests", href: "\/ab-tests"/);
    expect(app.indexOf('key: "ab-tests"')).toBeGreaterThan(app.indexOf('key: "reports"'));
    expect(app).toMatch(/path === "\/ab-tests"[\s\S]{0,120}viewForbidden\("A\/B Tests"/);
    expect(app).toMatch(/get\("tab"\) === "abtests"[\s\S]{0,80}replaceState\(null, "", "\/ab-tests"\)/);
    expect(app).toMatch(/typeof viewAbTests[,\]]/);
    expect(run("abHead()")).toContain("A/B Tests");
  });

  it("winner badge only for a significant verdict, on the winning arm; p shown", () => {
    const run = load();
    const html = String(run(`abRender(${JSON.stringify(body({ reply: verdict("reply", "significant", { p: 0.0012, winner: 1, leader: 1 }), positive: verdict("positive", "no_difference", { p: 0.31, leader: 1 }) }))})`));
    expect(html.match(/class="ab-win"/g)).toHaveLength(1);
    expect(html).toMatch(/data-arm="1"[\s\S]*Winner · Reply rate/);
    expect(html).not.toContain("Winner · Positive rate");
    expect(text(html)).toContain("Reply rate: StoreLeads wins · p = 0.0012");
    expect(text(html)).toContain("Positive rate: No significant difference yet · p = 0.3100");
    expect(html).toContain("PLQ &lt;source&gt; test");
    expect(html.match(/<figure class="panel rp-chart"/g)).toHaveLength(3);
    expect(html).toContain("3.50%");
    expect(html).toContain('class="btn-ghost ab-end" data-id="1"');
  });

  it("not enough data: no badge, the reason in words; incomplete positives are starred", () => {
    const run = load();
    const html = String(run(`abRender(${JSON.stringify(body({ reply: verdict("reply", "insufficient", { reason: "contacted_below_min", leader: 0 }), positive: verdict("positive", "insufficient", { reason: "events_below_min" }) },
      [arm("BuiltWith", { positive_complete: false }), arm("StoreLeads")]))})`));
    expect(html).not.toContain('class="ab-win"');
    expect(text(html)).toContain("Not enough data (needs ≥ 200 contacted per arm) · leading: BuiltWith");
    expect(text(html)).toContain("Not enough data (needs ≥ 5 expected events per arm)");
    expect(html).toContain("6*");
  });

  it("empty list and an ended test (no End button)", () => {
    const run = load();
    expect(text(String(run(`abRender({ ok: true, tests: [] })`)))).toContain("No A/B tests yet");
    const b = body({ reply: verdict("reply", "unavailable"), positive: verdict("positive", "unavailable", { reason: "positive_unknown" }) });
    (b.tests[0] as Record<string, unknown>).status = "ended";
    const html = String(run(`abRender(${JSON.stringify(b)})`));
    expect(html).not.toContain("ab-end");
    expect(text(html)).toContain("Positives not counted yet");
  });
});
