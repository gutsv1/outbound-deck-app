/* AE Load (/ae-load, 2026-11-02): how busy each AE is, so an admin can see at
 * a glance who can take more demos. Cards | Table | Roster.
 *
 * The server (src/aeload.ts, src/aeboard.ts, src/aecore.ts) owns every
 * judgement: net demos, capacity levels, the "can take more" badge. This file
 * only draws them. Times are shown in PT (AE hours 8-5 PT) with UTC in the
 * title. Calendar busyness (/api/ae-load/busy, Calendly) loads after the
 * board and never blocks it. No polling. Every server string goes through
 * esc(). Loading this file only declares names.
 *
 * Week navigator (2026-11-19): ?week=YYYY-MM-DD shows another Monday..Sunday
 * week (8 back .. 12 ahead, the server's limits). For those weeks the server
 * sends is_current_week:false and nulls for everything that only means
 * something now (tomorrow, next demo, 24h, cancels 7d, can take more), so the
 * screen drops those parts and does not read Calendly busyness. */
"use strict";

const AE_VIEWS = [["cards", "Cards"], ["table", "Table"], ["roster", "Roster"]];
const AE_WEEKS_AHEAD = 12, AE_WEEKS_BACK = 8;
const aeUi = { view: "cards", week: null, today: null, data: null, roster: null, busy: null, msg: null, seq: 0 };

function aeParseQuery(search) {
  const v = new URLSearchParams(search || "").get("view");
  return AE_VIEWS.some((x) => x[0] === v) ? v : "cards";
}

/** ?week= as a real YYYY-MM-DD day, else null (= the current week). */
function aeParseWeek(search) {
  const v = new URLSearchParams(search || "").get("week") || "";
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && aeAddDays(v, 0) === v ? v : null;
}
function aeAddDays(ymd, n) {
  const p = ymd.split("-").map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
}
/** Monday of the week a YYYY-MM-DD day is in. */
function aeMonday(ymd) { return aeAddDays(ymd, -((new Date(ymd + "T12:00:00Z").getUTCDay() + 6) % 7)); }
/** Today in PT: the server's `today` once a board has loaded, else this clock. */
function aeToday() {
  if (aeUi.today) return aeUi.today;
  const p = {};
  for (const x of AE_PT_YMD.formatToParts(new Date())) p[x.type] = x.value;
  return p.year + "-" + p.month + "-" + p.day;
}
/** Whole weeks from the current week to the shown one (0 = this week). */
function aeWeekOffset() {
  if (!aeUi.week) return 0;
  return Math.round((Date.parse(aeMonday(aeUi.week) + "T12:00:00Z") - Date.parse(aeMonday(aeToday()) + "T12:00:00Z")) / 604800000);
}
/** True when the loaded board is a non-current week (no "now" numbers). */
function aeIsWeek(d) { return !!d && d.is_current_week === false; }
function aeUrl() {
  const q = [];
  if (aeUi.view !== "cards") q.push("view=" + aeUi.view);
  if (aeUi.week) q.push("week=" + aeUi.week);
  return "/ae-load" + (q.length ? "?" + q.join("&") : "");
}

function aeLvl(level) { return ["red", "yellow", "green"].includes(level) ? "mh-lvl-" + level : "mh-lvl-none"; }

const AE_PT_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" });
const AE_PT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });

const AE_PT_YMD = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
const AE_MD = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

/** "UTC 2026-11-03 16:00Z" -- the hover text of every PT time. */
function aeUtc(iso) { return iso ? "UTC " + String(new Date(iso).toISOString()).slice(0, 16).replace("T", " ") + "Z" : ""; }

/** <time> in PT with the UTC instant on hover. */
function aePt(iso) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "—";
  return '<time datetime="' + esc(iso) + '" title="' + esc(aeUtc(iso)) + '">' + esc(AE_PT_TIME.format(new Date(iso))) + " PT</time>";
}

/** "Tue, Nov 3" for a YYYY-MM-DD PT date. */
function aeDay(ymd) { return ymd ? AE_PT_DAY.format(new Date(ymd + "T12:00:00Z")) : ""; }

function aeBusyPct(email, date) {
  if (aeIsWeek(aeUi.data)) return null; // busyness is read "from now on": not shown on another week
  const b = aeUi.busy && aeUi.busy.aes && aeUi.busy.aes[email];
  const v = b && b.days ? b.days[date] : undefined;
  return v === null || v === undefined ? null : Number(v);
}

function aeMeter(n, cap, level, label) {
  const pct = cap > 0 ? Math.max(0, Math.min(100, Math.round((n / cap) * 100))) : (n > 0 ? 100 : 0);
  return '<div class="mh-hp ' + aeLvl(level) + '" role="meter" aria-label="' + esc(label) + '" aria-valuemin="0" aria-valuemax="' +
    esc(cap) + '" aria-valuenow="' + esc(n) + '"><i style="width:' + pct + '%"></i></div>';
}

function aeHead(view) {
  const sub = view === "roster" ? "Who counts as an AE, and how many demos each can take. Edited here, not in a spreadsheet."
    : "Net SDR demos per AE (Outbound, PLQ, Inlume): cancels and reschedules removed. Times in PT (AE hours 8–5); hover for UTC.";
  const seg = '<div class="seg ae-views" role="group" aria-label="View">' + AE_VIEWS.map((v) =>
    '<button type="button" class="seg-btn ae-view" data-view="' + v[0] + '" aria-pressed="' + (view === v[0]) + '">' + esc(v[1]) + "</button>").join("") + "</div>";
  return '<div class="page-head ae-head"><div><h1 class="page-title">AE Load</h1><p class="page-sub">' + esc(sub) + '</p><div id="ae-weeknav" class="ae-weeknav">' + aeWeekNav() + "</div></div>" +
    '<div class="ae-head-actions">' + seg + '<button class="btn-ghost mh-refresh ae-refresh" type="button">Refresh</button></div></div>';
}

/** "Nov 23 – Nov 29" for the week starting on Monday `from`. */
function aeWeekSpan(from) {
  const f = (ymd) => AE_MD.format(new Date(ymd + "T12:00:00Z"));
  return f(from) + " \u2013 " + f(aeAddDays(from, 6));
}

/** Prev | Week of ... | Next, plus "This week" (a tag on the current week, a button elsewhere). Not on Roster. */
function aeWeekNav() {
  if (aeUi.view === "roster") return "";
  const off = aeWeekOffset();
  const from = aeAddDays(aeMonday(aeToday()), off * 7);
  const ok = (o) => o >= -AE_WEEKS_BACK && o <= AE_WEEKS_AHEAD;
  const btn = (cls, label, to, dis, title) => '<button type="button" class="seg-btn ae-week-btn ' + cls + '" data-week="' + esc(to) + '" title="' + esc(title) + '"' +
    (dis ? " disabled" : "") + ">" + esc(label) + "</button>";
  return '<div class="seg ae-weekseg" role="group" aria-label="Week">' +
    btn("ae-week-prev", "\u2039 Prev", aeAddDays(from, -7), !ok(off - 1), ok(off - 1) ? "Previous week" : "Oldest week available") +
    '<span class="ae-week-label" data-from="' + esc(from) + '" aria-live="polite">Week of ' + esc(aeWeekSpan(from)) + "</span>" +
    btn("ae-week-next", "Next \u203a", aeAddDays(from, 7), !ok(off + 1), ok(off + 1) ? "Next week" : "Furthest week available") + "</div>" +
    (off === 0 ? '<span class="mh-badge ae-week-now">THIS WEEK</span>' : '<button type="button" class="btn-ghost ae-week-today">This week</button>');
}

function aeMsg() {
  const m = aeUi.msg;
  return '<div id="ae-msg" role="status" aria-live="polite">' + (m ? '<p class="ob-msg ob-msg-' + esc(m.tone) + '">' + esc(m.text) + "</p>" : "") + "</div>";
}

/** The team banner: tomorrow's total, AEs at/over capacity, free slots. */
function aeSummary(d) {
  const s = d.summary || {};
  const stat = (cls, n, label) => '<div class="ae-stat ' + cls + '"><b>' + esc(nfmt(Number(n) || 0)) + "</b><span>" + esc(label) + "</span></div>";
  const off = (d.off_roster || []);
  if (aeIsWeek(d)) return aeWeekSummary(d, s, stat, off);
  const offText = off.length ? '<span class="ae-off">Not on the roster: ' + off.slice(0, 5).map((o) =>
    esc(o.name || o.email) + " (" + esc(o.upcoming) + ")").join(", ") + (off.length > 5 ? " …" : "") + " upcoming</span>" : "";
  return '<section class="mh-fleet ae-team" aria-label="Team load"><div class="mh-fleet-main">' +
    '<div class="mh-fleet-label">TEAM · ' + esc(s.active_aes || 0) + (s.active_aes === 1 ? " ACTIVE AE" : " ACTIVE AES") + " · TOMORROW " + esc(aeDay(d.tomorrow).toUpperCase()) + "</div>" +
    '<div class="ae-stats">' + stat("ae-stat-total", s.tomorrow_total, "SDR demos tomorrow") +
    stat(s.at_capacity ? "ae-stat-red" : "", s.at_capacity, "AEs at or over capacity") +
    stat(s.free_slots_tomorrow ? "ae-stat-green" : "ae-stat-red", s.free_slots_tomorrow, "free slots tomorrow") + "</div>" +
    '<div class="mh-fleet-foot"><span>Week ' + esc(aeDay(d.week && d.week.from)) + " – " + esc(aeDay(d.week && d.week.to)) +
    '</span><span title="' + esc(aeUtc(d.generated_at)) + '">Updated ' + aePt(d.generated_at) + "</span>" + offText + "</div></div></section>";
}

/** The banner of a non-current week: week totals only, nothing about tomorrow. */
function aeWeekSummary(d, s, stat, off) {
  const offText = off.length ? '<span class="ae-off">Not on the roster: ' + off.slice(0, 5).map((o) =>
    esc(o.name || o.email) + " (" + esc(o.upcoming) + ")").join(", ") + (off.length > 5 ? " \u2026" : "") + " this week</span>" : "";
  return '<section class="mh-fleet ae-team ae-team-week" aria-label="Team load"><div class="mh-fleet-main">' +
    '<div class="mh-fleet-label">TEAM \u00b7 ' + esc(s.active_aes || 0) + (s.active_aes === 1 ? " ACTIVE AE" : " ACTIVE AES") + " \u00b7 WEEK OF " + esc(aeWeekSpan(d.week.from).toUpperCase()) + "</div>" +
    '<div class="ae-stats">' + stat("ae-stat-total", s.week_total, "SDR demos booked that week") +
    stat(s.week_full ? "ae-stat-red" : "", s.week_full, "AEs at or over weekly capacity") +
    stat(s.free_slots_week ? "ae-stat-green" : "ae-stat-red", s.free_slots_week, "free slots that week") + "</div>" +
    '<div class="mh-fleet-foot"><span>' + esc(d.week.from > d.today ? "Bookings so far for a future week" : "A past week") +
    '</span><span title="' + esc(aeUtc(d.generated_at)) + '">Updated ' + aePt(d.generated_at) + "</span>" + offText + "</div></div></section>";
}

/** Team totals: overall load bar (today / tomorrow / week) + per-day bar chart vs team capacity. */
function aeTeamChart(d) {
  const aes = d.aes || [], days = d.days || [];
  if (!aes.length || !days.length) return "";
  const lvl = (p) => (p === null ? "" : p >= 90 ? "red" : p >= 60 ? "yellow" : "green");
  const pctOf = (n, c) => (c > 0 ? Math.round((n / c) * 100) : null);
  const per = days.map((day) => {
    let n = 0, cap = 0, nCall = 0;
    for (const a of aes) { const c = (a.days || []).find((x) => x.date === day.date); if (c) { n += c.n || 0; cap += c.cap || 0; nCall += c.n_call || 0; } }
    return { date: day.date, wd: day.weekday, business: day.business, n, nCall, cap, pct: pctOf(n, cap) };
  });
  const sum = (arr) => arr.reduce((t, x) => ({ n: t.n + x.n, cap: t.cap + x.cap }), { n: 0, cap: 0 });
  const today = per.find((x) => x.date === d.today) || { n: 0, cap: 0 };
  const tom = per.find((x) => x.date === d.tomorrow) || { n: 0, cap: 0 };
  const wk = d.week ? sum(per.filter((x) => x.date >= d.week.from && x.date <= d.week.to)) : sum(per);
  const bar = (label, t) => { const p = pctOf(t.n, t.cap); return '<div class="ae-tbar ae-l-' + lvl(p) + '"><div class="ae-tbar-head"><b>' + esc(label) + "</b><span>" +
    esc(nfmt(t.n)) + " / " + esc(nfmt(t.cap)) + " demos" + (p === null ? "" : " · " + p + "%") + '</span></div><div class="ae-tbar-track"><i style="width:' + Math.min(100, p || 0) + '%"></i></div></div>'; };
  const max = Math.max(1, ...per.map((x) => Math.max(x.n, x.cap)));
  const cols = per.map((x) => '<div class="ae-tcol ae-l-' + lvl(x.pct) + (x.business ? "" : " is-weekend") + (x.date === d.today ? " is-today" : "") + '" title="' +
    esc(aeDay(x.date) + ": " + x.n + " / " + x.cap + (x.pct === null ? "" : " (" + x.pct + "%)") + aeCallSplit(x.n, x.nCall)) + '"><span class="ae-tcol-n">' + esc(x.n) + '</span><span class="ae-tcol-plot">' +
    '<i class="ae-tcol-cap" style="height:' + Math.round((x.cap / max) * 100) + '%"></i><i class="ae-tcol-fill" style="height:' + Math.round((x.n / max) * 100) + '%"></i>' + aeCallSeg(Math.round((x.nCall / max) * 100)) + '</span><span class="ae-tcol-wd">' +
    esc(x.date === d.today ? "Today" : x.wd) + "</span></div>").join("");
  return '<section class="panel ae-teamchart" aria-label="Team load chart"><div class="ae-tbars">' + (aeIsWeek(d) ? bar("WEEK", wk) : bar("TODAY", today) + bar("TOMORROW", tom) + bar("THIS WEEK", wk)) +
    '</div><div class="ae-tchart">' + cols + '</div><p class="muted ae-tnote">Bars = net SDR demos booked; grey = team capacity (active AEs).</p>' + aeCallLegend() + '</section>';
}

/** Cold Calling vs Cold email (2026-11-09): the server sends n_call / n_ce per
 *  day; Cold Calling is an amber segment stacked at the bottom of each bar. */
function aeCallSplit(n, nCall) { return nCall ? " \u00b7 Cold Calling " + nCall + ", cold email " + (n - nCall) : ""; }
function aeCallSeg(h) { return h > 0 ? '<i class="ae-call-seg" style="height:' + h + '%"></i>' : ""; }
function aeCallLegend() {
  return '<p class="ae-call-legend muted"><span><i class="ae-call-key ae-call-key-ce"></i>Cold email</span><span><i class="ae-call-key ae-call-key-ph"></i>Cold Calling</span></p>';
}

/** One day column of the heat strip. */
function aeHeatCell(a, c, day, tomorrow, today) {
  const busy = aeBusyPct(a.email, c.date);
  const h = c.cap > 0 ? Math.max(c.n ? 8 : 0, Math.min(100, c.pct || 0)) : (c.n ? 100 : 0);
  const title = aeDay(c.date) + ": " + c.n + (c.cap ? " / " + c.cap + " (" + c.pct + "%)" : " (weekend)") +
    (busy === null ? "" : " · calendar " + busy + "% of 8–5 PT booked") + aeCallSplit(c.n, c.n_call);
  return '<div class="ae-day ' + aeLvl(c.level) + (c.date === tomorrow ? " is-tomorrow" : "") + (day && !day.business ? " is-weekend" : "") +
    '" data-date="' + esc(c.date) + '" title="' + esc(title) + '"><span class="ae-day-n">' + esc(c.n) + '</span><span class="ae-day-bar"><i style="height:' +
    h + '%"></i>' + aeCallSeg(c.n ? Math.round(h * (c.n_call || 0) / c.n) : 0) + '</span><span class="ae-day-wd">' + esc(c.date === today ? "Today" : day ? day.weekday : "") + "</span>" +
    (busy === null ? "" : '<span class="ae-day-cal">' + esc(busy) + "%</span>") + "</div>";
}

function aeBadges(a) {
  const out = [];
  if (a.can_take_more) out.push('<span class="mh-badge ae-b-more">CAN TAKE MORE</span>');
  if (a.tomorrow && a.tomorrow.level === "red") out.push('<span class="mh-badge mh-b-crit">AT CAPACITY TOMORROW</span>');
  if (a.week && a.week.n >= a.week.cap && a.week.cap > 0) out.push('<span class="mh-badge mh-b-dmarc">WEEK FULL</span>');
  return out.length ? '<span class="mh-badges">' + out.join("") + "</span>" : "";
}

function aeCard(a, d) {
  const byDate = {};
  for (const x of d.days || []) byDate[x.date] = x;
  const t = a.tomorrow || {};
  if (aeIsWeek(d)) return aeWeekCard(a, d, byDate);
  return '<article class="mh-card ae-card ' + aeLvl(t.level) + (a.can_take_more ? " is-more" : "") + '" data-ae="' + esc(a.email) + '">' +
    '<span class="mh-card-name">' + esc(a.name) + '</span><span class="mh-card-meta">' + esc(a.email) + " · cap " + esc(a.daily_capacity) + "/day, " + esc(a.weekly_capacity) + "/wk</span>" +
    '<span class="mh-card-hp"><span>TOMORROW</span><b class="ae-tomorrow">' + esc(t.n) + " / " + esc(a.daily_capacity) + "</b></span>" +
    aeMeter(t.n, a.daily_capacity, t.level, "Tomorrow " + a.name) +
    '<div class="ae-strip" aria-label="Demos per day">' + (a.days || []).map((c) => aeHeatCell(a, c, byDate[c.date], d.tomorrow, d.today)).join("") + "</div>" +
    '<span class="mh-card-hp"><span>THIS WEEK</span><b class="ae-week">' + esc(a.week.n) + " / " + esc(a.week.cap) + "</b></span>" +
    aeMeter(a.week.n, a.week.cap, a.week.level, "This week " + a.name) +
    '<dl class="ae-facts"><div><dt>Next demo</dt><dd class="ae-next">' + aePt(a.next_demo) + "</dd></div>" +
    '<div><dt>Booked 24h</dt><dd class="ae-v24">' + esc(a.booked_24h) + "</dd></div>" +
    '<div><dt>Cancels 7d</dt><dd class="ae-c7">' + esc(a.cancels_7d) + "</dd></div>" +
    '<div><dt>Load 7 biz days</dt><dd>' + (a.load_pct === null ? "—" : esc(a.load_pct) + "%") + "</dd></div></dl>" +
    aeBadges(a) + "</article>";
}

/** A card of a non-current week: the week meter and the day strip; no tomorrow, next demo, 24h or cancels. */
function aeWeekCard(a, d, byDate) {
  return '<article class="mh-card ae-card ae-card-week ' + aeLvl(a.week.level) + '" data-ae="' + esc(a.email) + '">' +
    '<span class="mh-card-name">' + esc(a.name) + '</span><span class="mh-card-meta">' + esc(a.email) + " \u00b7 cap " + esc(a.daily_capacity) + "/day, " + esc(a.weekly_capacity) + "/wk</span>" +
    '<span class="mh-card-hp"><span>WEEK</span><b class="ae-week">' + esc(a.week.n) + " / " + esc(a.week.cap) + "</b></span>" +
    aeMeter(a.week.n, a.week.cap, a.week.level, "Week " + a.name) +
    '<div class="ae-strip" aria-label="Demos per day">' + (a.days || []).map((c) => aeHeatCell(a, c, byDate[c.date], d.tomorrow, d.today)).join("") + "</div>" +
    aeBadges(a) + "</article>";
}

function aeCards(d) {
  if (!(d.aes || []).length) return '<div class="panel"><div class="degraded"><h3>No active AEs</h3><p>Add or re-activate AEs on the <a href="/ae-load?view=roster">Roster</a> tab.</p></div></div>';
  return '<div class="mh-grid ae-grid">' + d.aes.map((a) => aeCard(a, d)).join("") + "</div>";
}

function aeTable(d) {
  const days = d.days || [];
  const wk = aeIsWeek(d); // another week: no next demo / 24h / cancels columns
  const head = "<th>AE</th>" + days.map((x) => '<th title="' + esc(x.date) + '">' + esc(x.date === d.today ? "TODAY" : x.date === d.tomorrow ? "TMRW" : x.weekday.toUpperCase() + " " + x.date.slice(8)) + "</th>").join("") +
    "<th>WEEK</th>" + (wk ? "" : "<th>NEXT DEMO</th><th>24H</th><th>CXL 7D</th>") + "<th></th>";
  const rows = (d.aes || []).map((a) => '<tr data-ae="' + esc(a.email) + '"><td><b>' + esc(a.name) + "</b></td>" +
    a.days.map((c) => {
      const busy = aeBusyPct(a.email, c.date);
      return '<td class="ae-cell ' + aeLvl(c.level) + '" title="' + esc(c.n + (c.cap ? " / " + c.cap : "") + (busy === null ? "" : " · calendar " + busy + "%") + aeCallSplit(c.n, c.n_call)) + '">' + esc(c.n) + (c.n_call ? ' <small class="ae-call-n">' + esc(c.n_call) + " PH</small>" : "") + "</td>";
    }).join("") +
    '<td class="ae-cell ' + aeLvl(a.week.level) + '">' + esc(a.week.n) + " / " + esc(a.week.cap) + "</td>" + (wk ? "" : "<td>" + aePt(a.next_demo) + "</td><td>" +
    esc(a.booked_24h) + "</td><td>" + esc(a.cancels_7d) + "</td>") + "<td>" + aeBadges(a) + "</td></tr>").join("");
  return '<div class="mh-table-scroll"><table class="tbl ae-table"><thead><tr>' + head + "</tr></thead><tbody>" + rows + "</tbody></table></div>";
}

function aeInput(name, value, opts) {
  const o = opts || {};
  return '<input class="ob-input ae-in" name="' + name + '" aria-label="' + esc(o.label || name) + '" value="' + esc(value === null || value === undefined ? "" : value) + '"' +
    (o.type ? ' type="' + o.type + '"' : "") + (o.min !== undefined ? ' min="' + o.min + '" max="' + o.max + '"' : "") +
    (o.ph ? ' placeholder="' + esc(o.ph) + '"' : "") + (o.size ? ' size="' + o.size + '"' : "") + ">";
}

function aeRosterView(r) {
  const ex = (r.excluded || []).join(", ");
  const add = '<form class="ae-add" autocomplete="off"><b>Add an AE</b>' +
    aeInput("email", "", { label: "AE email", ph: "name@example.com", size: 26 }) + aeInput("name", "", { label: "AE name", ph: "Name", size: 16 }) +
    aeInput("daily_capacity", (r.defaults || {}).daily_capacity || 6, { label: "Daily capacity", type: "number", min: 0, max: 50 }) +
    aeInput("weekly_capacity", (r.defaults || {}).weekly_capacity || 25, { label: "Weekly capacity", type: "number", min: 0, max: 250 }) +
    aeInput("slack_user_id", "", { label: "Slack user id", ph: "Slack U…", size: 12 }) +
    '<button class="btn-primary" type="submit">Add AE</button></form>';
  const note = '<p class="panel-note ae-note">Seeded from every AE who hosted an SDR-route booking (Outbound, PLQ, Inlume) in the last 30 days, excluding ' +
    esc(ex) + ". Check the list and add anyone missing. " +
    '<button class="btn-ghost ae-seed" type="button">Add missing from bookings</button></p>';
  const rows = (r.roster || []).map((a) => '<tr data-ae="' + esc(a.email) + '" class="' + (a.active ? "" : "is-inactive") + '"><td>' + esc(a.email) +
    (a.active ? "" : ' <span class="mh-badge">INACTIVE</span>') + "</td><td>" + aeInput("name", a.name, { label: "Name " + a.email, size: 16 }) + "</td><td>" +
    aeInput("daily_capacity", a.daily_capacity, { label: "Daily capacity " + a.email, type: "number", min: 0, max: 50 }) + "</td><td>" +
    aeInput("weekly_capacity", a.weekly_capacity, { label: "Weekly capacity " + a.email, type: "number", min: 0, max: 250 }) + "</td><td>" +
    aeInput("slack_user_id", a.slack_user_id, { label: "Slack " + a.email, size: 12 }) + "</td><td>" +
    aeInput("notes", a.notes, { label: "Notes " + a.email, size: 18 }) + '</td><td class="ae-row-act">' +
    '<button class="btn-ghost ae-save" type="button">Save</button><button class="btn-ghost ae-toggle" type="button" data-active="' + (a.active ? 1 : 0) + '">' +
    (a.active ? "Deactivate" : "Activate") + "</button></td></tr>").join("");
  return '<div class="panel ae-roster"><div class="panel-body">' + add + note +
    '<div class="mh-table-scroll"><table class="tbl ae-roster-table"><thead><tr><th>EMAIL</th><th>NAME</th><th>PER DAY</th><th>PER WEEK</th><th>SLACK</th><th>NOTES</th><th></th></tr></thead><tbody>' +
    rows + "</tbody></table></div></div></div>";
}

function aeError(code) {
  if (code === "week_out_of_range" || code === "invalid_week") {
    return '<div class="panel ae-error" data-error="' + esc(code) + '"><div class="degraded"><h3>That week isn\u2019t available</h3><p>AE Load covers ' +
      AE_WEEKS_BACK + " weeks back to " + AE_WEEKS_AHEAD + " weeks ahead. Use \u201cThis week\u201d above to go back.</p></div></div>";
  }
  return '<div class="panel ae-error" data-error="' + esc(code || "ae_load_unavailable") + '"><div class="degraded"><h3>Couldn’t load AE Load</h3><p>' +
    esc(code === "admin_required" ? "AE Load is for administrators." : "The data could not be read just now. Refresh to try again.") + "</p></div></div>";
}

async function aeJson(path, opts) {
  try {
    const res = await api(path, opts);
    const body = await res.json().catch(() => null);
    return body && typeof body === "object" ? body : { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    return { ok: false, error: "network" };
  }
}
function aeSend(path, method, body) {
  return aeJson(path, { method, headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
}

function aePaint() {
  const body = $("#ae-body");
  if (!body) return;
  const nav = $("#ae-weeknav");
  if (nav) nav.innerHTML = aeWeekNav();
  const msg = aeMsg();
  if (aeUi.view === "roster") {
    const r = aeUi.roster;
    body.innerHTML = msg + (!r ? '<div class="mh-grid mh-grid-skel"></div>' : r.ok ? aeRosterView(r) : aeError(r.error));
    return;
  }
  const d = aeUi.data;
  if (!d) { body.innerHTML = msg + (typeof mhSkeletons === "function" ? mhSkeletons() : ""); return; }
  if (!d.ok) { body.innerHTML = msg + aeError(d.error); return; }
  const b = aeUi.busy;
  const busyNote = aeIsWeek(d) ? '<p class="panel-note ae-busy-note">Another week: bookings made so far. Tomorrow, next demo, 24h and cancel numbers, \u201ccan take more\u201d and calendar busyness are shown for the current week only.</p>'
    : !b ? '<p class="panel-note ae-busy-note">Reading calendar busyness from Calendly…</p>'
    : b.status === "ok" ? '<p class="panel-note ae-busy-note">Small % under each day = share of 8–5 PT already busy on the AE’s calendar (Calendly + connected calendars, from now on).</p>'
      : '<p class="panel-note ae-busy-note">Calendar busyness unavailable (' + esc(b.status === "unconfigured" ? "no Calendly token" : b.error || "Calendly error") + "). Demo counts are unaffected.</p>";
  body.innerHTML = msg + aeSummary(d) + aeTeamChart(d) + busyNote + (aeUi.view === "table" ? aeTable(d) : aeCards(d));
}

async function aeLoad() {
  const seq = ++aeUi.seq;
  if (aeUi.view === "roster") {
    const r = await aeJson("/api/ae-roster");
    if (seq !== aeUi.seq) return;
    aeUi.roster = r;
    return aePaint();
  }
  const d = await aeJson("/api/ae-load" + (aeUi.week ? "?week=" + encodeURIComponent(aeUi.week) : ""));
  if (seq !== aeUi.seq) return;
  aeUi.data = d;
  if (d.ok && d.today) aeUi.today = d.today;
  aePaint();
  if (!d.ok || aeUi.busy || aeIsWeek(d)) return;
  const b = await aeJson("/api/ae-load/busy");
  if (!b.ok) aeUi.busy = { status: "error", error: b.error };
  else aeUi.busy = b;
  if (seq === aeUi.seq) aePaint();
}

function aeSetView(view) {
  aeUi.view = view;
  aeUi.msg = null;
  window.history.pushState({}, "", aeUrl());
  for (const b of document.querySelectorAll(".ae-view")) b.setAttribute("aria-pressed", String(b.getAttribute("data-view") === view));
  const head = $(".ae-head .page-sub");
  if (head) head.outerHTML = aeHead(view).match(/<p class="page-sub">[\s\S]*?<\/p>/)[0];
  aePaint();
  if (view === "roster" || !aeUi.data) aeLoad();
}

/** Show the week `ymd` is in (null = this week). pushState, no reload; the board re-reads. */
function aeSetWeek(ymd) {
  aeUi.week = ymd && aeMonday(ymd) !== aeMonday(aeToday()) ? aeMonday(ymd) : null;
  aeUi.data = null;
  aeUi.msg = null;
  window.history.pushState({}, "", aeUrl());
  aePaint();
  aeLoad();
}

function aeRowBody(tr) {
  const v = (n) => { const el = tr.querySelector('[name="' + n + '"]'); return el ? el.value.trim() : ""; };
  return { name: v("name"), daily_capacity: Number(v("daily_capacity")), weekly_capacity: Number(v("weekly_capacity")),
    slack_user_id: v("slack_user_id") || null, notes: v("notes") || null };
}

async function aeWrite(p, okText) {
  const r = await p;
  aeUi.msg = r.ok ? { tone: "ok", text: okText(r) } : { tone: "err", text: "Not saved: " + String(r.error || "error").replace(/_/g, " ") };
  if (r.ok) aeUi.data = null; // capacities changed: the board re-reads
  await aeLoad();
}

function aeBind(root) {
  root.addEventListener("click", (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.classList.contains("ae-view")) return aeSetView(t.getAttribute("data-view"));
    if (t.classList.contains("ae-week-today")) return aeSetWeek(null);
    if (t.classList.contains("ae-week-btn")) return t.disabled ? undefined : aeSetWeek(t.getAttribute("data-week"));
    if (t.classList.contains("ae-refresh")) { aeUi.busy = null; aeUi.msg = null; return aeLoad(); }
    if (t.classList.contains("ae-seed")) return aeWrite(aeSend("/api/ae-roster/seed", "POST"), (r) => "Added " + r.added + " from bookings");
    const tr = t.closest("tr[data-ae]");
    if (!tr) return;
    const email = tr.getAttribute("data-ae");
    const path = "/api/ae-roster/" + encodeURIComponent(email);
    if (t.classList.contains("ae-save")) return aeWrite(aeSend(path, "PATCH", aeRowBody(tr)), () => "Saved " + email);
    if (t.classList.contains("ae-toggle")) {
      const on = t.getAttribute("data-active") !== "1";
      return aeWrite(aeSend(path, "PATCH", { active: on }), () => (on ? "Activated " : "Deactivated ") + email);
    }
  });
  root.addEventListener("submit", (e) => {
    const f = e.target.closest("form.ae-add");
    if (!f) return;
    e.preventDefault();
    const b = aeRowBody(f);
    b.email = (f.querySelector('[name="email"]').value || "").trim();
    delete b.notes;
    aeWrite(aeSend("/api/ae-roster", "POST", b), () => "Added " + b.email.toLowerCase());
  });
}

/** /ae-load (admin; the router draws viewForbidden for members). */
function viewAeLoad() {
  const remount = state.mounted !== "ae-load" || !$("#ae-root");
  state.mounted = "ae-load";
  aeUi.view = aeParseQuery(window.location.search);
  // A malformed ?week= is the current week; a real date out of range is sent, and the server's 400 is drawn.
  const week = aeParseWeek(window.location.search);
  if (week !== aeUi.week) { aeUi.week = week; aeUi.data = null; }
  if (remount) {
    aeUi.data = null; aeUi.roster = null; aeUi.busy = null; aeUi.msg = null;
    renderShell("ae-load", '<div id="ae-root">' + aeHead(aeUi.view) + '<div id="ae-body"></div></div>');
    const root = $("#ae-root");
    if (root) aeBind(root);
  }
  aePaint();
  aeLoad();
}

/** The Outbound page's "AE load" mini-panel: tomorrow's numbers + a link. */
async function aeMiniPanel(el) {
  if (!el) return;
  const d = await aeJson("/api/ae-load");
  if (!el.isConnected) return;
  if (!d.ok) { el.innerHTML = ""; return; }
  const s = d.summary || {};
  const more = (d.aes || []).filter((a) => a.can_take_more).map((a) => esc(a.name)).join(", ");
  el.innerHTML = '<a class="mh-fleet mh-fleet-compact ae-mini" href="/ae-load" aria-label="AE load">' +
    '<span class="mh-fleet-label">AE LOAD · TOMORROW</span><span><b>' + esc(s.tomorrow_total) + "</b> SDR demos</span><span><b>" +
    esc(s.at_capacity) + "</b> AEs at capacity</span><span><b>" + esc(s.free_slots_tomorrow) + "</b> free slots</span>" +
    (more ? '<span class="ae-mini-more">Can take more: ' + more + "</span>" : "") + '<span class="ae-mini-link">Open AE Load →</span></a>';
}
