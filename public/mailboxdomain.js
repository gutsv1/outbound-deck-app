/* Mailbox Health domain drill-down (/mailboxes/:domain, MH-11, mockup D;
 * TASK-004-017).
 *
 * GET /api/mailboxes/domains/:domain owns every judgement: the domain and
 * mailbox levels, each component's level (D2), badges, stale (D4), DNS
 * states, the 30-day points, `today`, the DNS check time and the "needs N
 * to rate" note. This file only DRAWS them: no threshold, no clock, no timer
 * (MH-UI-U-007, spec 20). A component's colour is its server level -> class.
 *
 * The breadcrumb returns to the Mailboxes list the admin came from with its
 * filters and scroll (GAP-D8): Back when that list is the previous history
 * entry, else a fresh /mailboxes. Render helpers are DOM-free; every server
 * string goes through esc(). Loading this file only declares names. */
"use strict";

const MD_COMPONENTS = [["bounces", "Bounces"], ["spam", "Spam"], ["warmup", "Warmup"], ["dns", "DNS"], ["dead_threads", "Dead threads"]];
const MD_DNS = [["spf", "SPF"], ["dkim", "DKIM"], ["dmarc", "DMARC"]];
/** The server's DNS state -> chip words (mockup D); anything else = unknown. */
const MD_DNS_WORD = { pass: "✓", fail: "✗ missing", unknown: "not verifiable" };
const MD_DOMAIN_RE = /^[a-z0-9.-]{1,253}$/;

// domain: the screen's domain ("" = invalid, never fetched); label: what
// the heading shows; data: last body; back: the list to return to
// {qs, y, prev} (prev = that list is the previous history entry); seq: the
// last load wins; busy: Retry ignores a double-click.
const mdUi = { domain: "", label: "", data: null, back: null, seq: 0, busy: false };

/** URL segment -> domain ("" = cannot be one; no request is made). Decoded
 *  once and lower-cased, like the server (DRILL-INT-002, DRILL-E2E-006). */
function mdDomainOf(seg) {
  let d;
  try { d = decodeURIComponent(String(seg || "")); } catch (err) { return ""; }
  d = d.trim().toLowerCase();
  return MD_DOMAIN_RE.test(d) && d.split(".").every(Boolean) ? d : "";
}

/** "2026-10-03" -> "Oct 3" (UTC day as sent; MONTHS is app.js's). */
function mdDay(day) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(day || ""));
  return m && MONTHS[Number(m[1]) - 1] ? MONTHS[Number(m[1]) - 1] + " " + Number(m[2]) : String(day || "");
}

/** One component bar (DRILL-U-001/002): width = the server's 0..1 value,
 *  colour = the server's component level (D2). No value = hatched
 *  "unrated", never 0%. */
function mdComponent(m, key, label) {
  const v = (m.components || {})[key];
  const lv = (m.component_levels || {})[key];
  const none = v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ||
    (Array.isArray(m.unrated_components) && m.unrated_components.includes(key));
  const name = '<span class="md-comp-name">' + label + "</span>";
  if (none) {
    return '<div class="md-comp is-unrated" data-comp="' + key + '">' + name +
      '<span class="md-bar mh-hp-unrated"><i></i></span><span class="md-comp-val">unrated</span></div>';
  }
  const pct = Math.round(mhWidth(Number(v) * 100));
  return '<div class="md-comp ' + mhLevelClass(lv) + '" data-comp="' + key + '" data-level="' + esc(lv) + '">' + name +
    '<span class="md-bar"><i style="width:' + pct + '%"></i></span><span class="md-comp-val">' + pct + "%</span></div>";
}

/** DNS chip (DRILL-U-005): pass green, fail red, anything else grey. */
function mdDnsChip(key, label, v) {
  const st = mhHas(MD_DNS_WORD, v) ? v : "unknown";
  return '<span class="md-dns md-dns-' + st + '" data-dns="' + key + '">' + label + " " + MD_DNS_WORD[st] + "</span>";
}

/** Spamhaus DBL chip: listed red, clean green, never checked grey. */
function mdDblChip(dbl) {
  const st = dbl && (dbl.state === "listed" || dbl.state === "clean") ? dbl.state : "unknown";
  const cls = st === "listed" ? "fail" : st === "clean" ? "pass" : "unknown";
  const word = st === "listed" ? "\u2717 listed" : st === "clean" ? "\u2713" : "not checked";
  return '<span class="md-dns md-dns-' + cls + '" data-dns="dbl">Spamhaus DBL ' + word + "</span>";
}

/** "Spamhaus DBL: spam (127.0.1.2) · listed since 2 Nov 18:40 UTC · checked ..." */
function mdDblNote(dbl) {
  if (!dbl) return "";
  const parts = [];
  if (dbl.state === "listed") parts.push("Spamhaus DBL: " + (dbl.code_text || "listed"));
  if (dbl.state === "listed" && dbl.listed_text) parts.push("listed since " + dbl.listed_text);
  if (dbl.checked_text) parts.push("checked " + dbl.checked_text);
  if (dbl.error) parts.push("last lookup " + dbl.error + " (state kept)");
  return parts.length ? '<p class="md-dns-note md-dbl-note">' + esc(parts.join(" \u00b7 ")) + "</p>" : "";
}

/** The server's badges; shadow_bench / benched carry their live counts
 *  ("2 SHADOW BENCH"). STALE from `stale`, UNRATED from the level. */
function mdBadges(o, extra) {
  const out = o.stale ? ['<span class="mh-badge mh-b-stale">STALE</span>'] : [];
  const bc = o.bench_counts || {};
  for (const b of Array.isArray(o.badges) ? o.badges : []) {
    const def = mhHas(MH_BADGES, b) ? MH_BADGES[b] : [String(b).replace(/_/g, " ").toUpperCase(), "mh-b-other"];
    const c = mhScoreOf(b === "shadow_bench" ? bc.would_bench : b === "benched" ? bc.paused : null);
    const text = b === "dbl_listed" ? mhDblLabel(o.dbl) : def[0];
    out.push('<span class="mh-badge ' + def[1] + '">' + esc((c ? nfmt(c) + " " : "") + text) + "</span>");
  }
  if (extra) out.push(extra);
  return out.length ? '<span class="mh-badges">' + out.join("") + "</span>" : "";
}

/** One mailbox (DRILL-U-006, mockup D): persona, sends, bounce, spam,
 *  threads gone and the rating note are the server's numbers and words. */
function mdMailbox(m) {
  const n = mhScoreOf(m.score);
  const facts = [m.first_name ? "Persona: " + m.first_name : "", mhCount(m.sent_7d, "send", "sends")];
  // An unrated mailbox's bounce rate is not a judgement yet (drill minor).
  if (m.level !== "unrated" && mhPct(m.bounce_rate) !== "—") facts.push(mhPct(m.bounce_rate) + " bounce");
  if (mhScoreOf(m.spam_14d)) facts.push(mhCount(m.spam_14d, "spam report", "spam reports"));
  if (mhScoreOf(m.threads_gone_7d)) facts.push(mhCount(m.threads_gone_7d, "thread gone", "threads gone"));
  if (m.rate_note) facts.push(m.rate_note);
  const unrated = m.level === "unrated" ? '<span class="mh-badge mh-b-unrated">UNRATED</span>' : "";
  const bench = mhBenchBadge(m.bench);
  return '<article class="md-mbx ' + mhLevelClass(m.level) + (m.stale ? " is-stale" : "") + '" data-email="' + esc(m.email) + '">' +
    '<div class="md-mbx-id"><b class="md-mbx-email" title="' + esc(m.email) + '">' + mhAddr(m.email) + '</b><span class="md-mbx-facts">' +
    facts.filter(Boolean).map(esc).join(" · ") + "</span>" + mdBadges({ stale: m.stale }, bench + unrated) + "</div>" +
    '<div class="md-mbx-hp"><span class="md-hp-label"><span>HP</span><b>' + (n === null ? "—" : n + " / 100") + "</b></span>" +
    mhHpBar(n, m.level, "HP " + (m.email || "")) + "</div>" +
    '<div class="md-comps">' + MD_COMPONENTS.map((c) => mdComponent(m, c[0], c[1])).join("") + "</div></article>";
}

/** 30-day trend (DRILL-U-003/004): an inline SVG polyline over the server's
 *  points in their order; a null score (unrated day) breaks the line, a
 *  lone point is a dot. Labels: first day and the last point, "today" when
 *  the server says that day is today. No chart library, no thresholds. */
function mdTrend(points, today) {
  const pts = (Array.isArray(points) ? points : []).filter((p) => p && typeof p.day === "string");
  if (!pts.length) return '<p class="md-trend-empty">No history yet</p>';
  const W = 280, H = 56;
  const r1 = (v) => Math.round(v * 10) / 10;
  const xy = pts.map((p, i) => {
    const s = mhScoreOf(p.score);
    return s === null ? null : [r1(pts.length > 1 ? (i * W) / (pts.length - 1) : W), r1(H - (mhWidth(s) * H) / 100)];
  });
  const runs = [];
  let cur = [];
  for (const p of xy.concat([null])) { if (p) cur.push(p); else if (cur.length) { runs.push(cur); cur = []; } }
  const marks = runs.map((r) => r.length > 1
    ? '<polyline class="md-trend-line" points="' + r.map((p) => p.join(",")).join(" ") + '"/>'
    : '<circle class="md-trend-dot" cx="' + r[0][0] + '" cy="' + r[0][1] + '" r="2.5"/>').join("");
  const lab = (p, isLast) => (isLast && p.day === today ? "today" : mdDay(p.day)) + " · " +
    (mhScoreOf(p.score) === null ? "—" : mhScoreOf(p.score));
  const first = lab(pts[0], pts.length === 1), last = lab(pts[pts.length - 1], true);
  return '<svg class="md-trend" viewBox="-3 -3 ' + (W + 6) + " " + (H + 6) + '" preserveAspectRatio="none" role="img" aria-label="' +
    esc("30-day trend: " + first + (pts.length > 1 ? " to " + last : "")) + '">' + marks + "</svg>" +
    '<div class="md-trend-labels"><span>' + esc(first) + "</span>" + (pts.length > 1 ? "<span>" + esc(last) + "</span>" : "") + "</div>";
}

/** Domain header card (DRILL-U-007, mockup D): HP, badges, DNS chips with
 *  the server's detail note, and the 30-day trend. */
function mdHeader(d, today) {
  const n = mhScoreOf(d.score);
  const dns = d.dns || {};
  const checked = dns.checked_text ? "DNS · CHECKED " + String(dns.checked_text).toUpperCase() : "DNS · NOT CHECKED YET";
  return '<section class="panel md-domain ' + mhLevelClass(d.level) + '" aria-label="Domain health">' +
    '<div class="md-col md-col-hp"><div class="md-label-row"><span class="md-label">DOMAIN HP</span><b class="md-score">' +
    (n === null ? "—" : n + " / 100") + "</b></div>" + mhHpBar(n, d.level, "Domain HP") + mdBadges(d) + "</div>" +
    '<div class="md-col md-col-dns"><div class="md-label">' + esc(checked) + '</div><div class="md-dns-row">' +
    MD_DNS.map((x) => mdDnsChip(x[0], x[1], dns[x[0]])).join("") + mdDblChip(d.dbl) + "</div>" +
    (dns.detail ? '<p class="md-dns-note">' + esc(dns.detail) + "</p>" : "") + mdDblNote(d.dbl) + "</div>" +
    '<div class="md-col md-col-trend"><div class="md-label">30-DAY TREND</div>' + mdTrend(d.history_30d, today) + "</div></section>";
}

/** "Mailboxes / westpeakorder.example": the list it came from, filters kept. */
function mdCrumb(domain, back) {
  const href = "/mailboxes" + (back && back.qs ? "?" + back.qs : "");
  return '<nav class="md-crumb" aria-label="Breadcrumb"><a class="md-back" href="' + esc(href) + '" data-focus-key="md-back">Mailboxes</a>' +
    ' / <span aria-current="page">' + esc(domain) + "</span></nav>";
}

function mdNotFound(domain) {
  return '<div class="panel md-missing" data-error="not_found"><div class="stub"><h3>No domain called “' + esc(domain) +
    "”</h3><p>It is not in the last sweep — check the spelling, or it may have been removed from Instantly.</p>" +
    '<p><a href="/mailboxes">Back to Mailboxes</a></p></div></div>';
}

function mdError(code) {
  return '<div class="panel mh-error md-error" data-error="' + esc(code || "mailboxes_unavailable") + '"><div class="degraded">' +
    "<h3>This domain’s health is unavailable right now</h3><p>The health data could not be read. Try again in a minute.</p>" +
    '<button class="btn-ghost md-retry" type="button" data-focus-key="md-retry">Retry</button></div></div>';
}

/** The whole screen for one body: null = loading, ok:false = not found or
 *  the error panel with Retry, else mockup D. */
function mdPageHtml(data, domain, back) {
  const head = (sub) => mdCrumb(domain, back) + '<div class="page-head md-head"><div><h1 class="page-title">' + esc(domain || "Unknown domain") +
    "</h1>" + (sub ? '<p class="page-sub">' + sub + "</p>" : "") + "</div></div>";
  if (!domain || (data && data.ok === false && data.error === "not_found")) return head("") + mdNotFound(domain);
  if (!data) return head("") + mhSkeletons();
  if (data.ok === false || !data.domain) return head("") + mdError(data.error);
  const d = data.domain;
  const mbs = Array.isArray(data.mailboxes) ? data.mailboxes.filter(Boolean) : [];
  const sub = [d.workspace ? d.workspace + " workspace" : "", d.lane ? d.lane + " lane" : "",
    mhCount(d.mailboxes, "mailbox", "mailboxes") + " (" + mhNum(d.rated) + " rated)"].filter(Boolean).map(esc).join(" · ");
  const stale = d.stale ? '<div class="notice notice-warn md-stale" role="status"><p><strong>Data may be out of date.</strong> ' +
    esc(d.workspace ? "The " + d.workspace + " workspace" : "This workspace") +
    " has not had a clean read recently; these numbers are from its last good sweep.</p></div>" : "";
  const capped = d.capped ? '<p class="md-capped">Showing ' + mhNum(d.mailboxes_shown) + " of " + mhCount(d.mailboxes, "mailbox", "mailboxes") +
    ' · <a href="/mailboxes?view=table&amp;q=' + esc(encodeURIComponent(d.domain || domain)) + '">open the table</a> for the rest</p>' : "";
  return head(sub) + stale + mdHeader(d, data.today) + '<div class="mh-layout md-layout"><div class="mh-main">' +
    '<h2 class="md-section">MAILBOXES (WORST FIRST)</h2>' + capped + '<div class="md-mbxs">' + mbs.map(mdMailbox).join("") + "</div></div>" +
    mhFeed(data.events, d.domain || domain) + "</div>";
}

// -- Loading and wiring ----------------------------------------------------------

/** Breadcrumb (GAP-D8, DRILL-E2E-005): Back when the list is the previous
 *  history entry (filters and scroll come back with it), else open the
 *  remembered list URL. Handled here so the shell's link router doesn't
 *  push a second entry. */
function mdBack(ev) {
  if (ev && ev.preventDefault) ev.preventDefault();
  if (ev && ev.stopPropagation) ev.stopPropagation();
  const b = mdUi.back;
  if (b && b.prev && typeof window.history.back === "function") return window.history.back();
  navigate("/mailboxes" + (b && b.qs ? "?" + b.qs : ""));
}

function mdPaint() {
  const root = $("#md-root");
  if (!root) return;
  renderKeepFocus(root, () => {
    root.innerHTML = mdPageHtml(mdUi.data, mdUi.label, mdUi.back);
    root.querySelectorAll(".md-back").forEach((a) => a.addEventListener("click", mdBack));
    root.querySelectorAll(".md-retry").forEach((b) => b.addEventListener("click", () => { if (!mdUi.busy) mdLoad(); }));
  });
}

/** One GET per load; the last load wins (a late answer for the previous
 *  domain never paints, DRILL-E2E-004). */
async function mdLoad() {
  if (state.mounted !== "mailboxdomain" || !mdUi.domain) return;
  const seq = ++mdUi.seq;
  const domain = mdUi.domain;
  mdUi.busy = true;
  const body = await mhFetch("/api/mailboxes/domains/" + encodeURIComponent(domain));
  if (seq !== mdUi.seq) return;
  mdUi.busy = false;
  if (body === null || state.mounted !== "mailboxdomain" || mdUi.domain !== domain) return;
  if (body.ok === false && body.error === "admin_required") return viewForbidden("Mailboxes", SDROPS_WHY);
  mdUi.data = body;
  mdPaint();
}

/** /mailboxes/:domain (admin; the router draws viewForbidden for members).
 *  Coming from the list remembers its URL state and scroll for the way
 *  back; a mixed-case or trailing-slash link is rewritten to the canonical
 *  URL without a new history entry (DRILL-E2E-006). */
function viewMailboxDomain(seg) {
  const domain = mdDomainOf(seg);
  if (state.mounted === "mailboxes") {
    mdUi.back = { qs: mhQueryString(mhUi.st), y: Number(window.scrollY) || 0, prev: true };
    mhUi.restore = { qs: mdUi.back.qs, y: mdUi.back.y };
  } else if (state.mounted === "mailboxdomain" && mdUi.back) {
    mdUi.back = Object.assign({}, mdUi.back, { prev: false }); // the previous entry is another domain
  } else {
    mdUi.back = null;
  }
  let raw = String(seg || "");
  try { raw = decodeURIComponent(raw); } catch (err) { /* shown as typed */ }
  const canon = "/mailboxes/" + encodeURIComponent(domain);
  if (domain && window.location.pathname !== canon) window.history.replaceState({}, "", canon);
  state.mounted = "mailboxdomain";
  mdUi.seq++; // an answer for the previous domain is now late
  mdUi.busy = false;
  mdUi.domain = domain;
  mdUi.label = domain || raw.slice(0, 253);
  mdUi.data = domain ? null : { ok: false, error: "not_found" };
  renderShell("mailboxes", '<div id="md-root"></div>');
  mdPaint();
  if (window.scrollTo) window.scrollTo(0, 0);
  mdLoad();
}
