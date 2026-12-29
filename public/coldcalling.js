/* SDR Cold Calling (/cold-calling, admin only, 2026-11-26). Per-SDR
 * performance on the dialer: leaderboard, team totals and a daily
 * view per SDR. src/callsbysdr.ts computes every count and rate; this file only
 * draws them. Every server string goes through esc(). Loading this file only
 * declares names. */
"use strict";

const cclUi = { seq: 0, data: null, range: null, preset: "week", weekFrom: null, co: "", open: null, msg: "" };
const CL_COS = [["", "All brands"], ["WP", "Westpeak"], ["PLQ", "PelicanIQ"], ["INV", "Inlume"]];
const cclN = (v) => (v === null || v === undefined ? "—" : nfmt(Number(v)));
const cclP = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(1) + "%");
const cclDay = (d) => d.toISOString().slice(0, 10);
function cclShift(day, n) { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return cclDay(d); }

/* Pacific calendar day for an instant. NOT toISOString() -- see cclDay above (UTC, GAP-8). */
const CCL_PT_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
function cclPtDay(ms) {
  const p = {};
  for (const x of CCL_PT_FMT.formatToParts(new Date(ms))) p[x.type] = x.value;
  return p.year + "-" + p.month + "-" + p.day;
}

// A real calendar day: the regex alone lets "2026-02-30" through, and Date.parse
// ROLLS IT OVER to 2026-03-02 instead of returning NaN (verified in Node 20).
function cclDayOk(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Mirrors parseRange() (src/coldcampaigns.ts:159). Pure: no DOM, no fetch.
function cclValidRange(from, to) {
  if (!from || !to) return { ok: false, error: "Pick both a From and a To date." };
  if (!cclDayOk(from) || !cclDayOk(to)) return { ok: false, error: "Use real calendar dates (YYYY-MM-DD) in both fields." };
  if (from > to) return { ok: false, error: "From must be on or before To." };
  if (Date.parse(to) - Date.parse(from) > 92 * 86_400_000) return { ok: false, error: "Range too long: the last day can be at most 92 days after the first." };
  return { ok: true, from, to };
}

function cclDur(s) {
  if (s === null || s === undefined) return "—";
  s = Math.round(s); if (s < 60) return s + "s";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? h + "h " + m + "m" : m + "m " + (s % 60) + "s";
}

function cclHead() {
  return '<div class="page-head rp-head cc-head"><div><h1 class="page-title">SDR Cold Calling</h1><p class="page-sub">' +
    "Per-SDR performance on the dialer. Connected = the call reached a person (Routed, Scheduled, Call Back or Do Not Contact, over 5 seconds). " +
    "Booked = the SDR routed the call to an AE or scheduled a demo, as recorded in the dialer. Days are Pacific time.</p></div>" +
    '<div class="cc-actions">' +
    '<button class="btn-ghost cl-preset" data-p="today" type="button">Today</button>' +
    '<button class="btn-ghost cl-preset" data-p="yday" type="button">Yesterday</button>' +
    '<button class="btn-ghost cl-preset" data-p="week" type="button">This week</button>' +
    '<button class="btn-ghost cl-preset" data-p="last" type="button">Last week</button>' +
    '<button class="btn-ghost cl-preset" data-p="30" type="button">Last 30 days</button>' +
    '<select class="cl-co" aria-label="Brand">' + CL_COS.map(([v, l]) => '<option value="' + v + '">' + esc(l) + "</option>").join("") + "</select>" +
    "</div>" +
    '<div class="cl-dr">' +
    '<span class="cl-dr-label">Day</span>' +
    '<button class="btn-ghost cl-dr-apply cl-step" data-n="-1" type="button" aria-label="Previous day">‹</button>' +
    '<input type="date" class="cl-day" aria-label="Pick a day">' +
    '<button class="btn-ghost cl-dr-apply cl-step" data-n="1" type="button" aria-label="Next day">›</button>' +
    '<span class="cl-dr-label">or range</span>' +
    '<input type="date" class="cl-from" aria-label="From">' + '<span class="cl-dr-sep">→</span>' +
    '<input type="date" class="cl-to" aria-label="To">' +
    '<button class="btn-ghost cl-dr-apply cl-apply" type="button">Apply</button>' +
    '<span class="cl-dr-msg" role="alert"></span>' +
    "</div></div>";
}

/* Today in Pacific time: the dialer days are Pacific (cclPtDay), not UTC. */
const cclToday = () => cclPtDay(Date.now());

/* Reflect the current selection in the header controls (preset highlight, day
 * picker, range inputs, validation message). Never touches #cl-body. */
function cclSyncControls() {
  const root = $("#cl-root");
  if (!root) return;
  const d = cclUi.data, today = cclToday();
  const r = cclUi.range || (d && d.ok ? { from: d.from, to: d.to } : null);
  for (const b of root.querySelectorAll(".cl-preset")) b.setAttribute("aria-pressed", String(b.getAttribute("data-p") === cclUi.preset));
  const single = r && r.from === r.to ? r.from : "";
  const day = root.querySelector(".cl-day"), f = root.querySelector(".cl-from"), t = root.querySelector(".cl-to");
  if (day) { day.value = single; day.max = today; if (d && d.first_day) day.min = d.first_day; }
  // Keep what the user typed while a validation message is showing.
  if (f && t && r && !cclUi.msg && document.activeElement !== f && document.activeElement !== t) { f.value = r.from; t.value = r.to; }
  for (const s of root.querySelectorAll(".cl-step")) {
    const n = Number(s.getAttribute("data-n")), base = single || today;
    s.disabled = n > 0 ? !single || base >= today : false;
  }
  const m = root.querySelector(".cl-dr-msg");
  if (m) m.textContent = cclUi.msg;
  for (const i of [f, t]) if (i) i.setAttribute("aria-invalid", String(!!cclUi.msg));
}

function cclSetDay(day) {
  const today = cclToday();
  if (!cclDayOk(day)) return;
  if (day > today) day = today;
  cclUi.range = { from: day, to: day };
  cclUi.preset = day === today ? "today" : day === cclShift(today, -1) ? "yday" : "";
  cclUi.msg = "";
  return cclLoad();
}

function cclKpis(t) {
  const k = [["SDRs dialing", cclN(t.sdrs_active)], ["Dials", cclN(t.dialed)], ["Connected", cclN(t.connected)], ["Connect rate", cclP(t.connect_pct)],
    ["Booked", cclN(t.booked)], ["Booked / connect", cclP(t.book_pct)], ["Dials per booking", cclN(t.dials_per_booking)], ["Talk time", cclDur(t.talk_sec)]];
  return '<div class="cc-kpis cl-kpis">' + k.map(([l, v]) => '<div class="cc-kpi"><span>' + esc(l) + "</span><b>" + esc(v) + "</b></div>").join("") + "</div>";
}

function cclMix(s) {
  const other = Math.max(0, s.dialed - s.voicemail - s.callback - s.dnc - s.bad_number - s.booked);
  const parts = [["booked", s.booked, "Booked"], ["callback", s.callback, "Call back"], ["dnc", s.dnc, "Do not contact"],
    ["voicemail", s.voicemail, "Voicemail"], ["bad", s.bad_number, "Bad number"], ["other", other, "Other"]];
  if (!s.dialed) return "";
  return '<div class="cl-mix" title="Call results">' + parts.filter((p) => p[1] > 0).map(([c, n, l]) =>
    '<i class="cl-mix-' + c + '" style="width:' + ((n / s.dialed) * 100).toFixed(2) + '%" title="' + esc(l + ": " + nfmt(n) + " (" + ((n / s.dialed) * 100).toFixed(1) + "%)") + '"></i>').join("") + "</div>";
}

function cclBars(daily) {
  const max = Math.max(1, ...daily.map((d) => d.dialed));
  return '<div class="cl-bars">' + daily.map((d) => {
    const lbl = new Date(d.day + "T12:00:00Z").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
    return '<div class="cl-bar" title="' + esc(lbl + " · " + d.dialed + " dials · " + d.connected + " connected · " + d.booked + " booked") + '">' +
      '<div class="cl-bar-col"><i class="cl-bar-d" style="height:' + ((d.dialed / max) * 100).toFixed(1) + '%"></i><i class="cl-bar-c" style="height:' + ((d.connected / max) * 100).toFixed(1) + '%"></i></div>' +
      '<b>' + (d.booked ? esc(String(d.booked)) : "") + "</b><small>" + esc(lbl.split(",")[0]) + "</small></div>";
  }).join("") + "</div>" +
    '<p class="cl-legend"><span><i class="cl-bar-d"></i>Dials</span><span><i class="cl-bar-c"></i>Connected</span><span><b>n</b> Booked</span></p>';
}

function cclRow(s, rank) {
  const open = cclUi.open === s.sdr_id;
  return '<tr class="cl-row' + (open ? " cl-open" : "") + '" data-id="' + esc(String(s.sdr_id)) + '"><td>' + rank + '</td><th><button class="cl-name" type="button" data-id="' + esc(String(s.sdr_id)) + '">' +
    esc(s.name) + "</button>" + cclMix(s) + "</th>" +
    "<td>" + cclN(s.days_active) + "</td><td>" + cclN(s.dialed) + "</td><td>" + cclN(s.connected) + "</td><td>" + cclP(s.connect_pct) + "</td>" +
    "<td><b>" + cclN(s.booked) + "</b></td><td>" + cclP(s.book_pct) + "</td><td>" + cclN(s.dials_per_booking) + "</td>" +
    "<td>" + cclDur(s.talk_sec) + "</td><td>" + cclDur(s.avg_talk_sec) + "</td><td>" + cclN(s.dials_per_hour) + "</td>" +
    "<td>" + cclN(s.voicemail) + "</td><td>" + cclN(s.callback) + "</td><td>" + cclN(s.dnc) + "</td><td>" + cclN(s.bad_number) + "</td></tr>" +
    (open ? '<tr class="cl-detail"><td colspan="16"><div class="cl-detail-h"><b>' + esc(s.name) + "</b> · day by day</div>" + cclBars(s.daily) + "</td></tr>" : "");
}

function cclTable(d) {
  const t = d.totals;
  const head = "<thead><tr><th>#</th><th>SDR</th><th>Days dialing</th><th>Dials</th><th>Connected</th><th>Connect rate</th><th>Booked</th><th>Booked / connect</th>" +
    "<th>Dials per booking</th><th>Talk time</th><th>Avg per dial</th><th>Dials per hour<small>first to last dial</small></th>" +
    "<th>Voicemail</th><th>Call back</th><th>Do not contact</th><th>Bad number</th></tr></thead>";
  const tot = '<tr class="cc-total"><td></td><th>Team</th><td></td><td>' + cclN(t.dialed) + "</td><td>" + cclN(t.connected) + "</td><td>" + cclP(t.connect_pct) +
    "</td><td>" + cclN(t.booked) + "</td><td>" + cclP(t.book_pct) + "</td><td>" + cclN(t.dials_per_booking) + "</td><td>" + cclDur(t.talk_sec) + "</td><td>" +
    cclDur(t.avg_talk_sec) + "</td><td>" + cclN(t.dials_per_hour) + "</td><td>" + cclN(t.voicemail) + "</td><td>" + cclN(t.callback) + "</td><td>" + cclN(t.dnc) + "</td><td>" + cclN(t.bad_number) + "</td></tr>";
  return '<div class="cc-wrap"><table class="fn-table cc-table cl-table">' + head + "<tbody>" + d.sdrs.map((s, i) => cclRow(s, i + 1)).join("") + tot + "</tbody></table></div>";
}

function cclPaint() {
  const body = $("#cl-body");
  if (!body) return;
  const d = cclUi.data;
  cclSyncControls();
  if (!d) { body.innerHTML = typeof mhSkeletons === "function" ? mhSkeletons() : ""; return; }
  if (!d.ok) { body.innerHTML = '<p class="panel-note">Could not load the cold calling report (' + esc(d.error || "error") + ").</p>"; return; }
  const upd = d.updated_at ? "Dialer data as of " + esc(new Date(d.updated_at).toLocaleString()) : "No dialer data received yet";
  const rl = d.from === d.to
    ? new Date(d.from + "T12:00:00Z").toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) +
      (d.from === cclToday() ? " (today, still filling)" : "")
    : d.from + " → " + d.to;
  body.innerHTML = '<p class="fn-range"><b>' + esc(rl) + "</b> · " + upd + "</p>" +
    (d.sdrs.length ? cclKpis(d.totals) + '<div class="cl-team"><div class="cl-detail-h"><b>Team</b> · day by day</div>' + cclBars(d.team_daily) + "</div>" + cclTable(d)
      : '<p class="panel-note">No dials in this range.</p>') +
    '<p class="cc-foot">Click an SDR to see their days. The coloured bar under each name is the call-result mix: green booked, blue call back, red do not contact, grey voicemail, amber bad number. ' +
    "Dials per hour uses the time between each day's first and last dial, so breaks count as dialing time. Booked here is the dialer's own record; " +
    "demos held live in Pipedrive (Reports › Cold Calling)." + (d.first_day ? " Data starts " + esc(d.first_day) + "." : "") + "</p>";
}

async function cclLoad() {
  const seq = ++cclUi.seq;
  cclUi.data = null; cclPaint();
  const q = new URLSearchParams();
  if (cclUi.range) { q.set("from", cclUi.range.from); q.set("to", cclUi.range.to); }
  if (cclUi.co) q.set("co", cclUi.co);
  let d;
  try {
    const res = await api("/api/reports/cold-calling" + (q.toString() ? "?" + q : ""));
    d = (await res.json().catch(() => null)) || { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (seq !== cclUi.seq) return;
  if (!cclUi.range && d.ok) cclUi.weekFrom = d.from;
  cclUi.data = d; cclPaint();
}

function cclBind(root) {
  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("cl-preset")) {
      const p = b.getAttribute("data-p");
      if (p === "today") return cclSetDay(cclToday());
      if (p === "yday") return cclSetDay(cclShift(cclToday(), -1));
      if (p === "week") cclUi.range = null;
      else if (p === "last") { const wf = cclUi.weekFrom; if (!wf) return; cclUi.range = { from: cclShift(wf, -7), to: cclShift(wf, -1) }; }
      else if (p === "30") { const t = cclToday(); cclUi.range = { from: cclShift(t, -29), to: t }; }
      cclUi.preset = p; cclUi.msg = "";
      return cclLoad();
    }
    if (b.classList.contains("cl-step")) {
      const r = cclUi.range, cur = r && r.from === r.to ? r.from : cclToday();
      return cclSetDay(cclShift(cur, Number(b.getAttribute("data-n"))));
    }
    if (b.classList.contains("cl-apply")) {
      const v = cclValidRange(root.querySelector(".cl-from").value, root.querySelector(".cl-to").value);
      if (!v.ok) { cclUi.msg = v.error; return cclSyncControls(); }
      if (v.from === v.to) return cclSetDay(v.from);
      cclUi.range = { from: v.from, to: v.to }; cclUi.preset = ""; cclUi.msg = "";
      return cclLoad();
    }
    if (b.classList.contains("cl-name")) {
      const id = Number(b.getAttribute("data-id"));
      cclUi.open = cclUi.open === id ? null : id; return cclPaint();
    }
  });
  root.addEventListener("change", (e) => {
    if (e.target.classList.contains("cl-co")) { cclUi.co = e.target.value; cclLoad(); }
    else if (e.target.classList.contains("cl-day") && e.target.value) cclSetDay(e.target.value);
  });
}

function viewColdCalling() {
  const remount = state.mounted !== "cold-calling" || !$("#cl-root");
  state.mounted = "cold-calling";
  if (remount) {
    cclUi.data = null; cclUi.open = null;
    renderShell("cold-calling", '<div id="cl-root">' + cclHead() + '<div id="cl-body"></div></div>');
    const root = $("#cl-root");
    if (root) { cclBind(root); const sel = root.querySelector(".cl-co"); if (sel) sel.value = cclUi.co; }
  }
  cclLoad();
}
