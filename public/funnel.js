/* Full Funnel Performance (/reports?tab=funnel, 2026-11-03): Rue's weekly
 * per-brand table (PelicanIQ, Westpeak/CloudPeak, Inlume). The server
 * (src/funnel.ts, src/funnelroutes.ts) computes every count, total and rate;
 * this file only draws them and sends overrides. Typing in a count cell
 * overrides it (PUT /api/reports/funnel/override); clearing it falls back to
 * the computed value. Overridden cells are tinted and say who/when. Every
 * server string goes through esc(). Loading this file only declares names. */
"use strict";

const FN_MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fnUi = { msg: null, mode: "week", month: null, from: null, to: null, cb: "all" };

/** Query for GET /api/reports/funnel (2026-11-27: week / month / custom). */
function fnQuery(day) {
  if (fnUi.mode === "month" && fnUi.month) return "?month=" + encodeURIComponent(fnUi.month);
  if (fnUi.mode === "custom" && fnUi.from && fnUi.to) return "?from=" + encodeURIComponent(fnUi.from) + "&to=" + encodeURIComponent(fnUi.to);
  return day ? "?week=" + encodeURIComponent(day) : "";
}
const fnToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const fnAdd = (ymd, n) => new Date(Date.parse(ymd + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
/** Column label: a day ("Nov 24") or a week bucket ("Nov 2 – 8"). */
function fnCol(c) {
  if (c.start === c.end) return fnDay(c.start);
  const a = fnDay(c.start), b = fnDay(c.end);
  return a.split(" ")[0] === b.split(" ")[0] ? a + " – " + b.split(" ")[1] : a + " – " + b;
}

/** "2026-10-26" -> "Oct 26". */
function fnDay(d) {
  const p = String(d || "").split("-").map(Number);
  return p.length === 3 ? FN_MON[p[1] - 1] + " " + p[2] : String(d || "");
}

/** 91870 -> "91,870" (Pedro 2026-11-27: humanize large numbers). */
const fnN = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? String(v ?? "") : Number(v).toLocaleString("en-US"));
/** An override cell's text back to a number string: "1,234" -> "1234". */
const fnRaw = (v) => String(v || "").replace(/[,\s]/g, "");
const fnPct = (pct) => (pct === null || pct === undefined ? "—" : String(pct) + "%");
/** A rate cell: percent, or a plain ratio ("Dials per Booking"). */
const fnRv = (r, v) => (r && r.fmt === "ratio" ? (v === null || v === undefined ? "—" : String(v)) : fnPct(v));
/** Page sections (2026-11-26): email, calling, then the combined result. */
const FN_SECTIONS = [["email", "Cold Emailing"], ["call", "Cold Calling (dialer)"], ["combined", "Combined result"]];

/** " fn-met" / " fn-miss" vs the rate target; "" when there is no target or no rate. */
const fnMet = (m) => (m === true ? " fn-met" : m === false ? " fn-miss" : "");

function fnCard(label, brand, r) {
  const tgt = r.target === null || r.target === undefined ? "" :
    '<div class="fn-kpi-t' + fnMet(r.met) + '">Target ' + esc(fnPct(r.target)) + (r.met === true ? " · met" : r.met === false ? " · below" : "") + "</div>";
  return '<div class="fn-kpi' + fnMet(r.met) + '"><div class="fn-kpi-l">' + esc(r.label) + '</div><div class="fn-kpi-v">' + esc(fnRv(r, r.total.pct)) +
    "</div>" + tgt + '<div class="fn-kpi-s">' + esc(label) + (fnUi.mode === "week" ? " week total · " : " range total · ") + esc(fnN(r.total.num)) + " / " + esc(fnN(r.total.den)) + "</div></div>";
}

function fnCell(b, row, c, day) {
  const o = c.override;
  const title = o ? "Override by " + (o.by || "?") + " at " + String(o.at || "").slice(0, 16).replace("T", " ") + "Z (computed " + c.auto + "). Clear to fall back."
    : "Computed. Type to override.";
  return '<td class="fn-num' + (o ? " fn-ovr" : "") + '"><input class="fn-cell" inputmode="numeric" aria-label="' +
    esc(b.label + " " + row.label + " " + fnDay(day)) + '" data-brand="' + esc(b.key) + '" data-metric="' + esc(row.metric) +
    '" data-day="' + esc(day) + '" data-auto="' + esc(String(c.auto)) + '" value="' + esc(fnN(c.value)) + '" title="' + esc(title) + '"></td>';
}

/** Weekly target bar + Store Leads / BuiltWith mix for one brand. */
function fnTarget(t) {
  if (!t) return "";
  const n = (v) => Number(v || 0).toLocaleString("en-US");
  const pct = Math.min(100, t.pct || 0), exp = t.target ? Math.min(100, (100 * t.expected_to_date) / t.target) : 0;
  const lvl = t.contacted >= t.target ? "ok" : t.on_pace ? "ok" : t.contacted >= 0.8 * t.expected_to_date ? "warn" : "bad";
  const pace = t.contacted >= t.target ? "Target met" : t.days_elapsed === 0 ? "Week not started"
    : (t.on_pace ? "On pace" : "Behind pace") + " · expected " + n(t.expected_to_date) + " by today" +
      (t.per_day_needed ? " · " + n(t.per_day_needed) + "/day needed to hit it" : "");
  const s = t.sources || {}, sl = s.storeleads || {}, bw = s.builtwith || {}, ot = s.other || {};
  const sh = (v) => (v === null || v === undefined ? "—" : v + "%");
  const shLvl = (v) => (v === null || v === undefined ? "" : v >= t.storeleads_target ? " fn-ok" : " fn-bad");
  const mix = '<div class="fn-mix"><span class="fn-mix-l">Lead source mix (target ' + esc(String(t.storeleads_target)) + '% Store Leads)</span>' +
    '<span class="fn-mix-c' + shLvl(t.storeleads_share_contacted) + '">Contacted: <b>' + esc(sh(t.storeleads_share_contacted)) + "</b> Store Leads · " +
    esc(n(sl.contacted)) + " SL / " + esc(n(bw.contacted)) + " BW" + (ot.contacted ? " / " + esc(n(ot.contacted)) + " other" : "") + "</span>" +
    '<span class="fn-mix-c' + shLvl(t.storeleads_share_added) + '">Added to campaigns: <b>' + esc(sh(t.storeleads_share_added)) + "</b> Store Leads · " +
    esc(n(sl.added)) + " SL / " + esc(n(bw.added)) + " BW" + (ot.added ? " / " + esc(n(ot.added)) + " other" : "") + "</span></div>";
  return '<div class="fn-target"><div class="fn-target-h"><span>' + (fnUi.mode === "week" ? "Weekly target" : "Target for this range (weekly target pro rata)") + ' · Leads contacted</span><b>' + esc(n(t.contacted)) + " / " +
    esc(n(t.target)) + " (" + esc(sh(t.pct)) + ")</b></div>" +
    '<div class="fn-bar"><div class="fn-bar-fill fn-' + lvl + '" style="width:' + pct.toFixed(1) + '%"></div>' +
    '<div class="fn-bar-exp" style="left:' + exp.toFixed(1) + '%" title="Expected by today"></div></div>' +
    '<div class="fn-target-s fn-' + lvl + '">' + esc(pace) + "</div>" + mix + "</div>";
}

function fnTable(b, days, t, cols) {
  const pd = new Set(fnUi.partial || []);
  const cs = cols || days.map((d) => ({ start: d, end: d }));
  const part = (c) => [...pd].some((d) => d >= c.start && d <= c.end);
  const head = "<tr><th>KPIs</th>" + cs.map((c) => "<th>" + esc(fnCol(c).toUpperCase()) + (part(c) ? '<br><span class="rp-partial">PARTIAL</span>' : "") + "</th>").join("") +
    '<th class="fn-tot">TOTAL' + (pd.size ? '<br><span class="rp-partial">incl. partial</span>' : "") + "</th></tr>";
  // A derived row (Demos Booked (total) = Cold Emailing + Cold Calling) is
  // read-only: plain numbers, no input, never an override.
  const countRow = (r) => '<tr data-metric="' + esc(r.metric) + '"' + (r.metric === "booked" ? ' class="fn-derived"' : "") +
    '><th scope="row">' + esc(r.label) + "</th>" +
    r.cells.map((c, i) => (r.overridable === false ? '<td class="fn-num" title="' + (b.key === "all" ? "Sum of the three brands (edit a brand table)" : "Sum of the two booked rows (not editable)") + '">' + esc(fnN(c.value)) + "</td>"
      : fnCell(b, r, c, days[i]))).join("") + '<td class="fn-tot">' + esc(fnN(r.total)) + "</td></tr>";
  const rateRow = (r) => '<tr class="fn-rate" data-rate="' + esc(r.key) + '"><th scope="row">' + esc(r.label) +
    (r.target === null || r.target === undefined ? "" : ' <span class="fn-rate-t">target ' + esc(fnPct(r.target)) + "</span>") + "</th>" +
    r.cells.map((c) => '<td title="' + esc(fnN(c.num) + " / " + fnN(c.den)) + '">' + esc(fnRv(r, c.pct)) + "</td>").join("") +
    '<td class="fn-tot' + fnMet(r.met) + '">' + esc(fnRv(r, r.total.pct)) + "</td></tr>";
  const body = FN_SECTIONS.map(([k, l]) => '<tr class="fn-sec"><th colspan="' + (cs.length + 2) + '">' + esc(l) + "</th></tr>" +
    b.rows.filter((r) => (r.section || "email") === k).map(countRow).join("") +
    b.rates.filter((r) => (r.section || "email") === k).map(rateRow).join("")).join("");
  const kpis = FN_SECTIONS.map(([k, l]) => {
    const rs = b.rates.filter((r) => (r.section || "email") === k);
    return rs.length ? '<div class="fn-kpi-sec">' + esc(l) + '</div><div class="fn-kpis">' + rs.map((r) => fnCard(b.label, b.key, r)).join("") + "</div>" : "";
  }).join("");
  return '<section class="fn-brand" data-brand="' + esc(b.key) + '"><h2 class="fn-title">Full Funnel Performance - ' + esc(b.label) + "</h2>" +
    '<p class="fn-sub">' + (b.key === "all" ? "Westpeak/CloudPeak + PelicanIQ + Inlume added up (overrides included). Read-only: edit a brand table below." :
      fnUi.mode === "week" ? "Columns = Sun–Sat of the selected week, then Total. Type in a count cell to override it; clear it to fall back to the computed value."
        : "Columns = Sun–Sat weeks inside the range, then Total. Read-only here: switch to Week view to override a day.") + "</p>" +
    fnTarget(t) + kpis +
    '<div class="fn-wrap"><table class="fn-table"><thead>' + head + "</thead><tbody>" + body + "</tbody></table></div></section>";
}

function fnLog(log) {
  if (!log || !log.length) return "";
  const v = (x) => (x === null || x === undefined ? "computed" : String(x));
  return '<details class="fn-log"><summary>Override history (' + log.length + ")</summary><ul>" + log.map((l) =>
    "<li>" + esc(String(l.at).slice(0, 16).replace("T", " ")) + "Z · " + esc(l.user_email) + " · " + esc(l.brand) + " " +
    esc(l.metric) + " " + esc(fnDay(l.day)) + ": " + esc(v(l.old_value)) + " → " + esc(v(l.new_value)) + "</li>").join("") + "</ul></details>";
}

function fnSync(s) {
  if (!s) return "Pipedrive (Booked / Held / Won): not synced yet.";
  const bits = ["Pipedrive (Booked / Held / Won) synced " + String(s.at || "").slice(0, 16).replace("T", " ") + "Z"];
  if (s.won && s.won !== "ok") bits.push("won: " + s.won);
  if (s.held && s.held !== "ok") bits.push("held: " + s.held);
  if (s.held_complete === false) bits.push("held still filling in");
  const bk = s.booked || {};
  Object.keys(bk).forEach((k) => { if (bk[k] && bk[k].status !== "ok") bits.push("booked " + k + ": " + bk[k].status); });
  if (s.booked_complete === false) bits.push("booked still filling in");
  return bits.join(" · ");
}

/** Rollup weekly target = the three brands' targets added up (Toby 2026-11-27). */
function fnRollupTarget(ts) {
  if (!ts || !ts.length) return null;
  const sum = (f) => ts.reduce((n, t) => n + Number(f(t) || 0), 0);
  const src = (k, m) => sum((t) => t.sources && t.sources[k] && t.sources[k][m]);
  const sources = {};
  ["storeleads", "builtwith", "other"].forEach((k) => { sources[k] = { added: src(k, "added"), contacted: src(k, "contacted") }; });
  const share = (m) => { const all = sources.storeleads[m] + sources.builtwith[m] + sources.other[m]; return all ? Math.round((sources.storeleads[m] / all) * 1000) / 10 : null; };
  const target = sum((t) => t.target), contacted = sum((t) => t.contacted), expected = sum((t) => t.expected_to_date);
  return { key: "all", target, contacted, pct: target ? Math.round((contacted / target) * 1000) / 10 : null,
    days_elapsed: ts[0].days_elapsed, expected_to_date: expected, on_pace: contacted >= expected, per_day_needed: sum((t) => t.per_day_needed),
    sources, storeleads_share_added: share("added"), storeleads_share_contacted: share("contacted"), storeleads_target: ts[0].storeleads_target };
}

/** Charts (2026-11-27): daily series of the selected range for the rollup or
 *  one brand. Colours follow the app's Demos-over-time chart: blue = Cold
 *  Emailing, orange = Cold Calling, green dashed = Won; neutral ink = totals. */
const FN_C = { email: "#2f6fed", call: "#d9622b", won: "#1f9d55", ink: "var(--ink)" };
function fnSeries(t, metric) {
  const r = t && (t.rows || []).find((x) => x.metric === metric);
  return r ? r.cells.map((c) => c.value) : [];
}
function fnPlot(title, days, series, kind) {
  const W = 460, H = 210, L = 44, R = 10, T = 12, B = 26, n = days.length;
  const stackTop = days.map((_, i) => series.reduce((a, s) => a + (s.vals[i] || 0), 0));
  const max = Math.max(1, ...(kind === "stack" ? stackTop : series.flatMap((s) => s.vals)));
  const rough = max / 4, mag = Math.pow(10, Math.floor(Math.log10(rough || 1))), q = rough / mag;
  const step = Math.max(1, (q <= 1 ? 1 : q <= 2 ? 2 : q <= 5 ? 5 : 10) * mag), top = Math.ceil(max / step) * step;
  const bw = (W - L - R) / Math.max(1, n), x = (i) => L + bw * i + bw / 2, y = (v) => T + (H - T - B) * (1 - v / top);
  let grid = "";
  for (let v = 0; v <= top + 1e-9; v += step) grid += '<line class="rp-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/><text class="rp-axis" x="' + (L - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + esc(fnN(v)) + "</text>";
  const every = Math.max(1, Math.ceil(n / 7));
  const ticks = days.map((d, i) => (i % every === 0 || i === n - 1) && !(i !== n - 1 && n - 1 - i < every / 2)
    ? '<text class="rp-axis" x="' + x(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fnDay(d)) + "</text>" : "").join("");
  const gap = n > 40 ? 1 : 2, w = Math.max(1, bw - gap * 2);
  let marks = "";
  if (kind === "line") {
    marks = series.map((s) => '<path fill="none" stroke-width="2" stroke-linejoin="round" style="stroke:' + s.color + (s.dash ? ";stroke-dasharray:6 4" : "") + '" d="' +
      s.vals.map((v, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1)).join("") + '"/>' +
      (n <= 45 ? s.vals.map((v, i) => '<circle r="3" style="fill:' + s.color + '" cx="' + x(i).toFixed(1) + '" cy="' + y(v).toFixed(1) + '"/>').join("") : "")).join("");
  } else {
    marks = days.map((_, i) => {
      let base = 0;
      return series.map((s) => {
        const v = s.vals[i] || 0;
        if (!v) return "";
        const y0 = y(base), y1 = y(base + v); base += v;
        return '<rect rx="2" style="fill:' + s.color + '" x="' + (x(i) - w / 2).toFixed(1) + '" y="' + (y1 + (base > v ? 1 : 0)).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + Math.max(0.5, y0 - y1 - (base > v ? 1 : 0)).toFixed(1) + '"/>';
      }).join("");
    }).join("");
  }
  const hits = days.map((d, i) => '<rect class="dt-col" x="' + (L + bw * i).toFixed(1) + '" y="' + T + '" width="' + bw.toFixed(1) + '" height="' + (H - T - B) + '"><title>' +
    esc(fnDay(d) + " \u00b7 " + series.map((s) => s.label + " " + fnN(s.vals[i] || 0)).join(" \u00b7 ")) + "</title></rect>").join("");
  const legend = series.length > 1 ? '<div class="dt-legend">' + series.map((s) => '<span class="dt-leg"><i style="background:' + s.color + '"></i>' + esc(s.label) + "</span>").join("") + "</div>" : "";
  const total = series.reduce((a, s) => a + s.vals.reduce((x2, v) => x2 + v, 0), 0);
  return '<figure class="panel rp-chart fn-chart"><figcaption>' + esc(title) + ' <span class="fn-chart-tot">' + esc(fnN(total)) + " total</span></figcaption>" + legend +
    '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(title) + '">' + grid + ticks + marks + hits + "</svg></figure>";
}
function fnCharts(d) {
  const daily = d.daily || { rollup: d.rollup, brands: d.brands };
  const opts = [["all", "All brands"]].concat((daily.brands || []).map((b) => [b.key, b.label]));
  if (!opts.some((o) => o[0] === fnUi.cb)) fnUi.cb = "all";
  const t = fnUi.cb === "all" ? daily.rollup : (daily.brands || []).find((b) => b.key === fnUi.cb);
  const days = d.days || [];
  const pick = '<div class="fn-modes" role="group" aria-label="Chart brand">' + opts.map(([k, l]) =>
    '<button type="button" class="fn-pill fn-cb" data-cb="' + esc(k) + '" aria-pressed="' + (fnUi.cb === k) + '">' + esc(l) + "</button>").join("") + "</div>";
  return '<section class="fn-charts" aria-label="Charts"><div class="fn-charts-h"><h2 class="fn-title">Daily trend</h2>' + pick + '</div><div class="fn-charts-grid">' +
    fnPlot("Leads contacted per day", days, [{ label: "Leads contacted", color: FN_C.email, vals: fnSeries(t, "contacted") }], "bar") +
    fnPlot("Demos booked per day", days, [{ label: "Cold Emailing", color: FN_C.email, vals: fnSeries(t, "booked_email") }, { label: "Cold Calling", color: FN_C.call, vals: fnSeries(t, "booked_call") }], "stack") +
    fnPlot("Demos held & won per day", days, [{ label: "Held", color: FN_C.ink, vals: fnSeries(t, "held") }, { label: "Won", color: FN_C.won, vals: fnSeries(t, "won"), dash: true }], "line") +
    "</div></section>";
}

/** The whole Funnel tab body for one GET /api/reports/funnel answer. */
function fnRender(d) {
  const days = d.days || [];
  fnUi.partial = d.partial_days || [];
  const mode = d.mode || "week";
  fnUi.mode = mode;
  if (mode === "month") fnUi.month = String(d.from || "").slice(0, 7);
  if (mode === "custom") { fnUi.from = d.from; fnUi.to = d.to; }
  const seg = '<div class="fn-modes" role="group" aria-label="Range">' + [["week", "Week"], ["month", "Month"], ["custom", "Custom"]].map(([k, l]) =>
    '<button type="button" class="fn-pill fn-mode" data-mode="' + k + '" aria-pressed="' + (mode === k) + '">' + l + "</button>").join("") + "</div>";
  const custom = mode === "custom" ? '<span class="fn-custom"><input type="date" class="fn-from" aria-label="From" value="' + esc(d.from) + '"> \u2013 ' +
    '<input type="date" class="fn-to" aria-label="To" value="' + esc(d.to) + '"> <button type="button" class="btn-ghost fn-apply">Apply</button></span>' : "";
  const MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const label = mode === "month" ? MON[Number(String(d.from).slice(5, 7)) - 1] + " " + String(d.from).slice(0, 4)
    : (mode === "week" ? "Week of " : "") + fnDay(days[0]) + " \u2013 " + fnDay(days[days.length - 1]) + (mode === "custom" ? " (" + days.length + " days)" : "");
  const unit = mode === "month" ? "month" : mode === "week" ? "week" : "range";
  const go = (dir, q) => mode === "week"
    ? '<button type="button" class="btn-ghost fn-week" data-week="' + esc(q.week) + '">' + (dir < 0 ? "\u2039 Prev " + unit : "Next " + unit + " \u203a") + "</button>"
    : '<button type="button" class="btn-ghost fn-go" data-q="' + esc(JSON.stringify(q)) + '">' + (dir < 0 ? "\u2039 Prev " + unit : "Next " + unit + " \u203a") + "</button>";
  const nav = '<div class="fn-nav">' + seg + go(-1, d.prev || { week: d.prev_week }) + '<strong class="fn-range">' + esc(label) + "</strong>" +
    go(1, d.next || { week: d.next_week }) + custom + '<button type="button" class="btn-ghost fn-sync">Sync Pipedrive now</button></div>';
  const msg = fnUi.msg ? '<p class="fn-msg" role="status">' + esc(fnUi.msg) + "</p>" : "";
  const src = '<p class="fn-src">Sources: Leads Contacted / Replies / Positive (New Positives, unique) = daily report from BigQuery (UTC days). ' +
    "Demos Booked = Pipedrive, Rue's saved \u201cA Demo Booked <brand>\u201d filters run for each single day (her stage + Deal Source), " +
    "exactly the deals the filter returns for that day, split by Deal Source (Cold Emailing / Cold Calling Campaign); days are calendar days in the Pipedrive sync user's timezone (" + esc((d.pd_sync && d.pd_sync.booked_tz) || "America/Sao_Paulo") + "), which is how Pipedrive dates the filter; " +
    "the total is the sum of the two rows and is not editable. " +
    "Demos Held = Pipedrive VIP DEMO marked done (cancels excluded, PT). Won = Pipedrive won deals (PT). " +
    "Calls Dialed / Calls Connected = the dialer's daily counts, PT days, pushed every 15 min; connected = routed / scheduled / call back / do not contact with a call over 5s. " +
    "Book Rate \u2014 Cold Emailing = email bookings / positives; Book Rate \u2014 Cold Calling = call bookings / connected calls; Dials per Booking = dials / call bookings. " +
    "Weekly targets (Sun–Sat): Westpeak/CloudPeak 100k, Inlume 72k, PelicanIQ 80k leads contacted; 60% Store Leads for every brand. " +
    "Rate targets (every brand, week total): Positive Rate 0.8% of leads contacted, Book Rate (Cold Emailing) 30% of positives, Held Rate 55% of booked, Won Rate 18% of held. " +
    "PARTIAL = the current day so far (live from Instantly, refreshed hourly; final numbers replace it the next morning). " +
    "Lead source mix = leadgen host ledger of the NEW campaigns (first email / first added, PT days). " + esc(fnSync(d.pd_sync)) + " \u00b7 Dialer last push " + esc(d.dials_at ? String(d.dials_at).slice(0, 16).replace("T", " ") + "Z" : "never") + "</p>";
  fnUi.data = d;
  return '<div id="fn-root">' + nav + msg + fnCharts(d) + (d.rollup ? fnTable(d.rollup, days, fnRollupTarget(d.targets || []), d.columns) : "") +
    (d.brands || []).map((b) => fnTable(b, days, (d.targets || []).find((t) => t.key === b.key), d.columns)).join("") + src + fnLog(d.log) + "</div>";
}

/** Send one override. "" clears. Returns the server body. */
async function fnSave(input) {
  const raw = fnRaw(input.value);
  if (raw !== "" && !/^\d+$/.test(raw)) { fnUi.msg = "Whole numbers only."; return { ok: false, error: "invalid_value" }; }
  try {
    const res = await api("/api/reports/funnel/override", { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brand: input.dataset.brand, metric: input.dataset.metric, day: input.dataset.day, value: raw === "" ? null : Number(raw) }) });
    const body = await res.json().catch(() => ({ ok: false, error: "bad_response" }));
    fnUi.msg = body.ok ? (raw === "" ? "Override cleared." : "Override saved.") : "Save failed: " + (body.error || "error");
    return body;
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    fnUi.msg = "Save failed: network";
    return { ok: false, error: "network" };
  }
}

/** Wire the Funnel tab's controls on `root` (once). `reload()` re-reads the
 *  week; `goWeek(monday)` moves the picker. Enter commits a cell (blur ->
 *  change); a cell whose text is unchanged sends nothing. */
function fnBind(root, reload, goWeek) {
  root.addEventListener("keydown", (e) => {
    if (e.target.classList && e.target.classList.contains("fn-cell") && e.key === "Enter") { e.preventDefault(); e.target.blur(); }
  });
  root.addEventListener("change", async (e) => {
    const t = e.target;
    if (!t.classList || !t.classList.contains("fn-cell")) return;
    const ovr = t.closest("td") && t.closest("td").classList.contains("fn-ovr");
    if (!ovr && fnRaw(t.value) === t.dataset.auto) return;
    await fnSave(t);
    reload();
  });
  root.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.classList.contains("fn-week")) { fnUi.msg = null; return goWeek(t.getAttribute("data-week")); }
    if (t.classList.contains("fn-mode")) {
      const m = t.getAttribute("data-mode"); fnUi.msg = null; fnUi.mode = m;
      // Defaults follow what is on screen: the month of the shown range; the 30 days ending on its last day.
      const shown = fnUi.data || {};
      if (m === "month" && !fnUi.month) fnUi.month = String(shown.from || fnToday()).slice(0, 7);
      if (m === "custom" && !(fnUi.from && fnUi.to)) { fnUi.to = shown.to || fnToday(); fnUi.from = fnAdd(fnUi.to, -29); }
      return reload();
    }
    if (t.classList.contains("fn-go")) {
      let q = {}; try { q = JSON.parse(t.getAttribute("data-q") || "{}"); } catch { q = {}; }
      if (q.month) fnUi.month = q.month;
      if (q.from && q.to) { fnUi.from = q.from; fnUi.to = q.to; }
      fnUi.msg = null; return reload();
    }
    if (t.classList.contains("fn-apply")) {
      const f = root.querySelector(".fn-from"), to = root.querySelector(".fn-to");
      if (f && to && f.value && to.value) { fnUi.from = f.value <= to.value ? f.value : to.value; fnUi.to = f.value <= to.value ? to.value : f.value; }
      fnUi.msg = null; return reload();
    }
    if (t.classList.contains("fn-cb")) {
      fnUi.cb = t.getAttribute("data-cb") || "all";
      const box = root.querySelector(".fn-charts");
      if (box && fnUi.data) box.outerHTML = fnCharts(fnUi.data);
      return;
    }
    if (t.classList.contains("fn-sync")) {
      t.disabled = true;
      try {
        const res = await api("/api/reports/funnel/sync", { method: "POST" });
        const b = await res.json().catch(() => ({}));
        fnUi.msg = b.ran ? "Pipedrive sync done." : "Pipedrive sync skipped: " + (b.skipped || b.error || "error");
      } catch (err) {
        if (String(err && err.message) === "unauthenticated") throw err;
        fnUi.msg = "Pipedrive sync failed: network";
      }
      reload();
    }
  });
}
