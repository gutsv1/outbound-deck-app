/* Outbound control center (/outbound, slice 1): Keyword bank | Block lists |
 * Campaign board. This file: the shell, the tabs and the keyword bank;
 * public/outboundlists.js draws the block lists and the campaign board.
 *
 * The server (src/obkeywords.ts, src/obblock.ts, src/obcampaigns.ts) owns
 * every judgement: fit level, gate level, bounce %, status words. This file
 * repeats them. No polling: data loads on navigation, tab switch, a write or
 * Refresh. Render helpers are DOM-free string builders; every server string
 * goes through esc(). Loading this file only declares names. */
"use strict";

const OB_TABS = [["keywords", "Keyword bank"], ["blocklist", "Block lists"], ["campaigns", "Campaign board"]];
const OB_BUCKET_TEXT = { cloudpeak: "Cloudpeak", inlume: "Inlume", persist: "Pelican" };
const OB_STATUS = { keep: ["KEEP", "ob-s-keep"], test: ["TEST", "ob-s-test"], drop: ["DROP", "ob-s-drop"] };

// tab/view: URL state; kw/bl/camp: last bodies; editing: keyword id in edit;
// msg: the last write's outcome {tone, text}; seq: the last load wins.
const obUi = { tab: "keywords", view: "cards", kw: null, bl: null, camp: null, editing: null, msg: null, seq: 0,
  blKind: "", blQ: "" };

/** ?tab=&view= -> state; junk falls back to the defaults. */
function obParseQuery(search) {
  const q = new URLSearchParams(search || "");
  return {
    tab: OB_TABS.some((t) => t[0] === q.get("tab")) ? q.get("tab") : "keywords",
    view: q.get("view") === "table" ? "table" : "cards",
  };
}
function obQueryString(st) {
  const p = [];
  if (st.tab !== "keywords") p.push("tab=" + st.tab);
  if (st.tab === "keywords" && st.view === "table") p.push("view=table");
  return p.join("&");
}

function obBucket(b) { return OB_BUCKET_TEXT[b] || String(b || ""); }
function obNum(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : nfmt(Number(v)); }
function obPct(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : Number(v).toFixed(2) + "%"; }
function obLvl(level) { return ["red", "yellow", "green"].includes(level) ? "mh-lvl-" + level : "mh-lvl-none"; }
function obDate(iso) { return iso ? esc(String(iso).slice(0, 16).replace("T", " ")) + "Z" : "—"; }

function obStatusBadge(s) {
  const d = OB_STATUS[s] || [String(s || "?").toUpperCase(), "mh-b-other"];
  return '<span class="mh-badge ' + d[1] + '">' + esc(d[0]) + "</span>";
}

/** The fit bar: width and colour from the server's `fit` only. */
function obFitBar(fit, label) {
  const f = fit || {};
  const name = ' role="meter" aria-label="' + esc(label || "Fit") + '" aria-valuemin="0" aria-valuemax="100"';
  if (f.pct === null || f.pct === undefined) return '<div class="mh-hp mh-hp-unrated"' + name + ' aria-valuetext="' + esc(f.label || "not measured") + '"><i></i></div>';
  const w = Math.max(0, Math.min(100, Number(f.pct)));
  return '<div class="mh-hp ' + obLvl(f.level) + '"' + name + ' aria-valuenow="' + w + '" aria-valuetext="' + esc(f.label) + '"><i style="width:' + w + '%"></i></div>';
}

function obTabs(on) {
  return '<div class="seg ob-tabs" role="group" aria-label="Section">' + OB_TABS.map((t) =>
    '<button type="button" class="seg-btn ob-tab" data-tab="' + t[0] + '" aria-pressed="' + (on === t[0]) + '">' + esc(t[1]) + "</button>").join("") + "</div>";
}

function obHead() {
  return '<div class="page-head ob-head"><div><h1 class="page-title">Outbound</h1><p class="page-sub">Keyword bank, block lists and the new-campaign board. Outbound Deck is the source of truth — not the spreadsheets.</p></div>' +
    '<div class="ob-head-actions"><button class="btn-ghost mh-refresh ob-refresh" type="button">Refresh</button></div></div>';
}

function obMsg() {
  const m = obUi.msg;
  return '<div id="ob-msg" role="status" aria-live="polite">' + (m ? '<p class="ob-msg ob-msg-' + esc(m.tone) + '">' + esc(m.text) + "</p>" : "") + "</div>";
}

// -- Keyword bank --------------------------------------------------------------

function obSelect(cls, name, opts, cur) {
  return '<select class="' + cls + '" name="' + name + '" aria-label="' + esc(name) + '">' + opts.map((o) =>
    '<option value="' + esc(o) + '"' + (o === cur ? " selected" : "") + ">" + esc(name === "bucket" ? obBucket(o) : o) + "</option>").join("") + "</select>";
}

function obKwAddForm(data) {
  const buckets = (data && data.buckets) || Object.keys(OB_BUCKET_TEXT);
  const statuses = (data && data.statuses) || ["keep", "test", "drop"];
  return '<form class="ob-add ob-kw-add" autocomplete="off"><input class="ob-input" name="phrase" placeholder="New phrase, e.g. auto body" maxlength="80" aria-label="New phrase" required>' +
    obSelect("ob-sel", "bucket", buckets, buckets[0]) + obSelect("ob-sel", "status", statuses, "test") +
    '<button class="btn-primary ob-kw-add-btn" type="submit">Add phrase</button></form>';
}

function obSites(k) {
  const n = Number(k.sites_found);
  if (k.sites_found === null || k.sites_found === undefined) return "sites —";
  if (k.source === "usman-sheet") return n > 0 ? "sites ✓" : "no sites";
  return obNum(n) + " sites";
}

function obKwEditForm(k, statuses) {
  const fit = k.fit_rate === null || k.fit_rate === undefined ? "" : String(Math.round(Number(k.fit_rate) * 100));
  return '<form class="ob-kw-edit" data-id="' + esc(k.id) + '">' +
    '<input class="ob-input" name="phrase" value="' + esc(k.phrase) + '" maxlength="80" aria-label="Phrase" required>' +
    obSelect("ob-sel", "status", statuses, k.status) +
    '<label class="ob-inline">Fit % <input class="ob-input ob-num" name="fit" type="number" min="0" max="100" value="' + esc(fit) + '"></label>' +
    '<label class="ob-inline"><input type="checkbox" name="api_ok"' + (Number(k.api_ok) ? " checked" : "") + "> API ok</label>" +
    '<input class="ob-input" name="note" value="' + esc(k.note || "") + '" maxlength="500" aria-label="Note" placeholder="Note">' +
    '<span class="ob-edit-actions"><button class="btn-primary" type="submit">Save</button><button class="btn-ghost ob-kw-cancel" type="button">Cancel</button></span></form>';
}

function obKwActions(k) {
  return '<span class="ob-actions"><button type="button" class="btn-link ob-kw-editbtn" data-id="' + esc(k.id) + '">Edit</button>' +
    (k.status === "drop"
      ? '<button type="button" class="btn-link ob-kw-status" data-id="' + esc(k.id) + '" data-status="test">Restore</button>'
      : '<button type="button" class="btn-link ob-kw-status" data-id="' + esc(k.id) + '" data-status="drop">Drop</button>') + "</span>";
}

function obKwCard(k, statuses) {
  if (obUi.editing === k.id) return '<div class="mh-card ob-kw-card is-editing">' + obKwEditForm(k, statuses) + "</div>";
  return '<div class="mh-card ob-kw-card ob-st-' + esc(k.status) + '" data-phrase="' + esc(k.phrase) + '">' +
    '<span class="mh-card-name">' + esc(k.phrase) + "</span>" +
    '<span class="mh-badges">' + obStatusBadge(k.status) + (Number(k.api_ok) ? '<span class="mh-badge ob-b-api">API OK</span>' : '<span class="mh-badge">API ?</span>') + "</span>" +
    '<span class="mh-card-hp"><span>FIT</span><b>' + esc((k.fit && k.fit.label) || "") + "</b></span>" + obFitBar(k.fit, "Fit " + k.phrase) +
    '<span class="mh-card-meta">' + esc(obSites(k)) + (k.note ? " · " + esc(k.note) : "") + "</span>" + obKwActions(k) + "</div>";
}

function obKwGroups(data) {
  const statuses = data.statuses || ["keep", "test", "drop"];
  return (data.buckets || []).map((b) => {
    const rows = (data.keywords || []).filter((k) => k.bucket === b);
    const c = (data.counts && data.counts[b]) || {};
    return '<section class="ob-bucket" data-bucket="' + esc(b) + '"><h2 class="ob-bucket-title">' + esc(obBucket(b)) +
      ' <span class="ob-bucket-counts">' + obNum(c.total) + " phrases · " + obNum(c.keep) + " keep · " + obNum(c.test) + " test · " + obNum(c.drop) + " drop</span></h2>" +
      (rows.length ? '<div class="mh-grid ob-grid">' + rows.map((k) => obKwCard(k, statuses)).join("") + "</div>" : '<p class="ob-empty">No phrases yet.</p>') + "</section>";
  }).join("");
}

function obKwTable(data) {
  const statuses = data.statuses || ["keep", "test", "drop"];
  const rows = (data.keywords || []).map((k) => obUi.editing === k.id
    ? '<tr class="is-editing"><td colspan="8">' + obKwEditForm(k, statuses) + "</td></tr>"
    : '<tr data-phrase="' + esc(k.phrase) + '"><td>' + esc(k.phrase) + "</td><td>" + esc(obBucket(k.bucket)) + "</td><td>" + obStatusBadge(k.status) +
      "</td><td>" + (Number(k.api_ok) ? "yes" : "no") + '</td><td><span class="ob-td-fit">' + obFitBar(k.fit, "Fit " + k.phrase) + "<b>" + esc((k.fit && k.fit.label) || "") +
      "</b></span></td><td>" + esc(obSites(k)) + '</td><td class="ob-td-note">' + esc(k.note || "") + "</td><td>" + obKwActions(k) + "</td></tr>").join("");
  return '<div class="mh-table-scroll"><table class="tbl ob-table"><thead><tr><th>PHRASE</th><th>BUCKET</th><th>STATUS</th><th>API OK</th><th>FIT</th><th>SITES</th><th>NOTE</th><th></th></tr></thead><tbody>' +
    rows + "</tbody></table></div>";
}

function obKwView(data) {
  if (!data) return '<div class="panel ob-loading"><p>Loading keyword bank…</p></div>';
  if (!data.ok) return obError(data.error);
  const views = '<div class="seg mh-views ob-views" role="group" aria-label="View">' +
    '<button type="button" class="seg-btn ob-view" data-view="cards" aria-pressed="' + (obUi.view === "cards") + '">Cards</button>' +
    '<button type="button" class="seg-btn ob-view" data-view="table" aria-pressed="' + (obUi.view === "table") + '">Table</button></div>';
  return '<div class="ob-kw-top">' + obKwAddForm(data) + views + "</div>" + '<p class="ob-total">' + obNum(data.total) + " phrases in the bank</p>" +
    (obUi.view === "table" ? obKwTable(data) : obKwGroups(data));
}

function obError(code) {
  return '<div class="panel ob-error" data-error="' + esc(code || "outbound_unavailable") + '"><div class="degraded"><h3>This section is unavailable right now</h3>' +
    "<p>The data could not be read (" + esc(code || "outbound_unavailable") + "). Try Refresh in a minute.</p></div></div>";
}

/** Reads a JSON answer; a network error or bad JSON becomes {ok:false}. */
async function obJson(path, opts) {
  try {
    const res = await api(path, opts);
    const body = await res.json().catch(() => null);
    return body && typeof body === "object" ? body : { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    return { ok: false, error: "network" };
  }
}

function obSend(path, method, body) {
  return obJson(path, { method, headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

// -- The page --------------------------------------------------------------------

function obBodyHtml() {
  if (obUi.tab === "blocklist") return obBlView(obUi.bl);
  if (obUi.tab === "campaigns") return obCampView(obUi.camp);
  return obKwView(obUi.kw);
}

function obPaint() {
  const body = $("#ob-body");
  if (!body) return;
  renderKeepFocus(body, () => { body.innerHTML = obMsg() + obBodyHtml(); });
}

/** Loads the current tab's data (Refresh = force); the last load wins. */
async function obLoad(force) {
  const tab = obUi.tab; const seq = ++obUi.seq;
  if (tab === "keywords" && (force || !obUi.kw)) { const d = await obJson("/api/outbound/keywords"); if (seq === obUi.seq) obUi.kw = d; }
  if (tab === "blocklist" && (force || !obUi.bl)) { const d = await obJson(obBlPath()); if (seq === obUi.seq) obUi.bl = d; }
  if (tab === "campaigns" && (force || !obUi.camp)) { const d = await obJson("/api/outbound/campaigns"); if (seq === obUi.seq) obUi.camp = d; }
  if (seq === obUi.seq && state.mounted === "outbound") obPaint();
}

function obGo(patch) {
  Object.assign(obUi, patch);
  const qs = obQueryString(obUi);
  window.history.replaceState({}, "", "/outbound" + (qs ? "?" + qs : ""));
  const root = $("#ob-root");
  const tabs = root && root.querySelector(".ob-tabs");
  if (tabs) tabs.outerHTML = obTabs(obUi.tab);
  obPaint();
  obLoad(false);
}

function obKwById(id) {
  return ((obUi.kw && obUi.kw.keywords) || []).find((k) => k.id === id) || null;
}

async function obKwWrite(path, method, body, okText) {
  const r = await obSend(path, method, body);
  if (r.ok) { obUi.editing = null; obUi.msg = { tone: "ok", text: okText }; }
  else obUi.msg = { tone: "err", text: r.error === "duplicate" ? "That phrase is already in this bucket." : "Not saved: " + (r.error || "error") };
  if (r.ok) obUi.kw = await obJson("/api/outbound/keywords");
  obPaint();
  return r.ok;
}

async function obKwAdd(form) {
  const f = new FormData(form);
  const phrase = String(f.get("phrase") || "").trim();
  if (!phrase) return;
  await obKwWrite("/api/outbound/keywords", "POST", { phrase, bucket: f.get("bucket"), status: f.get("status") }, "Added “" + phrase + "”.");
}

async function obKwSave(form) {
  const id = Number(form.getAttribute("data-id"));
  const f = new FormData(form);
  const fit = String(f.get("fit") || "").trim();
  const body = { phrase: String(f.get("phrase") || ""), status: f.get("status"), api_ok: f.get("api_ok") === "on",
    note: String(f.get("note") || ""), fit_rate: fit === "" ? null : Math.max(0, Math.min(100, Number(fit))) / 100 };
  await obKwWrite("/api/outbound/keywords/" + id, "PATCH", body, "Saved.");
}

/** One delegated click + submit listener on #ob-root (bound once per mount). */
function obBind(root) {
  root.addEventListener("click", (ev) => {
    const t = ev.target instanceof Element ? ev.target.closest("button") : null;
    if (!t || !root.contains(t)) return;
    const id = Number(t.getAttribute("data-id"));
    if (t.classList.contains("ob-tab")) obGo({ tab: t.getAttribute("data-tab"), msg: null, editing: null });
    else if (t.classList.contains("ob-view")) obGo({ view: t.getAttribute("data-view"), editing: null });
    else if (t.classList.contains("ob-refresh")) { obUi.msg = null; obLoad(true); }
    else if (t.classList.contains("ob-kw-editbtn")) { obUi.editing = id; obUi.msg = null; obPaint(); }
    else if (t.classList.contains("ob-kw-cancel")) { obUi.editing = null; obPaint(); }
    else if (t.classList.contains("ob-kw-status")) {
      const k = obKwById(id); const s = t.getAttribute("data-status");
      if (k) obKwWrite("/api/outbound/keywords/" + id, "PATCH", { status: s }, (s === "drop" ? "Dropped “" : "Restored “") + k.phrase + "”.");
    } else if (typeof obListsClick === "function") obListsClick(t, id);
  });
  root.addEventListener("submit", (ev) => {
    const form = ev.target instanceof Element ? ev.target : null;
    if (!form) return;
    ev.preventDefault();
    if (form.classList.contains("ob-kw-add")) obKwAdd(form);
    else if (form.classList.contains("ob-kw-edit")) obKwSave(form);
    else if (typeof obListsSubmit === "function") obListsSubmit(form);
  });
}

function viewOutbound() {
  const remount = state.mounted !== "outbound" || !$("#ob-root");
  state.mounted = "outbound";
  Object.assign(obUi, obParseQuery(window.location.search));
  const qs = obQueryString(obUi);
  if (window.location.search.replace(/^\?/, "") !== qs) window.history.replaceState({}, "", "/outbound" + (qs ? "?" + qs : ""));
  if (remount) {
    obUi.kw = null; obUi.bl = null; obUi.camp = null; obUi.editing = null; obUi.msg = null;
    renderShell("outbound", '<div id="ob-root">' + obHead() + '<div id="ob-aeload"></div>' + obTabs(obUi.tab) + '<div id="ob-body"></div></div>');
    const root = $("#ob-root");
    if (root) obBind(root);
    if (typeof aeMiniPanel === "function") aeMiniPanel($("#ob-aeload"));
  }
  obPaint();
  obLoad(false);
}
