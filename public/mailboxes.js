/* Mailbox Health screen (/mailboxes, MH-11). TASK-004-015: the game view;
 * TASK-004-016: the Cards | Table | Would-have-acted toggle and the table;
 * TASK-004-017: the Would-have-acted list (public/mailboxactions.js) and
 * the drill-down (/mailboxes/:domain, public/mailboxdomain.js).
 *
 * The server (src/mailboxes.ts + src/mbx*.ts) owns every judgement: level,
 * badges, stale, banner text and fix, "6 min ago", feed labels and deltas.
 * This file only REPEATS them (D2, MH-UI-U-007): no health threshold lives
 * here, and a level or severity it does not know paints neutral.
 *
 * No polling (spec 20, U1): data loads on navigation and on Refresh -- also in
 * the first-scan state, which is how an admin sees the first sweep land.
 * View state lives in the URL (?view=cards|table&sort&dir&level&workspace&
 * lane&q&offset&tab=actions&type&days); the table and Would-have-acted
 * views (TASK-004-016/017) read the same state. Render helpers are DOM-free string
 * builders; every server string goes through esc(). Loading this file only
 * declares names: no listener, timer or DOM read at load (audit.ui.013). */
"use strict";

/** Cards page size = the server's MH_CARDS_LIMIT default (Show 60 more). */
const MH_PAGE = 60;
const MH_CARD_SORTS = [["worst", "Sort: worst first"], ["best", "Sort: best first"], ["name", "Sort: name"]];
const MH_TABLE_SORTS = ["score", "bounce_rate", "sent_7d", "spam_14d", "warmup", "email", "domain", "workspace", "lane", "updated"];
const MH_LEVELS = [["red", "Red"], ["yellow", "Yellow"], ["green", "Green"], ["unrated", "Unrated"]];
const MH_DEFAULTS = { view: "cards", sort: "worst", dir: "asc", level: "", workspace: "", lane: "", q: "", offset: 0, tab: "",
  type: "all", days: "7" };
/** Would-have-acted filters: the server's type and days= vocabularies. */
const MH_ACT_TYPES = ["all", "bench", "right_mailbox", "persona_name"];
const MH_ACT_DAYS = ["1", "7", "30"];
const MH_KEY_RE = /^[a-z0-9_-]{1,64}$/;

// st: URL state; data: last summary body; domains: cards shown (Show more
// appends); refocus: focus key for the next paint; seq: the last load wins.
// tbl: last /table body; sorts: each view's last sort, kept apart (GAP-UI-6);
// busy: a load is in flight, so a second Refresh click asks nothing;
// restore: {qs, y} the list had when a drill-down opened (GAP-D8).
const mhUi = { st: Object.assign({}, MH_DEFAULTS), data: null, domains: [], total: 0, refocus: null, seq: 0, more: false,
  tbl: null, sorts: {}, busy: false, restore: null };

const mhHas = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

// -- URL state (UI-U-008) ---------------------------------------------------

/** ?query -> state. Junk drops to the default, never an error (UI-E2E-027).
 *  `sort` reads in the vocabulary of its view (GAP-UI-6). */
function mhParseQuery(search) {
  const q = new URLSearchParams(search || "");
  const one = (k) => { const v = q.get(k); return v === null ? "" : v; };
  const st = Object.assign({}, MH_DEFAULTS);
  if (one("view") === "table") st.view = "table";
  const sorts = st.view === "table" ? MH_TABLE_SORTS : MH_CARD_SORTS.map((s) => s[0]);
  st.sort = sorts.includes(one("sort")) ? one("sort") : sorts[0];
  st.dir = one("dir") === "desc" ? "desc" : "asc";
  if (MH_LEVELS.some((l) => l[0] === one("level"))) st.level = one("level");
  for (const k of ["workspace", "lane"]) if (MH_KEY_RE.test(one(k))) st[k] = one(k);
  st.q = one("q").trim().slice(0, 100);
  st.offset = /^\d{1,7}$/.test(one("offset")) ? Number(one("offset")) : 0;
  if (one("tab") === "actions") st.tab = "actions";
  if (MH_ACT_TYPES.includes(one("type"))) st.type = one("type");
  if (MH_ACT_DAYS.includes(one("days"))) st.days = one("days");
  return st;
}

/** state -> "a=b&c=d" (no "?"); defaults are left out, so the default state
 *  is "" (a bare /mailboxes). encodeURIComponent, so a space is %20. */
function mhQueryString(st) {
  const parts = [];
  const add = (k, v) => parts.push(k + "=" + encodeURIComponent(v));
  const table = st.view === "table";
  if (table) add("view", "table");
  if (st.sort && st.sort !== (table ? MH_TABLE_SORTS[0] : MH_DEFAULTS.sort)) add("sort", st.sort);
  if (table && st.dir === "desc") add("dir", "desc");
  for (const k of ["level", "workspace", "lane", "q"]) if (st[k]) add(k, st[k]);
  if (st.offset > 0) add("offset", String(st.offset));
  if (st.tab === "actions") add("tab", "actions");
  // type / days belong to the Would-have-acted tab only.
  if (st.tab === "actions" && st.type && st.type !== "all") add("type", st.type);
  if (st.tab === "actions" && st.days && st.days !== "7") add("days", st.days);
  return parts.join("&");
}

/** An /api/mailboxes* path carrying the cards filters (+ `extra`). */
function mhApiPath(base, st, extra) {
  const qs = mhQueryString({ view: "cards", sort: st.sort, dir: "asc", level: st.level, workspace: st.workspace,
    lane: st.lane, q: st.q, offset: 0, tab: "" });
  const all = [qs, extra].filter(Boolean).join("&");
  return base + (all ? "?" + all : "");
}

// -- Render helpers (DOM-free) ------------------------------------------------

/** The server's level -> a CSS class. Unknown levels paint neutral. */
function mhLevelClass(level) {
  return MH_LEVELS.some((l) => l[0] === level) ? "mh-lvl-" + level : "mh-lvl-none";
}
function mhScoreOf(v) {
  return v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v));
}
function mhNum(v) {
  return v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? "—" : nfmt(Number(v));
}
function mhCount(n, one, many) {
  return mhNum(n) + " " + (Number(n) === 1 ? one : many);
}
const mhWidth = (n) => Math.max(0, Math.min(100, n));

/** HP bar (UI-U-001): a meter coloured by the SERVER's level only. Unrated
 *  (or no score) is the hatched bar with no number. */
function mhHpBar(score, level, label) {
  const n = mhScoreOf(score);
  const name = ' role="meter" aria-label="' + esc(label || "HP") + '" aria-valuemin="0" aria-valuemax="100"';
  if (n === null || level === "unrated") return '<div class="mh-hp mh-hp-unrated"' + name + ' aria-valuetext="Unrated"><i></i></div>';
  return '<div class="mh-hp ' + mhLevelClass(level) + '"' + name + ' aria-valuenow="' + n + '"><i style="width:' + mhWidth(n) + '%"></i></div>';
}

const MH_BADGES = {
  critical: ["CRITICAL", "mh-b-crit"], dbl_listed: ["SPAMHAUS DBL", "mh-b-dbl"], shadow_bench: ["SHADOW BENCH", "mh-b-shadow"], benched: ["BENCHED", "mh-b-bench"],
  dmarc_missing: ["DMARC MISSING", "mh-b-dmarc"], unrated: ["UNRATED", "mh-b-unrated"],
};

/** "SPAMHAUS DBL 127.0.1.2": the server's DBL codes beside the badge. */
function mhDblLabel(dbl) {
  const codes = dbl && Array.isArray(dbl.codes) ? dbl.codes : [];
  return "SPAMHAUS DBL" + (codes.length ? " " + codes.join(" ") : "");
}

/** A table row's DBL badge, "" unless listed: short "DBL" (the email column
 *  must not widen the table), the server's code words in the title. */
function mhDblBadge(dbl) {
  if (!dbl || dbl.state !== "listed") return "";
  return '<span class="mh-badge mh-b-dbl" title="Spamhaus DBL: ' + esc(dbl.code_text || "listed") + '">DBL</span>';
}

/** Badges from the server's `badges` array only (A3, UI-U-002); STALE from
 *  the server's `stale`. An unknown badge key is shown, not dropped. */
function mhBadges(card) {
  const out = card.stale ? ['<span class="mh-badge mh-b-stale">STALE</span>'] : [];
  for (const b of Array.isArray(card.badges) ? card.badges : []) {
    const def = mhHas(MH_BADGES, b) ? MH_BADGES[b] : [String(b).replace(/_/g, " ").toUpperCase(), "mh-b-other"];
    const paused = b === "benched" && card.bench_counts ? mhScoreOf(card.bench_counts.paused) : null;
    const text = b === "dbl_listed" ? mhDblLabel(card.dbl) : def[0];
    out.push('<span class="mh-badge ' + def[1] + '">' + esc(text + (paused ? " " + nfmt(paused) : "")) + "</span>");
  }
  return out.length ? '<span class="mh-badges">' + out.join("") + "</span>" : "";
}

/** One domain card (mockup A); the whole card links to the drill-down. */
function mhDomainCard(d) {
  const n = mhScoreOf(d.score);
  const meta = [d.workspace, d.lane].filter(Boolean).concat(mhCount(d.mailboxes, "mailbox", "mailboxes")).map(esc).join(" · ");
  return '<a class="mh-card ' + mhLevelClass(d.level) + (d.stale ? " is-stale" : "") + '" href="/mailboxes/' +
    esc(encodeURIComponent(d.domain || "")) + '" data-domain="' + esc(d.domain) + '" data-focus-key="mh-card:' + esc(d.domain) + '">' +
    '<span class="mh-card-name">' + esc(d.domain) + '</span><span class="mh-card-meta">' + meta + "</span>" +
    '<span class="mh-card-hp"><span>HP</span><b>' + (n === null ? "—" : n + " / 100") + "</b></span>" +
    mhHpBar(n, d.level, "HP " + (d.domain || "")) + mhBadges(d) + "</a>";
}

/** GUARDS SHADOW / BENCH SHADOW, read from `modes` (never hard-coded). */
function mhModeChips(modes) {
  const m = modes || {};
  return ["guards", "bench"].filter((k) => m[k]).map((k) =>
    '<span class="mh-chip">' + esc((k + " " + m[k]).toUpperCase()) + "</span>").join("");
}

/** "Last sweep 6 min ago (14:45 UTC) · complete": the times are the server's. */
function mhSweepText(ls) {
  const s = ls || {};
  if (!s.ago_text) return "No completed sweep yet";
  const word = s.status === "running" ? s.last_status : s.status;
  return "Last sweep " + s.ago_text + (s.time_text ? " (" + s.time_text + ")" : "") + (word ? " · " + word : "") +
    (s.status === "running" ? " · next sweep running" : "");
}

function mhFleetMeter(hp) {
  const name = ' role="meter" aria-label="Fleet HP" aria-valuemin="0" aria-valuemax="100"';
  if (hp === null) return '<div class="mh-hp mh-hp-fleet mh-hp-unrated"' + name + ' aria-valuetext="No score yet"><i></i></div>';
  return '<div class="mh-hp mh-hp-fleet"' + name + ' aria-valuenow="' + hp + '"><i style="width:' + mhWidth(hp) + '%"></i></div>';
}

/** Fleet HP header (UI-U-003, mockup A); `compact` is the one-line strip of
 *  mockups B and G, for the table view. */
function mhFleetBar(fleet, modes, compact) {
  const f = fleet || {};
  const s = f.last_sweep || {};
  const hp = mhScoreOf(f.hp);
  const hpText = '<b class="mh-fleet-num">' + (hp === null ? "—" : hp) + "</b><span>/ 100</span>";
  if (compact) {
    const dot = (k, label) => '<span class="mh-strip-n"><i class="mh-dot mh-lvl-' + k + '"></i>' + mhNum(f[k]) + (label ? " " + label : "") + "</span>";
    return '<section class="mh-fleet mh-fleet-compact" aria-label="Fleet HP"><span class="mh-strip-hp">Fleet HP ' + hpText + "</span>" +
      mhFleetMeter(hp) + dot("green") + dot("yellow") + dot("red") + dot("unrated", "unrated") +
      (mhScoreOf(f.dbl_listed) ? '<span class="mh-strip-n mh-strip-dbl">DBL listed ' + mhNum(f.dbl_listed) + "</span>" : "") +
      '<span class="mh-strip-sweep">' + esc(mhSweepText(s)) + "</span>" + mhModeChips(modes) + "</section>";
  }
  const tile = (k, label) => '<div class="mh-tile"><i class="mh-dot mh-lvl-' + k + '"></i><b>' + mhNum(f[k]) + "</b><span>" + label + "</span></div>";
  return '<section class="mh-fleet" aria-label="Fleet HP"><div class="mh-fleet-main">' +
    '<div class="mh-fleet-label">FLEET HP · ' + mhNum(f.mailboxes) + " MAILBOXES · " + mhNum(f.domains) + " DOMAINS</div>" +
    '<div class="mh-fleet-hp">' + hpText + "</div>" + mhFleetMeter(hp) +
    '<div class="mh-fleet-foot"><span>' + esc(mhSweepText(s)) + "</span><span>Instantly calls today " + mhNum(s.calls_today) +
    "</span>" + (s.cadence_text ? '<span class="mh-cadence">' + esc(s.cadence_text) + "</span>" : "") +
    mhModeChips(modes) + "</div></div>" +
    '<div class="mh-tiles">' + tile("green", "GREEN") + tile("yellow", "YELLOW") + tile("red", "RED") + tile("unrated", "UNRATED") +
    mhDblTile(f) + "</div></section>";
}

/** Fleet tile "DBL listed: N" (domains on the Spamhaus DBL); the title
 *  carries their mailboxes and the last check, in the server's words. */
function mhDblTile(f) {
  const tip = mhNum(f.dbl_mailboxes) + " mailboxes \u00b7 " + (f.dbl_checked_text ? "checked " + f.dbl_checked_text : "not checked yet");
  return '<div class="mh-tile mh-tile-dbl" data-tile="dbl" title="' + esc(tip) + '"><i class="mh-dot mh-lvl-red"></i><b>' +
    mhNum(f.dbl_listed) + "</b><span>DBL LISTED</span></div>";
}

const MH_SEVERITIES = ["damage", "heal", "info"];

/** The server's hp_delta, signed: "−18" (U+2212), "+31"; no number -> a
 *  diamond (UI-U-004). Colour comes from the row's severity class. */
function mhDelta(v) {
  const n = mhScoreOf(v);
  if (n === null) return '<span class="mh-delta mh-delta-none" aria-hidden="true">◆</span>';
  return '<span class="mh-delta">' + (n > 0 ? "+" + n : n < 0 ? "−" + Math.abs(n) : "0") + "</span>";
}

/** An address, escaped, with break chances after "@" and each "." so a
 *  narrow column wraps it there and not mid-word (drill minor / M4). */
function mhAddr(v) {
  return esc(v).replace(/([@.])/g, "$1<wbr>");
}

/** Damage feed (mockup A): text, mailbox/domain and "4 min ago" are the
 *  server's; nothing is relabelled here (M3). `here` = the drill-down's
 *  domain (mockup D): its addresses show as the local part
 *  ("landon.rhodes@"), the domain itself is implied, and a shadow event
 *  leads with the server's label ("Would bench landon.rhodes@"). */
function mhFeed(items, here) {
  const list = Array.isArray(items) ? items : [];
  const head = '<div class="mh-feed-head"><h2>DAMAGE FEED</h2><span>LAST 24 H</span></div>';
  const body = !list.length ? '<p class="mh-feed-empty">No events in the last 24 h</p>' : '<ol class="mh-feed-list">' + list.map((e) => {
    const sev = MH_SEVERITIES.includes(e.severity) ? e.severity : "info";
    // The mailbox once (QA polish 3): spam_report text already names it.
    const said = String(e.text || e.label || "");
    let addr = e.email && said.includes(String(e.email)) ? "" : e.email || e.domain;
    if (here && addr === here) addr = "";
    if (here && addr && String(addr).endsWith("@" + here)) addr = String(addr).slice(0, -here.length);
    const lead = here && e.shadow && e.label && addr;
    const head = lead ? esc(e.label) + " " + mhAddr(addr) : esc(e.text || e.label);
    const who = [lead ? esc(e.text) : addr ? (here ? mhAddr(addr) : esc(addr)) : "", esc(e.ago_text || "")].filter(Boolean).join(" · ");
    return '<li class="mh-ev mh-sev-' + sev + '" data-kind="' + esc(e.kind) + '">' + mhDelta(e.hp_delta) +
      '<span class="mh-ev-body"><span class="mh-ev-text">' + head + '</span><span class="mh-ev-who">' + who + "</span></span></li>";
  }).join("") + "</ol>";
  return '<section class="mh-feed" aria-label="Damage feed">' + head + body + "</section>";
}

// Banner order (G1): error above warn above info, then by workspace name.
const MH_BANNER_RANK = { error: 0, warn: 1, info: 2 };

/** One banner per workspace whose `banner` the server set (UI-U-009, mockup
 *  G), worst level first, then by workspace (G1). error -> red, anything
 *  else -> amber. Both views and the first scan draw banners through here. */
function mhBanners(workspaces) {
  const rank = (w) => (mhHas(MH_BANNER_RANK, w.banner.level) ? MH_BANNER_RANK[w.banner.level] : 3);
  const list = (Array.isArray(workspaces) ? workspaces : []).filter((w) => w && w.banner);
  list.sort((a, b) => rank(a) - rank(b) || String(a.workspace || "").localeCompare(String(b.workspace || "")));
  return list.map((w) => {
    const lvl = w.banner.level === "error" ? "error" : "warn";
    return '<div class="notice ' + (lvl === "error" ? "notice-bad" : "notice-warn") + " mh-banner mh-banner-" + lvl +
      '" data-workspace="' + esc(w.workspace) + '"><p><strong>' + esc(w.banner.text) + "</strong>" +
      (w.banner.fix ? " — " + esc(w.banner.fix) : "") + "</p></div>";
  }).join("");
}

// Words for the sweep cursor's phases; a phase not listed reads "queued".
// The row shows the short words on one line (C3); the long ones are its title.
const MH_PHASE_TEXT = { accounts: "running · reading accounts", analytics: "running · reading analytics", done: "done", stopped: "stopped", resting: "between reads" };

function mhProgressRow(p) {
  const phase = mhHas(MH_PHASE_TEXT, p.phase) ? p.phase : "queued";
  const read = mhScoreOf(p.read);
  let txt = phase === "queued" ? "queued" : phase === "done" || phase === "stopped" ? phase : "running";
  let long = phase === "queued" ? "queued" : MH_PHASE_TEXT[phase];
  if (phase === "done") { txt += " · " + mhCount(read || 0, "mailbox", "mailboxes") + " read"; long = txt; }
  else if (read && phase !== "stopped") { txt += " · " + nfmt(read) + " read"; long += " · " + mhCount(read, "mailbox", "mailboxes") + " read so far"; }
  // The bar is this workspace's own progress, sent by the server (bar_pct).
  const pct = mhWidth(mhScoreOf(p.bar_pct) || 0);
  return '<li class="mh-prog mh-prog-' + phase + '"><b>' + esc(p.workspace) + '</b><span class="mh-prog-bar"><i style="width:' + pct +
    '%"></i></span><span title="' + esc(long) + '">' + esc(txt) + "</span></li>";
}

function mhSkeletons() {
  const one = '<div class="mh-card mh-skel" aria-hidden="true"><span class="sk mh-sk-a"></span><span class="sk mh-sk-b"></span>' +
    '<span class="sk mh-sk-c"></span><span class="sk sk-pill"></span></div>';
  return '<div class="mh-grid mh-grid-skel">' + one.repeat(6) + "</div>";
}

/** First scan (mockup C, UI-U-010): progress per KEYED workspace (S2; an
 *  unkeyed one has its own banner), skeleton cards, no scores. Refresh is in
 *  the page head (U1). */
function mhFirstScan(data) {
  const s = (data && data.fleet && data.fleet.last_sweep) || {};
  const keyed = (s.workspaces || []).filter((w) => w.state !== "unconfigured").map((w) => w.workspace);
  const prog = s.progress && Array.isArray(s.progress.workspaces) ? s.progress.workspaces : [];
  const rows = keyed.length ? prog.filter((p) => keyed.includes(p.workspace)) : prog;
  const running = s.status === "running" && rows.length;
  const done = rows.filter((p) => p.phase === "done" || p.phase === "stopped").length;
  const title = !running ? "Waiting for the first scan" : done === rows.length ? "Scoring " + rows.length + " workspaces…"
    // Workspaces are read in parallel (C2): count them, and say how many are done.
    : "Scanning " + rows.length + " workspaces…" + (done ? " " + done + " of " + rows.length + " done" : "");
  const lead = running
    ? "No scores yet. The first full scan takes about 5 minutes; scores appear when every workspace has been read."
    : "No scan has started yet. Scores appear after the first full scan of every workspace; press Refresh to check.";
  const started = running && formatUtc(s.started_at) ? "<span>Started " + esc(formatUtc(s.started_at).slice(11, 16)) + " UTC</span>" : "";
  return '<section class="mh-fleet mh-first" aria-label="First scan"><div class="mh-fleet-label">' + (running ? "FIRST SCAN IN PROGRESS" : "FIRST SCAN") +
    '</div><h2 class="mh-first-title">' + esc(title) + '</h2><p class="mh-first-lead">' + lead + " Nothing is sent or changed in Instantly.</p>" +
    '<div class="mh-fleet-foot">' + started + "<span>Instantly calls so far " + mhNum(s.calls_today || 0) + "</span>" + mhModeChips(data && data.modes) + "</div></section>" +
    (rows.length ? '<section class="panel mh-progress" aria-label="Scan progress"><div class="panel-label">SCAN PROGRESS</div><ul>' + rows.map(mhProgressRow).join("") + "</ul></section>" : "") +
    mhSkeletons();
}

/** D1 down / network (UI-U-012): the whole body becomes this. */
function mhErrorPanel(code) {
  return '<div class="panel mh-error" data-error="' + esc(code || "mailboxes_unavailable") + '"><div class="degraded">' +
    "<h3>Mailbox health is unavailable right now</h3><p>The health data could not be read. Try again in a minute.</p>" +
    '<button class="btn-ghost mh-retry" type="button" data-focus-key="mh-retry">Retry</button></div></div>';
}

/** "Showing 60 of 2,094 domains · Show 60 more" (UI-U-011). */
function mhCardPager(shown, total) {
  const s = Number(shown) || 0;
  const t = Math.max(s, Number(total) || 0);
  const left = t - s;
  return '<p class="mh-pager">Showing ' + nfmt(s) + " of " + mhCount(t, "domain", "domains") + (left > 0
    ? ' · <button type="button" class="btn-link mh-more" data-focus-key="mh-more">Show ' + Math.min(MH_PAGE, left) + " more</button>" : "") + "</p>";
}

// -- The page -------------------------------------------------------------------

/** Cards | Table | Would have acted (mockups A/B/G). `open` is the server's
 *  actions_open -- a fixed 7-day sum (spec 6, mockup E's "· 7" = 4+2+1), so it
 *  reads "· 7d N" whatever window the tab picks (QA polish 6). */
function mhViews(st, open) {
  const on = st.tab === "actions" ? "actions" : st.view;
  const n = mhScoreOf(open);
  const b = (key, label, title) => '<button type="button" class="seg-btn mh-view" data-view="' + key + '" data-focus-key="mh-view:' + key +
    '" aria-pressed="' + (on === key) + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + esc(label) + "</button>";
  return '<div class="seg mh-views" role="group" aria-label="View">' + b("cards", "Cards") + b("table", "Table") +
    b("actions", "Would have acted" + (n === null ? "" : " · 7d " + nfmt(n)), n === null ? "" : "Decisions in the last 7 days") + "</div>";
}

/** `bare` (the error panel) drops the toggle: the panel is the whole screen. */
function mhHead(st, open, bare, modes) {
  const s = st || MH_DEFAULTS;
  const sub = s.tab === "actions" ? mhActionsSub(modes)
    : s.view === "table" ? "Every sending mailbox. Sort any column; filters stay in the URL."
      : "Health of every Instantly sending mailbox, by domain. Refreshed every 15 min.";
  return '<div class="page-head mh-head"><div><h1 class="page-title">Mailboxes</h1><p class="page-sub">' + sub + "</p></div>" +
    '<div class="mh-head-actions">' + (bare ? "" : mhViews(s, open)) +
    '<button class="btn-ghost mh-refresh" type="button" data-focus-key="mh-refresh">Refresh</button></div></div>';
}

/** Cards toolbar (mockup A). Workspace choices come from the server's
 *  workspace list; lane choices from those plus fleet.lanes (one workspace
 *  can hold several lanes: westpeak has westi, inlu, bry). A URL value the
 *  server does not list is kept selectable. */
function mhToolbar(st, workspaces, fleetLanes) {
  const ws = Array.isArray(workspaces) ? workspaces : [];
  const lanes = ws.map((w) => w.lane).concat(Array.isArray(fleetLanes) ? fleetLanes : []);
  const uniq = (list, cur) => { const out = []; for (const v of list.concat(cur ? [cur] : [])) if (v && !out.includes(v)) out.push(v); return out; };
  const pick = (id, label, list, cur) => '<label class="select"><select id="' + id + '" aria-label="' + label + '">' +
    list.map(([v, t]) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + ">" + esc(t) + "</option>").join("") +
    "</select>" + ICONS.chevron + "</label>";
  const pairs = (list) => list.map((v) => [v, v]);
  const table = st.view === "table";
  // Level / workspace / lane / search are the SAME controls in both views
  // (GAP-UI-6); only the sort differs (the table's is mhTableSortPick).
  const find = table ? "Search mailbox or domain" : "Search domain";
  return '<div class="toolbar mh-tools">' + (table ? mhTableSortPick(st, pick) : pick("mh-sort", "Sort domains", MH_CARD_SORTS, st.sort)) +
    pick("mh-level", "Level", [["", "All levels"]].concat(MH_LEVELS), st.level) +
    pick("mh-ws", "Workspace", [["", "All workspaces"]].concat(pairs(uniq(ws.map((w) => w.workspace), st.workspace))), st.workspace) +
    pick("mh-lane", "Lane", [["", "All lanes"]].concat(pairs(uniq(lanes, st.lane))), st.lane) +
    '<div class="search mh-search">' + ICONS.search + '<input id="mh-q" type="search" autocomplete="off" spellcheck="false" ' +
    'placeholder="' + find + '…" aria-label="' + find + '" value="' + esc(st.q) + '" /></div></div>';
}

function mhFiltered(st) { return !!(st.level || st.workspace || st.lane || st.q); }

/** Clear filters (GAP-UI-5, Y3): a button, not a link, so mhBind can hand
 *  focus to the Level filter before the repaint removes it. Drops the four
 *  shared filters; the view and its sort stay. */
const MH_CLEAR = '<button type="button" class="btn-link mh-clear" data-focus-key="mh-clear">Clear filters</button>';
const MH_NO_FILTERS = { level: "", workspace: "", lane: "", q: "" };

function mhEmpty(st) {
  return mhFiltered(st)
    ? '<div class="empty-sm mh-empty"><strong>No domains match these filters</strong>' + MH_CLEAR + "</div>"
    : '<div class="empty-sm mh-empty"><strong>No domains in the last sweep</strong><span>Mailboxes appear once Instantly lists them.</span></div>';
}

/** Cards are drawn in the server's order (worst first, Unrated last: U3). */
function mhGameView(data, st, domains, total) {
  const ws = data.fleet && data.fleet.last_sweep ? data.fleet.last_sweep.workspaces : [];
  const banners = mhBanners(ws);
  const cards = domains.length ? '<div class="mh-grid" id="mh-grid">' + domains.map(mhDomainCard).join("") + "</div>" : mhEmpty(st);
  // Always the full panel: keying the compact strip off a banner would
  // retire mockup A whenever one workspace has no key.
  return banners + mhFleetBar(data.fleet, data.modes, false) + mhToolbar(st, ws, data.fleet && data.fleet.lanes) + '<div class="mh-layout"><div class="mh-main">' +
    cards + '<div id="mh-pager">' + (domains.length ? mhCardPager(domains.length, total) : "") + "</div></div>" + mhFeed(data.feed) + "</div>";
}

/** The whole screen for one summary body (or an error body). */
function mhPageHtml(data, st, domains, total, tbl, act) {
  const s0 = st || MH_DEFAULTS;
  const head = mhHead(s0, data && data.ok !== false ? data.actions_open : null, false, data && data.modes);
  if (!data || data.ok === false) return mhHead(s0, null, true) + mhErrorPanel(data && data.error);
  const s = (data.fleet && data.fleet.last_sweep) || {};
  if (s.ever_completed === false || s.status === "never") return head + mhBanners(s.workspaces) + mhFirstScan(data);
  if (s0.tab === "actions") return head + mhActionsView(data, s0, act);
  if (s0.view === "table" && (!tbl || tbl.ok === false)) return mhHead(s0, null, true) + mhErrorPanel(tbl && tbl.error);
  if (s0.view === "table") return head + mhTableView(data, s0, tbl);
  const list = Array.isArray(domains) ? domains : Array.isArray(data.domains) ? data.domains : [];
  return head + mhGameView(data, s0, list, total === undefined ? data.total_domains : total);
}

// -- Loading and wiring -----------------------------------------------------------

/** One GET. null = 401 (api() already left for /signin); a failure of any
 *  other kind is the unavailable body, so the screen never goes blank. */
async function mhFetch(path) {
  try {
    const body = await (await api(path)).json();
    return body && typeof body === "object" ? body : { ok: false, error: "mailboxes_unavailable" };
  } catch (err) {
    return err && err.message === "unauthenticated" ? null : { ok: false, error: "mailboxes_unavailable" };
  }
}

/** Filters re-route; focus goes back to the control that changed (F119a).
 *  Every change but a page step goes back to page 1 (UI-E2E-009): only a
 *  patch that names `offset` keeps one. `replace` (the Would-have-acted
 *  filters, GAP-D12) rewrites the entry so Back leaves the tab. */
function mhGo(patch, replace) {
  const refocus = focusSnapshot();
  const qs = mhQueryString(Object.assign({}, mhUi.st, { offset: 0 }, patch));
  navigate("/mailboxes" + (qs ? "?" + qs : ""), replace);
  mhUi.refocus = refocus;
}

function mhBindPager(scope) {
  scope.querySelectorAll(".mh-more").forEach((b) => b.addEventListener("click", () => { mhShowMore(); }));
}

/** The toggle works from the first (skeleton) paint, not only after the data
 *  lands: a click while loading used to be dropped (CI 41381783781). mhGo
 *  re-routes and the newer load owns the screen (mhUi.seq). */
function mhBindViews(root) {
  root.querySelectorAll(".mh-view").forEach((b) => b.addEventListener("click", () => mhSwitch(b.dataset.view)));
}

function mhBind(root) {
  root.querySelectorAll(".mh-refresh, .mh-retry").forEach((b) => b.addEventListener("click", () => {
    if (mhUi.busy) return; // a double-click is one load, not two (UI-E2E-013)
    mhUi.refocus = "k:mh-refresh";
    loadMailboxes(true);
  }));
  mhBindViews(root);
  // Clear disappears with the repaint; mhGo keeps the focused control, so
  // focus the Level filter first (Y3, as .ma-clear does on the actions tab).
  root.querySelectorAll(".mh-clear").forEach((b) => b.addEventListener("click", () => {
    const lv = root.querySelector("#mh-level");
    if (lv && lv.focus) lv.focus();
    mhGo(MH_NO_FILTERS);
  }));
  root.querySelectorAll(".mh-th").forEach((b) => b.addEventListener("click", () => mhGo(mhNextSort(mhUi.st, b.dataset.sort))));
  root.querySelectorAll(".mh-page").forEach((b) => b.addEventListener("click", () => {
    if (!b.disabled) mhGo({ offset: Number(b.dataset.offset) || 0 });
  }));
  const ts = root.querySelector("#mh-tsort");
  if (ts) ts.addEventListener("change", () => { const p = String(ts.value).split(":"); mhGo({ sort: p[0], dir: p[1] }); });
  const on = (id, key) => { const el = root.querySelector("#" + id); if (el) el.addEventListener("change", () => mhGo({ [key]: el.value })); };
  on("mh-sort", "sort"); on("mh-level", "level"); on("mh-ws", "workspace"); on("mh-lane", "lane");
  const q = root.querySelector("#mh-q");
  if (q) q.addEventListener("change", () => mhGo({ q: String(q.value || "").trim().slice(0, 100) }));
  mhBindPager(root);
}

function mhPaint() {
  const root = $("#mh-root");
  if (!root) return;
  const want = mhUi.refocus;
  mhUi.refocus = null;
  // spec 20: repaints keep focus; a control the user just used wins.
  const kept = renderKeepFocus(root, () => {
    root.innerHTML = mhPageHtml(mhUi.data, mhUi.st, mhUi.domains, mhUi.total, mhUi.tbl, maUi);
    mhBind(root);
    maBind(root);
  });
  // Back from a drill-down (GAP-D8): the list comes back where it was.
  const back = mhUi.restore;
  mhUi.restore = null;
  if (back && back.qs === mhQueryString(mhUi.st) && window.scrollTo) window.scrollTo(0, back.y);
  if (!want || (kept && focusSnapshot(root) === want)) return;
  // Next on the last page is disabled: focus lands on its twin, not <body>.
  if (!focusRestore(root, want) && mhHas(MH_FOCUS_TWIN, want)) focusRestore(root, MH_FOCUS_TWIN[want]);
}

/** Cards: one GET /api/mailboxes (filtered cards). Table: one GET /table,
 *  plus the summary (fleet strip, workspace list, actions_open) only when
 *  none is held or on Refresh -- fleet counts do not follow the filters.
 *  The last load wins (seq); `busy` lets Refresh ignore a double-click. */
async function loadMailboxes(fresh) {
  if (state.mounted !== "mailboxes") return;
  const seq = ++mhUi.seq;
  const st = mhUi.st;
  const cards = st.view !== "table" && st.tab !== "actions";
  const table = st.view === "table" && st.tab !== "actions";
  const acts = st.tab === "actions";
  const held = mhUi.data && mhUi.data.ok !== false ? mhUi.data : null;
  mhUi.busy = true;
  const [data, tbl, act] = await Promise.all([
    cards ? mhFetch(mhApiPath("/api/mailboxes", st)) : fresh || !held ? mhFetch("/api/mailboxes?limit=1") : held,
    table ? mhFetch(mhTablePath(st)) : undefined,
    acts ? mhFetch(maPath(st)) : undefined,
  ]);
  if (seq !== mhUi.seq) return; // a newer load owns the screen (and busy)
  mhUi.busy = false;
  if (data === null || tbl === null || act === null || state.mounted !== "mailboxes") return;
  const denied = (b) => b && b.ok === false && b.error === "admin_required";
  if (denied(data) || denied(tbl) || denied(act)) return viewForbidden("Mailboxes", SDROPS_WHY);
  mhUi.tbl = tbl || null;
  if (acts) maReset(act);
  if (!cards) { mhUi.data = data; mhPaint(); return; }
  mhUi.data = data;
  mhUi.domains = data.ok !== false && Array.isArray(data.domains) ? data.domains.slice() : [];
  mhUi.total = mhScoreOf(data.total_domains) || 0;
  mhUi.more = false;
  mhPaint();
}

/** Show 60 more (GAP-UI-4): GET /api/mailboxes/domains for the next page,
 *  append, and move focus to the first newly added card. */
async function mhShowMore() {
  if (mhUi.more || state.mounted !== "mailboxes") return;
  mhUi.more = true;
  const seq = mhUi.seq;
  const from = mhUi.domains.length;
  const body = await mhFetch(mhApiPath("/api/mailboxes/domains", mhUi.st, "offset=" + from + "&limit=" + MH_PAGE));
  if (seq !== mhUi.seq || state.mounted !== "mailboxes") return;
  mhUi.more = false;
  const grid = $("#mh-grid");
  const pager = $("#mh-pager");
  if (body === null || !grid || !pager) return;
  if (body.ok === false || !Array.isArray(body.domains)) {
    pager.innerHTML = mhCardPager(from, mhUi.total) + '<p class="mh-more-err" role="status">Couldn’t load more domains. Try again.</p>';
    mhBindPager(pager);
    focusRestore(pager, "k:mh-more");
    return;
  }
  const seen = mhUi.domains.map((d) => d.domain);
  const fresh = body.domains.filter((d) => d && !seen.includes(d.domain));
  mhUi.domains = mhUi.domains.concat(fresh);
  // An empty page ends the list even if the total said otherwise.
  mhUi.total = fresh.length ? Math.max(mhScoreOf(body.total_domains) || 0, mhUi.domains.length) : mhUi.domains.length;
  grid.innerHTML = mhUi.domains.map(mhDomainCard).join("");
  pager.innerHTML = mhCardPager(mhUi.domains.length, mhUi.total);
  mhBindPager(pager);
  if (fresh.length) focusRestore(grid, "k:mh-card:" + fresh[0].domain);
}

function viewMailboxes() {
  // A filter change re-routes here: keep the mounted screen until the new
  // data paints instead of flashing the skeleton.
  const remount = state.mounted !== "mailboxes" || !$("#mh-root");
  state.mounted = "mailboxes";
  mhUi.refocus = null;
  if (remount) { mhUi.data = null; mhUi.tbl = null; } // a fresh visit reads a fresh summary
  mhUi.st = mhParseQuery(window.location.search);
  // Junk in the URL falls back to defaults, and the address says so.
  const qs = mhQueryString(mhUi.st);
  if (window.location.search.replace(/^\?/, "") !== qs) window.history.replaceState({}, "", "/mailboxes" + (qs ? "?" + qs : ""));
  // Each view remembers its own sort for the toggle (GAP-UI-6).
  mhUi.sorts[mhUi.st.view] = { sort: mhUi.st.sort, dir: mhUi.st.view === "table" ? mhUi.st.dir : "asc" };
  if (remount) {
    renderShell("mailboxes", '<div id="mh-root">' + mhHead(mhUi.st, null) + mhSkeletons() + "</div>");
    const root = $("#mh-root");
    if (root) mhBindViews(root);
  }
  loadMailboxes();
}

// -- Table view (mockup B) ---------------------------------------

/** Table page size = the server's MH_TABLE_LIMIT default, sent explicitly. */
const MH_TABLE_PAGE = 100;
/** Mockup B's 11 columns: [header, sort key | ""]. Domain and updated have no
 *  column of their own; they sort from the dropdown, which is the SAME
 *  setting as the headers (GAP-UI-3): one `sort` + `dir` in the URL. */
const MH_TABLE_COLS = [["MAILBOX", "email"], ["WORKSPACE", "workspace"], ["LANE", "lane"], ["HP", "score"], ["LEVEL", ""],
  ["SENDS 7D", "sent_7d"], ["BOUNCE", "bounce_rate"], ["SPAM 14D", "spam_14d"], ["WARMUP", "warmup"], ["STATUS", ""], ["BENCH", ""]];
/** Dropdown words per server sort key: [asc, desc]. score asc = worst first. */
const MH_TABLE_SORT_TEXT = {
  score: ["worst first", "best first"], bounce_rate: ["bounce low to high", "bounce high to low"],
  sent_7d: ["fewest sends", "most sends"], spam_14d: ["fewest spam reports", "most spam reports"],
  warmup: ["warmup low to high", "warmup high to low"], email: ["mailbox A–Z", "mailbox Z–A"],
  domain: ["domain A–Z", "domain Z–A"], workspace: ["workspace A–Z", "workspace Z–A"],
  lane: ["lane A–Z", "lane Z–A"], updated: ["updated oldest first", "updated newest first"],
};
/** The server's `bench` word -> badge; "none" draws nothing. */
const MH_BENCH = { would_bench: ["SHADOW BENCH", "mh-b-shadow"], paused: ["BENCHED", "mh-b-bench"] };
/** A pager button that turned disabled hands focus to the other one. */
const MH_FOCUS_TWIN = { "k:mh-next": "k:mh-prev", "k:mh-prev": "k:mh-next" };

/** GET /api/mailboxes/table for the URL state: sort and dir always sent. */
function mhTablePath(st) {
  const parts = ["sort=" + encodeURIComponent(st.sort), "dir=" + (st.dir === "desc" ? "desc" : "asc")];
  for (const k of ["level", "workspace", "lane", "q"]) if (st[k]) parts.push(k + "=" + encodeURIComponent(st[k]));
  if (st.offset > 0) parts.push("offset=" + st.offset);
  return "/api/mailboxes/table?" + parts.concat("limit=" + MH_TABLE_PAGE).join("&");
}

/** Header click: the active column flips direction, another starts asc. */
function mhNextSort(st, key) {
  return st.sort === key ? { sort: key, dir: st.dir === "desc" ? "asc" : "desc" } : { sort: key, dir: "asc" };
}

/** Toggle: a view comes back with the sort IT last had (GAP-UI-6); filters
 *  carry over, the page does not. Would-have-acted keeps the view under it. */
function mhSwitch(view) {
  if (view === "actions") return mhGo({ tab: "actions" });
  const table = view === "table";
  const mem = mhUi.sorts[table ? "table" : "cards"] || { sort: table ? MH_TABLE_SORTS[0] : MH_DEFAULTS.sort, dir: "asc" };
  return mhGo({ view: table ? "table" : "cards", tab: "", sort: mem.sort, dir: mem.dir });
}

/** "Sort: worst first" -- the headers' setting as a dropdown (GAP-UI-3). */
function mhTableSortPick(st, pick) {
  const opts = [];
  for (const k of MH_TABLE_SORTS) ["asc", "desc"].forEach((d, i) => opts.push([k + ":" + d, "Sort: " + MH_TABLE_SORT_TEXT[k][i]]));
  return pick("mh-tsort", "Sort mailboxes", opts, st.sort + ":" + (st.dir === "desc" ? "desc" : "asc"));
}

/** A sortable header is a button; aria-sort sits on the active one only. */
function mhTh(col, st) {
  const label = col[0], key = col[1];
  if (!key) return '<th scope="col">' + label + "</th>";
  const on = st.sort === key;
  const desc = on && st.dir === "desc";
  return '<th scope="col"' + (on ? ' class="is-sorted" aria-sort="' + (desc ? "descending" : "ascending") + '"' : "") +
    '><button type="button" class="mh-th" data-sort="' + key + '" data-focus-key="mh-th:' + key + '">' + label +
    (on ? '<span class="mh-arrow" aria-hidden="true">' + (desc ? "▼" : "▲") + "</span>" : "") + "</button></th>";
}

/** The server's bounce_rate (0.049) as "4.9%"; null (no sends) is a dash. */
function mhPct(v) {
  const n = v === null || v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? (Math.round(n * 1000) / 10).toFixed(1) + "%" : "—";
}
/** "sending_error" -> "Sending error" (the server's word, spaced). */
function mhWords(v) {
  const s = v === null || v === undefined ? "" : String(v).replace(/_/g, " ");
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "—";
}
function mhLevelPill(level) {
  return '<span class="mh-pill ' + mhLevelClass(level) + '">' + esc(String(level || "—").toUpperCase()) + "</span>";
}
function mhBenchBadge(b) {
  if (!b || b === "none") return "";
  const def = mhHas(MH_BENCH, b) ? MH_BENCH[b] : [String(b).replace(/_/g, " ").toUpperCase(), "mh-b-other"];
  return '<span class="mh-badge ' + def[1] + '">' + esc(def[0]) + "</span>";
}

/** One mailbox row (UI-U-005): every value is the server's, escaped. */
function mhRow(r) {
  const n = mhScoreOf(r.score);
  const num = (v) => '<td class="num">' + v + "</td>";
  return '<tr class="mh-row ' + mhLevelClass(r.level) + (r.stale ? " is-stale" : "") + '">' +
    '<td class="mh-td-email"><span class="mh-email" title="' + esc(r.email) + '">' + esc(r.email) + "</span>" + (r.stale ? ' <span class="mh-badge mh-b-stale">STALE</span>' : "") + (r.dbl && r.dbl.state === "listed" ? " " + mhDblBadge(r.dbl) : "") + "</td>" +
    "<td>" + esc(r.workspace) + "</td><td>" + esc(r.lane) + "</td>" +
    '<td><span class="mh-td-hp">' + mhHpBar(n, r.level, "HP " + (r.email || "")) + "<b>" + (n === null ? "—" : n) + "</b></span></td>" +
    "<td>" + mhLevelPill(r.level) + "</td>" + num(mhNum(r.sent_7d)) + num(mhPct(r.bounce_rate)) + num(mhNum(r.spam_14d)) +
    num(mhNum(r.warmup_score)) + "<td>" + esc(mhWords(r.status)) + "</td><td>" + mhBenchBadge(r.bench) + "</td></tr>";
}

function mhTable(rows, st) {
  return '<div class="mh-table-scroll"><table class="tbl mh-table"><thead><tr>' + MH_TABLE_COLS.map((c) => mhTh(c, st)).join("") +
    "</tr></thead><tbody>" + rows.map(mhRow).join("") + "</tbody></table></div>";
}

/** "1–100 of 6,213 mailboxes · ← Prev · Page 1 of 63 · Next →" (UI-U-011).
 *  Past the end (offset=999999) Prev goes to the last real page. */
function mhTablePager(offset, shown, total) {
  const o = Math.max(0, Number(offset) || 0);
  const t = Math.max(0, Number(total) || 0);
  const pages = Math.max(1, Math.ceil(t / MH_TABLE_PAGE));
  const info = shown ? nfmt(o + 1) + "–" + nfmt(o + shown) + " of " + mhCount(t, "mailbox", "mailboxes")
    : "No mailboxes on this page · " + mhCount(t, "mailbox", "mailboxes");
  const prev = Math.max(0, Math.min(o - MH_TABLE_PAGE, (pages - 1) * MH_TABLE_PAGE));
  const btn = (key, label, to, off) => '<button type="button" class="btn-link mh-page ' + key + '" data-focus-key="' + key +
    '" data-offset="' + to + '"' + (off ? " disabled" : "") + ">" + label + "</button>";
  return '<div class="pager mh-tpager"><span class="pager-info">' + info + '</span><span class="pager-controls">' +
    btn("mh-prev", "← Prev", prev, o === 0) + "<span> · Page " + nfmt(Math.floor(o / MH_TABLE_PAGE) + 1) + " of " +
    nfmt(pages) + " · </span>" + btn("mh-next", "Next →", o + MH_TABLE_PAGE, o + MH_TABLE_PAGE >= t) + "</span></div>";
}

/** No rows at all: "No mailboxes match" + Clear filters (GAP-UI-5). Clear
 *  keeps the view and its sort, drops the four shared filters. */
function mhTableEmpty(st) {
  if (!mhFiltered(st)) return '<div class="empty-sm mh-empty"><strong>No mailboxes in the last sweep</strong></div>';
  return '<div class="empty-sm mh-empty"><strong>No mailboxes match</strong>' + MH_CLEAR + "</div>";
}

/** Mockup B: banners, the compact fleet strip (W1), toolbar, table, pager. */
function mhTableView(data, st, tbl) {
  const ws = data.fleet && data.fleet.last_sweep ? data.fleet.last_sweep.workspaces : [];
  const rows = Array.isArray(tbl.rows) ? tbl.rows.filter(Boolean) : [];
  const total = mhScoreOf(tbl.total) || 0;
  const body = rows.length || total ? mhTable(rows, st) + mhTablePager(st.offset, rows.length, total) : mhTableEmpty(st);
  return mhBanners(ws) + mhFleetBar(data.fleet, data.modes, true) + mhToolbar(st, ws, data.fleet && data.fleet.lanes) +
    '<div class="mh-tbl-card" id="mh-tbl">' + body + "</div>";
}
