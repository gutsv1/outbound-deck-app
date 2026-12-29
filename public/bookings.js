/* SDR Ops -> Bookings: the Calendly booking ledger.
 * One GET /api/bookings per load and a 60 s poll; Retry on a failed row
 * (confirm, POST /api/admin/bookings/:id/retry, one re-read). The server
 * owns every judgement -- state, settling, labels, PT times, the steps a
 * retry still runs -- so nothing here reads the clock to pick a pill.
 * Render helpers are DOM-free string builders (bookings.ui.test.ts), and
 * every server string goes through esc(): lead names come from Calendly. */
"use strict";

const bkUi = {
  data: null,
  filters: { status: "all", days: 7, route: "all" },
  timer: null,
  // The id of the row whose Retry dialog is open, else null. A tick that
  // falls while it is open is held (`deferred`) and run on close (UX-G-008).
  dialog: null,
  deferred: false,
  // A Retry POST is out: Retry now sends one request however often pressed.
  busy: false,
  inflight: 0,
  // The last Retry outcome, drawn above the table until the next visit.
  note: null,
  refocus: null,
  seq: 0,
  gen: 0,
};

const BK_POLL_MS = 60000;
const BK_STATUSES = [["all", "All"], ["done", "Done"], ["no_deal", "No deal"], ["pending", "Pending"], ["failed", "Failed"], ["ignored", "Ignored"]];
const BK_ROUTES = [["all", "All"], ["outbound", "Outbound"], ["plq", "PLQ Outbound"], ["inlume", "Inlume Outbound"]];
const BK_DAYS = [[1, "24 hours"], [7, "7 days"], [30, "30 days"]];
/** Chip order and names (mockup A); the server's slack_missing labels win. */
const BK_CHANNELS = [["outbound", "Outbound"], ["plq", "PLQ"], ["inlume", "Inlume"], ["no_deal", "No-deal"]];
/** Server state -> pill. The three status treatments, plus the neutral grey
 *  pill for ignored: a personal-calendar booking is normal, not a warning. */
const BK_PILLS = {
  done: ["pill-ready", "done"],
  no_deal: ["pill-pending", "no deal"],
  pending: ["pill-pending", "pending"],
  retrying: ["pill-pending", "retrying"],
  failed: ["pill-dead", "failed"],
  ignored: ["pill-muted", "ignored"],
};
/** steps.unfinished keys as the Retry dialog names them (mockup G). */
const BK_STEP_LABELS = {
  match: "deal match", stage: "stage", owner: "owner", activity: "VIP DEMO activity", note: "cancellation note", slack: "Slack card",
};
const BK_CANCELLED_AFTER = "This booking was cancelled after it failed; retrying it would create a VIP DEMO nobody closes.";

// ── Filters in the URL (UX-D-005) ───────────────────────────────────────

function bkPick(list, value, fallback) {
  const hit = list.find((o) => String(o[0]) === String(value));
  return hit ? hit[0] : fallback;
}

/** Defaults stay out of the URL, so a plain /bookings is the default view. */
function bkHref(f) {
  const q = new URLSearchParams();
  if (f.status !== "all") q.set("status", f.status);
  if (f.days !== 7) q.set("days", String(f.days));
  if (f.route !== "all") q.set("route", f.route);
  const qs = q.toString();
  return "/bookings" + (qs ? "?" + qs : "");
}

function bkQuery(f) {
  return "/api/bookings?status=" + encodeURIComponent(f.status) + "&days=" + encodeURIComponent(f.days) +
    "&route=" + encodeURIComponent(f.route);
}

/** Only values a control can show (the audit F110 rule); `company` and
 *  `window` are the server's aliases. What was dropped leaves the address
 *  bar too (replaceState, no history entry). */
function bkReadFilters() {
  const q = new URLSearchParams(window.location.search);
  bkUi.filters = {
    status: bkPick(BK_STATUSES, q.get("status"), "all"),
    days: bkPick(BK_DAYS, q.get("days") || q.get("window"), 7),
    route: bkPick(BK_ROUTES, q.get("route") || q.get("company"), "all"),
  };
  const href = bkHref(bkUi.filters);
  if (href !== window.location.pathname + window.location.search) window.history.replaceState({}, "", href);
}

// ── Small helpers ───────────────────────────────────────────────────────

/** "40 s ago", from the SERVER's clock (generated_at), never Date.now():
 *  a skewed laptop must not age the last event (UX-C-004, EC-18). */
function bkAgo(lastIso, nowIso) {
  const last = Date.parse(lastIso || "");
  if (!Number.isFinite(last)) return null;
  const now = Date.parse(nowIso || "");
  const s = Math.max(0, Math.floor(((Number.isFinite(now) ? now : last) - last) / 1000));
  if (s < 60) return s + " s ago";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " min ago";
  const h = Math.floor(m / 60);
  return h < 48 ? h + " h ago" : Math.floor(h / 24) + " d ago";
}

/** "A", "A and B", "A, B and C". */
function bkList(items) {
  if (items.length <= 1) return items.join("");
  return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

function bkWindowText(days) {
  return days === 1 ? "the last 24 hours" : "the last " + days + " days";
}

function bkPill(state) {
  const p = BK_PILLS[state] || ["pill-pending", state || "unknown"];
  return '<span class="pill ' + p[0] + '" data-state="' + esc(state) + '">' + esc(p[1]) + "</span>";
}

/** Only an https deal link is drawn as a link (the server builds it). */
function bkSafeUrl(url) {
  return /^https:\/\//i.test(String(url || "")) ? String(url) : null;
}

function bkInFlight(r) {
  return r.state === "pending" || r.state === "retrying";
}

// ── Head, config strip, tiles (mockups A and G) ─────────────────────────

function bkHeadHtml(data) {
  const ok = !!(data && data.ok);
  const ago = ok ? bkAgo(data.last_received_at, data.generated_at) : null;
  const last = !ok ? "" : ago
    ? 'Last event received: <span title="' + esc((data.last_received_pt || "") + " PT") + '">' + esc(ago) + "</span>"
    : 'Last event received: <b class="bk-never">never</b>';
  return '<div class="page-head bk-head"><div><h1 class="page-title">Calendly Bookings</h1>' +
    '<p class="page-sub">Every invitee.created / invitee.canceled from the Calendly org webhook, and what Outbound Deck did with it.</p></div>' +
    '<div class="bk-head-right"><span class="bk-last">' + last + '</span><span class="bk-refresh">Refreshes every 60 s</span></div></div>';
}

function bkChip(ok, text) {
  return '<span class="bk-chip' + (ok ? "" : " is-missing") + '"><span class="bk-dot" aria-hidden="true"></span>' + esc(text) + "</span>";
}

/** Six chips, amber "…: secret not set" for a missing one. The Pipedrive
 *  chip is drawn only when its token is unset (test-plan GAP-7). */
function bkConfigHtml(config) {
  const c = config || {};
  const slack = c.slack || {};
  const named = {};
  (c.slack_missing || []).forEach((m) => { if (m && m.key) named[m.key] = m.label; });
  const chips = [
    bkChip(c.signing_key !== false, c.signing_key === false ? "Signing key not set" : "Signing key set"),
    bkChip(c.calendly_token !== false, c.calendly_token === false ? "Calendly token not set" : "Calendly token set"),
  ];
  if (c.pipedrive_token === false) chips.push(bkChip(false, "Pipedrive token: not set"));
  BK_CHANNELS.forEach(([key, label]) => {
    const name = "Slack · " + (named[key] || label);
    chips.push(bkChip(slack[key] !== false, slack[key] === false ? name + ": secret not set" : name));
  });
  return '<div class="bk-chips">' + chips.join("") + "</div>";
}

/** Mockup G: ONE strip naming every missing Slack secret (UX-G-002). */
function bkSlackStripHtml(config) {
  const missing = ((config && config.slack_missing) || []).filter((m) => m && m.secret);
  if (!missing.length) return "";
  const labels = bkList(missing.map((m) => esc(m.label || m.key)));
  const secrets = bkList(missing.map((m) => "<code>" + esc(m.secret) + "</code>"));
  return '<div class="notice notice-warn bk-strip" role="note"><span class="notice-ico" aria-hidden="true">!</span><div>' +
    "<strong>" + labels + " cards are not being posted.</strong> " + secrets + (missing.length === 1 ? " is" : " are") +
    " not set. Pipedrive updates still run. The affected rows show <em>slack: unconfigured</em>.</div></div>";
}

/** Tiles ignore the filters. Pending and Failed are every open row, the
 *  rest the last 24 h (GAP-ADM-4); the server counts, this only draws. */
function bkTilesHtml(counts) {
  const c = counts || {};
  const n = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? nfmt(Number(v)) : "0");
  const tile = (tone, v, label) =>
    '<div class="bk-tile bk-tile-' + tone + '"><b>' + esc(n(v)) + "</b><span>" + esc(label) + "</span></div>";
  return '<div class="bk-tiles">' + tile("ok", c.done, "Done · 24 h") + tile("warn", c.no_deal, "No deal · 24 h") +
    tile("warn", c.pending, "Pending / retrying") + tile("dead", c.failed, "Failed") +
    tile("plain", c.ignored, "Ignored (not a demo page)") + "</div>";
}

function bkFiltersHtml(f) {
  const seg = BK_STATUSES.map(([key, label]) =>
    '<button type="button" class="seg-btn" data-bk-status="' + key + '" aria-pressed="' + (f.status === key) + '">' + esc(label) + "</button>").join("");
  const opts = (list, cur) => list.map(([v, label]) =>
    '<option value="' + esc(String(v)) + '"' + (String(cur) === String(v) ? " selected" : "") + ">" + esc(label) + "</option>").join("");
  const pick = (id, label, list, cur) => '<label class="bk-pick"><span>' + label + ':</span><span class="select"><select id="' + id + '">' +
    opts(list, cur) + "</select>" + ICONS.chevron + "</span></label>";
  return '<div class="bk-filters"><div class="seg bk-seg" role="group" aria-label="Status">' + seg + "</div>" +
    pick("bk-route", "Company", BK_ROUTES, f.route) + pick("bk-days", "Window", BK_DAYS, f.days) + "</div>";
}

// ── Row cells (mockups C, D, G) ─────────────────────────────────────────

function bkReceivedCell(r) {
  const kind = r.kind === "canceled" ? "canceled" : "created";
  const detail = r.kind_detail ? ' <span class="bk-sub-inline">· ' + esc(r.kind_detail) + "</span>" : "";
  return '<div class="bk-when">' + esc(r.received_pt || "—") + '</div><span class="bk-kind bk-kind-' + kind + '">' +
    esc(kind) + "</span>" + detail;
}

function bkLeadCell(lead) {
  const l = lead || {};
  return '<div class="bk-lead">' + esc(l.name || l.email || "—") + "</div>" +
    (l.name && l.email ? '<div class="bk-sub">' + esc(l.email) + "</div>" : "");
}

function bkDealCell(r) {
  const d = r.deal;
  if (d && d.id !== null && d.id !== undefined) {
    const url = bkSafeUrl(d.url);
    const id = esc(String(d.id)) + " ↗";
    const link = url
      ? '<a class="bk-deal" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + id + "</a>"
      : '<span class="bk-deal">' + id + "</span>";
    return link + (d.match_label ? '<div class="bk-sub">' + esc(d.match_label) + "</div>" : "");
  }
  if (r.no_deal_label) return '<span class="bk-sub">' + esc(r.no_deal_label) + "</span>";
  const unmatched = ((r.steps && r.steps.unfinished) || []).includes("match");
  if (unmatched && bkInFlight(r)) return '<span class="bk-sub">matching…</span>';
  if (unmatched && r.state === "failed") return '<span class="bk-sub">not matched</span>';
  return '<span class="bk-sub">—</span>';
}

/** `ae` is null until the drain resolved it (mockup C "—"); an AE missing
 *  from the roster is amber "unknown" over the Calendly host (UX-D-003). */
function bkAeCell(ae) {
  if (!ae) return '<span class="bk-sub">—</span>';
  if (ae.known) return esc(ae.name || ae.email || "—");
  return '<span class="bk-amber">unknown</span>' + (ae.email ? '<div class="bk-sub">' + esc(ae.email) + "</div>" : "");
}

/** A finished step in words, from the drain's own result (migration 0028:
 *  stage moved|already|skipped_later_stage, owner set|already|skipped_unknown_ae,
 *  activity created|upgraded|marked_done|not_found). */
function bkStepWord(key, value, steps) {
  const b = (t, cls) => '<b class="' + (cls || "bk-ok") + '">' + esc(t) + "</b>";
  const stage = steps.stage_label || null;
  if (key === "stage") {
    if (value === "moved") return "stage → " + b(stage || "moved");
    if (value === "already") return "stage " + b("already " + (stage || "there"));
    return "stage " + b("unchanged", "bk-warn") + (value === "skipped_later_stage" ? " (later stage)" : "");
  }
  if (key === "owner") {
    if (value === "set") return "owner " + b("set");
    if (value === "already") return "owner " + b("already the AE");
    return "owner " + b("unchanged", "bk-warn");
  }
  if (key === "activity") {
    const word = { created: "created", upgraded: "upgraded", marked_done: "done", not_found: "not found" }[value] || String(value);
    return "VIP DEMO " + b(word, value === "not_found" ? "bk-warn" : "bk-ok");
  }
  return "note " + b("added");
}

/** Pipedrive steps of the row's kind. A step the retry still owes reads
 *  "…" while in flight; on a failed row the first one reads "failed" and
 *  any after it "not run" (mockup G). The card has its own column. */
function bkStepsCell(r) {
  if (r.settling) return '<span class="bk-sub">Waiting out the 60 s settle window</span>';
  if (r.state === "ignored") return '<span class="bk-sub">not a demo page</span>';
  if (r.state === "no_deal") return '<span class="bk-sub">nothing written</span>';
  const s = r.steps || {};
  const left = s.unfinished || [];
  const failed = r.state === "failed";
  if (left.includes("match")) {
    return "deal match " + (failed ? '<b class="bk-bad">failed</b>' : '<b class="bk-warn">…</b>');
  }
  const keys = r.kind === "canceled" ? ["activity", "note"] : ["stage", "owner", "activity"];
  const parts = [];
  let first = true;
  for (const k of keys) {
    const value = s[k];
    if (!left.includes(k)) {
      if (value !== null && value !== undefined) parts.push(bkStepWord(k, value, s));
      continue;
    }
    const name = failed && k === "activity" ? "VIP DEMO" : k;
    if (!failed) parts.push(esc(name) + ' <b class="bk-warn">…</b>');
    else parts.push(esc(name) + (first ? ' <b class="bk-bad">failed</b>' : ' <span class="bk-sub-inline">not run</span>'));
    first = false;
  }
  return parts.length ? parts.join(" · ") : '<span class="bk-sub">—</span>';
}

function bkSlackCell(r) {
  const v = (r.steps || {}).slack;
  if (v === "posted") return "posted" + (r.slack_label ? '<div class="bk-sub bk-chan" title="' + esc(r.slack_label) + '">' + esc(r.slack_label) + "</div>" : "");
  if (v === "unconfigured") return '<span class="bk-amber">unconfigured</span>';
  const dead = /^failed_(\d{3})$/.exec(String(v || ""));
  if (dead) return '<span class="bk-amber">not posted</span><div class="bk-sub">Slack answered ' + esc(dead[1]) + "</div>";
  return v ? esc(v) : '<span class="bk-sub">—</span>';
}

/** Copy only (mockup C tooltip); the server decides when the next try is.
 *  The ladder is FETCH_BACKOFF_MINUTES[0..4], failed on attempt 6. */
function bkLadderTip(err) {
  const ladder = "The row retries on the 1-5-15-60-360 min ladder. Nothing is written twice.";
  return /^pipedrive_429\b/.test(String(err || "")) ? "Pipedrive's daily budget is spent. " + ladder : ladder;
}

function bkStatusCell(r, maxAttempts) {
  let out = bkPill(r.state);
  if (r.state === "retrying") {
    const bits = [
      r.last_error ? String(r.last_error) : null,
      "attempt " + (Number(r.attempts) || 0) + " of " + (Number(maxAttempts) || 6),
      r.next_attempt_pt ? "next try " + r.next_attempt_pt : null,
    ].filter(Boolean);
    out += '<div class="bk-err" title="' + esc(bkLadderTip(r.last_error)) + '">' + esc(bits.join(" · ")) + "</div>";
  }
  if (r.state === "failed") {
    if (r.last_error) out += '<div class="bk-err">' + esc(r.last_error) + "</div>";
    // A cancel already closed this booking (GAP-RETRY-CANCEL): no Retry.
    out += r.retry_blocked === "cancelled_after"
      ? '<button class="btn-ghost bk-retry" type="button" disabled>Retry</button><div class="bk-sub bk-blocked">' + esc(BK_CANCELLED_AFTER) + "</div>"
      : '<button class="btn-ghost bk-retry" type="button" data-bk-retry="' + esc(r.id) + '">Retry</button>';
  }
  return out;
}

function bkRow(r, maxAttempts) {
  const demo = String(r.start_pt || "").replace(/ PT$/, "");
  return '<tr data-bk-row="' + esc(r.id) + '"><td>' + bkReceivedCell(r) + "</td><td>" + bkLeadCell(r.lead) + "</td><td>" +
    esc(r.route_label || "—") + "</td><td>" + esc(demo || "—") + "</td><td>" + bkDealCell(r) + "</td><td>" +
    bkAeCell(r.ae) + '</td><td class="bk-steps">' + bkStepsCell(r) + "</td><td>" + bkSlackCell(r) +
    '</td><td class="bk-status">' + bkStatusCell(r, maxAttempts) + "</td></tr>";
}

// ── Page regions ────────────────────────────────────────────────────────

function bkTableHtml(data) {
  const rows = data.rows || [];
  const more = data.more
    ? '<div class="bk-more">Showing the newest ' + esc(nfmt(rows.length)) + ". Narrow the filters or the window to see the rest.</div>"
    : "";
  return '<div class="panel bk-panel"><div class="table-scroll"><table class="tbl bk-table"><thead><tr><th>RECEIVED (PT)</th>' +
    "<th>LEAD</th><th>COMPANY</th><th>DEMO (PT)</th><th>DEAL</th><th>AE</th><th>STEPS</th><th>SLACK</th><th>STATUS</th></tr></thead><tbody>" +
    rows.map((r) => bkRow(r, data.max_attempts)).join("") + "</tbody></table></div>" + more + "</div>";
}

/** GAP-ADM-2: the setup guidance only when Calendly has NEVER delivered;
 *  a filter that hides every row says just that (UX-A-005). */
function bkEmptyHtml(data, f) {
  if (data.ever_received) {
    return '<div class="panel"><div class="empty empty-sm bk-empty"><h3>No events match these filters</h3><p>Nothing in ' +
      esc(bkWindowText(f.days)) + " with these filters. Try All, another company or a longer window.</p></div></div>";
  }
  return '<div class="panel"><div class="empty bk-empty"><div class="bk-empty-ico" aria-hidden="true">' + ICONS.sla + "</div>" +
    "<h3>No booking events in " + esc(bkWindowText(f.days)) + "</h3>" +
    "<p>Calendly has not delivered any event yet. If the subscription was just created, book a test slot on " +
    "<b>calendly.com/demos-example</b>. It should appear here within a minute.</p>" +
    "<p>Still empty after a test booking? Check the subscription with <code>GET /webhook_subscriptions</code> (DEPLOY.md).</p></div></div>";
}

/** 503 / network / refused. The head and filters stay, and the 60 s poll
 *  carries on, so the list comes back by itself (UX-OUT-001/002). */
const BK_ERRORS = {
  bookings_unavailable: ["Bookings unavailable", "Outbound Deck could not read the bookings ledger. This page tries again every 60 s."],
  network: ["Can’t reach Outbound Deck", "The request did not complete. Check your connection; this page tries again every 60 s."],
  admin_required: ["Not authorized", "Only an administrator can see bookings."],
};

function bkErrorHtml(data) {
  const code = String((data && data.error) || "bookings_unavailable");
  const copy = BK_ERRORS[code] || ["Bookings unavailable", "The bookings list could not be loaded. This page tries again every 60 s."];
  return '<div class="panel"><div class="degraded degraded-tall bk-degraded" data-error="' + esc(code) + '">' +
    '<div class="degraded-title">' + esc(copy[0]) + '</div><p class="degraded-body">' + esc(copy[1]) +
    " <code>" + esc(code) + '</code></p><button class="btn-ghost bk-try" type="button">Try again</button></div></div>';
}

function bkNoteHtml(note) {
  if (!note) return "";
  return '<div class="notice ' + (note.tone === "ok" ? "notice-ok" : "notice-warn") + ' bk-note"><div>' + esc(note.text) + "</div></div>";
}

function bkTopHtml(data) {
  if (!data || !data.ok) return bkHeadHtml(data);
  return bkHeadHtml(data) + bkConfigHtml(data.config) + bkSlackStripHtml(data.config) + bkTilesHtml(data.counts);
}

function bkBodyHtml(data, f, note) {
  if (!data) return '<div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div>';
  if (!data.ok) return bkErrorHtml(data);
  return bkNoteHtml(note) + ((data.rows || []).length ? bkTableHtml(data) : bkEmptyHtml(data, f));
}

function bkPageHtml(data, f, note) {
  return '<div id="bk-top">' + bkTopHtml(data) + '</div><div id="bk-filters">' + bkFiltersHtml(f) +
    '</div><div id="bk-body">' + bkBodyHtml(data, f, note) + "</div>";
}

// ── Retry (mockup G) ────────────────────────────────────────────────────

/** Names the booking and lists ONLY what a retry still runs, from the
 *  server's steps.unfinished. It says a step is done only when the row has
 *  it, and leaves out the deal when there is none (UX-G-004/005, GAP-8). */
function bkRetryDialogHtml(r, error) {
  const s = r.steps || {};
  const left = s.unfinished || [];
  const lead = (r.lead && (r.lead.name || r.lead.email)) || "This booking";
  const deal = r.deal && r.deal.id !== null && r.deal.id !== undefined ? "deal " + r.deal.id : null;
  const who = [lead, r.route_label, deal].filter(Boolean).map((t) => esc(String(t))).join(" · ");
  const todo = left.map((k) => "<strong>" + esc(BK_STEP_LABELS[k] || k) + "</strong>");
  const keys = r.kind === "canceled" ? ["activity", "note"] : ["stage", "owner", "activity"];
  const done = left.includes("match") ? [] : keys.filter((k) => !left.includes(k) && s[k] !== null && s[k] !== undefined);
  const doneText = done.length
    ? " The " + bkList(done.map((k) => BK_STEP_LABELS[k])) + (done.length === 1 ? " is" : " are") + " already done and won’t be written again."
    : "";
  const what = todo.length
    ? "Outbound Deck will retry only the steps that did not finish: " + bkList(todo) + "." + esc(doneText)
    : "Every step already finished. Outbound Deck will re-check the booking on the next drain tick.";
  return '<div class="nudge-scrim bk-scrim"></div><div class="nudge-modal bk-modal" role="dialog" aria-modal="true" aria-labelledby="bk-dialog-title">' +
    '<h2 class="nudge-title" id="bk-dialog-title">Retry this booking?</h2><p class="bk-dialog-who">' + who + "</p>" +
    '<p class="bk-dialog-what">' + what + "</p>" +
    (error ? '<p class="au-dialog-error bk-dialog-error" role="alert">' + esc(error) + "</p>" : "") +
    '<div class="nudge-acts"><button class="btn-ghost bk-cancel" type="button">Cancel</button>' +
    '<button class="btn-primary bk-confirm" type="button">Retry now</button></div></div>';
}

/** The answer to a Retry in plain words (UX-G-007). The two 409s close the
 *  dialog and re-read; anything else keeps it open to try again. */
function bkRetryOutcome(status, body, r) {
  const b = body || {};
  const lead = (r.lead && (r.lead.name || r.lead.email)) || "this booking";
  if (status === 200 && b.ok) {
    return { tone: "ok", text: "Retry queued for " + lead + ". The next drain tick (within a minute) redoes only the unfinished steps." };
  }
  if (b.error === "not_failed") {
    const now = b.state ? " (now " + String(b.state).replace(/_/g, " ") + ")" : "";
    return { tone: "warn", text: "Already being processed: " + lead + " is no longer failed" + now + ", so nothing was retried." };
  }
  if (b.error === "cancelled_after") return { tone: "warn", text: BK_CANCELLED_AFTER + " Nothing was retried." };
  if (b.error === "not_found") return { tone: "warn", text: "This booking no longer exists. Nothing was retried." };
  if (b.error === "admin_required" || b.error === "cross_origin") {
    return { keepOpen: true, text: "Not retried: only an administrator can retry a booking (" + b.error + ")." };
  }
  const why = b.error ? String(b.error) : status ? "HTTP " + status : "the request did not complete";
  return { keepOpen: true, text: "Not retried: " + why + ". Try again in a minute." };
}

function bkRowById(id) {
  const rows = (bkUi.data && bkUi.data.rows) || [];
  return rows.find((r) => String(r.id) === String(id)) || null;
}

function openBookingRetry(id) {
  const r = bkRowById(id);
  if (!r || r.state !== "failed" || r.retry_blocked || !$("#bk-dialog")) return;
  bkUi.dialog = r.id;
  bkUi.busy = false;
  dialogScrollLock(true);
  bkPaintDialog(r, null);
  // Bound per open and removed on close, so bookings.js touches no document at load.
  if (document.addEventListener) document.addEventListener("keydown", bkDialogKey);
}

function bkPaintDialog(r, error) {
  const host = $("#bk-dialog");
  if (!host) return;
  host.innerHTML = bkRetryDialogHtml(r, error);
  const cancel = $(".bk-cancel");
  if (cancel) cancel.addEventListener("click", () => closeBookingRetry(false));
  const scrim = $(".bk-scrim");
  if (scrim) scrim.addEventListener("click", () => closeBookingRetry(false));
  const confirm = $(".bk-confirm");
  if (confirm) confirm.addEventListener("click", () => confirmBookingRetry(r));
  // Opens on Cancel (F69): a stray Enter must not re-run Pipedrive writes.
  if (cancel && cancel.focus) cancel.focus();
}

/** Escape closes; Tab stays on Cancel <-> Retry now. */
function bkDialogKey(ev) {
  if (bkUi.dialog === null) return;
  if (ev.key === "Escape") { closeBookingRetry(false); return; }
  if (ev.key === "Tab") dialogTrapTab(ev, $(".bk-cancel"), $(".bk-confirm"));
}

/** Every close path. Focus goes back to the row's Retry; then ONE GET if
 *  the retry went through or a tick was held meanwhile (UX-G-006/008). */
function closeBookingRetry(reread) {
  const id = bkUi.dialog;
  bkUi.dialog = null;
  bkUi.busy = false;
  dialogScrollLock(false);
  if (document.removeEventListener) document.removeEventListener("keydown", bkDialogKey);
  const host = $("#bk-dialog");
  if (host) host.innerHTML = "";
  const opener = Array.from(document.querySelectorAll("[data-bk-retry]")).find((b) => b.dataset.bkRetry === String(id));
  if (opener && opener.focus) opener.focus();
  if (reread || bkUi.deferred) {
    bkUi.deferred = false;
    loadBookings(true);
  }
}

/** One POST however often Retry now is pressed (busy flag + disabled). */
async function confirmBookingRetry(r) {
  if (bkUi.busy || bkUi.dialog !== r.id) return;
  bkUi.busy = true;
  const btn = $(".bk-confirm");
  if (btn) btn.disabled = true;
  const gen = bkUi.gen;
  let res = null;
  let body = null;
  try {
    res = await api("/api/admin/bookings/" + encodeURIComponent(r.id) + "/retry", { method: "POST" });
    // Always drain the body: an unread response is aborted on unmount (F25).
    body = await res.json().catch(() => null);
  } catch (err) {
    if (err.message === "unauthenticated") return;
    res = null;
  }
  if (gen !== bkUi.gen || bkUi.dialog !== r.id) return;
  const outcome = bkRetryOutcome(res ? res.status : 0, body, r);
  if (outcome.keepOpen) {
    bkUi.busy = false;
    bkPaintDialog(r, outcome.text);
    return;
  }
  bkUi.note = { tone: outcome.tone, text: outcome.text };
  const live = $("#bk-live");
  if (live) live.textContent = outcome.text;
  closeBookingRetry(true);
}

// ── Load, paint, poll ───────────────────────────────────────────────────

/** A filter change is a new URL (pushState, so Back returns to the last
 *  view); the control it came from gets focus back after the reload. */
function bkGo(patch) {
  const href = bkHref(Object.assign({}, bkUi.filters, patch));
  if (href === window.location.pathname + window.location.search) return;
  const key = focusSnapshot();
  navigate(href);
  bkUi.refocus = key;
}

/** `pollOnly`: the filter bar was not repainted, so its listeners stand. */
function bkBind(pollOnly) {
  if (!pollOnly) {
    document.querySelectorAll("[data-bk-status]").forEach((b) => b.addEventListener("click", () => bkGo({ status: b.dataset.bkStatus })));
    const route = $("#bk-route");
    if (route) route.addEventListener("change", () => bkGo({ route: route.value }));
    const days = $("#bk-days");
    if (days) days.addEventListener("change", () => bkGo({ days: Number(days.value) }));
  }
  document.querySelectorAll(".bk-try").forEach((b) => b.addEventListener("click", () => loadBookings(true)));
  document.querySelectorAll("[data-bk-retry]").forEach((b) => b.addEventListener("click", () => openBookingRetry(b.dataset.bkRetry)));
}

async function loadBookings(poll) {
  if (state.mounted !== "bookings") return;
  // Responses paint in request order: a slow answer overtaken by a newer
  // one must not repaint stale rows.
  const seq = ++bkUi.seq;
  const gen = bkUi.gen;
  let body = null;
  bkUi.inflight++;
  try {
    const res = await api(bkQuery(bkUi.filters));
    body = await res.json().catch(() => null);
    // An HTML 5xx page from the edge has no JSON: same panel as a 503.
    if (!body || typeof body !== "object") body = { ok: false, error: "bookings_unavailable" };
  } catch (err) {
    // 401 already went to /signin; anything else is the network (UX-OUT-002).
    if (err.message === "unauthenticated") return;
    body = { ok: false, error: "network" };
  } finally {
    if (bkUi.gen === gen && bkUi.inflight > 0) bkUi.inflight--;
  }
  if (state.mounted !== "bookings" || gen !== bkUi.gen || seq !== bkUi.seq) return;
  bkUi.data = body;
  bkPaint(body, poll);
}

/** A poll repaints the head/tiles and the body, never the filter bar (an
 *  open <select> would snap shut), keeping focus (renderKeepFocus). The
 *  server's applied filters correct a stale URL (handoff 007). */
function bkPaint(body, poll) {
  const root = $("#bookings-root");
  if (!root) return;
  let corrected = false;
  if (body && body.ok && body.filters) {
    const f = bkUi.filters;
    const applied = {
      status: bkPick(BK_STATUSES, body.filters.status, f.status),
      days: bkPick(BK_DAYS, body.filters.days, f.days),
      route: bkPick(BK_ROUTES, body.filters.route, f.route),
    };
    corrected = applied.status !== f.status || applied.days !== f.days || applied.route !== f.route;
    if (corrected) {
      bkUi.filters = applied;
      window.history.replaceState({}, "", bkHref(applied));
    }
  }
  const top = $("#bk-top");
  const rows = $("#bk-body");
  if (poll && !corrected && top && rows && $("#bk-filters")) {
    renderKeepFocus(top, () => { top.innerHTML = bkTopHtml(body); });
    renderKeepFocus(rows, () => { rows.innerHTML = bkBodyHtml(body, bkUi.filters, bkUi.note); });
    bkBind(true);
    return;
  }
  const key = bkUi.refocus || focusSnapshot(root);
  bkUi.refocus = null;
  root.innerHTML = bkPageHtml(body, bkUi.filters, bkUi.note);
  bkBind(false);
  focusRestore(root, key);
}

/** One 60 s tick. Held while the Retry dialog is open (run on close), and
 *  never a second GET while one is out. */
function bookingsTick() {
  if (state.mounted !== "bookings") { stopBookingsPoll(); return; }
  if (bkUi.dialog !== null) { bkUi.deferred = true; return; }
  if (bkUi.inflight > 0) return;
  loadBookings(true);
}

/** ONE timer per tab: viewBookings() replaces it, and routeNow() calls this
 *  on the way to any other screen (UX-D-008). */
function stopBookingsPoll() {
  if (bkUi.timer) clearInterval(bkUi.timer);
  bkUi.timer = null;
}

function viewBookings() {
  state.mounted = "bookings";
  bkUi.gen++;
  stopBookingsPoll();
  // Per visit. A dialog left open by Back is gone with the old DOM; a stale
  // flag would hold every tick of this visit (audit F43).
  bkUi.dialog = null;
  bkUi.deferred = false;
  bkUi.busy = false;
  bkUi.inflight = 0;
  bkUi.note = null;
  bkUi.data = null;
  if (document.removeEventListener) document.removeEventListener("keydown", bkDialogKey);
  bkReadFilters();
  renderShell("bookings", '<div id="bookings-root">' + bkPageHtml(null, bkUi.filters, null) + "</div>" +
    '<div id="bk-dialog"></div><div id="bk-live" class="sr-only" role="status" aria-live="polite"></div>');
  bkBind(false);
  loadBookings(false);
  bkUi.timer = setInterval(bookingsTick, BK_POLL_MS);
}
