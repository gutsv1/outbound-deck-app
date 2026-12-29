/* Fleet Directives admin screen (spec §11 mockups E/F/G).
 * Render helpers are pure string builders so sdrops.ui.test.ts can pin the
 * safety copy without a DOM. The browser computes NO policy: availability,
 * cooldown and the daily cap arrive decided in GET /api/directives
 * (targets[].blocked, limits). Nothing is posted until the confirm step, and
 * the draft lives in memory only (dirUi.draft) — never in storage.
 */
"use strict";

const dirUi = {
  data: null, draft: "", all: true, lanes: [], result: null, dialog: false, busy: false, timer: null,
  // seq/shown: a load answered after a newer one was painted is dropped
  // (F135). refreshError: why the last Refresh failed, kept until one works (F129).
  seq: 0, shown: 0, refreshError: null, refreshing: false,
};
const DIR_POLL_MS = 60000;
const DIR_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const DIR_REASONS = {
  cooldown: (t) => "cooldown · " + nfmt(t.cooldown_minutes || 0) + " min left",
  no_orchestrator_session: () => "no orchestrator session",
  agent_not_in_snapshot: () => "not in the fleet snapshot — Refresh",
  agent_not_running: () => "agent not running",
  unconfigured: () => "JetHatch key not configured",
  daily_cap: () => "daily cap reached",
  key_rejected: () => "JetHatch rejected the API key",
};
/** Server and upstream codes in words (F127, F135): a chip or a notice never
 *  shows `jethatch_key_rejected`. Keyed on the code before any ": detail". */
const DIR_CODE_WORDS = {
  jethatch_key_rejected: "JetHatch rejected the API key",
  jethatch_unreachable: "JetHatch couldn’t be reached",
  jethatch_rate_limited: "JetHatch is rate-limiting requests",
  jethatch_session_not_found: "session closed upstream",
  jethatch_unconfigured: "JetHatch key not configured",
  jethatch_bad_json: "JetHatch sent an unreadable answer",
  ledger_unavailable: "not sent",
  fleet_unavailable: "Outbound Deck’s database didn’t answer",
  fleet_cache_unreadable: "the stored fleet snapshot is unreadable",
  outbound_deck_unreachable: "Outbound Deck couldn’t be reached",
  no_orchestrator_session: "no orchestrator session",
  agent_not_in_snapshot: "not in the fleet snapshot",
  agent_not_running: "agent not running",
  daily_cap: "daily cap reached",
  key_rejected: "JetHatch rejected the API key",
  unconfigured: "JetHatch key not configured",
};
/** A failure that is the KEY's, not the agent's: resending to one agent
 *  fails the same way, so no per-agent Resend is offered (F127). */
const DIR_KEY_WIDE = ["jethatch_key_rejected", "jethatch_unconfigured"];
function dirCode(code) { return String(code || "").split(":")[0].trim(); }
function dirWords(code) {
  const key = dirCode(code);
  if (!key) return "";
  if (Object.prototype.hasOwnProperty.call(DIR_CODE_WORDS, key)) return DIR_CODE_WORDS[key];
  const status = /^jethatch_(\d{3})$/.exec(key);
  return status ? "JetHatch answered " + status[1] : key.replaceAll("_", " ");
}
const DIR_ERRORS = {
  directive_daily_cap: "The fleet-wide daily cap is used up. Nothing was sent. Try again after 00:00 UTC.",
  no_targets_available: "No agent can receive this right now — every target is blocked. Nothing was sent.",
  jethatch_unconfigured: "JetHatch key not configured on the Worker. Nothing was sent.",
  directives_unavailable: "Outbound Deck’s own database didn’t answer. Nothing was sent.",
  // The request died mid-send (F134): posts may already have gone out, and
  // an unconfirmed claim only holds its agent for 10 minutes.
  outbound_deck_unreachable: "We couldn’t confirm what was sent — Outbound Deck stopped answering during the send. Check the history below before resending.",
  admin_required: "This screen is for administrators. Nothing was sent.",
  confirmation_required: "The send was not confirmed. Nothing was sent.",
  directive_empty: "The directive is empty. Nothing was sent.",
  directive_too_long: "The directive is over the byte limit. Nothing was sent.",
  directive_bad_chars: "The directive contains control characters. Nothing was sent.",
  targets_invalid: "The selected targets are not active lanes. Nothing was sent.",
};

/** UTF-8 bytes, which is what the server's 4,096 limit counts (not chars). */
function utf8Bytes(str) { return new TextEncoder().encode(String(str || "")).length; }
function dirMinutes(iso) {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  return isNaN(at) ? null : Math.max(0, Math.floor((Date.now() - at) / 60000));
}
function dirStamp(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !isNaN(d.getTime()) ? d.toISOString().slice(0, 16).replace("T", " ") + "Z" : "—";
}
function dirId(id) { return "D-" + String(id === null || id === undefined ? "" : id).padStart(4, "0"); }
function dirNum(v) { return v === null || v === undefined ? "—" : nfmt(Number(v)); }
function dirAgentsWord(n) { return n === 1 ? "1 agent" : nfmt(n) + " agents"; }
/** With no fleet snapshot the server's agent name is the lane key itself
 *  ("westi westi"); the lane's label reads better there (F62). */
function dirName(t) {
  const n = t.agent && t.agent.name;
  return (n && n !== t.lane ? n : null) || t.label || n || t.lane;
}
function dirSelectable(t) { return !!t && t.available === true && !t.blocked; }
function dirSelected(t, sel) { return dirSelectable(t) && (sel.all || (sel.lanes || []).includes(t.lane)); }
function dirChosen(targets, sel) { return (targets || []).filter((t) => dirSelected(t, sel)); }

// ── Composer (mockup E, left) ─────────────────────────────────────────────

function dirCounterHtml(bytes, limits) {
  const max = limits && limits.max_bytes;
  const over = max !== undefined && max !== null && bytes > max;
  return '<span class="dir-count' + (over ? " is-over" : "") + '" id="dir-count">' + nfmt(bytes) + " / " + dirNum(max) + " bytes" +
    (over ? '<span class="dir-count-help">Over the ' + nfmt(max) + "-byte limit by " + nfmt(bytes - max) + " bytes — trim before sending.</span>" : "") + "</span>";
}
/** The ONLY client-side gate: non-empty, within the server's max_bytes, and at
 *  least one selectable target. Everything else is the server's verdict. */
function dirCanReview(bytes, limits, sendable) {
  const max = limits && limits.max_bytes;
  return bytes > 0 && (max === undefined || max === null || bytes <= max) && sendable > 0;
}
/** Mockup E: ONE left panel -- directive, counter flush right, the SEND TO
 *  rows (`targetsHtml`), then Clear / Review bottom-right (F57). */
function dirComposerHtml(draft, limits, sendable, targetsHtml) {
  const bytes = utf8Bytes(draft);
  const ok = dirCanReview(bytes, limits, sendable === undefined ? 1 : sendable);
  return '<div class="panel dir-compose"><div class="panel-head"><div><div class="panel-label">DIRECTIVE</div><div class="panel-note">Markdown · max ' + dirNum(limits && limits.max_bytes) + ' bytes</div></div></div>' +
    '<div class="panel-body"><label class="dir-label" for="dir-body">Rules directive</label>' +
    '<textarea id="dir-body" class="dir-textarea" rows="14" spellcheck="false" placeholder="Write the rules directive in markdown…">' + esc(draft) + '</textarea>' +
    '<div class="dir-count-row">' + dirCounterHtml(bytes, limits) + '</div></div>' + (targetsHtml || "") +
    '<div class="dir-compose-foot"><div class="dir-compose-acts"><button class="btn-ghost" type="button" data-dir-clear="1"' + (bytes === 0 ? " disabled" : "") + '>Clear</button>' +
    '<button class="btn-primary" type="button" id="dir-review" data-dir-review="1"' + (ok ? "" : " disabled") + '>Review and send…</button></div></div></div>';
}

// ── Targets (mockup E, "Send to") ─────────────────────────────────────────

function dirStatusLine(t) {
  if (t.blocked) return DIR_REASONS[t.blocked] ? DIR_REASONS[t.blocked](t) : String(t.blocked).replaceAll("_", " ");
  const m = t.session ? dirMinutes(t.session.updated_at) : null;
  return "orchestrator session · updated " + (m === null ? "—" : nfmt(m) + " min ago");
}
function dirTargetsHtml(targets, selection, snapshot) {
  const list = targets || [];
  const sel = selection || { all: true, lanes: [] };
  const open = list.filter(dirSelectable).length;
  const rows = list.map((t) => {
    const blocked = !!t.blocked;
    const on = dirSelected(t, sel);
    return '<label class="dir-target' + (blocked ? " is-blocked" : "") + (on ? " is-on" : "") + '" data-dir-row="' + esc(t.lane) + '">' +
      '<input type="checkbox" data-dir-lane="' + esc(t.lane) + '"' + (on ? " checked" : "") + (blocked ? " disabled" : "") + ' />' +
      '<span class="dir-target-main"><span class="dir-target-name">' + esc(dirName(t)) + '</span><span class="dir-target-lane">' + esc(t.lane) + '</span>' +
      '<span class="dir-target-status' + (blocked ? " is-blocked" : "") + '">' + esc(dirStatusLine(t)) + '</span></span></label>';
  }).join("");
  // Tri-state master (F62): some but not all of the open rows chosen reads
  // "mixed" -- paintDirectives() sets .indeterminate from aria-checked.
  const chosen = list.filter((t) => dirSelected(t, sel)).length;
  const mixed = !sel.all && chosen > 0 && chosen < open;
  return '<div class="dir-targets"><div class="dir-section-head"><div class="panel-label">SEND TO</div><div class="panel-note">' + esc(nfmt(open)) + ' of ' + esc(nfmt(list.length)) + ' orchestrator sessions available</div></div>' +
    '<label class="dir-target dir-target-all' + (sel.all ? " is-on" : "") + (mixed ? " is-mixed" : "") + '"><input type="checkbox" data-dir-all="1"' + (sel.all ? " checked" : "") +
    ' aria-checked="' + (sel.all ? "true" : mixed ? "mixed" : "false") + '"' + (open === 0 ? " disabled" : "") + ' />' +
    '<span class="dir-target-main"><span class="dir-target-name">All ' + esc(DIR_WORDS[list.length] || nfmt(list.length)) + ' SDR agents</span><span class="dir-target-status">' +
    (mixed ? esc(nfmt(chosen) + " of " + nfmt(open) + " selected") : esc(nfmt(open)) + ' orchestrator session' + (open === 1 ? "" : "s") + ' found') +
    (open < list.length ? " · blocked agents are skipped" : "") + '</span></span></label>' +
    '<div class="dir-target-grid">' + rows + '</div>' + (list.length ? "" : '<div class="empty-sm"><strong>No active lanes.</strong><span>Targets come from the active lanes; there is nothing to send to.</span></div>') +
    '<div class="dir-footnote">Session = the agent’s most recently updated session whose title contains “orchestrator”, taken from the fleet snapshot the Agents page already has, or from the last cron sample when that snapshot is missing or stale. An agent without one is skipped and says so.</div></div>';
}

// ── Preview (mockup E, right) ─────────────────────────────────────────────

/** Mirrors frameDirective() in src/directives.ts with the id the server will
 *  assign shown as a placeholder. The real header is the server's. */
function dirHeaderTemplate(email, iso) {
  return "[Outbound Deck directive #D-… · from " + email + " · " + iso + "]\n" +
    "Apply the following operating rules to the SDR process from now on. Acknowledge in this session, then continue your current cycle.\n—";
}
function dirPreviewMessage(me, draft) {
  return dirHeaderTemplate((me && me.email) || "", new Date().toISOString()) + "\n" + String(draft || "");
}
function dirPreviewHtml(me, limits, draftBytes, draft) {
  const l = limits || {};
  const bytes = draftBytes === undefined ? utf8Bytes(draft) : draftBytes;
  const body = draft ? String(draft) : "(your directive body · " + nfmt(bytes) + " bytes, sent verbatim)";
  return '<div class="panel dir-preview"><div class="panel-head"><div><div class="panel-label">WHAT EACH AGENT RECEIVES</div><div class="panel-note">Header added by the server · body sent verbatim · ' + esc(nfmt(bytes)) + ' bytes</div></div></div>' +
    '<pre class="dir-pre"><span class="dir-pre-head">' + esc(dirHeaderTemplate((me && me.email) || "", new Date().toISOString())) + '</span>\n' + esc(body) + '</pre>' +
    '<div class="dir-footnote">The header is added by the server and cannot be edited. The body is sent verbatim.</div>' +
    '<div class="dir-gates"><div class="panel-label">GATES</div><ol>' +
    '<li><strong>Admin only</strong> — members get 403 <code>admin_required</code></li>' +
    '<li><strong>Confirmed</strong> — the dialog quotes the exact text and names every agent</li>' +
    '<li><strong>Rate-limited</strong> — ' + esc(dirNum(l.cooldown_minutes)) + ' min per agent after a delivered directive, ' + esc(dirNum(l.daily_cap)) + ' sends per day fleet-wide</li>' +
    '<li><strong>Recorded</strong> — text, author, time and per-agent result in <code>sdr_directives</code></li></ol></div></div>';
}

// ── Confirmation (mockup F) ───────────────────────────────────────────────

/** `agents` is [{name, lane, blocked, reason}] — the rows the admin is about
 *  to send to. Blocked ones are named as skipped and excluded from N. */
function dirConfirmAgents(targets, sel) {
  return (targets || []).filter((t) => sel.all || dirSelected(t, sel))
    .map((t) => ({ name: dirName(t), lane: t.lane, blocked: t.blocked || null, reason: t.blocked ? dirStatusLine(t) : null }));
}
function dirConfirmHtml(preview, agents, bytes) {
  const list = agents || [];
  const go = list.filter((a) => !a.blocked);
  const held = list.filter((a) => a.blocked);
  const n = go.length;
  return '<div class="nudge-scrim" data-dir-close="1"></div><div class="nudge-modal dir-modal" role="dialog" aria-modal="true" aria-labelledby="dir-confirm-title">' +
    '<div class="nudge-head"><span class="nudge-badge is-idle">FLEET DIRECTIVE</span></div>' +
    '<h2 class="nudge-title" id="dir-confirm-title">Send this directive to ' + esc(dirAgentsWord(n)) + '?</h2>' +
    // Mockup F (F72b): one regular-weight paragraph -- where it goes, who it
    // reaches, what is recorded.
    '<p class="nudge-what dir-confirm-what">It is posted as a message into each agent’s orchestrator session: ' +
    (n ? '<strong>' + esc(go.map((a) => a.name).join(", ")) + '</strong>.' : 'no agent is available right now.') +
    ' Each delivery is recorded with your email; a failed delivery does not start that agent’s cooldown.' +
    (held.length ? ' Skipped: ' + esc(held.map((a) => a.name + " (" + a.reason + ")").join(", ")) + '.' : '') + '</p>' +
    '<div class="nudge-warn"><span class="nudge-warn-ico">!</span>This reaches production SDR orchestrators working real Pipedrive deals.</div>' +
    '<div class="nudge-msg-label">THE EXACT MESSAGE THAT WILL BE SENT' + (bytes === undefined || bytes === null ? "" : " (" + esc(nfmt(bytes)) + " BYTES + HEADER)") + '</div>' +
    '<pre class="dir-pre dir-confirm-msg">' + esc(preview) + '</pre>' +
    '<div class="nudge-acts"><button class="btn-ghost dir-cancel" type="button" data-dir-close="1">Cancel</button>' +
    '<button class="btn-primary" type="button" data-dir-send="1"' + (n ? "" : " disabled") + '>' + (n ? "Send to " + esc(dirAgentsWord(n)) : "no agents available") + '</button></div></div>';
}

// ── Results and history (mockup G) ────────────────────────────────────────

/** One chip per delivery row. The error text is the server's and is escaped. */
function dirChip(d) {
  const name = d.agent_name || d.lane;
  // A claim whose outcome was never written (CR-6): it may have gone out.
  // Muted, not green: it is held as delivered, not known to be (F135).
  if (d.ok && d.error === "unconfirmed") return '<span class="pill dir-chip dl-muted">' + esc(name) + ' · unconfirmed</span>';
  if (d.ok) return '<span class="pill dir-chip dl-ok">' + esc(name) + '</span>';
  if (d.skipped && d.error === "ledger_unavailable") return '<span class="pill dir-chip dl-dead">' + esc(name) + ' · not sent</span>';
  if (d.skipped && d.error === "cooldown") return '<span class="pill dir-chip dl-muted">' + esc(name) + ' · cooldown</span>';
  if (d.skipped) return '<span class="pill dir-chip dl-muted">' + esc(name) + ' · ' + esc(dirWords(d.error) || "skipped") + '</span>';
  return '<span class="pill dir-chip dl-dead">' + esc(name) + ' · ' + esc(dirWords(d.error) || "failed") + '</span>';
}
/** `delivered` is CONFIRMED only; an unconfirmed claim and a never-posted
 *  ledger_unavailable agent are their own words, not "delivered" and not
 *  "skipped" (F135). */
function dirCountsOf(row) {
  const d = row.deliveries || [];
  if (!d.length) return { delivered: row.delivered || 0, unconfirmed: 0, failed: row.failed || 0, cooldown: 0, not_sent: 0, skipped: row.skipped || 0 };
  const unconfirmed = d.filter((x) => x.ok && x.error === "unconfirmed").length;
  const cooldown = d.filter((x) => x.skipped && x.error === "cooldown").length;
  const notSent = d.filter((x) => x.skipped && x.error === "ledger_unavailable").length;
  return {
    delivered: d.filter((x) => x.ok).length - unconfirmed,
    unconfirmed,
    failed: d.filter((x) => !x.ok && !x.skipped).length,
    cooldown,
    not_sent: notSent,
    skipped: d.filter((x) => x.skipped).length - cooldown - notSent,
  };
}
function dirCountLine(c) {
  const parts = [nfmt(c.delivered || 0) + " delivered"];
  if (c.unconfirmed) parts.push(nfmt(c.unconfirmed) + " unconfirmed");
  if (c.failed) parts.push(nfmt(c.failed) + " failed");
  if (c.cooldown) parts.push(nfmt(c.cooldown) + " cooldown");
  if (c.not_sent) parts.push(nfmt(c.not_sent) + " not sent");
  if (c.skipped) parts.push(nfmt(c.skipped) + " skipped");
  return parts.join(" · ");
}
/** The result's headline (F127): "NOT DELIVERED" when nothing is confirmed
 *  and the outcome is KNOWN (per-agent rows, or recorded counts); an older
 *  counts-unknown body keeps "SENT" rather than guess. */
function dirResultLabel(c, known) {
  return c.delivered ? "SENT" : c.unconfirmed ? "UNCONFIRMED" : known === false ? "SENT" : "NOT DELIVERED";
}
/** The stale-session hint and a "Resend to <Agent>" per failed delivery.
 *  Resend pre-selects that lane only, with the same body (E2E-DIR-012). */
function dirHintsHtml(row) {
  const all = (row.deliveries || []).filter((d) => !d.ok && !d.skipped);
  // Key-wide failures get one hint and no Resend: a per-agent retry would be
  // refused identically (F127).
  const keyWide = all.filter((d) => DIR_KEY_WIDE.includes(dirCode(d.error)));
  const failed = all.filter((d) => !keyWide.includes(d));
  const stale = failed.filter((d) => d.error === "jethatch_session_not_found");
  return (keyWide.length ? '<div class="dir-hint">' + esc(dirWords(keyWide[0].error)) + ' for ' +
      esc(keyWide.length === 1 ? keyWide[0].agent_name || keyWide[0].lane : dirAgentsWord(keyWide.length)) +
      '. Resending to one agent would be refused the same way — fix JETHATCH_API_KEY on the Worker, Refresh, then send again.</div>' : "") +
    stale.map((d) => '<div class="dir-hint">' + esc(d.agent_name || d.lane) + ': the cached session id was stale (closed upstream). Refresh the fleet snapshot and resend to ' + esc(d.agent_name || d.lane) + ' only.</div>').join("") +
    (failed.length ? '<div class="dir-row-acts">' + failed.map((d) =>
      '<button class="btn-ghost" type="button" data-dir-resend="' + esc(row.id) + '" data-dir-resend-lane="' + esc(d.lane) + '">Resend to ' + esc(d.agent_name || d.lane) + '</button>').join("") + '</div>' : "");
}
function dirErrorNotice(code, extra, status) {
  // An unknown code is "Nothing was sent" only on a 4xx: the server refuses
  // those before any post. A 5xx or no status proves nothing (F134).
  const what = dirWords(code) || "unknown error";
  const copy = DIR_ERRORS[code] || (status >= 400 && status < 500
    ? "Send refused (" + what + "). Nothing was sent."
    : "Send failed (" + what + "). We couldn’t confirm what was sent — check the history below before resending.");
  return '<div class="notice notice-bad dir-notice" role="status"><div><strong>' + esc(copy) + '</strong>' +
    (extra ? '<span class="notice-detail">' + esc(extra) + '</span>' : "") + '</div></div>';
}
/** One line per agent whose outcome the ledger does not hold (F90): what
 *  happened to it and whether a resend is safe. */
function dirUnrecordedHtml(deliveries) {
  return (deliveries || []).filter((d) => d.recorded === false).map((d) => {
    const name = esc(d.agent_name || d.lane);
    const what = d.ok ? " received it. Its cooldown still holds; don’t resend to " + name + "." :
      d.error === "ledger_unavailable" ? " was not sent: it could not be reserved in the ledger. Resend to " + name + " once Outbound Deck answers again." :
      d.skipped ? " was skipped (" + esc(dirWords(d.error) || "skipped") + "); the skip is not in the history." :
      " was not delivered (" + esc(dirWords(d.error) || "failed") + ") but is held as unconfirmed for up to 10 minutes.";
    return '<span class="notice-detail">' + name + what + "</span>";
  }).join("");
}
/** `resp` is the POST body: counts, deliveries[] and the framed message
 *  (F90), drawn at once; the re-read only refreshes the page around it. */
function dirResultHtml(resp) {
  if (!resp) return "";
  if (resp.ok !== true) {
    const extra = resp.error === "directive_daily_cap" && resp.sent_today !== undefined ? nfmt(resp.sent_today) + " delivered today" :
      resp.error === "no_targets_available" && resp.targets ? resp.targets.map((t) => dirName(t) + ": " + dirStatusLine(t)).join(" · ") :
      resp.error === "directive_too_long" && resp.bytes ? nfmt(resp.bytes) + " bytes, max " + nfmt(resp.max_bytes) : "";
    return dirErrorNotice(resp.error, extra, resp.http_status);
  }
  const deliveries = resp.deliveries || [];
  const warn = resp.recorded === false
    ? '<div class="notice notice-warn dir-notice"><div><strong>' + (resp.delivered === 0 ? "Not fully recorded." : "Delivered but not fully recorded.") +
      '</strong> Outbound Deck’s database failed during the send, so the ledger for ' + esc(dirId(resp.directive_id)) + ' is incomplete.' +
      dirUnrecordedHtml(deliveries) + '</div></div>'
    : "";
  const counts = dirCountsOf(resp);
  return '<div class="panel dir-result" role="status"><div class="panel-head"><div><div class="panel-label">' + dirResultLabel(counts, deliveries.length > 0 || (resp.recorded !== false && typeof resp.delivered === "number")) + ' · ' + esc(dirId(resp.directive_id)) + '</div><div class="panel-note">' + esc(dirCountLine(counts)) + '</div></div></div>' +
    '<div class="panel-body">' + warn + '<div class="dir-chips">' + deliveries.map(dirChip).join("") + '</div>' + dirHintsHtml({ id: resp.directive_id, deliveries }) +
    (resp.message ? '<div class="nudge-msg-label">What was actually sent</div><pre class="dir-pre">' + esc(resp.message) + '</pre>' : "") + '</div></div>';
}
/** The server's excerpt rule (F92): 160 UTF-16 units, never half a pair. */
function dirExcerpt(body) {
  const cut = String(body || "").slice(0, 160);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}
function dirHistoryHtml(history) {
  const rows = history || [];
  const head = '<div class="panel-head"><div><div class="panel-label">HISTORY · NEWEST FIRST</div><div class="panel-note">' + esc(rows.length === 1 ? "1 directive" : nfmt(rows.length) + " directives") + '</div></div></div>';
  if (!rows.length) return '<div class="panel dir-history">' + head + '<div class="empty-sm"><strong>No directives yet.</strong><span>Every send is recorded here with its author, time and per-agent result.</span></div></div>';
  return '<div class="panel dir-history">' + head + rows.map((r) => {
    const count = (r.deliveries || []).length || (Array.isArray(r.targets) ? r.targets.length : 0);
    return '<div class="dir-row" data-dir-id="' + esc(r.id) + '"><div class="dir-row-head"><span class="dir-row-id">' + esc(dirId(r.id)) + '</span>' +
      '<span class="dir-row-meta">' + esc(r.author) + ' · ' + esc(dirStamp(r.created_at)) + ' · ' + esc(dirAgentsWord(count)) + '</span>' +
      '<span class="dir-row-count">' + esc(dirCountLine(dirCountsOf(r))) + '</span></div>' +
      '<div class="dir-excerpt">' + esc(r.excerpt || dirExcerpt(r.body)) + '</div>' +
      '<div class="dir-chips">' + (r.deliveries || []).map(dirChip).join("") + '</div>' + dirHintsHtml(r) + '</div>';
  }).join("") + '</div>';
}

// ── Notices above the composer ────────────────────────────────────────────

/** Cooldown / cap / unconfigured / stale, each from a server field. The
 *  "delivered by" name is looked up in history by the delivery's directive id. */
function dirNoticesHtml(data, refreshError) {
  const d = data || {};
  const l = d.limits || {};
  const snap = d.snapshot || {};
  const targets = d.targets || [];
  const out = [];
  const used = l.sent_today === undefined ? "" : nfmt(l.sent_today) + " of " + dirNum(l.daily_cap) + " fleet-wide sends used today.";
  const keyBad = dirCode(snap.last_error) === "jethatch_key_rejected";
  if (snap.configured === false) {
    out.push('<div class="notice notice-bad dir-notice"><div><strong>JetHatch key not configured.</strong> Every target is blocked; nothing can be sent until the Worker has its key.</div></div>');
  } else if (keyBad) {
    // Before the send, not after six refused posts (F127).
    out.push('<div class="notice notice-bad dir-notice"><div><strong>JetHatch rejected the API key — check JETHATCH_API_KEY.</strong> Every target is blocked; nothing can be sent until a fleet read succeeds. Fix the key on the Worker, then Refresh.</div></div>');
  }
  // The last fleet refresh failed (F129): this page's own Refresh, else the
  // server's last_error, which only a successful read clears.
  const why = refreshError || (snap.configured !== false && !keyBad && snap.last_error ? dirWords(snap.last_error) : "");
  if (why) {
    out.push('<div class="notice notice-warn dir-notice"><div><strong>Couldn’t refresh the fleet — ' + esc(why) + '.</strong> Targets still come from the last snapshot. Refresh to try again.</div></div>');
  }
  if (targets.some((t) => t.blocked === "daily_cap")) {
    out.push('<div class="notice notice-warn dir-notice"><div><strong>Daily cap reached — ' + esc(used) + '</strong> Every target is blocked until the UTC day rolls over.</div></div>');
  }
  targets.filter((t) => t.blocked === "cooldown").forEach((t) => {
    // The cooldown's own row (newest delivered, F95) and its sender from the
    // server (F96); history is only the fallback for an older server.
    const src = t.last_delivered || t.last;
    const row = src && (d.history || []).find((h) => h.id === src.directive_id);
    const by = (src && src.by) || (row && row.author) || "";
    const ago = src ? dirMinutes(src.sent_at) : null;
    const left = t.cooldown_minutes || 0;
    const when = esc(ago === null ? "recently" : agoFromMinutes(ago)) + (by ? ' by ' + esc(by) : "");
    // An unconfirmed claim holds the cooldown, but it is not "delivered"
    // (F135): nobody knows whether it arrived.
    const what = src && src.error === "unconfirmed"
      ? ' A directive sent to it ' + when + ' is unconfirmed — Outbound Deck never recorded whether it arrived, so it is held as delivered'
      : ' A directive was delivered to it ' + when;
    out.push('<div class="notice notice-warn dir-notice"><div><strong>' + esc(dirName(t)) + ' is on cooldown.</strong>' + what + ' — it can receive another in ' +
      esc(nfmt(left)) + (left === 1 ? " minute" : " minutes") + '. ' + esc(used) + '</div></div>');
  });
  const noSnap = snap.age_minutes === null || snap.age_minutes === undefined;
  if (snap.stale && snap.configured !== false && noSnap) {
    // No snapshot: the cron's run samples may still vouch for sessions (F59).
    // Name that source only when a target actually has one (F62, F66).
    const sampled = targets.some((t) => t.session);
    out.push('<div class="notice notice-warn dir-notice"><div><strong>No fleet snapshot yet.</strong> ' +
      (sampled ? "Session ids come from the last cron sample. " : "") + 'Refresh to read the fleet before sending.</div></div>');
  } else if (snap.clock_skew && snap.configured !== false) {
    // Never "0 min old" for a stamp ahead of the clock (F128).
    out.push('<div class="notice notice-warn dir-notice"><div><strong>Fleet snapshot is stamped in the future.</strong> A clock is skewed, so it is treated as stale. Refresh to re-read the fleet before sending.</div></div>');
  } else if (snap.stale && snap.configured !== false) {
    out.push('<div class="notice notice-warn dir-notice"><div><strong>Fleet snapshot is stale' +
      (snap.age_minutes === null || snap.age_minutes === undefined ? "" : " (" + esc(nfmt(snap.age_minutes)) + " min old)") +
      '.</strong> Session ids come from the last cron sample. Refresh to re-read the fleet before sending.</div></div>');
  }
  return out.join("");
}
const DIR_PAGE_SUB = "Post a rules directive into the orchestrator session of one or all SDR agents. Admin only; every send is confirmed, rate-limited and recorded.";
/** Snapshot age and Refresh sit in the page head, top right (F57, mockup E):
 *  green while fresh, amber when stale, grey with none. */
function dirHeadHtml(snapshot) {
  let tools = "";
  if (snapshot !== undefined) {
    const snap = snapshot || {};
    const age = snap.age_minutes === null || snap.age_minutes === undefined ? null : snap.age_minutes;
    const tone = age === null ? "pill-muted" : snap.stale ? "pill-pending" : "pill-ready";
    tools = '<div class="dir-head-tools"><span class="pill ' + tone + ' dir-snap">' +
      esc(age === null ? "No fleet snapshot" : snap.clock_skew ? "Fleet snapshot time is in the future · stale" :
        "Fleet snapshot " + nfmt(age) + " min old" + (snap.stale ? " · stale" : "")) + "</span>" +
      '<button class="btn-ghost" type="button" data-dir-refresh="1">Refresh</button></div>';
  }
  return '<div class="page-head"><div><h1 class="page-title">Fleet Directives</h1><div class="page-sub">' + esc(DIR_PAGE_SUB) + "</div></div>" + tools + "</div>";
}
/** The page's own read failing, in words (F107) -- never the raw code. */
const DIR_UNAVAILABLE = {
  directives_unavailable: "Outbound Deck’s database didn’t answer. Try again in a minute.",
  outbound_deck_unreachable: "Outbound Deck couldn’t be reached. Check your connection and try again.",
  admin_required: "This screen is for administrators.",
};
function dirPageHtml(data) {
  if (!data || data.ok === false) {
    // A send's result outlives a failed re-read (F107): it is what reached
    // the agents, and a failing database is exactly when it matters.
    const code = data && data.error;
    const why = Object.prototype.hasOwnProperty.call(DIR_UNAVAILABLE, code) ? DIR_UNAVAILABLE[code] : "The directives ledger could not be loaded.";
    return dirHeadHtml() + dirResultHtml(dirUi.result) + '<div class="panel"><div class="degraded"><h3>Fleet Directives unavailable</h3><p>' + esc(why) + '</p><button class="btn-ghost" type="button" data-dir-refresh="1">Try again</button></div></div>';
  }
  const sel = { all: dirUi.all, lanes: dirUi.lanes };
  const sendable = dirChosen(data.targets, sel).length;
  return dirHeadHtml(data.snapshot || null) + dirNoticesHtml(data, dirUi.refreshError) +
    '<div class="dir-grid"><div class="dir-col">' + dirComposerHtml(dirUi.draft, data.limits, sendable, dirTargetsHtml(data.targets, sel)) + '</div>' +
    '<div class="dir-col">' + dirPreviewHtml(state.me, data.limits, utf8Bytes(dirUi.draft), dirUi.draft) + '</div></div>' +
    dirResultHtml(dirUi.result) + dirHistoryHtml(data.history);
}

// ── Wiring ────────────────────────────────────────────────────────────────

function paintDirectives() {
  const root = $("#dir-root");
  if (!root) return;
  root.innerHTML = dirPageHtml(dirUi.data);
  // A partial selection shows as indeterminate; HTML has no attribute for it.
  const all = $("[data-dir-all]");
  if (all) all.indeterminate = all.getAttribute("aria-checked") === "mixed";
}
/** Typing repaints only the counter, the buttons and the preview — never the
 *  textarea, which would drop the caret. */
function dirSyncDraft() {
  const data = dirUi.data;
  if (!data || data.ok === false) return;
  const bytes = utf8Bytes(dirUi.draft);
  const sel = { all: dirUi.all, lanes: dirUi.lanes };
  const count = $("#dir-count");
  if (count) count.outerHTML = dirCounterHtml(bytes, data.limits);
  const review = $("#dir-review");
  if (review) review.disabled = !dirCanReview(bytes, data.limits, dirChosen(data.targets, sel).length);
  const clear = $("[data-dir-clear]");
  if (clear) clear.disabled = bytes === 0;
  const preview = $(".dir-preview");
  if (preview) preview.outerHTML = dirPreviewHtml(state.me, data.limits, bytes, dirUi.draft);
}
function dirToggleLane(lane, checked) {
  const open = ((dirUi.data && dirUi.data.targets) || []).filter(dirSelectable).map((t) => t.lane);
  let lanes = dirUi.all ? open.slice() : dirUi.lanes.slice();
  lanes = checked ? (lanes.includes(lane) ? lanes : lanes.concat([lane])) : lanes.filter((x) => x !== lane);
  dirUi.all = open.length > 0 && open.every((x) => lanes.includes(x));
  dirUi.lanes = dirUi.all ? [] : lanes;
}
/** Delegated on #dir-root, which survives every repaint; the controls do not. */
function dirBind() {
  const root = $("#dir-root");
  if (!root) return;
  root.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-dir-refresh]")) return refreshDirectives();
    if (ev.target.closest("[data-dir-clear]")) { dirUi.draft = ""; return paintDirectives(); }
    if (ev.target.closest("[data-dir-review]")) return openDirConfirm();
    const resend = ev.target.closest("[data-dir-resend]");
    if (resend) dirResend(Number(resend.getAttribute("data-dir-resend")), resend.getAttribute("data-dir-resend-lane"));
  });
  root.addEventListener("change", (ev) => {
    const all = ev.target.closest("[data-dir-all]");
    if (all) { dirUi.all = all.checked; dirUi.lanes = []; return paintDirectives(); }
    const lane = ev.target.closest("[data-dir-lane]");
    if (lane) { dirToggleLane(lane.getAttribute("data-dir-lane"), lane.checked); paintDirectives(); }
  });
  root.addEventListener("input", (ev) => {
    if (ev.target.id !== "dir-body") return;
    dirUi.draft = ev.target.value;
    dirSyncDraft();
  });
  $("#dir-dialog").addEventListener("click", (ev) => {
    if (ev.target.closest("[data-dir-send]")) return sendDirective();
    if (ev.target.closest("[data-dir-close]")) closeDirConfirm();
  });
}
/** Escape closes the confirmation; Tab stays on Cancel <-> Send (F72a).
 *  Bound once at load, like agents.js — a per-mount binding would stack a
 *  listener on every visit. */
document.addEventListener("keydown", (ev) => {
  if (!dirUi.dialog) return;
  if (ev.key === "Escape") closeDirConfirm();
  else if (ev.key === "Tab") dialogTrapTab(ev, $(".dir-cancel"), $("[data-dir-send]"));
});
function openDirConfirm() {
  const data = dirUi.data;
  if (!data || data.ok === false || dirUi.busy) return;
  const sel = { all: dirUi.all, lanes: dirUi.lanes };
  const bytes = utf8Bytes(dirUi.draft);
  if (!dirCanReview(bytes, data.limits, dirChosen(data.targets, sel).length)) return;
  const host = $("#dir-dialog");
  if (!host) return;
  dirUi.dialog = true;
  dialogScrollLock(true);
  host.innerHTML = dirConfirmHtml(dirPreviewMessage(state.me, dirUi.draft), dirConfirmAgents(data.targets, sel), bytes);
  // F72a: open on Cancel. A stray Enter must not post to the production
  // orchestrators.
  const cancel = $(".dir-cancel");
  if (cancel) cancel.focus();
}
/** Every close path (Escape, Cancel, scrim, Send) hands focus back to the
 *  button that opened the dialog, not to <body> (F72a). */
function closeDirConfirm() {
  const was = dirUi.dialog;
  dirUi.dialog = false;
  dialogScrollLock(false);
  const host = $("#dir-dialog");
  if (host) host.innerHTML = "";
  const opener = was ? $("#dir-review") : null;
  if (opener && opener.focus) opener.focus();
}
/** THE POST. Only from the confirm button; `confirmed:true` is the server's
 *  gate and this is the one place that sets it. The draft is kept after a
 *  send so a partial failure can be resent without retyping. */
async function sendDirective() {
  const data = dirUi.data;
  if (dirUi.busy || !data || data.ok === false) return;
  const sel = { all: dirUi.all, lanes: dirUi.lanes };
  const targets = sel.all ? "all" : dirChosen(data.targets, sel).map((t) => t.lane);
  closeDirConfirm();
  dirUi.busy = true;
  dirUi.result = null;
  const go = $("#dir-review");
  if (go) { go.disabled = true; go.textContent = "Sending…"; go.setAttribute("aria-busy", "true"); }
  let resp;
  try {
    const res = await api("/api/directives", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ body: dirUi.draft, targets, confirmed: true }),
    });
    resp = await res.json();
    // Kept for the fallback copy: only a 4xx is known to precede every post.
    if (resp && typeof resp === "object") resp.http_status = res.status;
  } catch (err) {
    dirUi.busy = false;
    if (err.message === "unauthenticated") return;
    resp = { ok: false, error: "outbound_deck_unreachable" };
  }
  dirUi.busy = false;
  dirUi.result = resp;
  // Drawn from the POST alone first; the re-read is best-effort (F107).
  paintDirectives();
  await loadDirectives();
  // The repaint replaced the button the dialog closed onto. A send usually
  // puts every target on cooldown, which disables it; a disabled button
  // cannot hold focus, so the kept draft takes it instead of <body>.
  const back = $("#dir-review");
  const to = back && !back.disabled ? back : $("#dir-body");
  if (to && to.focus) to.focus();
}
function dirMergeResult(result, history) {
  const row = (history || []).find((h) => h.id === result.directive_id);
  return row ? Object.assign({}, result, { message: result.message || row.message, deliveries: result.deliveries || row.deliveries }) : result;
}
function dirResend(id, lane) {
  const row = ((dirUi.data && dirUi.data.history) || []).find((h) => h.id === id);
  if (!row) return;
  dirUi.draft = row.body || "";
  dirUi.all = false;
  dirUi.lanes = [lane];
  dirUi.result = null;
  paintDirectives();
  const ta = $("#dir-body");
  if (ta && ta.scrollIntoView) ta.scrollIntoView({ block: "start", behavior: "smooth" });
}
/** Refresh = GET /api/agents?fresh=1, which re-reads JetHatch past the 60 s
 *  cache (server-throttled to one read per 10 s, F116) and rewrites the
 *  snapshot, then this route again. A failed read is said, and stays said
 *  until a Refresh succeeds (F129); an upstream failure the server recorded
 *  arrives as snapshot.last_error on the re-read. */
async function refreshDirectives() {
  if (dirUi.refreshing) return;
  dirUi.refreshing = true;
  const btn = $(".dir-head-tools [data-dir-refresh]");
  if (btn) { btn.disabled = true; btn.textContent = "Refreshing…"; }
  try {
    const res = await api("/api/agents?fresh=1");
    let body = null;
    try { body = await res.json(); } catch { /* a proxy page, not the route */ }
    dirUi.refreshError = res.ok && body ? null : dirWords((body && body.error) || "fleet_unavailable");
  } catch (err) {
    if (err.message === "unauthenticated") { dirUi.refreshing = false; return; }
    dirUi.refreshError = dirWords("outbound_deck_unreachable");
  }
  dirUi.refreshing = false;
  await loadDirectives();
}
async function loadDirectives() {
  if (state.mounted !== "directives") return;
  const seq = ++dirUi.seq;
  let body;
  try {
    const res = await api("/api/directives");
    body = await res.json();
  } catch (err) {
    if (err.message === "unauthenticated") return;
    body = { ok: false, error: "directives_unavailable" };
  }
  if (state.mounted !== "directives") return;
  // A late poll must not paint over a newer Refresh (F135).
  if (seq < dirUi.shown) return;
  dirUi.shown = seq;
  dirUi.data = body;
  if (body.ok && dirUi.result && dirUi.result.ok === true) dirUi.result = dirMergeResult(dirUi.result, body.history);
  paintDirectives();
}
function viewDirectives() {
  state.mounted = "directives";
  dirUi.data = null;
  dirUi.result = null;
  dirUi.busy = false;
  dirUi.dialog = false;
  dirUi.refreshError = null;
  dirUi.refreshing = false;
  renderShell("directives",
    '<div id="dir-root">' + dirHeadHtml() + '<div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div><div id="dir-dialog"></div>');
  dirBind();
  loadDirectives();
  if (dirUi.timer) clearInterval(dirUi.timer);
  dirUi.timer = setInterval(() => {
    if (state.mounted !== "directives") { clearInterval(dirUi.timer); dirUi.timer = null; return; }
    if (dirUi.dialog || dirUi.busy) return;
    const active = document.activeElement;
    if (active && active.id === "dir-body") return;
    loadDirectives();
  }, DIR_POLL_MS);
}
