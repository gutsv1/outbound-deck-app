/* AI Responder screen (/ai-responder, Super Admin and Admin only).
 *
 * WHY ONE PAGE: the master switch, the draft settings and the knowledge base
 * decide together what the AI may write, so they are read together: settings
 * on top, the knowledge base underneath, the entry editor beside the list.
 * No tabs, no sub-pages (mockups A, B and G).
 *
 * Rules this file holds:
 *  - Drafts only. Nothing here sends anything; the switch only lets new
 *    qualifying replies get one draft.
 *  - Policy lives on the server. Reply types, their locks, workspaces and
 *    categories all come from GET /api/airesponder (`options`); no such list
 *    is written here. The 4,000 character counter mirrors the server limit
 *    for the reader; the server still checks.
 *  - No key or token is ever shown, only whether a board / agent id is set.
 *  - Render helpers are DOM-free string builders and every interpolated
 *    string goes through esc(). No top-level side effects. */
"use strict";

const AR_KB_MAX = 4000;

const arUi = {
  data: null, form: null, notice: null, busy: false, dialog: null, editor: null,
  filters: { scope: "", category: "", q: "" }, guarded: false, switchError: null, badField: null,
};

/** `30 Nov 21:05` in UTC; the caller adds " UTC" where the mockup shows it. */
function arWhen(iso) {
  const d = new Date(iso || "");
  if (isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCDate() + " " + MONTHS[d.getUTCMonth()] + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
}

function arCount(n) { return Number(n) || 0; }
function arNum(n) { return nfmt(arCount(n)); }

const AR_MISSING = {
  JETHATCH_API_KEY: "API key that can create cards",
  AIDRAFT_BOARD_ID: "a board",
  AIDRAFT_AGENT_ID: "a drafting agent",
  AIDRAFT_INGEST_TOKEN: "a callback token",
};

function arMissingText(missing) {
  return (missing || []).map((k) => AR_MISSING[k] || "one more Worker setting").join(" · ");
}

const AR_FIELDS = {
  enabled: "switch", types: "reply types", workspaces: "workspaces", campaigns: "campaigns", daily_cap: "daily limit",
  title: "title", category: "category", scope: "“applies to”", content: "“what the AI should know”", active: "Active",
};

/** A server refusal in plain words. `body` is the JSON answer, if any. */
function arErrorText(body) {
  const code = body && body.error;
  if (code === "bad_input") {
    if (body.field === "daily_cap") return "The daily limit value was not accepted. Enter a whole number from 1 to 2000.";
    const f = AR_FIELDS[body.field];
    return f ? "The " + f + " value was not accepted. Check it and save again." : "One of the values was not accepted. Check them and save again.";
  }
  if (code === "jethatch_unconfigured") {
    return "AI reply drafts cannot be turned on yet: the JetHatch connection is not finished. Needs: " + arMissingText(body.missing) + ".";
  }
  if (code === "kb_empty") return "AI reply drafts cannot be turned on with an empty knowledge base. Add at least one active entry first.";
  if (code === "last_active_entry") {
    return "This is the last active entry while AI reply drafts are ON. To switch it off or delete it, turn drafts off first.";
  }
  if (code === "kb_limit") return "The knowledge base is full. Delete an entry you no longer need, then add this one.";
  if (code === "not_found") return "This entry no longer exists. Reload the page to see the current list.";
  if (code === "admin_required" || code === "forbidden_page") return "Only a Super Admin or Admin can change this.";
  return "That could not be saved right now. Nothing was changed. Try again in a moment.";
}

function arSwitchBtn(id, on, label, disabled) {
  return '<button type="button" class="ar-switch' + (on ? " is-on" : "") + '" id="' + esc(id) + '" role="switch" aria-checked="' + (on ? "true" : "false") +
    '" aria-label="' + esc(label) + '"' + (disabled ? " disabled" : "") + '><span class="ar-knob"></span></button>';
}

function arMasterHtml(d) {
  const s = d.settings || {}, t = d.today || {}, c = d.connection || {};
  const on = !!s.enabled;
  const today = on
    ? "Today: <b>" + esc(arNum(t.cards)) + "</b> drafts · " + esc(arNum(t.ready)) + " ready · " + esc(arNum(t.drafting)) + " drafting · " +
      esc(arNum(t.refused)) + " refused · " + esc(arNum(t.failed)) + " failed"
    : "Today: " + esc(arNum(t.cards)) + " drafts";
  const who = on
    ? "Turned on" + (s.enabled_at ? " " + esc(arWhen(s.enabled_at)) + " UTC" : "") + (s.enabled_by ? " by " + esc(s.enabled_by) : "")
    : (arCount(t.cards) > 0 ? "Off now" : "Off since deploy");
  const sub = on
    ? "Every new qualifying reply gets one draft. Nothing is ever sent automatically."
    : (c.configured ? "No draft is written while this is off. Turning it on asks for confirmation."
      : "Finish the JetHatch connection below before this can be turned on.");
  return '<div class="ar-master' + (on ? " is-on" : "") + '" id="ar-master">' +
    arSwitchBtn("ar-enabled", on, "AI reply drafts", arUi.busy || (!on && !c.configured)) +
    '<div class="ar-master-text"><strong>AI reply drafts are ' + (on ? "ON" : "OFF") + "</strong><span>" + esc(sub) + "</span></div>" +
    '<div class="ar-master-meta"><span>' + who + "</span><span>" + today + "</span></div></div>";
}

function arConnectionHtml(d) {
  const c = d.connection || {}, t = d.today || {};
  if (c.configured) {
    return '<div class="ar-conn" id="ar-conn"><span class="ar-dot is-ok"></span><span>JetHatch <b>connected</b></span>' +
      "<span>Board <b>" + (c.board_id_set ? "set" : "not set") + "</b></span><span>Agent <b>" + (c.agent_id_set ? "set" : "not set") + "</b></span>" +
      "<span>Daily limit <b>" + esc(arNum(t.cards)) + " / " + esc(arNum(t.cap)) + "</b> used</span>" +
      (c.last_error ? '<span class="ar-conn-err">Last draft failed: ' + esc(c.last_error) + "</span>" : "") + "</div>";
  }
  return '<div class="ar-conn" id="ar-conn"><span class="ar-dot is-bad"></span><span>JetHatch <b>not connected</b></span>' +
    "<span>Needs: " + esc(arMissingText(c.missing)) + "</span></div>" +
    '<div class="notice notice-warn ar-setup"><span><strong>One-time setup by an engineer.</strong> The JetHatch API key, board and drafting agent are set as ' +
    "Worker settings, not on this page. Until then drafts cannot be switched on, but you can already write the knowledge base.</span></div>";
}

function arFormFrom(s) {
  return {
    types: (s.types || []).slice(), workspaces: (s.workspaces || []).slice(),
    campaigns: (s.campaigns || []).join(", "), daily_cap: String(s.daily_cap == null ? "" : s.daily_cap),
  };
}

function arChip(kind, o, on, locked) {
  return '<label class="ar-chip' + (on && !locked ? " is-on" : "") + (locked ? " is-locked" : "") + '">' +
    '<input type="checkbox" data-ar-' + kind + '="' + esc(o.key) + '"' + (on && !locked ? " checked" : "") + (locked ? " disabled" : "") + ">" +
    "<span>" + esc(o.label) + "</span></label>";
}

function arSettingsHtml(d, form) {
  const o = d.options || {};
  // Locked types read as "never drafted", not as a choice: they go last, after
  // every type the person can actually tick.
  const typeOpts = (o.types || []).slice().sort((a, b) => (a.locked ? 1 : 0) - (b.locked ? 1 : 0));
  const types = typeOpts.map((t) => arChip("type", t, form.types.includes(t.key), !!t.locked)).join("");
  const spaces = (o.workspaces || []).map((w) => arChip("ws", w, form.workspaces.includes(w.key), false)).join("");
  const n = arUi.notice;
  return '<div class="ar-settings"><div class="ar-col">' +
    '<div class="ar-k" id="ar-types-h">Write a draft when the reply is a…</div>' +
    '<div class="ar-chips" role="group" aria-labelledby="ar-types-h">' + types + "</div>" +
    '<p class="ar-hint">Greyed types are never drafted: negative replies, do-not-contact and automatic replies. This cannot be changed here.</p></div>' +
    '<div class="ar-col"><div class="ar-k" id="ar-ws-h">For these workspaces</div>' +
    '<div class="ar-chips" role="group" aria-labelledby="ar-ws-h">' + spaces + "</div>" +
    '<label class="ar-k" for="ar-campaigns">Only these campaigns (optional)</label>' +
    '<input class="ar-input' + arBadCls("campaigns") + '" id="ar-campaigns" type="text" value="' + esc(form.campaigns) + '"' + arBadAria("campaigns") +
    ' placeholder="Empty = all campaigns">' +
    '<p class="ar-hint">Comma-separated. A reply is drafted only when its campaign name contains one of these.</p>' +
    '<label class="ar-k" for="ar-cap">Daily limit</label>' +
    '<div class="ar-cap"><input class="ar-input' + arBadCls("daily_cap") + '" id="ar-cap" type="number" min="1" max="2000" step="1" inputmode="numeric" value="' +
    esc(form.daily_cap) + '"' + arBadAria("daily_cap") + ">" +
    "<span>drafts per day, 1 to 2000: a safety cap on JetHatch usage</span></div></div></div>" +
    '<div class="ar-foot"><button type="button" class="btn-primary" id="ar-save"' + (arUi.busy ? " disabled" : "") + ">Save settings</button>" +
    (n ? '<span class="ar-msg ' + (n.ok ? "is-ok" : "is-bad") + '" id="ar-notice" role="' + (n.ok ? "status" : "alert") + '">' + esc(n.text) + "</span>" : "") +
    '<span class="ar-foot-note">Changes apply to replies that arrive after you save. Every change is recorded.</span></div>';
}

function arLabel(list, key) {
  const hit = (list || []).find((x) => x.key === key);
  return hit ? hit.label : key;
}
function arScopeLabel(d, key) { return key === "all" ? "All workspaces" : arLabel(d.options && d.options.workspaces, key); }

/** The client-side filters: a workspace also shows the entries for all workspaces, since they apply to it. */
function arKbVisible(kb, f) {
  const q = String(f.q || "").trim().toLowerCase();
  return (kb || []).filter((e) =>
    (!f.scope || e.scope === f.scope || e.scope === "all") && (!f.category || e.category === f.category) &&
    (!q || (String(e.title) + "\n" + String(e.content)).toLowerCase().includes(q)));
}

function arKbListHtml(d, f, selectedId, split) {
  const kb = d.kb || [];
  if (!kb.length) {
    return '<div class="ar-empty" id="ar-empty"><h3>No knowledge base entries yet.</h3>' +
      "<p>Add what the AI may say: pricing, the offer, answers to common objections, tone, and what it must never say.</p>" +
      "<ol><li>Click <b>+ Add entry</b> and write it the way you would brief a new SDR.</li><li>Choose which workspace it applies to.</li>" +
      "<li>Turn AI reply drafts on at the top of this page.</li></ol></div>";
  }
  const rows = arKbVisible(kb, f).map((e) => {
    const sel = selectedId === e.id;
    return '<tr class="ld-row ar-row' + (e.active ? "" : " is-off") + (sel ? " is-sel" : "") + '" data-ar-entry="' + esc(e.id) + '" tabindex="0"' +
      (sel ? ' aria-selected="true"' : "") + "><td><strong>" + esc(e.title) + "</strong></td>" +
      '<td><span class="ar-cat ar-cat-' + esc(e.category) + '">' + esc(arLabel(d.options && d.options.categories, e.category)) + "</span></td>" +
      "<td>" + esc(arScopeLabel(d, e.scope)) + "</td>" +
      "<td>" + (arCount(e.used_7d) > 0 ? esc(arNum(e.used_7d)) + (arCount(e.used_7d) === 1 ? " draft" : " drafts") : "—") + "</td>" +
      '<td class="ar-upd">' + esc(arWhen(e.updated_at)) + "</td>" +
      '<td><span class="pill ' + (e.active ? "pill-ready" : "pill-muted") + '">' + (e.active ? "Active" : "Off") + "</span></td></tr>";
  }).join("");
  return '<table class="ld-table ar-table' + (split ? " is-split" : "") + '"><thead><tr><th>ENTRY</th><th>CATEGORY</th><th>APPLIES TO</th><th>USED (7D)</th>' +
    '<th class="ar-upd">UPDATED</th><th>STATUS</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="6" class="ar-none">No entries match these filters.</td></tr>') + "</tbody></table>";
}

function arOptions(list, value) {
  return (list || []).map((o) => '<option value="' + esc(o.key) + '"' + (o.key === value ? " selected" : "") + ">" + esc(o.label) + "</option>").join("");
}

function arCounterText(n) { return nfmt(n) + " / " + nfmt(AR_KB_MAX) + " characters"; }
function arOverLimit(content) { return String(content || "").length > AR_KB_MAX; }

function arEditorHtml(ed, d) {
  const o = d.options || {};
  const scopes = [{ key: "all", label: "All workspaces" }].concat(o.workspaces || []);
  const over = arOverLimit(ed.content);
  const src = ed.id == null ? null : (d.kb || []).find((e) => e.id === ed.id);
  const meta = src
    ? "Last edited " + esc(arWhen(src.updated_at)) + " UTC" + (src.updated_by ? " by " + esc(src.updated_by) : "") +
      " · used in " + esc(arNum(src.used_7d)) + (arCount(src.used_7d) === 1 ? " draft" : " drafts") + " this week"
    : "Not saved yet";
  return '<aside class="ar-editor" id="ar-editor" aria-labelledby="ar-e-h">' +
    '<div class="ar-e-head"><strong id="ar-e-h">' + (ed.id == null ? "New entry" : "Edit entry") + '</strong><span class="ar-e-meta">' + meta + "</span>" +
    '<button type="button" class="btn-ghost ar-e-x" id="ar-e-close" aria-label="Close editor">×</button></div>' +
    '<div class="ar-e-body"><label class="ar-k" for="ar-e-title">Title</label>' +
    '<input class="ar-input' + arBadCls("title") + '" id="ar-e-title" type="text" maxlength="120" value="' + esc(ed.title) + '"' + arBadAria("title") + ">" +
    '<div class="ar-e-two"><div><label class="ar-k" for="ar-e-cat">Category</label><select class="ar-input' + arBadCls("category") +
    '" id="ar-e-cat"' + arBadAria("category") + ">" + arOptions(o.categories, ed.category) + "</select></div>" +
    '<div><label class="ar-k" for="ar-e-scope">Applies to</label><select class="ar-input' + arBadCls("scope") +
    '" id="ar-e-scope"' + arBadAria("scope") + ">" + arOptions(scopes, ed.scope) + "</select></div></div>" +
    '<label class="ar-k" for="ar-e-content">What the AI should know</label>' +
    '<textarea class="ar-input ar-e-content' + arBadCls("content") + '" id="ar-e-content" rows="12"' + arBadAria("content") + ">" + esc(ed.content) + "</textarea>" +
    (arUi.badField ? '<p class="ar-hint ar-bad-hint" id="ar-bad-hint">Edit the highlighted field to clear this.</p>' : "") +
    '<div class="ar-e-count' + (over ? " is-over" : "") + '" id="ar-e-count">' + esc(arCounterText(String(ed.content || "").length)) + "</div>" +
    '<p class="ar-hint">Write in plain language, the way you would brief a new SDR. The AI may only state facts that appear in the knowledge base.</p>' +
    '<div class="ar-e-active' + (ed.active ? " is-on" : "") + '">' + arSwitchBtn("ar-e-active", !!ed.active, "Active", false) +
    '<div class="ar-master-text"><strong>Active</strong><span>Used in new drafts. Turn off to keep the entry without using it.</span></div></div>' +
    (ed.error ? '<div class="ar-msg is-bad" id="ar-e-error" role="alert">' + esc(ed.error) + "</div>" : "") +
    '<div class="ar-e-acts"><button type="button" class="btn-primary" id="ar-e-save"' + (over || ed.busy ? " disabled" : "") + ">Save entry</button>" +
    '<button type="button" class="btn-ghost" id="ar-e-cancel">Cancel</button>' +
    '<span class="ar-foot-note">Applies to the next draft. Existing drafts are not rewritten.</span>' +
    (ed.id == null ? "" : '<button type="button" class="btn-link btn-danger" id="ar-e-delete">Delete entry…</button>') + "</div></div></aside>";
}

function arKbHtml(d) {
  const o = d.options || {}, f = arUi.filters, ed = arUi.editor;
  const active = (d.kb || []).filter((e) => e.active).length;
  return '<section class="panel ar-panel" aria-labelledby="ar-kb-h"><div class="panel-head"><h2 class="ar-title" id="ar-kb-h">Knowledge base</h2>' +
    '<div class="panel-note" id="ar-kb-note">What the AI is allowed to say. ' + esc(arNum(active)) + (active === 1 ? " active entry" : " active entries") + " · click a row to edit.</div></div>" +
    '<div class="ar-body"><div class="ld-filters ar-filters"><select id="ar-f-scope" aria-label="Workspace"><option value="">All workspaces</option>' + arOptions(o.workspaces, f.scope) + "</select>" +
    '<select id="ar-f-cat" aria-label="Category"><option value="">All categories</option>' + arOptions(o.categories, f.category) + "</select>" +
    '<input type="search" id="ar-f-q" placeholder="Search entries…" aria-label="Search entries" value="' + esc(f.q) + '">' +
    '<button type="button" class="btn-primary" id="ar-add">+ Add entry</button></div>' +
    '<div class="ar-split' + (ed ? " is-open" : "") + '"><div class="ar-list" id="ar-list">' + arKbListHtml(d, f, ed ? ed.id : null, !!ed) + "</div>" +
    (ed ? arEditorHtml(ed, d) : "") + "</div></div></section>";
}

function arDialogHtml(dlg) {
  const enable = dlg.kind === "enable";
  return '<div class="nudge-scrim" id="ar-scrim"></div><div class="nudge-modal ar-dialog" id="ar-dialog" role="dialog" aria-modal="true" aria-labelledby="ar-d-h">' +
    '<h2 class="nudge-title" id="ar-d-h">' + (enable ? "Turn AI reply drafts on?" : "Delete this entry?") + "</h2>" +
    '<p class="nudge-what">' + (enable
      ? "From now on every new qualifying reply gets one draft, written by the JetHatch agent from the knowledge base. Drafts are never sent automatically: a person always reviews and clicks Send. You can turn this off at any time."
      : "“" + esc(dlg.title) + "” will be removed from the knowledge base and no longer used in new drafts. Existing drafts are not changed. This cannot be undone here.") + "</p>" +
    '<div class="nudge-acts"><button type="button" class="btn-ghost" id="ar-d-cancel">Cancel</button>' +
    '<button type="button" class="btn-primary" id="ar-d-ok">' + (enable ? "Turn drafts on" : "Delete entry") + "</button></div></div>";
}

function arPageHtml(d) {
  return '<section class="panel ar-panel" aria-labelledby="ar-h"><div class="panel-head"><h1 class="ar-title" id="ar-h">AI Responder</h1>' +
    '<div class="panel-note ar-note">Reply drafts for the Lead Dashboard, written by a JetHatch agent from the knowledge base below. Drafts only: a person always clicks Send.</div></div>' +
    '<div class="ar-body">' + arMasterHtml(d) +
    (arUi.switchError ? '<div class="notice notice-warn ar-setup" id="ar-switch-error" role="alert"><span>' + esc(arUi.switchError) + "</span></div>" : "") +
    arConnectionHtml(d) + arSettingsHtml(d, arUi.form || arFormFrom(d.settings || {})) + "</div></section>" +
    arKbHtml(d) + (arUi.dialog ? arDialogHtml(arUi.dialog) : "");
}

// ── Behaviour ───────────────────────────────────────────────────────────────

function arEditorValues(ed) {
  return { title: ed.title, category: ed.category, scope: ed.scope, content: ed.content, active: !!ed.active };
}
function arDirty() {
  const ed = arUi.editor;
  return !!ed && JSON.stringify(arEditorValues(ed)) !== ed.base;
}
/** True when the open editor may be dropped (nothing unsaved, or the person agreed). */
function arLeaveEditor() {
  return !arDirty() || window.confirm("This entry has unsaved changes. Discard them?");
}

function arSetEntryParam(id) {
  const url = new URL(window.location.pathname + window.location.search, window.location.origin);
  if (id == null) url.searchParams.delete("entry"); else url.searchParams.set("entry", String(id));
  window.history.replaceState({}, "", url);
}

function arEditorFor(d, entry) {
  const cats = (d.options && d.options.categories) || [];
  const ed = entry
    ? { id: entry.id, title: entry.title, category: entry.category, scope: entry.scope, content: entry.content, active: !!entry.active }
    : { id: null, title: "", category: cats.length ? cats[0].key : "", scope: "all", content: "", active: true };
  ed.error = null; ed.busy = false;
  ed.base = JSON.stringify(arEditorValues(ed));
  return ed;
}

async function arSend(path, method, payload) {
  try {
    const opts = { method: method, headers: { Accept: "application/json", "Content-Type": "application/json" } };
    if (payload !== undefined) opts.body = JSON.stringify(payload);
    const res = await api(path, opts);
    let body = null;
    try { body = await res.json(); } catch (err) { body = null; }
    return { ok: res.ok && !!body && body.ok === true, body: body };
  } catch (err) {
    return { ok: false, body: null };
  }
}

function arPaint() {
  const root = $("#ar-root");
  if (!root || state.mounted !== "ai-responder" || !arUi.data) return;
  renderKeepFocus(root, () => { root.innerHTML = arPageHtml(arUi.data); });
  arBind();
  dialogScrollLock(!!arUi.dialog);
}

function arOn(sel, type, fn) {
  const el = $(sel);
  if (el) el.addEventListener(type, fn);
  return el;
}

function arBindRows() {
  document.querySelectorAll("[data-ar-entry]").forEach((tr) => {
    const open = () => arOpenEditor(Number(tr.getAttribute("data-ar-entry")));
    tr.addEventListener("click", open);
    tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(); } });
  });
}

function arPaintList() {
  const list = $("#ar-list");
  if (!list) return;
  list.innerHTML = arKbListHtml(arUi.data, arUi.filters, arUi.editor ? arUi.editor.id : null, !!arUi.editor);
  arBindRows();
}

function arBindChips(kind, key) {
  document.querySelectorAll("[data-ar-" + kind + "]").forEach((box) => box.addEventListener("change", () => {
    const k = box.getAttribute("data-ar-" + kind);
    const set = arUi.form[key].filter((x) => x !== k);
    if (box.checked) set.push(k);
    arUi.form[key] = set;
    const chip = box.closest && box.closest("label");
    if (chip && chip.classList) chip.classList.toggle("is-on", !!box.checked);
  }));
}

function arBind() {
  arOn("#ar-enabled", "click", arToggle);
  arBindChips("type", "types");
  arBindChips("ws", "workspaces");
  arOn("#ar-campaigns", "input", (ev) => { arUi.form.campaigns = ev.target.value; arClearBad("campaigns", ev.target); });
  arOn("#ar-cap", "input", (ev) => { arUi.form.daily_cap = ev.target.value; arClearBad("daily_cap", ev.target); });
  arOn("#ar-save", "click", arSaveSettings);
  arOn("#ar-f-scope", "change", (ev) => { arUi.filters.scope = ev.target.value; arPaintList(); });
  arOn("#ar-f-cat", "change", (ev) => { arUi.filters.category = ev.target.value; arPaintList(); });
  arOn("#ar-f-q", "input", (ev) => { arUi.filters.q = ev.target.value; arPaintList(); });
  arOn("#ar-add", "click", () => arOpenEditor(null));
  arBindRows();
  const ed = arUi.editor;
  if (ed) {
    arOn("#ar-e-title", "input", (ev) => { ed.title = ev.target.value; arClearBad("title", ev.target); });
    arOn("#ar-e-cat", "change", (ev) => { ed.category = ev.target.value; arClearBad("category", ev.target); });
    arOn("#ar-e-scope", "change", (ev) => { ed.scope = ev.target.value; arClearBad("scope", ev.target); });
    arOn("#ar-e-content", "input", (ev) => {
      ed.content = ev.target.value;
      const count = $("#ar-e-count"), save = $("#ar-e-save"), over = arOverLimit(ed.content);
      if (count) { count.textContent = arCounterText(ed.content.length); count.className = "ar-e-count" + (over ? " is-over" : ""); }
      if (save) save.disabled = over || ed.busy;
      arClearBad("content", ev.target);
    });
    arOn("#ar-e-active", "click", () => { ed.active = !ed.active; arPaint(); });
    arOn("#ar-e-save", "click", arSaveEntry);
    arOn("#ar-e-cancel", "click", arCloseEditor);
    arOn("#ar-e-close", "click", arCloseEditor);
    arOn("#ar-e-delete", "click", () => { arUi.dialog = { kind: "delete", title: ed.title }; arPaint(); });
  }
  if (arUi.dialog) {
    const cancel = arOn("#ar-d-cancel", "click", arCloseDialog);
    const ok = arOn("#ar-d-ok", "click", arConfirmDialog);
    arOn("#ar-scrim", "click", arCloseDialog);
    arOn("#ar-dialog", "keydown", (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); arCloseDialog(); }
      else if (ev.key === "Tab") dialogTrapTab(ev, cancel, ok);
    });
    // Cancel holds focus: Enter on a fresh dialog never performs the write.
    if (cancel && cancel.focus && document.activeElement !== ok) cancel.focus();
  }
}

function arCloseDialog() {
  const kind = arUi.dialog && arUi.dialog.kind;
  arUi.dialog = null;
  arPaint();
  const back = $(kind === "delete" ? "#ar-e-delete" : "#ar-enabled");
  if (back && back.focus) back.focus();
}

function arConfirmDialog() {
  const kind = arUi.dialog && arUi.dialog.kind;
  arUi.dialog = null;
  if (kind === "enable") return arPutSwitch(true);
  if (kind === "delete") return arDeleteEntry();
  arPaint();
}

/** OFF is immediate; ON goes through the confirm dialog first. An empty
 *  knowledge base is refused BEFORE the dialog: asking "turn drafts on?" and
 *  then refusing the answer is a dead end. */
function arToggle() {
  if (arUi.busy || !arUi.data) return;
  if (arUi.data.settings && arUi.data.settings.enabled) return arPutSwitch(false);
  const active = (arUi.data.kb || []).filter((e) => e.active).length;
  if (!active) {
    arUi.switchError = arErrorText({ error: "kb_empty" });
    const add = $("#ar-add");
    arPaint();
    if (add && add.scrollIntoView) add.scrollIntoView({ block: "center" });
    const again = $("#ar-add");
    if (again && again.focus) again.focus();
    return;
  }
  arUi.switchError = null;
  arUi.dialog = { kind: "enable" };
  arPaint();
}

async function arPutSwitch(on) {
  arUi.busy = true; arUi.switchError = null;
  arPaint();
  const r = await arSend("/api/airesponder/settings", "PUT", on ? { enabled: true, confirm: true } : { enabled: false });
  arUi.busy = false;
  if (r.ok) arUi.data = r.body; else arUi.switchError = arErrorText(r.body);
  arPaint();
}

/** Only the fields that differ from what the server last said. */
function arSettingsChanges(d, form) {
  const s = d.settings || {}, o = d.options || {}, out = {};
  const pick = (opts, chosen) => (opts || []).filter((x) => !x.locked && chosen.includes(x.key)).map((x) => x.key);
  const same = (a, b) => a.slice().sort().join("\n") === (b || []).slice().sort().join("\n");
  const types = pick(o.types, form.types), spaces = pick(o.workspaces, form.workspaces);
  const camps = String(form.campaigns || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!same(types, s.types)) out.types = types;
  if (!same(spaces, s.workspaces)) out.workspaces = spaces;
  if (!same(camps, s.campaigns)) out.campaigns = camps;
  const cap = String(form.daily_cap).trim() === "" ? NaN : Number(form.daily_cap);
  if (cap !== s.daily_cap) out.daily_cap = Number.isFinite(cap) ? cap : null;
  return out;
}

async function arSaveSettings() {
  if (arUi.busy || !arUi.data) return;
  const changes = arSettingsChanges(arUi.data, arUi.form);
  if (!Object.keys(changes).length) {
    arUi.notice = { ok: true, text: "Nothing to save: the settings are unchanged." };
    return arPaint();
  }
  arUi.busy = true; arUi.notice = null; arUi.badField = null;
  arPaint();
  const r = await arSend("/api/airesponder/settings", "PUT", changes);
  arUi.busy = false;
  if (r.ok) {
    arUi.data = r.body;
    arUi.form = arFormFrom(r.body.settings || {});
    arUi.badField = null;
    arUi.notice = { ok: true, text: "✓ Saved " + arWhen(new Date().toISOString()) + " UTC" };
  } else {
    arUi.badField = arErrorField(r.body);
    arUi.notice = { ok: false, text: arErrorText(r.body) };
  }
  arPaint();
  const bad = arUi.badField ? $(".ar-input.is-bad") : null;
  if (bad && bad.focus) bad.focus();
}

function arOpenEditor(id) {
  if (!arUi.data || !arLeaveEditor()) return;
  const entry = id == null ? null : (arUi.data.kb || []).find((e) => e.id === id);
  if (id != null && !entry) return;
  arUi.editor = arEditorFor(arUi.data, entry);
  arUi.badField = null;
  arSetEntryParam(entry ? entry.id : null);
  arPaint();
  const title = $("#ar-e-title");
  if (title && title.scrollIntoView) title.scrollIntoView({ block: "center" });
  if (title && title.focus) title.focus();
}

function arCloseEditor() {
  if (!arLeaveEditor()) return;
  arUi.editor = null;
  arSetEntryParam(null);
  arPaint();
}

async function arSaveEntry() {
  const ed = arUi.editor;
  if (!ed || ed.busy || arOverLimit(ed.content)) return;
  const now = arEditorValues(ed);
  let payload = now;
  if (ed.id != null) {
    const was = JSON.parse(ed.base);
    payload = {};
    for (const k of Object.keys(now)) if (now[k] !== was[k]) payload[k] = now[k];
    if (!Object.keys(payload).length) { ed.error = null; return arPaint(); }
  }
  ed.busy = true; ed.error = null; arUi.badField = null;
  arPaint();
  const r = ed.id == null
    ? await arSend("/api/airesponder/kb", "POST", payload)
    : await arSend("/api/airesponder/kb/" + encodeURIComponent(ed.id), "PUT", payload);
  if (arUi.editor !== ed) return;
  ed.busy = false;
  if (r.ok && r.body.entry) {
    // The unsaved-or-empty-knowledge warning is about the state before this
    // save: drop it rather than leave an amber box that is no longer true.
    arUi.switchError = null;
    const saved = r.body.entry;
    const kb = arUi.data.kb || (arUi.data.kb = []);
    const i = kb.findIndex((e) => e.id === saved.id);
    if (i >= 0) kb[i] = saved; else kb.push(saved);
    arUi.editor = arEditorFor(arUi.data, saved);
    arSetEntryParam(saved.id);
  } else {
    ed.error = arErrorText(r.body);
    arUi.badField = arErrorField(r.body);
  }
  arPaint();
  const bad = arUi.badField ? $(".ar-input.is-bad") : null;
  if (bad && bad.focus) bad.focus();
}

async function arDeleteEntry() {
  const ed = arUi.editor;
  if (!ed || ed.id == null) return arPaint();
  ed.busy = true; ed.error = null;
  arPaint();
  const r = await arSend("/api/airesponder/kb/" + encodeURIComponent(ed.id), "DELETE");
  if (arUi.editor !== ed) return;
  ed.busy = false;
  if (r.ok) {
    arUi.data.kb = (arUi.data.kb || []).filter((e) => e.id !== ed.id);
    arUi.editor = null;
    arSetEntryParam(null);
  } else {
    ed.error = arErrorText(r.body);
  }
  arPaint();
}

/** In-app links while an entry has unsaved changes: ask before the router takes the click. */
function arGuardNav(ev) {
  if (state.mounted !== "ai-responder" || !arDirty()) return;
  const a = ev.target && ev.target.closest && ev.target.closest("a[href]");
  if (!a) return;
  if (window.confirm("This entry has unsaved changes. Leave without saving?")) { arUi.editor = null; return; }
  ev.preventDefault();
  ev.stopPropagation();
}

async function arLoad() {
  let body = null;
  try {
    const res = await api("/api/airesponder");
    body = await res.json();
    if (!res.ok || !body || !body.ok) body = null;
  } catch (err) { body = null; }
  if (state.mounted !== "ai-responder") return;
  if (!body) {
    const root = $("#ar-root");
    if (root) root.innerHTML = '<div class="notice notice-warn"><strong>AI Responder could not be loaded.</strong><span>Reload the page to try again.</span></div>';
    return;
  }
  arUi.data = body;
  arUi.form = arFormFrom(body.settings || {});
  const want = Number(new URLSearchParams(window.location.search).get("entry"));
  const entry = want ? (body.kb || []).find((e) => e.id === want) : null;
  if (entry) arUi.editor = arEditorFor(body, entry);
  arPaint();
}

function viewAiResponder() {
  state.mounted = "ai-responder";
  Object.assign(arUi, { data: null, form: null, notice: null, busy: false, dialog: null, editor: null, switchError: null });
  arUi.filters = { scope: "", category: "", q: "" };
  if (!arUi.guarded) {
    arUi.guarded = true;
    window.addEventListener("beforeunload", (ev) => {
      if (state.mounted !== "ai-responder" || !arDirty()) return;
      ev.preventDefault();
      ev.returnValue = "";
    });
    document.addEventListener("click", arGuardNav, true);
  }
  renderShell("ai-responder", '<div id="ar-root"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>');
  arLoad();
}

/** The field a `bad_input` refusal points at, or null. Drives the red border
 *  and aria-invalid, so "which field?" never needs hunting through a sentence. */
function arErrorField(body) {
  return body && body.error === "bad_input" && body.field ? String(body.field) : null;
}

/** Marks the refused field: red border + aria-invalid, cleared by editing it. */
function arBadCls(field) { return arUi.badField === field ? " is-bad" : ""; }
function arBadAria(field) { return arUi.badField === field ? ' aria-invalid="true"' : ""; }

/** Typing in the refused field clears its mark: the message is about the value
 *  that was refused, and that value is gone. */
function arClearBad(field, el) {
  if (arUi.badField !== field) return;
  arUi.badField = null;
  if (el && el.classList) el.classList.remove("is-bad");
  if (el && el.setAttribute) el.removeAttribute("aria-invalid");
  const hint = $("#ar-bad-hint");
  if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
}
