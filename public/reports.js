/* Reports (/reports, 2026-11-03): Daily | Trend | Bookings, admin only.
 * The server (src/reports.ts, src/dailyreport.ts, src/dailyview.ts,
 * src/reportbookings.ts) computes every number, delta and average; this file
 * only draws them. "Export as Slack text" fetches the exact fmt.py text from
 * /api/reports/lead-contacted. Every server string goes through esc().
 * Loading this file only declares names. */
"use strict";

// Full Funnel first and the default tab (Pedro 2026-11-04).
const RP_TABS = [["funnel", "Full Funnel"], ["cold_call", "Cold Calling"], ["demos", "Demos over time"], ["daily", "Daily"], ["trend", "Trend"], ["bookings", "Bookings"], ["steps", "Campaign steps"]];
// Pedro 2026-11-03: only these three are reported (Bryt, Wayback, SC, BigShelf no longer).
const RP_COS = ["PLQ", "Westpeak", "Inlume"];
const RP_CO_LABEL = { PLQ: "PelicanIQ", Westpeak: "Westpeak/CloudPeak", Inlume: "Inlume" };
const RP_LABEL = { contacted: "Leads contacted", replies: "Replies", old_pos: "Old positives", new_pos: "New positives" };
const RP_METRICS = ["contacted", "replies", "old_pos", "new_pos"];
const rpUi = { tab: "funnel", day: null, co: "total", grain: "day", days: 7, data: null, seq: 0, slack: null, variant: "current" };

function rpParse(search) {
  const q = new URLSearchParams(search || "");
  const t = q.get("tab");
  const d = q.get("day");
  const g = q.get("grain");
  return { tab: RP_TABS.some((x) => x[0] === t) ? t : "funnel", day: /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? d : null,
    grain: RP_GRAINS.some((x) => x[0] === g) ? g : "day", days: RP_STEP_DAYS.includes(Number(q.get("days"))) ? Number(q.get("days")) : 7 };
}

async function rpJson(path) {
  try {
    const res = await api(path);
    const body = await res.json().catch(() => null);
    return body && typeof body === "object" ? body : { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    return { ok: false, error: "network" };
  }
}

const rpN = (v) => (v === null || v === undefined ? "n/a" : nfmt(Number(v)));

/** "+12" / "−5" / "0" / "—", toned up/down. */
function rpDelta(v) {
  if (v === null || v === undefined) return '<span class="rp-delta rp-flat">—</span>';
  const n = Number(v);
  const cls = n > 0 ? "rp-up" : n < 0 ? "rp-down" : "rp-flat";
  return '<span class="rp-delta ' + cls + '">' + (n > 0 ? "+" : n < 0 ? "−" : "") + esc(nfmt(Math.abs(n))) + "</span>";
}

function rpHead(tab) {
  const seg = '<div class="seg rp-tabs" role="tablist" aria-label="Report">' + RP_TABS.map((t) =>
    '<button type="button" role="tab" class="seg-btn rp-tab" data-tab="' + t[0] + '" aria-selected="' + (tab === t[0]) + '" aria-pressed="' + (tab === t[0]) + '">' + esc(t[1]) + "</button>").join("") + "</div>";
  return '<div class="page-head rp-head"><div><h1 class="page-title">Reports</h1><p class="page-sub">' +
    "Daily Lead Contacted numbers from BigQuery (UTC days), the Calendly bookings report (PT days), the weekly Full Funnel, and demos over time from Pipedrive. Outbound A/B tests have their own page.</p></div>" +
    '<div class="ae-head-actions">' + seg + '<input type="date" class="ob-input rp-day" aria-label="Day">' +
    '<button class="btn-ghost rp-export" type="button">Export as Slack text</button>' +
    '<button class="btn-ghost mh-refresh rp-refresh" type="button">Refresh</button></div></div>';
}

function rpError(code) {
  const t = code === "admin_required" ? "Reports are for administrators." : "The data could not be read just now. Refresh to try again.";
  return '<div class="panel ae-error" data-error="' + esc(code || "reports_unavailable") + '"><div class="degraded"><h3>Couldn’t load Reports</h3><p>' + esc(t) + "</p></div></div>";
}

function rpCell(line, m) {
  const v = line.values ? line.values[m] : null;
  const avg = line.avg7 ? line.avg7[m] : null;
  return '<td class="rp-num"><b>' + esc(rpN(v)) + "</b> " + rpDelta(line.delta && line.delta[m]) +
    '<small class="rp-avg" title="Mean of the stored days among the 7 before">7d ' + esc(avg === null || avg === undefined ? "—" : nfmt(avg)) + "</small></td>";
}

function rpRow(line, cls, label) {
  return '<tr class="' + cls + '" data-co="' + esc(line.company || "total") + '"><td><b>' + esc(label || line.company) + "</b></td>" +
    ["contacted", "replies", "old_pos", "new_pos"].map((m) => rpCell(line, m)).join("") +
    "<td>" + esc(rpN(line.sent)) + "</td><td>" + esc(rpN(line.bounced)) + "</td></tr>";
}

function rpDaily(d) {
  if (!d.day || !d.has_data) {
    return '<div class="panel"><div class="degraded"><h3>No report for ' + esc(d.day || "any day yet") + "</h3><p>" +
      "The leadgen host posts each UTC day after the BigQuery sync (≈06:45 UTC). Latest stored day: " + esc(d.latest || "none") + ".</p></div></div>";
  }
  const t = d.totals.values;
  const stat = (n, label, extra) => '<div class="ae-stat"><b>' + esc(nfmt(Number(n) || 0)) + "</b><span>" + esc(label) + (extra || "") + "</span></div>";
  const banner = '<section class="mh-fleet ae-team rp-banner" aria-label="Totals"><div class="mh-fleet-main">' +
    '<div class="mh-fleet-label">LEAD CONTACTED · ' + esc(d.day) + " (UTC) · PELICANIQ · WESTPEAK/CLOUDPEAK · INLUME" + (d.partial ? ' · <span class="rp-partial">PARTIAL</span>' : "") + "</div>" +
    '<div class="ae-stats">' + stat(t.contacted, "total contacted", "") + stat(t.replies, "replies", "") +
    stat(t.old_pos, "old positives", "") + stat(t.new_pos, "new positives", "") + "</div>" +
    '<div class="mh-fleet-foot"><span>Synced ' + esc(d.synced_at ? formatUtc(d.synced_at) : "—") + "</span><span>" +
    (d.posted_at ? "Slack post claimed " + esc(formatUtc(d.posted_at)) : "Not posted to Slack from Outbound Deck") + "</span></div></div></section>";
  const head = "<thead><tr><th>Company</th>" + ["contacted", "replies", "old_pos", "new_pos"].map((m) => "<th>" + esc(RP_LABEL[m]) + "</th>").join("") +
    "<th>Sent</th><th>Bounced</th></tr></thead>";
  const body = d.companies.map((c) => rpRow(c, "", c.label || c.company)).join("") +
    rpRow({ values: d.totals.values, delta: d.totals.delta, avg7: d.totals.avg7 }, "rp-total", "Total");
  const subs = (d.subs || []).length ? '<h2 class="rp-h2">NEW · campaigns (cutover tracking)</h2><p class="panel-note">' +
    "The 6 “NEW ·” campaigns grouped by bucket. Already counted inside their company above; never added to totals or Slack.</p>" +
    '<div class="mh-table-scroll"><table class="tbl rp-table rp-subs">' + head.replace("Company", "Bucket") + "<tbody>" +
    d.subs.map((s) => rpRow(s, "rp-sub", s.company + " (in " + (s.parent || "?") + ")")).join("") + "</tbody></table></div>" : "";
  const pnote = d.partial ? '<p class="panel-note rp-partial-note"><b>Partial day.</b> Live numbers from Instantly, refreshed hourly while the day is running. ' +
    "Positives are Instantly opportunities. The final numbers replace these after the BigQuery sync (\u224806:45 UTC next day); a partial day is never posted to Slack.</p>" : "";
  return banner + pnote + '<p class="panel-note">Deltas vs ' + esc(d.prev_day) + "; “7d” = average of the 7 days before.</p>" +
    '<div class="mh-table-scroll"><table class="tbl rp-table">' + head + "<tbody>" + body + "</tbody></table></div>" + subs;
}

/** One line chart, one y-axis, full width. series: [{name, color, vals: (number|null)[]}].
 *  Missing buckets are gaps; each point has a hover target + <title> tooltip.
 *  `it` = the bucket being plotted ({labels, names, unit}) so the tooltip and the
 *  axis can name a day, a week or a month. `fmt` (optional) formats values. */
function rpChart(title, it, series, fmt) {
  const W = 1000, H = 320, L = 64, R = 20, T = 18, B = 34;
  const labels = Array.isArray(it) ? it : (it.labels || it.days || []);   // abtests.js still passes a bare day list
  const names = Array.isArray(it) ? labels : (it.names || labels);
  const all = series.flatMap((s) => s.vals).filter((v) => v !== null && v !== undefined);
  const max = fmt ? Math.max(0.5, ...all) : Math.max(1, ...all);
  const show = fmt || ((v) => nfmt(Math.round(v)));
  const x = (i) => L + (labels.length < 2 ? (W - L - R) / 2 : (i * (W - L - R)) / (labels.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const grid = [0, 1 / 3, 2 / 3, 1].map((f) => '<line class="rp-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(max * f) + '" y2="' + y(max * f) + '"/>' +
    '<text class="rp-axis" x="' + (L - 8) + '" y="' + (y(max * f) + 4) + '" text-anchor="end">' + esc(show(max * f)) + "</text>").join("");
  const step = Math.max(1, Math.ceil(labels.length / 9));
  const ticks = labels.map((d, i) => (i % step === 0 || i === labels.length - 1)
    ? '<text class="rp-axis" x="' + x(i) + '" y="' + (H - 10) + '" text-anchor="middle">' + esc(d) + "</text>" : "").join("");
  const lines = series.map((s) => {
    let path = "", pen = false;
    s.vals.forEach((v, i) => {
      if (v === null || v === undefined) { pen = false; return; }
      path += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
      pen = true;
    });
    const area = series.length === 1 && path
      ? '<path class="rp-area" style="fill:' + s.color + '" d="' + path + "L" + x(s.vals.length - 1).toFixed(1) + " " + y(0) + "L" + x(0).toFixed(1) + " " + y(0) + 'Z"/>' : "";
    const dots = s.vals.map((v, i) => v === null || v === undefined ? "" :
      '<g class="rp-pt"><circle r="10" class="rp-hit" cx="' + x(i) + '" cy="' + y(v) + '"/><circle r="4.5" class="rp-dot" style="fill:' + s.color + '" cx="' + x(i) + '" cy="' + y(v) + '"/>' +
      "<title>" + esc(names[i] + " · " + s.name + ": " + (fmt ? fmt(v) : nfmt(v)) + (it.unit ? " " + it.unit : "")) + "</title></g>").join("");
    return area + '<path class="rp-line" style="stroke:' + s.color + '" d="' + path + '"/>' + dots;
  }).join("");
  const legend = series.length > 1 ? '<div class="rp-legend">' + series.map((s) =>
    '<span><i style="background:' + s.color + '"></i>' + esc(s.name) + "</span>").join("") + "</div>" : "";
  return '<figure class="panel rp-chart"><figcaption>' + esc(title) + "</figcaption>" + legend +
    '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(title) + '">' + grid + ticks + lines + "</svg></figure>";
}

const RP_BLUE = "#2f6fed";
const RP_ORANGE = "#d9622b";

const RP_GRAINS = [["day", "Daily"], ["week", "Weekly"], ["month", "Monthly"]];
const RP_GRAIN_NOUN = { day: "day", week: "week", month: "month" };

function rpTrend(d) {
  const pts = rpUi.co === "total" ? d.total : ((d.companies || []).find((c) => c.company === rpUi.co) || { points: [] }).points;
  const val = (m) => pts.map((p) => (p ? p[m] : null));
  const labels = d.labels || d.days || [];
  const names = (d.buckets || []).length ? d.buckets.map((b) => b.name) : labels;
  const grain = d.grain || "day";
  const it = { labels, names, unit: "" };
  const cos = '<div class="seg rp-cos" role="group" aria-label="Company">' + ["total", ...RP_COS].map((c) =>
    '<button type="button" class="seg-btn rp-co" data-co="' + c + '" aria-pressed="' + (rpUi.co === c) + '">' + esc(c === "total" ? "Total" : RP_CO_LABEL[c] || c) + "</button>").join("") + "</div>";
  const grains = '<div class="seg rp-grains" role="group" aria-label="Every">' + RP_GRAINS.map(([g, label]) =>
    '<button type="button" class="seg-btn rp-grain" data-grain="' + g + '" aria-pressed="' + (grain === g) + '">' + esc(label) + "</button>").join("") + "</div>";
  // Period totals: what the whole window adds up to, and the mean per bucket.
  const sum = (m) => pts.reduce((a, p) => a + (p && p[m] !== null && p[m] !== undefined ? Number(p[m]) : 0), 0);
  const have = pts.filter(Boolean).length;
  const stat = (v, label) => '<div class="ae-stat"><b>' + esc(nfmt(v)) + "</b><span>" + esc(label) + "</span></div>";
  const kpis = '<div class="ae-stats rp-trend-kpis">' + stat(sum("contacted"), "contacted") + stat(sum("replies"), "replies") +
    stat(sum("old_pos"), "old positives") + stat(sum("new_pos"), "new positives") +
    stat(have ? Math.round(sum("contacted") / have) : 0, "contacted / " + RP_GRAIN_NOUN[grain]) + "</div>";
  const pos = [{ name: "Old positives", color: RP_BLUE, vals: val("old_pos") },
    { name: "New positives", color: RP_ORANGE, vals: val("new_pos") }];
  const charts = '<div class="rp-charts rp-charts-wide">' +
    rpChart("Leads contacted", it, [{ name: "Contacted", color: RP_BLUE, vals: val("contacted") }]) +
    rpChart("Replies", it, [{ name: "Replies", color: RP_BLUE, vals: val("replies") }]) +
    rpChart("Positives", it, pos) + "</div>";
  const rows = (d.buckets || labels.map((l, i) => ({ name: l, start: l, partial: false })))
    .map((b, i) => "<tr><td>" + esc(b.name || b.start) + (b.partial ? ' <span class="rp-partial">partial</span>' : "") + "</td>" + (pts[i] ? RP_METRICS.map((m) =>
      "<td>" + esc(rpN(pts[i][m])) + "</td>").join("") : '<td colspan="4" class="rp-flat">no data</td>') + "</tr>").reverse().join("");
  const last = d.buckets && d.buckets.length ? d.buckets[d.buckets.length - 1].end : d.to;
  const span = (d.from ? d.from : "—") + " → " + last + " UTC";
  return '<div class="rp-filter">' + grains + cos + '<span class="panel-note">' + esc(d.n) + " " + RP_GRAIN_NOUN[grain] + (d.n === 1 ? "" : "s") + " · " + esc(span) +
    " · empty leading " + RP_GRAIN_NOUN[grain] + "s hidden" + "</span></div>" +
    kpis + charts +
    '<p class="panel-note">Buckets with no stored day are gaps, not zeroes. Sums per ' + esc(RP_GRAIN_NOUN[grain]) + "; weeks start Sunday. A bucket that still contains a partial day is marked partial.</p>" +
    '<details class="rp-tableview"><summary>Table view</summary><div class="mh-table-scroll"><table class="tbl rp-table"><thead><tr><th>' + esc(grain === "day" ? "Day" : grain === "week" ? "Week" : "Month") + "</th>" +
    RP_METRICS.map((m) => "<th>" + esc(RP_LABEL[m]) + "</th>").join("") + "</tr></thead><tbody>" + rows + "</tbody></table></div></details>";
}

const RP_ROUTE = { outbound: "Outbound (Westpeak)", plq: "PLQ", inlume: "Inlume", unrouted: "Unrouted", cold_call_westpeak: "Cold Calling \u00b7 Westpeak", cold_call_inlume: "Cold Calling \u00b7 Inlume", cold_call_plq: "Cold Calling \u00b7 PLQ" };

const RP_SOURCES = [["cold_email", "Cold email campaigns", "Calendly ledger bookings whose deal is not a Cold Calling deal."],
  ["cold_call", "Cold Calling", "Pipedrive deals with Deal Source = Cold Calling Campaign (and legacy pipelines 72/75) that reached Demo Booked this day, plus ledger bookings on those deals (deduped by deal)."]];

function rpBookingTables(d, key) {
  const cols = "<th>Booked</th><th>Rescheduled</th><th>No deal</th><th>Cancelled</th>";
  const cells = (r) => "<td>" + esc(r.booked) + "</td><td>" + esc(r.rescheduled) + "</td><td>" + esc(r.no_deal) + "</td><td>" + esc(r.canceled) + "</td>";
  const routes = (d.routes || []).map((r) => '<tr data-route="' + esc(r.route) + '"><td><b>' + esc(RP_ROUTE[r.route] || r.route) + "</b>" +
    (r.sdr ? ' <span class="pill">SDR</span>' : "") + "</td>" + cells(r) + "</tr>").join("") || '<tr><td colspan="5">No bookings this day.</td></tr>';
  const aes = (d.aes || []).map((a) => "<tr><td><b>" + esc(a.name || a.email) + '</b> <small class="rp-flat">' + esc(a.email) + "</small></td>" + cells(a) + "</tr>").join("") ||
    '<tr><td colspan="5">\u2014</td></tr>';
  return '<h3 class="rp-h2">By route / company</h3><div class="mh-table-scroll"><table class="tbl rp-table" data-source="' + esc(key) + '"><thead><tr><th>Route</th>' + cols + "</tr></thead><tbody>" + routes + "</tbody></table></div>" +
    '<h3 class="rp-h2">By AE</h3><div class="mh-table-scroll"><table class="tbl rp-table"><thead><tr><th>AE</th>' + cols + "</tr></thead><tbody>" + aes + "</tbody></table></div>";
}

function rpCombined(d, src) {
  const n = (v) => Number(v) || 0;
  const pct = (a, b) => (b ? Math.round((100 * a) / b) + "%" : "\u2014");
  const ce = (src.cold_email || {}).totals || {}, ph = (src.cold_call || {}).totals || {};
  const all = n(ce.booked) + n(ph.booked);
  const row = (label, t) => "<tr><td><b>" + esc(label) + "</b></td><td>" + esc(nfmt(n(t.booked))) + "</td><td>" + esc(pct(n(t.booked), all)) + "</td><td>" + esc(nfmt(n(t.rescheduled))) +
    "</td><td>" + esc(nfmt(n(t.canceled))) + "</td><td>" + esc(nfmt(n(t.booked) - n(t.canceled))) + "</td></tr>";
  const tot = { booked: all, rescheduled: n(ce.rescheduled) + n(ph.rescheduled), canceled: n(ce.canceled) + n(ph.canceled) };
  const srcTable = '<div class="mh-table-scroll"><table class="tbl rp-table rp-combined"><thead><tr><th>Source</th><th>Booked</th><th>Share</th><th>Rescheduled</th><th>Cancelled</th><th>Net booked</th></tr></thead><tbody>' +
    row("Cold email campaigns", ce) + row("Cold Calling", ph) + row("Total", tot) + "</tbody></table></div>";
  const aes = new Map();
  for (const [k, key] of [["cold_email", "ce"], ["cold_call", "ph"]]) for (const a of ((src[k] || {}).aes || [])) {
    const o = aes.get(a.email) || { email: a.email, name: a.name, ce: 0, ph: 0 };
    o[key] += n(a.booked); if (!o.name && a.name) o.name = a.name; aes.set(a.email, o);
  }
  const aeRows = [...aes.values()].filter((a) => a.ce + a.ph).sort((a, b) => b.ce + b.ph - (a.ce + a.ph)).map((a) => "<tr><td><b>" + esc(a.name || a.email) + "</b></td><td>" + esc(nfmt(a.ce)) +
    "</td><td>" + esc(nfmt(a.ph)) + "</td><td><b>" + esc(nfmt(a.ce + a.ph)) + "</b></td><td>" + esc(pct(a.ph, a.ce + a.ph)) + "</td></tr>").join("") || '<tr><td colspan="5">No bookings this day.</td></tr>';
  const dl = d.dials || {};
  const dialNote = dl.available ? "Dialer: " + nfmt(n(dl.dialed)) + " dialed \u00b7 " + nfmt(n(dl.connected)) + " connected (" + pct(n(dl.connected), n(dl.dialed)) +
    ") \u00b7 " + nfmt(n(ph.booked)) + " booked (" + pct(n(ph.booked), n(dl.connected)) + " of connects, " + pct(n(ph.booked), n(dl.dialed)) + " of dials)." : "Dialer stats not available for this day.";
  return '<section class="rp-source rp-src-combined" data-source="combined"><h2 class="rp-h2">Combined performance <small class="rp-flat">' + esc(nfmt(all)) + ' booked</small></h2><p class="panel-note">' + esc(dialNote) + "</p>" + srcTable +
    '<h3 class="rp-h2">By AE \u00b7 both sources</h3><div class="mh-table-scroll"><table class="tbl rp-table"><thead><tr><th>AE</th><th>Cold email</th><th>Cold Calling</th><th>Total</th><th>Cold call share</th></tr></thead><tbody>' + aeRows + "</tbody></table></div></section>";
}

function rpBookings(d) {
  const src = d.sources || { cold_email: d, cold_call: { totals: {}, routes: [], aes: [] } };
  const ce = (src.cold_email && src.cold_email.totals) || {};
  const ph = (src.cold_call && src.cold_call.totals) || {};
  const stat = (n, label) => '<div class="ae-stat"><b>' + esc(nfmt(Number(n) || 0)) + "</b><span>" + esc(label) + "</span></div>";
  const sections = RP_SOURCES.map(([k, title, note]) => '<section class="rp-source rp-src-' + esc(k) + '" data-source="' + esc(k) + '"><h2 class="rp-h2">' + esc(title) +
    ' <small class="rp-flat">' + esc(nfmt(Number(((src[k] || {}).totals || {}).booked) || 0)) + " booked</small></h2><p class=\"panel-note\">" + esc(note) + "</p>" +
    rpBookingTables(src[k] || {}, k) + "</section>").join("");
  return '<section class="mh-fleet ae-team rp-banner" aria-label="Bookings"><div class="mh-fleet-main"><div class="mh-fleet-label">BOOKINGS \u00b7 ' + esc(d.day) +
    " (PT)</div><div class=\"ae-stats\">" + stat((Number(ce.booked) || 0) + (Number(ph.booked) || 0), "demos booked") + stat(ce.booked, "cold email") +
    stat(ph.booked, "Cold Calling") + stat((d.totals || {}).no_deal, "no deal in Pipedrive") + stat((d.totals || {}).canceled, "cancellations") +
    '</div><div class="mh-fleet-foot"><a class="ae-mini-link" href="/ae-load">Open AE Load \u2192</a>' +
    '<a class="ae-mini-link" href="/bookings">Booking ledger \u2192</a></div></div></section>' + '<div class="rp-sources">' + rpCombined(d, src) + sections + "</div>";
}

function rpSlackPanel() {
  const s = rpUi.slack;
  if (!s) return "";
  const sel = '<span class="panel-note">PelicanIQ, Westpeak/CloudPeak, Inlume</span>';
  return '<section class="panel rp-slack"><div class="rp-slack-head"><b>Slack text · ' + esc(s.day || "") + "</b>" + sel +
    '<button class="btn-ghost rp-copy" type="button">Copy</button><button class="btn-ghost rp-close" type="button">Close</button></div>' +
    (s.error ? '<p class="ob-msg ob-msg-err">' + esc(s.error === "no_data" ? "No stored data for this day." : "Couldn’t build the text.") + "</p>"
      : '<textarea class="rp-slack-text" readonly rows="16" aria-label="Slack text">' + esc(s.text) + "</textarea>") + "</section>";
}

async function rpExport() {
  const day = rpUi.day || (rpUi.data && rpUi.data.day) || "";
  try {
    const res = await api("/api/reports/lead-contacted?format=slack&variant=" + rpUi.variant + (day ? "&day=" + encodeURIComponent(day) : ""), { headers: { Accept: "text/plain" } });
    rpUi.slack = res.ok ? { day, text: await res.text() } : { day, error: (await res.json().catch(() => ({}))).error || "error" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    rpUi.slack = { day, error: "network" };
  }
  rpPaint();
}

function rpPaint() {
  const body = $("#rp-body");
  if (!body) return;
  const d = rpUi.data;
  const day = $(".rp-day");
  if (day && d && d.day && !rpUi.day) day.value = d.day;
  const exp = $(".rp-export");
  if (exp) exp.hidden = rpUi.tab === "bookings" || rpUi.tab === "funnel" || rpUi.tab === "demos" || rpUi.tab === "cold_call" || rpUi.tab === "steps";
  // Demos over time has its own range controls; the day picker does not apply.
  if (day) day.hidden = rpUi.tab === "demos" || rpUi.tab === "steps";
  const slack = rpSlackPanel();
  if (!d) { body.innerHTML = slack + (typeof mhSkeletons === "function" ? mhSkeletons() : ""); return; }
  if (!d.ok) { body.innerHTML = slack + rpError(d.error); return; }
  if (rpUi.tab === "funnel") { body.innerHTML = fnRender(d); return; }
  if (rpUi.tab === "demos") { body.innerHTML = dtRender(d); return; }
  if (rpUi.tab === "steps") { body.innerHTML = rpSteps(d); return; }
  if (rpUi.tab === "cold_call") {
    body.innerHTML = phwRender(d);
    // Resumable scan: keep stepping while incomplete (each step <= 40 Pipedrive calls).
    if (!d.complete && !d.skipped && !d.last_error) { const seq = rpUi.seq; setTimeout(() => { if (seq === rpUi.seq && rpUi.tab === "cold_call") rpLoad(); }, 1500); }
    return;
  }
  body.innerHTML = slack + (rpUi.tab === "trend" ? rpTrend(d) : rpUi.tab === "bookings" ? rpBookings(d) : rpDaily(d));
}

async function rpLoad() {
  const seq = ++rpUi.seq;
  rpUi.data = null;
  rpPaint();
  const q = rpUi.day ? "day=" + encodeURIComponent(rpUi.day) : "";
  const path = rpUi.tab === "demos" ? dtPath() : rpUi.tab === "funnel" ? "/api/reports/funnel" + fnQuery(rpUi.day)
    : rpUi.tab === "cold_call" ? "/api/reports/cold-calling-week" + (rpUi.day ? "?week=" + encodeURIComponent(rpUi.day) : "")
    : rpUi.tab === "steps" ? "/api/reports/campaign-steps?days=" + encodeURIComponent(rpUi.days)
    : rpUi.tab === "trend" ? "/api/reports/trend?grain=" + encodeURIComponent(rpUi.grain) + (rpUi.day ? "&to=" + encodeURIComponent(rpUi.day) : "")
    : "/api/reports/" + rpUi.tab + (q ? "?" + q : "");
  const d = await rpJson(path);
  if (seq !== rpUi.seq) return;
  rpUi.data = d;
  rpPaint();
}

function rpPush() {
  const q = new URLSearchParams();
  if (rpUi.tab !== "funnel") q.set("tab", rpUi.tab);
  if (rpUi.day) q.set("day", rpUi.day);
  if (rpUi.tab === "trend" && rpUi.grain !== "day") q.set("grain", rpUi.grain);
  if (rpUi.tab === "steps" && rpUi.days !== 7) q.set("days", String(rpUi.days));
  const s = q.toString();
  window.history.pushState({}, "", "/reports" + (s ? "?" + s : ""));
}

function rpBind(root) {
  root.addEventListener("click", (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.classList.contains("rp-tab")) {
      rpUi.tab = t.getAttribute("data-tab");
      rpUi.slack = null;
      for (const b of document.querySelectorAll(".rp-tab")) {
        const on = b.getAttribute("data-tab") === rpUi.tab;
        b.setAttribute("aria-selected", String(on)); b.setAttribute("aria-pressed", String(on));
      }
      rpPush();
      return rpLoad();
    }
    if (t.classList.contains("rp-co")) { rpUi.co = t.getAttribute("data-co"); return rpPaint(); }
    if (t.classList.contains("rp-grain")) {
      rpUi.grain = t.getAttribute("data-grain") || "day";
      for (const b of document.querySelectorAll(".rp-grain")) b.setAttribute("aria-pressed", String(b.getAttribute("data-grain") === rpUi.grain));
      rpPush();
      return rpLoad();
    }
    if (t.classList.contains("rp-stepdays")) { rpUi.days = Number(t.getAttribute("data-days")) || 7; rpPush(); return rpLoad(); }
    if (t.classList.contains("rp-refresh")) return rpLoad();
    if (t.classList.contains("rp-export")) return rpExport();
    if (t.classList.contains("rp-close")) { rpUi.slack = null; return rpPaint(); }
    if (t.classList.contains("rp-copy")) {
      const ta = $(".rp-slack-text");
      if (ta && navigator.clipboard) navigator.clipboard.writeText(ta.value).then(() => { t.textContent = "Copied"; }, () => ta.select());
      else if (ta) ta.select();
    }
  });
  root.addEventListener("change", (e) => {
    if (e.target.classList.contains("rp-day")) { rpUi.day = e.target.value || null; rpUi.slack = null; rpPush(); return rpLoad(); }
  });
}

const RP_STEP_DAYS = [1, 7, 14, 30];
const RP_STEP_STATUS = { 1: "Active", 4: "Subsequences", "-1": "Unhealthy", "-2": "Bounce protect" };

/** Campaign steps tab (2026-12-04): sent and replies per campaign and sequence
 *  step, from /api/reports/campaign-steps (Westpeak + PelicanIQ workspaces). */
function rpSteps(d) {
  const n = d.max_step || 1;
  const idx = Array.from({ length: n }, (_, i) => i);
  const left = (v, capped) => (v === null || v === undefined ? "\u2014" : nfmt(Number(v)) + (capped ? "+" : ""));
  const cell = (s, configured) => {
    if (configured !== null && configured !== undefined && s.step > configured && !s.sent) return '<td class="rp-num rp-flat">\u2014</td>';
    return '<td class="rp-num"><b>' + esc(nfmt(s.sent)) + "</b>" + (s.replies ? ' <small class="rp-flat">' + esc(nfmt(s.replies)) + " repl.</small>" : "") + "</td>";
  };
  const share = (t) => (t.sent ? Math.round((t.steps[0].sent / t.sent) * 100) + "%" : "\u2014");
  const head = "<thead><tr><th>Campaign</th><th>Steps set</th><th>Leads left</th>" + idx.map((i) => "<th>Step " + (i + 1) + " sent</th>").join("") +
    "<th>Total sent</th><th>Step 1 share</th></tr></thead>";
  const row = (r) => '<tr data-campaign="' + esc(r.campaign_id) + '"><td><b>' + esc(r.name) + '</b> <small class="rp-flat">' + esc(RP_STEP_STATUS[String(r.status)] || "") +
    (r.error ? " \u00b7 not read (" + esc(r.error) + ")" : "") + "</small></td>" +
    '<td class="rp-num">' + esc(r.steps_configured === null || r.steps_configured === undefined ? "\u2014" : String(r.steps_configured)) + "</td>" +
    '<td class="rp-num">' + esc(left(r.leads_left, r.leads_left_capped)) + "</td>" + r.steps.map((s) => cell(s, r.steps_configured)).join("") +
    '<td class="rp-num"><b>' + esc(nfmt(r.sent)) + '</b></td><td class="rp-num">' + esc(share(r)) + "</td></tr>";
  const tot = (label, t) => '<tr class="rp-total" data-total="' + esc(label) + '"><td><b>' + esc(label) + '</b> <small class="rp-flat">' + esc(String(t.campaigns)) + " campaigns</small></td><td></td>" +
    '<td class="rp-num"><b>' + esc(left(t.leads_left, t.leads_left_capped)) + "</b></td>" + t.steps.map((s) => cell(s, null)).join("") +
    '<td class="rp-num"><b>' + esc(nfmt(t.sent)) + '</b></td><td class="rp-num">' + esc(share(t)) + "</td></tr>";
  const body = (d.totals.by_brand || []).map((b) => d.rows.filter((r) => r.brand === b.brand).map(row).join("") + tot(b.brand + " total", b)).join("") + tot("All brands", d.totals.all);
  const all = d.totals.all;
  const stat = (v, label) => '<div class="ae-stat"><b>' + esc(v) + "</b><span>" + esc(label) + "</span></div>";
  const kpis = '<div class="ae-stats rp-trend-kpis">' + stat(nfmt(all.sent), "emails sent") + stat(nfmt(all.steps[0].sent), "step 1 sent") +
    stat(nfmt(all.sent - all.steps[0].sent), "follow-ups sent") + stat(left(all.leads_left, all.leads_left_capped), "leads left") + "</div>";
  const seg = '<div class="seg" role="group" aria-label="Window">' + RP_STEP_DAYS.map((x) =>
    '<button type="button" class="seg-btn rp-stepdays" data-days="' + x + '" aria-pressed="' + (d.days === x) + '">' + (x === 1 ? "Today" : "Last " + x + " days") + "</button>").join("") + "</div>";
  return '<div class="rp-filter">' + seg + '<span class="panel-note">' + esc(d.from) + " \u2192 " + esc(d.to) + " UTC \u00b7 read from Instantly " + esc(d.generated_at || "") +
    (d.stale ? " \u00b7 Instantly could not be read just now, showing the last good answer" : "") + "</span></div>" + kpis +
    (d.rows.length ? '<div class="mh-table-scroll"><table class="tbl rp-table rp-steps">' + head + "<tbody>" + body + "</tbody></table></div>" : '<p class="panel-note">No sending campaigns found.</p>') +
    '<p class="panel-note">NEW and LEGACY campaigns that can send, in the Westpeak and PelicanIQ workspaces. Sent = emails per sequence step in the window; repl. = unique replies to that step. ' +
    "Steps set = steps in the campaign sequence; a dash marks a step the campaign does not have. Leads left = not yet contacted, from the hourly campaign sync (a + means at least that many). Refreshes at most every 30 minutes.</p>";
}

/** Cold Calling tab (2026-11-13): Rue's weekly table, Mon-Fri + Total, from
 *  /api/reports/cold-calling-week. Week buttons reuse the funnel's fn-week binding.
 *  Dial rows have no data source: drawn as a dash with a note. */
function phwRender(d) {
  const dn = ["Mon", "Tue", "Wed", "Thu", "Fri"];
  const head = "<tr><th></th>" + d.days.map((x, i) => "<th>" + esc(dn[i] + " " + x.slice(5)) + "</th>").join("") + "<th>Total</th></tr>";
  const row = (r) => '<tr class="' + (r.brand === "total" ? "rp-total" : "") + '" data-row="' + esc(r.label) + '"><td><b>' + esc(r.label) + "</b></td>" +
    r.days.map((n) => '<td class="rp-num">' + esc(nfmt(Number(n) || 0)) + "</td>").join("") + '<td class="rp-num"><b>' + esc(nfmt(Number(r.total) || 0)) + "</b></td></tr>";
  const dv = (v, f) => (v === null || v === undefined ? "\u2014" : f === "pct" ? Number(v).toFixed(1) + "%" : f === "ratio" ? Number(v).toFixed(1) : nfmt(Number(v)));
  const dr = (r) => '<tr class="phw-dial" data-row="' + esc(r.label) + '"><td><b>' + esc(r.label) + "</b></td>" +
    r.days.map((v) => '<td class="rp-num">' + esc(dv(v, r.fmt)) + "</td>").join("") + '<td class="rp-num"><b>' + esc(dv(r.total, r.fmt)) + "</b></td></tr>";
  const dd = d.dials || {};
  const dials = (dd.rows || []).map(dr).join("");
  const dnote = dd.available ? "Dialer data updated " + esc(dd.updated_at || "") + "." : "Dial rows: dial counts not available.";
  const nav = '<div class="fn-nav"><button type="button" class="btn-ghost fn-week" data-week="' + esc(d.prev_week) + '">‹ Prev week</button>' +
    "<b> Week of " + esc(d.week) + " </b>" +
    '<button type="button" class="btn-ghost fn-week" data-week="' + esc(d.next_week) + '">Next week ›</button></div>';
  return '<div class="panel phw">' + nav + '<table class="tbl rp-table phw-table">' + head + d.rows.map(row).join("") + dials + "</table>" +
    '<p class="fn-sub">Deals with Deal Source = Cold Calling Campaign in pipelines Westpeak (12), PelicanIQ (59), Inlume (37). Booked/Held = Pacific day the deal first entered Demo Booked/Demo Held this week (once per deal per week). ' +
    "The 2026-11-09 pipeline consolidation moves are excluded. " + dnote +
    (d.complete ? " Synced " + esc(d.completed_at || "") + " (refreshes from Pipedrive at most every 15 min)." :
      " <b>Syncing from Pipedrive\u2026 " + (d.scanning_pipeline ? "listing pipeline " + esc(String(d.scanning_pipeline)) : esc(String(d.pending || 0)) + " deals left") + "</b>") +
    (d.skipped && d.skipped !== "future_week" ? " Sync paused: " + esc(d.skipped) + "." : "") + (d.last_error ? " Last error: " + esc(d.last_error) + "." : "") + "</p></div>";
}

/** /reports (admin; the router draws viewForbidden for members). */
function viewReports() {
  const remount = state.mounted !== "reports" || !$("#rp-root");
  state.mounted = "reports";
  const q = rpParse(window.location.search);
  rpUi.tab = q.tab; rpUi.day = q.day; rpUi.grain = q.grain; rpUi.days = q.days;
  if (remount) {
    rpUi.slack = null; rpUi.co = "total";
    renderShell("reports", '<div id="rp-root">' + rpHead(rpUi.tab) + '<div id="rp-body"></div></div>');
    const root = $("#rp-root");
    if (root) {
      rpBind(root);
      // Full Funnel tab (public/funnel.js): week buttons move the day picker.
      // Demos over time tab (public/demotrend.js): its own controls reload.
      dtBind(root, rpLoad);
      fnBind(root, rpLoad, (w) => { rpUi.day = w; rpPush(); const el = $(".rp-day"); if (el) el.value = w; rpLoad(); });
    }
  }
  for (const b of document.querySelectorAll(".rp-tab")) {
    const on = b.getAttribute("data-tab") === rpUi.tab;
    b.setAttribute("aria-selected", String(on)); b.setAttribute("aria-pressed", String(on));
  }
  const day = $(".rp-day");
  if (day) day.value = rpUi.day || "";
  rpLoad();
}
