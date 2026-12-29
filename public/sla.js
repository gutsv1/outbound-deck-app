/* Reply SLA admin screen. The API owns all thresholds and calculations. */
"use strict";

// refocus: the control that changed the window/tab, focused again once the
// re-routed screen has loaded (F119a). seq: responses paint in request order.
const slaUi = { data: null, days: 14, tab: "overview", refocus: null, seq: 0 };

function slaReadQuery() {
  const q = new URLSearchParams(window.location.search);
  slaUi.days = q.get("days") === "7" ? 7 : 14;
  const tab = q.get("tab");
  slaUi.tab = tab === "breaching" || tab === "caplocked" ? tab : "overview";
}
function slaNavigate() {
  const q = new URLSearchParams();
  q.set("days", String(slaUi.days));
  if (slaUi.tab !== "overview") q.set("tab", slaUi.tab);
  navigate("/sla?" + q.toString());
}
function slaText(value, fallback) {
  return value === null || value === undefined || value === "" ? (fallback || "—") : String(value);
}
function slaHours(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? "—" : Number(value).toFixed(1) + "h";
}
/** GAP-5 (pre-approved): days from 24 h up, as mockup D draws '3.8d'. */
function slaGap(value) {
  const h = value === null || value === undefined || value === "" ? NaN : Number(value);
  return Number.isFinite(h) && h >= 24 ? (h / 24).toFixed(1) + "d" : slaHours(value);
}
/** Heads are stored cut at HEAD_CHARS (src/intent.ts) code points; a head
 *  that long was cut, so it ends in an ellipsis like the spec sample. */
const SLA_HEAD_CHARS = 160;
function slaExcerpt(value) {
  if (value === null || value === undefined || value === "") return "—";
  const s = String(value);
  return Array.from(s).length >= SLA_HEAD_CHARS ? s.trimEnd() + "…" : s;
}
/** An excerpt/head cell, clamped to two lines (F70) so a long head does not
 *  grow the row past the fold. */
function slaExcerptCell(text) {
  return '<td class="sla-excerpt"><span class="sla-clamp">' + esc(text) + "</span></td>";
}
function slaDate(value) { return value ? (formatUtc(value) || value) : "—"; }
function slaLink(row) {
  return row.pipedrive_url
    ? '<a class="dl-deal" href="' + esc(row.pipedrive_url) + '" target="_blank" rel="noreferrer">' + esc(row.deal_id) + "</a>"
    : esc(row.deal_id);
}
function slaEmpty(copy) {
  // Only blame the indexer when it is actually behind (163 note, F36).
  const caughtUp = !!(slaUi.data && slaUi.data.complete === true);
  return '<div class="empty-sm"><strong>' + esc(copy) + '</strong><span>' + (caughtUp ? "Nothing in this window. Try the other one." : "Try another window or return after the note indexer has caught up.") + '</span></div>';
}
/** The lane's label from the body's lanes[], so the Breaching / Cap-locked
 *  pills read like the Overview table (F36); unknown keys stay as they are. */
function slaLaneLabel(key) {
  const lanes = (slaUi.data && slaUi.data.lanes) || [];
  const hit = lanes.find((l) => l && l.lane === key);
  return (hit && hit.label) || key || "unmapped";
}
function slaBannerHtml(data) {
  if (data && data.indexed_to) {
    if (data.complete !== false) return "";
    return '<div class="notice notice-warn sla-banner"><strong>Index catching up — numbers cover the indexed part only.</strong><span>Indexed to ' + esc(slaDate(data.indexed_to)) + ".</span></div>";
  }
  // F122: "has not run yet" only when there is no live cursor at all. A
  // cursor that ran on a quiet day (or after a backfill) says when it ran.
  // A server without cursor_exists keeps the old copy.
  if (data && data.cursor_exists === true) {
    const at = data.last_run_at ? formatUtc(data.last_run_at) : null;
    return '<div class="notice notice-info sla-banner"><strong>No notes indexed today yet.</strong><span>' +
      (at ? "Last index run " + esc(at) + "." : "The note index has started.") + "</span></div>";
  }
  return '<div class="notice notice-warn sla-banner"><strong>Index empty — the audit cron has not run yet.</strong><span>Metrics will appear after the first note index.</span></div>';
}
function slaTilesHtml(overall, breachHours) {
  const o = overall || {};
  const p90Bad = o.p90_hours !== null && o.p90_hours !== undefined && Number(o.p90_hours) > Number(breachHours);
  // One decimal, like GAP-4 / mockup C ('9.5%'); the denominator is the server's (F28).
  // The server's ratio (F28): one decimal, capped at 100 -- breaching counts
  // open breaches too, so a local breaching/answered could print 300%. Null
  // (nothing answered) reads 0% (EC-022).
  const pct = o.breach_percent === null || o.breach_percent === undefined ? 0 : Number(o.breach_percent);
  // `sub` is plain text; `subHtml` (already escaped) wins when given, so the
  // P90 tile can redden just 'above target' (F36, mockup C).
  const tile = (label, value, sub, bad, subHtml) => '<div class="dl-tile sla-tile' + (bad ? " sla-bad" : "") + '"><b>' + esc(slaText(value, "—")) + '</b><span>' + esc(label) + '</span><small>' + (subHtml || esc(sub)) + "</small></div>";
  return '<div class="dl-tiles sla-tiles">' +
    tile("Inbound → first AI reply · P50", slaHours(o.p50_hours), (o.inbound || 0) + " inbound replies, " + (o.answered || 0) + " answered") +
    tile("P90", slaHours(o.p90_hours), "target ≤ " + breachHours + "h · within target", p90Bad,
      p90Bad ? esc("target ≤ " + breachHours + "h · ") + '<span class="sla-over">above target</span>' : "") +
    tile("Breaching 4h", (o.breaching || 0), pct + "% of answered · " + (o.unanswered || 0) + " still unanswered", o.breaching > 0) +
    tile("Replies on cap-locked threads", (slaUi.data && slaUi.data.cap_locked || []).length, "lower bound · see tab") + "</div>";
}
function slaLaneTableHtml(lanes, breachHours) {
  if (!lanes || !lanes.length) return slaEmpty("No lane metrics in this window.");
  const rows = lanes.map((l) => {
    const p90 = l.p90_hours === null || l.p90_hours === undefined ? null : Number(l.p90_hours);
    const bad = p90 !== null && p90 > Number(breachHours);
    const width = p90 === null ? 0 : Math.min(100, Math.max(0, p90 / (2 * Number(breachHours)) * 100));
    return '<tr><td><span class="pill dl-lane">' + esc(l.label || l.lane || "Unmapped") + "</span></td><td>" + esc(l.inbound || 0) + "</td><td>" + esc(l.answered || 0) +
      "</td><td>" + esc(slaHours(l.p50_hours)) + '</td><td class="' + (bad ? "sla-p90-bad" : "") + '">' + esc(slaHours(l.p90_hours)) +
      "</td><td>" + esc(l.breaching || 0) + "</td><td>" + esc(l.unanswered || 0) + '</td><td><div class="sla-bar' +
      // Red over the target, green at or under it (F49, mockup C); no p90, no colour.
      (p90 === null ? "" : bad ? " sla-bar-over" : " sla-bar-under") + '"><i style="width:' + width + '%"></i></div></td></tr>';
  }).join("");
  return '<div class="panel sla-lane-panel"><div class="panel-head"><div><div class="panel-label">PER LANE · LAST ' + slaUi.days + ' DAYS</div><div class="panel-note">First inbound to first AI reply</div></div></div>' +
    '<div class="table-scroll"><table class="tbl sla-table"><thead><tr><th>LANE</th><th>INBOUND</th><th>ANSWERED</th><th>P50</th><th>P90</th><th>&gt; ' + esc(breachHours) + 'H</th><th>UNANSWERED</th><th>P90 VS ' + esc(breachHours) + 'H TARGET</th></tr></thead><tbody>' + rows +
    '</tbody></table></div><div class="sla-footnote">Lane from the Pipedrive pipeline, else the bot report, else the campaign name; otherwise unmapped.</div></div>';
}
function slaBreachRowsHtml(rows) {
  if (!rows || !rows.length) return slaEmpty("No deals are breaching the 4-hour target.");
  return '<div class="panel sla-list-panel"><div class="table-scroll"><table class="tbl sla-table"><thead><tr><th>DEAL</th><th>LANE</th><th>INBOUND</th><th>FIRST REPLY</th><th>LATENCY</th><th>REPLY EXCERPT</th></tr></thead><tbody>' +
    rows.map((r) => '<tr><td>' + slaLink(r) + '</td><td><span class="pill dl-lane">' + esc(slaLaneLabel(r.lane)) + '</span></td><td>' + esc(slaDate(r.inbound_at)) + '</td><td>' +
      esc(slaDate(r.first_reply_at)) + '</td><td class="sla-latency">' + esc(r.first_reply_at ? slaHours(r.latency_hours) : "open " + slaHours(r.open_hours)) + '</td>' + slaExcerptCell(slaExcerpt(r.reply_head)) + "</tr>").join("") +
    "</tbody></table></div></div>";
}
function slaCapRowsHtml(rows, breachHours) {
  const t = breachHours === undefined || breachHours === null ? slaUi.data && slaUi.data.breach_hours : breachHours;
  const target = t === undefined || t === null || t === "" ? NaN : Number(t);
  // An explainer, not a warning: mockup D's light-blue info box, one paragraph (F54).
  const banner = '<div class="notice notice-info sla-cap-banner"><div class="notice-ico notice-ico-info"></div><p><strong>How this is detected.</strong> A deal appears here when an Adam Stone note mentions cap-final, GATE-HOLD or zero-send and a later note on the same deal records a prospect reply. Pipedrive only sees a reply once the agent writes about it, so this list is a <strong>lower bound.</strong></p></div>';
  if (!rows || !rows.length) return banner + slaEmpty("No cap-locked replies detected.");
  return banner + '<div class="panel sla-list-panel"><div class="table-scroll"><table class="tbl sla-table"><thead><tr><th>DEAL</th><th>LANE</th><th>CAP MARKER NOTE</th><th>MARKER EXCERPT</th><th>INBOUND NOTED</th><th>GAP</th><th>AC ACTION SINCE</th></tr></thead><tbody>' +
    rows.map((r) => '<tr><td>' + slaLink(r) + '</td><td><span class="pill dl-lane">' + esc(slaLaneLabel(r.lane)) + '</span></td><td>' + esc(slaDate(r.cap_at)) + '</td>' +
      slaExcerptCell(slaExcerpt(r.cap_head)) + '<td>' + esc(slaDate(r.inbound_after_cap_at)) + '</td><td' +
      // Over the reply target reads red, as on the Breaching tab (GAP-5).
      (Number.isFinite(target) && r.gap_hours !== null && r.gap_hours !== undefined && Number(r.gap_hours) > target ? ' class="sla-gap-bad"' : "") + '>' + esc(slaGap(r.gap_hours)) + '</td>' +
      slaExcerptCell(r.reply_after_cap_head ? slaExcerpt(r.reply_after_cap_head) : (r.reply_after_cap_at ? slaDate(r.reply_after_cap_at) : "—")) + "</tr>").join("") +
    "</tbody></table></div></div>";
}
function slaHeadHtml(days, tab, data) {
  const d = data || {};
  const breaches = (d.breaches || []).length, caps = (d.cap_locked || []).length;
  // F119b: a real tablist -- role=tab, aria-selected, one Tab stop (the
  // selected tab), arrow keys move between them (slaBind).
  const tabButton = (key, label) => '<button type="button" role="tab" id="sla-tab-' + key + '" class="seg-btn' + (tab === key ? " is-on" : "") + '" data-sla-tab="' + key +
    '" aria-selected="' + (tab === key) + '" aria-controls="sla-panel" tabindex="' + (tab === key ? "0" : "-1") + '">' + esc(label) + "</button>";
  return '<div class="page-head"><div><h1 class="page-title">Reply SLA</h1><p class="page-sub">Inbound replies → first AI reply latency by lane.</p></div><div class="sla-controls"><div class="seg" role="group" aria-label="SLA window">' +
    '<button type="button" class="seg-btn' + (days === 7 ? " is-on" : "") + '" data-sla-days="7" aria-pressed="' + (days === 7) + '">7 days</button><button type="button" class="seg-btn' + (days === 14 ? " is-on" : "") + '" data-sla-days="14" aria-pressed="' + (days === 14) + '">14 days</button></div>' +
    (d.indexed_to && formatUtc(d.indexed_to) ? '<span class="sla-indexed">notes indexed to ' + esc(formatUtc(d.indexed_to)) + '</span>' : "") +
    '<button class="btn-ghost sla-refresh" type="button">Refresh</button></div></div>' +
    '<div class="seg sla-tabs" role="tablist" aria-label="Reply SLA views">' + tabButton("overview", "Overview") + tabButton("breaching", "Breaching 4h · " + breaches) + tabButton("caplocked", "Cap-locked replies · " + caps) + "</div>";
}
function slaPageHtml(data) {
  if (!data || data.ok === false) return '<div class="panel"><div class="degraded"><h3>Reply SLA unavailable</h3><p>' + esc(data && data.error || "The SLA index could not be loaded.") + '</p><button class="btn-ghost sla-refresh" type="button">Try again</button></div></div>';
  const body = slaUi.tab === "breaching" ? slaBreachRowsHtml(data.breaches) :
    slaUi.tab === "caplocked" ? slaCapRowsHtml(data.cap_locked, data.breach_hours) :
    slaTilesHtml(data.overall, data.breach_hours) + slaLaneTableHtml(data.lanes, data.breach_hours);
  return slaHeadHtml(slaUi.days, slaUi.tab, data) + slaBannerHtml(data) +
    '<div id="sla-panel" role="tabpanel" aria-labelledby="sla-tab-' + esc(slaUi.tab) + '">' + body + "</div>";
}
const SLA_TABS = ["overview", "breaching", "caplocked"];
/** Re-route to a window/tab and put focus back on `key` (default: the
 *  control focused now) once the new screen has painted (F119a). */
function slaGo(patch, key) {
  const refocus = key || focusSnapshot();
  Object.assign(slaUi, patch);
  slaNavigate();
  slaUi.refocus = refocus;
}
/** Arrow keys / Home / End move along the tablist (F119b). */
function slaTabKey(ev) {
  const i = SLA_TABS.indexOf(slaUi.tab);
  const next = ev.key === "ArrowRight" ? SLA_TABS[(i + 1) % SLA_TABS.length]
    : ev.key === "ArrowLeft" ? SLA_TABS[(i + SLA_TABS.length - 1) % SLA_TABS.length]
    : ev.key === "Home" ? SLA_TABS[0] : ev.key === "End" ? SLA_TABS[SLA_TABS.length - 1] : null;
  if (!next) return;
  ev.preventDefault();
  if (next !== slaUi.tab) slaGo({ tab: next }, "#sla-tab-" + next);
}
function slaBind() {
  document.querySelectorAll("[data-sla-days]").forEach((b) => b.addEventListener("click", () => {
    // The tab survives a window switch (F39, ST-012 / CSR-004).
    slaGo({ days: Number(b.dataset.slaDays) === 7 ? 7 : 14 });
  }));
  document.querySelectorAll("[data-sla-tab]").forEach((b) => b.addEventListener("click", () => {
    slaGo({ tab: SLA_TABS.includes(b.dataset.slaTab) ? b.dataset.slaTab : "overview" });
  }));
  const tabs = $(".sla-tabs");
  if (tabs) tabs.addEventListener("keydown", slaTabKey);
  document.querySelectorAll(".sla-refresh").forEach((b) => b.addEventListener("click", () => loadSla()));
}
async function loadSla() {
  if (state.mounted !== "sla") return;
  const seq = ++slaUi.seq;
  let data;
  try {
    const res = await api("/api/sla?days=" + slaUi.days);
    data = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    data = { ok: false, error: "sla_unavailable" };
  }
  if (state.mounted !== "sla" || seq !== slaUi.seq) return;
  slaUi.data = data;
  const root = $("#sla-root");
  if (!root) return;
  // F119a: the 7/14 or tab control that re-routed the screen, else whatever
  // inside the page held focus (Refresh), keeps it through the repaint.
  const key = slaUi.refocus || focusSnapshot(root);
  slaUi.refocus = null;
  root.innerHTML = slaPageHtml(slaUi.data);
  slaBind();
  focusRestore(root, key);
}
function viewSla() {
  state.mounted = "sla";
  slaUi.refocus = null;
  slaReadQuery();
  renderShell("sla", '<div id="sla-root"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>');
  loadSla();
}
