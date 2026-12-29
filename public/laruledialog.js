/* Lead Automation, Phase 2 (task 22): the rule dialog (mockup B) and the
 * confirm dialogs (enable / disable / Run now / delete / engine switch, in the
 * AI Responder's nudge-modal style, per the test plan's confirm-dialog gap). DOM-free string helpers; d = the
 * dialog's form state (laRx.dialog), sum = GET /api/lead-automation. Limits,
 * hints, countries and brand rules come from sum.rule_form. */
"use strict";

const laForm = (sum) => (sum && sum.rule_form) || { limits: {}, texts: {}, brand_notes: {}, demo_countries: [], default_countries: [] };

/** One field's error line (aria-describedby target), or "". */
function laFieldErrHtml(d, key) {
  const t = d.errors && d.errors[key];
  return t ? '<p class="la-f-err" id="la-r-err-' + esc(key) + '" role="alert">' + esc(t) + "</p>" : "";
}
const laInvalid = (d, key) => (d.errors && d.errors[key] ? ' aria-invalid="true" aria-describedby="la-r-err-' + esc(key) + '"' : "");

/** "Active  312 unsent · bounce 1.4%" and "Brand: … · Instantly workspace: …. <brand rule>" (ENG-UX-B-002). */
function laCampaignInfoHtml(sum, c) {
  if (!c) return "";
  const note = laForm(sum).brand_notes[c.brand] || "";
  return '<div class="la-r-camp-info" id="la-r-camp-info">' + laPill(c.status_text || "Unknown", c.sendable ? "ok" : "muted") +
    '<span class="la-sub">' + esc((c.unsent_text || "—") + " unsent · bounce " + (c.bounce_text || "—")) + "</span></div>" +
    '<p class="la-r-hint">' + esc("Brand: " + (c.brand_label || "—") + " · Instantly workspace: " + (c.workspace || "—") + ". " + note) + "</p>";
}

/** Only LEGACY campaigns without a rule (the summary lists only LEGACY CloudPeak / Inlume / Pelican). */
function laCampaignFieldHtml(sum, d) {
  const camps = (sum.campaigns || []);
  const cur = camps.find((c) => c.campaign_id === d.campaign_id) || null;
  if (d.mode === "edit") {
    return '<div class="la-r-field"><span class="la-r-label">Target campaign</span><div class="la-r-static">' +
      esc(d.campaign_name || (cur && cur.name) || "—") + "</div>" + laCampaignInfoHtml(sum, cur) + "</div>";
  }
  const free = camps.filter((c) => !c.rule);
  return '<div class="la-r-field"><label class="la-r-label" for="la-r-campaign">Target campaign</label>' +
    '<select id="la-r-campaign" data-lar-f="campaign_id"' + laInvalid(d, "campaign_id") + '><option value="">' +
    (free.length ? "Pick a campaign…" : "Every campaign already has a rule") + "</option>" +
    free.map((c) => '<option value="' + esc(c.campaign_id) + '"' + (c.campaign_id === d.campaign_id ? " selected" : "") + ">" + esc(c.name) +
      "</option>").join("") + "</select>" + laFieldErrHtml(d, "campaign_id") + laCampaignInfoHtml(sum, cur) + "</div>";
}

/** ENG-UX-B-003: which technologies the period already counts, and the new
 *  slots this rule takes against the SERVER's used / limit. The save is
 *  still decided by the server (409 tech_slots_full). */
function laSlotSentence(sum, techs) {
  const s = (sum && sum.tech_slots) || { used: 0, limit: 0, technologies: [] };
  const known = new Set((s.technologies || []).map((t) => String(t.tech).toLowerCase()));
  const old = techs.filter((t) => known.has(String(t).toLowerCase()));
  const fresh = techs.length - old.length;
  const total = (s.used || 0) + fresh;
  const parts = old.map((t, i) => (i === 0 ? t + " is already counted this period." : t + " is too."));
  parts.push("This rule uses " + nfmt(fresh) + (fresh === 1 ? " new slot" : " new slots") + " (" + nfmt(total) + " / " + nfmt(s.limit || 0) + " used).");
  return { text: parts.join(" "), over: total > (s.limit || 0) };
}

function laChipsHtml(kind, items, locked) {
  return items.map((t, i) => '<span class="la-r-chip">' + esc(t) + (locked ? "" : '<button type="button" class="la-r-chip-x" data-lar="' + kind +
    '-x" data-i="' + i + '" aria-label="' + esc("Remove " + t) + '">×</button>') + "</span>").join("");
}

function laTechFieldHtml(sum, d, locked) {
  const lim = laForm(sum).limits.tech_max || 0;
  const full = lim > 0 && d.technologies.length >= lim;
  const slot = laSlotSentence(sum, d.technologies);
  return '<div class="la-r-field"><label class="la-r-label" for="la-r-tech">' + esc(laForm(sum).texts.technologies_label || "BuiltWith technologies") +
    '</label><div class="la-r-chipbox' + (locked ? " is-locked" : "") + '"' + laInvalid(d, "technologies") + ">" + laChipsHtml("tech", d.technologies, locked) +
    (locked ? "" : '<input id="la-r-tech" type="text" autocomplete="off" placeholder="' + (full ? "Limit reached" : "Add a technology…") + '" value="' +
      esc(d.tech_input || "") + '"' + (full ? " disabled" : "") + ' aria-describedby="la-r-slots">') + "</div>" + laFieldErrHtml(d, "technologies") +
    '<p class="la-r-hint' + (slot.over ? " la-warn-text" : "") + '" id="la-r-slots">' + esc(locked ? locked : slot.text) + "</p></div>";
}

/** ENG-UX-B-004: demo countries only; the rest are offered in the picker with their count. */
function laCountryFieldHtml(sum, d, locked) {
  const left = (laForm(sum).demo_countries || []).filter((c) => !d.countries.includes(c));
  const hint = left.length ? nfmt(left.length) + (left.length === 1 ? " more demo country available" : " more demo countries available")
    : "Every demo country is selected";
  const pick = locked || !left.length ? "" : '<select id="la-r-country" aria-label="Add a country"><option value="">Add…</option>' +
    left.map((c) => '<option value="' + esc(c) + '">' + esc(c) + "</option>").join("") + "</select>";
  return '<div class="la-r-field"><span class="la-r-label" id="la-r-countries-l">Countries</span><div class="la-r-chipbox' + (locked ? " is-locked" : "") +
    '" role="group" aria-labelledby="la-r-countries-l"' + laInvalid(d, "countries") + ">" + laChipsHtml("country", d.countries, locked) + pick +
    '<span class="la-r-more" id="la-r-more">' + esc(hint) + "</span></div>" + laFieldErrHtml(d, "countries") + "</div>";
}

function laNumFieldHtml(d, key, label, hint, max) {
  return '<div class="la-r-field"><label class="la-r-label" for="la-r-' + key + '">' + esc(label) + "</label>" +
    '<input id="la-r-' + key + '" type="number" inputmode="numeric" min="1"' + (max ? ' max="' + esc(max) + '"' : "") +
    ' data-lar-f="' + key + '" value="' + esc(d[key]) + '"' + laInvalid(d, key) + ">" + laFieldErrHtml(d, key) +
    '<p class="la-r-hint">' + esc(hint || "") + "</p></div>";
}

/** ENG-UX-B-005: OFF by default (Gate A GAP-2 overrides the mockup). */
function laFirstNameHtml(d) {
  const on = !!d.require_first_name;
  return '<div class="la-r-field la-r-fn"><div class="la-r-fn-row"><button type="button" class="la-switch' + (on ? " is-on" : "") +
    '" id="la-r-fn" role="switch" aria-checked="' + on + '" aria-labelledby="la-r-fn-l" data-lar="fn"><i></i></button>' +
    '<span class="la-r-label" id="la-r-fn-l">Only load leads with a contact first name</span></div>' + laFieldErrHtml(d, "require_first_name") +
    '<p class="la-r-hint">Recommended when the campaign copy greets the lead by first name. While off, a lead without one gets the ' +
    "copy’s fallback greeting.</p></div>";
}

/** Mockup B: New / Edit top-up rule. */
function laRuleDialogHtml(sum, d) {
  const f = laForm(sum), edit = d.mode === "edit";
  const rule = edit ? laRuleById(sum, d.id) : null;
  const locked = rule && rule.open_run ? "Locked while run #" + rule.open_run.id + " is open. The other fields can change." : false;
  const draft = f.category_table && f.category_table.text;
  return '<div class="nudge-scrim" id="la-r-scrim"></div><div class="nudge-modal la-r-dialog" id="la-r-dialog" role="dialog" aria-modal="true" aria-labelledby="la-r-h">' +
    '<h2 class="nudge-title" id="la-r-h">' + (edit ? "Edit top-up rule" : "New top-up rule") + "</h2>" +
    '<p class="nudge-what">When this campaign’s unsent stock drops below the minimum, Outbound Deck adds verified BuiltWith leads to it.' +
    (edit ? "" : " The rule is created switched off.") + "</p>" + laCampaignFieldHtml(sum, d) +
    '<div class="la-r-field"><label class="la-r-label" for="la-r-name">Rule name</label><input id="la-r-name" type="text" autocomplete="off" data-lar-f="name"' +
    (f.limits.name_max ? ' maxlength="' + esc(f.limits.name_max) + '"' : "") + ' value="' + esc(d.name) + '"' + laInvalid(d, "name") + ">" +
    laFieldErrHtml(d, "name") + "</div>" + laTechFieldHtml(sum, d, locked) + laCountryFieldHtml(sum, d, locked) +
    '<div class="la-r-pair">' + laNumFieldHtml(d, "min_unsent", "Minimum unsent stock", f.texts.min_unsent_hint, f.limits.min_unsent_max) +
    laNumFieldHtml(d, "daily_cap", "Daily cap", f.texts.daily_cap_hint, f.limits.daily_cap_max) + "</div>" + laFirstNameHtml(d) +
    (draft ? '<div class="notice notice-warn la-r-draft" role="note"><span>' + esc(draft) + "</span></div>" : "") +
    (d.error ? '<p class="la-r-error" id="la-r-error" role="alert">' + esc(d.error) + "</p>" : "") +
    '<div class="nudge-acts la-r-acts">' + (edit && laCanEdit(sum) ? '<button type="button" class="btn-ghost btn-danger la-r-delete" id="la-r-delete" data-lar="delete">Delete rule</button>' : "") +
    '<button type="button" class="btn-ghost" id="la-r-cancel" data-lar="cancel">Cancel</button>' +
    '<button type="button" class="btn-primary" id="la-r-save" data-lar="save"' + (d.busy ? " disabled" : "") + ">" + (d.busy ? "Saving…" : "Save rule") +
    "</button></div></div>";
}

/** {title, body, ok} of a confirm dialog; c = {kind, id}. Names the rule / campaign and what happens. */
function laConfirmText(sum, c) {
  const r = laRuleById(sum, c.id) || {};
  const q = "“" + (r.name || "") + "”", camp = r.campaign_name || "this campaign";
  if (c.kind === "enable") {
    return { title: "Enable " + q + "?", ok: "Enable rule", body: "Outbound Deck will check " + camp + " after each stock sync and add verified " +
      "BuiltWith leads when fewer than " + nfmt(r.min_unsent || 0) + " unsent leads are waiting, up to " + nfmt(r.daily_cap || 0) + " a day." +
      (sum.engine && sum.engine.enabled ? "" : " Nothing runs until the engine switch is on too.") };
  }
  if (c.kind === "disable") {
    return { title: "Switch off " + q + "?", ok: "Switch off", body: "No new run starts for " + camp + "." +
      (r.open_run ? " Run #" + r.open_run.id + " stops before its next step; leads it already loaded stay in the campaign." : "") +
      " You can enable it again at any time." };
  }
  if (c.kind === "run") {
    return { title: "Run " + q + " now?", ok: "Run now", body: "Starts one run for " + camp + " now, without waiting for the stock to drop. " +
      "It loads at most " + nfmt(r.cap_left_today || 0) + " more leads today (what is left of the daily cap) and spends EmailListVerify credits." };
  }
  if (c.kind === "delete") {
    return { title: "Delete " + q + "?", ok: "Delete rule", body: "The rule is removed and no more runs start for " + camp +
      ". Its past runs stay in the run log. This cannot be undone here." };
  }
  const n = (sum.rules || []).filter((x) => x.state === "enabled").length;
  if (c.kind === "engine_on") {
    return { title: "Turn the engine on?", ok: "Turn engine on", body: "Enabled rules (" + nfmt(n) + " now) start topping up their campaigns " +
      "with verified BuiltWith leads when stock runs low, and Run now works. Each run spends EmailListVerify credits. You can turn it off at any time." };
  }
  return { title: "Turn the engine off?", ok: "Turn engine off", body: "No new run starts, automatic or Run now. A run in progress stops " +
    "before its next step; leads it already loaded stay in the campaign." };
}

function laConfirmHtml(sum, c) {
  const t = laConfirmText(sum, c);
  return '<div class="nudge-scrim" id="la-c-scrim"></div><div class="nudge-modal la-c-dialog" id="la-c-dialog" role="dialog" aria-modal="true" ' +
    'aria-labelledby="la-c-h" aria-describedby="la-c-what" data-kind="' + esc(c.kind) + '"><h2 class="nudge-title" id="la-c-h">' + esc(t.title) + "</h2>" +
    '<p class="nudge-what" id="la-c-what">' + esc(t.body) + "</p>" +
    (c.error ? '<p class="la-r-error" id="la-c-error" role="alert">' + esc(c.error) + "</p>" : "") +
    '<div class="nudge-acts"><button type="button" class="btn-ghost" id="la-c-cancel">Cancel</button><button type="button" class="btn-primary" id="la-c-ok"' +
    (c.busy ? " disabled" : "") + ">" + esc(c.busy ? "Working…" : t.ok) + "</button></div></div>";
}
