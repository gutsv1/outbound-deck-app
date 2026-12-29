// LA-UI-001..004, 006, 007, 010, 012..014 (MON-UNIT-052..062) -- the Lead
// Automation page (public/leadautomation.js) and its shell wiring in app.js.
//
// WHY THIS FILE EXISTS: the page must draw the server's words and levels and
// never decide anything itself (no thresholds, no date maths). These tests
// feed the response shapes of src/laapi.ts (handoff TASK-004-005) to the real
// render helpers and the real app.js shell in node:vm (helpers/spa.ts).
// LA-UI-005 + the run detail flows (?run=<id>, mockup E) are task 7.

import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const pub = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
const J = (v: unknown) => JSON.stringify(v);
const DASH = "—";

function summary(over: Record<string, unknown> = {}) {
  return {
    ok: true, generated_at: "2026-12-04T02:00:00.000Z",
    engine: { available: false, enabled: false, configured: { builtwith: false, elv: false, slack: true, instantly: {} }, changed_by: null, changed_text: null },
    tiles: {
      window_days: 7, window_text: "7 days", runs: 41, running: 1, stalled: 0, failed: 3, partial: 1, loaded: 18440,
      loaded_24h: 3120, last_run_text: "12 min ago", last_failure_text: "3 h ago", stalled_text: null, last_run_ref: "#4813 · Inlume",
    },
    window_options: [{ days: 1, label: "Last 24 hours" }, { days: 7, label: "Last 7 days" }, { days: 30, label: "Last 30 days" }],
    tech_slots: {
      used: 2, limit: 190, level: "ok", used_text: "2 / 190", period_start: "2026-12-01", period_end: "2026-12-31", period_text: "Dec 1 – Dec 31",
      technologies: [{ tech: "Shopify", first_used_text: "Dec 1", calls: 41, via: "outbound-deck" }, { tech: "HubSpot", first_used_text: "Dec 2", calls: 1, via: "reported" }],
    },
    campaigns: [
      camp({ campaign_id: "c-1", name: "LEGACY · CloudPeak · BuiltWith", unsent_text: "0", stock_level: "empty" }),
      camp({ campaign_id: "c-2", name: "LEGACY · CloudPeak · Store Leads", unsent_text: "1,500+", unsent_capped: true, stock_level: "ok" }),
      camp({ campaign_id: "c-3", name: "LEGACY · Pelican · B-recycled", brand: "pelicaniq", brand_label: "PelicanIQ", status: 2, status_text: "Paused", sendable: false, unsent_text: DASH, stock_level: "unknown", stale: true, synced_text: "3 h ago", bounce_level: "warn", bounce_text: "9.1% lifetime" }),
    ],
    rules: [], can: { edit: true, action: true },
    ...over,
  };
}

function camp(over: Record<string, unknown>) {
  return {
    campaign_id: "c", name: "x", brand: "cloudpeak", brand_label: "CloudPeak", workspace: "westpeak", status: 1, status_text: "Active",
    sendable: true, unsent: 312, unsent_capped: false, unsent_text: "312", days_left_text: "<1 day", stock_level: "ok",
    bounce_window: "lifetime", bounce_pct: null, bounce_text: "1.4% lifetime", bounce_level: "ok", synced_text: "22 min ago", stale: false, rule: null,
    ...over,
  };
}

function run(id: number, over: Record<string, unknown> = {}) {
  return {
    id, run_key: `k-${id}`, origin: "script", origin_label: "Script", reporter: "leadgen-host/bw_topup.py", trigger: "external",
    trigger_label: "Reported", rule_id: null, campaign_id: "c-1", campaign_name: "LEGACY · Pelican · BuiltWith", brand: "pelicaniq",
    brand_label: "PelicanIQ", source: "builtwith", source_label: "BuiltWith", technologies: ["HubSpot"], countries_text: "US, CA",
    status: "done", display_status: "done", status_label: "Done", level: "ok", stage: null, stage_label: null,
    counts: { pulled: 3100, filtered_out: 2240, eligible: 860, verified: 702, loaded: 655, skipped_existing: 47, load_failed: 0 },
    goal: null, failure_code: null, failure_text: null, status_note: null, started_text: "Dec 3, 2:30 PM PT", duration_text: "31 min 2 s", alerted: false,
    ...over,
  };
}

const runsBody = (runs: unknown[], over: Record<string, unknown> = {}) => ({
  ok: true, filters: { status: null, origin: null, brand: null, campaign: null, rule: null, days: 7 }, runs, next_before: null, total: runs.length, ...over,
});

type Responder = (c: Call) => Resp;
const both = (sum: unknown, runs: unknown): Responder => (c) =>
  ({ status: 200, body: c.url.startsWith("/api/lead-automation/runs") ? runs : sum });

/** Runs answer that echoes the query's filters, as the server does. */
const echo = (runs: unknown[], total: number): Responder => (c) => {
  if (!c.url.startsWith("/api/lead-automation/runs")) return { status: 200, body: summary() };
  const q = new URL(c.url, "https://x.test").searchParams;
  const filters = { status: q.get("status"), origin: q.get("origin"), brand: q.get("brand"), source: q.get("source"), campaign: q.get("campaign"), rule: null, days: Number(q.get("days") || 7) };
  return { status: 200, body: runsBody(runs, { filters, total }) };
};

async function boot(url: string, respond: Responder) {
  return bootSpa(url, ["leadautomation.js", "larulesui.js", "laruledialog.js", "laruleact.js"], respond);
}

const EMPTY_TILES = { window_days: 7, window_text: "7 days", runs: 0, running: 0, stalled: 0, failed: 0, partial: 0, loaded: 0,
  loaded_24h: 0, last_run_text: null, last_failure_text: null, stalled_text: null, last_run_ref: null };

describe("Lead Automation page: render helpers", () => {
  it("LA-UI-001 (MON-UNIT-052, MON-UX-A-001/003): no runs -> 'No runs reported yet' with the endpoint, zero tiles, no filter bar or table", async () => {
    const s = await boot("/lead-automation", both(summary({ tiles: EMPTY_TILES }), runsBody([])));
    const html = String(s.run(`laPageHtml(${J({ summary: summary({ tiles: EMPTY_TILES }), runs: [], total: 0, filters: {} })})`));
    expect(html).toContain("No runs reported yet");
    expect(html).toContain("<code>POST /api/ingest/lead-load-run</code> · bearer: the leadgen ingest token");
    expect(html).toContain("runbook (DEPLOY.md, “Lead Automation”)");
    const log = html.slice(html.indexOf("Run log"));
    expect(log).not.toContain("<table");
    expect(log).not.toContain("data-la-filter");
    const tiles = [...html.matchAll(/la-tile-label">([^<]*)<\/div><div class="la-tile-value">([^<]*)<\/div><div class="la-tile-sub">([^<]*)</g)].map((m) => m.slice(1));
    expect(tiles).toEqual([["Runs · 7 days", "0", "none yet"], ["Leads loaded · 7 days", "0", DASH], ["Failed", "0", DASH],
      ["Partial", "0", DASH], ["Last run", DASH, "no run reported"]]);
    // The mounted page draws the same panel.
    expect(s.dom.one("#la-list")!.innerHTML).toContain("No runs reported yet");
    // Filters set and nothing matches: a short line + Clear, never the first-run panel (GAP-MON-4).
    const none = String(s.run(`laPageHtml(${J({ summary: summary(), runs: [], total: 0, filters: { status: "failed" }, applied: { status: "failed" } })})`));
    expect(none).toContain("No runs match these filters.");
    expect(none).toContain('data-la-act="clear"');
    expect(none).not.toContain("No runs reported yet");
  });

  it("LA-UI-002 (MON-UNIT-053): pill text/class per display status, '—' for null counters, thousands separators, 0 stays 0", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const cases: [string, string, string][] = [["done", "Done", "ok"], ["partial", "Partial", "warn"], ["failed", "Failed", "dead"],
      ["skipped", "Skipped", "muted"], ["running", "Running", "live"], ["stalled", "Stalled", "warn"]];
    for (const [ds, label, level] of cases) {
      const row = String(s.run(`laRunRowHtml(${J(run(7, { display_status: ds, status_label: label, level }))}, {})`));
      expect(row).toContain(`<span class="pill la-pill la-${level}">${label}</span>`);
    }
    const row = String(s.run(`laRunRowHtml(${J(run(9, { counts: { pulled: 4200, filtered_out: 0, eligible: null, verified: null, loaded: null, skipped_existing: null, load_failed: null } }))}, {})`));
    const nums = [...row.matchAll(/<td class="num[^"]*">([^<]*)</g)].map((m) => m[1]);
    expect(nums).toEqual(["4,200", "0", DASH, DASH, "31 min 2 s"]);
    expect(row).toContain('<a class="la-run-id" href="/lead-automation?run=9">#9</a>');
    expect(row).toContain("Script · leadgen-host/bw_topup.py");
  });
});

describe("Lead Automation page: rows, stock, slots", () => {
  it("LA-UI-003 (MON-UNIT-054): hostile campaign name, reporter and failure reason render escaped", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const bad = run(5, { campaign_name: "<script>x</script>", reporter: "<img src=x onerror=1>", display_status: "failed",
      status_label: "Failed", level: "dead", stage_label: "Loading", failure_text: "deploy-bot: \"><i>" });
    const row = String(s.run(`laRunRowHtml(${J(bad)}, {})`));
    expect(row).not.toMatch(/<script|<img|<i>/);
    expect(row).toContain("deploy-bot: &quot;&gt;&lt;i&gt;");
    expect(row).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(row).toContain("&lt;img src=x onerror=1&gt;");
    const stock = String(s.run(`laStockHtml(${J([camp({ name: "<script>y</script>" })])})`));
    expect(stock).not.toContain("<script");
  });

  it("LA-UI-004 (MON-UNIT-055, MON-UX-G-002..004): failed / partial show '<Stage>:' + reason; unknown code shows the server text; stalled shows the server sentence; running shows the stepper", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const row = (o: Record<string, unknown>) => String(s.run(`laRunRowHtml(${J(run(1, o))}, {})`));
    expect(row({ display_status: "failed", status_label: "Failed", level: "dead", stage_label: "Verifying", failure_text: "EmailListVerify refused the list: the account is out of credits." }))
      .toContain('<div class="la-note la-note-dead"><b>Verifying:</b> EmailListVerify refused the list: the account is out of credits.</div>');
    expect(row({ display_status: "failed", status_label: "Failed", level: "dead", stage_label: null, failure_text: "csv_broken: the export had no header" }))
      .toContain('<div class="la-note la-note-dead">csv_broken: the export had no header</div>');
    expect(row({ display_status: "partial", status_label: "Partial", level: "warn", stage_label: "Loading", failure_text: "Instantly refused a chunk of leads (400)." }))
      .toContain('<div class="la-note la-note-warn"><b>Loading:</b> Instantly refused a chunk of leads (400).</div>');
    const note = "No report from the loader for 2 h 41 min. It will be marked failed after 6 h.";
    expect(row({ status: "running", display_status: "stalled", status_label: "Stalled", level: "warn", status_note: note }))
      .toContain(`<div class="la-note la-note-warn">${note}</div>`);
    const live = row({ status: "running", display_status: "running", status_label: "Running", level: "live", stage: "verifying", stage_label: "Verifying" });
    expect([...live.matchAll(/<li class="(is-\w+)"[^>]*>(\w+)</g)].map((m) => m.slice(1).join(" "))).toEqual(["is-done Pull", "is-done Filter", "is-now Verify", "is-next Load"]);
    expect(row({ status: "running", display_status: "running", status_label: "Running", level: "live", stage: null })).not.toContain("la-steps");
  });

  it("LA-UI-006 (MON-UNIT-057): unsent_text verbatim (1,500+), Empty / OK / Unknown pills, stale note, bounce text and level, 'No rule'", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const html = String(s.run(`laStockHtml(${J(summary().campaigns)})`));
    const rows = html.split("<tr>").slice(2);
    expect(rows[0]).toContain('<span class="pill la-pill la-dead">Empty</span>');
    expect(rows[1]).toContain('<td class="num la-strong">1,500+</td>');
    expect(rows[1]).toContain('<span class="pill la-pill la-ok">OK</span>');
    expect(rows[2]).toContain('<span class="pill la-pill la-muted">Unknown</span>');
    expect(rows[2]).toContain('<span class="pill la-pill la-muted">Paused</span>');
    expect(rows[2]).toContain("Sync is late: stock unknown");
    expect(rows[2]).toContain('<td class="num la-warn-text">9.1% lifetime</td>');
    expect(rows[0]).not.toContain("Sync is late");
    expect(html.match(/No rule/g)!.length).toBe(3);
    expect(String(s.run(`laStockHtml(${J(summary().campaigns.map((c) => ({ ...c, stock_level: "low" })))})`))).toContain("la-warn\">Low</span>");
  });
});

describe("Lead Automation page: slots, phase 1, policy, wiring, errors", () => {
  it("LA-UI-007 (MON-UNIT-058, MON-UX-D-003): the server's used_text and level class, one chip per technology, 'Nothing used this period.' when empty", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const slots = (o: Record<string, unknown>) => String(s.run(`laSlotsHtml(${J({ ...summary().tech_slots, ...o })})`));
    const ok = slots({});
    expect(ok).toContain('<span class="la-slots-used"><b>2</b> / 190 used</span>');
    expect(ok).toContain("la-slots-ok");
    expect(ok).toContain("Dec 1 – Dec 31");
    expect([...ok.matchAll(/<span class="la-chip"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual(["Shopify · 41 calls", "HubSpot · 1 call"]);
    expect(slots({ level: "warn", used: 160, used_text: "160 / 190" })).toContain('la-slots-warn');
    expect(slots({ level: "warn", used: 160, used_text: "160 / 190" })).toContain(">Near limit</span>");
    expect(slots({ level: "full", used: 190, used_text: "190 / 190" })).toContain(">Full</span>");
    const empty = slots({ used: 0, used_text: "0 / 190", technologies: [] });
    expect(empty).toContain("Nothing used this period.");
    expect(empty).toContain("<b>0</b> / 190 used");
    expect(empty).toContain('style="width:0%"');
  });

  it("LA-UI-010 (MON-UNIT-059, MON-UX-A-002): engine.available false -> 'Monitoring only for now'; no engine switch, New rule, rules section or Run now", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([run(1)])));
    const page = s.dom.one("#la-list")!.innerHTML;
    expect(page).toContain("Monitoring only for now");
    expect(page).toContain("The automatic top-up engine is not switched on in this version.");
    for (const absent of ["New rule", "<h2>Top-up rules", "Run now", "Engine"]) expect(page).not.toContain(absent);
    expect(String(s.run(`laBannerHtml({ available: true })`))).toBe("");
  });

  it("LA-UI-012 (MON-UNIT-060): no Date.now, no new Date( and none of the policy numbers in public/leadautomation.js", () => {
    const src = pub("leadautomation.js");
    expect(src).not.toMatch(/Date\.now|new Date\(/);
    for (const n of ["8", "30", "50", "120", "190", "300", "1500", "1,500"]) {
      expect(src, n).not.toMatch(new RegExp(`(^|[^\\w.,])${n.replace(",", "\\,")}(?![\\w.,])`, "m"));
    }
  });

  it("LA-UI-013 (MON-UNIT-061, MON-UX-A-005): index.html loads leadautomation.js after leadsources.js; route, rail (after Lead Sources, page key), screensMissing", async () => {
    const scripts = [...pub("index.html").matchAll(/<script[^>]*src="\/([\w.]+)"/g)].map((m) => m[1]);
    expect(scripts.indexOf("leadautomation.js")).toBe(scripts.indexOf("leadsources.js") + 1);
    expect(pub("app.js")).toMatch(/screensMissing\(\)[\s\S]{0,900}typeof viewLeadAutomation/);
    const s = await boot("/lead-automation", both(summary(), runsBody([run(1)])));
    expect(s.run("state.mounted")).toBe("lead-automation");
    const rail = String(s.run('rail("lead-automation")'));
    expect(rail).toMatch(/href="\/lead-automation"\s+data-nav="lead-automation" aria-current="page"/);
    expect(rail.indexOf('data-nav="lead-automation"')).toBeGreaterThan(rail.indexOf('data-nav="lead-sources"'));
    expect(rail.indexOf('data-nav="lead-automation"')).toBeLessThan(rail.indexOf('data-nav="leaddashboard"'));
    s.run('state.appRole = "manager"; state.perms = { lead_automation: "none", leadsources: "view" }');
    expect(String(s.run('rail("")'))).not.toContain('data-nav="lead-automation"');
    s.run("route()");
    expect(s.run("state.mounted")).toBe("forbidden");
    expect(s.dom.app.innerHTML).toContain("You don’t have access to Lead Automation");
    // A per-user grant shows it (the page key, not the legacy role).
    s.run('state.me.role = "member"; state.perms = { lead_automation: "view" }');
    expect(String(s.run('rail("")'))).toContain('data-nav="lead-automation"');
    s.run("route()");
    expect(s.run("state.mounted")).toBe("lead-automation");
  });

  it("LA-UI-014 (MON-UNIT-062): every server code becomes an English sentence; an unknown code only as a suffix", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    for (const code of ["lead_automation_unavailable", "forbidden_page", "not_found", "network"]) {
      const t = String(s.run(`laErrorText(${J(code)})`));
      expect(t).toMatch(/^[A-Z][^_]+\.$/);
    }
    expect(String(s.run(`laErrorText("weird_code")`))).toBe("Something went wrong while loading Lead Automation (weird_code).");
    expect(String(s.run("LA_STALE_NOTE"))).toBe("Data may be out of date.");
  });
});

describe("Lead Automation page: loading, filters, paging, polling", () => {
  it("MON-UX-D-001 / MON-UX-G-005: tiles carry the server's sub-lines; the fifth tile is Stalled while one is stalled", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([run(1)])));
    const tiles = (t: Record<string, unknown>) => [...String(s.run(`laTilesHtml(${J({ ...summary().tiles, ...t })})`))
      .matchAll(/<div class="la-tile([^"]*)"><div class="la-tile-label">([^<]*)<\/div><div class="la-tile-value">([^<]*)<\/div><div class="la-tile-sub">([^<]*)</g)]
      .map((m) => [m[1].trim(), m[2], m[3], m[4]]);
    expect(tiles({})).toEqual([["", "Runs · 7 days", "41", "1 running now"], ["", "Leads loaded · 7 days", "18,440", "3,120 in the last 24 h"],
      ["la-tile-dead", "Failed", "3", "last one 3 h ago"], ["la-tile-warn", "Partial", "1", "needs a look"],
      ["la-tile-accent", "Last run", "12 min ago", "#4813 · Inlume"]]);
    expect(tiles({ stalled: 1, stalled_text: "no report for 2 h 41 min" })[4]).toEqual(["la-tile-warn", "Stalled", "1", "no report for 2 h 41 min"]);
  });

  it("MON-UX-D-004 / LA-E2E-005: URL filters reach both APIs; a filter change replaces the URL and re-reads; Clear resets", async () => {
    const s = await boot("/lead-automation?status=problems&brand=cloudpeak&days=30", echo([run(1)], 3));
    expect(s.calls.map((c) => c.url)).toEqual(["/api/lead-automation?days=30", "/api/lead-automation/runs?status=problems&brand=cloudpeak&days=30"]);
    expect(s.dom.one("#la-count")!.textContent).toBe("3 runs · updated just now");
    const status = s.dom.one("#la-f-status")!;
    expect(status.parent!.className).toBe("la-select is-set");
    expect(s.dom.query("button.la-link").length).toBe(1);
    status.value = "failed";
    status.fire("change");
    await s.clock.flush();
    expect(s.location.search).toBe("?status=failed&brand=cloudpeak&days=30");
    expect(s.calls.at(-1)!.url).toBe("/api/lead-automation/runs?status=failed&brand=cloudpeak&days=30");
    s.dom.query("button.la-link")[0].fire("click");
    await s.clock.flush();
    expect(s.location.search).toBe("");
    expect(s.calls.slice(-2).map((c) => c.url)).toEqual(["/api/lead-automation", "/api/lead-automation/runs"]);
  });

  it("LA-FU-UI-001: the Source filter offers lead411 and recycled, round-trips through the URL and both APIs", async () => {
    const s = await boot("/lead-automation?source=lead411", echo([run(1)], 1));
    expect(s.calls.at(-1)!.url).toBe("/api/lead-automation/runs?source=lead411");
    const sel = s.dom.one("#la-f-source")!;
    expect(sel.parent!.className).toBe("la-select is-set");
    const opts = [...sel.innerHTML.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
    expect(opts).toEqual(["", "builtwith", "storeleads", "lead411", "recycled", "other"]);
    expect(sel.innerHTML).toContain(">Source: Recycled</option>");
    sel.value = "recycled";
    sel.fire("change");
    await s.clock.flush();
    expect(s.location.search).toBe("?source=recycled");
    expect(s.calls.at(-1)!.url).toBe("/api/lead-automation/runs?source=recycled");
  });

  it("LA-E2E-006 (unit): Load more passes next_before verbatim, appends without duplicates and disappears on the last page", async () => {
    const page1 = runsBody([run(3), run(2)], { next_before: "CUR1", total: 3 });
    const s = await boot("/lead-automation", both(summary(), page1));
    s.respond(both(summary(), runsBody([run(2), run(1)], { next_before: null, total: 3 })));
    s.dom.one("#la-more")!.fire("click");
    await s.clock.flush();
    expect(s.calls.at(-1)!.url).toBe("/api/lead-automation/runs?before=CUR1");
    expect(s.dom.query("tr.la-run").map((r) => r.dataset.runId)).toEqual(["3", "2", "1"]);
    expect(s.dom.one("#la-more")).toBeNull();
  });
});

describe("Lead Automation page: live updates and errors", () => {
  it("LA-E2E-007 (unit): polls only while a listed run is running or queued; stops once it is terminal; none when nothing is live", async () => {
    const live = run(4, { status: "running", display_status: "running", status_label: "Running", level: "live", counts: { ...run(4).counts, loaded: null } });
    const s = await boot("/lead-automation", both(summary(), runsBody([live, run(3)])));
    expect(s.clock.live()).toBe(1);
    expect(String(s.run("LA_POLL_MS"))).toBe("30000");
    s.respond(both(summary(), runsBody([run(4), run(3)])));
    const before = s.calls.length;
    await s.clock.advance(30000);
    expect(s.calls.length).toBe(before + 2);
    expect(s.dom.query("tr.la-run")[0].innerHTML).toContain(">Done</span>");
    expect(s.clock.live()).toBe(0);
    await s.clock.advance(120000);
    expect(s.calls.length).toBe(before + 2);

    const idle = await boot("/lead-automation", both(summary(), runsBody([run(1)])));
    expect(idle.clock.live()).toBe(0);
    // Leaving the page stops a live poll.
    const away = await boot("/lead-automation", both(summary(), runsBody([live])));
    expect(away.clock.live()).toBe(1);
    away.location.pathname = "/nowhere";
    away.run("routeNow()");
    expect(away.clock.live()).toBe(0);
  });

  it("MON-E2E-017 (unit): a 503 on first load -> English panel with Refresh; Refresh recovers; a later failure keeps the data with the out-of-date notice", async () => {
    const down: Responder = () => ({ status: 503, body: { ok: false, error: "lead_automation_unavailable" } });
    const s = await boot("/lead-automation", down);
    expect(s.dom.one(".la-error")!.innerHTML).toContain("Lead Automation data could not be read right now.");
    expect(s.dom.one("#la-list")!.innerHTML).not.toContain("la-tiles");
    s.respond(both(summary(), runsBody([run(1)])));
    s.dom.query("[data-la-act]").filter((b) => b.dataset.laAct === "refresh").at(-1)!.fire("click");
    await s.clock.flush();
    expect(s.dom.one(".la-error")).toBeNull();
    expect(s.dom.query("tr.la-run").length).toBe(1);
    s.respond(down);
    s.dom.one("#la-refresh")!.fire("click");
    await s.clock.flush();
    expect(s.dom.one(".la-stale-note")!.textContent).toContain("Data may be out of date.");
    expect(s.dom.query("tr.la-run").length).toBe(1);
  });

  it("rows link to ?run=<id> keeping the filters; opening one neither remounts nor re-reads the list (only GET /runs/:id)", async () => {
    const s = await boot("/lead-automation?status=failed", withDetail(
      runsBody([run(9)], { filters: { status: "failed", origin: null, brand: null, campaign: null, rule: null, days: 7 } }), () => ({ status: 200, body: detail() })));
    const link = s.dom.one("a.la-run-id")!;
    expect(link.getAttribute("href")).toBe("/lead-automation?status=failed&run=9");
    const n = s.calls.length;
    s.run(`window.history.pushState({}, "", new URL("/lead-automation?status=failed&run=9", "https://outbound-deck.test")); route()`);
    await s.clock.flush();
    expect(s.calls.slice(n).map((c) => c.url)).toEqual(["/api/lead-automation/runs/9"]);
    expect(s.run("laUi.run")).toBe("9");
    expect(s.dom.query("tr.la-run").length).toBe(1);
  });
});

// ── Run detail (task 7, mockup E) ───────────────────────────────────────────

const C_FULL = { pulled: 4200, filtered_out: 2910, eligible: 1290, verified: 1012, loaded: 968, skipped_existing: 44, load_failed: 0 };

/** GET /runs/:id run object (handoff TASK-004-005 + task 7 fields). */
function detailRun(over: Record<string, unknown> = {}) {
  return {
    ...run(4812, { origin: "engine", origin_label: "Outbound Deck", reporter: null, campaign_name: "LEGACY · CloudPeak · BuiltWith",
      brand: "cloudpeak", brand_label: "CloudPeak", technologies: ["Shopify", "WooCommerce-Checkout"], countries_text: "4 countries",
      stage: "loading", stage_label: "Loading", counts: C_FULL, goal: 1000, started_text: "Dec 3, 6:05 PM PT", duration_text: "24 min 44 s" }),
    filter_breakdown: [{ reason: "duplicate_domain", label: "Already loaded before (same domain)", count: 1492 },
      { reason: "country", label: "Outside the demo countries", count: 610 }, { reason: "free_mail", label: "Free-mail address only", count: 420 }],
    verify_breakdown: [{ result: "ok", label: "ok — loaded or ready", count: 1012 }, { result: "ok_for_all", label: "ok_for_all (catch-all) — not loaded", count: 81 }],
    load_breakdown: { duplicated_leads: 31, in_blocklist: 9, invalid_email_count: 4 },
    load_rows: [{ key: "duplicated_leads", label: "Already in the workspace (duplicate lead)", count: 31 },
      { key: "in_blocklist", label: "On the Instantly block list", count: 9 }, { key: "invalid_email_count", label: "Invalid email address", count: 4 }],
    load_text: "31 duplicates · 9 on block list · 4 invalid",
    counts_text: "4,200 pulled, 2,910 filtered out, 1,290 eligible, 1,012 verified, 968 loaded, 44 already in the workspace, 0 failed to load.",
    origin_text: "Outbound Deck (automation engine)", countries: ["US", "CA", "GB", "IE"], campaign_known: true, counts_consistent: true,
    stock_before: 312, stock_after_text: "≈1,280", failure_reason: null, attempts: 0, finished_text: "Dec 3, 6:29 PM PT", heartbeat_text: "1 min ago",
    ...over,
  };
}
const EVENTS = [{ id: 1, at_text: "6:05:07 PM", kind: "created", stage: null, stage_label: null, text: "Run queued: stock 312 is below 500." },
  { id: 2, at_text: "6:29:51 PM", kind: "finished", stage: "loading", stage_label: "Loading", text: "968 loaded, 44 already in the workspace. Done." }];
const detail = (over: Record<string, unknown> = {}, events: unknown[] = EVENTS) => ({ ok: true, run: detailRun(over), events });

/** List answers + GET /runs/:id from `one(id)`. */
const withDetail = (runs: unknown, one: (id: string) => Resp): Responder => (c) => {
  const m = /^\/api\/lead-automation\/runs\/([^?]+)$/.exec(c.url);
  return m ? one(decodeURIComponent(m[1])) : both(summary(), runs)(c);
};
const go = async (s: Awaited<ReturnType<typeof boot>>, url: string) => {
  s.run(`window.history.pushState({}, "", new URL(${J(url)}, "https://outbound-deck.test")); route()`);
  await s.clock.flush();
};
const pairs = (html: string) => [...html.matchAll(/<dt>([^<]*)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map((m) => [m[1], m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()]);

describe("Lead Automation run detail: render helpers", () => {
  it("LA-UI-005 (MON-UNIT-056, MON-UX-E-001..005): header, funnel, three breakdowns, details, timeline; mismatch notice only when counts_consistent is false", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const html = String(s.run(`laDetailHtml(${J(detail())}, { brand: "cloudpeak", status: "", origin: "", campaign: "", days: "" })`));
    // Header: Back keeps the filters, Run #, pill, campaign · who, Open campaign (known campaign).
    expect(html).toContain('<a class="la-back" href="/lead-automation?brand=cloudpeak" data-la-act="back">← Back to run log</a>');
    expect(html).toMatch(/Run #4812 <span class="pill la-pill la-ok">Done<\/span><\/h1>/);
    expect(html).toContain("LEGACY · CloudPeak · BuiltWith · Outbound Deck (automation engine)</p>");
    expect(html).toContain('<p class="la-d-meta">took 24 min 44 s</p>');
    expect(html).toContain('href="/cold-campaigns">Open campaign in Cold Emailing Campaigns</a>');
    // Funnel: four tiles with separators and sub-lines; Loaded green.
    const tiles = [...html.matchAll(/la-tile-label">([^<]*)<\/div><div class="la-f-value">([^<]*)<\/div><div class="la-tile-sub">([^<]*)</g)].map((m) => m.slice(1));
    expect(tiles).toEqual([["Pulled", "4,200", "from BuiltWith"], ["Filtered out", "2,910", "1,290 eligible"],
      ["Verified", "1,012", "strict “ok” only"], ["Loaded", "968", "goal 1,000 · 44 already in the workspace"]]);
    expect(html).toContain('<div class="la-f-tile la-f-ok"><div class="la-tile-label">Loaded');
    expect(html).toContain('aria-label="4,200 pulled, 2,910 filtered out');
    // Breakdowns: labels, counts in the server's order, the card totals.
    const bars = [...html.matchAll(/la-bars-label">([^<]*)<\/span>[\s\S]*?width:(\d+)%[\s\S]*?<b class="num">([^<]*)</g)].map((m) => m.slice(1));
    expect(bars).toEqual([["Already loaded before (same domain)", "100", "1,492"], ["Outside the demo countries", "41", "610"],
      ["Free-mail address only", "28", "420"], ["ok — loaded or ready", "100", "1,012"], ["ok_for_all (catch-all) — not loaded", "8", "81"],
      ["Already in the workspace (duplicate lead)", "100", "31"], ["On the Instantly block list", "29", "9"], ["Invalid email address", "13", "4"]]);
    expect(html).toContain('<h2>Why records were filtered out</h2><span class="la-card-note">2,910</span>');
    expect(html).toContain('<h2>Verification</h2><span class="la-card-note">1,290 eligible</span>');
    // Details + timeline.
    expect(pairs(html)).toEqual([["Origin", "Outbound Deck (automation engine)"], ["Trigger", "Reported"], ["Source", "BuiltWith"],
      ["Technologies", "Shopify WooCommerce-Checkout"], ["Countries", "US, CA, GB, IE"], ["Started", "Dec 3, 6:05 PM PT"],
      ["Finished", "Dec 3, 6:29 PM PT · 24 min 44 s"], ["Stock before", "312 unsent"], ["Stock after", "≈1,280 unsent"],
      ["Instantly skipped", "31 duplicates · 9 on block list · 4 invalid"], ["Run key", "k-4812"]]);
    expect([...html.matchAll(/la-tl-at">([^<]*)<\/span><span class="la-tl-text">([^<]*)</g)].map((m) => m.slice(1))).toEqual([
      ["6:05:07 PM", "Run queued: stock 312 is below 500."], ["6:29:51 PM", "968 loaded, 44 already in the workspace. Done."]]);
    expect(html).not.toContain("counts do not add up");
    expect(html).not.toContain("la-d-alert");
    // Contradictory counters: shown as reported + the notice (spec 14, MON-E2E-019).
    const bad = String(s.run(`laDetailHtml(${J(detail({ counts_consistent: false, counts: { ...C_FULL, pulled: 100, filtered_out: 10, eligible: 50 },
      counts_text: "100 pulled, 10 filtered out, 50 eligible." }))}, {})`));
    expect(bad).toContain("These counts do not add up.");
    expect(bad).toContain("the loader reported them: 100 pulled, 10 filtered out, 50 eligible.");
    expect(bad).toContain('la-f-value">100<');
  });

  it("LA-UI-005 sparse (MON-E2E-023/026): an external run with no breakdowns says 'not reported'; unknown campaign has no link; '—' for engine-only fields", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const sparse = detail({ origin: "script", origin_label: "Script", reporter: "lg_refill.py", origin_text: "Script · lg_refill.py",
      campaign_known: false, campaign_name: "Some other list", brand_label: null, source_label: null, technologies: [], countries: [], countries_text: null,
      counts: { pulled: 300, filtered_out: null, eligible: null, verified: null, loaded: null, skipped_existing: null, load_failed: null }, goal: null,
      filter_breakdown: [], verify_breakdown: [], load_breakdown: null, load_rows: [], load_text: null, stock_before: null, stock_after_text: null }, []);
    const html = String(s.run(`laDetailHtml(${J(sparse)}, {})`));
    expect(html).not.toContain("Open campaign");
    expect(html).toContain("Some other list · reported by Script · lg_refill.py</p>");
    expect(html.match(/Not reported by this run\./g)!.length).toBe(3);
    expect(html).not.toContain("la-bars");
    expect(html).toContain("No events recorded.");
    const tiles = [...html.matchAll(/la-f-value">([^<]*)</g)].map((m) => m[1]);
    expect(tiles).toEqual(["300", DASH, DASH, DASH]);
    const p = Object.fromEntries(pairs(html));
    expect([p.Technologies, p.Countries, p["Stock before"], p["Stock after"], p["Instantly skipped"]]).toEqual([DASH, DASH, DASH, DASH, DASH]);
    // A breakdown reported with nothing skipped is not "not reported".
    const none = String(s.run(`laDetailHtml(${J(detail({ load_breakdown: { duplicated_leads: 0 }, load_rows: [], load_text: null }))}, {})`));
    expect(none).toContain("Nothing was skipped.");
  });

  it("LA-UI-005 failure (MON-E2E-004): stage + reason + code; the reporter's own words when the text does not carry them; stalled sentence; escaping", async () => {
    const s = await boot("/lead-automation", both(summary(), runsBody([])));
    const failed = String(s.run(`laDetailHtml(${J(detail({ status: "failed", display_status: "failed", status_label: "Failed", level: "dead",
      stage: "verifying", stage_label: "Verifying", failure_code: "elv_out_of_credits", failure_reason: "402 from ELV",
      failure_text: "EmailListVerify refused the list: the account is out of credits." }))}, {})`));
    expect(failed).toContain('<div class="la-d-alert la-d-dead" role="note"><b>Failed at Verifying</b><p>EmailListVerify refused the list: the account is out of credits.</p>');
    expect(failed).toContain("Code: elv_out_of_credits · Reported reason: 402 from ELV");
    expect(failed).toContain("Stage: Verifying · took 24 min 44 s");
    const own = String(s.run(`laDetailHtml(${J(detail({ display_status: "partial", status_label: "Partial", level: "warn", stage_label: "Loading",
      failure_code: "reported", failure_reason: "chunk 3 refused", failure_text: "chunk 3 refused" }))}, {})`));
    expect(own).toContain("<b>Partly failed at Loading</b><p>chunk 3 refused</p>");
    expect(own).not.toContain("Reported reason");
    const stalled = String(s.run(`laDetailHtml(${J(detail({ status: "running", display_status: "stalled", status_label: "Stalled", level: "warn",
      status_note: "No report from the loader for 2 h 41 min. It will be marked failed after 6 h.", finished_text: null }))}, {})`));
    expect(stalled).toContain("<b>Stalled</b><p>No report from the loader for 2 h 41 min.");
    expect(Object.fromEntries(pairs(stalled))).toMatchObject({ Finished: "Still running", "Last report": "1 min ago" });
    expect(stalled).toContain("running for 24 min 44 s");
    const evil = String(s.run(`laDetailHtml(${J(detail({ campaign_name: "<script>x</script>", origin_text: "<img src=x>", run_key: "<b>",
      failure_code: "x", failure_text: "<i>boom</i>", countries: ["<u>"] }, [{ id: 1, at_text: "<s>", text: "<script>y</script>" }]))}, {})`));
    expect(evil).not.toMatch(/<script|<img|<i>|<u>|<s>|<b>&/);
    expect(evil).toContain("&lt;script&gt;x&lt;/script&gt;");
  });
});

describe("Lead Automation run detail: open, close, deep link, 404", () => {
  it("LA-E2E-004 / MON-E2E-011 (unit): a row opens the detail (list hidden, title focused); Escape goes Back; Back shows the list with the focus on that row", async () => {
    const F = { status: null, origin: null, brand: "cloudpeak", campaign: null, rule: null, days: 7 };
    const s = await boot("/lead-automation?brand=cloudpeak", withDetail(runsBody([run(7), run(9)], { filters: F }),
      (id) => ({ status: 200, body: detail({ id: Number(id) }) })));
    s.run("window.history.back = () => { window.__backs = (window.__backs || 0) + 1; }");
    const n = s.calls.length;
    await go(s, "/lead-automation?brand=cloudpeak&run=9");
    expect(s.calls.slice(n).map((c) => c.url)).toEqual(["/api/lead-automation/runs/9"]);
    expect(s.dom.one("#la-list")!.hidden).toBe(true);
    expect(s.dom.one("#la-detail")!.hidden).toBe(false);
    expect(s.dom.one("#la-detail")!.innerHTML).toContain("Run #9 ");
    expect(s.active().id).toBe("la-d-title");
    expect(s.dom.one(".la-back")!.getAttribute("href")).toBe("/lead-automation?brand=cloudpeak");
    // Escape while open: a real history Back (the list entry keeps brand=cloudpeak).
    s.run(`laKey({ key: "Escape", defaultPrevented: false, preventDefault() {} })`);
    expect(s.run("window.__backs")).toBe(1);
    // ...which arrives as popstate -> route() on the list URL.
    s.run(`window.history.replaceState({}, "", new URL("/lead-automation?brand=cloudpeak", "https://outbound-deck.test")); route()`);
    await s.clock.flush();
    expect(s.dom.one("#la-list")!.hidden).toBe(false);
    expect(s.dom.one("#la-detail")!.hidden).toBe(true);
    expect(s.calls.length).toBe(n + 1); // no list re-read
    expect(s.active().className).toBe("la-run-id");
    expect(s.active().closest(".la-run")!.getAttribute("data-run-id")).toBe("9");
    // The Back link does the same; Escape with the list showing does nothing.
    await go(s, "/lead-automation?brand=cloudpeak&run=7");
    s.dom.one(".la-back")!.fire("click");
    expect(s.run("window.__backs")).toBe(2);
    s.run(`window.history.replaceState({}, "", new URL("/lead-automation?brand=cloudpeak", "https://outbound-deck.test")); route()`);
    s.run(`laKey({ key: "Escape", defaultPrevented: false, preventDefault() {} })`);
    expect(s.run("window.__backs")).toBe(2);
  });

  it("MON-E2E-004 (unit): a deep link opens the detail directly and loads the list behind it; Back to run log pushes the filtered list URL", async () => {
    const F = { status: null, origin: null, brand: "cloudpeak", campaign: null, rule: null, days: 7 };
    const s = await boot("/lead-automation?brand=cloudpeak&run=9", withDetail(runsBody([run(9)], { filters: F }), () => ({ status: 200, body: detail({ id: 9 }) })));
    expect(s.gets("/api/lead-automation/runs/9").length).toBe(1);
    expect(s.gets("/api/lead-automation/runs?").length).toBe(1);
    expect(s.dom.one("#la-list")!.hidden).toBe(true);
    expect(s.dom.one("#la-detail")!.innerHTML).toContain("Why records were filtered out");
    s.dom.one(".la-back")!.fire("click");
    await s.clock.flush();
    expect(s.location.pathname + s.location.search).toBe("/lead-automation?brand=cloudpeak");
    expect(s.dom.one("#la-list")!.hidden).toBe(false);
    expect(s.dom.query("tr.la-run").length).toBe(1);
  });

  it("MON-INT-006 (unit): an unknown or pruned id shows the 404 sentence with the way back; another error offers Try again", async () => {
    let answer: Resp = { status: 404, body: { ok: false, error: "not_found" } };
    const s = await boot("/lead-automation?run=4000", withDetail(runsBody([run(9)]), () => answer));
    const det = s.dom.one("#la-detail")!.innerHTML;
    expect(det).toContain("Run #4000");
    expect(det).toContain("That run does not exist, or it was removed by the retention rule.");
    expect(det).toContain('href="/lead-automation"');
    expect(det).not.toContain("Try again");
    expect(String(s.run(`laDetailMissingHtml("abc", "not_found", {})`))).toContain("Run not found");
    answer = { status: 503, body: { ok: false, error: "lead_automation_unavailable" } };
    await go(s, "/lead-automation?run=4001");
    expect(s.dom.one("#la-detail")!.innerHTML).toContain("Lead Automation data could not be read right now.");
    answer = { status: 200, body: detail({ id: 4001 }) };
    s.dom.query("[data-la-act]").find((b) => b.dataset.laAct === "detail-refresh")!.fire("click");
    await s.clock.flush();
    expect(s.dom.one("#la-detail")!.innerHTML).toContain("Run #4001 ");
  });

  it("LA-E2E-007 (unit, detail): the list poll pauses while a finished run is open; a live run's detail re-reads itself every tick", async () => {
    const live = run(9, { status: "running", display_status: "running", status_label: "Running", level: "live", stage: "verifying" });
    let d = detail({ id: 9, status: "running", display_status: "running", finished_text: null });
    const s = await boot("/lead-automation", withDetail(runsBody([live, run(7)]), () => ({ status: 200, body: d })));
    expect(s.clock.live()).toBe(1);
    d = detail({ id: 7 });
    await go(s, "/lead-automation?run=7");
    expect(s.clock.live()).toBe(0);
    s.run(`window.history.replaceState({}, "", new URL("/lead-automation", "https://outbound-deck.test")); route()`);
    expect(s.clock.live()).toBe(1);
    d = detail({ id: 9, status: "running", display_status: "running", finished_text: null });
    await go(s, "/lead-automation?run=9");
    const lists = s.gets("/api/lead-automation/runs?").length;
    await s.clock.advance(30_000);
    expect(s.gets("/api/lead-automation/runs/9").length).toBe(2);
    expect(s.gets("/api/lead-automation/runs?").length).toBe(lists);
    // It finishes: the next read stops the poll.
    d = detail({ id: 9 });
    await s.clock.advance(30_000);
    expect(s.clock.live()).toBe(0);
    expect(s.dom.one("#la-detail")!.innerHTML).toContain('<span class="pill la-pill la-ok">Done</span>');
  });
});
