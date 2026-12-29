/* Mailbox Health "Would have acted" (/mailboxes?tab=actions, MH-11, mockup
 * E; TASK-004-017). A view of the /mailboxes screen: mailboxes.js loads it
 * (loadMailboxes -> maReset) and paints it (mhPageHtml -> mhActionsView).
 *
 * GET /api/mailboxes/actions owns every judgement: which decisions exist,
 * the counts (window + lane, not type: GAP-D10), "Would block" vs "Blocked"
 * (decision_label, G6), the real send outcome (what_happened, T3), the time
 * text (GAP-D7) and the reason. Lane is filtered by the SERVER (D1), so
 * counts and paging stay true. Paging is the server's opaque combined
 * cursor (D3), passed back verbatim; rows are identified by `key`, never
 * `id` -- ids repeat across the two source tables (V2). Filter changes
 * replace the history entry (GAP-D12). DOM-free render helpers, esc() on
 * every server string; loading this file only declares names. */
"use strict";

const MA_PAGE = 50;
const MA_TYPES = [["all", "Type: all"], ["bench", "Type: would bench"], ["right_mailbox", "Type: wrong mailbox"], ["persona_name", "Type: persona name"]];
const MA_DAYS = [["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"]];
/** Guard types -> badge words (mockup E). Bench rows use decision_label. */
const MA_TYPE_WORD = { right_mailbox: "Wrong mailbox", persona_name: "Persona name" };
const MA_TILES = [["bench", "Would bench"], ["right_mailbox", "Wrong mailbox"], ["persona_name", "Persona name"], ["passed", "Guard checks passed"]];

// body: last first-page answer (counts, modes, filters); rows: shown rows
// (Load more appends, de-duplicated by key); next: the server's cursor;
// more: a Load more is in flight; moreErr: the last one failed.
const maUi = { body: null, rows: [], next: null, more: false, moreErr: false };

/** GET /api/mailboxes/actions for the URL state (+ the cursor verbatim). */
function maPath(st, before) {
  const parts = ["type=" + encodeURIComponent(st.type || "all"), "days=" + encodeURIComponent(st.days || "7")];
  if (st.lane) parts.push("lane=" + encodeURIComponent(st.lane));
  parts.push("limit=" + MA_PAGE);
  if (before) parts.push("before=" + encodeURIComponent(before));
  return "/api/mailboxes/actions?" + parts.join("&");
}

/** Rows not seen yet, by key (V2). */
function maFresh(rows, seen) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const k = r && r.key !== undefined && r.key !== null ? String(r.key) : "";
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** A new first page (load, filter change, Refresh, Retry). */
function maReset(body) {
  const ok = body && body.ok !== false;
  maUi.body = body || null;
  maUi.rows = ok ? maFresh(body.rows, new Set()) : [];
  maUi.next = ok && body.next_before ? String(body.next_before) : null;
  maUi.more = false;
  maUi.moreErr = false;
}

function maLive(modes) { const m = modes || {}; return m.guards === "active" || m.bench === "active"; }

/** The page subtitle must stay true once guards go active (G6). */
function mhActionsSub(modes) {
  return maLive(modes) ? "Decisions the guards and auto-bench made or would have made. Rows marked Blocked were really refused."
    : "Decisions the guards and auto-bench would have made. Nothing here was blocked or paused.";
}

/** Mockup E's notice, from the server's modes (DRILL-U-010). */
function maNotice(modes) {
  const m = modes || {};
  const code = (t) => "<code>" + t + "</code>";
  if (!maLive(m)) {
    return '<div class="notice ma-shadow" data-mode="shadow"><p><strong>Shadow mode.</strong> Guards (' + code("MH_GUARD_MODE") + ") and bench (" +
      code("MH_BENCH_MODE") + ") only log. Going live is a config change in " + code("wrangler.toml") + " reviewed in a PR, not a button.</p></div>";
  }
  const g = m.guards === "active" ? "Guards are active: a decision marked Blocked refused the send." : "Guards only log.";
  const b = m.bench === "active" ? " Bench is active." : " Bench (" + code("MH_BENCH_MODE") + ") only logs.";
  return '<div class="notice notice-warn ma-live" data-mode="active"><p><strong>' + g + "</strong>" + b + "</p></div>";
}

/** The four count tiles (DRILL-U-011): the window's totals from the server. */
function maTiles(body, st) {
  const c = body.counts || {};
  const f = body.filters || {};
  const days = String(f.days || st.days || "7");
  const win = days === "1" ? "24 h" : days + " days";
  return '<div class="ma-tiles">' + MA_TILES.map(([k, label]) => '<div class="ma-tile ma-tile-' + k + '" data-count="' + k + '"><b>' +
    mhNum(c[k]) + "</b><span>" + label + " · " + esc(win) + "</span></div>").join("") + "</div>";
}

/** Type, window and lane (D1). Lanes come from the server's workspace list;
 *  a URL lane it does not list stays selectable. */
function maToolbar(st, workspaces) {
  const lanes = [];
  for (const w of Array.isArray(workspaces) ? workspaces : []) if (w && w.lane && !lanes.includes(w.lane)) lanes.push(w.lane);
  if (st.lane && !lanes.includes(st.lane)) lanes.push(st.lane);
  const pick = (id, label, list, cur) => '<label class="select"><select id="' + id + '" aria-label="' + label + '">' +
    list.map(([v, t]) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + ">" + esc(t) + "</option>").join("") +
    "</select>" + ICONS.chevron + "</label>";
  return '<div class="toolbar ma-tools">' + pick("ma-type", "Decision type", MA_TYPES, st.type || "all") +
    pick("ma-days", "Time window", MA_DAYS, st.days || "7") +
    pick("ma-lane", "Lane", [["", "All lanes"]].concat(lanes.map((l) => [l, l])), st.lane || "") + "</div>";
}

/** One decision (DRILL-U-009): every cell is the server's, escaped. The
 *  mailbox links to its domain drill-down (GAP-D14). */
function maRow(r) {
  const bench = r.source === "bench" || r.type === "bench";
  const time = r.time_text ? String(r.time_text).replace(/ UTC$/, "") : "—";
  const word = bench ? r.decision_label || "Would bench" : mhHas(MA_TYPE_WORD, r.type) ? MA_TYPE_WORD[r.type] : mhWords(r.type);
  const dec = bench ? "" : ' <span class="ma-decision ma-dec-' + (r.decision === "blocked" ? "blocked" : "would") + '">' +
    esc(r.decision_label || "") + "</span>";
  const deal = mhScoreOf(r.deal_id);
  const mbx = r.eaccount && r.domain
    ? '<a class="ma-mbx" href="/mailboxes/' + esc(encodeURIComponent(String(r.domain))) + '">' + mhAddr(r.eaccount) + "</a>"
    : esc(r.eaccount || "—");
  const sent = r.sent === true ? "yes" : r.sent === false ? "no" : "none";
  return '<tr class="ma-row" data-key="' + esc(r.key) + '" data-focus-key="ma-row:' + esc(r.key) + '" tabindex="-1">' +
    '<td class="num ma-time">' + esc(time) + '</td><td><span class="mh-badge ma-type ma-type-' + (bench ? "bench" : "guard") + '">' +
    esc(String(word).toUpperCase()) + "</span>" + dec + "</td><td>" + esc(r.lane || "—") + '</td><td class="num">' +
    (deal === null ? "—" : esc(r.deal_id)) + "</td><td>" + mbx + '</td><td class="ma-reason">' + esc(r.reason || "—") +
    '</td><td class="ma-what ma-sent-' + sent + '">' + esc(r.what_happened || "—") + "</td></tr>";
}

function maTable(rows) {
  // Fixed layout (E1): the seven columns fit at 1280 and a long reason wraps
  // instead of widening the table. TIME and DEAL are right-aligned (mockup E).
  const cols = [["TIME (UTC)", "ma-c-time num"], ["TYPE", "ma-c-type"], ["LANE", "ma-c-lane"], ["DEAL", "ma-c-deal num"],
    ["MAILBOX", "ma-c-mbx"], ["REASON", "ma-c-reason"], ["WHAT HAPPENED", "ma-c-what"]];
  return '<div class="mh-table-scroll"><table class="tbl ma-table"><thead><tr>' +
    cols.map((c) => '<th scope="col" class="' + c[1] + '">' + c[0] + "</th>").join("") +
    "</tr></thead><tbody>" + rows.map(maRow).join("") + "</tbody></table></div>";
}

/** "Showing 50 decisions · Load 50 more" (DRILL-E2E-016). */
function maPager(n, next, err) {
  return '<div class="ma-pager" id="ma-pager"><span>' + (next ? "Showing " : "Showing all ") + mhCount(n, "decision", "decisions") + "</span>" +
    (next ? ' · <button type="button" class="btn-link ma-more" data-focus-key="ma-more">Load ' + MA_PAGE + " more</button>" : "") +
    (err ? '<p class="mh-more-err" role="status">Couldn’t load more decisions. Try again.</p>' : "") + "</div>";
}

/** No rows (DRILL-U-012): say why instead of a bare table. */
function maEmpty(st, body) {
  const days = String((body.filters && body.filters.days) || st.days || "7");
  const win = days === "1" ? "24 hours" : days + " days";
  if ((st.type && st.type !== "all") || st.lane) {
    return '<div class="empty-sm mh-empty ma-empty"><strong>No decisions match these filters</strong>' +
      "<span>Nothing of this type or lane in the last " + esc(win) + ".</span>" +
      '<button type="button" class="btn-link ma-clear" data-focus-key="ma-clear">Clear filters</button></div>';
  }
  return '<div class="empty-sm mh-empty ma-empty"><strong>Nothing to show yet</strong><span>No would-have-acted decisions in the last ' +
    esc(win) + ". Shadow benches appear after a sweep, guard decisions after a send; press Refresh to check.</span></div>";
}

function maError(code) {
  return '<div class="degraded ma-error" data-error="' + esc(code || "mailboxes_unavailable") + '"><h3>Couldn’t load the decisions</h3>' +
    "<p>The Would-have-acted list could not be read. Try again in a minute.</p>" +
    '<button class="btn-ghost ma-retry" type="button" data-focus-key="ma-retry">Retry</button></div>';
}

/** Mockup E: fleet strip, mode notice, count tiles, filters, decisions. A
 *  failed read keeps the strip and filters and offers Retry. */
function mhActionsView(data, st, a) {
  const ws = data.fleet && data.fleet.last_sweep ? data.fleet.last_sweep.workspaces : [];
  const body = a && a.body;
  const ok = body && body.ok !== false;
  const modes = ok && body.modes ? body.modes : data.modes;
  const rows = ok && Array.isArray(a.rows) ? a.rows : [];
  const list = !ok ? maError(body && body.error)
    : rows.length ? maTable(rows) + maPager(rows.length, a.next, a.moreErr) : maEmpty(st, body);
  return mhFleetBar(data.fleet, modes, true) + maNotice(modes) + (ok ? maTiles(body, st) : "") + maToolbar(st, ws) +
    '<div class="mh-tbl-card ma-card" id="mh-actions">' + list + "</div>";
}

/** Wire the tab's controls (mhPaint calls this after every paint). */
function maBind(root) {
  const on = (id, key) => {
    const el = root.querySelector("#" + id);
    if (el) el.addEventListener("change", () => mhGo({ [key]: el.value }, true));
  };
  on("ma-type", "type"); on("ma-days", "days"); on("ma-lane", "lane");
  // Clear disappears with the repaint; mhGo keeps the focused control, so
  // hand focus to the Type filter first.
  root.querySelectorAll(".ma-clear").forEach((b) => b.addEventListener("click", () => {
    const t = root.querySelector("#ma-type");
    if (t && t.focus) t.focus();
    mhGo({ type: "all", days: "7", lane: "" }, true);
  }));
  root.querySelectorAll(".ma-retry").forEach((b) => b.addEventListener("click", () => {
    if (mhUi.busy) return;
    mhUi.refocus = "k:ma-retry";
    loadMailboxes(false);
  }));
  root.querySelectorAll(".ma-more").forEach((b) => b.addEventListener("click", () => { maMore(); }));
}

/** Load more: the next page by the server's cursor, appended by key (no
 *  repeats), focus on the first new row. A failure keeps the button. */
async function maMore() {
  if (maUi.more || !maUi.next || state.mounted !== "mailboxes" || mhUi.st.tab !== "actions") return;
  maUi.more = true;
  const seq = mhUi.seq;
  const body = await mhFetch(maPath(mhUi.st, maUi.next));
  if (seq !== mhUi.seq || state.mounted !== "mailboxes") return;
  maUi.more = false;
  if (body === null) return;
  if (body.ok === false || !Array.isArray(body.rows)) {
    maUi.moreErr = true;
    mhUi.refocus = "k:ma-more";
    return mhPaint();
  }
  const fresh = maFresh(body.rows, new Set(maUi.rows.map((r) => String(r.key))));
  maUi.rows = maUi.rows.concat(fresh);
  maUi.next = body.next_before && fresh.length ? String(body.next_before) : null;
  maUi.moreErr = false;
  mhUi.refocus = fresh.length ? "k:ma-row:" + fresh[0].key : null;
  mhPaint();
}
