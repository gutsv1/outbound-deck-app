/* AE Reminders (/ae-reminders, 2026-12-11): the audit screen for the 24h and
 * 1h demo reminders sent from each AE's own Gmail (src/aereminders.ts).
 * Every row the tick recorded: sent (Gmail message id), shadow (would have
 * sent), skipped (why), retrying / failed (the error).
 *
 * GET /api/ae-reminders owns every judgement (states, labels, counts). This
 * file only draws them. Times are shown in PT with UTC on hover. Filters live
 * in the query string so a link reopens the same view. Every server string
 * goes through esc(). Loading this file only declares names. */
"use strict";

const AER_STATUSES = [["all", "All"], ["sent", "Sent"], ["shadow", "Shadow"], ["skipped", "Skipped"], ["failed", "Failed"]];
const AER_MODES = [["all", "Live + shadow"], ["live", "Live"], ["shadow", "Shadow"]];
const AER_DAYS = [[1, "Last 24 hours"], [7, "Last 7 days"], [30, "Last 30 days"], [90, "Last 90 days"]];
const AER_PILLS = {
  sent: ["pill-ready", "Sent"], shadow: ["pill-muted", "Shadow"], skipped: ["pill-muted", "Skipped"],
  retrying: ["pill-pending", "Retrying"], failed: ["pill-dead", "Failed"], sending: ["pill-pending", "Sending"],
};
const aerUi = { f: { status: "all", mode: "all", days: 7, ae: "all" }, data: null, error: null, seq: 0 };

const AER_PT = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function aerTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d)) return "—";
  return '<time datetime="' + esc(d.toISOString()) + '" title="UTC ' + esc(d.toISOString().slice(0, 16).replace("T", " ")) + 'Z">' + esc(AER_PT.format(d)) + "</time>";
}

function aerParse(search) {
  const q = new URLSearchParams(search || "");
  const inList = (list, v, d) => (list.some((x) => String(x[0]) === v) ? v : d);
  return {
    status: inList(AER_STATUSES, q.get("status"), "all"),
    mode: inList(AER_MODES, q.get("mode"), "all"),
    days: Number(inList(AER_DAYS, q.get("days"), "7")),
    ae: q.get("ae") || "all",
  };
}

function aerQuery(f) {
  const q = [];
  if (f.status !== "all") q.push("status=" + encodeURIComponent(f.status));
  if (f.mode !== "all") q.push("mode=" + encodeURIComponent(f.mode));
  if (f.days !== 7) q.push("days=" + f.days);
  if (f.ae !== "all") q.push("ae=" + encodeURIComponent(f.ae));
  return q.length ? "?" + q.join("&") : "";
}

function aerPill(state) {
  const p = AER_PILLS[state] || ["pill-pending", state || "unknown"];
  return '<span class="pill ' + p[0] + '">' + esc(p[1]) + "</span>";
}

function aerModeLine(d) {
  const s = (d && d.settings) || {};
  const mode = s.mode || "off";
  const text = mode === "live" ? "Live: reminders are being sent from each AE's Gmail."
    : mode === "shadow" ? "Shadow: nothing is sent. Rows show what WOULD have gone out."
      : "Off: no reminders are recorded or sent.";
  const tone = mode === "live" ? "pill-ready" : mode === "shadow" ? "pill-pending" : "pill-muted";
  const routes = (s.routes || []).join(", ") || "none";
  const sa = d && d.configured && d.configured.service_account;
  return '<div class="bk-chips"><span class="pill ' + tone + '">Mode: ' + esc(mode) + "</span>" +
    '<span class="bk-sub-inline">' + esc(text) + "</span>" +
    '<span class="bk-chip' + (sa ? "" : " is-missing") + '"><span class="bk-dot" aria-hidden="true"></span>' +
    (sa ? "Google service account set" : "Google service account missing") + "</span>" +
    '<span class="bk-chip"><span class="bk-dot" aria-hidden="true"></span>Routes: ' + esc(routes) + "</span>" +
    (s.bcc ? '<span class="bk-chip"><span class="bk-dot" aria-hidden="true"></span>Bcc: ' + esc(s.bcc) + "</span>" : "") +
    "</div>";
}

function aerTiles(c) {
  c = c || {};
  const n = (v) => (typeof v === "number" ? v : 0);
  const tile = (tone, v, label) => '<div class="bk-tile bk-tile-' + tone + '"><b>' + esc(n(v)) + "</b><span>" + esc(label) + "</span></div>";
  return '<div class="bk-tiles">' + tile("ok", c.sent, "Sent") + tile("warn", c.shadow, "Shadow (would send)") +
    tile("warn", c.skipped, "Skipped") + tile("dead", n(c.failed) + n(c.retrying), "Failed / retrying") + "</div>";
}

function aerFilters(f, aes) {
  const seg = AER_STATUSES.map(([k, label]) =>
    '<button type="button" class="seg-btn" data-aer-status="' + k + '" aria-pressed="' + (f.status === k) + '">' + esc(label) + "</button>").join("");
  const opts = (list, cur) => list.map(([v, label]) =>
    '<option value="' + esc(String(v)) + '"' + (String(cur) === String(v) ? " selected" : "") + ">" + esc(label) + "</option>").join("");
  const pick = (id, label, list, cur) => '<label class="bk-pick"><span>' + label + ':</span><span class="select"><select id="' + id + '">' +
    opts(list, cur) + "</select>" + ICONS.chevron + "</span></label>";
  const aeList = [["all", "All AEs"]].concat((aes || []).map((a) => [a.email, a.name || a.email]));
  return '<div class="bk-filters"><div class="seg bk-seg" role="group" aria-label="Status">' + seg + "</div>" +
    pick("aer-mode", "Mode", AER_MODES, f.mode) + pick("aer-days", "Window", AER_DAYS, f.days) + pick("aer-ae", "AE", aeList, f.ae) + "</div>";
}

function aerRow(r) {
  const ae = r.ae || {}, inv = r.invitee || {};
  const detail = r.state === "sent"
    ? (r.gmail_id ? '<span class="bk-sub">Gmail id ' + esc(r.gmail_id) + "</span>" : "")
    : r.detail ? '<span class="bk-sub">' + esc(r.detail) + "</span>" : "";
  const retry = r.next_attempt_at ? '<div class="bk-sub">Next try ' + aerTime(r.next_attempt_at) + " · attempt " + esc(r.attempts) + "</div>" : "";
  return "<tr>" +
    "<td>" + aerTime(r.sent_at || r.created_at) + '<div class="bk-sub">' + esc(r.mode === "shadow" ? "shadow" : "live") + "</div></td>" +
    "<td>" + aerTime(r.demo_at) + '<div class="bk-sub">' + esc(r.kind === "1h" ? "1h reminder" : "24h reminder") + "</div></td>" +
    '<td><div class="bk-lead">' + esc(ae.name || ae.email || "—") + "</div>" + (ae.name ? '<div class="bk-sub">' + esc(ae.email) + "</div>" : "") + "</td>" +
    '<td><div class="bk-lead">' + esc(inv.name || inv.email || "—") + "</div>" + (inv.name ? '<div class="bk-sub">' + esc(inv.email) + "</div>" : "") + "</td>" +
    "<td>" + esc(r.subject || "—") + "</td>" +
    "<td>" + aerPill(r.state) + "</td>" +
    "<td>" + detail + retry + "</td></tr>";
}

function aerTable(d) {
  const rows = (d && d.rows) || [];
  if (!rows.length) return '<div class="panel bk-panel"><p class="bk-sub" style="padding:16px">No reminders match these filters.</p></div>';
  return '<div class="panel bk-panel"><div class="table-scroll"><table class="tbl bk-table"><thead><tr>' +
    "<th>WHEN (PT)</th><th>DEMO (PT)</th><th>FROM (AE)</th><th>TO (PROSPECT)</th><th>SUBJECT</th><th>STATUS</th><th>DETAIL</th>" +
    "</tr></thead><tbody>" + rows.map(aerRow).join("") + "</tbody></table></div>" +
    (d.truncated ? '<p class="bk-sub" style="padding:8px 16px">Showing the newest 300. Narrow the filters to see older rows.</p>' : "") + "</div>";
}

function aerHead() {
  return '<div class="page-head bk-head"><div><h1 class="page-title">AE Reminders</h1>' +
    '<p class="page-sub">24h and 1h demo reminders sent from each AE\'s own Gmail. Every row is one reminder: sent, would-send (shadow), skipped, or failed.</p></div></div>';
}

function aerPaint() {
  const top = $("#aer-top"), body = $("#aer-body"), filt = $("#aer-filters");
  const d = aerUi.data;
  if (top) top.innerHTML = d && d.ok ? aerModeLine(d) + aerTiles(d.counts) : "";
  if (filt) filt.innerHTML = aerFilters(aerUi.f, d && d.ok ? d.aes : []);
  if (!body) return;
  if (aerUi.error) {
    body.innerHTML = '<div class="panel"><p class="bk-sub" style="padding:16px">' + esc(aerUi.error) + "</p></div>";
  } else if (!d) {
    body.innerHTML = '<div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div>';
  } else {
    body.innerHTML = aerTable(d);
  }
}

async function aerLoad() {
  const seq = ++aerUi.seq;
  aerUi.error = null;
  let d = null;
  try {
    const res = await api("/api/ae-reminders" + aerQuery(aerUi.f));
    d = await res.json().catch(() => null);
    if (!res.ok || !d || !d.ok) {
      const code = d && d.error;
      aerUi.error = code === "admin_required" ? "AE Reminders is admin only."
        : "The reminder log could not be loaded. Try again in a minute.";
      d = null;
    }
  } catch (err) {
    if (String(err && err.message) === "unauthenticated") return;
    aerUi.error = "The reminder log could not be loaded. Check your connection and try again.";
  }
  if (seq !== aerUi.seq || state.mounted !== "ae-reminders") return;
  aerUi.data = d;
  aerPaint();
}

function aerSet(patch) {
  aerUi.f = Object.assign({}, aerUi.f, patch);
  window.history.replaceState(null, "", "/ae-reminders" + aerQuery(aerUi.f));
  aerUi.data = null;
  aerPaint();
  aerLoad();
}

function aerBind(root) {
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-aer-status]");
    if (b) aerSet({ status: b.getAttribute("data-aer-status") });
  });
  root.addEventListener("change", (e) => {
    const t = e.target;
    if (t.id === "aer-mode") aerSet({ mode: t.value });
    else if (t.id === "aer-days") aerSet({ days: Number(t.value) });
    else if (t.id === "aer-ae") aerSet({ ae: t.value });
  });
}

function viewAeReminders() {
  state.mounted = "ae-reminders";
  aerUi.f = aerParse(window.location.search);
  aerUi.data = null;
  aerUi.error = null;
  renderShell("ae-reminders", '<div id="aer-root">' + aerHead() + '<div id="aer-top"></div><div id="aer-filters"></div><div id="aer-body"></div></div>');
  const root = $("#aer-root");
  if (root) aerBind(root);
  aerPaint();
  aerLoad();
}
