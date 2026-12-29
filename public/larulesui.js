/* Lead Automation, Phase 2 top-up rules (/lead-automation, 2026-12-04, task 22).
 * Loaded right after leadautomation.js; shares its global scope (laUi, laPill,
 * laNum, laErrorText, laFetch, laLoad). Draws, only while the server says
 * engine.available: the Engine switch, + New rule, the Top-up rules table,
 * auto-disabled banners (mockup G), the live stage panel of an open engine
 * run (mockup C), the rule dialog (mockup B) and the confirm dialogs (styled
 * like the AI Responder's, as the test plan's
 * confirm-dialog gap asks). Every label, limit, level and sentence
 * comes from the server (summary.rules[], summary.rule_form, run detail);
 * this file holds no policy number. Loading it only declares names
 * (prefix la / LA_ / laRx). */
"use strict";

const laRx = { dialog: null, confirm: null, busy: false, back: null };
const LA_RULE_STATE_LEVEL = { enabled: "ok", disabled: "muted", auto_disabled: "dead" };
const LA_STAGES5 = [["preflight", "Preflight"], ["pulling", "Pull"], ["filtering", "Filter"], ["verifying", "Verify"], ["loading", "Load"]];

function laRxReset() {
  Object.assign(laRx, { dialog: null, confirm: null, busy: false, back: null });
}

const laCanEdit = (sum) => !!(sum && sum.can && sum.can.edit);
const laCanAct = (sum) => !!(sum && sum.can && sum.can.action);
const laRuleById = (sum, id) => ((sum && sum.rules) || []).find((r) => String(r.id) === String(id)) || null;

/** The open engine run the live panel follows: a running one first, else a queued one. */
function laOpenRunId(sum) {
  if (!sum || !sum.engine || !sum.engine.available) return null;
  const open = (sum.rules || []).map((r) => r.open_run).filter(Boolean);
  const pick = open.find((o) => o.status === "running") || open[0];
  return pick ? pick.id : null;
}

/** Mockup D header: "Engine [switch] On|Off". Without `action` only the state is shown. */
function laEngineSwitchHtml(sum) {
  const on = !!sum.engine.enabled;
  const word = '<span class="la-engine-word' + (on ? " is-on" : "") + '">' + (on ? "On" : "Off") + "</span>";
  if (!laCanAct(sum)) return '<span class="la-engine la-engine-ro" id="la-engine-state">Engine ' + word + "</span>";
  return '<span class="la-engine"><span class="la-engine-label" id="la-engine-l">Engine</span>' +
    '<button type="button" class="la-switch' + (on ? " is-on" : "") + '" id="la-engine" role="switch" aria-checked="' + on +
    '" aria-labelledby="la-engine-l" data-lar="engine"' + (laRx.busy ? " disabled" : "") + "><i></i></button>" + word + "</span>";
}

function laNewRuleBtnHtml(sum) {
  if (!laCanEdit(sum)) return "";
  return '<button class="btn-primary la-new-rule" id="la-new-rule" type="button" data-lar="new">+ New rule</button>';
}

/** Mockup G: one red banner per rule the system switched off. */
function laAutoBannersHtml(sum) {
  return (sum.rules || []).filter((r) => r.state === "auto_disabled").map((r) =>
    '<div class="la-auto-banner" role="alert" data-rule-id="' + esc(r.id) + '"><b>Rule “' + esc(r.name) +
    "” was switched off automatically</b><span>" + esc(r.disabled_text || "") + " No more leads will be added to " +
    esc(r.campaign_name || "this campaign") + " until an admin re-enables the rule. Re-enabling is refused while the cause is still there." +
    "</span></div>").join("");
}

/** Preflight → Pull → Filter → Verify → Load: done before the stage, current, upcoming. */
function laStepper5Html(stage, queued) {
  const at = queued ? -1 : LA_STAGES5.findIndex((s) => s[0] === stage);
  return '<ol class="la-steps la-steps5" aria-label="Stage">' + LA_STAGES5.map((s, i) =>
    '<li class="' + (i < at ? "is-done" : i === at ? "is-now" : "is-next") + '"' + (i === at ? ' aria-current="step"' : "") + ">" +
    esc(s[1]) + "</li>").join("") + "</ol>";
}

/** One counter: the number, else "••• in progress" at its own stage, else "— not started". */
function laLiveTile(label, n, stage, r, sub) {
  const at = LA_STAGES5.findIndex((s) => s[0] === r.stage);
  const mine = LA_STAGES5.findIndex((s) => s[0] === stage);
  const has = typeof n === "number";
  const now = !has && r.status === "running" && at === mine;
  const value = has ? nfmt(n) : now ? "•••" : "—";
  const note = has ? sub || " " : now ? "in progress" : "not started";
  return '<div class="la-live-tile' + (now ? " is-now" : "") + '" data-stage="' + esc(stage) + '"><div class="la-tile-label">' + esc(label) +
    '</div><div class="la-live-value">' + esc(value) + '</div><div class="la-tile-sub">' + esc(note) + "</div></div>";
}

/** Mockup C: "Run #id is in progress" with who / goal, the stepper, the stage
 *  sentence (server stage_help) and the four counters. live = GET /runs/:id. */
function laLivePanelHtml(sum, live) {
  const r = live && live.run;
  if (!r || !laLive(r.status)) return "";
  const c = r.counts || {};
  const pillText = (r.status_label || r.status) + (r.status === "running" && r.stage_label ? " · " + r.stage_label : "");
  const meta = [r.started_by ? "Started by " + r.started_by : "", r.started_ago_text || "",
    typeof r.goal === "number" ? "goal " + nfmt(r.goal) + " leads" : ""].filter(Boolean).join(" · ");
  const help = r.display_status === "stalled" ? r.status_note : r.stage_help;
  return '<section class="la-card la-live" id="la-live" data-run-id="' + esc(r.id) + '" aria-live="polite">' +
    '<header class="la-card-head"><h2><a class="la-run-id" href="' + esc(laHref(laUi.filters || {}, { run: r.id })) + '">Run #' +
    esc(r.id) + "</a> is in progress</h2>" + laPill(pillText, r.level) + "</header>" +
    '<div class="la-live-body"><div class="la-live-main"><div class="la-strong">' + esc(r.campaign_name || "—") + "</div>" +
    '<div class="la-sub la-live-meta">' + esc(meta) + "</div>" + laStepper5Html(r.stage, r.status === "queued") +
    (help ? '<p class="la-live-help">' + esc(help) + "</p>" : "") + '</div><div class="la-live-tiles">' +
    laLiveTile("Pulled", c.pulled, "pulling", r, (r.technologies || []).join(", ")) +
    laLiveTile("Filtered out", c.filtered_out, "filtering", r, typeof c.eligible === "number" ? nfmt(c.eligible) + " eligible" : "") +
    laLiveTile("Verified", c.verified, "verifying", r, "strict “ok” only") +
    laLiveTile("Loaded", c.loaded, "loading", r, typeof r.goal === "number" ? "of " + nfmt(r.goal) : "") +
    "</div></div></section>";
}

/** Under the state pill: the reason, the open run, or the last check (mockups C, D, G). */
function laRuleStateLine(r) {
  if (r.state === "auto_disabled") return r.disabled_text || "";
  const o = r.open_run;
  if (o) return "Run #" + o.id + (o.status === "running" ? " in progress" : " queued");
  if (r.last_check) return [r.last_check.text, r.last_check.at_text ? "checked " + r.last_check.at_text : ""].filter(Boolean).join(" · ");
  return r.state === "enabled" ? "Not checked yet" : "";
}

/** Notices from the last run (skipped technology, first-name fallback, ...) and used-up sources. */
function laRuleNoticesHtml(r) {
  const lines = (r.notices || []).map((n) => n.text || n.code);
  const gone = (r.source_left || []).filter((x) => x.exhausted).map((x) => x.tech + " (" + x.country + ")");
  if (gone.length) lines.push("BuiltWith has nothing new left for " + gone.join(", ") + ".");
  if (!lines.length) return "";
  return '<ul class="la-notices">' + lines.map((t) => "<li>" + esc(t) + "</li>").join("") + "</ul>";
}

/** Run now: disabled with the reason as its title while it cannot start. */
function laRunBtnHtml(sum, r) {
  const o = r.open_run;
  if (o) return '<button type="button" class="btn-ghost la-run-now" disabled>' + (o.status === "running" ? "Running…" : "Queued") + "</button>";
  const why = r.state !== "enabled" ? "Enable the rule first." : !sum.engine.enabled ? "The engine switch is off." : "";
  return '<button type="button" class="btn-ghost la-run-now" data-lar="run" data-rule-id="' + esc(r.id) + '"' +
    (why ? ' disabled title="' + esc(why) + '"' : "") + ">Run now</button>";
}

function laRuleToggleHtml(r) {
  const on = r.state === "enabled";
  return '<button type="button" class="la-switch' + (on ? " is-on" : "") + '" role="switch" aria-checked="' + on +
    '" aria-label="' + esc((on ? "Switch off rule " : "Enable rule ") + r.name) + '" data-lar="toggle" data-rule-id="' + esc(r.id) + '"' +
    (laRx.busy ? " disabled" : "") + "><i></i></button>";
}

function laRuleRowHtml(sum, r) {
  const name = laCanEdit(sum)
    ? '<button type="button" class="la-rule-name" data-lar="edit" data-rule-id="' + esc(r.id) + '" aria-label="' + esc("Edit rule " + r.name) +
      '">' + esc(r.name) + "</button>"
    : '<span class="la-rule-name">' + esc(r.name) + "</span>";
  const acts = laCanAct(sum) ? laRunBtnHtml(sum, r) + laRuleToggleHtml(r) : "";
  return '<tr class="la-rule la-rule-' + esc(r.state) + '" data-rule-id="' + esc(r.id) + '"><td>' + name +
    '<div class="la-sub">' + esc(r.campaign_name || "—") + "</div></td>" +
    '<td><div class="la-chips">' + (r.technologies || []).map((t) => '<span class="la-chip">' + esc(t) + "</span>").join("") + "</div></td>" +
    "<td>" + esc(r.countries_text || "—") + '</td><td class="num">' + esc(laNum(r.min_unsent)) + "</td>" +
    '<td class="num"><div>' + esc(laNum(r.daily_cap)) + '</div><div class="la-sub">' + esc(nfmt(r.loaded_today || 0)) + " today</div></td>" +
    '<td class="la-rule-state">' + laPill(r.state_label || r.state, LA_RULE_STATE_LEVEL[r.state] || "muted") +
    '<div class="la-note' + (r.state === "auto_disabled" ? " la-note-dead" : "") + '">' + esc(laRuleStateLine(r)) + "</div>" +
    laRuleNoticesHtml(r) + '</td><td class="la-rule-acts">' + acts + "</td></tr>";
}

/** The Top-up rules card (mockup D); the server's check note in the header. */
function laRulesHtml(sum) {
  const rules = sum.rules || [];
  const note = (sum.rule_form && sum.rule_form.texts && sum.rule_form.texts.check_note) || "";
  const body = rules.length
    ? '<div class="la-wrap"><table class="la-table la-rules-t"><thead><tr><th>Rule</th><th>BuiltWith technologies</th><th>Countries</th>' +
      '<th class="num">Min. unsent</th><th class="num">Daily cap</th><th>State</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>' +
      rules.map((r) => laRuleRowHtml(sum, r)).join("") + "</tbody></table></div>"
    : '<p class="la-none">No top-up rule yet.' + (laCanEdit(sum) ? " + New rule adds one for a LEGACY CloudPeak, Inlume or Pelican campaign." : "") + "</p>";
  return '<section class="la-card la-rules" id="la-rules-card"><header class="la-card-head"><h2>Top-up rules</h2>' +
    '<span class="la-card-note">' + esc(note) + "</span></header>" + body + "</section>";
}
