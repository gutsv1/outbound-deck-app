/* Lead Automation, Phase 2 (task 22): behaviour of the rules UI. Opens the
 * rule / confirm dialogs (drawn into #la-dialog, which polls never touch),
 * sends the writes of handoff TASK-004-021 and reloads the page data after
 * each success. Every refusal is shown in words (laErrorText) inside the
 * dialog that caused it; nothing is decided here that the server decides. */
"use strict";

const laRxBound = new WeakSet();

async function laSend(path, method, payload) {
  try {
    const opts = { method: method, headers: { Accept: "application/json", "Content-Type": "application/json" } };
    if (payload !== undefined) opts.body = JSON.stringify(payload);
    const res = await api(path, opts);
    let body = null;
    try { body = await res.json(); } catch (err) { body = null; }
    if (!body || typeof body !== "object") body = { ok: false, error: "lead_automation_unavailable" };
    return { ok: res.ok && body.ok === true, body: body };
  } catch (err) {
    if (err && err.message === "unauthenticated") throw err;
    return { ok: false, body: { ok: false, error: "network" } };
  }
}

/** The element a closed dialog hands focus back to. */
function laFindAct(act, id) {
  return Array.from(document.querySelectorAll("[data-lar]")).find((b) => b.dataset.lar === act &&
    (id == null || String(b.dataset.ruleId) === String(id))) || null;
}
function laFocusBack() {
  const b = laRx.back;
  const el = b ? laFindAct(b.act, b.id) : null;
  if (el && el.focus) el.focus();
}

function laPaintDialog() {
  const box = $("#la-dialog");
  if (!box) return;
  const sum = laUi.summary;
  const html = !sum ? "" : laRx.dialog ? laRuleDialogHtml(sum, laRx.dialog) : laRx.confirm ? laConfirmHtml(sum, laRx.confirm) : "";
  renderKeepFocus(box, () => { box.innerHTML = html; });
  dialogScrollLock(!!html);
  laDialogBind(box);
}

/** Page buttons (header, rules table): bound once per element. */
function laRxBind(root) {
  root.querySelectorAll("[data-lar]").forEach((b) => {
    if (laRxBound.has(b) || (b.closest && b.closest("#la-dialog"))) return;
    laRxBound.add(b);
    b.addEventListener("click", () => laRxAct(b.dataset.lar, b.dataset.ruleId));
  });
}

function laRxAct(act, id) {
  const sum = laUi.summary;
  if (!sum || !sum.engine || !sum.engine.available || laRx.dialog || laRx.confirm) return;
  laRx.back = { act: act, id: id == null ? null : id };
  if (act === "new" || act === "edit") return laOpenRuleDialog(act === "edit" ? laRuleById(sum, id) : null);
  if (act === "engine") laRx.confirm = { kind: sum.engine.enabled ? "engine_off" : "engine_on" };
  else if (act === "run") laRx.confirm = { kind: "run", id: id };
  else if (act === "toggle") {
    const r = laRuleById(sum, id);
    if (!r) return;
    laRx.confirm = { kind: r.state === "enabled" ? "disable" : "enable", id: id };
  } else return;
  laPaintDialog();
}

/** New: countries default to the server's list, first-name OFF (GAP-2). Edit: the rule's values. */
function laOpenRuleDialog(rule) {
  const f = laForm(laUi.summary);
  laRx.dialog = rule
    ? { mode: "edit", id: rule.id, campaign_id: rule.campaign_id, campaign_name: rule.campaign_name, name: rule.name,
      technologies: (rule.technologies || []).slice(), countries: (rule.countries || []).slice(), min_unsent: String(rule.min_unsent),
      daily_cap: String(rule.daily_cap), require_first_name: !!rule.require_first_name, tech_input: "", errors: {}, error: null, busy: false }
    : { mode: "new", id: null, campaign_id: "", name: "", technologies: [], countries: (f.default_countries || []).slice(),
      min_unsent: "", daily_cap: "", require_first_name: false, tech_input: "", errors: {}, error: null, busy: false };
  laPaintDialog();
  const first = $(rule ? "#la-r-name" : "#la-r-campaign");
  if (first && first.focus) first.focus();
}

/** The sentence under a field the server named (400 invalid_rule {field}). */
function laFieldText(field) {
  const l = laForm(laUi.summary).limits || {};
  const range = (max) => "Enter a whole number from 1 to " + nfmt(max || 0) + ".";
  if (field === "name") return "Give the rule a name of up to " + nfmt(l.name_max || 0) + " characters.";
  if (field === "campaign_id") return "Pick a LEGACY CloudPeak, Inlume or Pelican campaign.";
  if (field === "technologies") return "Add 1 to " + nfmt(l.tech_max || 0) + " different technologies (up to " + nfmt(l.name_max || 0) + " characters each).";
  if (field === "countries") return "Pick at least one demo country.";
  if (field === "min_unsent") return range(l.min_unsent_max);
  if (field === "daily_cap") return range(l.daily_cap_max);
  if (field === "require_first_name") return "Switch this on or off.";
  return laErrorText("invalid_rule");
}

const laWhole = (v) => /^\d+$/.test(String(v).trim());

/** Blank fields only (a range is the server's to judge); every blank one is named at once. */
function laBlankErrors(d) {
  const e = {};
  if (d.mode === "new" && !d.campaign_id) e.campaign_id = "Pick a campaign.";
  if (!String(d.name).trim()) e.name = "Give the rule a name.";
  if (!d.technologies.length) e.technologies = "Add at least one technology.";
  if (!d.countries.length) e.countries = "Pick at least one country.";
  if (!laWhole(d.min_unsent)) e.min_unsent = "Enter a whole number.";
  if (!laWhole(d.daily_cap)) e.daily_cap = "Enter a whole number.";
  return e;
}

/** POST body (new) or only the changed keys (edit; locked keys never sent). */
function laRulePayload(d, rule) {
  const all = { name: String(d.name).trim(), technologies: d.technologies.slice(), countries: d.countries.slice(),
    min_unsent: Number(String(d.min_unsent).trim()), daily_cap: Number(String(d.daily_cap).trim()), require_first_name: !!d.require_first_name };
  if (d.mode === "new") return Object.assign({ campaign_id: d.campaign_id }, all);
  const out = {}, same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of Object.keys(all)) {
    if ((k === "technologies" || k === "countries") && rule && rule.open_run) continue;
    if (!rule || !same(all[k], rule[k])) out[k] = all[k];
  }
  return out;
}

const LA_FIELD_ORDER = ["campaign_id", "name", "technologies", "countries", "min_unsent", "daily_cap", "require_first_name"];
function laFocusFirstBad(d) {
  const k = LA_FIELD_ORDER.find((x) => d.errors && d.errors[x]);
  const el = k ? $(k === "technologies" ? "#la-r-tech" : k === "countries" ? "#la-r-country" : k === "require_first_name" ? "#la-r-fn" : "#la-r-" + (k === "campaign_id" ? "campaign" : k)) : null;
  if (el && el.focus) el.focus();
  else if (d.error) { const s = $("#la-r-save"); if (s && s.focus) s.focus(); }
}

async function laSaveRule() {
  const d = laRx.dialog;
  if (!d || d.busy) return;
  if (String(d.tech_input || "").trim()) laAddTech(d.tech_input, true);
  const blank = laBlankErrors(d);
  if (Object.keys(blank).length) { Object.assign(d, { errors: blank, error: null }); laPaintDialog(); return laFocusFirstBad(d); }
  const rule = d.mode === "edit" ? laRuleById(laUi.summary, d.id) : null;
  const body = laRulePayload(d, rule);
  if (d.mode === "edit" && !Object.keys(body).length) return laCloseDialog();
  Object.assign(d, { busy: true, errors: {}, error: null });
  laPaintDialog();
  const r = await laSend(d.mode === "edit" ? "/api/lead-automation/rules/" + encodeURIComponent(d.id) : "/api/lead-automation/rules",
    d.mode === "edit" ? "PUT" : "POST", body);
  if (laRx.dialog !== d) return;
  d.busy = false;
  if (r.ok) { laRx.dialog = null; laPaintDialog(); laFocusBack(); return laReloadAfterWrite(); }
  const code = r.body.error, field = r.body.field;
  if (code === "invalid_rule" && field && field !== "body") d.errors = { [field]: laFieldText(field) };
  else if (code === "tech_slots_full") d.errors = { technologies: laErrorText(code, r.body) };
  else if (code === "campaign_has_rule" || code === "campaign_not_found") d.errors = { campaign_id: laErrorText(code) };
  else d.error = laErrorText(code, r.body);
  laPaintDialog();
  laFocusFirstBad(d);
}

function laCloseDialog() {
  const from = laRx.confirm && laRx.confirm.from;
  laRx.confirm = null;
  laRx.dialog = from || null;
  laPaintDialog();
  if (from) { const del = $("#la-r-delete"); if (del && del.focus) del.focus(); } else laFocusBack();
}

const LA_CONFIRM_CALLS = {
  enable: (id) => ["/rules/" + id + "/enable", "POST", { confirm: true }],
  disable: (id) => ["/rules/" + id + "/disable", "POST", {}],
  run: (id) => ["/rules/" + id + "/run", "POST", { confirm: true }],
  delete: (id) => ["/rules/" + id, "DELETE", undefined],
  engine_on: () => ["/engine", "PUT", { enabled: true, confirm: true }],
  engine_off: () => ["/engine", "PUT", { enabled: false }],
};

async function laConfirmOk() {
  const c = laRx.confirm;
  if (!c || c.busy) return;
  Object.assign(c, { busy: true, error: null });
  laPaintDialog();
  const call = LA_CONFIRM_CALLS[c.kind](encodeURIComponent(c.id == null ? "" : c.id));
  const r = await laSend("/api/lead-automation" + call[0], call[1], call[2]);
  if (laRx.confirm !== c) return;
  c.busy = false;
  if (!r.ok) { c.error = laErrorText(r.body.error, r.body); laPaintDialog(); const ok = $("#la-c-cancel"); if (ok && ok.focus) ok.focus(); return; }
  laRx.confirm = null;
  laPaintDialog();
  laFocusBack();
  laReloadAfterWrite();
}

/** Re-read summary + runs, keeping filters and Load-more depth (same path as a poll). */
function laReloadAfterWrite() {
  return laLoad(true);
}

/** Enter in the technology box adds a chip (inner spaces become dashes, like
 *  the server; a case-insensitive duplicate is ignored). */
function laAddTech(text, quiet) {
  const d = laRx.dialog;
  const t = String(text || "").trim().replace(/\s+/g, "-");
  d.tech_input = "";
  const max = laForm(laUi.summary).limits.tech_max || 0;
  if (t && !d.technologies.some((x) => x.toLowerCase() === t.toLowerCase()) && (!max || d.technologies.length < max)) d.technologies.push(t);
  if (d.errors) delete d.errors.technologies;
  if (!quiet) laPaintDialog();
}

/** Keyboard: Escape cancels, Tab stays inside the dialog. */
function laDialogKeys(ev, dlg) {
  if (ev.key === "Escape") { ev.preventDefault(); return laCloseDialog(); }
  if (ev.key !== "Tab") return;
  const stops = Array.from(dlg.querySelectorAll("input, select, button")).filter((b) => !b.disabled);
  if (!stops.length) return;
  const i = stops.indexOf(document.activeElement), last = stops.length - 1;
  if (ev.shiftKey ? i <= 0 : i === last || i < 0) { ev.preventDefault(); stops[ev.shiftKey ? last : 0].focus(); }
}

function laOnId(sel, type, fn) {
  const el = $(sel);
  if (el) el.addEventListener(type, fn);
  return el;
}

function laDialogBind(box) {
  const d = laRx.dialog;
  if (laRx.confirm) {
    const cancel = laOnId("#la-c-cancel", "click", laCloseDialog);
    laOnId("#la-c-ok", "click", laConfirmOk);
    laOnId("#la-c-scrim", "click", laCloseDialog);
    const dlg = laOnId("#la-c-dialog", "keydown", (ev) => laDialogKeys(ev, dlg));
    // Cancel holds focus: Enter on a fresh dialog never performs the write (as the AI Responder).
    if (cancel && cancel.focus && (!box.contains(document.activeElement) || document.activeElement === document.body)) cancel.focus();
    return;
  }
  if (!d) return;
  const dlg = laOnId("#la-r-dialog", "keydown", (ev) => laDialogKeys(ev, dlg));
  laOnId("#la-r-scrim", "click", laCloseDialog);
  laOnId("#la-r-campaign", "change", (ev) => { d.campaign_id = ev.target.value; delete d.errors.campaign_id; laPaintDialog(); });
  for (const k of ["name", "min_unsent", "daily_cap"]) {
    laOnId("#la-r-" + k, "input", (ev) => { d[k] = ev.target.value; });
  }
  laOnId("#la-r-tech", "input", (ev) => { d.tech_input = ev.target.value; });
  laOnId("#la-r-tech", "keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === ",") { ev.preventDefault(); laAddTech(ev.target.value); }
  });
  laOnId("#la-r-country", "change", (ev) => {
    if (ev.target.value && !d.countries.includes(ev.target.value)) d.countries.push(ev.target.value);
    delete d.errors.countries;
    laPaintDialog();
  });
  box.querySelectorAll("[data-lar]").forEach((b) => b.addEventListener("click", () => laDialogAct(b.dataset.lar, b)));
}

function laDialogAct(act, b) {
  const d = laRx.dialog;
  if (!d) return;
  if (act === "save") return laSaveRule();
  if (act === "cancel") return laCloseDialog();
  if (act === "fn") { d.require_first_name = !d.require_first_name; return laPaintDialog(); }
  if (act === "tech-x" || act === "country-x") {
    const list = act === "tech-x" ? d.technologies : d.countries;
    list.splice(Number(b.dataset.i), 1);
    laPaintDialog();
    const next = $(act === "tech-x" ? "#la-r-tech" : "#la-r-country");
    if (next && next.focus) next.focus();
    return;
  }
  if (act === "delete") {
    laRx.confirm = { kind: "delete", id: d.id, from: d };
    laRx.dialog = null;
    laPaintDialog();
  }
}
