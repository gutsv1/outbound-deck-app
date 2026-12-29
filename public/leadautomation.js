/* Lead Automation (/lead-automation, 2026-12-04, Phase 1 task 6).
 * Admin only through the lead_automation page key. Monitoring view: tiles,
 * unsent stock per campaign, the BuiltWith technology meter and the run log.
 * src/laapi.ts computes every label, level, age and duration; this file only
 * draws them (no date maths, no thresholds) and every server string goes
 * through esc(). Loading this file only declares names (prefix la / LA_).
 * Run detail (?run=<id>, task 7): a row link pushes ?run=, the list is hidden
 * (not destroyed) and Back / Escape bring it back with the focus on that row. */
"use strict";

const laUi = {
  seq: 0, gen: 0, filters: null, run: null, summary: null, runs: null, next: null, total: 0,
  pages: 1, applied: null, error: null, inflight: false, busy: false, timer: null,
  detail: null, detailErr: null, stale: null, dseq: 0, dflight: false, fromList: false, keyBound: false, live: null,
};
const LA_POLL_MS = 30000;
const LA_POLL_LIMIT_MAX = 100;
const LA_FILTER_KEYS = ["status", "origin", "brand", "source", "campaign", "days"];
const LA_STATUS_OPTS = [["", "All"], ["problems", "Problems"], ["running", "Running"], ["stalled", "Stalled"],
  ["done", "Done"], ["partial", "Partial"], ["failed", "Failed"], ["skipped", "Skipped"]];
const LA_ORIGIN_OPTS = [["", "All"], ["engine", "Outbound Deck"], ["script", "Script"], ["agent", "Agent"]];
const LA_BRAND_OPTS = [["", "All"], ["cloudpeak", "CloudPeak"], ["inlume", "Inlume"], ["pelicaniq", "PelicanIQ"]];
const LA_SOURCE_OPTS = [["", "All"], ["builtwith", "BuiltWith"], ["storeleads", "Store Leads"], ["lead411", "Lead411"],
  ["recycled", "Recycled"], ["other", "Other"]];
const LA_STEPS = [["pulling", "Pull"], ["filtering", "Filter"], ["verifying", "Verify"], ["loading", "Load"]];
const LA_STOCK = { empty: ["Empty", "dead"], low: ["Low", "warn"], ok: ["OK", "ok"], unknown: ["Unknown", "muted"] };
const LA_SLOT = { ok: ["OK", "ok"], warn: ["Near limit", "warn"], full: ["Full", "dead"] };
const LA_ERRORS = {
  lead_automation_unavailable: "Lead Automation data could not be read right now. Try Refresh in a minute.",
  forbidden_page: "Your role does not include Lead Automation. Ask a Super Admin or Admin for access.",
  not_found: "That run does not exist, or it was removed by the retention rule.",
  network: "Outbound Deck could not be reached. Check your connection, then Refresh.",
  // Phase 2 rules and engine switch (task 22, ENG-UNIT-040).
  engine_unavailable: "The top-up engine is not available in this version.",
  action_required: "Your role can edit rules but not run them, switch them on or off, or flip the engine switch.",
  confirm_required: "This change needs a confirmation. Open it again and confirm.",
  invalid_rule: "Some of the rule’s fields are not valid. Check the highlighted field.",
  invalid_body: "Outbound Deck could not read that change. Reload the page and try again.",
  campaign_not_found: "That campaign is no longer synced from Instantly. Pick another one.",
  campaign_has_rule: "That campaign already has a top-up rule. Edit that rule instead.",
  tech_slots_full: "Not enough BuiltWith technology slots are left this period for the new technologies.",
  run_active: "A run is in progress for this rule. Wait for it to finish, then try again.",
  rule_changed: "Someone changed this rule at the same time. Reload the page and try again.",
  category_table_missing: "This brand has no business-category table yet, so its rules cannot be switched on.",
  cause_still_present: "The reason the rule was switched off is still there, so it stays off.",
  engine_off: "The engine switch is off. Turn the engine on first.",
  rule_disabled: "This rule is switched off. Enable it first.",
  daily_cap_reached: "Today’s daily cap for this rule is used up. It resets at midnight Pacific time.",
  campaign_not_active: "The campaign is not Active in Instantly, so no run can start.",
  bounce_rate: "The campaign’s bounce rate over the last 24 hours is at or above the limit, so no run can start.",
  elv_ceiling_reached: "Today’s EmailListVerify limit for this rule is used up. It resets at midnight Pacific time.",
  not_configured: "The engine cannot be turned on: a key it needs is missing.",
};
const LA_STALE_NOTE = "Data may be out of date.";
const LA_MISSING_KEYS = { builtwith: "the BuiltWith API key", elv: "the EmailListVerify API key" };
const LA_CAUSES = {
  bounce_rate: "the campaign’s bounce rate over the last 24 hours is still at or above the limit.",
  campaign_auto_paused: "Instantly still has the campaign auto-paused.",
};

/** English for a server error code (+ the body's details); an unknown code is named as a suffix only. */
function laErrorText(code, body) {
  const b = body || {};
  if (code === "not_configured" && Array.isArray(b.missing) && b.missing.length) {
    const names = b.missing.map((m) => LA_MISSING_KEYS[m] ||
      (/^instantly_/.test(m) ? "the Instantly key for the " + m.slice(10) + " workspace" : m));
    return "The engine cannot be turned on. Missing: " + names.join(", ") + ".";
  }
  if (code === "cause_still_present" && b.reason) {
    return "The rule stays off: " + (LA_CAUSES[b.reason] || "the reason it was switched off (" + String(b.reason) + ") is still there.");
  }
  if (code === "tech_slots_full" && typeof b.limit === "number") {
    return "This rule adds " + nfmt(b.new_count || 0) + " new BuiltWith technologies, but " + nfmt(b.used || 0) + " / " +
      nfmt(b.limit) + " slots are used this period. Pick technologies already counted, or fewer new ones.";
  }
  if (code && Object.prototype.hasOwnProperty.call(LA_ERRORS, code)) return LA_ERRORS[code];
  return "Something went wrong while loading Lead Automation" + (code ? " (" + String(code) + ")." : ".");
}

const laNum = (n) => (typeof n === "number" ? nfmt(n) : "—");
const laPill = (text, level) => '<span class="pill la-pill la-' + esc(level || "muted") + '">' + esc(text) + "</span>";

function laReadFilters(search) {
  const q = new URLSearchParams(search || "");
  const f = { run: q.get("run") || null };
  for (const k of LA_FILTER_KEYS) f[k] = q.get(k) || "";
  return f;
}

/** "?status=failed&origin=script" from the filters (+ extra params); "" when none. */
function laQueryString(f, extra) {
  const q = new URLSearchParams();
  for (const k of LA_FILTER_KEYS) if (f && f[k]) q.set(k, f[k]);
  if (extra) for (const k of Object.keys(extra)) if (extra[k] != null && extra[k] !== "") q.set(k, String(extra[k]));
  const s = q.toString();
  return s ? "?" + s : "";
}

const laHref = (f, extra) => "/lead-automation" + laQueryString(f, extra);
const laFiltered = (f) => !!f && LA_FILTER_KEYS.some((k) => k !== "days" && f[k]);
const laSameFilters = (a, b) => !!a && !!b && LA_FILTER_KEYS.every((k) => a[k] === b[k]);

/** Header actions: Engine switch, Refresh, + New rule (the Phase 2 parts only
 *  while the server says the engine is available; larulesui.js draws them). */
function laActsHtml(sum) {
  const p2 = sum && sum.engine && sum.engine.available && typeof laEngineSwitchHtml === "function";
  return (p2 ? laEngineSwitchHtml(sum) : "") +
    '<button class="btn-ghost la-refresh" id="la-refresh" type="button" data-la-act="refresh">Refresh</button>' +
    (p2 ? laNewRuleBtnHtml(sum) : "");
}

function laHeadHtml(sum) {
  return '<div class="page-head la-head"><div><h1 class="page-title">Lead Automation</h1><p class="page-sub">' +
    "Every lead load into the Instantly campaigns: what was pulled, filtered out, verified and loaded, and why a run failed.<br>" +
    "Top-up rules add BuiltWith leads when a campaign’s unsent stock runs low.</p></div>" +
    '<div class="la-head-actions" id="la-acts">' + laActsHtml(sum) + "</div></div>";
}

function laTile(label, value, sub, cls) {
  return '<div class="la-tile' + (cls ? " " + cls : "") + '"><div class="la-tile-label">' + esc(label) +
    '</div><div class="la-tile-value">' + esc(value) + '</div><div class="la-tile-sub">' + esc(sub) + "</div></div>";
}

/** Five tiles; the fifth is Stalled while one is stalled, else Last run (GAP-MON-2). */
function laTilesHtml(t) {
  const w = t.window_text || "";
  const none = !t.runs && !t.last_run_text;
  const runsSub = none ? "none yet" : nfmt(t.running || 0) + " running now";
  const loadedSub = none && !t.loaded_24h ? "—" : nfmt(t.loaded_24h || 0) + " in the last 24 h";
  const failedSub = t.failed && t.last_failure_text ? "last one " + t.last_failure_text : "—";
  const fifth = t.stalled
    ? laTile("Stalled", nfmt(t.stalled), t.stalled_text || "no report", "la-tile-warn")
    : laTile("Last run", t.last_run_text || "—", t.last_run_ref || "no run reported", t.last_run_text ? "la-tile-accent" : "");
  return '<div class="la-tiles">' +
    laTile("Runs · " + w, nfmt(t.runs || 0), runsSub) +
    laTile("Leads loaded · " + w, nfmt(t.loaded || 0), loadedSub) +
    laTile("Failed", nfmt(t.failed || 0), failedSub, t.failed ? "la-tile-dead" : "") +
    laTile("Partial", nfmt(t.partial || 0), t.partial ? "needs a look" : "—", t.partial ? "la-tile-warn" : "") +
    fifth + "</div>";
}

/** Phase 1 (engine.available false): a banner instead of the engine controls (AD-10). */
function laBannerHtml(engine) {
  if (engine && engine.available) return "";
  return '<div class="la-banner" role="note"><b>Monitoring only for now</b><span>The automatic top-up engine is not ' +
    "switched on in this version. This page shows lead loads reported by scripts and agents.</span></div>";
}

function laStockRowHtml(c) {
  const stock = LA_STOCK[c.stock_level] || LA_STOCK.unknown;
  const inst = laPill(c.status_text || "Unknown", c.sendable ? "ok" : "muted");
  return '<tr><td><div class="la-strong">' + esc(c.name) + '</div><div class="la-sub">' + esc(c.brand_label || "") +
    "</div></td><td>" + inst + '</td><td class="num la-strong">' + esc(c.unsent_text) + "</td><td>" + esc(c.days_left_text) +
    "</td><td>" + laPill(stock[0], stock[1]) + '</td><td class="num' + (c.bounce_level === "warn" ? " la-warn-text" : "") + '">' +
    esc(c.bounce_text) + '</td><td class="la-sub">' + esc(c.rule && c.rule.text ? c.rule.text : "No rule") + '</td><td class="la-sub">' +
    esc(c.synced_text || "—") + (c.stale ? '<div class="la-stale">Sync is late: stock unknown</div>' : "") + "</td></tr>";
}

function laStockHtml(campaigns) {
  const list = campaigns || [];
  const body = list.length
    ? '<div class="la-wrap"><table class="la-table la-stock"><thead><tr><th>Campaign</th><th>Instantly</th>' +
      '<th class="num">Unsent leads</th><th>Lasts</th><th>Stock</th><th class="num">Bounce</th><th>Top-up rule</th>' +
      "<th>Synced</th></tr></thead><tbody>" + list.map(laStockRowHtml).join("") + "</tbody></table></div>"
    : '<p class="la-none">No LEGACY CloudPeak, Inlume or Pelican campaign has been synced from Instantly yet.</p>';
  return '<section class="la-card"><header class="la-card-head"><h2>Unsent stock per campaign</h2>' +
    '<span class="la-card-note">From the hourly Instantly sync</span></header>' + body + "</section>";
}

/** "N / limit used" from the server's used_text; level and limit are the server's (AD-7). */
function laSlotsHtml(s) {
  const slots = s || { used: 0, limit: 0, level: "ok", used_text: "0", technologies: [] };
  const lv = LA_SLOT[slots.level] || LA_SLOT.ok;
  const parts = String(slots.used_text || "").split(" / ");
  const big = parts.length === 2 ? '<b>' + esc(parts[0]) + "</b> / " + esc(parts[1]) : "<b>" + esc(slots.used_text) + "</b>";
  const pct = slots.limit > 0 ? Math.min(100, Math.round((slots.used / slots.limit) * 100)) : 0;
  const techs = slots.technologies || [];
  const chips = techs.length
    ? '<div class="la-chips">' + techs.map((t) => '<span class="la-chip" title="' + esc("First used " + (t.first_used_text || "—") +
      " · " + (t.via === "reported" ? "reported run" : "Outbound Deck")) + '">' + esc(t.tech) + " · " + esc(nfmt(t.calls || 0)) +
      (t.calls === 1 ? " call" : " calls") + "</span>").join("") + "</div>"
    : '<p class="la-none la-none-left">Nothing used this period.</p>';
  return '<section class="la-card la-slots la-slots-' + esc(slots.level) + '"><header class="la-card-head"><h2>BuiltWith technologies</h2>' +
    '<span class="la-card-note">' + esc(slots.period_text || "") + '</span></header><div class="la-slots-body">' +
    '<div class="la-slots-top"><span class="la-slots-used">' + big + " used</span>" + (techs.length ? laPill(lv[0], lv[1]) : "") + "</div>" +
    '<div class="la-bar" role="img" aria-label="' + esc(slots.used_text + " technologies used") + '"><i style="width:' + pct + '%"></i></div>' +
    chips + '<p class="la-foot">Counts technologies used through Outbound Deck and by reported runs. List calls cost 0 credits. ' +
    "Purchase tools are never called.</p></div></section>";
}

function laSelect(key, label, opts, value) {
  const on = !!value;
  return '<label class="la-select' + (on ? " is-set" : "") + '"><span class="sr-only">' + esc(label) + "</span>" +
    '<select id="la-f-' + esc(key) + '" data-la-filter="' + esc(key) + '" aria-label="' + esc(label) + '">' +
    opts.map((o) => '<option value="' + esc(o[0]) + '"' + (o[0] === value ? " selected" : "") + ">" + esc(label + ": " + o[1]) +
      "</option>").join("") + "</select></label>";
}

/** The filter bar. `applied` = the server's echo, so a bad URL value shows as All. */
function laFiltersHtml(f, summary, applied) {
  const a = applied || {};
  const camps = ((summary && summary.campaigns) || []).map((c) => [c.campaign_id, c.name]);
  if (a.campaign && !camps.some((c) => c[0] === a.campaign)) camps.push([a.campaign, a.campaign]);
  const days = ((summary && summary.window_options) || []).map((o) => [String(o.days), o.label]);
  const daysVal = a.days != null ? String(a.days) : f.days;
  const dayOpts = days.length ? days : [[daysVal || "", "Period"]];
  const daySel = '<label class="la-select"><span class="sr-only">Period</span><select id="la-f-days" data-la-filter="days" aria-label="Period">' +
    dayOpts.map((o) => '<option value="' + esc(o[0]) + '"' + (o[0] === daysVal ? " selected" : "") + ">" + esc(o[1]) + "</option>").join("") +
    "</select></label>";
  return laSelect("status", "Status", LA_STATUS_OPTS, a.status || "") +
    laSelect("origin", "Origin", LA_ORIGIN_OPTS, a.origin || "") +
    laSelect("brand", "Brand", LA_BRAND_OPTS, a.brand || "") +
    laSelect("source", "Source", LA_SOURCE_OPTS, a.source || "") +
    laSelect("campaign", "Campaign", [["", "All"]].concat(camps), a.campaign || "") + daySel +
    (laFiltered(a) ? '<button class="la-link" type="button" data-la-act="clear">Clear filters</button>' : "");
}

function laCountText(total) {
  return nfmt(total || 0) + (total === 1 ? " run" : " runs") + " · updated just now";
}

/** Pull · Filter · Verify · Load with the reported stage current (GAP-MON, stepper for external runs). */
function laStepperHtml(stage) {
  const at = LA_STEPS.findIndex((s) => s[0] === stage);
  if (at < 0) return "";
  return '<ol class="la-steps" aria-label="Stage">' + LA_STEPS.map((s, i) =>
    '<li class="' + (i < at ? "is-done" : i === at ? "is-now" : "is-next") + '"' + (i === at ? ' aria-current="step"' : "") + ">" +
    esc(s[1]) + "</li>").join("") + "</ol>";
}

/** Under the pill: stage + reason (failed / partial), the stalled sentence, the skip reason, or the stepper. */
function laStatusNoteHtml(r) {
  const ds = r.display_status;
  if (ds === "stalled") return '<div class="la-note la-note-warn">' + esc(r.status_note || "") + "</div>";
  if (ds === "failed" || ds === "partial") {
    if (!r.failure_text && !r.stage_label) return "";
    const tone = ds === "failed" ? "la-note-dead" : "la-note-warn";
    return '<div class="la-note ' + tone + '">' + (r.stage_label ? "<b>" + esc(r.stage_label) + ":</b> " : "") + esc(r.failure_text || "") + "</div>";
  }
  if (ds === "skipped" && r.failure_text) return '<div class="la-note">' + esc(r.failure_text) + "</div>";
  if (ds === "running") return laStepperHtml(r.stage);
  return "";
}

function laRunRowHtml(r, f) {
  const c = r.counts || {};
  const who = r.origin === "engine" && r.rule_name ? (r.origin_label || "Outbound Deck") + " · rule “" + r.rule_name + "”"
    : [r.origin_label, r.reporter].filter(Boolean).join(" · ");
  const techs = (r.technologies || []).length ? r.technologies : r.source_label ? [r.source_label] : [];
  return '<tr class="la-run la-run-' + esc(r.display_status) + '" data-run-id="' + esc(r.id) + '">' +
    "<td>" + esc(r.started_text || "—") + "</td>" +
    '<td><a class="la-run-id" href="' + esc(laHref(f, { run: r.id })) + '">#' + esc(r.id) + '</a><div class="la-sub">' + esc(who) + "</div></td>" +
    '<td><div class="la-strong">' + esc(r.campaign_name || "—") + '</div><div class="la-sub">' + esc(r.brand_label || "") + "</div></td>" +
    '<td><div class="la-chips">' + techs.map((t) => '<span class="la-chip">' + esc(t) + "</span>").join("") + "</div></td>" +
    '<td class="num">' + esc(laNum(c.pulled)) + '</td><td class="num">' + esc(laNum(c.filtered_out)) + "</td>" +
    '<td class="num">' + esc(laNum(c.verified)) + '</td><td class="num la-strong">' + esc(laNum(c.loaded)) + "</td>" +
    '<td class="la-status">' + laPill(r.status_label || r.display_status, r.level) + laStatusNoteHtml(r) + "</td>" +
    '<td class="num">' + esc(r.duration_text || "—") + "</td></tr>";
}

/** No run has ever been reported (mockup A). */
function laEmptyHtml() {
  return '<div class="la-empty"><h3>No runs reported yet</h3><p>A lead load appears here as soon as its script or agent ' +
    "reports it. Each loader sends one request when it starts and one when it finishes.</p>" +
    '<p class="la-empty-code"><code>POST /api/ingest/lead-load-run</code> · bearer: the leadgen ingest token</p>' +
    '<p class="la-empty-foot">The request format and a ready-made reporter script are in the runbook (DEPLOY.md, ' +
    "“Lead Automation”).</p></div>";
}

/** The rows, "no match" line or first-run panel, and Load more. */
function laRunLogBodyHtml(v) {
  const runs = v.runs || [];
  if (!runs.length) {
    if (laFiltered(v.applied || v.filters)) {
      return '<div class="la-nomatch"><p>No runs match these filters.</p><button class="la-link" type="button" data-la-act="clear">Clear filters</button></div>';
    }
    return '<p class="la-none">No runs in this period.</p>';
  }
  return '<div class="la-wrap"><table class="la-table la-runs"><thead><tr><th>Started (PT)</th><th>Run</th><th>Campaign</th>' +
    '<th>Source</th><th class="num">Pulled</th><th class="num">Filtered out</th><th class="num">Verified</th>' +
    '<th class="num">Loaded</th><th>Status</th><th class="num">Duration</th></tr></thead><tbody>' +
    runs.map((r) => laRunRowHtml(r, v.filters)).join("") + "</tbody></table></div>" +
    (v.next ? '<div class="la-more"><button class="btn-ghost" id="la-more" type="button" data-la-act="more">Load more</button></div>' : "");
}

/** First-run state: no run listed and none ever reported (tiles.last_run_text null). */
const laFirstRun = (v) => !(v.runs || []).length && !!v.summary && !v.summary.tiles.last_run_text && !laFiltered(v.applied || v.filters);

function laRunLogHtml(v) {
  const head = '<header class="la-card-head"><h2>Run log</h2><span class="la-card-note">Loads run by Outbound Deck and loads ' +
    "reported by scripts and agents</span></header>";
  if (laFirstRun(v)) return '<section class="la-card la-log">' + head + laEmptyHtml() + "</section>";
  return '<section class="la-card la-log">' + head + '<div class="la-filters" id="la-filters">' +
    laFiltersHtml(v.filters || {}, v.summary, v.applied) + '<span class="la-count" id="la-count">' + esc(laCountText(v.total)) +
    '</span></div><div id="la-log-body">' + laRunLogBodyHtml(v) + "</div></section>";
}

/** The inline "out of date" notice (no toast system), the tiles and the banner. */
function laTopHtml(v) {
  return (v.error ? '<p class="la-stale-note" role="status">' + esc(LA_STALE_NOTE + " " + laErrorText(v.error)) + "</p>" : "") +
    laP2("laAutoBannersHtml", v.summary) + laTilesHtml(v.summary.tiles || {}) + laBannerHtml(v.summary.engine) +
    laP2("laLivePanelHtml", v.summary, v.live);
}

/** A Phase 2 helper from larulesui.js; "" while the engine is unavailable (AD-10). */
function laP2(name, sum, arg) {
  if (!sum || !sum.engine || !sum.engine.available || typeof globalThis[name] !== "function") return "";
  return globalThis[name](sum, arg);
}

const laCardsHtml = (v) => laStockHtml(v.summary.campaigns) + laSlotsHtml(v.summary.tech_slots);

/** v = { summary, runs, next, total, filters, applied, error }. */
function laPageHtml(v) {
  if (!v.summary) {
    if (v.error) {
      return laHeadHtml(null) + '<div class="la-error" role="alert"><p>' + esc(laErrorText(v.error)) +
        '</p><button class="btn-ghost" type="button" data-la-act="refresh">Refresh</button></div>';
    }
    return laHeadHtml(null) + '<p class="panel-note la-loading">Loading lead loads…</p>';
  }
  return laHeadHtml(v.summary) + '<div id="la-top">' + laTopHtml(v) + '</div><div class="la-grid" id="la-cards">' + laCardsHtml(v) +
    '</div><div id="la-rules">' + laP2("laRulesHtml", v.summary) + "</div>" + laRunLogHtml(v);
}

const laView = () => ({
  summary: laUi.summary, runs: laUi.runs, next: laUi.next, total: laUi.total,
  filters: laUi.filters, applied: laUi.applied, error: laUi.error, live: laUi.live,
});

/** A poll repaints tiles, cards and rows but never the filter bar (an open
 *  <select> would snap shut); focus survives via renderKeepFocus. */
function laPaint(poll) {
  const root = $("#la-list");
  if (!root) return;
  const v = laView();
  const top = $("#la-top"), cards = $("#la-cards"), body = $("#la-log-body"), count = $("#la-count");
  if (poll && v.summary && !laFirstRun(v) && top && cards && body && count && $("#la-filters")) {
    renderKeepFocus(top, () => { top.innerHTML = laTopHtml(v); });
    renderKeepFocus(cards, () => { cards.innerHTML = laCardsHtml(v); });
    const acts = $("#la-acts"), rules = $("#la-rules");
    if (acts) renderKeepFocus(acts, () => { acts.innerHTML = laActsHtml(v.summary); });
    if (rules) renderKeepFocus(rules, () => { rules.innerHTML = laP2("laRulesHtml", v.summary); });
    count.innerHTML = esc(laCountText(v.total));
    renderKeepFocus(body, () => { body.innerHTML = laRunLogBodyHtml(v); });
  } else {
    const key = focusSnapshot(root);
    root.innerHTML = laPageHtml(v);
    focusRestore(root, key);
  }
  laBind();
}

async function laFetch(url) {
  try {
    const res = await api(url);
    const body = await res.json().catch(() => null);
    // An HTML 5xx page from the edge has no JSON: same as a 503.
    return body && typeof body === "object" ? body : { ok: false, error: "lead_automation_unavailable" };
  } catch (err) {
    if (err && err.message === "unauthenticated") throw err;
    return { ok: false, error: "network" };
  }
}

/** The server's echo corrects a stale or hand-edited URL (replace, not push). */
function laCorrectUrl(a) {
  if (!a) return;
  const f = laUi.filters;
  const fixed = { run: f.run, status: a.status || "", origin: a.origin || "", brand: a.brand || "",
    source: a.source || "", campaign: a.campaign || "", days: f.days ? String(a.days) : "" };
  if (laSameFilters(fixed, f)) return;
  laUi.filters = fixed;
  window.history.replaceState({}, "", laHref(fixed, { run: laUi.run }));
}

/** One summary + one run page. `poll`: keep Load-more depth and the filter bar. */
async function laLoad(poll) {
  if (state.mounted !== "lead-automation") return;
  const seq = ++laUi.seq, gen = laUi.gen, f = laUi.filters;
  const limit = poll && laUi.pages > 1 && laUi.runs ? Math.min(laUi.runs.length, LA_POLL_LIMIT_MAX) : null;
  laUi.inflight = true;
  let pair;
  try {
    pair = await Promise.all([laFetch("/api/lead-automation" + laQueryString({ days: f.days })),
      laFetch("/api/lead-automation/runs" + laQueryString(f, { limit }))]);
  } catch (err) {
    return; // 401: api() already left for /signin
  } finally {
    if (gen === laUi.gen) laUi.inflight = false;
  }
  if (state.mounted !== "lead-automation" || gen !== laUi.gen || seq !== laUi.seq) return;
  const [sum, runs] = pair;
  // Mockup C: the open engine run's detail drives the live stage panel.
  const openId = sum.ok && typeof laOpenRunId === "function" ? laOpenRunId(sum) : null;
  let live = null;
  if (openId) {
    try {
      live = await laFetch("/api/lead-automation/runs/" + encodeURIComponent(openId));
    } catch (err) {
      return;
    }
    if (state.mounted !== "lead-automation" || gen !== laUi.gen || seq !== laUi.seq) return;
  }
  laUi.live = live && live.ok && live.run ? live : null;
  if (sum.ok && runs.ok) {
    laUi.summary = sum; laUi.runs = runs.runs || []; laUi.next = runs.next_before || null; laUi.total = runs.total || 0;
    laUi.applied = runs.filters || null; laUi.error = null;
    if (!poll) laUi.pages = 1;
    laCorrectUrl(runs.filters);
  } else {
    laUi.error = (sum.ok ? runs.error : sum.error) || "unknown";
  }
  laPaint(poll);
  laPollSync();
}

async function laLoadMore(btn) {
  if (!laUi.next || laUi.busy || !laUi.runs) return;
  laUi.busy = true;
  if (btn) btn.disabled = true;
  const gen = laUi.gen, seq = laUi.seq;
  let body;
  try {
    body = await laFetch("/api/lead-automation/runs" + laQueryString(laUi.filters, { before: laUi.next }));
  } catch (err) {
    return;
  } finally {
    laUi.busy = false;
  }
  if (state.mounted !== "lead-automation" || gen !== laUi.gen || seq !== laUi.seq) return;
  if (body.ok) {
    const seen = new Set(laUi.runs.map((r) => r.id));
    laUi.runs = laUi.runs.concat((body.runs || []).filter((r) => !seen.has(r.id)));
    laUi.next = body.next_before || null; laUi.pages++; laUi.error = null;
  } else {
    laUi.error = body.error || "unknown";
  }
  laPaint(true);
  laPollSync();
}

/** A filter change replaces the history entry (spec 18); null = Clear filters. */
function laGo(patch) {
  const f = Object.assign({}, laUi.filters, { run: null });
  if (patch === null) for (const k of LA_FILTER_KEYS) f[k] = "";
  else Object.assign(f, patch);
  laUi.filters = f;
  laUi.run = null;
  laUi.pages = 1;
  window.history.replaceState({}, "", laHref(f));
  laLoad(false);
}

function laBind() {
  const root = $("#la-root");
  if (!root) return;
  root.querySelectorAll("[data-la-act]").forEach((b) => {
    if (b.dataset.laBound) return;
    b.dataset.laBound = "1";
    const act = b.dataset.laAct;
    b.addEventListener("click", (ev) => {
      if (act === "back") {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        return laCloseDetail();
      }
      if (act === "detail-refresh") return laLoadDetail(false);
      return act === "refresh" ? laLoad(false) : act === "clear" ? laGo(null) : laLoadMore(b);
    });
  });
  if (!laUi.keyBound && document.addEventListener) {
    laUi.keyBound = true;
    document.addEventListener("keydown", laKey);
  }
  root.querySelectorAll("select[data-la-filter]").forEach((s) => {
    if (s.dataset.laBound) return;
    s.dataset.laBound = "1";
    s.addEventListener("change", () => laGo({ [s.dataset.laFilter]: s.value }));
  });
  if (typeof laRxBind === "function") laRxBind(root);
}

/** Poll (LA_POLL_MS) only while a listed run is queued or running (stalled
 *  included); with the detail open, only while that run is live. */
function laPollSync() {
  const d = laUi.detail && laUi.detail.run;
  const sum = laUi.summary;
  const rules = (sum && sum.engine && sum.engine.available && sum.rules) || [];
  const live = state.mounted === "lead-automation" &&
    (laUi.run ? !!d && laLive(d.status) : (laUi.runs || []).some((r) => laLive(r.status)) || rules.some((r) => !!r.open_run));
  if (live && !laUi.timer) laUi.timer = setInterval(laTick, LA_POLL_MS);
  else if (!live) stopLeadAutomationPoll();
}

function laTick() {
  if (state.mounted !== "lead-automation") { stopLeadAutomationPoll(); return; }
  if (laUi.inflight || laUi.busy || laUi.dflight) return;
  if (laUi.run) laLoadDetail(true);
  else laLoad(true);
}

/** ONE timer per tab; routeNow() calls this on the way to any other screen. */
function stopLeadAutomationPoll() {
  if (laUi.timer) clearInterval(laUi.timer);
  laUi.timer = null;
}

/** Draw the detail pane from laUi (loading, data, or the 404 / error panel). */
function laPaintDetail(poll) {
  const det = $("#la-detail");
  if (!det) return;
  const html = laUi.detail ? laDetailHtml(laUi.detail, laUi.filters, laUi.stale)
    : laUi.detailErr ? laDetailMissingHtml(laUi.run, laUi.detailErr, laUi.filters)
      : laBackHtml(laUi.filters) + '<p class="panel-note la-loading">Loading run\u2026</p>';
  if (poll) renderKeepFocus(det, () => { det.innerHTML = html; });
  else det.innerHTML = html;
  laBind();
  const t = $("#la-d-title");
  if (!poll && t && t.focus) t.focus();
}

/** Hide the list (kept as is), show the detail and read GET /runs/:id. */
function laOpenDetail(id, fromList) {
  laUi.fromList = !!fromList;
  Object.assign(laUi, { detail: null, detailErr: null, stale: null });
  const list = $("#la-list"), det = $("#la-detail");
  if (list) list.hidden = true;
  if (det) det.hidden = false;
  if (window.scrollTo) window.scrollTo(0, 0);
  laPaintDetail(false);
  laLoadDetail(false);
}

async function laLoadDetail(poll) {
  const id = laUi.run;
  if (!id || state.mounted !== "lead-automation") return;
  const seq = ++laUi.dseq, gen = laUi.gen;
  laUi.dflight = true;
  let body;
  try {
    body = await laFetch("/api/lead-automation/runs/" + encodeURIComponent(id));
  } catch (err) {
    return; // 401: api() already left for /signin
  } finally {
    if (seq === laUi.dseq) laUi.dflight = false;
  }
  if (state.mounted !== "lead-automation" || gen !== laUi.gen || seq !== laUi.dseq || laUi.run !== id) return;
  if (body.ok && !body.run) body = { ok: false, error: "lead_automation_unavailable" };
  if (body.ok) Object.assign(laUi, { detail: body, detailErr: null, stale: null });
  // A failed poll keeps the run on screen with the stale note; 404 always wins.
  else if (poll && laUi.detail && body.error !== "not_found") laUi.stale = body.error || "unknown";
  else Object.assign(laUi, { detail: null, detailErr: body.error || "unknown", stale: null });
  laPaintDetail(poll);
  laPollSync();
}

/** Back (popstate) or the close below: list back, focus on the run's row link. */
function laShowList(id) {
  laUi.dseq++;
  Object.assign(laUi, { detail: null, detailErr: null, stale: null, dflight: false });
  const list = $("#la-list"), det = $("#la-detail");
  if (det) { det.hidden = true; det.innerHTML = ""; }
  if (list) list.hidden = false;
  const link = list ? Array.from(list.querySelectorAll(".la-run-id")).find((a) => {
    const tr = a.closest(".la-run");
    return !!tr && tr.getAttribute("data-run-id") === String(id);
  }) : null;
  if (link && link.focus) link.focus();
  laPollSync();
}

/** "Back to run log" and Escape. Opened from the list: a real Back (the
 *  filters are in that entry). Deep link: push the list URL instead. */
function laCloseDetail() {
  if (!laUi.run) return;
  if (laUi.fromList && typeof window.history.back === "function") return window.history.back();
  navigate(laHref(laUi.filters));
}

function laKey(ev) {
  if (ev.key !== "Escape" || state.mounted !== "lead-automation" || !laUi.run) return;
  if (ev.defaultPrevented) return; // a dialog (Phase 2) handled it first
  ev.preventDefault();
  laCloseDetail();
}

function viewLeadAutomation() {
  const f = laReadFilters(window.location.search);
  const was = laUi.run;
  laUi.run = f.run;
  // Only ?run= changed (a row opened, or Back): keep the list, swap the detail in or out.
  if (state.mounted === "lead-automation" && $("#la-root") && laSameFilters(f, laUi.filters)) {
    laUi.filters.run = f.run;
    if (f.run && f.run !== was) laOpenDetail(f.run, true);
    else if (!f.run && was) laShowList(was);
    return;
  }
  state.mounted = "lead-automation";
  laUi.gen++;
  stopLeadAutomationPoll();
  Object.assign(laUi, { filters: f, summary: null, runs: null, next: null, total: 0, applied: null, pages: 1,
    error: null, inflight: false, busy: false, detail: null, detailErr: null, stale: null, dflight: false, fromList: false, live: null });
  if (typeof laRxReset === "function") laRxReset();
  renderShell("lead-automation", '<div id="la-root"><div id="la-list">' + laPageHtml(laView()) +
    '</div><div id="la-detail" hidden></div><div id="la-dialog"></div></div>');
  laBind();
  laLoad(false);
  // A deep link (or reload) of ?run=<id>: the list loads behind the detail.
  if (f.run) laOpenDetail(f.run, false);
}


// ── Run detail (?run=<id>, task 7, mockup E) ─────────────────────────────
// d = GET /api/lead-automation/runs/:id. Pure string helpers like the list.

const laLive = (s) => s === "running" || s === "queued";

function laBackHtml(f) {
  return '<a class="la-back" href="' + esc(laHref(f)) + '" data-la-act="back">← Back to run log</a>';
}

/** Back link, "Run #id" + pill, campaign · who line, stage and duration. */
function laDetailHeadHtml(r, f) {
  const name = r.campaign_name || "Unknown campaign";
  const brand = r.brand_label && name.indexOf(r.brand_label) < 0 ? r.brand_label : "";
  const who = r.origin === "engine" ? r.origin_text : "reported by " + (r.origin_text || "—");
  const meta = [r.stage_label && r.display_status !== "done" ? "Stage: " + r.stage_label : "",
    r.duration_text && r.duration_text !== "—" ? (laLive(r.status) ? "running for " : "took ") + r.duration_text : ""].filter(Boolean);
  const open = r.campaign_known
    ? '<a class="btn-ghost la-d-open" href="/cold-campaigns">Open campaign in Cold Emailing Campaigns</a>' : "";
  return laBackHtml(f) + '<div class="la-d-head"><div class="la-d-titles"><h1 class="page-title la-d-title" id="la-d-title" tabindex="-1">Run #' +
    esc(r.id) + " " + laPill(r.status_label || r.display_status, r.level) + "</h1>" +
    '<p class="page-sub la-d-sub">' + esc([name, brand, who].filter(Boolean).join(" · ")) + "</p>" +
    (meta.length ? '<p class="la-d-meta">' + esc(meta.join(" · ")) + "</p>" : "") + "</div>" + open + "</div>";
}

function laFunnelTile(label, n, sub, cls) {
  return '<div class="la-f-tile' + (cls ? " " + cls : "") + '"><div class="la-tile-label">' + esc(label) + '</div><div class="la-f-value">' +
    esc(laNum(n)) + '</div><div class="la-tile-sub">' + esc(sub || " ") + "</div></div>";
}

/** Pulled · Filtered out · Verified · Loaded with the reported numbers (null = "—"). */
function laFunnelHtml(r) {
  const c = r.counts || {};
  const num = (n) => typeof n === "number";
  const loadedSub = [r.goal != null ? "goal " + nfmt(r.goal) : "",
    c.skipped_existing ? nfmt(c.skipped_existing) + " already in the workspace" : "",
    c.load_failed ? nfmt(c.load_failed) + " failed to load" : ""].filter(Boolean).join(" · ");
  return '<section class="la-card la-funnel" aria-label="' + esc(r.counts_text || "No counts reported") + '">' +
    laFunnelTile("Pulled", c.pulled, r.source_label ? "from " + r.source_label : "") +
    laFunnelTile("Filtered out", c.filtered_out, num(c.eligible) ? nfmt(c.eligible) + " eligible" : "") +
    laFunnelTile("Verified", c.verified, num(c.verified) ? (r.origin === "engine" ? "strict “ok” only" : "as reported") : "") +
    laFunnelTile("Loaded", c.loaded, loadedSub, num(c.loaded) && c.loaded > 0 ? "la-f-ok" : "") + "</section>";
}

/** Labelled bars, widths relative to the largest row (display only). */
function laBarsHtml(rows) {
  const max = rows.reduce((m, x) => Math.max(m, x.count || 0), 0);
  return '<ul class="la-bars">' + rows.map((x) => {
    const pct = max > 0 && x.count > 0 ? Math.max(2, Math.round((x.count / max) * 100)) : 0;
    return '<li><span class="la-bars-label">' + esc(x.label) + '</span><span class="la-bar" aria-hidden="true"><i style="width:' + pct +
      '%"></i></span><b class="num">' + esc(nfmt(x.count)) + "</b></li>";
  }).join("") + "</ul>";
}

/** One breakdown card; no rows -> a "not reported" line instead of empty bars. */
function laBreakCardHtml(cls, title, note, rows, empty) {
  return '<section class="la-card la-break ' + cls + '"><header class="la-card-head"><h2>' + esc(title) + '</h2><span class="la-card-note">' +
    esc(note || "") + "</span></header>" + (rows && rows.length ? laBarsHtml(rows) : '<p class="la-none la-none-left la-d-none">' + esc(empty) + "</p>") +
    "</section>";
}

function laBreakdownsHtml(r) {
  const c = r.counts || {};
  const none = "Not reported by this run.";
  return laBreakCardHtml("la-break-filter", "Why records were filtered out", typeof c.filtered_out === "number" ? nfmt(c.filtered_out) : "",
      r.filter_breakdown, none) +
    laBreakCardHtml("la-break-verify", "Verification", typeof c.eligible === "number" ? nfmt(c.eligible) + " eligible" : "",
      r.verify_breakdown, none) +
    laBreakCardHtml("la-break-load", "Skipped by Instantly", "", r.load_rows, r.load_breakdown ? "Nothing was skipped." : none);
}

/** The failure / partial / skip reason, or the stalled sentence. */
function laDetailAlertHtml(r) {
  const ds = r.display_status;
  if (ds === "stalled") return '<div class="la-d-alert la-d-warn" role="note"><b>Stalled</b><p>' + esc(r.status_note || "") + "</p></div>";
  if (!r.failure_text && !r.failure_code) return "";
  const head = ds === "failed" ? "Failed" : ds === "partial" ? "Partly failed" : ds === "skipped" ? "Skipped" : "Reported problem";
  const tone = ds === "failed" ? "la-d-dead" : ds === "skipped" ? "la-d-muted" : "la-d-warn";
  const said = r.failure_reason && String(r.failure_text || "").indexOf(r.failure_reason) < 0 ? r.failure_reason : "";
  const foot = [r.failure_code ? "Code: " + r.failure_code : "", said ? "Reported reason: " + said : ""].filter(Boolean).join(" · ");
  return '<div class="la-d-alert ' + tone + '" role="note"><b>' + esc(head + (r.stage_label ? " at " + r.stage_label : "")) + "</b><p>" +
    esc(r.failure_text || r.failure_code) + "</p>" + (foot ? '<p class="la-sub">' + esc(foot) + "</p>" : "") + "</div>";
}

/** Shown only when the server says the reported counters contradict each other. */
function laMismatchHtml(r) {
  if (r.counts_consistent !== false) return "";
  return '<div class="la-d-alert la-d-warn la-d-mismatch" role="note"><b>These counts do not add up.</b><p>They are shown exactly as ' +
    "the loader reported them" + (r.counts_text ? ": " + esc(r.counts_text) : ".") + "</p></div>";
}

/** Details: label / value pairs; "—" for what this run did not report. */
function laDetailsHtml(r) {
  const D = "—";
  const techs = (r.technologies || []).length
    ? '<span class="la-chips">' + r.technologies.map((t) => '<span class="la-chip">' + esc(t) + "</span>").join("") + "</span>" : esc(D);
  const fin = r.finished_text ? r.finished_text + " · " + (r.duration_text || D) : laLive(r.status) ? "Still running" : D;
  const rows = [
    ["Origin", esc(r.origin_text || r.origin_label || D)],
    ["Trigger", esc(r.trigger_label || D)],
    ["Source", esc(r.source_label || D)],
    ["Technologies", techs],
    ["Countries", esc((r.countries || []).join(", ") || r.countries_text || D)],
    ["Started", esc(r.started_text || D)],
    ["Finished", esc(fin)],
  ];
  if (laLive(r.status)) rows.push(["Last report", esc(r.heartbeat_text || D)]);
  rows.push(["Stock before", esc(typeof r.stock_before === "number" ? nfmt(r.stock_before) + " unsent" : D)],
    ["Stock after", esc(r.stock_after_text ? r.stock_after_text + " unsent" : D)],
    ["Instantly skipped", esc(r.load_text || D)]);
  if (r.attempts) rows.push(["Attempts", esc(nfmt(r.attempts))]);
  if (r.alerted) rows.push(["Slack alert", "Sent"]);
  rows.push(["Run key", '<code class="la-d-key">' + esc(r.run_key || D) + "</code>"]);
  return '<section class="la-card la-d-details"><header class="la-card-head"><h2>Details</h2></header><dl class="la-dl">' +
    rows.map((x) => "<dt>" + esc(x[0]) + "</dt><dd>" + x[1] + "</dd>").join("") + "</dl></section>";
}

/** One PT clock time and one sentence per event, in id order. */
function laTimelineHtml(events) {
  const list = events || [];
  const body = list.length
    ? '<ol class="la-timeline">' + list.map((e) => '<li><span class="la-tl-at">' + esc(e.at_text || "—") + '</span><span class="la-tl-text">' +
      esc(e.text || "") + "</span></li>").join("") + "</ol>"
    : '<p class="la-none la-none-left la-d-none">No events recorded.</p>';
  return '<section class="la-card la-d-timeline"><header class="la-card-head"><h2>Timeline</h2><span class="la-card-note">Pacific time</span></header>' +
    body + "</section>";
}

/** The whole detail. `stale` = a poll failed after the detail had loaded. */
function laDetailHtml(d, f, stale) {
  const r = d.run;
  return '<div class="la-detail" data-run-id="' + esc(r.id) + '">' + laDetailHeadHtml(r, f || {}) +
    (stale ? '<p class="la-stale-note" role="status">' + esc(LA_STALE_NOTE + " " + laErrorText(stale)) + "</p>" : "") +
    laDetailAlertHtml(r) + laMismatchHtml(r) + laFunnelHtml(r) +
    '<div class="la-d-grid"><div class="la-d-col">' + laBreakdownsHtml(r) + '</div><div class="la-d-col">' + laDetailsHtml(r) +
    laTimelineHtml(d.events) + "</div></div></div>";
}

/** Unknown / pruned id (404), or the read failed: say so, keep the way back. */
function laDetailMissingHtml(id, code, f) {
  const title = /^\d+$/.test(String(id || "")) ? "Run #" + id : "Run not found";
  const retry = code === "not_found" ? "" : '<button class="btn-ghost" type="button" data-la-act="detail-refresh">Try again</button>';
  return '<div class="la-detail la-d-missing">' + laBackHtml(f || {}) + '<h1 class="page-title la-d-title" id="la-d-title" tabindex="-1">' +
    esc(title) + '</h1><div class="' + (code === "not_found" ? "la-d-gone" : "la-error") + '" role="alert"><p>' + esc(laErrorText(code)) +
    "</p>" + retry + "</div></div>";
}
