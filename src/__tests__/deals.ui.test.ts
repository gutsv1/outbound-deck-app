// SDR-UI-* for TASK-004-002 -- the Deals tab as it is actually drawn, in
// public/deals.js.
//
// ── HOW IT RUNS THE BROWSER CODE ──────────────────────────────────────────────
//
// The agents.ui.test.ts pattern: public/deals.js is a plain script in a shared
// global scope, so it is loaded into a node:vm context with app.js and
// status.js beneath it. THE REAL HELPERS COME WITH THEM -- esc(), nfmt(),
// agoFromMinutes(), formatDateTime() are the shipped implementations, which is
// what lets the escaping cases mean anything. boot() parks on a fetch that
// never settles. The render functions build HTML STRINGS and take no DOM.
//
// The rule these cases guard (spec §13.1 SDR-UI-001): every state drawn here is
// a SERVER state. `quiet`, `outcome`, `skip_reason`, `applied` arrive decided;
// this file maps them onto classes and words and repeats no threshold.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load(): (expr: string) => unknown {
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/deals", search: "" } },
  });
  for (const file of ["app.js", "status.js", "deals.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, {
      filename: file,
    });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}

/** Fresh per call: dealsUi is module state. */
function render(expr: string, vars: Record<string, unknown> = {}): string {
  const run = load();
  for (const [k, v] of Object.entries(vars)) run(`globalThis.${k} = ${JSON.stringify(v)}`);
  return String(run(expr));
}

const SRC = fs.readFileSync(new URL("../../public/deals.js", import.meta.url), "utf8");

// ── Fixtures, in the shapes spec §4.2–4.4 serve ──────────────────────────────

function lane(over: Record<string, unknown> = {}) {
  return {
    key: "westi", label: "Westi", brand: "Westpeak", pipeline_id: 12, stage_id: null,
    open: 412, held: 15, raised: 3, handoff: 6, lost_7d: 11, won_7d: 0,
    fu: [120, 60, 30, 51, 40, 26], quiet: false,
    last_event_at: "2026-09-25T15:01:44Z", last_event_minutes_ago: 2,
    last_cycle: { occurred_at: "2026-09-25T15:00:04Z", minutes_ago: 4,
      counts: { queue_added: 14, sends_needed: 22, losts: 4, holds: 6 }, budget_guard: false },
    ...over,
  };
}

const LAST_RUN = {
  id: 41, started_at: "2026-09-25T03:00:02Z", finished_at: "2026-09-25T03:00:19Z",
  outcome: "done", skip_reason: null, quota_level: "ok", quota_percent: 63,
  pages: 3, deals_scanned: 1312, in_scope: 1298,
  drift_status: 3, drift_stage: 1, untouched: 27, orphans: 2, last_error: null,
};

function reconcile(over: Record<string, unknown> = {}) {
  return { configured: true, last_run: LAST_RUN, last_run_hours_ago: 12,
    next_due_at: "2026-09-26T03:00:00Z", drift_count: 4, untouched_count: 27, orphan_count: 2, ...over };
}

const RAISED = {
  deal_id: 800153, lane: "westi", raised_at: "2026-09-25T13:10:00Z", raised_minutes_ago: 114,
  phase: "reply_processor", fu_count: 3, note: "Rue takeover requested — prospect asked for pricing",
  pd_title: "Dana Okafor — Demo Held", pd_stage_id: 79,
};

function overview(over: Record<string, unknown> = {}) {
  return {
    ok: true, generated_at: "2026-09-25T15:04:10Z",
    totals: { deals: 1312, open: 1180, raised: 7, held: 41, events_24h: 386 },
    lanes: [lane(), lane({ key: "inlu", label: "Inlu", brand: "Inlu", pipeline_id: null, quiet: true, last_event_minutes_ago: 192 })],
    raised: [RAISED],
    fu_distribution: { "0": 300, "1": 250, "2": 200, "3": 180, "4": 150, "5": 100 },
    lost_reasons: [{ reason: "cap_reached_close_if", n: 31 }, { reason: "opt_out", n: 9 }],
    cycles: [],
    reconcile: reconcile(),
    ...over,
  };
}

function event(over: Record<string, unknown> = {}) {
  return {
    id: 55120, event_id: "westi-800153-run-1", kind: "deal", agent: "westi",
    occurred_at: "2026-09-25T13:10:00Z", received_at: "2026-09-25T13:10:02Z", minutes_ago: 114,
    action: "raise_to_human", phase: "reply_processor", fu_count: 3, status: null,
    hold_reason: null, lost_reason: null, instantly_send_id: null,
    note: "Rue takeover requested", applied: true, session_id: "3b4e", run_id: "r19", ...over,
  };
}

// ── Lane cards ───────────────────────────────────────────────────────────────

describe("SDR-UI: lane cards draw the server's verdict", () => {
  it("SDR-UI-001: `quiet: true` from the server is the ONLY thing that makes a lane quiet", () => {
    const quiet = render("laneCard(l)", { l: lane({ quiet: true, last_event_minutes_ago: 192 }) });
    expect(quiet).toContain("is-quiet");
    expect(quiet).toContain("3 hours ago");
    // A lane 3 hours old that the server did NOT flag is not quiet here either.
    expect(render("laneCard(l)", { l: lane({ quiet: false, last_event_minutes_ago: 192 }) })).not.toContain("is-quiet");
    // The file repeats no threshold: LANE_QUIET_MINUTES (120) lives on the server.
    expect(SRC).not.toMatch(/\b120\b/);
    expect(SRC).not.toMatch(/minutes_ago\s*[<>]/);
  });

  it("SDR-UI-002: the FU histogram is six bars, proportional, tallest at 100%", () => {
    const html = render("laneCard(l)", { l: lane({ fu: [120, 60, 30, 51, 40, 26] }) });
    for (let i = 0; i < 6; i++) expect(html).toContain(`data-fu="${i}"`);
    expect(html.match(/data-fu="/g)?.length).toBe(6);
    expect(html).toMatch(/data-fu="0"[\s\S]*?height:100%/);
    expect(html).toMatch(/data-fu="1"[\s\S]*?height:50%/);
    expect(html).toMatch(/data-fu="2"[\s\S]*?height:25%/);
    // A lane with nothing open still draws six slots.
    const empty = render("laneCard(l)", { l: lane({ open: 0, fu: [0, 0, 0, 0, 0, 0] }) });
    expect(empty.match(/data-fu="/g)?.length).toBe(6);
    expect(empty).not.toContain("NaN");
  });

  it("SDR-UI-003: a raised row links the deal, names the lane and says how long ago", () => {
    const html = render("raisedRow(r)", { r: RAISED });
    expect(html).toContain('href="/deals/800153"');
    expect(html).toMatch(/dl-lane[^>]*>westi</);
    expect(html).toContain(render("agoFromMinutes(114)"));
    expect(html).toContain("3 / 5");
    expect(html).toContain("reply_processor");
  });
});

// ── Timeline ─────────────────────────────────────────────────────────────────

describe("SDR-UI: the per-deal timeline", () => {
  it("SDR-UI-004: an `other` action shows the other pill AND the raw string, escaped", () => {
    const html = render("timelineRow(e)", { e: event({ action: "other", raw_action: "scenario_q<b>" }) });
    expect(html).toMatch(/data-action="other"[^>]*>other</);
    expect(html).toContain("scenario_q&lt;b&gt;");
    // The timestamp is legitimately bold; the INJECTED tag must not survive.
    expect(html).not.toContain("scenario_q<b>");
    // The raw string may only be inside `raw` (the body as received, as JSON
    // text) -- still shown.
    const viaRaw = render("timelineRow(e)", { e: event({ action: "other", raw: JSON.stringify({ action: "wibble" }) }) });
    expect(viaRaw).toContain("wibble");
  });

  it("SDR-UI-005: an event that was NOT applied says so and is marked late", () => {
    const html = render("timelineRow(e)", { e: event({ action: "noop", applied: false }) });
    expect(html).toContain("is-late");
    expect(html).toContain("not applied");
    expect(render("timelineRow(e)", { e: event() })).not.toContain("is-late");
  });

  it("SDR-UI-005b: agent, action, Instantly send id and time are all on the row", () => {
    const html = render("timelineRow(e)", { e: event({ action: "fu_sent", fu_count: 3, instantly_send_id: "e4c1" }) });
    expect(html).toContain("westi");
    expect(html).toMatch(/data-action="fu_sent"/);
    expect(html).toContain("FU 3");
    expect(html).toContain("instantly e4c1");
    expect(html).toContain(render("formatDateTime('2026-09-25T13:10:00Z')"));
  });
});

// ── Reconcile ────────────────────────────────────────────────────────────────

describe("SDR-UI: the reconcile panel", () => {
  it("SDR-UI-006: a budget skip is an amber notice with the percentage and the findings' date", () => {
    const html = render("reconcilePanel(rc)", {
      rc: reconcile({
        last_run: { ...LAST_RUN, id: 42, started_at: "2026-09-25T03:00:01Z", finished_at: "2026-09-25T03:00:01Z",
          outcome: "skipped", skip_reason: "quota_amber", quota_level: "amber", quota_percent: 18, pages: 0, deals_scanned: 0 },
        last_done: { ...LAST_RUN, started_at: "2026-09-24T03:00:02Z", deals_scanned: 1301 },
        last_run_hours_ago: 12,
      }),
    });
    expect(html).toContain("notice-warn");
    expect(html).toContain("18 %");
    expect(html).toMatch(/skipped/i);
    expect(html).toContain("2026-09-24 03:00");
    expect(html).toContain("1,301");
    expect(html).toContain("data-reconcile-run");
  });

  it("SDR-UI-007: no run yet is a 'never run' pill and the next due time", () => {
    const html = render("reconcilePanel(rc)", { rc: reconcile({ last_run: null, last_run_hours_ago: null }) });
    expect(html).toContain("never run");
    expect(html).toContain("2026-09-26 03:00 UTC");
    expect(html).not.toContain("notice-warn");
  });

  it("SDR-UI-007b: 'Run reconcile now' is disabled while in flight and reports the outcome", () => {
    const run = load();
    run(`globalThis.rc = ${JSON.stringify(reconcile())}`);
    expect(String(run("reconcilePanel(rc)"))).toMatch(/data-reconcile-run="1"\s*>Run reconcile now</);
    run("dealsUi.reconcileBusy = true");
    expect(String(run("reconcilePanel(rc)"))).toMatch(/data-reconcile-run="1" disabled>Running…</);
    const parse = (s: unknown) => JSON.parse(String(s)) as { ok: boolean; html: string };
    expect(parse(run(`JSON.stringify(reconcileOutcome(200, { ok: true, run: { outcome: "done", deals_scanned: 12, untouched: 1 } }))`)).ok).toBe(true);
    const skipped = parse(run(`JSON.stringify(reconcileOutcome(200, { ok: true, run: { outcome: "skipped", skip_reason: "quota_red", quota_percent: 7, started_at: "2026-09-25T14:00:00Z" } }))`));
    expect(skipped.ok).toBe(false);
    expect(skipped.html).toContain("7 %");
    const denied = parse(run(`JSON.stringify(reconcileOutcome(403, { ok: false, error: "admin_required" }))`));
    expect(denied.ok).toBe(false);
    expect(denied.html).toMatch(/administrator/);
    expect(denied.html).toMatch(/Nothing ran/);
  });
});

// ── Whole-page states ────────────────────────────────────────────────────────

describe("SDR-UI: the overview's states", () => {
  it("SDR-UI-008: the 503 shape (`lanes` absent) draws 'database is unreachable' and does not throw", () => {
    const run = load();
    run(`globalThis.b = { ok: false, error: "deals_unavailable", last_error: "D1_ERROR: no such table: sdr_deals" }`);
    expect(() => run("paintDeals(b)")).not.toThrow();
    const html = String(run("dealsHtml(b)"));
    expect(html).toMatch(/database is unreachable/i);
    expect(html).toContain("no such table: sdr_deals");
    expect(html).toMatch(/not the agents/);
  });

  it("SDR-UI-011: nothing reported yet is the empty state, with the lanes and a never-run reconcile", () => {
    const body = overview({
      totals: { deals: 0, open: 0, raised: 0, held: 0, events_24h: 0 },
      lanes: [lane({ open: 0, held: 0, raised: 0, handoff: 0, fu: [0, 0, 0, 0, 0, 0], quiet: true, last_event_minutes_ago: null, last_cycle: null })],
      raised: [], lost_reasons: [],
      reconcile: reconcile({ last_run: null, last_run_hours_ago: null }),
    });
    const html = render("dealsHtml(b)", { b: body });
    expect(html).toContain("Nothing reported yet");
    expect(html).toContain("/api/ingest/sdr-event");
    expect(html).toContain('data-lane="westi"');
    expect(html).toContain("no events");
    expect(html).toContain("No deal is waiting for a human");
    expect(html).toContain("never run");
  });

  it("SDR-UI-012: a populated overview draws the headline, every lane, the raised list, lost reasons and reconcile", () => {
    const html = render("dealsHtml(b)", { b: overview() });
    expect(html).toContain("7 deals raised to a human");
    expect(html).toContain("1 of 2 lanes reporting");
    expect(html).toContain("Inlu quiet since 3 hours ago");
    expect(html.match(/class="panel dl-lane/g)?.length).toBe(2);
    expect(html).toContain('href="/deals/800153"');
    expect(html).toContain("cap_reached_close_if");
    expect(html).toContain("40 deals");
    expect(html).toMatch(/data-run="done"/);
    expect(html).toContain("3 status");
    expect(html).toContain('href="/deals/drift"');
    expect(html).not.toContain("Nothing reported yet");
  });

  it("SDR-UI-009: every string field is escaped -- a note, a lane label, a pd_title", () => {
    const body = overview({
      lanes: [lane({ label: "<script>alert(1)</script>", brand: "<img src=x>" })],
      raised: [{ ...RAISED, note: "<script>x</script>", pd_title: "<script>y</script>" }],
      lost_reasons: [{ reason: "<script>z</script>", n: 1 }],
    });
    const html = render("dealsHtml(b)", { b: body });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    const tl = render("timelineRow(e)", { e: event({ note: "<script>n</script>", agent: "<b>a</b>" }) });
    expect(tl).not.toContain("<script>");
    expect(tl).not.toContain("<b>a");
  });
});

// ── Drift, cycles, errors ────────────────────────────────────────────────────

const DRIFT = {
  ok: true,
  run: { id: 41, started_at: "2026-09-25T03:00:02Z", finished_at: "2026-09-25T03:00:19Z", outcome: "done", deals_scanned: 1312 },
  items: [
    { deal_id: 800153, lane: "westi", kind: "status", bot_value: "open", pipedrive_value: "lost", pd_title: "Dana Okafor — Demo Held", pd_stage_id: 79, detected_at: "2026-09-25T03:00:18Z" },
    { deal_id: 901002, lane: null, kind: "untouched", bot_value: null, pipedrive_value: "open · stage 431 · 9d", pd_title: "Acme — SDR-safe", pd_stage_id: 431, detected_at: "2026-09-25T03:00:18Z" },
    { deal_id: 800127, lane: "plqi", kind: "orphan", bot_value: "open · FU 2", pipedrive_value: null, pd_title: null, pd_stage_id: null, detected_at: "2026-09-25T03:00:18Z" },
  ],
  total: 33,
};

describe("SDR-UI: drift, cycles and the error states", () => {
  it("SDR-UI-013: the drift list shows the run, the kind chips, and each bot/Pipedrive pair", () => {
    const html = render("driftHtml(b)", { b: DRIFT });
    expect(html).toContain("1,312");
    expect(html).toContain('data-drift-kind="status"');
    expect(html).toContain('data-drift-kind="untouched"');
    expect(html).toContain('href="/deals/800153"');
    expect(html).toMatch(/data-kind="status"[^>]*>status</);
    expect(html).toContain("no bot event");
    expect(html).toContain("not listed");
    expect(html).toContain("30 more not shown");
    // Filtering by kind is local to the browser.
    const run = load();
    run(`globalThis.b = ${JSON.stringify(DRIFT)}`);
    run(`dealsUi.driftKind = "orphan"`);
    const only = String(run("driftHtml(b)"));
    expect(only).toContain('href="/deals/800127"');
    expect(only).not.toContain('href="/deals/800153"');
  });

  it("SDR-UI-013b: before any run, the drift page says so and offers the button", () => {
    const html = render("driftHtml(b)", { b: { ok: true, run: null, items: [], total: 0 } });
    expect(html).toContain("No reconcile has run yet");
    expect(html).toContain("data-reconcile-run");
  });

  it("SDR-UI-010: a cycle row renders the counters, the quote, and when it was reported", () => {
    const html = render("cycleRow(c)", {
      c: { id: 9911, agent: "bry", occurred_at: "2026-09-25T15:00:04Z", minutes_ago: 4,
        counts: { queue_added: 14, sends_needed: 22, losts: 4, holds: 6 }, budget_guard: false,
        summary: "Final Manager report: <b>40</b> in Phase 1" },
    });
    expect(html).toContain("queue added <b>14</b>");
    expect(html).toContain("sends needed <b>22</b>");
    expect(html).toContain("dl-cycle-quote");
    expect(html).toContain("reported 4 minutes ago");
    expect(html).toContain("&lt;b&gt;40&lt;/b&gt;");
    expect(html).toMatch(/dl-lane[^>]*>bry</);
    const guard = render("cycleRow(c)", { c: { agent: "inlu", occurred_at: "2026-09-25T12:10:00Z", minutes_ago: 174, counts: {}, budget_guard: true, summary: "BUDGET GUARD" } });
    expect(guard).toContain("is-guard");
    expect(guard).toContain("budget guard");
  });

  it("SDR-UI-014: a member and a dead database get their own sentences", () => {
    const forbidden = render("dealsFailureHtml(403, { ok: false, error: 'admin_required' })");
    expect(forbidden).toMatch(/administrator/i);
    expect(forbidden).toContain("403 admin_required");
    expect(forbidden).toContain('href="/status"');
    const down = render("dealsFailureHtml(503, { ok: false, error: 'deals_unavailable', last_error: 'D1_ERROR' })");
    expect(down).toMatch(/database is unreachable/i);
    expect(down).toContain("D1_ERROR");
    expect(render("dealsFailureHtml(500, { ok: false, error: 'server_error' })")).toContain("server_error");
  });

  it("SDR-UI-015: the rail offers Deals to an admin only, and the route refuses a member", () => {
    const run = load();
    run(`state.me = { role: "admin", name: "Pedro", email: "p@x", client_id: null, client_name: null }`);
    expect(String(run('rail("deals")'))).toMatch(/data-nav="deals"[^>]*aria-current="page"/);
    run(`state.me.role = "member"`);
    expect(String(run('rail("deals")'))).not.toContain('data-nav="deals"');
    // Fix round 7c (F121, on purpose): the path switch moved into routeNow(); route() wraps it.
    expect(String(run("String(routeNow)"))).toContain('viewForbidden("Deals", DEALS_WHY)');
    expect(String(run("DEALS_WHY"))).toMatch(/administrators/);
  });

  it("SDR-UI-016: no screen ever prints 'undefined', 'NaN' or '[object Object]'", () => {
    // The cheapest catch for a field the server renamed: every screen, with
    // the fixture and with the sparsest body the API can legally send.
    const deal = {
      ok: true,
      deal: { deal_id: 800153, lane: "westi", status: "open", phase: "reply_processor", fu_count: 3,
        last_action: "raise_to_human", hold_reason: null, raised_at: "2026-09-25T13:10:00Z", lost_reason: null,
        failed_at: null, person_email: "dana@acme.com", event_count: 9, first_seen_at: "2026-09-02T09:12:00Z",
        last_event_at: "2026-09-25T13:10:00Z", last_event_minutes_ago: 114,
        pipedrive: { status: "open", stage_id: 79, pipeline_id: 12, title: "Dana Okafor — Demo Held",
          owner_id: 1000107, updated_at: "2026-09-24T18:40:00Z", seen_at: "2026-09-25T03:00:11Z", seen_hours_ago: 12 } },
      drift: { kind: "status", bot_value: "open", pipedrive_value: "lost", detected_at: "2026-09-25T03:00:18Z" },
      events: [event(), event({ action: "other", raw_action: "scenario_q", applied: false })],
      events_truncated: true,
    };
    const bare = { ...deal, deal: { ...deal.deal, pipedrive: null, raised_at: null, person_email: null }, drift: null, events: [], events_truncated: false };
    const screens = [
      render("dealsHtml(b)", { b: overview() }),
      render("dealsHtml(b)", { b: overview({ reconcile: reconcile({ configured: false, last_run: null }) }) }),
      render("driftHtml(b)", { b: DRIFT }),
      render("cyclesHtml(b)", { b: { ok: true, cycles: [{ agent: "bry", occurred_at: "2026-09-25T15:00:04Z", minutes_ago: 4, counts: {}, budget_guard: false, summary: null }] } }),
      render("cyclesHtml(b)", { b: { ok: true, cycles: [] } }),
      render("dealHtml(b)", { b: deal }),
      render("dealHtml(b)", { b: bare }),
    ];
    for (const html of screens) {
      expect(html).not.toMatch(/undefined|NaN|\[object Object\]/);
    }
    expect(screens[5]).toContain("Drift.");
    expect(screens[5]).toContain("Only the newest");
    expect(screens[6]).toContain("Not seen by a reconcile yet");
  });
});
