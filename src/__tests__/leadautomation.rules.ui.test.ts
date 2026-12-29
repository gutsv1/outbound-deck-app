// ENG-UNIT-040, LA-UI-008..010, ENG-UX-B/C/D/G (render + flows) -- the Phase 2
// rules UI of the Lead Automation page (public/larulesui.js, laruledialog.js,
// laruleact.js) in node:vm (helpers/spa.ts).
//
// WHY THIS FILE EXISTS: the rules UI must draw the server's words, limits and
// levels (rule views, rule_form, run detail; handoff TASK-004-021), send the
// exact write bodies of TASK-004-017, show every refusal in words inside the
// dialog that caused it, and vanish completely while engine.available is
// false (prod behaviour while LA_ENGINE_AVAILABLE is false must not change).
// rule_form comes from the real ruleFormBlock() so the shapes cannot drift.

import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { ruleFormBlock } from "../larules";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const pub = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
const J = (v: unknown) => JSON.stringify(v);
const SCRIPTS = ["leadautomation.js", "larulesui.js", "laruledialog.js", "laruleact.js"];
type Json = Record<string, unknown>;

function camp(over: Json) {
  return {
    campaign_id: "c", name: "x", brand: "cloudpeak", brand_label: "CloudPeak", workspace: "westpeak", status: 1, status_text: "Active",
    sendable: true, unsent: 312, unsent_capped: false, unsent_text: "312", days_left_text: "<1 day", stock_level: "ok",
    bounce_window: "lifetime", bounce_pct: null, bounce_text: "1.4% lifetime", bounce_level: "ok", synced_text: "22 min ago", stale: false, rule: null,
    ...over,
  };
}

function rule(id: number, over: Json = {}) {
  return {
    id, name: "CloudPeak · Shopify + Woo", campaign_id: "c-1", campaign_name: "LEGACY · CloudPeak · BuiltWith", brand: "cloudpeak",
    brand_label: "CloudPeak", workspace: "westpeak", technologies: ["Shopify", "WooCommerce-Checkout"], countries: ["US", "CA", "GB", "IE"],
    countries_text: "4 countries", min_unsent: 500, daily_cap: 2000, require_first_name: false, state: "enabled", state_label: "Enabled",
    disabled_reason: null, disabled_text: null, consecutive_failures: 0, loaded_today: 968, cap_left_today: 1032,
    last_check: { result: "stock_ok", text: "Stock at or above the minimum.", at_text: "22 min ago" }, last_run: null, open_run: null,
    source_left: [], notices: [], updated_by: "pedro@westpeak.example", updated_text: "Dec 3",
    ...over,
  };
}

const ENGINE_ON = { available: true, enabled: true, configured: { builtwith: true, elv: true, slack: true, instantly: { westpeak: true } }, changed_by: null, changed_text: null };

function summary(over: Json = {}) {
  return {
    ok: true, generated_at: "2026-12-04T02:00:00.000Z", engine: ENGINE_ON,
    tiles: {
      window_days: 7, window_text: "7 days", runs: 41, running: 1, stalled: 0, failed: 3, partial: 1, loaded: 18440,
      loaded_24h: 3120, last_run_text: "12 min ago", last_failure_text: "3 h ago", stalled_text: null, last_run_ref: "#4813 · Inlume",
    },
    window_options: [{ days: 7, label: "Last 7 days" }],
    tech_slots: {
      used: 2, limit: 190, level: "ok", used_text: "2 / 190", period_start: "2026-12-01", period_end: "2026-12-31", period_text: "Dec 1 – Dec 31",
      technologies: [{ tech: "Shopify", first_used_text: "Dec 1", calls: 41, via: "outbound-deck" }, { tech: "HubSpot", first_used_text: "Dec 2", calls: 1, via: "reported" }],
    },
    campaigns: [
      camp({ campaign_id: "c-1", name: "LEGACY · CloudPeak · BuiltWith", stock_level: "low", rule: { id: 1, state: "enabled", threshold: 500, text: "Below 500 → top up" } }),
      camp({ campaign_id: "c-4", name: "LEGACY · CloudPeak · Store Leads", unsent_text: "1,500+" }),
      camp({ campaign_id: "c-5", name: "LEGACY · Pelican · BuiltWith", brand: "pelicaniq", brand_label: "PelicanIQ", workspace: "pelicaniq" }),
    ],
    rules: [rule(1)], rule_form: ruleFormBlock(), can: { edit: true, action: true },
    ...over,
  };
}

const runsBody = (runs: unknown[]) => ({ ok: true, filters: { status: null, origin: null, brand: null, campaign: null, rule: null, days: 7 }, runs, next_before: null, total: runs.length });

/** GET /runs/:id of an engine run in verifying (mockup C). */
function liveRun(over: Json = {}) {
  return {
    ok: true,
    run: {
      id: 4813, origin: "engine", origin_label: "Outbound Deck", rule_id: 2, rule_name: "Inlume · Clinics", campaign_name: "LEGACY · Inlume · BuiltWith",
      technologies: ["Mindbody", "Jane-App"], status: "running", display_status: "running", status_label: "Running", level: "live",
      stage: "verifying", stage_label: "Verifying", goal: 1000, started_by: "Run now · pedro@westpeak.example", started_ago_text: "6 min ago",
      stage_help: "Checking 790 addresses with EmailListVerify. This step can take up to 25 minutes. The page updates by itself.",
      counts: { pulled: 2400, filtered_out: 1610, eligible: 790, verified: null, loaded: null, skipped_existing: null, load_failed: null },
      ...over,
    },
    events: [],
  };
}

type Writes = (c: Call) => Resp | undefined;
/** GETs answer summary / runs / run detail; non-GETs go to `writes` (default 200 {ok}). */
function responder(sum: Json, opts: { runs?: unknown[]; live?: unknown; writes?: Writes } = {}) {
  return (c: Call): Resp => {
    if (c.method !== "GET") return (opts.writes && opts.writes(c)) || { status: 200, body: { ok: true } };
    if (/^\/api\/lead-automation\/runs\/\d+/.test(c.url)) return { status: 200, body: opts.live ?? liveRun() };
    if (c.url.startsWith("/api/lead-automation/runs")) return { status: 200, body: runsBody(opts.runs ?? []) };
    return { status: 200, body: sum };
  };
}
const boot = (sum: Json, opts: Parameters<typeof responder>[1] = {}) => bootSpa("/lead-automation", SCRIPTS, responder(sum, opts));
/** The fake DOM keeps each container's own markup: read the painted parts. */
const html = (s: Awaited<ReturnType<typeof boot>>) =>
  ["#la-list", "#la-top", "#la-acts", "#la-rules", "#la-dialog"].map((k) => s.dom.one(k)?.innerHTML ?? "").join("\n");
const dialog = (s: Awaited<ReturnType<typeof boot>>) => s.dom.one("#la-dialog")!.innerHTML;
const writes = (s: Awaited<ReturnType<typeof boot>>) => s.calls.filter((c) => c.method !== "GET");

describe("Lead Automation rules UI: render", () => {
  it("ENG-UNIT-040 (LA-UI-014): every rules / engine code is a sentence, with the body's details", async () => {
    const s = await boot(summary());
    const codes = ["confirm_required", "cause_still_present", "category_table_missing", "not_configured", "run_active", "engine_off",
      "rule_disabled", "daily_cap_reached", "campaign_not_active", "campaign_has_rule", "campaign_not_found", "action_required",
      "invalid_rule", "not_found", "tech_slots_full", "rule_changed", "engine_unavailable", "invalid_body"];
    for (const code of codes) {
      const t = String(s.run(`laErrorText(${J(code)})`));
      expect(t, code).not.toContain(code);
      expect(t, code).not.toMatch(/^Something went wrong/);
      expect(t, code).toMatch(/\.$/);
    }
    expect(String(s.run(`laErrorText("not_configured", ${J({ missing: ["builtwith", "elv", "instantly_pelicaniq"] })})`)))
      .toBe("The engine cannot be turned on. Missing: the BuiltWith API key, the EmailListVerify API key, the Instantly key for the pelicaniq workspace.");
    expect(String(s.run(`laErrorText("cause_still_present", ${J({ reason: "bounce_rate" })})`))).toContain("bounce rate over the last 24 hours is still at or above the limit");
    expect(String(s.run(`laErrorText("tech_slots_full", ${J({ used: 189, limit: 190, new_count: 2 })})`))).toContain("2 new BuiltWith technologies, but 189 / 190 slots");
    expect(String(s.run(`laErrorText("weird_code")`))).toBe("Something went wrong while loading Lead Automation (weird_code).");
  });

  it("LA-UI-010: engine.available false hides the switch, + New rule, the rules card, banners and the live panel (no extra GET)", async () => {
    const dark = summary({ engine: { ...ENGINE_ON, available: false, enabled: false }, rules: [rule(1, { state: "auto_disabled", open_run: { id: 9, status: "running" } })] });
    delete (dark as Json).rule_form;
    const s = await boot(dark);
    const h = html(s);
    for (const bad of ["la-engine", "la-new-rule", "<h2>Top-up rules", "la-rules-card", "la-auto-banner", "la-live", "data-lar"]) expect(h, bad).not.toContain(bad);
    expect(h).toContain("Monitoring only for now");
    expect(h).toContain('id="la-refresh"');
    expect(s.gets("/api/lead-automation/runs/")).toEqual([]);
    expect(s.clock.live()).toBe(0);
  });

  it("ENG-UX-D-001: header = Engine switch (On / Off), Refresh, + New rule", async () => {
    const s = await boot(summary());
    const acts = s.dom.one("#la-acts")!.innerHTML;
    expect(acts.indexOf('id="la-engine"')).toBeLessThan(acts.indexOf('id="la-refresh"'));
    expect(acts.indexOf('id="la-refresh"')).toBeLessThan(acts.indexOf('id="la-new-rule"'));
    expect(acts).toMatch(/role="switch" aria-checked="true"/);
    expect(acts).toContain('la-engine-word is-on">On<');
    const off = String(s.run(`laEngineSwitchHtml(${J(summary({ engine: { ...ENGINE_ON, enabled: false } }))})`));
    expect(off).toMatch(/aria-checked="false"/);
    expect(off).toContain(">Off<");
  });

  it("LA-UI-009: can.action false hides Run now, toggles and the switch; can.edit false hides + New rule and Edit", async () => {
    const s = await boot(summary({ can: { edit: true, action: false } }));
    const h = html(s);
    expect(h).toContain('id="la-new-rule"');
    expect(h).toContain('data-lar="edit"');
    for (const bad of ['data-lar="run"', 'data-lar="toggle"', 'id="la-engine"', "Run now"]) expect(h, bad).not.toContain(bad);
    expect(h).toContain('id="la-engine-state"');
    const ro = String(s.run(`laRulesHtml(${J(summary({ can: { edit: false, action: false } }))})`)) +
      String(s.run(`laActsHtml(${J(summary({ can: { edit: false, action: false } }))})`));
    expect(ro).not.toContain('data-lar="edit"');
    expect(ro).not.toContain("la-new-rule");
  });
});

describe("Lead Automation rules UI: table, banners, stock, run log", () => {
  it("ENG-UX-D-002 / LA-UI-008: columns, chips, server countries text, cap + today, Enabled pill, last check, check note", async () => {
    const all = rule(2, { name: "Inlume · Clinics", countries_text: "All 18 demo countries", daily_cap: 1000, loaded_today: 0 });
    const s = await boot(summary({ rules: [rule(1), all] }));
    const t = s.dom.one("#la-rules")!.innerHTML;
    const heads = [...t.matchAll(/<th[^>]*>([^<]*)</g)].map((m) => m[1]).filter(Boolean);
    expect(heads).toEqual(["Rule", "BuiltWith technologies", "Countries", "Min. unsent", "Daily cap", "State"]);
    expect(t).toContain("Checked twice an hour, after the stock sync");
    expect(t).toContain('<span class="la-chip">Shopify</span><span class="la-chip">WooCommerce-Checkout</span>');
    expect(t).toContain("<td>All 18 demo countries</td>");
    expect(t).toMatch(/<div>2,000<\/div><div class="la-sub">968 today<\/div>/);
    expect(t).toContain('<span class="pill la-pill la-ok">Enabled</span>');
    expect(t).toContain("Stock at or above the minimum. · checked 22 min ago");
    expect(t).toMatch(/data-lar="run" data-rule-id="1">Run now</);
    expect(t).toMatch(/role="switch" aria-checked="true" aria-label="Switch off rule CloudPeak/);
  });

  it("ENG-UX-C-004: open runs -> disabled Running… / Queued with the run line; engine off disables Run now with the reason", async () => {
    const s = await boot(summary({ rules: [rule(1, { open_run: { id: 4813, status: "running" } }), rule(2, { open_run: { id: 4814, status: "queued" } })] }));
    const t = s.dom.one("#la-rules")!.innerHTML;
    expect(t).toContain('<button type="button" class="btn-ghost la-run-now" disabled>Running…</button>');
    expect(t).toContain("Run #4813 in progress");
    expect(t).toContain('<button type="button" class="btn-ghost la-run-now" disabled>Queued</button>');
    expect(t).toContain("Run #4814 queued");
    const off = String(s.run(`laRulesHtml(${J(summary({ engine: { ...ENGINE_ON, enabled: false } }))})`));
    expect(off).toContain('disabled title="The engine switch is off.">Run now<');
  });

  it("ENG-UX-G-001/002: an auto-disabled rule -> red banner with the server reason, Auto-disabled pill, switch off, Run now disabled", async () => {
    const why = "Bounce rate reached 8% over the last 24 hours (8.6%).";
    const s = await boot(summary({ rules: [rule(1, { state: "auto_disabled", state_label: "Auto-disabled", disabled_reason: "bounce_rate", disabled_text: why })] }));
    const top = s.dom.one("#la-top")!.innerHTML;
    expect(top).toContain("Rule “CloudPeak · Shopify + Woo” was switched off automatically");
    expect(top).toContain(why + " No more leads will be added to LEGACY · CloudPeak · BuiltWith until an admin re-enables the rule.");
    expect(top.indexOf("la-auto-banner")).toBeLessThan(top.indexOf("la-tiles"));
    const t = s.dom.one("#la-rules")!.innerHTML;
    expect(t).toContain('<span class="pill la-pill la-dead">Auto-disabled</span><div class="la-note la-note-dead">' + why);
    expect(t).toMatch(/aria-checked="false" aria-label="Enable rule /);
    expect(t).toContain('disabled title="Enable the rule first.">Run now<');
  });

  it("notices: technology skipped, first-name fallback and used-up sources are listed under the state", async () => {
    const r = rule(1, {
      notices: [{ code: "builtwith_tech_limit", text: "WooCommerce-Checkout was skipped: BuiltWith's technology limit is reached." },
        { code: "first_name_fallback_missing", text: "The copy greets by first name but has no fallback." }],
      source_left: [{ tech: "Shopify", country: "GB", exhausted: true }, { tech: "Shopify", country: "US", exhausted: false }],
    });
    const t = String((await boot(summary())).run(`laRulesHtml(${J(summary({ rules: [r] }))})`));
    expect(t).toContain("<li>WooCommerce-Checkout was skipped: BuiltWith&#39;s technology limit is reached.</li>");
    expect(t).toContain("<li>The copy greets by first name but has no fallback.</li>");
    expect(t).toContain("<li>BuiltWith has nothing new left for Shopify (GB).</li>");
  });

  it("ENG-UX-D-004 / D-005: stock column = the server's rule text + Low pill; engine runs say Outbound Deck · rule “name”", async () => {
    const eng = { id: 4812, run_key: "la_x", origin: "engine", origin_label: "Outbound Deck", reporter: null, rule_id: 1, rule_name: "CloudPeak · Shopify + Woo",
      campaign_name: "LEGACY · CloudPeak · BuiltWith", brand_label: "CloudPeak", technologies: ["Shopify"], status: "skipped", display_status: "skipped",
      status_label: "Skipped", level: "muted", stage: "preflight", stage_label: "Preflight", counts: {}, failure_text: "Live stock 1,500+ is above the minimum (400).",
      started_text: "Dec 3", duration_text: "8 s" };
    const s = await boot(summary(), { runs: [eng] });
    const h = html(s);
    expect(h).toContain("Below 500 → top up");
    expect(h).toContain('<span class="pill la-pill la-warn">Low</span>');
    expect(h).toContain("Outbound Deck · rule “CloudPeak · Shopify + Woo”");
    expect(h).toContain('<div class="la-note">Live stock 1,500+ is above the minimum (400).</div>');
  });
});

describe("Lead Automation rules UI: live stage panel (mockup C)", () => {
  it("ENG-UX-C-001/002/003: title, pill, who / age / goal, five-step stepper, the server's stage sentence, counters", async () => {
    const s = await boot(summary());
    const p = String(s.run(`laLivePanelHtml(${J(summary())}, ${J(liveRun())})`));
    expect(p).toMatch(/>Run #4813<\/a> is in progress<\/h2><span class="pill la-pill la-live">Running · Verifying<\/span>/);
    expect(p).toContain('<div class="la-strong">LEGACY · Inlume · BuiltWith</div>');
    expect(p).toContain("Started by Run now · pedro@westpeak.example · 6 min ago · goal 1,000 leads");
    const steps = [...p.matchAll(/<li class="(is-\w+)"[^>]*>(\w+)<\/li>/g)].map((m) => [m[2], m[1]]);
    expect(steps).toEqual([["Preflight", "is-done"], ["Pull", "is-done"], ["Filter", "is-done"], ["Verify", "is-now"], ["Load", "is-next"]]);
    expect(p).toContain("Checking 790 addresses with EmailListVerify. This step can take up to 25 minutes. The page updates by itself.");
    const tiles = [...p.matchAll(/la-tile-label">([^<]*)<\/div><div class="la-live-value">([^<]*)<\/div><div class="la-tile-sub">([^<]*)</g)].map((m) => m.slice(1));
    expect(tiles).toEqual([["Pulled", "2,400", "Mindbody, Jane-App"], ["Filtered out", "1,610", "790 eligible"],
      ["Verified", "•••", "in progress"], ["Loaded", "—", "not started"]]);
    // Queued: every step upcoming; a finished run draws no panel.
    const q = String(s.run(`laLivePanelHtml(${J(summary())}, ${J(liveRun({ status: "queued", stage: null, stage_label: null, counts: {} }))})`));
    expect(q).not.toContain("is-now");
    expect(String(s.run(`laLivePanelHtml(${J(summary())}, ${J(liveRun({ status: "done" }))})`))).toBe("");
  });

  it("ENG-E2E-023 (UI half): an open run -> its detail is read, the panel shows, the poll runs; once it ends the panel goes and the poll stops", async () => {
    const open = summary({ rules: [rule(1, { open_run: { id: 4813, status: "running" } })] });
    const s = await boot(open);
    expect(s.gets("/api/lead-automation/runs/4813").length).toBe(1);
    expect(s.dom.one("#la-top")!.innerHTML).toContain('id="la-live"');
    expect(s.clock.live()).toBe(1);
    // Loading: the next poll reads the run again.
    s.respond(responder(open, { live: liveRun({ stage: "loading", stage_label: "Loading", counts: { pulled: 2400, filtered_out: 1610, eligible: 790, verified: 700, loaded: null } }) }));
    await s.clock.advance(30_000);
    expect(s.gets("/api/lead-automation/runs/4813").length).toBe(2);
    expect(s.dom.one("#la-top")!.innerHTML).toContain("Running · Loading");
    // Done: no open run left -> no panel, no timer.
    s.respond(responder(summary()));
    await s.clock.advance(30_000);
    expect(s.dom.one("#la-top")!.innerHTML).not.toContain('id="la-live"');
    expect(s.clock.live()).toBe(0);
  });
});

type S = Awaited<ReturnType<typeof boot>>;
const el = (s: S, sel: string) => { const e = s.dom.one(sel); if (!e) throw new Error("missing " + sel); return e; };
const click = async (s: S, sel: string) => { el(s, sel).fire("click"); await s.clock.flush(); };
const type = (s: S, sel: string, v: string) => { const e = el(s, sel); e.value = v; e.fire("input"); };
const pick = async (s: S, sel: string, v: string) => { const e = el(s, sel); e.value = v; e.fire("change"); await s.clock.flush(); };
/** A [data-lar] control by its act (+ data-i / data-rule-id); the fake DOM has no [a="v"] selectors. */
const act = (s: S, a: string, k?: { i?: number; rule?: number }) => {
  const e = s.dom.query("[data-lar]").find((x) => x.dataset.lar === a && (k?.i == null || x.dataset.i === String(k.i)) &&
    (k?.rule == null || x.dataset.ruleId === String(k.rule)));
  if (!e) throw new Error("missing act " + a);
  return e;
};
const press = async (s: S, a: string, k?: { i?: number; rule?: number }) => { act(s, a, k).fire("click"); await s.clock.flush(); };
const addTech = async (s: S, v: string) => { el(s, "#la-r-tech").focus(); type(s, "#la-r-tech", v); el(s, "#la-r-tech").fire("keydown", { key: "Enter" }); await s.clock.flush(); };

describe("Lead Automation rules UI: rule dialog (mockup B)", () => {
  it("ENG-UX-B-001/004/005: + New rule opens the dialog: title, intro, fields in order, US CA GB IE + '14 more', first-name OFF, draft notice", async () => {
    const s = await boot(summary());
    await click(s, "#la-new-rule");
    const d = dialog(s);
    expect(d).toContain('role="dialog" aria-modal="true" aria-labelledby="la-r-h"');
    expect(d).toContain('<h2 class="nudge-title" id="la-r-h">New top-up rule</h2>');
    expect(d).toContain("When this campaign’s unsent stock drops below the minimum, Outbound Deck adds verified BuiltWith leads to it. The rule is created switched off.");
    const labels = [...d.matchAll(/class="la-r-label"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(labels).toEqual(["Target campaign", "Rule name", "BuiltWith technologies (1 to 5)", "Countries", "Minimum unsent stock", "Daily cap",
      "Only load leads with a contact first name"]);
    expect([...d.matchAll(/<span class="la-r-chip">(\w+)<button/g)].map((m) => m[1])).toEqual(["US", "CA", "GB", "IE"]);
    expect(d).toContain(">14 more demo countries available<");
    expect(d).toMatch(/id="la-r-fn" role="switch" aria-checked="false"/);
    expect(d).toContain("Top up when fewer leads than this are waiting. Max 1,500.");
    expect(d).toContain("Most leads this rule may load per day (Pacific time).");
    expect(d).not.toContain("la-r-draft"); // the category table is approved
    expect(d).toMatch(/id="la-r-cancel"[^>]*>Cancel<\/button><button type="button" class="btn-primary" id="la-r-save" data-lar="save">Save rule</);
    expect(s.active().id).toBe("la-r-campaign");
    // Remove IE -> 15 more, and only demo countries are offered (no free text).
    await press(s, "country-x", { i: 3 });
    expect(dialog(s)).toContain(">15 more demo countries available<");
    const opts = [...dialog(s).matchAll(/<option value="([A-Z]{2})">/g)].map((m) => m[1]);
    expect(opts).toEqual(ruleFormBlock().demo_countries.filter((c) => !["US", "CA", "GB"].includes(c)));
    expect(opts).not.toContain("XX");
    await pick(s, "#la-r-country", "IE");
    expect(dialog(s)).toContain(">14 more demo countries available<");
    // The first-name toggle flips; Escape closes and focus goes back to + New rule; nothing was written.
    await click(s, "#la-r-fn");
    expect(dialog(s)).toMatch(/id="la-r-fn" role="switch" aria-checked="true"/);
    el(s, "#la-r-dialog").fire("keydown", { key: "Escape" });
    await s.clock.flush();
    expect(dialog(s)).toBe("");
    expect(s.active().id).toBe("la-new-rule");
    expect(writes(s)).toEqual([]);
  });

  it("ENG-UX-B-002: the picker lists only campaigns without a rule; picking one shows status, stock, bounce and the brand rule", async () => {
    const s = await boot(summary());
    await click(s, "#la-new-rule");
    const names = [...dialog(s).matchAll(/<option value="(c-\d)"[^>]*>([^<]*)</g)].map((m) => m[2]);
    expect(names).toEqual(["LEGACY · CloudPeak · Store Leads", "LEGACY · Pelican · BuiltWith"]);
    await pick(s, "#la-r-campaign", "c-4");
    const d = dialog(s);
    expect(d).toContain('<span class="pill la-pill la-ok">Active</span><span class="la-sub">1,500+ unsent · bounce 1.4% lifetime</span>');
    expect(d).toContain("Brand: CloudPeak · Instantly workspace: westpeak. Microsoft-hosted inboxes and low-fit business types are excluded for this brand.");
    await pick(s, "#la-r-campaign", "c-5");
    expect(dialog(s)).toContain("Brand: PelicanIQ · Instantly workspace: pelicaniq. Microsoft-hosted inboxes are excluded for this brand.");
  });

  it("ENG-UX-B-003: technology chips with × and the slot sentence against the server's used / limit (not a fixed number)", async () => {
    const s = await boot(summary());
    await click(s, "#la-new-rule");
    await addTech(s, "Shopify");
    await addTech(s, "Big  Commerce");
    let d = dialog(s);
    expect([...d.matchAll(/<span class="la-r-chip">([\w-]+)<button[^>]*data-lar="tech-x"/g)].map((m) => m[1])).toEqual(["Shopify", "Big-Commerce"]);
    expect(d).toContain(">Shopify is already counted this period. This rule uses 1 new slot (3 / 190 used).<");
    expect(s.active().id).toBe("la-r-tech");
    await addTech(s, "shopify");
    expect([...dialog(s).matchAll(/data-lar="tech-x"/g)].length).toBe(2);
    await press(s, "tech-x", { i: 1 });
    d = dialog(s);
    expect(d).toContain(">Shopify is already counted this period. This rule uses 0 new slots (2 / 190 used).<");
    // Another server limit, another denominator.
    const other = String(s.run(`laSlotSentence(${J({ tech_slots: { used: 49, limit: 50, technologies: [] } })}, ["A", "B"]).text`));
    expect(other).toBe("This rule uses 2 new slots (51 / 50 used).");
  });
});

describe("Lead Automation rules UI: saving a rule", () => {
  it("ENG-E2E-001 / ENG-UX-B-006: empty save names every blank field and sends nothing; daily cap 0 -> the server's error under Daily cap only; Save can't double-submit", async () => {
    let release: (r: Resp) => void = () => {};
    const s = await boot(summary());
    await click(s, "#la-new-rule");
    el(s, "#la-r-dialog");
    // Countries start filled; clear them to see every blank field at once.
    for (let i = 3; i >= 0; i--) await press(s, "country-x", { i });
    await click(s, "#la-r-save");
    const errs = [...dialog(s).matchAll(/id="la-r-err-(\w+)" role="alert">([^<]*)</g)].map((m) => m[1]);
    expect(errs).toEqual(["campaign_id", "name", "technologies", "countries", "min_unsent", "daily_cap"]);
    expect(s.active().id).toBe("la-r-campaign");
    expect(writes(s)).toEqual([]);
    // Fill it in; the server refuses daily_cap 0.
    await pick(s, "#la-r-campaign", "c-4");
    type(s, "#la-r-name", "  CloudPeak · Store  ");
    await addTech(s, "Shopify");
    await pick(s, "#la-r-country", "US");
    type(s, "#la-r-min_unsent", "500");
    type(s, "#la-r-daily_cap", "0");
    s.respond((c) => (c.method === "POST" ? new Promise<Resp>((r) => { release = r; }) : responder(summary())(c)));
    await click(s, "#la-r-save");
    expect(dialog(s)).toMatch(/id="la-r-save" data-lar="save" disabled>Saving…</);
    await click(s, "#la-r-save");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules", method: "POST", body: {
      campaign_id: "c-4", name: "CloudPeak · Store", technologies: ["Shopify"], countries: ["US"], min_unsent: 500, daily_cap: 0, require_first_name: false,
    } }]);
    release({ status: 400, body: { ok: false, error: "invalid_rule", field: "daily_cap" } });
    await s.clock.flush();
    const d = dialog(s);
    expect([...d.matchAll(/id="la-r-err-(\w+)"/g)].map((m) => m[1])).toEqual(["daily_cap"]);
    expect(d).toContain('id="la-r-err-daily_cap" role="alert">Enter a whole number from 1 to 20,000.<');
    expect(d).toMatch(/id="la-r-daily_cap"[^>]*aria-invalid="true" aria-describedby="la-r-err-daily_cap"/);
    expect(s.active().id).toBe("la-r-daily_cap");
    expect(d).toMatch(/data-lar="save">Save rule</);
  });

  it("create: 201 closes the dialog and re-reads the page; 409 tech_slots_full / campaign_has_rule land beside their field", async () => {
    const s = await boot(summary(), { writes: () => ({ status: 409, body: { ok: false, error: "tech_slots_full", field: "technologies", used: 190, limit: 190, new_count: 1 } }) });
    await click(s, "#la-new-rule");
    await pick(s, "#la-r-campaign", "c-4");
    type(s, "#la-r-name", "R");
    await addTech(s, "NewTech");
    type(s, "#la-r-min_unsent", "400");
    type(s, "#la-r-daily_cap", "1000");
    await click(s, "#la-r-save");
    expect(dialog(s)).toContain('id="la-r-err-technologies" role="alert">This rule adds 1 new BuiltWith technologies, but 190 / 190 slots are used');
    s.respond(responder(summary(), { writes: () => ({ status: 409, body: { ok: false, error: "campaign_has_rule" } }) }));
    await click(s, "#la-r-save");
    expect(dialog(s)).toContain('id="la-r-err-campaign_id" role="alert">That campaign already has a top-up rule.');
    s.respond(responder(summary(), { writes: () => ({ status: 201, body: { ok: true, rule: rule(3) } }) }));
    const before = s.gets("/api/lead-automation").length;
    await click(s, "#la-r-save");
    expect(dialog(s)).toBe("");
    expect(s.gets("/api/lead-automation").length).toBeGreaterThan(before);
    expect(s.active().id).toBe("la-new-rule");
  });

  it("ENG-E2E-022 (UI half): editing a rule with an open run locks technologies / countries and PUTs only the changed keys", async () => {
    const s = await boot(summary({ rules: [rule(1, { open_run: { id: 4813, status: "running" } })] }));
    await press(s, "edit", { rule: 1 });
    const d = dialog(s);
    expect(d).toContain(">Edit top-up rule<");
    expect(d).not.toContain("The rule is created switched off.");
    expect(d).toContain('<div class="la-r-static">LEGACY · CloudPeak · BuiltWith</div>');
    expect(d).toContain("Locked while run #4813 is open. The other fields can change.");
    expect(d).not.toContain('id="la-r-tech"');
    expect(d).not.toContain('id="la-r-country"');
    expect(d).not.toContain('data-lar="tech-x"');
    expect(s.active().id).toBe("la-r-name");
    type(s, "#la-r-daily_cap", "1500");
    await click(s, "#la-r-save");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules/1", method: "PUT", body: { daily_cap: 1500 } }]);
    expect(dialog(s)).toBe("");
  });

  it("delete: Delete rule -> confirm; Cancel returns to the edit dialog; Confirm sends DELETE", async () => {
    const s = await boot(summary());
    await press(s, "edit", { rule: 1 });
    await click(s, "#la-r-delete");
    expect(dialog(s)).toContain(">Delete “CloudPeak · Shopify + Woo”?<");
    expect(dialog(s)).toContain("Its past runs stay in the run log.");
    await click(s, "#la-c-cancel");
    expect(dialog(s)).toContain(">Edit top-up rule<");
    expect(s.active().id).toBe("la-r-delete");
    await click(s, "#la-r-delete");
    await click(s, "#la-c-ok");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules/1", method: "DELETE" }]);
    expect(dialog(s)).toBe("");
  });
});

describe("Lead Automation rules UI: confirm dialogs (GAP-8: AI Responder style)", () => {
  it("ENG-E2E-002 / ENG-UX-D-006 / G-004: enable -> names rule + campaign, focus on Cancel, Escape and Cancel change nothing; a refusal shows inline; Confirm POSTs {confirm:true}", async () => {
    const off = summary({ rules: [rule(1, { state: "auto_disabled", state_label: "Auto-disabled", disabled_reason: "bounce_rate" })] });
    const s = await boot(off, { writes: () => ({ status: 409, body: { ok: false, error: "cause_still_present", reason: "bounce_rate" } }) });
    await press(s, "toggle", { rule: 1 });
    let d = dialog(s);
    expect(d).toContain('class="nudge-modal la-c-dialog" id="la-c-dialog" role="dialog" aria-modal="true"');
    expect(d).toContain(">Enable “CloudPeak · Shopify + Woo”?<");
    expect(d).toContain("Outbound Deck will check LEGACY · CloudPeak · BuiltWith after each stock sync and add verified BuiltWith leads when fewer than 500 unsent leads are waiting, up to 2,000 a day.");
    expect(d).toMatch(/id="la-c-cancel">Cancel<\/button><button type="button" class="btn-primary" id="la-c-ok">Enable rule</);
    expect(s.active().id).toBe("la-c-cancel");
    el(s, "#la-c-dialog").fire("keydown", { key: "Escape" });
    await s.clock.flush();
    expect(dialog(s)).toBe("");
    expect(s.active().dataset.lar).toBe("toggle");
    await press(s, "toggle", { rule: 1 });
    await click(s, "#la-c-cancel");
    expect(writes(s)).toEqual([]);
    await press(s, "toggle", { rule: 1 });
    await click(s, "#la-c-ok");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules/1/enable", method: "POST", body: { confirm: true } }]);
    d = dialog(s);
    expect(d).toContain('id="la-c-error" role="alert">The rule stays off: the campaign’s bounce rate over the last 24 hours is still at or above the limit.<');
    s.respond(responder(summary()));
    await click(s, "#la-c-ok");
    expect(dialog(s)).toBe("");
    expect(s.dom.one("#la-rules")!.innerHTML).toContain("la-ok\">Enabled<");
  });

  it("disable: an enabled rule's switch asks first and POSTs /disable with no confirm flag needed", async () => {
    const s = await boot(summary({ rules: [rule(1, { open_run: { id: 77, status: "running" } })] }));
    await press(s, "toggle", { rule: 1 });
    expect(dialog(s)).toContain("No new run starts for LEGACY · CloudPeak · BuiltWith. Run #77 stops before its next step");
    await click(s, "#la-c-ok");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules/1/disable", method: "POST", body: {} }]);
  });

  it("ENG-E2E-013 (UI half): Run now confirms with the cap left, a 409 is a sentence in the dialog, 202 closes it and the live panel appears", async () => {
    const s = await boot(summary(), { writes: () => ({ status: 409, body: { ok: false, error: "engine_off" } }) });
    await press(s, "run", { rule: 1 });
    expect(dialog(s)).toContain(">Run “CloudPeak · Shopify + Woo” now?<");
    expect(dialog(s)).toContain("It loads at most 1,032 more leads today");
    await click(s, "#la-c-ok");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/rules/1/run", method: "POST", body: { confirm: true } }]);
    expect(dialog(s)).toContain(">The engine switch is off. Turn the engine on first.<");
    s.respond(responder(summary({ rules: [rule(1, { open_run: { id: 4813, status: "queued" } })] }),
      { live: liveRun({ status: "queued", stage: null, stage_label: null, status_label: "Queued" }), writes: () => ({ status: 202, body: { ok: true, run_id: 4813 } }) }));
    await click(s, "#la-c-ok");
    expect(dialog(s)).toBe("");
    expect(s.dom.one("#la-top")!.innerHTML).toContain(">Run #4813</a> is in progress");
    expect(s.dom.one("#la-rules")!.innerHTML).toContain("disabled>Queued<");
    expect(s.clock.live()).toBe(1);
  });

  it("ENG-E2E-014 (UI half): the engine switch confirms ON, names missing keys on 409 not_configured, and confirms OFF too", async () => {
    const off = summary({ engine: { ...ENGINE_ON, enabled: false } });
    const s = await boot(off, { writes: () => ({ status: 409, body: { ok: false, error: "not_configured", missing: ["elv", "instantly_westpeak"] } }) });
    await click(s, "#la-engine");
    expect(dialog(s)).toContain(">Turn the engine on?<");
    expect(dialog(s)).toContain("Enabled rules (1 now) start topping up");
    await click(s, "#la-c-ok");
    expect(writes(s)).toEqual([{ url: "/api/lead-automation/engine", method: "PUT", body: { enabled: true, confirm: true } }]);
    expect(dialog(s)).toContain("Missing: the EmailListVerify API key, the Instantly key for the westpeak workspace.");
    s.respond(responder(summary()));
    await click(s, "#la-c-cancel");
    await click(s, "#la-refresh");
    await click(s, "#la-engine");
    expect(dialog(s)).toContain(">Turn the engine off?<");
    await click(s, "#la-c-ok");
    expect(writes(s)[1]).toEqual({ url: "/api/lead-automation/engine", method: "PUT", body: { enabled: false } });
  });
});

describe("Lead Automation rules UI: static checks", () => {
  it("LA-UI-012 (P2 files): no Date.now, no new Date( and none of the policy numbers", () => {
    for (const f of SCRIPTS) {
      const src = pub(f);
      expect(src, f).not.toMatch(/Date\.now|new Date\(/);
      for (const n of ["8", "25", "30", "50", "120", "190", "300", "1500", "1,500", "20000"]) {
        expect(src, `${f} ${n}`).not.toMatch(new RegExp(`(^|[^\\w.,])${n.replace(",", "\\,")}(?![\\w.,])`, "m"));
      }
    }
  });

  it("LA-UI-013 (P2): index.html loads larulesui.js, laruledialog.js, laruleact.js right after leadautomation.js", () => {
    const scripts = [...pub("index.html").matchAll(/<script[^>]*src="\/([\w.]+)"/g)].map((m) => m[1]);
    const at = scripts.indexOf("leadautomation.js");
    expect(scripts.slice(at, at + 4)).toEqual(SCRIPTS);
  });
});
