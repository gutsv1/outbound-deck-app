/* Mailbox Performance (/mailbox-performance, admin only, 2026-12-04).
 * Every watched mailbox ranked by positive rate (positive leads / sent),
 * tie-broken by reply rate, plus a breakdown by workspace, lane, daily
 * sending limit or domain. src/mbxperf.ts computes every count; this file
 * filters, groups and draws. Every server string goes through esc(). */
"use strict";

const mpUi = { seq: 0, data: null, days: 7, group: "daily_limit", ws: "", lane: "", q: "", minSent: 50, limit: 100 };
const MP_GROUPS = [["daily_limit", "Daily limit"], ["workspace", "Workspace"], ["lane", "Lane"], ["domain", "Domain"]];
const mpPct = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2) + "%");
const mpRate = (n, s) => (s > 0 ? (n / s) * 100 : null);

function mpHead() {
  return '<div class="page-head rp-head cc-head"><div><h1 class="page-title">Mailbox Performance</h1><p class="page-sub">' +
    "Every mailbox ranked by <b>positive rate</b> (positive leads ÷ emails sent), ties broken by <b>reply rate</b> (replies ÷ sent). " +
    "Sent and replies come from Instantly; positives are replies tagged positive in Lead Responses (demo, meeting, info or pricing request).</p></div>" +
    '<div class="cc-actions">' + [7, 14, 30].map((d) => '<button class="btn-ghost mp-days' + (mpUi.days === d ? " is-on" : "") + '" data-d="' + d + '" type="button">Last ' + d + " days</button>").join("") +
    '<button class="btn-ghost mh-refresh mp-fresh" type="button">Refresh from Instantly</button></div></div>';
}

function mpFiltered(d) {
  const q = mpUi.q.trim().toLowerCase();
  return d.rows.filter((r) => (!mpUi.ws || r.workspace === mpUi.ws) && (!mpUi.lane || r.lane === mpUi.lane) &&
    (!q || r.email.includes(q) || r.domain.includes(q)));
}

function mpSum(rows) {
  const t = { n: rows.length, active: 0, limit: 0, sent: 0, replies: 0, positives: 0 };
  for (const r of rows) {
    t.limit += Number(r.daily_limit || 0); t.sent += r.sent; t.replies += r.replies; t.positives += r.positives;
    if (r.sent > 0) t.active++;
  }
  return t;
}

function mpKpis(t) {
  const k = [["Mailboxes", nfmt(t.n)], ["Sending", nfmt(t.active)], ["Daily limit (total)", nfmt(t.limit)], ["Sent", nfmt(t.sent)],
    ["Replies", nfmt(t.replies)], ["Positives", nfmt(t.positives)], ["Positive rate", mpPct(mpRate(t.positives, t.sent))], ["Reply rate", mpPct(mpRate(t.replies, t.sent))]];
  return '<div class="cc-kpis">' + k.map(([l, v]) => '<div class="cc-kpi"><span>' + esc(l) + "</span><b>" + esc(v) + "</b></div>").join("") + "</div>";
}

function mpBreakdown(rows) {
  const g = mpUi.group; const by = new Map();
  for (const r of rows) {
    const key = g === "daily_limit" ? (r.daily_limit === null ? "—" : String(r.daily_limit)) : String(r[g] || "—");
    const l = by.get(key) || []; l.push(r); by.set(key, l);
  }
  const groups = [...by.entries()].map(([k, l]) => Object.assign({ key: k }, mpSum(l)));
  groups.forEach((x) => { x.pr = mpRate(x.positives, x.sent); x.rr = mpRate(x.replies, x.sent); x.per = x.active ? x.sent / x.active / mpUi.data.days : null; });
  const v = (x) => (x === null ? -1 : x);
  if (g === "daily_limit") groups.sort((a, b) => (a.key === "—") - (b.key === "—") || Number(a.key) - Number(b.key));
  else groups.sort((a, b) => v(b.pr) - v(a.pr) || v(b.rr) - v(a.rr) || b.sent - a.sent);
  const tabs = MP_GROUPS.map(([k, l]) => '<button class="btn-ghost mp-group' + (g === k ? " is-on" : "") + '" data-g="' + k + '" type="button">' + esc(l) + "</button>").join("");
  const body = groups.slice(0, 200).map((x) => "<tr><th>" + esc(x.key) + "</th><td>" + nfmt(x.n) + "</td><td>" + nfmt(x.active) + "</td><td>" + nfmt(x.limit) +
    "</td><td>" + (x.per === null ? "—" : nfmt(Math.round(x.per))) + "</td><td>" + nfmt(x.sent) + "</td><td>" + nfmt(x.replies) + "</td><td>" + nfmt(x.positives) +
    '</td><td class="mp-key">' + esc(mpPct(x.pr)) + "</td><td>" + esc(mpPct(x.rr)) + "</td></tr>").join("");
  return '<section class="mp-sec"><div class="mp-sec-h"><h2>Breakdown by</h2>' + tabs + "</div>" +
    '<div class="cc-wrap"><table class="fn-table mp-table"><thead><tr><th>' + esc(MP_GROUPS.find(([k]) => k === g)[1]) +
    "</th><th>Mailboxes</th><th>Sending</th><th>Daily limit</th><th>Sent / mailbox / day</th><th>Sent</th><th>Replies</th><th>Positives</th><th>Positive rate</th><th>Reply rate</th></tr></thead><tbody>" +
    body + "</tbody></table></div></section>";
}

function mpRanking(rows) {
  const ranked = rows.filter((r) => r.sent >= mpUi.minSent);
  const low = rows.length - ranked.length;
  const shown = ranked.slice(0, mpUi.limit);
  const body = shown.map((r, i) => '<tr><td class="mp-rank">' + (i + 1) + '</td><th><span class="mp-email">' + esc(r.email) + "</span>" +
    '<small class="mh-lvl mh-lvl-' + esc(r.level) + '">' + esc(r.level) + "</small></th><td>" + esc(r.workspace) + "</td><td>" + esc(r.lane) +
    "</td><td>" + (r.daily_limit === null ? "—" : nfmt(r.daily_limit)) + "</td><td>" + nfmt(r.sent) + "</td><td>" + nfmt(r.replies) +
    "</td><td>" + nfmt(r.positives) + '</td><td class="mp-key">' + esc(mpPct(r.positive_rate)) + "</td><td>" + esc(mpPct(r.reply_rate)) + "</td></tr>").join("");
  const more = ranked.length > shown.length ? '<button class="btn-ghost mp-more" type="button">Show ' + Math.min(100, ranked.length - shown.length) + " more (" + nfmt(ranked.length - shown.length) + " left)</button>" : "";
  return '<section class="mp-sec"><div class="mp-sec-h"><h2>Mailbox ranking</h2><label class="mp-min">Min. sent <input class="mp-minsent" type="number" min="0" step="10" value="' +
    mpUi.minSent + '"></label><span class="panel-note">' + nfmt(ranked.length) + " ranked · " + nfmt(low) + " below the minimum or not sending</span></div>" +
    '<div class="cc-wrap"><table class="fn-table mp-table"><thead><tr><th>#</th><th>Mailbox</th><th>Workspace</th><th>Lane</th><th>Daily limit</th><th>Sent</th><th>Replies</th><th>Positives</th><th>Positive rate ▼</th><th>Reply rate</th></tr></thead><tbody>' +
    (body || '<tr><td colspan="10" class="panel-note">No mailbox matches.</td></tr>') + "</tbody></table></div>" + more + "</section>";
}

function mpFilters(d) {
  const lanes = [...new Set(d.rows.map((r) => r.lane))].sort();
  const opt = (v, l, cur) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + ">" + esc(l) + "</option>";
  return '<div class="mp-filters"><select class="mp-ws">' + opt("", "All workspaces", mpUi.ws) + d.workspaces.map((w) => opt(w, w, mpUi.ws)).join("") + "</select>" +
    '<select class="mp-lane">' + opt("", "All lanes", mpUi.lane) + lanes.map((l) => opt(l, l, mpUi.lane)).join("") + "</select>" +
    '<input class="mp-q" type="search" placeholder="Search mailbox or domain" value="' + esc(mpUi.q) + '"></div>';
}

function mpPaint() {
  const body = $("#mp-body");
  if (!body) return;
  const head = $("#mp-headwrap"); if (head) head.innerHTML = mpHead();
  const d = mpUi.data;
  if (!d) { body.innerHTML = typeof mhSkeletons === "function" ? mhSkeletons() : '<p class="panel-note">Loading…</p>'; return; }
  if (!d.ok) { body.innerHTML = '<p class="panel-note">Could not load mailbox performance (' + esc(d.error || "error") + ").</p>"; return; }
  const rows = mpFiltered(d);
  const c = d.coverage; const cov = c.positives ? Math.round((c.positives_attributed / c.positives) * 100) : 100;
  const warn = cov < 90 ? ' <span class="cc-warn">Only ' + cov + "% of positive replies in this window are matched to a mailbox yet (" + nfmt(c.positives_attributed) + " of " + nfmt(c.positives) +
    "); the rest are being resolved from Instantly every minute, so positive rates will rise until it catches up.</span>" : "";
  const errs = d.instantly.errors.length ? ' · <span class="cc-miss">Instantly issues: ' + esc(d.instantly.errors.join(", ")) + "</span>" : "";
  body.innerHTML = '<p class="fn-range"><b>' + esc(d.from) + " → " + esc(d.to) + "</b> · Instantly read " + esc(new Date(d.instantly.at).toLocaleString()) + errs + warn + "</p>" +
    '<div id="mp-filterbar">' + mpFilters(d) + '</div><div id="mp-data">' + mpData(rows) + "</div>";
}

function mpData(rows) { return mpKpis(mpSum(rows)) + mpBreakdown(rows) + mpRanking(rows); }
function mpRepaintData() { const el = $("#mp-data"); if (el && mpUi.data && mpUi.data.ok) el.innerHTML = mpData(mpFiltered(mpUi.data)); }

async function mpLoad(fresh) {
  const seq = ++mpUi.seq;
  mpUi.data = null; mpPaint();
  let d;
  try {
    const res = await api("/api/mailboxes/performance?days=" + mpUi.days + (fresh ? "&fresh=1" : ""));
    d = (await res.json().catch(() => null)) || { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (seq !== mpUi.seq) return;
  mpUi.data = d; mpPaint();
}

function mpBind(root) {
  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("mp-days")) { mpUi.days = Number(b.getAttribute("data-d")); mpUi.limit = 100; return mpLoad(false); }
    if (b.classList.contains("mp-fresh")) return mpLoad(true);
    if (b.classList.contains("mp-group")) { mpUi.group = b.getAttribute("data-g"); return mpRepaintData(); }
    if (b.classList.contains("mp-more")) { mpUi.limit += 100; return mpRepaintData(); }
  });
  root.addEventListener("change", (e) => {
    const t = e.target;
    if (t.classList.contains("mp-ws")) { mpUi.ws = t.value; mpUi.limit = 100; mpRepaintData(); }
    if (t.classList.contains("mp-lane")) { mpUi.lane = t.value; mpUi.limit = 100; mpRepaintData(); }
    if (t.classList.contains("mp-minsent")) { mpUi.minSent = Math.max(0, Number(t.value) || 0); mpUi.limit = 100; mpRepaintData(); }
  });
  root.addEventListener("input", (e) => {
    if (e.target.classList.contains("mp-q")) { mpUi.q = e.target.value; mpUi.limit = 100; mpRepaintData(); }
  });
}

function viewMailboxPerformance() {
  const remount = state.mounted !== "mailbox-performance" || !$("#mp-root");
  state.mounted = "mailbox-performance";
  if (remount) {
    renderShell("mailbox-performance", '<div id="mp-root"><div id="mp-headwrap">' + mpHead() + '</div><div id="mp-body"></div></div>');
    const root = $("#mp-root");
    if (root) mpBind(root);
  }
  mpLoad(false);
}
