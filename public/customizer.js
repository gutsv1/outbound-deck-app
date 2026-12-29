/* Customizer admin screen (mockup A, 2026-11-12): upload a BuiltWith or
 * StoreLeads export, watch the leadgen host run the legacy personalization
 * pipeline on it, then review and load it (tasks 4/5). The server decides
 * every state, count and the stale flag; this file only draws them.
 * czStatusChip / czStepper / czJobCard are DOM-free (CZ-U-018). */
"use strict";

const CZ_POLL_MS = 15000;
// The real pipeline order (plan A4a), not the spec/mockup order.
const CZ_STEPS = [["queued", "Queued"], ["crawling", "Crawling"], ["verifying", "Verifying"], ["customizing", "Customizing"],
  ["personalizing", "Personalizing"], ["importing", "Importing"], ["ready", "Ready"]];
/** Upload chips. Bryt was retired 2026-11-13 (not uploadable); existing bryt
 *  jobs still render via CZ_RETIRED_LABELS. */
const CZ_PROFILE_DEFS = [["plq", "PLQ", "pelicaniq"], ["westpeak", "Westpeak / CloudPeak", "westpeak"], ["inlume", "Inlume", "westpeak"]];
const CZ_RETIRED_LABELS = { bryt: "Bryt" };
const CZ_SOURCES = { builtwith: "BuiltWith", storeleads: "StoreLeads", cleaned: "Cleaned list" };
const CZ_ERRORS = {
  invalid_profile: "Pick a template profile.",
  too_large: "File is over 50 MB.",
  empty_file: "File has no data rows.",
  missing_columns: "File has no email or domain column.",
  customizer_unavailable: "Customizer is unavailable right now. Try again in a minute.",
};

const czUi = { seq: 0, timer: null, profile: "plq", file: null, err: "", busy: false, data: null };

function czNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("en-US") : "—";
}
/** "40 s ago" / "2 min ago" / "3 h ago" / "2 d ago". */
function czAgo(iso, now) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "never";
  const s = Math.max(0, Math.round(((now || Date.now()) - t) / 1000));
  if (s < 60) return s + " s ago";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 172800) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}
function czMinutes(iso, now) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? Math.max(0, Math.round(((now || Date.now()) - t) / 60000)) : null;
}
function czWho(email) {
  const s = String(email || "");
  const at = s.indexOf("@");
  return at > 0 ? s.slice(0, at + 1) : s;
}
/** "today 09:14" or "Nov 3 09:14", local time. */
function czWhen(iso, now) {
  const d = new Date(iso || "");
  if (!Number.isFinite(d.getTime())) return "";
  const hm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  const today = new Date(now || Date.now());
  if (d.toDateString() === today.toDateString()) return "today " + hm;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " + hm;
}
function czProfileLabel(p) {
  const hit = CZ_PROFILE_DEFS.find((d) => d[0] === p);
  if (hit) return hit[1];
  return Object.prototype.hasOwnProperty.call(CZ_RETIRED_LABELS, p) ? CZ_RETIRED_LABELS[p] : String(p || "");
}
function czStageLabel(stage) {
  const hit = CZ_STEPS.find((s) => s[0] === stage);
  return hit ? hit[1] : "Starting";
}
function czLoading(job) {
  return job.load_state === "queued" || job.load_state === "running";
}
/** Jobs the 15 s poll waits on. */
function czActive(job) {
  return job.state === "queued" || job.state === "running" || czLoading(job);
}

// ── DOM-free render helpers ───────────────────────────────────────────────
/** [css modifier, label]. Loading wins over the stored state (plan A4). */
function czStatus(job) {
  if (czLoading(job)) return ["run", "Loading"];
  if (job.state === "running") return job.stale ? ["warn", "Stalled"] : ["run", "Running"];
  const map = { queued: ["muted", "Queued"], ready: ["ok", "Ready for review"], failed: ["dead", "Failed"],
    cancelled: ["muted", "Cancelled"], loaded: ["ok", "Loaded"], loaded_partial: ["warn", "Loaded (partial)"] };
  return map[job.state] || ["muted", String(job.state || "—")];
}
function czStatusChip(job) {
  const s = czStatus(job);
  return '<span class="cz-chip cz-chip-' + s[0] + '">' + esc(s[1]) + "</span>";
}
/** Queued -> Crawling -> Verifying -> Customizing -> Personalizing -> Importing -> Ready. */
function czStepper(job) {
  const at = Math.max(1, CZ_STEPS.findIndex((s) => s[0] === job.stage));
  const p = job.progress || {};
  const frac = Number(p.total) > 0 ? Math.min(1, Math.max(0, Number(p.done) / Number(p.total))) : 0;
  return '<ol class="cz-steps" aria-label="Pipeline stage">' + CZ_STEPS.map((s, i) => {
    const pct = i < at ? 100 : i === at ? Math.round(frac * 100) : 0;
    return '<li class="cz-step' + (i === at ? " cz-step-on" : "") + '"' + (i === at ? ' aria-current="step"' : "") +
      '><span class="cz-bar"><i style="width:' + pct + '%"></i></span><span class="cz-step-l">' + esc(s[1]) + "</span></li>";
  }).join("") + "</ol>";
}
function czMeta(job, now) {
  const c = job.counts || {};
  const parts = [czProfileLabel(job.profile), CZ_SOURCES[job.source] || job.source, czNum(job.input_rows) + " rows"];
  if (job.state === "queued") return esc(parts.concat(["waiting for a free host slot"]).join(" · "));
  if (["ready", "loaded", "loaded_partial"].includes(job.state)) {
    return esc(parts.join(" · ")) + " → " + esc(czNum(c.loadable) + " loadable · " + czNum(c.approved) + " approved" +
      (Number(c.loaded) ? " · " + czNum(c.loaded) + " loaded" : ""));
  }
  return esc(parts.concat(["by " + czWho(job.created_by), czWhen(job.created_at, now)]).join(" · "));
}
function czProgressLine(job, now) {
  const p = job.progress || {};
  const where = czStageLabel(job.stage) + " " + czNum(p.done) + " / " + czNum(p.total);
  if (job.stale) {
    const m = czMinutes(job.heartbeat_at || job.claimed_at, now);
    return '<p class="cz-line cz-line-warn">Host silent for ' + (m === null ? "a while" : m + " min") + " (last: " + esc(where) + ")</p>";
  }
  return '<p class="cz-line">' + esc(where) + " · heartbeat " + esc(czAgo(job.heartbeat_at || job.claimed_at, now)) + "</p>";
}
function czActions(job, onDetail) {
  const b = [];
  const id = esc(job.id);
  if (job.state === "queued" || job.state === "running") b.push('<button class="btn-ghost cz-act" type="button" data-act="cancel" data-id="' + id + '">Cancel</button>');
  if (job.state === "failed" || (job.state === "running" && job.stale)) b.push('<button class="btn-primary cz-act" type="button" data-act="requeue" data-id="' + id + '">Requeue</button>');
  if (!onDetail && ["ready", "loaded", "loaded_partial"].includes(job.state)) b.push('<a class="btn-primary cz-review" href="/customizer/' + id + '">Review</a>');
  return '<div class="cz-card-actions">' + b.join("") + "</div>";
}
function czJobCard(job, now) {
  let body = "";
  if (job.state === "running") body = czStepper(job) + czProgressLine(job, now);
  else if (job.state === "failed" && job.error) body = '<p class="cz-line cz-line-dead">' + esc(job.error) + "</p>";
  return '<article class="panel cz-card" data-id="' + esc(job.id) + '"><div class="cz-card-head"><div class="cz-card-title">' +
    '<h3 class="cz-file">' + esc(job.filename) + "</h3> " + czStatusChip(job) + '<p class="cz-meta">' + czMeta(job, now) + "</p></div>" +
    czActions(job) + "</div>" + body + "</article>";
}

// ── List ledger (2026-12-04) ─────────────────────────────────────────────
// One row per uploaded list: where it went and how many rows survived each
// step. The funnel columns come from the host (job.funnel, sent on complete);
// lists finished by an older agent show a dash there. DOM-free.
const CZ_LEDGER_COLS = [["LIST", ""], ["CAMPAIGN", ""], ["ROWS IN", "n"], ["WITH EMAIL", "n"], ["NO EMAIL", "n"],
  ["FAILED VERIFICATION", "n"], ["RE-CRAWLED", "n"], ["REPLACEMENT FOUND", "n"], ["PERSONALIZED", "n"], ["LOADABLE", "n"],
  ["UPLOADED", "n"], ["SKIPPED", "n"]];
function czLedgerNum(v) {
  return v === null || v === undefined ? "\u2014" : czNum(v);
}
function czLedgerRow(job) {
  const f = job.funnel || {};
  const c = job.counts || {};
  const load = job.load || {};
  const done = ["ready", "loaded", "loaded_partial"].includes(job.state);
  const cells = [f.with_email, f.no_email, f.failed_verification, f.recrawled, f.recrawl_verified,
    done ? job.result_rows : null, done ? c.loadable : null, load.campaign_name ? load.uploaded : null, load.campaign_name ? load.skipped : null];
  return '<tr data-id="' + esc(job.id) + '"><th scope="row"><a href="/customizer/' + esc(job.id) + '">' + esc(job.filename) + "</a>" +
    '<span class="cz-ledger-sub">' + esc(czProfileLabel(job.profile) + " \u00b7 " + (CZ_SOURCES[job.source] || job.source) + " \u00b7 " + czWho(job.created_by)) + "</span></th>" +
    "<td>" + esc(load.campaign_name || (done ? "Not loaded" : czStatus(job)[1])) + "</td>" +
    '<td class="cz-ledger-n">' + esc(czNum(job.input_rows)) + "</td>" +
    cells.map((v) => '<td class="cz-ledger-n">' + esc(czLedgerNum(v)) + "</td>").join("") + "</tr>";
}
function czLedgerHtml(data) {
  if (!data || data.ok === false || !data.jobs.length) return "";
  return '<div class="panel cz-ledger"><div class="panel-label">LIST LEDGER</div>' +
    '<p class="cz-meta">Each uploaded list: the campaign it was loaded to and how many rows made it through each step. ' +
    "A dash means the list finished before the host started reporting that count.</p>" +
    '<div class="mh-table-scroll"><table class="tbl cz-ledger-table"><thead><tr>' +
    CZ_LEDGER_COLS.map((h) => "<th" + (h[1] ? ' class="cz-ledger-n"' : "") + ">" + h[0] + "</th>").join("") + "</tr></thead><tbody>" +
    data.jobs.map(czLedgerRow).join("") + "</tbody></table></div></div>";
}

/** "Host last seen 40 s ago · 2 of 2 slots busy". */
function czHostLine(host, now) {
  if (!host || !host.last_seen_at) return "The leadgen host has not checked in yet.";
  return "Host last seen <b>" + esc(czAgo(host.last_seen_at, now)) + "</b> · " + esc(czNum(host.busy) + " of " + czNum(host.slots) + " slots busy") + ".";
}
function czJobsHtml(data, now) {
  if (!data || data.ok === false) {
    return '<div class="panel"><div class="degraded"><h3>Customizer unavailable</h3><p>' + esc((data && data.error) || "The jobs could not be loaded.") + "</p></div></div>";
  }
  if (!data.jobs.length) return '<div class="panel cz-empty"><p>No jobs yet. Drop an export above to start one.</p></div>';
  return data.jobs.map((j) => czJobCard(j, now)).join("");
}
/** Server error body -> the inline upload message. */
function czUploadError(body) {
  const e = (body && body.error) || "network";
  if (e === "too_many_rows") return "File has " + czNum(body.rows) + " rows — max " + czNum(body.max || 20000) + ".";
  if (e === "unknown_source") {
    return body.hint ? "This looks like a ;-delimited file: export as comma CSV." : "Not BuiltWith, StoreLeads or a cleaned list (columns: " + (body.header || []).slice(0, 6).join(", ") + "…).";
  }
  if (e === "missing_columns" && body.missing) return "File is missing: " + body.missing.join(", ") + ".";
  return CZ_ERRORS[e] || "Upload failed (" + e + ").";
}
function czUploadHtml() {
  const ws = (CZ_PROFILE_DEFS.find((d) => d[0] === czUi.profile) || CZ_PROFILE_DEFS[0])[2];
  const chips = CZ_PROFILE_DEFS.map((d) => '<button type="button" class="cz-prof' + (d[0] === czUi.profile ? " cz-prof-on" : "") +
    '" data-profile="' + d[0] + '" aria-pressed="' + (d[0] === czUi.profile) + '">' + esc(d[1]) + "</button>").join("");
  const file = czUi.file ? '<b class="cz-picked">' + esc(czUi.file.name) + "</b> · " + esc(czNum(Math.ceil(czUi.file.size / 1024))) + " KB · " : "";
  return '<div class="panel cz-upload"><label class="cz-drop" id="cz-drop"><input type="file" id="cz-file" accept=".csv,text/csv" hidden>' +
    "<span>" + file + 'Drop a CSV here or <span class="cz-browse">browse</span></span>' +
    '<span class="cz-drop-sub">BuiltWith, StoreLeads or a cleaned list · max 20,000 rows. StoreLeads files often leave half the rows with nothing to extract.</span></label>' +
    '<div class="cz-side"><div class="cz-side-l">Template profile</div><div class="cz-profs" role="group" aria-label="Template profile">' + chips + "</div>" +
    '<p class="cz-ws">Loads into workspace <b>' + esc(ws) + "</b></p>" +
    '<button class="btn-primary cz-start" type="button"' + (czUi.file && !czUi.busy ? "" : " disabled") + ">" + (czUi.busy ? "Uploading…" : "Start customization") + "</button>" +
    '<p class="cz-err" role="alert">' + esc(czUi.err) + "</p></div></div>";
}

// ── Screen ────────────────────────────────────────────────────────────────
function czPaintUpload() {
  const box = $("#cz-upload-box");
  if (box) box.innerHTML = czUploadHtml();
}
function czPaintJobs() {
  const now = Date.now();
  const host = $("#cz-host");
  if (host) host.innerHTML = czUi.data && czUi.data.ok !== false ? czHostLine(czUi.data.host, now) : "";
  const list = $("#cz-jobs");
  if (list) list.innerHTML = czJobsHtml(czUi.data, now);
  const ledger = $("#cz-ledger");
  if (ledger) ledger.innerHTML = czLedgerHtml(czUi.data);
}
function czSchedule() {
  clearTimeout(czUi.timer);
  czUi.timer = null;
  if (czUi.data && czUi.data.ok !== false && czUi.data.jobs.some(czActive)) czUi.timer = setTimeout(loadCustomizer, CZ_POLL_MS);
}
async function loadCustomizer() {
  if (state.mounted !== "customizer") return;
  const seq = ++czUi.seq;
  let data;
  try {
    const res = await api("/api/customizer/jobs");
    data = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    data = { ok: false, error: "customizer_unavailable" };
  }
  if (state.mounted !== "customizer" || seq !== czUi.seq) return;
  czUi.data = data;
  czPaintJobs();
  czSchedule();
}
function czPick(file) {
  czUi.file = file || null;
  czUi.err = "";
  czPaintUpload();
}
async function czStart() {
  if (!czUi.file || czUi.busy) return;
  czUi.busy = true;
  czUi.err = "";
  czPaintUpload();
  let body;
  try {
    const q = "?profile=" + encodeURIComponent(czUi.profile) + "&filename=" + encodeURIComponent(czUi.file.name);
    const res = await api("/api/customizer/jobs" + q, { method: "POST", headers: { Accept: "application/json", "Content-Type": "text/csv" }, body: czUi.file });
    body = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    body = { ok: false, error: "network" };
  }
  czUi.busy = false;
  if (body.ok) czUi.file = null;
  else czUi.err = czUploadError(body);
  if (state.mounted !== "customizer") return;
  czPaintUpload();
  if (body.ok) loadCustomizer();
}
async function czAct(act, id, btn) {
  if (btn) btn.disabled = true;
  let body;
  try {
    const res = await api("/api/customizer/jobs/" + encodeURIComponent(id) + "/" + act, { method: "POST", headers: { Accept: "application/json" } });
    body = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    body = { ok: false, error: "network" };
  }
  const note = $("#cz-note");
  if (note) {
    note.textContent = body.ok ? (act === "cancel" ? "Job cancelled." : "Job back in the queue.")
      : (act === "cancel" ? "Not cancelled" : "Not requeued") + ": " + (body.state ? "the job is " + body.state + " now." : body.error || "error");
  }
  if (state.mounted === "customizer") loadCustomizer();
}
function czBind(root) {
  root.addEventListener("click", (ev) => {
    const t = ev.target;
    const prof = t.closest && t.closest(".cz-prof");
    if (prof) { czUi.profile = prof.getAttribute("data-profile"); czPaintUpload(); return; }
    if (t.closest && t.closest(".cz-start")) { czStart(); return; }
    const act = t.closest && t.closest(".cz-act");
    if (act) czAct(act.getAttribute("data-act"), act.getAttribute("data-id"), act);
  });
  root.addEventListener("change", (ev) => {
    if (ev.target && ev.target.id === "cz-file") czPick(ev.target.files && ev.target.files[0]);
  });
  root.addEventListener("dragover", (ev) => {
    if (!ev.target.closest || !ev.target.closest("#cz-drop")) return;
    ev.preventDefault();
    ev.target.closest("#cz-drop").classList.add("cz-drop-on");
  });
  root.addEventListener("dragleave", (ev) => {
    const d = ev.target.closest && ev.target.closest("#cz-drop");
    if (d) d.classList.remove("cz-drop-on");
  });
  root.addEventListener("drop", (ev) => {
    if (!ev.target.closest || !ev.target.closest("#cz-drop")) return;
    ev.preventDefault();
    czPick(ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]);
  });
}
function viewCustomizer() {
  state.mounted = "customizer";
  clearTimeout(czUi.timer);
  czUi.data = null;
  czUi.err = "";
  czUi.busy = false;
  clUi.err = "";
  renderShell("customizer", '<div id="cz-root"><div class="page-head"><div><h1 class="page-title">Customizer</h1><p class="page-sub">' +
    'Run the legacy personalization on a BuiltWith / StoreLeads export, review, then load into Instantly. <span id="cz-host"></span></p></div></div>' +
    '<div id="cz-upload-box">' + czUploadHtml() + '</div><p id="cz-note" class="cz-note" role="status" aria-live="polite"></p>' +
    '<div id="cl-box">' + clPanelHtml() + "</div>" +
    '<div id="cz-jobs"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div><div id="cz-ledger"></div></div>');
  const root = $("#cz-root");
  if (root) { czBind(root); clBind(root); }
  loadCustomizer();
}

// ── Clean a list (clean-only, 2026-11-16) ─────────────────────────────────
// Runs clCleanCsv (czclean.js) in the browser: nothing is uploaded, no job is
// created. clPanelHtml is DOM-free (CL-UI-001); downloads are Blob URLs.
const clUi = { busy: false, err: "", name: "", res: null };

function clBaseName(name) {
  return String(name || "list").replace(/\.csv$/i, "").replace(/[^\w .()-]+/g, "_").trim() || "list";
}
function clSummaryHtml(res) {
  const s = res.stats;
  const r = s.repair;
  const repaired = r.by_domain + r.by_parent_domain + r.personal_by_name;
  const rejected = Object.values(s.rejected).reduce((a, b) => a + b, 0);
  const tile = (n, label, mod) => '<div class="panel cz-tile' + (mod ? " cz-tile-" + mod : "") + '"><b>' + czNum(n) + "</b><span>" + esc(label) + "</span></div>";
  const reasons = Object.keys(CL_REASONS).filter((k) => s.rejected[k]).map((k) => "<li><b>" + czNum(s.rejected[k]) + "</b> " + esc(CL_REASONS[k]) + "</li>").join("");
  const pair = s.shifted
    ? "The email column was shifted against the companies, so each email was re-paired to its company: " + czNum(r.by_domain) + " by domain, " +
      czNum(r.by_parent_domain) + " by parent domain, " + czNum(r.personal_by_name) + " personal emails by name."
    : "Emails were already on the right rows, so they were kept in place.";
  const phones = czNum(s.phones.NANP) + " US/CA · " + czNum(s.phones.intl) + " international · " + czNum(s.phones.none) + " without a phone" +
    (s.phone_invalid_blanked ? " · " + czNum(s.phone_invalid_blanked) + " junk numbers blanked" : "");
  const base = clBaseName(clUi.name);
  return '<div class="cz-tiles cl-tiles">' + tile(s.input_rows, "Input rows") + tile(s.cleaned, "Cleaned rows", "ok") +
    tile(repaired, "Emails re-paired") + tile(rejected, "Rejected", "muted") + "</div>" +
    '<p class="cl-line">' + esc(pair) + "</p>" + '<p class="cl-line"><b>Phones:</b> ' + esc(phones) + "</p>" +
    (reasons ? '<div class="cl-line"><b>Rejected by reason:</b><ul class="cl-reasons">' + reasons + "</ul></div>" : "") +
    '<div class="cl-dls"><button type="button" class="btn-primary cl-dl" data-kind="cleaned">Download ' + esc(base) + "-cleaned.csv</button>" +
    '<button type="button" class="btn-ghost cl-dl" data-kind="rejected">Download ' + esc(base) + "-rejected.csv</button></div>";
}
function clPanelHtml() {
  const drop = clUi.busy ? "Cleaning <b>" + esc(clUi.name) + "</b>…" : 'Drop a CSV here or <span class="cz-browse">browse</span>';
  return '<div class="panel cl-panel"><div class="panel-label">CLEAN A LIST</div><div class="cl-body">' +
    '<p class="cl-sub">Clean only, no personalization: fixes shifted emails, formats websites and phones, drops junk and duplicates. ' +
    "The file never leaves your browser.</p>" +
    '<label class="cz-drop" id="cl-drop"><input type="file" id="cl-file" accept=".csv,text/csv" hidden><span>' + drop + "</span>" +
    '<span class="cz-drop-sub">In Google Sheets: File &gt; Download &gt; CSV, then drop it here. Any size.</span></label>' +
    '<p class="cz-err" role="alert">' + esc(clUi.err) + "</p>" +
    (clUi.res && !clUi.busy ? '<div class="cl-result" role="status"><p class="cl-file">' + esc(clUi.name) + "</p>" + clSummaryHtml(clUi.res) + "</div>" : "") +
    "</div></div>";
}
const CL_ERRORS = {
  empty_file: "That file has no data rows.",
  missing_columns: "Couldn't find an email or phone column in that file.",
  not_csv: "That isn't a CSV. In Google Sheets use File > Download > CSV.",
  failed: "Couldn't read that file.",
};
function clPaint() {
  const box = $("#cl-box");
  if (box) box.innerHTML = clPanelHtml();
}
async function clRun(file) {
  if (!file || clUi.busy) return;
  clUi.name = file.name || "list.csv";
  clUi.res = null;
  clUi.err = "";
  if (/\.(xlsx?|ods|numbers)$/i.test(clUi.name)) { clUi.err = CL_ERRORS.not_csv; clPaint(); return; }
  clUi.busy = true;
  clPaint();
  let res;
  try {
    const text = await file.text();
    await new Promise((r) => setTimeout(r, 30)); // let "Cleaning…" paint first
    res = clCleanCsv(text);
  } catch (err) {
    res = { ok: false, error: "failed" };
  }
  clUi.busy = false;
  if (res.ok) clUi.res = res;
  else clUi.err = CL_ERRORS[res.error] || CL_ERRORS.failed;
  if (state.mounted === "customizer") clPaint();
}
function clDownload(kind) {
  const res = clUi.res;
  if (!res) return;
  const blob = new Blob([kind === "rejected" ? res.rejectedCsv : res.cleanedCsv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = clBaseName(clUi.name) + "-" + (kind === "rejected" ? "rejected" : "cleaned") + ".csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function clBind(root) {
  root.addEventListener("click", (ev) => {
    const dl = ev.target.closest && ev.target.closest(".cl-dl");
    if (dl) clDownload(dl.getAttribute("data-kind"));
  });
  root.addEventListener("change", (ev) => {
    if (ev.target && ev.target.id === "cl-file") clRun(ev.target.files && ev.target.files[0]);
  });
  root.addEventListener("dragover", (ev) => {
    const d = ev.target.closest && ev.target.closest("#cl-drop");
    if (!d) return;
    ev.preventDefault();
    d.classList.add("cz-drop-on");
  });
  root.addEventListener("dragleave", (ev) => {
    const d = ev.target.closest && ev.target.closest("#cl-drop");
    if (d) d.classList.remove("cz-drop-on");
  });
  root.addEventListener("drop", (ev) => {
    if (!ev.target.closest || !ev.target.closest("#cl-drop")) return;
    ev.preventDefault();
    clRun(ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]);
  });
}

// ── /customizer/:id (task 3: header + downloads; the review table is task 4) ──
const CZ_EVENT_LABELS = { uploaded: "Uploaded", claimed: "Claimed by host", stage: "Stage", ready: "Ready for review", failed: "Failed",
  cancelled: "Cancelled", requeued: "Requeued", approved: "Approved", load_requested: "Load requested", loaded: "Loaded",
  load_failed: "Load failed" };
function czDownloads(id, dl) {
  const link = (kind, label, on) => on
    ? '<a class="btn-ghost cz-dl" href="/api/customizer/jobs/' + esc(id) + "/download?kind=" + kind + '" download>' + esc(label) + "</a>"
    : '<span class="btn-ghost cz-dl cz-dl-off" aria-disabled="true">' + esc(label) + "</span>";
  return '<div class="cz-dls">' + link("input", "Input CSV", dl && dl.input) + link("result", "Raw result", dl && dl.result) +
    link("reviewed", "Reviewed CSV", dl && dl.reviewed) + "</div>";
}
function czDetailHtml(data, now) {
  if (!data || data.ok === false) {
    const missing = data && data.error === "not_found";
    return '<div class="panel"><div class="degraded"><h3>' + (missing ? "Job not found" : "Customizer unavailable") + "</h3><p>" +
      (missing ? "It may have been pruned (jobs are kept 30 days)." : esc((data && data.error) || "")) + '</p><p><a href="/customizer">Back to Customizer</a></p></div></div>';
  }
  const j = data.job;
  return '<nav class="cz-crumb"><a href="/customizer">Customizer</a> / <span>' + esc(j.filename) + "</span></nav>" +
    '<div class="page-head"><div><h1 class="page-title">' + esc(j.filename) + " " + czStatusChip(j) + '</h1><p class="page-sub">' + czMeta(j, now) + "</p></div>" +
    czActions(j, true) + "</div>" + czLoadBanner(j, now) + (j.state === "running" ? '<div class="panel cz-card">' + czStepper(j) + czProgressLine(j, now) + "</div>" : "");
}
/** Below the review table: downloads + audit trail. */
function czDetailFootHtml(data, now) {
  if (!data || data.ok === false) return "";
  const ev = (data.events || []).map((e) => {
    const d = e.detail || {};
    const extra = e.kind === "stage" && d.stage ? " · " + czStageLabel(d.stage) : e.kind === "failed" && d.error ? " · " + d.error
      : e.kind === "approved" && d.n ? " · " + czNum(d.n) + (d.n === 1 ? " row" : " rows")
      : e.kind === "load_requested" ? " · " + czNum(d.rows) + " rows → " + (d.campaign_name || "")
      : e.kind === "loaded" ? " · " + czNum(d.uploaded) + " loaded, " + czNum(d.skipped) + " skipped, " + czNum(d.failed) + " failed"
      : e.kind === "load_failed" && d.error ? " · " + d.error : "";
    return "<li><span>" + esc((CZ_EVENT_LABELS[e.kind] || e.kind) + extra) + '</span><span class="cz-ev-who">' + esc(czWho(e.actor)) + " · " + esc(czWhen(e.at, now)) + "</span></li>";
  }).join("");
  return '<div class="panel"><div class="panel-label">DOWNLOADS</div>' + czDownloads(data.job.id, data.downloads) + "</div>" +
    '<div class="panel"><div class="panel-label">HISTORY</div><ol class="cz-events">' + ev + "</ol></div>";
}
// ── Review table (task 4, mockup B) ─────────────────────────────────────────
// DOM-free helpers (CZ-U-018 row part): czRowHtml, czTableHtml, czCountsHtml,
// czTabsHtml, czBulkHtml. The server decides loadable/exclude_reason/preview;
// these only draw them. Every string goes through esc().
const CZ_REASONS = { dnc: "Do not contact", elv_catch_all: "Catch-all", elv_invalid: "Invalid email", elv_unknown: "Unverified",
  nothing_extracted: "Nothing extracted", bad_examples: "Bad examples", bad_email: "Bad email",
  duplicate_email: "Duplicate email", duplicate_domain: "Duplicate company", missing_vars: "Missing template fields",
  bad_copy: "Bad copy", personal_email: "Personal mailbox" };
/** Exclusions an inline edit can fix; these rows keep their editors. */
const CZ_FIXABLE = ["nothing_extracted", "bad_examples", "bad_copy"];
const CZ_TABS = [["all", "All"], ["loadable", "Loadable"], ["excluded", "Excluded"], ["approved", "Approved"], ["rejected", "Rejected"], ["edited", "Edited"]];
const CZ_REVIEWABLE = ["ready", "loaded", "loaded_partial"];

function czChip(mod, label, extra) {
  return '<span class="cz-chip cz-chip-' + mod + (extra ? " " + extra : "") + '">' + esc(label) + "</span>";
}
function czLocked(row) {
  return row.load_status === "queued" || row.load_status === "uploaded";
}
function czEditable(row, ui) {
  return !!(ui && ui.reviewable) && !czLocked(row) && (row.loadable || CZ_FIXABLE.includes(row.exclude_reason));
}
function czSelectable(row, ui) {
  return !!(ui && ui.reviewable) && row.loadable && !czLocked(row);
}
function czElvChip(v) {
  const r = String(v || "").toLowerCase();
  const mod = r === "ok" ? "ok" : ["ok_for_all", "catch_all", "smtp_protocol"].includes(r) ? "warn" : "dead";
  return czChip(mod, r || "unknown", "cz-elv");
}
/** Review column: exclusion reason, load status, or the review decision; plus an Edited badge. */
function czReviewChips(row) {
  let main;
  if (!row.loadable) main = czChip("muted", CZ_REASONS[row.exclude_reason] || "Excluded", "cz-reason");
  else if (row.load_status === "uploaded") main = czChip("ok", "Loaded");
  else if (row.load_status === "queued") main = czChip("run", "Loading");
  else if (row.load_status === "skipped") main = czChip("muted", "Skipped (in workspace)");
  else if (row.load_status === "failed") main = czChip("dead", "Load failed");
  else if (row.review === "approved") main = czChip("ok", "Approved");
  else if (row.review === "rejected") main = czChip("dead", "Rejected");
  else if (row.edited) return czChip("run", "Edited", "cz-edited");
  else main = czChip("muted", "Pending");
  return main + (row.edited ? " " + czChip("run", "Edited", "cz-edited") : "");
}
function czCell(row, field, ui) {
  const v = row[field] || "";
  if (!czEditable(row, ui)) return '<td class="cz-txt">' + (v ? esc(v) : "—") + "</td>";
  const key = row.id + ":" + field;
  const saved = ui.saved && ui.saved.has(key) ? '<span class="cz-saved" role="status">✓ Saved</span>' : "";
  return '<td><textarea class="cz-ed" rows="3" maxlength="500" data-focus-key="cz-ed-' + Number(row.id) + "-" + field +
    '" data-row="' + Number(row.id) + '" data-field="' + field + '" aria-label="' + esc(field + " for " + (row.company || row.email)) +
    '">' + esc(v) + "</textarea>" + saved + "</td>";
}
function czRowHtml(row, ui) {
  const id = Number(row.id);
  const sel = czSelectable(row, ui)
    ? '<input type="checkbox" class="cz-sel" data-row="' + id + '" aria-label="Select ' + esc(row.company || row.email) + '"' +
      (ui.sel && ui.sel.has(id) ? " checked" : "") + ">"
    : "";
  let act = "";
  if (ui && ui.reviewable && !czLocked(row)) {
    if (row.review === "rejected") act = '<button type="button" class="cz-link cz-rej" data-row="' + id + '" data-review="pending">Undo</button>';
    else if (row.loadable) act = '<button type="button" class="cz-link cz-link-dead cz-rej" data-row="' + id + '" data-review="rejected">Reject</button>';
  }
  const pv = row.loadable && row.preview ? esc(row.preview.body) : "—";
  return '<tr class="cz-row' + (row.loadable ? "" : " cz-row-off") + (row.review === "rejected" ? " cz-row-rej" : "") + '" data-row="' + id + '">' +
    '<td class="cz-c-sel">' + sel + '</td><td><b class="cz-co">' + esc(row.company || "—") + '</b><span class="cz-site">' + esc(row.website) + "</span></td>" +
    '<td class="cz-txt cz-mail">' + esc(row.email) + czPhoneLine(row) + "</td>" + czCell(row, "services", ui) + czCell(row, "examples", ui) +
    '<td class="cz-pv"><div>' + pv + "</div></td><td>" + czElvChip(row.elv_result) + '</td><td class="cz-rv">' + czReviewChips(row) + "</td>" +
    '<td class="cz-c-act">' + act + "</td></tr>";
}
function czTableHtml(page, ui) {
  if (!page || page.ok === false) {
    return '<div class="degraded"><p>' + esc((page && page.error) || "The rows could not be loaded.") + "</p></div>";
  }
  const rows = page.rows || [];
  const pickable = rows.filter((r) => czSelectable(r, ui));
  const all = pickable.length > 0 && pickable.every((r) => ui.sel.has(Number(r.id)));
  const head = '<thead><tr><th class="cz-c-sel">' + (pickable.length
    ? '<input type="checkbox" class="cz-sel-all" aria-label="Select all on this page"' + (all ? " checked" : "") + ">" : "") +
    '</th><th class="cz-w-co">Company</th><th class="cz-w-mail">Email</th><th class="cz-w-ed">{{services}}</th><th class="cz-w-ed">{{examples}}</th>' +
    '<th class="cz-w-pv">First-email preview</th><th class="cz-w-elv">ELV</th><th class="cz-w-rv">Review</th><th class="cz-w-act"></th></tr></thead>';
  const body = rows.length ? rows.map((r) => czRowHtml(r, ui)).join("")
    : '<tr><td colspan="9" class="cz-none">No rows match this filter.</td></tr>';
  const pager = '<div class="cz-pager"><span>Page ' + czNum(page.page) + " of " + czNum(page.pages) + " · " + czNum(page.per_page || 100) +
    ' rows per page</span><span class="cz-pager-b"><button type="button" class="btn-ghost cz-pg" data-page="' + (page.page - 1) + '"' +
    (page.page > 1 ? "" : " disabled") + '>Previous</button><button type="button" class="btn-ghost cz-pg" data-page="' + (page.page + 1) + '"' +
    (page.page < page.pages ? "" : " disabled") + ">Next</button></span></div>";
  return '<div class="cz-tbl-wrap"><table class="cz-tbl">' + head + "<tbody>" + body + "</tbody></table></div>" + pager;
}
function czCountsHtml(c) {
  c = c || {};
  const tile = (n, label, mod) => '<div class="panel cz-tile' + (mod ? " cz-tile-" + mod : "") + '"><b>' + czNum(n || 0) + "</b><span>" + esc(label) + "</span></div>";
  return '<div class="cz-tiles">' + tile(c.all, "Rows") + tile(c.loadable, "Loadable (ELV ok)", "ok") +
    tile(c.excluded, "Excluded (catch-all, invalid, nothing extracted)", "muted") + tile(c.approved, "Approved") + tile(c.loaded, "Loaded") + "</div>";
}
function czTabsHtml(c, filter) {
  c = c || {};
  return CZ_TABS.map((t) => '<button type="button" class="cz-tab' + (t[0] === filter ? " cz-tab-on" : "") + '" data-filter="' + t[0] +
    '" aria-pressed="' + (t[0] === filter) + '">' + esc(t[1]) + (t[0] === "all" ? "" : " " + czNum(c[t[0]] || 0)) + "</button>").join("");
}
/** "1 selected · 963 loadable rows in this filter not yet approved" + the two approve buttons. */
function czBulkHtml(page, ui) {
  if (!page || page.ok === false || !ui.reviewable) return "";
  const n = ui.sel.size;
  const m = Number(page.approvable || 0);
  return '<div class="cz-bulk"><span><b>' + czNum(n) + " selected</b> · " + czNum(m) + " loadable rows in this filter not yet approved</span>" +
    '<span class="cz-bulk-b"><button type="button" class="btn-ghost cz-appr-sel"' + (n && !ui.busy ? "" : " disabled") + ">Approve selected</button>" +
    '<button type="button" class="btn-primary cz-appr-all"' + (m && !ui.busy ? "" : " disabled") + ">Approve all loadable (" + czNum(m) + ")</button>" +
    czLoadButton(page, ui) + "</span></div>";
}
/** Task 5: opens the load dialog; off while nothing is approved or a load runs. */
function czLoadButton(page, ui) {
  const j = ui.job;
  if (!j) return "";
  const appr = Number((page.counts && page.counts.approved) || 0);
  const busy = czLoading(j);
  return '<button type="button" class="btn-primary cz-load-open"' + (appr && !busy && !ui.busy ? "" : " disabled") + ">" +
    (busy ? "Loading\u2026" : "Load to Instantly\u2026") + "</button>";
}
/** Query string for the review URL state: defaults are left out. */
function czRvQuery(ui) {
  const p = new URLSearchParams();
  if (ui.filter && ui.filter !== "all") p.set("filter", ui.filter);
  if (ui.page > 1) p.set("page", String(ui.page));
  if (ui.q) p.set("q", ui.q);
  const s = p.toString();
  return s ? "?" + s : "";
}

// ── /customizer/:id screen: header + review table + downloads/history ───────
const czRv = { id: null, seq: 0, filter: "all", page: 1, q: "", data: null, sel: new Set(), saved: new Set(), reviewable: false,
  busy: false, qTimer: null, shown: false, job: null };

function czRvFromUrl() {
  const p = new URLSearchParams(window.location.search || "");
  const f = p.get("filter");
  czRv.filter = CZ_TABS.some((t) => t[0] === f) ? f : "all";
  czRv.page = Math.max(1, Math.floor(Number(p.get("page")) || 1));
  czRv.q = (p.get("q") || "").slice(0, 200);
}
/** Tab and pager changes are new history entries (`push`), so Back returns to
 *  the previous view; search typing and server page clamps replace in place. */
function czRvSyncUrl(push) {
  const href = "/customizer/" + czRv.id + czRvQuery(czRv);
  if (href === window.location.pathname + window.location.search) return;
  window.history[push ? "pushState" : "replaceState"]({}, "", href);
}
/** Editors whose text differs from the saved row. */
function czDirtyEditors() {
  const out = [];
  const rows = (czRv.data && czRv.data.rows) || [];
  for (const ta of Array.from(document.querySelectorAll(".cz-ed"))) {
    const row = rows.find((r) => r.id === Number(ta.getAttribute("data-row")));
    if (row && ta.value.trim() !== String(row[ta.getAttribute("data-field")] || "")) out.push(ta);
  }
  return out;
}
function czEditing() {
  const a = document.activeElement;
  return !!(a && a.classList && a.classList.contains("cz-ed")) || czDirtyEditors().length > 0;
}
function czRvPaintTable() {
  const box = $("#cz-rv-table");
  if (!box) return;
  // Unsaved text in other editors survives a repaint, caret included.
  const keep = czDirtyEditors().map((ta) => [ta.getAttribute("data-focus-key"), ta.value, ta.selectionStart, ta.selectionEnd]);
  renderKeepFocus(box, () => { box.innerHTML = czTableHtml(czRv.data, czRv); });
  for (const [key, value, s, e] of keep) {
    const ta = box.querySelector('[data-focus-key="' + key + '"]');
    if (!ta) continue;
    ta.value = value;
    if (document.activeElement === ta && ta.setSelectionRange) ta.setSelectionRange(s, e);
  }
  czGrow(...Array.from(box.querySelectorAll(".cz-ed")));
}
/** Editors grow with their text (min 3 lines from rows="3"), no inner scroll.
 *  Reset all, then measure all, then set: one reflow for a whole page. */
function czGrow(...tas) {
  tas = tas.filter((ta) => ta && ta.style);
  for (const ta of tas) ta.style.height = "";
  const h = tas.map((ta) => (ta.scrollHeight > ta.clientHeight ? ta.scrollHeight + 2 : 0));
  tas.forEach((ta, i) => { if (h[i]) ta.style.height = h[i] + "px"; });
}
/** A rows request slower than CZ_RV_SLOW_MS greys the table with a status line. */
const CZ_RV_SLOW_MS = 400;
function czRvLoading(on) {
  const box = $("#cz-rv-table");
  if (!box) return;
  box.setAttribute("aria-busy", on ? "true" : "false");
  box.classList.toggle("cz-rv-busy", !!on);
  const old = box.querySelector(".cz-rv-loading");
  if (old) old.remove();
  if (on) box.insertAdjacentHTML("afterbegin", '<p class="cz-rv-loading" role="status">Loading rows…</p>');
}
function czRvPaint() {
  const d = czRv.data;
  // A failed load keeps the last counts it had (czRvFail), so tiles stay.
  const counts = d && d.counts;
  const tiles = $("#cz-rv-tiles");
  if (tiles) tiles.innerHTML = counts ? czCountsHtml(counts) : "";
  czRvPaintTabs();
  czRvPaintTable();
  czRvPaintBar();
}
function czRvPaintTabs() {
  const tabs = $("#cz-rv-tabs");
  const counts = (czRv.data && czRv.data.counts) || {};
  if (tabs) renderKeepFocus(tabs, () => { tabs.innerHTML = czTabsHtml(counts, czRv.filter); });
}
function czRvPaintBar() {
  const bar = $("#cz-rv-bar");
  if (bar) renderKeepFocus(bar, () => { bar.innerHTML = czBulkHtml(czRv.data, czRv); });
}
function czRvNote(msg) {
  const n = $("#cz-rv-note");
  if (n) n.textContent = msg;
}
/** GET the current filter/search/page. `countsOnly` refreshes tiles/tabs/bar and keeps the drawn rows. */
async function loadCzRows(countsOnly) {
  if (state.mounted !== "customizer-job" || !czRv.id) return;
  const seq = ++czRv.seq;
  clearTimeout(czRv.slowTimer);
  if (!countsOnly) czRv.slowTimer = setTimeout(() => { if (seq === czRv.seq) czRvLoading(true); }, CZ_RV_SLOW_MS);
  let data;
  try {
    const res = await api("/api/customizer/jobs/" + encodeURIComponent(czRv.id) + "/rows" + (czRvQuery(czRv) || "?filter=all"));
    data = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") {
      if (seq === czRv.seq) { clearTimeout(czRv.slowTimer); czRvLoading(false); }
      return;
    }
    data = { ok: false, error: "The rows could not be loaded." };
  }
  if (state.mounted !== "customizer-job" || seq !== czRv.seq) return;
  clearTimeout(czRv.slowTimer);
  czRvLoading(false);
  if (data.ok === false) {
    // A failed counts refresh keeps the drawn rows. A failed rows load says
    // so in the table (not the old tab's rows) and keeps the last counts.
    if (countsOnly && czRv.data && czRv.data.ok !== false) return;
    czRv.data = { ok: false, error: "The rows could not be loaded. Pick the tab again or reload to retry.",
      counts: czRv.data && czRv.data.counts };
    czRvPaint();
    return;
  }
  if (countsOnly && czRv.data && czRv.data.ok !== false) {
    Object.assign(czRv.data, { counts: data.counts, approvable: data.approvable, total: data.total, pages: data.pages });
  } else {
    czRv.data = data;
    czRv.page = data.page;
    czRv.reviewable = !!data.reviewable;
    czRvSyncUrl(); // a clamped page replaces the entry, never adds one
  }
  czRvPaint();
}
const CZ_RV_ERRORS = { already_loaded: "That row is already loading or loaded.", not_reviewable: "This job can't be reviewed right now.",
  invalid_field: "Max 500 characters, no line breaks.", customizer_unavailable: "Customizer is unavailable right now." };
function czRvErr(body) {
  return CZ_RV_ERRORS[body && body.error] || "Not saved (" + ((body && body.error) || "error") + ").";
}
async function czRvSend(method, path, payload) {
  try {
    const res = await api("/api/customizer/jobs/" + encodeURIComponent(czRv.id) + path, {
      method, headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    return await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return null;
    return { ok: false, error: "network" };
  }
}
/** PATCH one row; the answer replaces it in place, then the counts refresh. */
async function czPatchRow(rowId, payload, savedKey) {
  const body = await czRvSend("PATCH", "/rows/" + rowId, payload);
  if (!body || state.mounted !== "customizer-job" || !czRv.data || !czRv.data.rows) return;
  if (!body.ok) { czRvNote(czRvErr(body)); return; }
  const i = czRv.data.rows.findIndex((r) => r.id === rowId);
  if (i >= 0) czRv.data.rows[i] = body.row;
  if (!body.row.loadable || czLocked(body.row)) czRv.sel.delete(rowId);
  if (savedKey) czRv.saved.add(savedKey);
  czRvNote("");
  czRvPaintTable();
  loadCzRows(true);
}
function czSaveEditor(ta) {
  const rowId = Number(ta.getAttribute("data-row"));
  const field = ta.getAttribute("data-field");
  const row = czRv.data && czRv.data.rows && czRv.data.rows.find((r) => r.id === rowId);
  if (!row || ta.value.trim() === String(row[field] || "")) return;
  czPatchRow(rowId, { [field]: ta.value }, rowId + ":" + field);
}
async function czApprove(payload) {
  czRv.busy = true;
  czRvPaintBar();
  const body = await czRvSend("POST", "/approve", payload);
  czRv.busy = false;
  if (!body || state.mounted !== "customizer-job") return;
  if (body.ok) {
    czRv.sel.clear();
    czRvNote("Approved " + czNum(body.approved) + (body.approved === 1 ? " row" : " rows") +
      (body.skipped_not_loadable ? " · " + czNum(body.skipped_not_loadable) + " not loadable, skipped" : "") + ".");
  } else {
    czRvNote(czRvErr(body));
  }
  await loadCzRows();
  loadCustomizerJob(czRv.id, true);
}
/** `push`: tab/pager clicks add a history entry; search typing does not.
 *  The tab lights up at once; rows follow (with a loading state if slow). */
function czRvGo(patch, push) {
  Object.assign(czRv, patch);
  czRv.sel.clear();
  czRv.saved.clear();
  czRvSyncUrl(push);
  czRvPaintTabs();
  loadCzRows();
}
/** Back/Forward within the same job (popstate -> route -> here): re-read
 *  ?filter=&page=&q= and redraw tab, search box, pager and rows in place. */
function czRvFromHistory() {
  clearTimeout(czRv.qTimer);
  czRvFromUrl();
  czRv.sel.clear();
  czRv.saved.clear();
  const q = $("#cz-q");
  if (q && q.value.trim() !== czRv.q) q.value = czRv.q;
  czRvPaintTabs();
  loadCzRows();
}
function czRvShell() {
  return '<div id="cz-rv-tiles"></div><div class="cz-toolbar"><div id="cz-rv-tabs" class="cz-tabs" role="group" aria-label="Filter rows"></div>' +
    '<input type="search" id="cz-q" class="cz-search" placeholder="Search company, email…" aria-label="Search rows" maxlength="200" value="' + esc(czRv.q) + '"></div>' +
    '<p id="cz-rv-note" class="cz-note" role="status" aria-live="polite"></p><div class="panel cz-rv-panel" id="cz-rv-table">' +
    '<div class="sk sk-line"></div><div class="sk sk-line"></div></div><div id="cz-rv-bar"></div>';
}
/** Job header/footer; the review rows reload too unless `skipRows`. Polls while
 *  the job is active, but never repaints under a focused or dirty editor. */
async function loadCustomizerJob(id, skipRows) {
  if (state.mounted !== "customizer-job") return;
  clearTimeout(czUi.timer);
  const again = () => { czUi.timer = setTimeout(() => loadCustomizerJob(id), CZ_POLL_MS); };
  if (czRv.shown && czEditing()) { again(); return; }
  const seq = ++czUi.seq;
  let data;
  try {
    const res = await api("/api/customizer/jobs/" + encodeURIComponent(id));
    data = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    data = { ok: false, error: "customizer_unavailable" };
  }
  if (state.mounted !== "customizer-job" || seq !== czUi.seq) return;
  const now = Date.now();
  const head = $("#cz-head");
  if (head) head.innerHTML = czDetailHtml(data, now);
  const foot = $("#cz-foot");
  if (foot) foot.innerHTML = czDetailFootHtml(data, now);
  czRv.job = data.ok ? data.job : null;
  const rv = $("#cz-rv");
  const show = !!(data.ok && (CZ_REVIEWABLE.includes(data.job.state) || Number(data.job.counts && data.job.counts.rows) > 0));
  if (rv) {
    rv.hidden = !show;
    if (show && !czRv.shown) { rv.innerHTML = czRvShell(); czRv.shown = true; skipRows = false; }
  }
  if (show && !skipRows) loadCzRows();
  else if (show) czRvPaintBar();
  if (data.ok && czActive(data.job)) again();
}
function czRvBind(root, id) {
  root.addEventListener("click", (ev) => {
    const t = ev.target;
    if (!t.closest) return;
    const act = t.closest(".cz-act");
    if (act) { czAct(act.getAttribute("data-act"), act.getAttribute("data-id"), act).then(() => loadCustomizerJob(id)); return; }
    const tab = t.closest(".cz-tab");
    if (tab) { czRvGo({ filter: tab.getAttribute("data-filter"), page: 1 }, true); return; }
    const pg = t.closest(".cz-pg");
    if (pg && !pg.disabled) { czRvGo({ page: Number(pg.getAttribute("data-page")) }, true); return; }
    const rej = t.closest(".cz-rej");
    if (rej) { czPatchRow(Number(rej.getAttribute("data-row")), { review: rej.getAttribute("data-review") }); return; }
    if (t.closest(".cz-appr-sel") && czRv.sel.size) { czApprove({ row_ids: Array.from(czRv.sel) }); return; }
    if (t.closest(".cz-appr-all")) { czApprove({ filter: czRv.filter, q: czRv.q }); return; }
    const lo = t.closest(".cz-load-open");
    if (lo && !lo.disabled) { czDlgOpen(); return; }
    const camp = t.closest(".cz-camp");
    if (camp) { czDlgPick(camp.getAttribute("data-camp")); return; }
    if (t.closest(".cz-load-cancel") || t.closest("[data-cz-close]")) { czDlgClose(); return; }
    const go = t.closest(".cz-load-go");
    if (go && !go.disabled) { czDlgGo(); return; }
  });
  root.addEventListener("keydown", (ev) => {
    if (czDlg.open && ev.key === "Escape") { ev.preventDefault(); czDlgClose(); }
  });
  root.addEventListener("change", (ev) => {
    const t = ev.target;
    if (!t.classList) return;
    if (t.classList.contains("cz-sel")) {
      const rid = Number(t.getAttribute("data-row"));
      if (t.checked) czRv.sel.add(rid); else czRv.sel.delete(rid);
    } else if (t.classList.contains("cz-sel-all")) {
      for (const r of (czRv.data && czRv.data.rows) || []) {
        if (!czSelectable(r, czRv)) continue;
        if (t.checked) czRv.sel.add(r.id); else czRv.sel.delete(r.id);
      }
    } else {
      return;
    }
    czRvPaintTable();
    czRvPaintBar();
  });
  root.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t && t.id === "cz-camp-q") {
      clearTimeout(czDlg.qTimer);
      const q = t.value.trim();
      czDlg.search = t.value;
      czDlg.qTimer = setTimeout(() => czDlgList(q), 300);
      return;
    }
    if (t && t.classList && t.classList.contains("cz-ed")) { czGrow(t); return; }
    if (!t || t.id !== "cz-q") return;
    clearTimeout(czRv.qTimer);
    const v = t.value.trim();
    czRv.qTimer = setTimeout(() => { if (v !== czRv.q) czRvGo({ q: v, page: 1 }, false); }, 350);
  });
  root.addEventListener("focusout", (ev) => {
    if (ev.target && ev.target.classList && ev.target.classList.contains("cz-ed")) czSaveEditor(ev.target);
  });
}
let czUnloadBound = false;
function viewCustomizerJob(id) {
  // Same job still on screen (Back/Forward between filters): no remount.
  if (state.mounted === "customizer-job" && czRv.id === id && czRv.shown && $("#cz-rv-table")) {
    czRvFromHistory();
    return;
  }
  state.mounted = "customizer-job";
  clearTimeout(czUi.timer);
  Object.assign(czRv, { id, data: null, reviewable: false, busy: false, shown: false, job: null });
  czDlg.open = false;
  czRv.sel = new Set();
  czRv.saved = new Set();
  czRvFromUrl();
  renderShell("customizer", '<div id="cz-root"><div id="cz-head"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>' +
    '<div id="cz-rv" hidden></div><div id="cz-foot"></div><div id="cz-dlg"></div></div>');
  const root = $("#cz-root");
  if (root) czRvBind(root, id);
  if (!czUnloadBound) {
    czUnloadBound = true;
    // A cell typed into but not yet blurred is unsaved: ask before leaving.
    window.addEventListener("beforeunload", (ev) => {
      if (state.mounted !== "customizer-job" || !czDirtyEditors().length) return;
      ev.preventDefault();
      ev.returnValue = "";
    });
  }
  loadCustomizerJob(id);
}

// ── Load to Instantly (task 5, mockup C) ────────────────────────────────────
// DOM-free: czLoadBanner, czLoadDialogHtml. The Load click only queues rows;
// the minute cron sends them, so the banner reads "Loading…" until it is done.
const CZ_LOAD_ERRORS = {
  nothing_to_load: "No approved, loadable rows are waiting to be loaded.", load_running: "A load is already running for this job.",
  campaign_not_in_workspace: "That campaign isn't in this workspace.", instantly_unconfigured: "No Instantly key is set for this workspace.",
  instantly_unavailable: "Instantly didn't answer. Try again in a minute.", not_loadable: "This job can't be loaded right now.",
  customizer_unavailable: "Customizer is unavailable right now.", network: "Network error. Try again.",
  instantly_scope_missing: "The Instantly key can't create leads (leads:create scope).",
};
function czLoadErr(code) {
  return CZ_LOAD_ERRORS[code] || "Load failed (" + String(code || "error") + ").";
}
/** Loading… / Loaded X into "C" · skipped Y already in ws · Z failed / failed. */
function czLoadBanner(job, now) {
  const l = job.load || {};
  if (!job.load_state || !l.campaign_name) return "";
  const camp = "“" + esc(l.campaign_name) + "”";
  const req = '<span class="cz-banner-sub">Requested by ' + esc(czWho(l.requested_by)) + " " + esc(czWhen(l.requested_at, now));
  if (czLoading(job)) return '<div class="cz-banner cz-banner-run" role="status"><b>Loading into ' + camp + "…</b>" + req + "</span></div>";
  if (job.load_state === "failed") {
    return '<div class="cz-banner cz-banner-dead" role="status"><b>Load into ' + camp + " failed</b> · " + esc(czLoadErr(job.error)) +
      " Fix it, then Load again." + req + "</span></div>";
  }
  const failed = Number(l.failed || 0);
  return '<div class="cz-banner cz-banner-' + (failed ? "warn" : "ok") + '" role="status"><b>Loaded ' + czNum(l.uploaded || 0) + " into " + camp + "</b>" +
    " · skipped " + czNum(l.skipped || 0) + " already in " + esc(job.workspace) + " · " + czNum(failed) + " failed" +
    (failed ? " — Load again retries them" : "") + req + " · finished " + esc(czWhen(l.finished_at, now)) + "</span></div>";
}
function czCampList(dlg) {
  if (dlg.listErr) return '<p class="au-dialog-error" role="alert">' + esc(czLoadErr(dlg.listErr)) + "</p>";
  if (!dlg.data) return '<div class="cz-camps"><div class="sk sk-line"></div></div>';
  const cs = dlg.data.campaigns || [];
  if (!cs.length) return '<p class="cz-line cz-camps-none">No campaigns match.</p>';
  return '<ul class="cz-camps" role="listbox" aria-label="Campaigns">' + cs.map((c) => {
    const on = c.id === dlg.sel;
    return '<li><button type="button" class="cz-camp' + (on ? " cz-camp-on" : "") + '" role="option" aria-selected="' + on + '" data-camp="' +
      esc(c.id) + '"><span>' + esc(c.name) + "</span>" + czChip(c.status === 1 ? "ok" : "muted", c.status_label || "") + "</button></li>";
  }).join("") + "</ul>";
}
function czPreviewBox(dlg) {
  const p = dlg.preview;
  const inner = !dlg.sel ? '<span class="cz-muted">Pick a campaign to see its step 1 with the first approved row.</span>'
    : p === null ? '<span class="cz-muted">Loading preview…</span>'
    : !p ? '<span class="cz-muted">No preview available.</span>'
    : "<b>Subject:</b> " + esc(p.subject) + "<br>" + esc(p.body).replace(/\n/g, "<br>");
  return '<div class="cz-pvbox">' + inner + "</div>";
}
/** Mockup C. dlg = {data, search, sel, preview, err, listErr, busy}; job = the job summary. */
function czLoadDialogHtml(dlg, job) {
  const d = dlg.data || {};
  const ws = d.workspace || (job && job.workspace) || "";
  const prof = d.profile_label || czProfileLabel(job && job.profile);
  // dlg.toSend: the count the server sends even when the campaign list fails.
  const n = Number(d.to_send != null ? d.to_send : dlg.toSend || 0);
  const can = !!(dlg.sel && n && !dlg.busy && dlg.data);
  return '<div class="nudge-scrim cz-scrim" data-cz-close="1"></div><div class="nudge-modal cz-load-modal" role="dialog" aria-modal="true" aria-labelledby="cz-load-title">' +
    '<h2 class="nudge-title" id="cz-load-title">Load approved leads to Instantly</h2><p class="cz-load-sub">Workspace <b>' + esc(ws) +
    "</b> (from profile " + esc(prof) + "). Emails already in this workspace are skipped.</p>" +
    '<label class="cz-load-l" for="cz-camp-q">Campaign</label><input type="search" id="cz-camp-q" class="cz-search cz-camp-q" placeholder="Search campaigns…" maxlength="100" value="' +
    esc(dlg.search || "") + '">' + czCampList(dlg) +
    '<div class="cz-load-l">Step 1 preview (first approved row)</div>' + czPreviewBox(dlg) +
    '<p class="cz-load-info"><b>' + czNum(n) + "</b> approved, loadable leads will be sent. Catch-all and unverified rows are never loaded.</p>" +
    (dlg.err ? '<p class="au-dialog-error" role="alert">' + esc(dlg.err) + "</p>" : "") +
    '<div class="nudge-acts"><button class="btn-ghost cz-load-cancel" type="button">Cancel</button>' +
    '<button class="btn-primary cz-load-go" type="button"' + (can ? "" : " disabled") + ">" +
    (dlg.busy ? "Loading…" : "Load " + czNum(n) + (n === 1 ? " lead" : " leads")) + "</button></div></div>";
}

const czDlg = { open: false, data: null, toSend: 0, search: "", sel: null, preview: null, err: "", listErr: "", busy: false, seq: 0, pseq: 0, qTimer: null };
function czDlgPaint() {
  const box = $("#cz-dlg");
  if (box) renderKeepFocus(box, () => { box.innerHTML = czDlg.open ? czLoadDialogHtml(czDlg, czRv.job) : ""; });
}
function czDlgUrl(tail) {
  return "/api/customizer/jobs/" + encodeURIComponent(czRv.id) + tail;
}
async function czDlgGet(tail) {
  try {
    return await (await api(czDlgUrl(tail))).json();
  } catch (err) {
    return err.message === "unauthenticated" ? null : { ok: false, error: "network" };
  }
}
/** `search` null = let the server pick (legacy Bryt jobs pre-fill "bryt"). */
async function czDlgList(search) {
  const seq = ++czDlg.seq;
  const body = await czDlgGet("/campaigns" + (search === null ? "" : "?search=" + encodeURIComponent(search)));
  if (!body || !czDlg.open || seq !== czDlg.seq) return;
  czDlg.listErr = body.ok ? "" : body.error;
  if (typeof body.to_send === "number") czDlg.toSend = body.to_send;
  if (body.ok) {
    czDlg.data = body;
    if (search === null) czDlg.search = body.search || "";
  }
  czDlgPaint();
}
async function czDlgPick(cid) {
  czDlg.sel = cid;
  czDlg.preview = null;
  czDlg.err = "";
  czDlgPaint();
  const seq = ++czDlg.pseq;
  const body = await czDlgGet("/campaigns/" + encodeURIComponent(cid) + "/step1");
  if (!body || !czDlg.open || seq !== czDlg.pseq) return;
  czDlg.preview = body.ok && body.preview ? body.preview : false;
  czDlgPaint();
}
function czDlgOpen() {
  Object.assign(czDlg, { open: true, data: null, toSend: 0, search: "", sel: null, preview: null, err: "", listErr: "", busy: false });
  dialogScrollLock(true);
  czDlgPaint();
  const q = $("#cz-camp-q");
  if (q) q.focus();
  czDlgList(null);
}
function czDlgClose() {
  if (!czDlg.open) return;
  czDlg.open = false;
  clearTimeout(czDlg.qTimer);
  dialogScrollLock(false);
  czDlgPaint();
  const b = $(".cz-load-open");
  if (b) b.focus();
}
async function czDlgGo() {
  if (!czDlg.sel || czDlg.busy) return;
  czDlg.busy = true;
  czDlg.err = "";
  czDlgPaint();
  const body = await czRvSend("POST", "/load", { campaign_id: czDlg.sel });
  czDlg.busy = false;
  if (!body || state.mounted !== "customizer-job") return;
  if (!body.ok) { czDlg.err = czLoadErr(body.error); czDlgPaint(); return; }
  czDlgClose();
  czRvNote("Queued " + czNum(body.load.rows) + " leads for “" + body.load.campaign_name + "”. They are sent within a few minutes.");
  loadCustomizerJob(czRv.id);
}

/** Under the email in the review table: the normalized phone, or a flag. */
function czPhoneLine(row) {
  if (row.phone) return '<div class="cz-muted cz-phone">' + esc(row.phone) + "</div>";
  return row.phone_flag === "invalid" ? '<div class="cz-muted cz-phone">phone unusable</div>' : "";
}
