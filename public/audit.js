/* Intent Audit admin screen.
 * Render helpers stay pure so the browser test harness can exercise the
 * safety-critical copy without a DOM. The server owns policy and thresholds.
 */
"use strict";

const auditUi = {
  data: null,
  filters: { lane: "", intent: "", action: "", deal_id: "" },
  before: null,
  beforeNoteId: null,
  dialog: false,
  timer: null,
  // Older pages appended below the anchor page. A poll / Refresh / Try again
  // re-walks this many so the list on screen survives it (F32).
  walk: 0,
  loadedAt: null,
  // One backfill loop per tab. `gen` changes on every viewAudit(), so a loop
  // started on an earlier visit stops instead of resuming behind the user.
  backfill: { running: false, stop: false, note: "", wake: null, timer: null },
  gen: 0,
  seq: 0,
  // F113/F114/F115 (fix round 5b-2). refocus: the control a filter change
  // came from, focused again after the re-routed load. inflight: GETs out
  // for this visit; a tick never starts a second one (F114), it counts a
  // `missed` tick and the head says the data may be stale. deferred: a tick
  // fell while the mode dialog was open, applied on close (F115). held: a
  // poll's rows wait while the Deal id box has an unsubmitted edit, painted
  // on its blur (F113/F137; head, banner and tiles never wait).
  // announced: the outage line last read out by the live region (F97).
  refocus: null,
  inflight: 0,
  missed: 0,
  deferred: false,
  held: false,
  announced: "",
};

/* The backfill loop's brakes (F52). A step that moves the cursor or indexes
 * notes is followed at once (the server pages <= 8 per call); a step that
 * does neither -- or carries last_error -- waits on this ladder, and once the
 * ladder is spent the loop stops and says why. MAX_CALLS caps one run. */
const AUDIT_BACKFILL_BACKOFF_MS = [5000, 15000, 30000, 60000];
const AUDIT_BACKFILL_MAX_CALLS = 60;

/** `cursor` ({before, noteId}) defaults to the page's anchor: the cursor the
 *  URL carried at mount, normally none (newest first). */
function auditParams(cursor) {
  const c = cursor || { before: auditUi.before, noteId: auditUi.beforeNoteId };
  const q = new URLSearchParams();
  const f = auditUi.filters;
  if (f.lane) q.set("lane", f.lane);
  if (f.intent) q.set("intent", f.intent);
  if (f.action) q.set("action", f.action);
  if (f.deal_id) q.set("deal_id", f.deal_id);
  // Compound cursor (detected_at, note_id): both or neither, so a tie group
  // straddling a page boundary is never skipped (F17).
  if (c.before) {
    q.set("before", c.before);
    if (c.noteId) q.set("before_note_id", c.noteId);
  }
  return q.toString();
}

function auditResetCursor() {
  auditUi.before = null;
  auditUi.beforeNoteId = null;
  auditUi.walk = 0;
}

/** The cursor an "Older" request continues from. */
function auditNextCursor(body) {
  const b = body || {};
  return { before: b.next_before || null, noteId: b.next_before_note_id === null || b.next_before_note_id === undefined ? null : String(b.next_before_note_id) };
}

/** Older is URL state (IE-016) without a re-route: replaceState only. */
function auditWriteCursor(cursor) {
  const qs = auditParams(cursor);
  window.history.replaceState({}, "", "/audit" + (qs ? "?" + qs : ""));
}

function auditReadFilters() {
  const q = new URLSearchParams(window.location.search);
  // F110: only values a control can show. An unknown intent/action (FOO,
  // __proto__) was an invisible filter: an empty list under controls that
  // all read "All". Lanes come lower-case, `none` as `unmapped`, so a chip lights.
  const intent = q.get("intent") || "";
  const action = q.get("action") || "";
  const lane = (q.get("lane") || "").toLowerCase();
  auditUi.filters = {
    lane: lane === "none" ? "unmapped" : lane,
    intent: intent === "PHONE_REQUEST" || intent === "AVAILABILITY" ? intent : "",
    action: Object.prototype.hasOwnProperty.call(AUDIT_ACTION_LABELS, action) ? action : "",
    deal_id: q.get("deal_id") || "",
  };
  auditUi.before = q.get("before") || null;
  auditUi.beforeNoteId = auditUi.before ? (q.get("before_note_id") || null) : null;
  // ...and the address bar drops what was dropped (replaceState, no entry).
  const f = auditUi.filters;
  if (f.intent !== intent || f.action !== action || f.lane !== (q.get("lane") || "")) auditWriteCursor();
}

/* Same rule as the server (src/audit.ts deal_id): 1-12 digits. A regex
 * literal, not a string -- "\\d" in a literal is a backslash and a 'd' (F26). */
function auditDealIdOk(value) {
  return /^\d{1,12}$/.test(value);
}

function auditNavigate() {
  const qs = auditParams();
  const href = "/audit" + (qs ? "?" + qs : "");
  navigate(href);
}

function auditMinutes(iso) {
  if (!iso) return "never";
  const n = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  return n + " min ago";
}

function auditIntent(v) {
  return v === "PHONE_REQUEST" ? "Phone request" : v === "AVAILABILITY" ? "Availability" : v || "—";
}

/** INTENT as a coloured pill, like mockup A (F36). */
function auditIntentHtml(v) {
  if (v !== "PHONE_REQUEST" && v !== "AVAILABILITY") return esc(auditIntent(v));
  return '<span class="pill au-intent au-intent-' + (v === "PHONE_REQUEST" ? "phone" : "avail") + '">' + esc(auditIntent(v)) + "</span>";
}

/** Action wording per mockup A (F36); one table for the pills and the select. */
const AUDIT_ACTION_LABELS = {
  pending: ["Awaiting check", "pill-pending"],
  exists: ["Task existed", "pill-ready"],
  would_create: ["Would create", "pill-pending"],
  created: ["Created", "pill-ready"],
  skipped_closed: ["Skipped · deal closed", "pill-muted"],
  skipped_stale: ["Skipped · stale", "pill-muted"],
  failed: ["Failed", "pill-dead"],
};

function auditAction(v, error) {
  // Own keys only: a prototype name ('toString') is an unknown action (091).
  const p = typeof v === "string" && Object.prototype.hasOwnProperty.call(AUDIT_ACTION_LABELS, v) ? AUDIT_ACTION_LABELS[v] : [v || "Unknown", "pill-muted"];
  return '<span class="pill ' + p[1] + '">' + esc(p[0]) + '</span>' +
    (error ? '<div class="au-error">' + esc(error) + '</div>' : "");
}

/** F97: the outage in words, or "" when Pipedrive reads are healthy. The
 *  server stamps the outage's first failure (indexer.error_since); "Last run
 *  N min ago" alone reset to 0 on every failing tick. */
function auditOutageCopy(indexer) {
  const i = indexer || {};
  const parts = [];
  if (i.last_error) {
    const since = formatUtc(i.error_since);
    const last = formatUtc(i.last_run_at);
    parts.push((since ? "Pipedrive failing since " + since : "Pipedrive failing" + (last ? " (last attempt " + last + ")" : "")) +
      " \u2014 new replies are not indexed until it recovers.");
  }
  if (i.quota_level === "red") parts.push("Audit paused \u2014 the Pipedrive budget is red, so the cron skips Pipedrive until it recovers.");
  return parts.join(" ");
}

function auBannerHtml(mode, indexer) {
  const active = mode && mode.value === "active";
  const idx = indexer || {};
  const quota = idx.quota_level || "unknown";
  const pct = idx.quota_percent === null || idx.quota_percent === undefined ? "—" : idx.quota_percent + "%";
  const copy = active
    ? "Active mode: verified findings create the expected Pipedrive task for Kip Carlson."
    : "Shadow mode: every flagged reply is recorded here with the action the cron would take. No Pipedrive task is created until an admin switches to active.";
  const scan = idx.notes_scanned === undefined || idx.notes_scanned === null || !Number.isFinite(Number(idx.notes_scanned)) ? "" : " · " + nfmt(Number(idx.notes_scanned)) + " new notes scanned";
  // Before the first run the cursor is simply unseeded, not behind (090 O).
  const catchup = idx.caught_up === false && idx.last_run_at ? " · catching up" : "";
  // Who switched, in both modes: after a rollback the admin must still see
  // who turned creation off, and when (F112). The seed row has no author.
  const updated = mode && mode.updated_by
    ? (active ? " Switched by " : " Switched to shadow by ") + esc(mode.updated_by) +
      (mode.updated_at ? " at " + esc(formatUtc(mode.updated_at)) : "") + "."
    : "";
  // Disabled while this tab loops OR the server reports a backfill in flight,
  // so a poll / Refresh / Try again repaint can never offer a second loop (F55).
  const busy = auditUi.backfill.running || auditBackfillServerRunning(idx) ? " disabled" : "";
  const backfill = (idx.backfill && idx.backfill.status === "paging"
    ? '<button class="btn-ghost au-backfill" type="button"' + busy + '>Backfilling ' + esc(idx.backfill.day || "…") + " · " + esc(idx.backfill.pages_total || 0) + ' pages</button>'
    : '<button class="btn-ghost au-backfill" type="button"' + busy + '>Run 14-day backfill</button>') +
    '<button class="btn-ghost au-backfill-stop" type="button"' + (auditUi.backfill.running ? "" : " hidden") + '>Stop</button>';
  const bfNote = auditBackfillNote(idx.backfill);
  // F97: an outage (last_error) or a red budget is the error notice with its
  // "!" in BOTH modes -- active mode used to stay green while Pipedrive was down.
  const outage = auditOutageCopy(idx);
  const tone = outage ? "notice-bad" : active ? "notice-ok" : "notice-warn";
  return '<div class="notice ' + tone + '">' +
    (outage ? '<span class="notice-ico au-banner-ico" aria-hidden="true">!</span>' : "") +
    '<div><strong>' + esc(copy) + '</strong>' + (outage ? '<span class="au-outage">' + esc(outage) + "</span>" : "") +
    '<span class="au-banner-detail">' + updated +
    ' Last run ' + esc(auditMinutes(idx.last_run_at)) + esc(scan) + esc(catchup) + ' · cursor ' + esc(idx.cursor_day || "—") +
    ' @ offset ' + esc(idx.cursor_offset === null || idx.cursor_offset === undefined || !Number.isFinite(Number(idx.cursor_offset)) ? "—" : nfmt(Number(idx.cursor_offset))) +
    ' · Pipedrive budget ' + esc(quota) + ' (' + esc(pct) + ')' +
    (idx.last_error ? ' · ' + esc(idx.last_error) : '') + '</span></div>' +
    '<div class="au-actions">' + backfill +
    '<span class="au-backfill-note" role="status">' + esc(bfNote) + '</span></div></div>';
}

/** Page head like Reply SLA / Directives (F34, mockup A): title and subtitle,
 *  then the mode pill, the switch, when the page was last read and Refresh. */
/** "Updated 10:31Z", and once a tick found the last GET still out (or a
 *  poll failed to land) "data may be stale" (F114). */
function auditUpdatedHtml(loadedAt, stale) {
  const at = loadedAt ? formatUtc(loadedAt) : null;
  if (!at) return "";
  return "Updated " + esc(at.slice(11)) + (stale ? ' <span class="au-stale">\u00b7 data may be stale</span>' : "");
}

function auHeadHtml(mode, loadedAt, stale) {
  const active = !!(mode && mode.value === "active");
  const at = loadedAt ? formatUtc(loadedAt) : null;
  return '<div class="page-head au-head"><div><h1 class="page-title">Intent Audit</h1>' +
    '<p class="page-sub">Adam Stone inbound replies that asked for a phone call or gave availability, and whether Pipedrive got the matching task.</p></div>' +
    '<div class="au-head-tools"><span class="pill ' + (active ? "pill-ready" : "pill-pending") + '">' + (active ? "Active · creating tasks" : "Shadow mode · recording only") + '</span>' +
    '<button class="btn-primary au-mode" type="button">' + (active ? "Switch to shadow" : "Switch to active…") + '</button>' +
    (at ? '<span class="au-updated">' + auditUpdatedHtml(loadedAt, stale) + '</span>' : "") +
    '<button class="btn-ghost au-refresh" type="button">Refresh</button></div></div>';
}

function auTilesHtml(counts, mode) {
  const c = counts || {};
  // Tile 3 follows the mode, not which keys are present: the server always
  // sends both would_create and created (F25).
  const active = !!(mode && mode.value === "active");
  const num = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? "0" : nfmt(Number(n)));
  const tile = (n, label, sub) => '<div class="dl-tile au-tile"><b>' + esc(num(n)) + '</b><span>' + esc(label) + '</span><small>' + esc(sub) + '</small></div>';
  return '<div class="dl-tiles au-tiles">' +
    tile(c.flagged, "Flagged · 24h", "Inbound replies with a classified intent") +
    tile(c.exists, "Task already existed", "AC or Ken got there first") +
    tile(active ? c.created : c.would_create, active ? "Created" : "Would create", active ? "created this period" : "held by shadow mode") +
    tile(c.pending, "Awaiting 2-hour check", "Next cron tick checks the grace window") + '</div>';
}

/* F84 (fix round 5b-3): failed rows. One tile (every failed row, not 24 h:
 * a failed row never retries on its own), a notice while any exist, and the
 * admin's Retry failed. Kept apart from auTilesHtml (the four 24 h tiles are
 * pinned) and from the poll: one call in auditPageHtml, one bind in auditBind.
 * The note after a retry shows for AUDIT_RETRY_NOTE_MS, then goes.
 * F132/F136: the visible note is plain text, repainted with the block. It is
 * read out by ONE persistent role=status region outside #audit-root
 * (#au-retry-live), written once per retry and never by a poll -- a region
 * the repaint replaces is not reliably announced. Focus goes to the Failed
 * tile, or back to the button when the retry was refused, and polls keep it
 * there (renderKeepFocus; the tile carries a data-focus-key).
 * F133: a failed row older than 24 h settles skipped_stale on retry -- no
 * task -- so the notice and the note name those rows, with deal links. */
const auditRetry = { busy: false, note: "", stale: null, until: 0 };
const AUDIT_RETRY_NOTE_MS = 15 * 60 * 1000;

/** F133: "1 is older than 24 h<lead> Create it by hand: <deal links>". */
function auStaleHtml(n, deals, lead, plain) {
  const one = n === 1;
  // `plain`: text for the live region -- no links (it is sr-only: a link in
  // it would be an invisible Tab stop).
  if (plain) return nfmt(n) + (one ? " is" : " are") + " older than 24 h" + lead(one) + " Create " + (one ? "it" : "them") + " by hand: " + (deals || []).map((d) => String(d.deal_id)).join(" \u00b7 ");
  const link = (d) => '<a class="dl-deal" href="' + esc(d.pipedrive_url) + '" target="_blank" rel="noreferrer">' + esc(d.deal_id) + '</a>';
  const links = (deals || []).map(link).join(" · ");
  return esc(nfmt(n) + (one ? " is" : " are") + " older than 24 h" + lead(one) + " Create " + (one ? "it" : "them") + " by hand: ") + links;
}

function auRetryNoteHtml(plain) {
  if (!auditRetry.note || Date.now() >= auditRetry.until) return "";
  const st = auditRetry.stale;
  const note = plain ? auditRetry.note : esc(auditRetry.note);
  return note + (st && st.n > 0 ? " " + auStaleHtml(st.n, st.deals, () => " and will not get a task.", plain) : "");
}

function auFailedHtml(failed) {
  const f = failed || {};
  const count = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  const n = count(f.open);
  const stale = count(f.stale);
  const last = f.last_retry || null;
  const at = last ? formatUtc(last.at) : null;
  // F130: who/when sits under the block, full width -- in the tile it wrapped
  // and made the row taller than the 24 h tiles above.
  const meta = '<div class="au-failed-meta">' + (at
    ? '<p class="au-failed-last">' + esc("Last retry " + at + (last.by ? " by " + last.by : "") + " · " + nfmt(Number(last.rows) || 0) + " re-armed") + "</p>"
    : "") + '<p class="au-retry-note">' + auRetryNoteHtml() + "</p></div>";
  const tile = '<div class="dl-tile au-tile au-failed-tile' + (n > 0 ? " au-failed-bad" : "") + '" data-focus-key="au-failed-tile" tabindex="-1"><b>' + esc(nfmt(n)) +
    '</b><span>Failed · all time</span><small>Not retried automatically</small></div>';
  if (n === 0) return '<div class="au-failed">' + tile + meta + '</div>';
  return '<div class="au-failed">' + tile +
    '<div class="notice notice-bad au-failed-notice" role="status"><div class="notice-ico" aria-hidden="true">!</div><div><strong>' +
    esc(nfmt(n) + (n === 1 ? " task creation" : " task creations") + " failed — Retry failed") + '</strong>' +
    '<span class="au-banner-detail">Retry re-checks each on the next tick; an existing task is never created twice.</span>' +
    (stale > 0 ? '<span class="au-banner-detail">' +
      auStaleHtml(stale, f.stale_deals, (one) => ": Retry will not create " + (one ? "its task." : "their tasks.")) + "</span>" : "") +
    '</div><button class="btn-primary au-retry-failed" type="button"' + (auditRetry.busy ? " disabled" : "") + '>' +
    (auditRetry.busy ? "Retrying…" : "Retry failed") + '</button></div>' + meta + '</div>';
}

async function retryFailedAudit() {
  if (auditRetry.busy) return;
  auditRetry.busy = true;
  const btn = $(".au-retry-failed");
  if (btn) { btn.disabled = true; btn.textContent = "Retrying…"; }
  let body = null;
  try {
    const res = await api("/api/admin/audit/retry-failed", { method: "POST" });
    body = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") { auditRetry.busy = false; return; }
  }
  auditRetry.busy = false;
  const ok = !!(body && body.ok);
  auditRetry.note = ok
    ? "Re-armed " + nfmt(Number(body.rows_rearmed) || 0) + " — the next audit tick (within 10 min) re-checks them."
    : "Retry did not run: " + ((body && body.error) || "audit_unavailable") + ".";
  auditRetry.stale = ok ? { n: Number(body.rows_stale) || 0, deals: body.stale || [] } : null;
  auditRetry.until = Date.now() + AUDIT_RETRY_NOTE_MS;
  // The region-only repaint a poll does (F113): the filter bar and the
  // half-typed Deal id stand; focus inside the block is kept.
  await loadAudit(false, true);
  if (state.mounted !== "audit") return;
  auditRetryAnnounce(auRetryNoteHtml(true));
  const target = $(".au-retry-failed") || $(".au-failed-tile");
  if (target && target.focus) target.focus();
}

/** F136: the one write per retry into #au-retry-live. The same words twice
 *  are no change to read out, so the region is cleared and written a beat
 *  later. */
function auditRetryAnnounce(msg) {
  const live = $("#au-retry-live");
  if (!live) return;
  if (live.textContent !== msg) { live.textContent = msg; return; }
  live.textContent = "";
  const gen = auditUi.gen;
  setTimeout(() => { if (state.mounted === "audit" && auditUi.gen === gen) live.textContent = msg; }, 150);
}

function auChipsHtml(lanes, filters) {
  const f = filters || {};
  const laneButtons = [{ key: "", label: "All" }].concat(lanes || []).map((lane) => {
    const key = typeof lane === "string" ? lane : lane.key;
    const label = typeof lane === "string" ? lane : (lane.label || lane.key);
    return '<button class="dl-chip' + (f.lane === key ? " is-on" : "") + '" data-au-lane="' + esc(key) + '" type="button">' + esc(label) + '</button>';
  }).join("");
  return '<div class="dl-chips au-chips"><span class="au-chip-label">LANE</span>' + laneButtons +
    '<label class="select au-select"><span class="sr-only">Intent</span><select id="au-intent">' +
    '<option value="">All intents</option><option value="PHONE_REQUEST"' + (f.intent === "PHONE_REQUEST" ? " selected" : "") + '>Phone request</option>' +
    '<option value="AVAILABILITY"' + (f.intent === "AVAILABILITY" ? " selected" : "") + '>Availability</option></select></label>' +
    '<label class="select au-select"><span class="sr-only">Action</span><select id="au-action">' +
    '<option value="">All actions</option>' + Object.keys(AUDIT_ACTION_LABELS).map((a) =>
      '<option value="' + a + '"' + (f.action === a ? " selected" : "") + '>' + esc(AUDIT_ACTION_LABELS[a][0]) + '</option>').join("") +
    '</select></label><span class="au-action-chips">' + [["exists","Task existed"],["would_create","Would create"],["created","Created"],["skipped_closed","Skipped"]].map((a) => '<button class="dl-chip' + (f.action === a[0] ? " is-on" : "") + '" data-au-action="' + a[0] + '" type="button">' + a[1] + '</button>').join("") + '</span><input class="au-deal-search" id="au-deal" inputmode="numeric" placeholder="Deal id..." value="' + esc(f.deal_id) + '" /></div>';
}

/** The server stores 300 CODE POINTS; a UTF-16 slice would cut an emoji in
 *  half and render a lone surrogate (F27). The guard stays for old rows. */
function auditVerbatim(v) {
  return Array.from(String(v || "")).slice(0, 300).join("");
}

/** The row carries no activity URL, so the id links to the deal page, where
 *  Pipedrive lists the deal's activities (F42 / IE-010). https only; the
 *  server builds it from the deal id and it never carries the token. */
function auditActivityHtml(r) {
  const id = r.created_activity_id || r.existing_activity_id;
  if (!id) return "—";
  const url = String(r.pipedrive_url || "");
  // "https:\u002f\u002f" is "https://" (spelled so no line reads as a comment).
  if (!url.startsWith("https:\u002f\u002f")) return "#" + esc(id);
  return '<a class="au-activity-link" href="' + esc(url) + '" target="_blank" rel="noreferrer" title="Open deal ' + esc(r.deal_id) + ' in Pipedrive">#' + esc(id) + '</a>';
}

function auRowsHtml(rows) {
  if (!rows || !rows.length) return '<div class="empty-sm"><strong>No flagged replies match these filters.</strong><span>New classified replies will appear here after the audit indexer runs.</span></div>';
  // The table scrolls inside the panel instead of clipping ACTIVITY at 1280 (F35).
  return '<div class="table-scroll au-scroll"><table class="tbl au-table"><thead><tr><th>DETECTED</th><th>DEAL</th><th>LANE</th><th>INTENT</th><th>VERBATIM (FIRST 300 CHARS)</th><th>AC REPLY</th><th>ACTION</th><th>ACTIVITY</th></tr></thead><tbody>' +
    rows.map((r) => '<tr><td class="au-time">' + esc(formatUtc(r.detected_at) || "—") + '</td><td>' +
      (r.pipedrive_url ? '<a class="dl-deal" href="' + esc(r.pipedrive_url) + '" target="_blank" rel="noreferrer">' + esc(r.deal_id) + '</a>' : esc(r.deal_id)) +
      '</td><td><span class="pill dl-lane">' + esc(r.lane || "unmapped") + '</span></td><td>' + auditIntentHtml(r.intent) +
      '</td><td class="au-verbatim">"' + esc(auditVerbatim(r.verbatim)) + '"</td><td>' + esc(r.ac_reply_status || "none") +
      '</td><td>' + auditAction(r.action, r.last_error) + '</td><td class="au-activity">' +
      auditActivityHtml(r) + '</td></tr>').join("") +
    '</tbody></table></div>';
}

/** How many rows the switch to active will reopen (F45). The server computes
 *  reopen_eligible with the reopen's own predicate (note_add_time within
 *  24 h); would_create counts by detected_at and overstates after a
 *  backfill, so it is only the fallback for a server without the field. */
function auditReopenCount(counts) {
  const c = counts || {};
  const n = c.reopen_eligible !== undefined && c.reopen_eligible !== null ? c.reopen_eligible : c.would_create;
  return Number.isFinite(Number(n)) ? Number(n) : 0;
}

function auModeDialogHtml(mode, author, count, nowIso, error) {
  const active = mode && mode.value === "active";
  const next = active ? "shadow" : "active";
  const title = active ? "Switch Intent Audit to shadow mode?" : "Switch Intent Audit to active mode?";
  const total = count || 0;
  // Mockup B. The shadow direction writes nothing, so it carries no task
  // paragraph and no warning (F40 / 088 O1).
  const body = active
    ? '<p class="nudge-lede au-modal-what">Shadow mode keeps recording findings without creating Pipedrive tasks.</p>'
    : '<p class="nudge-lede">From the next cron tick, every flagged inbound reply that still has no matching Pipedrive task (Call to Book, Lead Gave Availability, or any call) after 2 hours gets one created: <strong>Call to Book</strong> or <strong>Lead Gave Availability - Book ASAP</strong>, assigned to Kip Carlson (10000121), due today.</p>' +
      '<div class="nudge-warn"><span class="nudge-warn-ico">!</span><span class="au-modal-what">' + esc("This writes to production Pipedrive. " + total + (total === 1 ? ' row currently marked "would create" will be created on the next tick.' : ' rows currently marked "would create" will be created on the next tick.')) + '</span></div>' +
      '<p class="nudge-what">Shadow rows stay in the history as “would create”; they are re-checked against Pipedrive before anything is created, so a task Ken made by hand in the meantime is not duplicated.</p>';
  return '<div class="nudge-scrim au-scrim" data-au-close="1"></div>' +
    '<div class="nudge-modal au-modal" role="dialog" aria-modal="true" aria-labelledby="au-mode-title">' +
    '<div class="nudge-msg-label au-eyebrow">Mode change</div><h2 class="nudge-title" id="au-mode-title">' + esc(title) + '</h2>' + body +
    '<div class="au-records"><div class="nudge-msg-label">Records as</div><p class="au-recorded">intent_audit.mode = ' + esc(next) + ' · set by ' + esc(author || state.me.email) + ' · ' + esc(nowIso || new Date().toISOString()) + '</p></div>' +
    (error ? '<p class="au-dialog-error" role="alert">The mode was not changed: ' + esc(error) + '.</p>' : '') +
    '<div class="nudge-acts"><button class="btn-ghost au-cancel" type="button">Cancel</button><button class="btn-primary au-confirm" data-mode="' + next + '" type="button">Switch to ' + next + '</button></div></div>';
}

function auModeHtml(mode, author, count, nowIso) {
  return auModeDialogHtml(mode, author, count, nowIso);
}

/** "Showing N of M": M is the unfiltered 24 h flagged count, so it is only
 *  quoted with no filter set and when it can cover what is on screen --
 *  never "Showing 50 of 9" (089/090 observation). */
function auditFooterCopy(data) {
  const n = (data.rows || []).length;
  const f = auditUi.filters || {};
  const filtered = !!(f.lane || f.intent || f.action || f.deal_id);
  const total = data.counts_24h ? Number(data.counts_24h.flagged) : NaN;
  const of = !filtered && Number.isFinite(total) && total >= n ? " of " + nfmt(total) : "";
  return "Showing " + nfmt(n) + of + " · newest first";
}

/** Head, banner and tiles: what a poll repaints above the list (F113). */
function auditTopHtml(data) {
  return auHeadHtml(data.mode, auditUi.loadedAt, auditUi.missed > 0 || auditUi.held) + auBannerHtml(data.mode, data.indexer) + auTilesHtml(data.counts_24h, data.mode) +
    auFailedHtml(data.failed);
}

/** Rows and footer: what a poll repaints inside the list (F113). */
function auditRowsRegionHtml(data) {
  return auRowsHtml(data.rows) +
    '<div class="au-footer">' + esc(auditFooterCopy(data)) +
    (auditUi.before || auditUi.walk ? ' <button class="btn-ghost au-newest" type="button">Newest</button>' : '') +
    (data.next_before ? ' <button class="btn-ghost au-more" type="button">Older ›</button>' : '') + '</div>';
}

/** The whole page. The filter bar sits in its own region that only a
 *  navigation (or Refresh) repaints, never a poll (F113). */
function auditPageHtml(data) {
  if (!data || data.ok === false) return '<div class="panel"><div class="degraded"><h3>Intent Audit unavailable</h3><p>' + esc(data && data.error || "The audit index could not be loaded.") + '</p><button class="btn-ghost au-refresh" type="button">Try again</button></div></div>';
  return '<div id="au-top">' + auditTopHtml(data) + '</div>' +
    '<div class="panel au-list"><div id="au-filters">' + auChipsHtml(data.lanes, auditUi.filters) + '</div>' +
    '<div id="au-rows">' + auditRowsRegionHtml(data) + '</div></div>';
}

/** A filter change: new URL, page 1, and the control that made it gets
 *  focus back once the re-routed page has loaded (F113 chip focus). */
function auditGo(patch) {
  const key = focusSnapshot();
  Object.assign(auditUi.filters, patch);
  auditResetCursor();
  const before = window.location.pathname + window.location.search;
  auditNavigate();
  // navigate() is a no-op on an unchanged URL: then nothing reloads to refocus.
  if (window.location.pathname + window.location.search !== before) auditUi.refocus = key;
}

/** Rows held for an unsubmitted Deal id paint when the box lets go. */
function auditFilterBlur() {
  if (!auditUi.held) return;
  auditUi.held = false;
  if (state.mounted === "audit" && auditUi.data) auditPaint(auditUi.data, true);
}

/** `pollOnly`: the filter bar was not repainted, so its listeners stand;
 *  `rowsHeld`: nor were the rows (F137). */
function auditBind(pollOnly, rowsHeld) {
  if (!pollOnly) auditBindFilters();
  document.querySelectorAll(".au-refresh").forEach((b) => b.addEventListener("click", () => loadAudit()));
  const more = rowsHeld ? null : $(".au-more");
  if (more) more.addEventListener("click", () => loadAudit(true));
  const newest = rowsHeld ? null : $(".au-newest");
  // Not navigate(): the path+query may be unchanged, and navigate() then
  // does nothing (F33). Drop the cursor from the URL and reload page 1.
  if (newest) newest.addEventListener("click", () => { auditResetCursor(); auditWriteCursor(null); loadAudit(); });
  const mode = $(".au-mode");
  if (mode) mode.addEventListener("click", openAuditDialog);
  const backfill = $(".au-backfill");
  if (backfill) backfill.addEventListener("click", runBackfill);
  const stop = $(".au-backfill-stop");
  if (stop) stop.addEventListener("click", stopBackfill);
  const retry = $(".au-retry-failed");
  if (retry) retry.addEventListener("click", retryFailedAudit);
}

function auditBindFilters() {
  document.querySelectorAll("[data-au-lane]").forEach((b) => b.addEventListener("click", () => auditGo({ lane: b.dataset.auLane || "" })));
  const intent = $("#au-intent");
  const action = $("#au-action");
  if (intent) intent.addEventListener("change", () => auditGo({ intent: intent.value }));
  if (action) action.addEventListener("change", () => auditGo({ action: action.value }));
  document.querySelectorAll("[data-au-action]").forEach((b) => b.addEventListener("click", () => auditGo({ action: b.dataset.auAction || "" })));
  const deal = $("#au-deal");
  // F113: a box the page already replaced is not the admin's entry -- Chrome
  // fires `change` on a focused input as it is removed.
  if (deal) deal.addEventListener("change", () => {
    if (deal.isConnected === false) return;
    const value = deal.value.trim();
    auditGo({ deal_id: auditDealIdOk(value) ? value : "" });
  });
  if (deal) deal.addEventListener("blur", auditFilterBlur);
}

function openAuditDialog() {
  const host = $("#au-dialog");
  if (!host) return;
  const d = auditUi.data || {};
  auditUi.dialog = true;
  dialogScrollLock(true);
  host.innerHTML = auModeDialogHtml(d.mode, state.me.email, auditReopenCount(d.counts_24h));
  bindModeDialog();
  // Bound per open and removed on close, so audit.js touches no document at load.
  if (document.addEventListener) document.addEventListener("keydown", auditDialogKey);
}

/** Escape closes; Tab stays inside the dialog (Cancel <-> confirm), and
 *  focus that escaped is pulled back to Cancel, not the write (F69). */
function auditDialogKey(ev) {
  if (!auditUi.dialog) return;
  if (ev.key === "Escape") { closeAuditDialog(); return; }
  if (ev.key === "Tab") dialogTrapTab(ev, $(".au-cancel"), $(".au-confirm"));
}

function bindModeDialog() {
  const cancel = $(".au-cancel");
  if (cancel) cancel.addEventListener("click", closeAuditDialog);
  const scrim = $(".au-scrim");
  if (scrim) scrim.addEventListener("click", closeAuditDialog);
  const confirm = $(".au-confirm");
  if (confirm) confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    let res = null;
    let body = null;
    try {
      res = await api("/api/audit/mode", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: confirm.dataset.mode }) });
      // Always drain the body: an unread response is aborted when the dialog
      // unmounts, which Chromium reports as net::ERR_ABORTED (F25).
      body = await res.json().catch(() => null);
    } catch (err) {
      if (err.message === "unauthenticated") return;
      res = null;
    }
    // Re-read on close, through the same path as a held tick (F115).
    if (res && res.ok) { auditUi.deferred = true; closeAuditDialog(); return; }
    // F44: say the switch failed and keep the dialog usable for a retry.
    confirm.disabled = false;
    if (!auditUi.dialog) return;
    const host = $("#au-dialog");
    if (host) {
      const d = auditUi.data || {};
      host.innerHTML = auModeDialogHtml(d.mode, state.me.email, auditReopenCount(d.counts_24h), undefined, (body && body.error) || "audit_unavailable");
      bindModeDialog();
    }
  });
  // F69: open (and re-open after an error) on Cancel. A stray Enter must
  // never switch production Pipedrive writes on.
  if (cancel && cancel.focus) cancel.focus();
}

function closeAuditDialog() {
  const was = auditUi.dialog;
  auditUi.dialog = false;
  dialogScrollLock(false);
  if (document.removeEventListener) document.removeEventListener("keydown", auditDialogKey);
  const host = $("#au-dialog");
  if (host) host.innerHTML = "";
  // Focus returns to the control that opened the dialog.
  const opener = was ? $(".au-mode") : null;
  if (opener && opener.focus) opener.focus();
  // F115: a tick that fell while the dialog was open is applied now, not up
  // to 30 s later (the Agents page's deferred nudge, agents.js).
  if (auditUi.deferred) {
    auditUi.deferred = false;
    loadAudit(false, true);
  }
}

/** The running flag from GET /api/audit. Read defensively:
 *  either indexer.backfill.running or indexer.backfill_running. */
function auditBackfillServerRunning(idx) {
  const i = idx || {};
  return !!((i.backfill && i.backfill.running === true) || i.backfill_running === true);
}

/** What the last run in this tab ended on, else the cursor's own last_error. */
function auditBackfillNote(cursor) {
  const note = auditUi.backfill.note || (cursor && cursor.last_error ? "Backfill: " + cursor.last_error : "");
  // F94: "Run it again" while the server still holds the run's lease left
  // the button disabled for up to 2 min with no reason given.
  const wait = !auditUi.backfill.running && auditBackfillServerRunning({ backfill: cursor }) ? auditBackfillWait(cursor.available_at) : "";
  return note && wait ? note + " " + wait : note || wait;
}

/** "Available again in ~2 min." from the server's lease end, else "". */
function auditBackfillWait(availableAt) {
  const ms = Date.parse(availableAt || "") - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return "Available again in ~" + Math.max(1, Math.ceil(ms / 60000)) + " min.";
}

function auditBackfillPaint(note) {
  const bf = auditUi.backfill;
  if (note !== undefined) bf.note = note;
  const button = $(".au-backfill");
  if (button) button.disabled = bf.running;
  const stop = $(".au-backfill-stop");
  if (stop) stop.hidden = !bf.running;
  const line = $(".au-backfill-note");
  if (line) line.textContent = bf.note;
}

function auditBackfillLive(gen) {
  return state.mounted === "audit" && auditUi.gen === gen && !auditUi.backfill.stop;
}

/** setTimeout that Stop can cut short. */
function auditBackfillSleep(ms) {
  const bf = auditUi.backfill;
  return new Promise((resolve) => {
    bf.wake = () => { clearTimeout(bf.timer); bf.timer = null; bf.wake = null; resolve(); };
    bf.timer = setTimeout(bf.wake, ms);
  });
}

function stopBackfill() {
  const bf = auditUi.backfill;
  if (!bf.running) return;
  bf.stop = true;
  if (bf.wake) bf.wake();
  auditBackfillPaint("Stopping after the current step…");
}

/** POST /api/admin/audit/backfill until done, with the F52 brakes. Every
 *  exit -- done, gate error, transport error, stall, cap, Stop, route
 *  leave -- clears `running` and the page is re-read from the server. */
async function runBackfill() {
  const bf = auditUi.backfill;
  if (bf.running) return;
  const gen = auditUi.gen;
  const start = auditUi.data && auditUi.data.indexer && auditUi.data.indexer.backfill;
  let last = start ? start.day + "@" + start.offset : "";
  let calls = 0;
  let stalls = 0;
  bf.running = true;
  bf.stop = false;
  auditBackfillPaint("");
  const button = $(".au-backfill");
  // F83: the label changes at the click, not after the first response.
  if (button) button.textContent = "Backfill starting\u2026";
  try {
    while (auditBackfillLive(gen)) {
      if (calls >= AUDIT_BACKFILL_MAX_CALLS) { bf.note = "Backfill paused after " + calls + " calls. Run it again to continue."; break; }
      calls++;
      let res = null;
      let body = null;
      try {
        res = await api("/api/admin/audit/backfill", { method: "POST" });
        body = await res.json().catch(() => null);
      } catch (err) {
        if (err.message === "unauthenticated") return;
      }
      if (!res || !res.ok || !body || body.ok === false) {
        bf.note = "Backfill stopped: " + ((body && body.error) || "backfill_unavailable");
        if (button) button.textContent = (body && body.error) || "Backfill unavailable";
        break;
      }
      if (body.done === true) {
        bf.note = "Backfill complete.";
        if (button) button.textContent = "Backfill complete";
        break;
      }
      const c = body.cursor || {};
      const key = c.day + "@" + c.offset;
      const moved = !body.last_error && (Number(body.notes_indexed) > 0 || key !== last);
      last = key;
      if (button) button.textContent = "Backfill in progress…";
      if (moved) { stalls = 0; auditBackfillPaint(""); continue; }
      const why = body.last_error ? String(body.last_error) : "no new notes";
      // F94: the run's call count AND how many in a row failed, not "no
      // progress after 9 calls" when only the last 5 failed.
      if (stalls >= AUDIT_BACKFILL_BACKOFF_MS.length) {
        bf.note = "Backfill paused after " + calls + " calls: the last " + (stalls + 1) + (body.last_error ? " failed" : " made no progress") + " (" + why + "). Run it again later.";
        break;
      }
      const wait = AUDIT_BACKFILL_BACKOFF_MS[stalls++];
      auditBackfillPaint("No progress (" + why + ") — retrying in " + wait / 1000 + " s.");
      await auditBackfillSleep(wait);
    }
    if (bf.stop) bf.note = "Backfill stopped. Run it again to resume from the cursor.";
  } finally {
    bf.running = false;
    bf.stop = false;
  }
  if (auditUi.gen === gen) loadAudit(); else auditBackfillPaint();
}

async function auditGet(cursor) {
  const res = await api("/api/audit?" + auditParams(cursor));
  return res.json();
}

/** `poll`: a timer tick (or a held one) -- repaints only around the filter
 *  bar (F113). Anything else -- mount, Refresh, Older -- paints the page. */
async function loadAudit(append, poll) {
  if (state.mounted !== "audit") return;
  // Responses paint in request order: a slow Refresh overtaken by a poll
  // must not repaint stale rows (F43 O2).
  const seq = ++auditUi.seq;
  const gen = auditUi.gen;
  const prev = auditUi.data;
  let body;
  auditUi.inflight++;
  try {
    if (append) {
      const cursor = auditNextCursor(prev);
      body = await auditGet(cursor);
      if (body && body.ok && prev && prev.ok) {
        body.rows = (prev.rows || []).concat(body.rows || []);
        if (seq === auditUi.seq) { auditUi.walk++; auditWriteCursor(cursor); }
      }
    } else {
      // Re-walk: the anchor page, then as many Older pages as were on screen.
      body = await auditGet();
      let walk = 0;
      while (body && body.ok && walk < auditUi.walk && body.next_before) {
        const more = await auditGet(auditNextCursor(body));
        if (!more || !more.ok) { body = more; break; }
        body = Object.assign({}, body, { rows: (body.rows || []).concat(more.rows || []), next_before: more.next_before, next_before_note_id: more.next_before_note_id });
        walk++;
      }
      if (body && body.ok && seq === auditUi.seq) auditUi.walk = walk;
    }
  } catch (err) {
    // 401 already went to /signin. Anything else (network down, an HTML 5xx
    // page) paints the degraded panel with Try again, like loadSla (F44).
    if (err.message === "unauthenticated") return;
    body = { ok: false, error: "audit_unavailable" };
  } finally {
    if (auditUi.gen === gen && auditUi.inflight > 0) auditUi.inflight--;
  }
  if (state.mounted !== "audit" || seq !== auditUi.seq) return;
  if (body && body.ok) { auditUi.loadedAt = new Date().toISOString(); auditUi.missed = 0; }
  auditUi.data = body;
  auditPaint(body, poll);
}

/** F113: a poll repaints the head/banner/tiles and the rows, never the
 *  filter bar; only the rows wait, for an unsubmitted Deal id (F137). Focus inside a
 *  repainted region is put back (renderKeepFocus); a full paint restores the
 *  control a filter change came from. */
function auditPaint(body, poll) {
  const root = $("#audit-root");
  if (!root) return;
  auditAnnounce(body);
  const top = $("#au-top");
  const rows = $("#au-rows");
  if (poll && body && body.ok && top && rows && $("#au-filters")) {
    // F137: the head/banner/tiles always; the rows wait only while the Deal
    // id box holds an edit not yet submitted (the head says so meanwhile).
    const f = document.activeElement;
    auditUi.held = !!(f && f.id === "au-deal" && String(f.value || "").trim() !== (auditUi.filters.deal_id || ""));
    renderKeepFocus(top, () => { top.innerHTML = auditTopHtml(body); });
    if (!auditUi.held) renderKeepFocus(rows, () => { rows.innerHTML = auditRowsRegionHtml(body); });
    auditBind(true, auditUi.held);
    return;
  }
  const key = auditUi.refocus || focusSnapshot(root);
  auditUi.refocus = null;
  auditUi.held = false;
  root.innerHTML = auditPageHtml(body);
  auditBind();
  focusRestore(root, key);
}

/** F97: a poll-delivered outage is read out. The live region sits outside
 *  #audit-root, so it survives every repaint and speaks only on a change
 *  (a replaced live region is not reliably announced). */
function auditAnnounce(body) {
  const live = $("#au-live");
  if (!live) return;
  const msg = body && body.ok ? auditOutageCopy(body.indexer) : "";
  if (msg === auditUi.announced) return;
  if (msg || (body && body.ok)) live.textContent = msg || (auditUi.announced ? "Pipedrive reads recovered." : "");
  auditUi.announced = msg;
}

/** One 30 s tick. */
function auditTick() {
  // Leaving the route stops the poll instead of leaving it to fire inert.
  if (state.mounted !== "audit") { clearInterval(auditUi.timer); auditUi.timer = null; return; }
  // F115: held, not dropped -- closeAuditDialog() applies it.
  if (auditUi.dialog) { auditUi.deferred = true; return; }
  // F114: never a second GET while one is out (each answer used to be
  // discarded for the newer request, so the page froze); say it may be stale.
  if (auditUi.inflight > 0) { auditUi.missed++; auditStalePaint(); return; }
  loadAudit(false, true);
}

function auditStalePaint() {
  const el = $(".au-updated");
  if (el) el.innerHTML = auditUpdatedHtml(auditUi.loadedAt, auditUi.missed > 0 || auditUi.held);
}

function viewAudit() {
  state.mounted = "audit";
  auditUi.gen++;
  // A dialog left open by Back / a rail click is gone with the old DOM; a
  // stale flag would skip every poll on this visit (F43).
  auditUi.dialog = false;
  if (document.removeEventListener) document.removeEventListener("keydown", auditDialogKey);
  auditUi.walk = 0;
  // The poll bookkeeping is per visit: an answer still out from the last
  // one is discarded by gen/seq and must not block this visit's ticks.
  auditUi.refocus = null;
  auditUi.inflight = 0;
  auditUi.missed = 0;
  auditUi.deferred = false;
  auditUi.held = false;
  auditUi.announced = "";
  auditReadFilters();
  renderShell("audit", '<div id="audit-root"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div><div id="au-dialog"></div>' +
    '<div id="au-live" class="sr-only" role="status" aria-live="polite"></div>' +
    '<div id="au-retry-live" class="sr-only" role="status" aria-live="polite"></div>');
  loadAudit();
  if (auditUi.timer) clearInterval(auditUi.timer);
  auditUi.timer = setInterval(auditTick, 30000);
}
