/* Reports > Demos over time (2026-11-10). Pipedrive VIP DEMO activities per
 * day / week / month, Total vs Cold Emailing vs Cold Calling. The server
 * (src/demotrend.ts, src/democore.ts) computes every count; this file only
 * draws them. Every server string goes through esc(). Loading this file only
 * declares names; reports.js calls dtPath(), dtRender() and dtBind(). */
"use strict";

const DT_SERIES = [
  ["total", "Total", "var(--ink)"],
  ["cold_email", "Cold Emailing", "#2f6fed"],
  ["cold_call", "Cold Calling", "#d9622b"],
  ["won", "Won", "#1f9d55"],
];

/** A series' value in a bucket. Won = won deals minus the sources whose line
 *  is hidden (Cold Emailing / Cold Calling legend toggles filter it too). */
function dtVal(p, k) {
  if (k !== "won") return Number(p[k]) || 0;
  let v = Number(p.won_total) || 0;
  if (dtUi.hidden.cold_email) v -= Number(p.won_cold_email) || 0;
  if (dtUi.hidden.cold_call) v -= Number(p.won_cold_call) || 0;
  return v;
}
const DT_RANGES = [["30d", "30 days", 29], ["90d", "90 days", 89], ["6m", "6 months", 182], ["12m", "12 months", 364], ["all", "All", null]];
const DT_DEFAULT_RANGE = { day: "30d", week: "6m", month: "all" };
const DT_FIRST = "2025-01-01";
const dtUi = { grain: "week", range: "6m", metric: "booked", hidden: {}, data: null };

function dtAddDays(ymd, n) {
  const p = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return t.toISOString().slice(0, 10);
}

/** Today in PT (the server's day), as YYYY-MM-DD. */
function dtToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function dtPath() {
  const to = dtToday();
  const r = DT_RANGES.find((x) => x[0] === dtUi.range) || DT_RANGES[2];
  let from = r[2] === null ? DT_FIRST : dtAddDays(to, -r[2]);
  // Day grain is capped server-side at 800 days.
  if (dtUi.grain === "day" && from < dtAddDays(to, -799)) from = dtAddDays(to, -799);
  if (from < DT_FIRST) from = DT_FIRST;
  return "/api/reports/demos-trend?grain=" + dtUi.grain + "&metric=" + dtUi.metric + "&from=" + from + "&to=" + to;
}

const DT_MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function dtLabel(start, grain, long) {
  const p = start.split("-").map(Number);
  if (grain === "month") return DT_MON[p[1] - 1] + (long ? " " + p[0] : " ’" + String(p[0]).slice(2));
  const s = DT_MON[p[1] - 1] + " " + p[2];
  return grain === "week" && long ? "Week of " + s + ", " + p[0] : long ? s + ", " + p[0] : s;
}

function dtSeg(cls, attr, items, cur, label) {
  return '<div class="seg ' + cls + '" role="group" aria-label="' + esc(label) + '">' + items.map((x) =>
    '<button type="button" class="seg-btn ' + cls + '-btn" data-' + attr + '="' + esc(x[0]) + '" aria-pressed="' + (x[0] === cur) + '">' + esc(x[1]) + "</button>").join("") + "</div>";
}

function dtBanner(s) {
  if (!s) return "";
  if (s.available === false) return '<div class="panel dt-banner" data-state="unavailable"><b>Not set up yet.</b> The Pipedrive demo sync has no data yet (migration pending).</div>';
  if (s.complete) return "";
  const parts = [];
  if (!s.backfill_done) parts.push("loading history from Pipedrive" + (s.backfill_month ? " (due month " + esc(s.backfill_month) + ")" : ""));
  if (s.won_available === false) parts.push("won deals not set up yet");
  else if (s.won_available && !s.won_backfill_done) parts.push("loading won deals from Pipedrive (" + esc(nfmt(s.won_deals || 0)) + " so far)");
  if (s.unresolved) parts.push(esc(nfmt(s.unresolved)) + " demos still being matched to their pipeline (counted in Total and Other for now)");
  return '<div class="panel dt-banner" data-state="backfilling"><b>Backfilling.</b> ' + parts.join("; ") + ". " + esc(nfmt(s.activities || 0)) +
    " VIP DEMO activities loaded so far; numbers will settle once it finishes.</div>";
}

/** The line chart. Hover a column for the tooltip; partial periods are hollow dots. */
function dtChart(d) {
  const b = d.buckets || [];
  const series = DT_SERIES.filter((s) => !dtUi.hidden[s[0]]);
  const W = 960, H = 300, L = 48, R = 16, T = 16, B = 30;
  const max = Math.max(4, ...series.flatMap((s) => b.map((x) => dtVal(x, s[0]))));
  // Nice ticks: a 1/2/5 x 10^k step, about four intervals.
  const rough = max / 4, mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const n = rough / mag;
  const step = Math.max(1, (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag);
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + (b.length < 2 ? (W - L - R) / 2 : (i * (W - L - R)) / (b.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const levels = [];
  for (let v = 0; v <= top + 1e-9; v += step) levels.push(v);
  const grid = levels.map((v) => '<line class="rp-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
    '<text class="rp-axis" x="' + (L - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + esc(nfmt(v)) + "</text>").join("");
  const every = Math.max(1, Math.ceil(b.length / 9));
  const tickAt = (i) => i === b.length - 1 || (i % every === 0 && b.length - 1 - i >= every / 2);
  const ticks = b.map((p, i) => tickAt(i)
    ? '<text class="rp-axis" x="' + x(i) + '" y="' + (H - 9) + '" text-anchor="' + (i === 0 && b.length > 1 ? "start" : i === b.length - 1 && b.length > 1 ? "end" : "middle") + '">' + esc(dtLabel(p.start, d.grain, false)) + "</text>" : "").join("");
  const lines = series.map((s) => {
    const path = b.map((p, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(dtVal(p, s[0])).toFixed(1)).join("");
    const dots = b.length <= 120 && s[0] !== "won" ? b.map((p, i) => '<circle r="3" class="dt-dot' + (p.partial ? " dt-partial" : "") + '" style="stroke:' + s[2] + ";fill:" + (p.partial ? "var(--surface)" : s[2]) +
      '" cx="' + x(i).toFixed(1) + '" cy="' + y(dtVal(p, s[0])).toFixed(1) + '"/>').join("") : "";
    return '<g class="dt-series" data-series="' + s[0] + '"><path class="rp-line dt-line dt-line-' + s[0] + '" style="stroke:' + s[2] + (s[0] === "won" ? ";stroke-dasharray:6 4" : "") + '" d="' + path + '"/>' + dots + "</g>";
  }).join("");
  const colW = b.length < 2 ? W - L - R : (W - L - R) / (b.length - 1);
  const cols = b.map((p, i) => '<rect class="dt-col" data-i="' + i + '" x="' + (x(i) - colW / 2).toFixed(1) + '" y="' + T + '" width="' + colW.toFixed(1) + '" height="' + (H - T - B) + '">' +
    "<title>" + esc(dtLabel(p.start, d.grain, true) + " · Total " + p.total + " · Cold Emailing " + p.cold_email + " · Cold Calling " + p.cold_call + " · Other " + p.other) + "</title></rect>").join("");
  const legend = '<div class="dt-legend" role="group" aria-label="Series">' + DT_SERIES.map((s) =>
    '<button type="button" class="dt-leg" data-series="' + s[0] + '" aria-pressed="' + !dtUi.hidden[s[0]] + '"><i class="dt-key-' + s[0] + '" style="background:' + s[2] + '"></i>' + esc(s[1]) + "</button>").join("") + "</div>";
  return '<figure class="panel rp-chart dt-chart"><figcaption>Demos ' + (d.metric === "held" ? "held" : "booked") + " per " + esc(d.grain) + "</figcaption>" + legend +
    '<div class="dt-plot"><svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Demos over time">' + grid + ticks + lines +
    '<line class="dt-cursor" x1="0" x2="0" y1="' + T + '" y2="' + (H - B) + '" visibility="hidden"/>' + cols + '</svg><div class="dt-tip" hidden></div></div></figure>';
}

function dtRender(d) {
  dtUi.data = d;
  const t = d.totals || {};
  const stat = (n, label) => '<div class="ae-stat"><b>' + esc(nfmt(Number(n) || 0)) + "</b><span>" + esc(label) + "</span></div>";
  const controls = '<div class="rp-filter dt-controls">' +
    dtSeg("dt-grain", "grain", [["day", "Day"], ["week", "Week"], ["month", "Month"]], dtUi.grain, "Group by") +
    dtSeg("dt-range", "range", DT_RANGES.map((r) => [r[0], r[1]]), dtUi.range, "Range") +
    dtSeg("dt-metric", "metric", [["booked", "Booked"], ["held", "Held"]], dtUi.metric, "Metric") + "</div>";
  const head = '<section class="mh-fleet ae-team rp-banner" aria-label="Demos over time"><div class="mh-fleet-main"><div class="mh-fleet-label">DEMOS ' +
    (d.metric === "held" ? "HELD" : "BOOKED") + " · " + esc(d.from) + " – " + esc(d.to) + ' (PT)</div><div class="ae-stats">' +
    stat(t.total, "total") + stat(t.cold_email, "cold emailing") + stat(t.cold_call, "Cold Calling") + stat(t.other, "other") +
    stat(t.won_total, "won deals") + "</div></div></section>";
  const note = '<p class="panel-note dt-note">Source: Pipedrive VIP DEMO activities. ' + (d.metric === "held"
    ? "Held = marked done, on the demo’s day." : "Booked = the day the activity was created.") +
    " Cancelled Calendly bookings are excluded. Cold Calling = pipelines 72/75; Cold Emailing = Westpeak/CloudPeak (12, 78, 79), PelicanIQ (59), Inlume (37); " +
    "Other = demos on any other pipeline, counted in Total only. Won (dashed) = Pipedrive deals by won date, same split; hiding Cold Emailing or Cold Calling removes them from Won too. Weeks start Sunday; the last period may still be in progress (hollow dots).</p>";
  const rows = (d.buckets || []).slice().reverse().map((p) => '<tr><td>' + esc(dtLabel(p.start, d.grain, true)) + (p.partial ? ' <span class="rp-partial">partial</span>' : "") +
    "</td><td>" + esc(nfmt(p.cold_email)) + "</td><td>" + esc(nfmt(p.cold_call)) + "</td><td>" + esc(nfmt(p.other)) + "</td><td><b>" + esc(nfmt(p.total)) + "</b></td>" +
    "<td>" + esc(nfmt(p.won_cold_email || 0)) + "</td><td>" + esc(nfmt(p.won_cold_call || 0)) + "</td><td>" + esc(nfmt(p.won_other || 0)) + '</td><td class="dt-won-total"><b>' + esc(nfmt(p.won_total || 0)) + "</b></td></tr>").join("");
  const table = '<details class="rp-tableview"><summary>Table view</summary><div class="mh-table-scroll"><table class="tbl rp-table dt-table"><thead><tr><th>Period</th>' +
    "<th>Cold Emailing</th><th>Cold Calling</th><th>Other</th><th>Total</th><th>Won · CE</th><th>Won · CC</th><th>Won · other</th><th>Won total</th></tr></thead><tbody>" + rows + "</tbody></table></div></details>";
  return '<div class="dt-root">' + controls + dtBanner(d.sync) + head + dtChart(d) + note + table + "</div>";
}

function dtBind(root, reload) {
  root.addEventListener("click", (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.classList.contains("dt-grain-btn")) { dtUi.grain = t.getAttribute("data-grain"); dtUi.range = DT_DEFAULT_RANGE[dtUi.grain]; return reload(); }
    if (t.classList.contains("dt-range-btn")) { dtUi.range = t.getAttribute("data-range"); return reload(); }
    if (t.classList.contains("dt-metric-btn")) { dtUi.metric = t.getAttribute("data-metric"); return reload(); }
    if (t.classList.contains("dt-leg")) {
      const k = t.getAttribute("data-series");
      const shown = DT_SERIES.filter((s) => !dtUi.hidden[s[0]]).length;
      if (!dtUi.hidden[k] && shown === 1) return; // keep one line on screen
      dtUi.hidden[k] = !dtUi.hidden[k];
      const fig = $(".dt-chart");
      if (fig && dtUi.data) fig.outerHTML = dtChart(dtUi.data);
    }
  });
  root.addEventListener("mousemove", (e) => {
    const col = e.target.closest ? e.target.closest(".dt-col") : null;
    const tip = $(".dt-tip"), cur = $(".dt-cursor");
    if (!tip || !cur) return;
    if (!col || !dtUi.data) { tip.hidden = true; cur.setAttribute("visibility", "hidden"); return; }
    const p = (dtUi.data.buckets || [])[Number(col.getAttribute("data-i"))];
    if (!p) return;
    const cx = Number(col.getAttribute("x")) + Number(col.getAttribute("width")) / 2;
    cur.setAttribute("x1", String(cx)); cur.setAttribute("x2", String(cx)); cur.setAttribute("visibility", "visible");
    tip.innerHTML = "<b>" + esc(dtLabel(p.start, dtUi.data.grain, true)) + (p.partial ? " (partial)" : "") + "</b>" + DT_SERIES.map((s) =>
      '<span><i style="background:' + s[2] + '"></i>' + esc(s[1]) + " <b>" + esc(nfmt(dtVal(p, s[0]))) + "</b></span>").join("") +
      '<span class="rp-flat">Other ' + esc(nfmt(p.other)) + " \u00b7 won: CE " + esc(nfmt(p.won_cold_email || 0)) + ", CC " + esc(nfmt(p.won_cold_call || 0)) +
      ", other " + esc(nfmt(p.won_other || 0)) + "</span>";
    tip.hidden = false;
    const box = col.closest(".dt-plot").getBoundingClientRect();
    const left = e.clientX - box.left + 14;
    tip.style.left = Math.min(left, box.width - 190) + "px";
    tip.style.top = Math.max(0, e.clientY - box.top - 20) + "px";
  });
  root.addEventListener("mouseleave", () => {
    const tip = $(".dt-tip"), cur = $(".dt-cursor");
    if (tip) tip.hidden = true;
    if (cur) cur.setAttribute("visibility", "hidden");
  });
}
