/* Lead Dashboard — every inbound prospect reply Outbound Deck has recorded, with
 * the team's answer next to it. The API (src/leaddashboard.ts) owns all
 * thresholds and calculations; this file only draws and filters. */
"use strict";

const ldUi = { data: null, workspace: "", state: "", type: "", tag: "", draft: "", from: "", to: "", range: "", q: "", offset: 0, seq: 0, sort: null };

function ldReadQuery() {
  const q = new URLSearchParams(window.location.search);
  ldUi.workspace = q.get("workspace") || "";
  ldUi.state = q.get("state") || "";
  ldUi.type = q.get("type") || "";
  ldUi.tag = q.get("tag") || "";
  ldUi.draft = q.get("draft") || "";
  ldUi.range = q.get("range") || "";
  ldUi.from = q.get("from") || "";
  ldUi.to = q.get("to") || "";
  ldUi.q = q.get("q") || "";
  ldUi.offset = Math.max(0, parseInt(q.get("offset") || "0", 10) || 0);
  const sk = q.get("sort");
  ldUi.sort = sk ? { key: sk, dir: q.get("dir") === "asc" ? "asc" : "desc" } : null;
}

function ldNavigate() {
  const q = new URLSearchParams();
  if (ldUi.workspace) q.set("workspace", ldUi.workspace);
  if (ldUi.state) q.set("state", ldUi.state);
  if (ldUi.type) q.set("type", ldUi.type);
  if (ldUi.tag) q.set("tag", ldUi.tag);
  if (ldUi.draft) q.set("draft", ldUi.draft);
  if (ldUi.range) q.set("range", ldUi.range);
  if (ldUi.from) q.set("from", ldUi.from);
  if (ldUi.to) q.set("to", ldUi.to);
  if (ldUi.q) q.set("q", ldUi.q);
  if (ldUi.offset) q.set("offset", String(ldUi.offset));
  const qs = q.toString();
  navigate("/lead-dashboard" + (qs ? "?" + qs : ""));
}

function ldDate(value) { return value ? (formatUtc(value) || value) : "—"; }

/** Compact UTC stamp for the narrow Received column: "30 Nov 17:23Z". */
function ldDateShort(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (isNaN(d.getTime())) return ldDate(value);
  const M = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCDate() + " " + M[d.getUTCMonth()] + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + "Z";
}

/** UTC ISO -> the yyyy-mm-dd the date input shows, in local time. */
function isoToLocalDate(iso) {
  if (!iso) return "";
  // A bare yyyy-mm-dd is already a calendar date — never re-parse it through
  // UTC midnight (that shifts it a day in negative-offset timezones).
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/** Minutes → '12m' / '2.5h' / '3.1d' (the Reply SLA screen's shape). */
function ldLatency(min) {
  if (min === null || min === undefined || !Number.isFinite(Number(min))) return "—";
  const m = Number(min);
  if (m < 60) return Math.round(m) + "m";
  if (m < 1440) return (m / 60).toFixed(1) + "h";
  return (m / 1440).toFixed(1) + "d";
}

/** The reply's classification, from the ledger: skipped rows carry the
 *  classifier's verdict (auto_or_no_or_bulk / blank_or_signature / denylist);
 *  everything else is a human reply. This is the Response Type column. */
/** The Response Type dropdown — the same vocabulary the team uses on the
 *  Lead Responses dashboard. The stored value wins; the ledger verdict only
 *  seeds the default. */
/* Icon + badge color per response type. The icons ride on the option
 * labels; the badge color comes from the ldt-* class on the select. */
// Only automated / non-human types vanish on reclassification — human
// negatives and neutrals stay on the page with their TAG.
const LD_NON_ACTIONABLE = new Set([
  "marketing_email", "ooo", "auto_reply", "automated_response", "other_non_lead",
]);
const LD_TYPE_ICON = {
  demo_request: "📅", meeting_request: "📞", interested: "✨",
  info_request: "❓", pricing_inquiry: "💰", follow_up: "🔁",
  referral: "👥", future_interest: "🕐", not_interested: "✖",
  dnc: "🚫", other_relevant: "🗂", needs_review: "👁",
  marketing_email: "📣", ooo: "🏖", auto_reply: "🤖",
  automated_response: "⚙️", other_non_lead: "🗂",
};

// TAG: positive / neutral / negative, colored dropdown badges.
const LD_TAG_LABEL = { positive: "Positive", neutral: "Neutral", negative: "Negative" };
const LD_TAG_ICON = { positive: "▲", neutral: "■", negative: "▼" };
const LD_NON_HUMAN = new Set(["auto_reply", "marketing_email", "ooo", "automated_response", "other_non_lead"]);

function ldTagSelect(r) {
  const cur = r.tag || "neutral";
  return '<select class="ld-tagsel ldtag-' + esc(cur) + '" data-id="' + r.id + '" data-prev="' + esc(cur) + '">' +
    ["positive", "neutral", "negative"].map((t) =>
      '<option value="' + t + '"' + (t === cur ? " selected" : "") + ">" + LD_TAG_ICON[t] + " " + LD_TAG_LABEL[t] + "</option>").join("") +
    "</select>";
}

/** Persist a TAG change (optimistic, snaps back on failure). */

/** Manual refresh: re-reads the dashboard with the filters and page you are
 *  on. One request at a time, and the button says what happened. */
let ldRefreshing = false;
async function ldRefresh() {
  const btn = document.getElementById("ld-refresh");
  if (!btn || ldRefreshing) return;
  ldRefreshing = true;
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = "&#8635; Syncing…";
  let note = "";
  try {
    // Ask the server to re-read the fresh window first, so the reload below
    // shows what that check found rather than a list that is about to change.
    try {
      const r = await fetch("/api/leaddashboard/refresh", { method: "POST" });
      const j = await r.json();
      if (j && j.ok && typeof j.checked === "number") {
        note = j.checked
          ? " — checked " + j.checked + " recent conversation" + (j.checked === 1 ? "" : "s") +
            (j.updated ? ", " + j.updated + " updated" : ", none needed updating") +
            (j.failed ? ", " + j.failed + " could not be read" : "")
          : " — nothing recent to re-check";
      } else {
        note = " — conversation sync unavailable";
      }
    } catch {
      note = " — conversation sync failed";
    }
    await loadLeadDashboard();
    ldToast("Dashboard refreshed" + note, false);
  } catch (e) {
    ldToast("Refresh failed: " + e, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
    ldRefreshing = false;
  }
}



async function ldSetTag(sel) {
  const id = Number(sel.getAttribute("data-id"));
  const val = sel.value;
  const prev = sel.getAttribute("data-prev") || "neutral";
  if (val === prev) return;
  if (sel.getAttribute("data-busy") === "1") return; // no double writes
  sel.setAttribute("data-busy", "1");
  sel.className = "ld-tagsel ldtag-" + val + " ld-saving";
  ldSaveNote("Saving…", "busy");
  try {
    const res = await fetch("/api/leaddashboard/tag", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, tag: val }),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || res.status);
    sel.setAttribute("data-prev", val);
    const rows = (ldUi.data && ldUi.data.rows) || [];
    const row = rows.find((x) => x.id === id);
    if (row) {
      const from = row.tag || "neutral";
      row.tag = val;
      const k = ldUi.data && ldUi.data.kpis;
      if (k && from !== val) {
        if (typeof k[from] === "number") k[from] = Math.max(0, k[from] - 1);
        if (typeof k[val] === "number") k[val] = k[val] + 1;
      }
      const leavesView = (ldUi.tag && val !== ldUi.tag) || ldLeavesStateFilter(row);
      if (leavesView) LD_PINNED = id;   // keep the pane open through the re-render
      if (leavesView) {
        // the active TAG or State filter no longer matches: drop the row now
        ldUi.data.rows = rows.filter((x) => x.id !== id);
        ldRender();
      } else {
        // A Negative TAG closes the row server-side; mirror the new state so
        // the State cell, the pane and the KPIs move now, not next refresh.
        const prevState = row.state;
        if (typeof j.state === "string" && j.state) row.state = j.state;
        const k2 = ldUi.data && ldUi.data.kpis;
        if (k2 && prevState !== row.state) {
          if (prevState === "overdue" && typeof k2.overdue === "number") k2.overdue = Math.max(0, k2.overdue - 1);
          if (prevState === "answered" && typeof k2.responded === "number") k2.responded = Math.max(0, k2.responded - 1);
          if (prevState === "open" && typeof k2.awaiting === "number") k2.awaiting = Math.max(0, k2.awaiting - 1);
        }
        ldRepaintKpis(); // tiles move; the table and any open thread stay put
        // keep the pane's own selector (and the row's cells) in step
        ldPaintSideTag();
        const tr = sel.closest("tr.ld-row");
        if (tr) {
          const stateTd = tr.querySelectorAll("td")[7];
          if (stateTd && typeof ldStatusCell === "function") stateTd.innerHTML = ldStatusCell(row);
        }
        const cellSel = document.querySelector('tr.ld-row .ld-tagsel[data-id="' + id + '"]');
        if (cellSel && cellSel !== sel) { cellSel.value = val; cellSel.className = "ld-tagsel ldtag-" + val; cellSel.setAttribute("data-prev", val); }
      }
      ldSaveNote("Saved", "ok");
    }
  } catch (err) {
    sel.value = prev;
    sel.className = "ld-tagsel ldtag-" + prev;
    ldToast("Could not save the TAG (" + (err.message || err) + ") — previous value restored.", true);
  } finally {
    sel.removeAttribute("data-busy");
    sel.classList.remove("ld-saving");
  }
}
function ldTypeLabel(slug, label) {
  const icon = LD_TYPE_ICON[slug];
  return icon ? icon + " " + label : label;
}
function ldTypeSelect(r) {
  const opts = (window.__ldTypes || []);
  if (!opts.length) return '<span class="ld-none">—</span>';
  const cur = r.response_type || "needs_review";
  return '<select class="ld-typesel ldt-' + esc(cur) + '" data-id="' + r.id + '" data-prev="' + esc(cur) + '">' +
    opts.map((o) => '<option value="' + esc(o[0]) + '"' + (o[0] === cur ? " selected" : "") + ">" + esc(ldTypeLabel(o[0], o[1])) + "</option>").join("") +
    "</select>";
}

/** Persist a Response Type change. Optimistic: the select keeps the new
 *  value; on failure it snaps back and says so. */
async function ldSetType(sel) {
  const id = Number(sel.getAttribute("data-id"));
  const prev = sel.getAttribute("data-prev");
  const val = sel.value;
  if (val === prev) return;
  if (sel.getAttribute("data-busy") === "1") return; // no double writes
  sel.setAttribute("data-busy", "1");
  sel.classList.add("ld-saving");
  ldSaveNote("Saving…", "busy");
  try {
    const res = await fetch("/api/leaddashboard/type", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, response_type: val }),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || res.status);
    sel.setAttribute("data-prev", val);
    sel.className = "ld-typesel ldt-" + val;
    const rows = (ldUi.data && ldUi.data.rows) || [];
    const row = rows.find((x) => x.id === id);
    const before = row ? (row.response_type || "needs_review") : null;
    if (row) row.response_type = val;
    // keep the Hot KPI honest when the type enters or leaves demo/meeting
    const k = ldUi.data && ldUi.data.kpis;
    const hot = (t) => t === "demo_request" || t === "meeting_request";
    if (k && before && hot(before) !== hot(val)) {
      k.hot = Math.max(0, (k.hot || 0) + (hot(val) ? 1 : -1));
    }
    const leavesView = LD_NON_ACTIONABLE.has(val) || (ldUi.type && ldUi.type !== "hot" && ldUi.type !== val)
      || (row ? ldLeavesStateFilter(row) : false);
    if (leavesView) {
      // reclassified out of the current view: remove the row + its detail now
      ldUi.data.rows = rows.filter((x) => x.id !== id);
      ldRender();
    } else {
      ldRepaintKpis();
      if (k && typeof k.replies === "number" && false) { /* total unchanged */ }
    }
    // keep the other surface in step: pane <-> table cell
    const tCell = document.querySelector('tr.ld-row .ld-typesel[data-id="' + id + '"]');
    if (tCell && tCell !== sel) { tCell.value = val; tCell.className = "ld-typesel ldt-" + val; tCell.setAttribute("data-prev", val); }
    ldPaintSideTag();
    ldSaveNote("Saved", "ok");
  } catch (err) {
    sel.value = prev;
    sel.className = "ld-typesel ldt-" + prev;
    ldToast("Could not save the Response Type (" + (err.message || err) + ") — the previous value is restored.", true);
  } finally {
    sel.removeAttribute("data-busy");
    sel.classList.remove("ld-saving");
  }
}

/** State pill: warm states get colour, skipped gets grey. The class names
 *  reuse the SLA screen's pill palette (app.css). */
function ldStatePill(state) {
  const map = { open: "pill p-warn", answered: "pill p-ok", overdue: "pill p-bad", skipped: "pill" };
  const label = state === "skipped" ? "not warm" : state;
  return '<span class="' + (map[state] || "pill") + '">' + esc(label) + "</span>";
}

/** Inline icon set — no external requests, CSP-safe, and each glyph reads at 16px. */
const LD_KPI_ICONS = {
  total: '<path d="M3 5h18M3 12h18M3 19h12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  awaiting: '<circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="2"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  overdue: '<path d="M12 3.5 22 20H2L12 3.5Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 9v5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="17" r="1.2" fill="currentColor"/>',
  answered: '<path d="M4 12.5 9.5 18 20 6.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  hot: '<path d="M12 2.8s5 3.2 5 8.2a5 5 0 0 1-10 0c0-2.2 1.1-3.6 2-4.6.2 1.6 1 2.5 2 2.5 1.2 0 1.6-1.4 1-6.1Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  positive: '<path d="M4 14.5 9.5 20 20 6" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>',
  neutral: '<path d="M5 12h14" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>',
  negative: '<path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>',
  clock: '<circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3.2 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  completed: '<circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.8"/><path d="M8.2 12.3 11 15l4.8-5.2" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
};

function ldKpiIcon(name) {
  const p = LD_KPI_ICONS[name] || LD_KPI_ICONS.total;
  return '<span class="ldk-icon"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' + p + "</svg></span>";
}

/** One KPI card: icon + label, a big number, a one-line hint.
 *  tone drives the accent colour; key makes it a filter (and lets active show). */
var ldKpiPrev = {};
function ldTile(label, value, sub, bad, key, tone, icon) {
  const clickable = !!key;
  const active = clickable && ldKpiActive(key);
  const prev = ldKpiPrev[key || label];
  const bump = prev !== undefined && String(prev) !== String(value);
  if (key || label) ldKpiPrev[key || label] = String(value);
  return '<div class="dl-tile sla-tile ldk ldk-' + (tone || "slate") + (bad ? " sla-bad" : "") +
    (clickable ? " ld-kpi-click" : "") + (active ? " ld-kpi-active" : "") + (bump ? " ldk-bump" : "") + '"' +
    (clickable ? ' data-kpi="' + key + '" title="Click to filter"' : "") + ">" +
    '<div class="ldk-top">' + ldKpiIcon(icon || (key === "total" ? "total" : key)) + '<span class="ldk-label">' + esc(label) + "</span></div>" +
    '<b class="ldk-value">' + esc(value) + "</b>" +
    '<small class="ldk-sub">' + esc(sub || "") + "</small></div>";
}

/** Work that must run on every render even though the listeners are bound
 *  once (the delegation lives on #ld-root, which survives re-renders). */
function ldRefreshStaticBits(root) {
  void root;
}

/** Which KPI tile is currently "engaged" by the active filters. */
function ldKpiActive(key) {
  if (key === "total") return !ldUi.state && ldUi.type !== "hot";
  if (key === "hot") return ldUi.type === "hot";
  return ldUi.state === key;
}

/** KPI tile clicked: filter the table to that metric (click again to clear). */
function ldKpiFilter(key) {
  if (key === "total") { ldUi.state = ""; ldUi.type = ""; }
  else if (key === "hot") { ldUi.type = ldUi.type === "hot" ? "" : "hot"; }
  else { ldUi.state = ldUi.state === key ? "" : key; }
  const stateSel = document.getElementById("ld-state");
  if (stateSel) stateSel.value = ldUi.state;
  const typeSel = document.getElementById("ld-type");
  if (typeSel) typeSel.value = ldUi.type;
  ldUi.offset = 0;
  ldUi.data = null;
  ldNavigate();
  loadLeadDashboard();
}

function ldKpisHtml(k) {
  const lat = k.avg_latency_min === null ? "—" : ldLatency(k.avg_latency_min);
  return '<div class="dl-tiles sla-tiles">' +
    ldTile("Total Threads", k.replies, "one row per lead conversation", false, "total", "blue", "total") +
    ldTile("Awaiting", k.awaiting, "no team reply yet", k.awaiting > 0, "open", "amber", "awaiting") +
    ldTile("Overdue", k.overdue, "past the reply window", k.overdue > 0, "overdue", "red", "overdue") +
    ldTile("Responded", k.responded, "team replied", false, "answered", "sky", "answered") +
    ldTile("Hot Leads", k.hot, "demo or call requested", k.hot > 0, "hot", "orange", "hot") +
    ldTile("Completed", k.completed || 0, "meeting confirmed", false, "completed", "teal", "completed") +
    ldTile("Avg Response", lat, "time to first reply", false, null, "slate", "clock") +
    ldTagTile("Positive", k.positive, "positive") +
    ldTagTile("Neutral", k.neutral, "neutral") +
    ldTagTile("Negative", k.negative, "negative") + "</div>";
}

/** TAG KPI cards: same tile shape as the others, colored, clickable filter. */
function ldTagTile(label, value, tag) {
  const tone = tag === "positive" ? "green" : tag === "negative" ? "red" : "amber";
  const prev = ldKpiPrev["tag:" + tag];
  const bump = prev !== undefined && String(prev) !== String(value);
  ldKpiPrev["tag:" + tag] = String(value);
  const active = ldUi.tag === tag;
  return '<div class="dl-tile sla-tile ldk ldk-' + tone + ' ld-kpi-click' + (active ? " ld-kpi-active" : "") + (bump ? " ldk-bump" : "") +
    '" data-tag-kpi="' + tag + '" title="Click to filter by ' + label + '">' +
    '<div class="ldk-top">' + ldKpiIcon(tag) + '<span class="ldk-label">' + esc(label) + "</span></div>" +
    '<b class="ldk-value">' + esc(value) + "</b>" +
    '<small class="ldk-sub">tagged ' + label.toLowerCase() + "</small></div>";
}

function ldFiltersHtml() {
  const ws = (ldUi.data && ldUi.data.workspaces) || [];
  const states = (ldUi.data && ldUi.data.states) || [];
  const opt = (v, label, cur) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + ">" + esc(label) + "</option>";
  const types = (ldUi.data && ldUi.data.types) || [];
  return '<div class="ld-filters">' +
    '<button type="button" id="ld-pd-refresh-all" class="btn btn-sm" title="Refresh Pipedrive status for the visible leads">⟳ Pipedrive</button>' +
    '<span id="ld-pd-synced" class="ld-pd-synced"></span>' +
    '<span id="ld-save-note" class="ld-save-note"></span>' +
    '<select id="ld-ws">' +
      opt("", "All workspaces", ldUi.workspace) + ws.map((w) => opt(w, w, ldUi.workspace)).join("") +
    "</select>" +
    '<select id="ld-type">' +
      opt("", "All response types", ldUi.type) + types.map((t) => opt(t[0], ldTypeLabel(t[0], t[1]), ldUi.type)).join("") +
    "</select>" +
    '<select id="ld-state">' +
      opt("", "All states", ldUi.state) +
      opt("negative", "Closed - Not Interested", ldUi.state) + opt("dnc", "Do Not Contact", ldUi.state) +
      states.filter((s) => s !== "negative" && s !== "dnc").map((s) => opt(s, s === "skipped" ? "not warm" : s, ldUi.state)).join("") +
    "</select>" +
    '<select id="ld-draft" title="Filter by AI draft status">' +
      opt("", "All AI drafts", ldUi.draft) + opt("ready", "Draft ready", ldUi.draft) + opt("working", "Drafting", ldUi.draft) +
      opt("problem", "Failed or refused", ldUi.draft) + opt("none", "No draft", ldUi.draft) +
    "</select>" +
    '<span class="ld-range">' +
      ['<button type="button" class="btn btn-sm ld-rng" data-range="today" data-active="' + (ldUi.range === "today") + '">Today</button>',
       '<button type="button" class="btn btn-sm ld-rng" data-range="yesterday" data-active="' + (ldUi.range === "yesterday") + '">Yesterday</button>',
       '<button type="button" class="btn btn-sm ld-rng" data-range="7d" data-active="' + (ldUi.range === "7d") + '">Last 7 Days</button>'].join("") +
    "</span>" +
    '<input type="date" id="ld-from" value="' + esc(isoToLocalDate(ldUi.from)) + '">' +
    '<input type="date" id="ld-to" value="' + esc(isoToLocalDate(ldUi.to)) + '">' +
    '<input type="search" id="ld-q" placeholder="Lead, mailbox, message…" value="' + esc(ldUi.q) + '">' +
    '<button class="btn" id="ld-apply">Apply</button>' +
    '<button class="btn" id="ld-refresh" title="Reload the latest data — conversation states are re-checked in the background every 10 minutes">&#8635; Refresh</button>' +
    "</div>";
}

/** The State shown for a row. A negative lead is never "Awaiting": its State is
 *  fully determined by the classification —
 *    Response Type = Do Not Contact -> "Do Not Contact"
 *    TAG = Negative (incl. Not Interested) -> "Negative"
 *  Everything else keeps the reply-SLA state (Awaiting / Responded / Overdue). */
function ldStateOf(r) {
  const type = r.response_type || "";
  const tag = r.tag || "";
  // The server computes one authoritative effective state (and filters on the
  // same expression), so the badge can never disagree with the filter.
  if (r.state_eff) {
    if (r.state_eff === "closed") return "closed_ni";
    if (r.state_eff === "counter_offer") return "counter_offer";
    if (r.state_eff === "dnc") return "dnc";
    if (r.state_eff === "completed") return "completed";
  }
  // A confirmed meeting outranks every classification: the conversation is
  // finished, whoever said what earlier (a lead can haggle, then book).
  if (r.state === "completed") return "completed";
  // A counter offer is its own outcome: the person answered our pitch with
  // their own terms/price list. It is Negative (not a buyer) but must not read
  // "Closed - Not Interested", which would hide what actually happened.
  if (type === "counter_offer") return "counter_offer";
  if (type === "dnc") return "dnc";                                   // Do Not Contact
  if (tag === "negative" || type === "not_interested") return "closed_ni"; // Closed - Not Interested
  return r.state;
}

/** True when the row's derived State no longer matches the active State
 *  filter (used to drop a row the moment its TAG/Type changes). */
function ldLeavesStateFilter(row) {
  if (!ldUi.state) return false;
  const eff = typeof ldStateOf === "function" ? ldStateOf(row) : row.state;
  const want = ldUi.state === "negative" ? "closed_ni" : ldUi.state;
  return eff !== want && !(ldUi.state === "closed" && eff === "closed_ni");
}
function ldStateLabel(state) {
  if (state === "counter_offer") return "Counter Offer";
  if (state === "dnc") return "Do Not Contact";
  if (state === "closed_ni" || state === "negative") return "Closed - Not Interested";
  if (state === "open") return "Awaiting";
  if (state === "answered") return "Replied / Waiting";
  if (state === "overdue") return "Overdue";
  if (state === "completed") return "Completed";
  if (state === "rescheduled") return "Reschedule Request";
  if (state === "stale") return "Stale";
  return "Skipped";
}

function ldStatusCell(r) {
  const st = ldStateOf(r);
  if (st === "counter_offer") return '<span class="pill pill-counter_offer">Counter Offer</span>';
  if (st === "dnc") return '<span class="pill pill-dnc">Do Not Contact</span>';
  if (st === "closed_ni" || st === "negative") return '<span class="pill pill-negative">Closed - Not Interested</span>';
  if (st === "open") return '<span class="pill pill-pending">Awaiting</span>';
  if (st === "answered") return '<span class="pill pill-ready">Replied / Waiting</span>';
  if (st === "overdue") return '<span class="pill pill-dead">Overdue</span>';
  if (st === "completed") return '<span class="pill pill-ready">Completed</span>';
  if (st === "closed") return '<span class="pill pill-muted" title="Closed by classification — no reply owed">Closed</span>';
  if (st === "rescheduled") return '<span class="pill pill-blue" title="The prospect asked to move the booked demo — the new date is not confirmed yet">Reschedule Request</span>';
  if (st === "stale") return '<span class="pill pill-muted" title="Older than 14 days — no longer counted as overdue">Stale</span>';
  return '<span class="pill pill-muted">Skipped</span>';
}

/** Waiting time: minutes since the reply arrived for rows still owed an
 *  answer; a dash once the team has replied or the row was skipped. */
function ldWaitingMin(r) {
  if (r.state !== "open" && r.state !== "overdue") return null;
  const ts = Date.parse(r.received_at);
  return Number.isFinite(ts) ? Math.max(0, Math.round((Date.now() - ts) / 60000)) : null;
}

function ldRowHtml(r) {
  // A counter offer is the outcome that matters, even on a row the ingest
  // skipped as "not warm": the person answered our pitch with their own terms.
  const stateCell = ldStateOf(r) === "counter_offer"
    ? ldStatusCell(r)
    : (r.state === "skipped" && r.skip_reason
        ? ldStatePill(r.state) + '<span class="ld-reason">' + esc(r.skip_reason) + "</span>"
        : ldStatusCell(r));
  const latency = r.state === "answered" ? '<span class="ld-num">' + ldLatency(r.latency_min) + "</span>" : "—";
  const wait = ldWaitingMin(r);
  const waitCell = wait === null ? "—" : '<span class="ld-num">' + ldLatency(wait) + "</span>";
  const hot = r.response_type === "demo_available" || r.response_type === "call_requested";
  // One row = one THREAD (lead conversation): the row shows the latest reply
  // and the thread's reply count, so a lead who writes 8 times is one line.
  const rc = Number(r.reply_count || 1);
  const leadCell = '<span class="ld-clip" title="' + esc(r.lead_email) + '">' +
    (hot ? '🔥 ' : '') + esc(r.lead_email) + "</span>" +
    (rc > 1 ? '<span class="ld-threadn" title="' + rc + ' replies in this thread">' + rc + " replies</span>" : "");
  const preview = '<button class="btn btn-sm ld-toggle" data-id="' + r.id + '">▸ message</button>';
  // Selecting a lead opens its conversation in the side pane (50/50 split);
  // the row itself carries no conversation markup.
  return '<tr class="ld-row">' +
    "<td>" + ldPdCell(r) + "</td>" +
    "<td>" + esc(r.workspace) + "</td>" +
    "<td>" + leadCell + "</td>" +
    "<td>" + ldTagSelect(r) + "</td>" +
    "<td>" + ldTypeSelect(r) + "</td>" +
    '<td class="ld-num ld-c-recv-cell" title="' + esc(ldDate(r.received_at)) + '">' + esc(ldDateShort(r.received_at)) + "</td>" +
    "<td>" + latency + "</td>" +

    "<td>" + stateCell + "</td>" +
    "<td>" + waitCell + "</td>" +
    '<td class="ld-draftcell" id="ld-draft-' + r.id + '">' + ldDraftCell(r) + "</td>" +
    '<td class="ld-msgcell">' + preview + "</td>" +
    "</tr>";
}

function ldTableHtml(rows) {
  if (!rows || !rows.length) {
    return '<div class="empty-sm"><strong>No replies match these filters.</strong><span>Widen the date range or clear a filter.</span></div>';
  }
  const arrow = (k) => (ldUi.sort && ldUi.sort.key === k ? (ldUi.sort.dir === "asc" ? " ▲" : " ▼") : "");
  const th = (k, label) => '<th class="ld-sortable" data-sort="' + k + '">' + label + arrow(k) + "</th>";
  return '<div class="ld-scroll"><table class="ld-table">' +
    '<colgroup><col class="ld-c-pd"><col class="ld-c-ws"><col class="ld-c-lead"><col class="ld-c-tag"><col class="ld-c-type"><col class="ld-c-recv">' +
    '<col class="ld-c-lat"><col class="ld-c-state"><col class="ld-c-wait"><col class="ld-c-draft"><col class="ld-c-msg"></colgroup>' +
    "<thead><tr>" +
    th("pd", "Pipedrive") + "<th>Workspace</th><th>Lead</th>" + th("tag", "TAG") + "<th>Response Type</th>" +
    th("received_at", "Received (UTC)") +
    th("latency_min", "Response time") + th("state", "State") +
    th("waiting", "Waiting") + "<th>AI Draft</th><th>Message</th>" +
    "</tr></thead><tbody>" + rows.map(ldRowHtml).join("") + "</tbody></table></div>";
}

const LD_THREAD_CACHE = {};
/** Select a lead and render its conversation into the CURRENT pane.
 *  Split out of ldToggle so a table rebuild (a save, a filter change, a page
 *  turn) can re-attach the in-flight or cached conversation to the new pane
 *  instead of leaving it blank — that race is what made the next lead look
 *  broken until a browser refresh. */
const LD_INFLIGHT = new Map();
let ldAbort = null;   // lead id -> promise of its thread read
let LD_PINNED = null;            // selected lead kept open through a filter change   // lead id -> promise of its thread read


/** Browser-side copy of a conversation, per row, 30 minutes. Revisiting a lead
 *  paints from here with zero network; the server copy is the second tier and
 *  Instantly the third. */
const LD_THREAD_LS = "ld_thread_v1:";
function ldThreadCacheGet(id) {
  try {
    const raw = sessionStorage.getItem(LD_THREAD_LS + id);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || !o.at || Date.now() - o.at > 30 * 60_000) return null;
    return o.data;
  } catch { return null; }
}
function ldThreadCachePut(id, data) {
  try { sessionStorage.setItem(LD_THREAD_LS + id, JSON.stringify({ at: Date.now(), data })); } catch { /* quota */ }
}
/** Manual resync: bypass both caches, re-read Instantly, repaint the thread and
 *  let the normal truth pass re-derive the state. One request per lead at a time. */
const LD_RESYNCING = new Set();
/** Full resync: every fresh overdue lead, in batches, with real progress and a
 *  real finish line — not just the conversation on screen. Each batch is a
 *  separate request so the UI can report X of Y as it goes. */
const LD_RESYNC_ALL = { running: false };
async function ldResyncAll(btn) {
  if (LD_RESYNC_ALL.running) return;
  LD_RESYNC_ALL.running = true;
  const was = btn ? btn.innerHTML : "";
  if (btn) { btn.disabled = true; }
  let checked = 0, updated = 0, failed = 0, afterId = 0, remaining = 1, rounds = 0, paused = false;
  const failedLeads = [];
  try {
    // Keep going until the swipe is DONE (2026-12-11). The old 8-round cap left
    // ~200 of ~490 overdue rows unchecked per click, so the list still looked
    // wrong afterwards and the same leads came back on the next visit.
    while (remaining > 0 && rounds < 60) {
      if (btn) btn.innerHTML = "⟳ Syncing… " + checked + " checked";
      const res = await fetch("/api/leaddashboard/resync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_id: afterId, limit: 25, scope: "all" }),
      });
      const r = await res.json();
      if (!res.ok || !r.ok) throw new Error((r && r.error) || ("http " + res.status));
      checked += r.checked || 0;
      updated += r.updated || 0;
      failed += r.failed || 0;
      (r.failed_leads || []).forEach(function (x) { if (failedLeads.indexOf(x) < 0) failedLeads.push(x); });
      afterId = r.last_id || 0;
      remaining = r.remaining || 0;
      rounds++;
      // Server parked the cursor because Instantly is throttling: stop the
      // loop here, the next background tick resumes from the saved position.
      if (r.paused) { paused = true; break; }
      // Paint what has been applied so far: the records move as they are
      // checked instead of the table standing still until the very end.
      try { await loadLeadDashboard(); } catch (e) { /* keep syncing */ }
      if (!afterId) break;
    }
    if (paused) {
      ldToast("Resync paused — Instantly is limiting reads. " + checked + " checked, " + updated +
        " updated; the background sync will continue from here.", true);
    } else if (failed) {
      ldToast("Resync finished — " + checked + " checked, " + updated + " updated, " + failed +
        " could not be read (" + failedLeads.slice(0, 3).join(", ") + (failedLeads.length > 3 ? ", …" : "") +
        "); those keep their previous state.", true);
    } else {
      ldToast("Resync finished — " + checked + " conversations checked, " + updated + " updated.", false);
    }
  } catch (e) {
    ldToast("Resync failed: " + (e && e.message ? e.message : e) + " — no state was changed by that attempt.", true);
  } finally {
    LD_RESYNC_ALL.running = false;
    if (btn) { btn.disabled = false; btn.innerHTML = was || "⟳ Resync"; }
  }
  try { await loadLeadDashboard(); } catch (e) { /* keep the page usable */ }
  if (LD_SELECTED) { try { await ldResync(LD_SELECTED, null); } catch (e) { /* ignore */ } }
}
async function ldResync(rid, btn, silent) {
  const id = String(rid);
  if (LD_RESYNCING.has(id)) return;
  LD_RESYNCING.add(id);
  const label = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "⟳ Resyncing…"; }
  try {
    const res = await fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(id) + "&refresh=1");
    const j = await res.json();
    if (!j || !j.ok || j.fetch_error) throw new Error((j && (j.fetch_error || j.error)) || ("http " + res.status));
    LD_THREAD_CACHE[id] = j;
    ldThreadCachePut(id, j);
    const stateNote = j.state ? " · State now " + ldStateLabel(j.state) : "";
    const live = document.getElementById("ld-side");
    const box = live ? live.querySelector(".ld-side-body") : null;
    if (box && Number(LD_SELECTED) === Number(rid)) {
      ldRenderThread(box, j);
      if (!silent) ldToast("Conversation resynced — " + ((j.messages || []).length) + " messages" + stateNote);
    } else if (!silent) {
      ldToast("Conversation resynced" + stateNote);
    }
    // The server applied the truth pass, so the table and the Overdue KPI must
    // move now — not on the next visit (2026-12-11).
    try { await loadLeadDashboard(); } catch (e) { /* the pane is already right */ }
  } catch (e) {
    if (!silent) ldToast("Resync failed: " + e, true);
    if (btn) { btn.disabled = false; btn.textContent = label || "⟳ Resync"; }
  } finally {
    LD_RESYNCING.delete(id);
  }
}
/** From: the lead's own mailbox when it is healthy, otherwise a searchable list
 *  of eligible senders (campaign mailboxes first, then the lead's workspace). */
async function ldLoadSenders(box, j) {
  const slot = box.querySelector("#ld-from-slot");
  const note = box.querySelector("#ld-compose-from-note");
  const hidden = box.querySelector("#ld-compose-from");
  if (!slot) return;
  slot.innerHTML = '<span class="ld-none">Checking mailboxes…</span>';
  try {
    const r = await fetch("/api/leaddashboard/senders?row_id=" + encodeURIComponent(j.row_id));
    const d = await r.json();
    const list = (d && d.senders) || [];
    const usable = list.filter((m) => m.active !== false);
    const original = d && d.original;

    const dot = (on) => '<span class="ld-mdot ' + (on ? "on" : "off") + '"></span>';
    const label = (m) => (m.name ? m.name + " — " + m.email : m.email);
    const setSender = (email) => { if (hidden) hidden.value = email || ""; };

    // 1. Original mailbox healthy -> no picker at all.
    if (original && original.active) {
      slot.innerHTML = '<span class="ld-from-static">' + dot(true) + " " + esc(label(original)) +
        ' <span class="ld-from-state">Active</span></span>';
      setSender(original.email);
      if (note) note.textContent = "sending from the mailbox this lead replied to";
      return;
    }

    // 2. Original missing/disconnected -> searchable picker.
    const why = original ? "the original mailbox is disconnected" : "no original mailbox on this conversation";
    slot.innerHTML =
      '<input type="text" id="ld-from-search" class="ld-from-search" placeholder="Search mailboxes by name or email…" autocomplete="off">' +
      '<div class="ld-from-list" id="ld-from-list"></div>';
    const input = slot.querySelector("#ld-from-search");
    const listEl = slot.querySelector("#ld-from-list");

    const paint = (term) => {
      const t = String(term || "").trim().toLowerCase();
      const matches = (t ? list.filter((m) => (m.email || "").toLowerCase().includes(t) || String(m.name || "").toLowerCase().includes(t)) : list).slice(0, 60);
      if (!matches.length) { listEl.innerHTML = '<div class="ld-none">No mailboxes found</div>'; return; }
      listEl.innerHTML = matches.map((m) => {
        const on = m.active !== false;
        return '<button type="button" class="ld-from-opt' + (on ? "" : " off") + '" data-email="' + esc(m.email) + '"' + (on ? "" : " disabled") + '>' +
          dot(on) + "<span>" + esc(m.name || m.email) + '</span><span class="ld-from-addr">' + esc(m.email) + '</span>' +
          '<span class="ld-from-state">' + (on ? "Active" : "Disconnected") + "</span></button>";
      }).join("");
    };
    paint("");
    input.addEventListener("input", () => paint(input.value));
    listEl.addEventListener("click", (ev) => {
      const b = ev.target.closest(".ld-from-opt");
      if (!b || b.disabled) return;
      setSender(b.getAttribute("data-email"));
      const chosen = list.find((m) => m.email === b.getAttribute("data-email"));
      slot.innerHTML = '<span class="ld-from-static">' + dot(true) + " " + esc(label(chosen || {})) +
        ' <span class="ld-from-state">Active</span></span>' +
        '<button type="button" class="btn btn-sm ld-from-change">Change</button>';
      const ch = slot.querySelector(".ld-from-change");
      if (ch) ch.addEventListener("click", () => ldLoadSenders(box, j));
      if (note) note.textContent = "sending from your chosen mailbox";
    });

    const activeN = usable.length;
    if (note) {
      const where = d && d.source === "workspace" ? "in this workspace" : "on this campaign";
      note.textContent = why + " · " + activeN + " active of " + list.length + " " + where +
        (d && d.source === "workspace" ? " (no campaign mailboxes assigned)" : "");
    }
  } catch (e) {
    slot.innerHTML = '<span class="ld-none">Could not load mailboxes</span>';
    if (note) note.textContent = "could not load mailboxes";
  }
}

function ldThreadCacheDrop(id) { try { sessionStorage.removeItem(LD_THREAD_LS + id); } catch { /* noop */ } }

async function ldLoadThread(rid) {
  const side = document.getElementById("ld-side");
  const box = side ? side.querySelector(".ld-side-body") : null;
  if (!box) return;
  const id = String(rid);
  ldDraftLoad(rid);
  if (LD_THREAD_CACHE[id]) { ldRenderThread(box, LD_THREAD_CACHE[id]); return; }
  // Revisit: paint from the browser copy immediately, then quietly revalidate.
  const lsHit = ldThreadCacheGet(id);
  if (lsHit && lsHit.messages && lsHit.messages.length) {
    LD_THREAD_CACHE[id] = lsHit;
    ldRenderThread(box, lsHit);
    fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(id) + "&refresh=1")
      .then((r) => r.json())
      .then((fresh) => {
        if (!fresh || !fresh.ok || !(fresh.messages || []).length) return;
        LD_THREAD_CACHE[id] = fresh;
        ldThreadCachePut(id, fresh);
        const live = document.getElementById("ld-side");
        const t = live ? live.querySelector(".ld-side-body") : null;
        if (t && Number(LD_SELECTED) === Number(rid)) ldRenderThread(t, fresh);
      })
      .catch(() => {});
    return;
  }
  // A table rebuild during a save must reuse the read already in flight for
  // this lead — a second request doubles the chance of a rate-limit miss and
  // leaves the pane on "Loading…".
  const running = LD_INFLIGHT.get(id);
  if (running) {
    const j = await running.catch(() => null);
    const live0 = document.getElementById("ld-side");
    const target0 = live0 ? live0.querySelector(".ld-side-body") : null;
    if (target0 && Number(LD_SELECTED) === Number(rid)) {
      if (j && j.ok && j.messages && j.messages.length) ldRenderThread(target0, j);
      else if (j) ldRenderFallback(target0, rid, j, ldToggle);
    }
    return;
  }
  if (box.getAttribute("data-loading") === id) return;
  box.setAttribute("data-loading", id);
  box.innerHTML = '<span class="ld-none">Loading full conversation…</span>';
  if (ldAbort) { try { ldAbort.abort(); } catch { /* already done */ } }
  const ctrl = new AbortController();
  ldAbort = ctrl;
  const req = fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(id), { signal: ctrl.signal })
    .then((r) => r.json())
    .catch((e) => ({ ok: false, error: "aborted", fetch_error: String(e && e.name === "AbortError" ? "superseded" : e) }));
  LD_INFLIGHT.set(id, req);
  try {
    const j = await req;
    // The pane may have been rebuilt while this was in flight: render into the
    // pane that exists NOW and only if this lead is still the selected one.
    const live = document.getElementById("ld-side");
    const target = live ? live.querySelector(".ld-side-body") : null;
    if (!target || Number(LD_SELECTED) !== Number(rid)) return;
    if (j && j.ok && j.messages && j.messages.length) {
      LD_THREAD_CACHE[id] = j; ldThreadCachePut(id, j);
      ldRenderThread(target, j);
    } else {
      ldRenderFallback(target, rid, j, ldToggle);
    }
  } catch (e) {
    const live = document.getElementById("ld-side");
    const target = live ? live.querySelector(".ld-side-body") : null;
    if (target && Number(LD_SELECTED) === Number(rid)) ldRenderFallback(target, rid, { error: "network" }, ldToggle);
  } finally {
    LD_INFLIGHT.delete(id);
    const live = document.getElementById("ld-side");
    const target = live ? live.querySelector(".ld-side-body") : null;
    if (target) target.removeAttribute("data-loading");
  }
}

async function ldToggle(btn) {
  const rid = Number(btn.getAttribute("data-id"));
  const side = document.getElementById("ld-side");
  // clicking the selected lead again closes the pane and gives the table the
  // full width back
  if (LD_SELECTED === rid) { ldCloseSide(); return; }
  LD_SELECTED = rid;
  LD_PINNED = null;
  const row = ((ldUi.data && ldUi.data.rows) || []).find((x) => x.id === rid) || {};
  const main = document.querySelector("#ld-root .ld-main");
  if (main) { main.classList.add("split"); main.classList.remove("compact"); main.classList.remove("short-pane"); }
  if (side) {
    side.hidden = false;
    const lead = side.querySelector("#ld-side-lead");
    if (lead) lead.textContent = row.lead_email || "";
  }
  document.querySelectorAll("tr.ld-row.ld-active").forEach((tr) => tr.classList.remove("ld-active"));
  const tr = btn.closest("tr.ld-row");
  if (tr) tr.classList.add("ld-active");
  ldPaintSideTag();
  ldFitSide();
  await ldLoadThread(rid);
}

/** Thread unavailable: still show what we recorded AND the reply composer —
 *  a lead never becomes unreplyable because a fetch failed. */
function ldRenderFallback(box, rid, payload, retryFn) {
  const row = ((ldUi.data && ldUi.data.rows) || []).find((x) => x.id === rid) || {};
  const j = { row_id: rid, lead: row.lead_email || "", messages: [], trigger_email_id: null };
  const body = (row.preview || "").trim();
  // The server reports the cause in `fetch_error` (the thread endpoint keeps
  // `ok: true` whenever it answered at all), so read both.
  const err = payload ? String(payload.error || payload.fetch_error || "") : "";
  const why = err === "instantly_429" ? "Instantly is rate-limiting this mailbox right now."
    : err === "instantly_not_configured" ? "This workspace has no Instantly read key."
    : err === "network" ? "The request didn't reach the server."
    : err === "instantly_429" ? "Instantly is rate-limiting us right now — retrying automatically…"
    : err.indexOf("not_configured") >= 0 || err === "missing_key" ? "This mailbox's Instantly connection isn't configured, so the history can't be loaded."
    : err ? "Couldn't load the history (" + err + ")."
    : "The full history couldn't be fetched.";
  box.classList.add("ld-conv-wrap");
  box.innerHTML = '<div class="ld-conv" data-row-id="' + rid + '">' +
    '<div class="ld-conv-head">Conversation with <b>' + esc(row.lead_email || "") + "</b> &middot; " +
    '<span class="ld-none">' + esc(why) + "</span></div>" +
    '<div class="ld-conv-scroll">' +
    '<div class="ld-load-err">' + esc(why) + " " +
    '<button type="button" class="btn btn-sm" id="ld-retry-thread">↻ Retry</button>' +
    '<span class="ld-none"> — replying below still works; the message goes into the same thread.</span></div>' +
    (body ? '<div class="ld-msg-item ld-msg-in"><div class="ld-msg-head"><span class="ld-tag ld-tag-in">Prospect</span></div><div class="ld-msg-body">' + esc(ldSplitQuoted(body).main) + "</div></div>" : "") +
    "</div>" +
    '<div class="ld-reply-open"><button type="button" class="btn btn-primary ld-open-reply">↩ Reply</button></div>' +
    '<div class="ld-compose-wrap" hidden>' + ldComposeHtml(j) + "</div></div>";
  const conv = box.querySelector(".ld-conv");
  ldComposeBind(conv, j);
  ldBindSchedule(conv, j);
  ldLoadSenders(conv, j); // without a sender the reply below could never go out
  if (err === "instantly_429") {
    const rid2 = Number(rid);
    setTimeout(() => {
      if (!document.body.contains(box)) return;
      delete LD_THREAD_CACHE[rid2];
      ldThreadCacheDrop(rid2);
      fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(rid2) + "&refresh=1").catch(() => {});
      box.removeAttribute("data-loading");
      box.innerHTML = '<span class="ld-none">Retrying…</span>';
      fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(rid2))
        .then((r) => r.json())
        .then((jj) => {
          if (jj && jj.ok && jj.messages && jj.messages.length) { LD_THREAD_CACHE[rid2] = jj; ldRenderThread(box, jj); }
          else ldRenderFallback(box, rid2, jj, null);
        })
        .catch(() => {});
    }, 4500);
  }
  const rb = box.querySelector("#ld-retry-thread");
  if (rb) rb.addEventListener("click", () => {
    // retry from scratch: same row, fresh fetch, keep the panel open
    box.innerHTML = '<span class="ld-none">Loading full conversation…</span>';
    fetch("/api/leaddashboard/thread?id=" + encodeURIComponent(rid))
      .then((r) => r.json())
      .then((j2) => {
        if (j2 && j2.ok && j2.messages && j2.messages.length) { LD_THREAD_CACHE[rid] = j2; ldRenderThread(box, j2); }
        else ldRenderFallback(box, rid, j2, retryFn);
      })
      .catch(() => ldRenderFallback(box, rid, { error: "network" }, retryFn));
  });
}

/** Split a message body into the sender's own text and the quoted history
 *  ("> …", "On … wrote:", "El … escribió:", signatures). The quote renders
 *  behind a toggle instead of a wall of "> " lines. */
function ldSplitQuoted(body) {
  const text = (body || "").replace(/\r\n/g, "\n");
  const marker = /\n\s*>+\s?|\n?-{2,}\s*Original Message\s*-{2,}|\n?On .{4,200}wrote:\s|\n?From:\s.*<.*@.*>\s|\n?El .{4,200}escribi[oó]:\s|\n?Le .{4,200}a écrit\s*:\s|\n?Em .{4,200}escreveu:\s/i;
  const m = marker.exec(text);
  if (!m) return { main: text.trim(), quoted: "" };
  let main = text.slice(0, m.index).replace(/\n\s*(Enviado desde mi iPhone|Sent from my iPhone|Envoyé de mon iPhone|Gesendet von meinem iPhone)\s*$/i, "").trim();
  let quoted = text.slice(m.index).replace(/^\n?/, "").trim();
  // strip the "> " prefixes for readability; keep the text itself
  quoted = quoted.split("\n").map((l) => l.replace(/^\s*>\s?/, "")).join("\n").trim();
  if (!main) { return { main: (quoted.split("\n")[0] || "").slice(0, 200), quoted: quoted }; }
  return { main, quoted };
}

/** Compare the thread's latest inbound/outbound and fix a stale status. */
function ldReconcileRowFromThread(j, msgs) {
  const list = msgs || [];
  // A confirmed meeting outranks every reply-SLA state: the conversation has
  // reached its end, so it must never read Overdue again.
  const rowC = ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === Number(j.row_id));
  if (j.meeting_confirmed && rowC && rowC.state !== "completed") {
    const prevC = rowC.state;
    rowC.state = "completed";
    const kc = ldUi.data && ldUi.data.kpis;
    if (kc) {
      if (prevC === "overdue") kc.overdue = Math.max(0, (kc.overdue || 0) - 1);
      if (prevC === "open") kc.awaiting = Math.max(0, (kc.awaiting || 0) - 1);
    }
    ldRepaintKpis();
    ldPatchRow(rowC);
    fetch("/api/leaddashboard/state", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: rowC.id, state: "completed", auto: true }),
    }).catch(() => {});
    return;
  }
  const inTs = list.filter((m) => m.direction === "in" && m.ts).map((m) => m.ts).sort();
  const outTs = list.filter((m) => m.direction !== "in" && m.ts).map((m) => m.ts).sort();
  const lastIn = inTs[inTs.length - 1];
  const lastOut = outTs[outTs.length - 1];
  if (!lastIn || !lastOut || lastOut <= lastIn) return;
  const row = ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === Number(j.row_id));
  if (!row || (row.state !== "open" && row.state !== "overdue")) return;
  const prev = row.state;
  row.state = "answered";
  row.team_sent_at = lastOut;
  if (row.received_at) row.latency_min = Math.round((new Date(lastOut) - new Date(row.received_at)) / 60000);
  const k = ldUi.data && ldUi.data.kpis;
  if (k) {
    if (prev === "overdue") k.overdue = Math.max(0, (k.overdue || 0) - 1);
    if (prev === "open") k.awaiting = Math.max(0, (k.awaiting || 0) - 1);
    k.responded = (k.responded || 0) + 1;
  }
  ldRepaintKpis();
  ldPatchRow(row);
  fetch("/api/leaddashboard/state", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: row.id, state: "answered", answered_at: lastOut, auto: true }),
  }).catch(() => {});
}

/** TAG selector for the conversation pane. Same control, same endpoint and
 *  same colour classes as the table cell, so both stay in step. */
/** The three classification fields, editable from the conversation itself.
 *  Each one posts to its own endpoint and updates only its own column, so a
 *  change to one never rewrites the others. */
function ldSideTagHtml(row) {
  if (!row || !row.id) return "";
  const cur = row.tag || "neutral";
  const opt = (v, label) => '<option value="' + v + '"' + (v === cur ? " selected" : "") + ">" + label + "</option>";
  const types = ((ldUi.data && ldUi.data.types) || []);
  const curType = row.response_type || "needs_review";
  const typeOpts = types.map((t) => '<option value="' + esc(t[0]) + '"' + (t[0] === curType ? " selected" : "") + ">" + esc(ldTypeLabel(t[0], t[1])) + "</option>").join("");
  const stateVal = ldStateOf(row);
  const stateLabel = (v) => v === "answered" ? "Replied / Waiting" : v === "open" ? "Awaiting" :
    v === "overdue" ? "Overdue" : v === "completed" ? "Completed" : v === "dnc" ? "Do Not Contact" :
    v === "closed_ni" ? "Closed - Not Interested" : v;
  const stateOpts = ["overdue", "answered", "completed", "open", "dnc", "closed_ni"]
    .filter((v) => v !== "dnc" && v !== "closed_ni")
    .concat([stateVal].filter((v) => ["dnc", "closed_ni"].includes(v)))
    .map((v) => '<option value="' + v + '"' + (v === stateVal ? " selected" : "") + ">" + stateLabel(v) + "</option>").join("");
  return '<select class="ld-tagsel ldtag-' + cur + '" data-id="' + row.id + '" data-prev="' + cur + '" title="TAG — saves immediately">' +
      opt("positive", "Positive") + opt("neutral", "Neutral") + opt("negative", "Negative") + "</select>" +
    '<select class="ld-typesel ldt-' + esc(curType) + '" data-id="' + row.id + '" data-prev="' + esc(curType) + '" title="Response Type — saves immediately">' +
      typeOpts + "</select>" +
    '<select class="ld-statesel lds-' + esc(stateVal) + '" data-id="' + row.id + '" data-prev="' + esc(stateVal) + '" title="State — saves immediately">' +
      stateOpts + "</select>";
}

/** State save from the pane (or anywhere): independent of TAG and Type. */
async function ldSetState(sel) {
  const id = Number(sel.getAttribute("data-id"));
  const val = sel.value;
  const prev = sel.getAttribute("data-prev") || "";
  if (val === prev) return;
  if (sel.getAttribute("data-busy") === "1") return;
  sel.setAttribute("data-busy", "1");
  sel.classList.add("ld-saving");
  ldSaveNote("Saving…", "busy");
  try {
    const body = { id, state: val };
    if (val === "answered" || val === "completed") body.answered_at = new Date().toISOString();
    const res = await fetch("/api/leaddashboard/state", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j.error || res.status);
    sel.setAttribute("data-prev", val);
    const row = ((ldUi.data && ldUi.data.rows) || []).find((x) => x.id === id);
    if (row) {
      const from = row.state;
      row.state = val;
      row.state_manual = 1;
      const k = ldUi.data && ldUi.data.kpis;
      if (k && from !== val) {
        const dec = (key) => { if (typeof k[key] === "number") k[key] = Math.max(0, k[key] - 1); };
        if (from === "overdue") dec("overdue");
        if (from === "open") dec("awaiting");
        if (from === "answered") dec("responded");
        if (from === "completed") dec("completed");
        if (val === "overdue" && typeof k.overdue === "number") k.overdue += 1;
        if (val === "open" && typeof k.awaiting === "number") k.awaiting += 1;
        if (val === "answered" && typeof k.responded === "number") k.responded += 1;
        if (val === "completed" && typeof k.completed === "number") k.completed += 1;
      }
      if (ldLeavesStateFilter(row)) { LD_PINNED = id; ldUi.data.rows = ((ldUi.data && ldUi.data.rows) || []).filter((x) => x.id !== id); ldRender(); }
      else { ldRepaintKpis(); ldPaintSideTag(); }
    }
    ldSaveNote("Saved", "ok");
  } catch (err) {
    sel.value = prev;
    sel.classList.remove("ld-saving");
    ldToast("Could not save the State (" + (err.message || err) + ") — previous value restored.", true);
    ldSaveNote("Save failed", "err");
  } finally {
    sel.removeAttribute("data-busy");
    sel.classList.remove("ld-saving");
  }
}

/** "Mailbox: John Smith" — the person behind the sending mailbox. The address
 *  is never used as a stand-in; if Instantly has no name we say so. */
/** "John Smith (john@example.com)" when the prospect's own name is known,
 *  the bare address otherwise. The name is never derived from the address. */
function ldPaintProspect(j) {
  const el = document.getElementById("ld-side-lead");
  if (!el) return;
  const row = ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === Number(LD_SELECTED)) || {};
  const email = (j && j.lead) || row.lead_email || "";
  const name = j && j.prospect_name ? String(j.prospect_name).trim() : "";
  el.textContent = name && email ? name + " (" + email + ")" : (email || name);
}

function ldPaintMailbox(j) {
  const el = document.getElementById("ld-side-mailbox");
  if (!el) return;
  const name = j && j.mailbox_name ? String(j.mailbox_name).trim() : "";
  const addr = j && j.mailbox_email ? String(j.mailbox_email).trim() : "";
  if (name) { el.textContent = "Mailbox: " + name; el.title = addr ? "Sent from " + addr : "Sending mailbox"; }
  else if (addr) { el.textContent = "Mailbox name unavailable"; el.title = "Sent from " + addr + " (Instantly has no display name for it)"; }
  else { el.textContent = ""; el.title = ""; }
}

function ldPaintSideTag() {
  const host = document.getElementById("ld-side-tag");
  if (!host) return;
  const row = ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === Number(LD_SELECTED));
  const next = row ? ldSideTagHtml(row) : "";
  if (host.innerHTML !== next) host.innerHTML = next;
}

function ldRenderThread(box, j) {
  const who = (m) => m.direction === "in"
    ? '<span class="ld-tag ld-tag-in">Prospect</span>'
    : '<span class="ld-tag ld-tag-out">Our team</span>';
  const msgs = j.messages || [];
  const camps = [...new Set(msgs.map((m) => m.campaign_name).filter(Boolean))];
  // Truth pass: the thread is the source of record. If our team's latest
  // outbound is newer than the lead's latest inbound, this conversation is not
  // overdue — correct the stored row and the counters on the spot.
  try { ldReconcileRowFromThread(j, msgs); } catch (e) { /* never block the render */ }
  ldPaintProspect(j);
  ldPaintMailbox(j);
  // Newest message first (descending timestamp); older messages below. The
  // original index is kept so the reply dropdown still addresses the right
  // message in j.messages.
  const ordered = msgs
    .map((m, i) => ({ m, i }))
    .sort((a, b) => String(b.m.ts || "").localeCompare(String(a.m.ts || "")));
  const parts = ordered.map(({ m, i }) => {
    const trigger = m.id === j.trigger_email_id ? ' <span class="ld-tag ld-tag-hot">this reply</span>' : "";
    // Reply dropdown under the incoming message it answers — inside the thread.
    const replyBtn = m.direction === "in"
      ? '<div class="ld-msg-actions ld-replywrap">' +
        '<button type="button" class="btn btn-sm ld-reply" data-msg-index="' + i + '">&#8617; Reply &#9662;</button>' +
        '<div class="ld-replymenu" hidden>' +
        '<button type="button" class="ld-replyopt" data-mode="reply" data-msg-index="' + i + '">Reply — to the sender</button>' +
        '<button type="button" class="ld-replyopt" data-mode="replyall" data-msg-index="' + i + '">Reply All — sender and thread participants</button>' +
        "</div></div>"
      : "";
    const parts2 = ldSplitQuoted(m.body || "");
    return '<div class="ld-msg-item ' + (m.direction === "in" ? "ld-msg-in" : "ld-msg-out") + '">' +
      '<div class="ld-msg-head">' + who(m) +
      '<span class="ld-msg-addr">' + esc(m.from || "") + "</span>" +
      '<span class="ld-msg-ts">' + esc(ldDate(m.ts)) + "</span>" + trigger + "</div>" +
      (m.subject ? '<div class="ld-msg-subj">' + esc(m.subject) + "</div>" : "") +
      (m.campaign_name ? '<div class="ld-msg-camp">campaign: ' + esc(m.campaign_name) + "</div>" : "") +
      '<div class="ld-msg-body">' + esc(parts2.main || "(no content)") + "</div>" +
      (parts2.quoted
        ? '<button type="button" class="ld-quote-toggle">▸ quoted email</button>' +
          '<div class="ld-msg-quoted" hidden>' + esc(parts2.quoted) + "</div>"
        : "") + replyBtn + "</div>";
  });
  box.classList.add("ld-conv-wrap");
  const moreBtn = j.has_more
    ? '<div class="ld-more"><button class="btn btn-sm ld-load-older" data-id="' + esc(String(j.row_id)) + '">Load earlier messages (' + (j.total_messages - (j.messages || []).length) + ')</button></div>'
    : '';
  box.innerHTML = '<div class="ld-conv" data-row-id="' + j.row_id + '">' +
    '<div class="ld-conv-head"><button type="button" class="btn btn-sm ld-resync" data-id="' + esc(String(j.row_id)) + '" title="Fetch the latest messages from Instantly for this conversation">⟳ Resync</button> ' +
    "Conversation with <b>" + esc(j.lead) + "</b> &middot; " +
    msgs.length + " message" + (msgs.length === 1 ? "" : "s") +
    (camps.length ? " &middot; " + esc(camps.join(", ")) : "") + "</div>" +
    '<div class="ld-conv-scroll">' +
    (parts.join("") || '<div class="ld-none">No conversation history available.</div>') +
    "</div>" + moreBtn +
    '<div class="ld-reply-open"><button type="button" class="btn btn-primary ld-open-reply">↩ Reply</button></div>' +
    '<div class="ld-compose-wrap" hidden>' + ldComposeHtml(j) + "</div></div>";
  box.querySelectorAll(".ld-quote-toggle").forEach((b) => {
    b.addEventListener("click", () => {
      const q = b.nextElementSibling;
      if (!q) return;
      q.hidden = !q.hidden;
      b.textContent = q.hidden ? "▸ quoted email" : "▾ quoted email";
    });
  });
  ldComposeBind(box, j);
  ldBindSchedule(box, j);
  ldLoadSenders(box, j);
}

// ── Integrated reply composer (bottom of the thread, one interface) ────────
// Reply / Reply All set the recipients from the thread participants; CC and
// BCC are optional, comma-separated, and validated before anything is sent.

const LD_COMPOSE_PH = "Write your reply… (line breaks are preserved)";
const LD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function ldOurAddresses(j, row) {
  const ours = new Set();
  if (row && row.mailbox) ours.add((row.mailbox || "").toLowerCase());
  (j.messages || []).forEach((m) => { if (m.direction === "out" && m.from) ours.add((m.from || "").toLowerCase()); });
  return ours;
}

function ldComposeHtml(j) {
  const lastIn = (j.messages || []).slice().reverse().find((m) => m.direction === "in");
  const subj = lastIn && lastIn.subject ? (/^re:/i.test(lastIn.subject) ? lastIn.subject : "Re: " + lastIn.subject) : "";
  // The AI draft bar sits in its own slot above the composer fields: it can
  // shrink and scroll by itself, so it never pushes Send off a short pane.
  return '<div class="ad-slot" id="ad-slot"></div><div class="ld-compose">' +
    '<button type="button" class="ld-compose-close" title="Close without sending">✕</button>' +
    '<div class="ld-compose-row ld-from-row"><span class="ld-compose-label">From</span>' +
      '<div class="ld-from-slot" id="ld-from-slot"></div>' +
      '<input type="hidden" id="ld-compose-from" value="">' +
      '<span class="ld-compose-hint" id="ld-compose-from-note"></span></div>' +
    '<div class="ld-compose-row"><span class="ld-compose-label">To</span>' +
    '<input id="ld-compose-to" class="ld-compose-input" value="' + esc(j.lead) + '" spellcheck="false">' +
    '<button type="button" id="ld-compose-ccbtn" class="btn btn-sm">Cc / Bcc</button></div>' +
    '<div class="ld-compose-row" id="ld-compose-ccrow" hidden>' +
    '<span class="ld-compose-label">Cc</span><input id="ld-compose-cc" class="ld-compose-input" placeholder="comma-separated addresses" spellcheck="false">' +
    '<span class="ld-compose-label">Bcc</span><input id="ld-compose-bcc" class="ld-compose-input" placeholder="hidden from other recipients" spellcheck="false"></div>' +
    '<div class="ld-compose-row"><span class="ld-compose-label">Subject</span>' +
    '<input id="ld-compose-subject" class="ld-compose-input" value="' + esc(subj) + '"></div>' +
    '<textarea id="ld-compose-body" class="ld-compose-body" rows="5" placeholder="' + esc(LD_COMPOSE_PH) + '"></textarea>' +
    '<div class="ld-compose-tools">' +
    '<button type="button" class="ld-tool" id="ld-ins-link" title="Insert a link">🔗 Link</button>' +
    '<button type="button" class="ld-tool" id="ld-ins-emoji" title="Insert an emoji">🙂 Emoji</button>' +
    '<button type="button" class="ld-tool" id="ld-ins-file" title="Share a file as a secure download link">📎 File</button>' +
    '<input type="file" id="ld-file-input" multiple hidden>' +
    '<span class="ld-tool-hint">Files are shared as secure links (Instantly cannot send attachments)</span>' +
    "</div>" +
    '<div class="ld-tool-panel" id="ld-link-panel" hidden>' +
    '<input id="ld-link-url" class="ld-compose-input" placeholder="https://…  (or a Drive / WeTransfer share link)" spellcheck="false">' +
    '<input id="ld-link-label" class="ld-compose-input" placeholder="Link text (optional)">' +
    '<button type="button" class="btn btn-sm btn-primary" id="ld-link-insert">Insert</button>' +
    '<button type="button" class="btn btn-sm" id="ld-link-cancel">Cancel</button>' +
    '<span class="ld-tool-err" id="ld-link-err"></span>' +
    "</div>" +
    '<div class="ld-tool-panel ld-emoji-panel" id="ld-emoji-panel" hidden></div>' +
    '<div class="ld-attach-list" id="ld-attach-list"></div>' +
    '<div class="ld-sched-chip" id="ld-sched-chip" hidden></div>' +
    '<div class="ld-compose-actions">' +
    '<span class="ld-send-group">' +
    '<button type="button" id="ld-compose-send" class="btn btn-primary"' + (ldCanWrite() ? "" : ' disabled title="' + esc(ldReadOnlyNote()) + '"') + ">Send</button>" +
    '<button type="button" id="ld-compose-sched-toggle" class="btn btn-primary ld-sched-caret" title="Schedule send"' + (ldCanWrite() ? "" : " disabled") + '>▾</button>' +
    "</span>" +
    '<div class="ld-sched-panel" id="ld-sched-panel" hidden>' +
      '<div class="ld-sched-head">Schedule this reply</div>' +
      '<div class="ld-sched-quick">' +
        '<button type="button" class="btn btn-sm" data-quick="60">In 1 hour</button>' +
        '<button type="button" class="btn btn-sm" data-quick="180">In 3 hours</button>' +
        '<button type="button" class="btn btn-sm" data-quick="tomorrow9">Tomorrow 9:00</button>' +
        '<button type="button" class="btn btn-sm" data-quick="monday9">Monday 9:00</button>' +
      "</div>" +
      '<input type="datetime-local" id="ld-sched-when" />' +
      '<div class="ld-sched-preview" id="ld-sched-preview"></div>' +
      '<div class="ld-sched-actions">' +
        '<button type="button" class="btn btn-sm btn-primary" id="ld-sched-confirm">Schedule</button>' +
        '<button type="button" class="btn btn-sm" id="ld-sched-cancel">Cancel</button>' +
      "</div>" +
      '<div class="ld-sched-note">Sent from this conversation\'s mailbox at the chosen time — your local time.</div>' +
    "</div>" +
    '<span id="ld-compose-status" class="ld-compose-status"></span>' +
    '<span class="ld-compose-mode-note"></span></div></div>';
}

const LD_EMOJIS = ["🙂","😀","😊","👍","👌","🙌","🤝","✅","✔️","📅","📞","💬","📎","📄","📊","📈","💰","🚀","🔥","⭐","✨","🎯","⏰","🕒","❓","❗","💡","🙏","👋","😉","😅","🤔","😐","😞","🙃","🎉","🏆","💼","📧","🔗"];

/** Insert text at the caret (falls back to appending). */
function ldInsertAt(el, text) {
  if (!el) return;
  const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
  const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
  el.value = el.value.slice(0, start) + text + el.value.slice(end);
  const pos = start + text.length;
  el.focus();
  try { el.setSelectionRange(pos, pos); } catch (e) { /* older browsers */ }
}

function ldComposeBind(conv, j) {
  const body = conv.querySelector("#ld-compose-body");
  const linkBtn = conv.querySelector("#ld-ins-link");
  const emojiBtn = conv.querySelector("#ld-ins-emoji");
  const linkPanel = conv.querySelector("#ld-link-panel");
  const emojiPanel = conv.querySelector("#ld-emoji-panel");
  if (emojiPanel && !emojiPanel.childElementCount) {
    emojiPanel.innerHTML = LD_EMOJIS.map((e) => '<button type="button" class="ld-emoji" data-e="' + e + '">' + e + "</button>").join("");
    emojiPanel.addEventListener("click", (ev) => {
      const b = ev.target.closest(".ld-emoji");
      if (!b || !body) return;
      ldInsertAt(body, b.getAttribute("data-e"));
      emojiPanel.hidden = true;
    });
  }
  if (linkBtn && linkPanel) {
    linkBtn.addEventListener("click", () => {
      linkPanel.hidden = !linkPanel.hidden;
      if (emojiPanel) emojiPanel.hidden = true;
      if (!linkPanel.hidden) { const u = conv.querySelector("#ld-link-url"); if (u) u.focus(); }
    });
    const cancel = conv.querySelector("#ld-link-cancel");
    if (cancel) cancel.addEventListener("click", () => { linkPanel.hidden = true; });
    const insert = conv.querySelector("#ld-link-insert");
    if (insert) insert.addEventListener("click", () => {
      const urlEl = conv.querySelector("#ld-link-url");
      const labelEl = conv.querySelector("#ld-link-label");
      const errEl = conv.querySelector("#ld-link-err");
      let url = (urlEl ? urlEl.value : "").trim();
      const label = (labelEl ? labelEl.value : "").trim();
      if (!url) { if (errEl) errEl.textContent = "Paste a URL first."; return; }
      if (!/^https?:\/\//i.test(url)) url = "https://" + url;
      if (!/^https?:\/\/[^\s]+\.[^\s]{2,}$/i.test(url)) { if (errEl) errEl.textContent = "That doesn't look like a link."; return; }
      if (errEl) errEl.textContent = "";
      ldInsertAt(body, label ? label + ": " + url : url);
      if (urlEl) urlEl.value = "";
      if (labelEl) labelEl.value = "";
      linkPanel.hidden = true;
    });
    const urlEl = conv.querySelector("#ld-link-url");
    if (urlEl) urlEl.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); insert.click(); } });
  }
  const fileBtn = conv.querySelector("#ld-ins-file");
  const fileInput = conv.querySelector("#ld-file-input");
  const attList = conv.querySelector("#ld-attach-list");
  if (fileBtn && fileInput) {
    fileBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const files = [...(fileInput.files || [])];
      files.forEach((f) => ldUploadAttachment(conv, j, f));
      fileInput.value = "";
    });
  }
  if (attList) (LD_ATTACH[j.row_id] || []).forEach((a) => ldAttachChip(attList, conv, j, a));
  if (emojiBtn && emojiPanel) {
    emojiBtn.addEventListener("click", () => {
      emojiPanel.hidden = !emojiPanel.hidden;
      if (linkPanel) linkPanel.hidden = true;
    });
  }
  const ccbtn = conv.querySelector("#ld-compose-ccbtn");
  if (ccbtn) ccbtn.addEventListener("click", () => {
    const rowEl = conv.querySelector("#ld-compose-ccrow");
    if (rowEl) rowEl.hidden = !rowEl.hidden;
  });
  const send = conv.querySelector("#ld-compose-send");
  if (send) send.addEventListener("click", () => ldComposeSend(conv, j));
  ldDraftMount(conv, j);
}

/** Reply / Reply All chosen from a message's dropdown: set mode + recipients. */
function ldComposeSet(conv, j, mode, msg) {
  const toEl = conv.querySelector("#ld-compose-to");
  const ccEl = conv.querySelector("#ld-compose-cc");
  const modeEl = conv.querySelector(".ld-compose-mode-note");
  const ours = ldOurAddresses(j, ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === j.row_id));
  const from = (msg.from || "").toLowerCase();
  if (mode === "replyall") {
    // To: the sender. Cc: every other thread participant who is not one of
    // our own mailboxes and not the sender.
    const parts = new Set();
    (j.messages || []).forEach((m) => {
      [m.from, m.to].forEach((a) => {
        const addr = (a || "").trim().toLowerCase();
        if (addr && !ours.has(addr) && addr !== from) parts.add(addr);
      });
    });
    if (toEl) toEl.value = msg.from || "";
    if (ccEl) ccEl.value = [...parts].join(", ");
    const ccRow = conv.querySelector("#ld-compose-ccrow");
    if (ccRow && parts.size) ccRow.hidden = false;
    if (modeEl) modeEl.textContent = "Reply All — to " + (msg.from || "") + " and " + parts.size + " other participant" + (parts.size === 1 ? "" : "s");
  } else {
    if (toEl) toEl.value = msg.from || j.lead;
    if (ccEl) ccEl.value = "";
    if (modeEl) modeEl.textContent = "Reply — to " + (msg.from || j.lead);
  }
  const bodyEl = conv.querySelector("#ld-compose-body");
  if (bodyEl) bodyEl.focus();
}

// Files attached to this reply (row id -> [{name,size,url,token}]). Shared as
// secure links because Instantly's reply API cannot carry attachments.
const LD_ATTACH = {};
const LD_ATT_MAX = 2 * 1024 * 1024 * 1024;   // 2 GB (chunked to R2)
const LD_ATT_SINGLE = 5 * 1024 * 1024;        // one-shot upload ceiling
const LD_ATT_CHUNK = 20 * 1024 * 1024;        // part size

function ldFmtSize(b) {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + " KB";
  return (b / 1024 / 1024).toFixed(1) + " MB";
}

function ldAttachChip(list, conv, j, a) {
  const el = document.createElement("div");
  el.className = "ld-attach" + (a.error ? " ld-attach-err" : "");
  el.innerHTML = '<span class="ld-attach-name">📄 ' + esc(a.name) + "</span>" +
    '<span class="ld-attach-meta">' + esc(a.error ? a.error : ldFmtSize(a.size) + " · secure link") + "</span>" +
    (a.progress !== undefined && a.progress < 100 ? '<span class="ld-attach-bar"><i style="width:' + a.progress + '%"></i></span>' : "") +
    '<button type="button" class="ld-attach-x" title="Remove">✕</button>';
  el.querySelector(".ld-attach-x").addEventListener("click", () => {
    LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id].filter((x) => x !== a);
    el.remove();
  });
  list.appendChild(el);
}

function ldUploadAttachment(conv, j, file) {
  const list = conv.querySelector("#ld-attach-list");
  const rec = { name: file.name, size: file.size, url: "", progress: 0 };
  LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id] || [];
  LD_ATTACH[j.row_id].push(rec);
  const chip = document.createElement("div");
  chip.className = "ld-attach";
  list.appendChild(chip);
  const paint = () => {
    chip.className = "ld-attach" + (rec.error ? " ld-attach-err" : "");
    chip.innerHTML = '<span class="ld-attach-name">📄 ' + esc(rec.name) + "</span>" +
      '<span class="ld-attach-meta">' + (rec.error ? esc(rec.error) : ldFmtSize(rec.size) + " · secure link") + "</span>" +
      (rec.progress < 100 && !rec.error ? '<span class="ld-attach-bar"><i style="width:' + rec.progress + '%"></i></span>' : "") +
      '<button type="button" class="ld-attach-x" title="Remove">✕</button>';
    chip.querySelector(".ld-attach-x").addEventListener("click", () => {
      LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id].filter((x) => x !== rec);
      chip.remove();
    });
  };
  paint();
  if (file.size > LD_ATT_MAX) {
    rec.error = "Too large — max 2 GB";
    LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id].filter((x) => x !== rec);
    paint();
    return;
  }
  if (file.size > LD_ATT_SINGLE) { ldUploadChunked(conv, j, file, rec, paint); return; }
  const fd = new FormData();
  fd.append("file", file);
  fd.append("lead_email", j.lead || "");
  fd.append("row_id", String(j.row_id || ""));
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/leaddashboard/attach");
  xhr.upload.addEventListener("progress", (ev) => {
    if (ev.lengthComputable) { rec.progress = Math.round((ev.loaded / ev.total) * 100); paint(); }
  });
  xhr.onload = () => {
    let r = {};
    try { r = JSON.parse(xhr.responseText || "{}"); } catch (e) { r = {}; }
    if (xhr.status === 200 && r.ok) {
      rec.progress = 100; rec.url = r.url; rec.token = r.token; paint();
    } else {
      rec.error = r.detail || r.error || ("upload failed (" + xhr.status + ")");
      LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id].filter((x) => x !== rec);
      paint();
    }
  };
  xhr.onerror = () => { rec.error = "upload failed"; LD_ATTACH[j.row_id] = LD_ATTACH[j.row_id].filter((x) => x !== rec); paint(); };
  xhr.send(fd);
}

/** Big files (video) go to R2 in parts through the Worker: no single request
 *  carries the whole file, so the Worker body limit never applies. */
async function ldUploadChunked(conv, j, file, rec, paint) {
  const post = (path, body) => fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).then((r) => r.json());
  try {
    const init = await post("/api/leaddashboard/attach/multipart/init", {
      name: file.name, size: file.size, lead_email: j.lead || "", row_id: j.row_id || 0,
    });
    if (!init.ok) { rec.error = init.detail || init.error || "upload failed"; paint(); return; }
    const parts = [];
    const total = Math.ceil(file.size / LD_ATT_CHUNK);
    for (let i = 0; i < total; i++) {
      const chunk = file.slice(i * LD_ATT_CHUNK, Math.min(file.size, (i + 1) * LD_ATT_CHUNK));
      const q = "?key=" + encodeURIComponent(init.key) + "&uploadId=" + encodeURIComponent(init.uploadId) + "&part=" + (i + 1);
      const res = await fetch("/api/leaddashboard/attach/multipart/part" + q, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: chunk,
      });
      const rj = await res.json().catch(() => ({}));
      if (!res.ok || !rj.ok) {
        rec.error = rj.detail || rj.error || ("part " + (i + 1) + " failed");
        paint();
        post("/api/leaddashboard/attach/multipart/abort", { key: init.key, uploadId: init.uploadId }).catch(() => {});
        return;
      }
      parts.push({ partNumber: rj.partNumber, etag: rj.etag });
      rec.progress = Math.round(((i + 1) / total) * 100);
      paint();
    }
    const done = await post("/api/leaddashboard/attach/multipart/complete", {
      key: init.key, uploadId: init.uploadId, name: file.name, size: file.size,
      parts, lead_email: j.lead || "", row_id: j.row_id || 0,
    });
    if (!done.ok) { rec.error = done.detail || done.error || "upload failed"; paint(); return; }
    rec.progress = 100; rec.url = done.url; rec.token = done.token; paint();
  } catch (err) {
    rec.error = "upload failed: " + String(err).slice(0, 60);
    paint();
  }
}

/** Schedule Send (2026-12-01): queue the composed reply for a local time.
 *  Nothing here sends — the Worker cron does, through the same pipeline. */
function ldSchedLocalInput(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
}
function ldSchedHuman(iso) {
  try { return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  catch (e) { return iso; }
}
function ldSchedQuick(kind) {
  const now = new Date();
  if (kind === "tomorrow9" || kind === "monday9") {
    const d = new Date(now);
    d.setDate(d.getDate() + (kind === "tomorrow9" ? 1 : ((8 - d.getDay()) % 7 || 7)));
    d.setHours(9, 0, 0, 0);
    return d;
  }
  return new Date(now.getTime() + Number(kind) * 60000);
}
function ldSchedPaintPreview(conv) {
  const inp = conv.querySelector("#ld-sched-when");
  const out = conv.querySelector("#ld-sched-preview");
  if (!inp || !out) return;
  if (!inp.value) { out.textContent = ""; return; }
  const d = new Date(inp.value);
  if (isNaN(d.getTime())) { out.textContent = "Pick a valid date and time."; return; }
  const past = d.getTime() < Date.now() - 60000;
  out.textContent = (past ? "⚠ That time has passed — " : "Sends ") + ldSchedHuman(d.toISOString());
}
async function ldSchedLoad(conv, j) {
  const chip = conv.querySelector("#ld-sched-chip");
  if (!chip || !j || !j.row_id) return;
  try {
    const res = await fetch("/api/leaddashboard/schedule?row_id=" + encodeURIComponent(j.row_id));
    const d = await res.json();
    const item = (d.items || [])[0];
    if (!item) { chip.hidden = true; chip.innerHTML = ""; return; }
    chip.hidden = false;
    chip.innerHTML = '<span class="ld-sched-dot">⏱</span> Scheduled for <b>' + esc(ldSchedHuman(item.scheduled_at)) + "</b>" +
      '<button type="button" class="btn btn-sm" id="ld-sched-edit">Edit</button>' +
      '<button type="button" class="btn btn-sm" id="ld-sched-drop">Cancel</button>';
    const edit = chip.querySelector("#ld-sched-edit");
    const drop = chip.querySelector("#ld-sched-drop");
    if (edit) edit.addEventListener("click", () => {
      const panel = conv.querySelector("#ld-sched-panel");
      const inp = conv.querySelector("#ld-sched-when");
      if (panel) panel.hidden = false;
      if (inp) { inp.value = ldSchedLocalInput(new Date(item.scheduled_at)); inp.focus(); ldSchedPaintPreview(conv); }
      conv.setAttribute("data-sched-id", String(item.id));
    });
    if (drop) drop.addEventListener("click", async () => {
      drop.disabled = true;
      try {
        const r = await fetch("/api/leaddashboard/schedule/update", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ schedule_id: item.id, action: "cancel" }) });
        const rj = await r.json();
        if (!r.ok || !rj.ok) throw new Error(rj.error || r.status);
        chip.hidden = true; chip.innerHTML = "";
        ldToast("Scheduled reply cancelled.", false);
      } catch (e) { drop.disabled = false; ldToast("Could not cancel: " + (e.message || e), true); }
    });
  } catch (e) { /* the chip is optional */ }
}
function ldBindSchedule(conv, j) {
  const toggle = conv.querySelector("#ld-compose-sched-toggle");
  const panel = conv.querySelector("#ld-sched-panel");
  const when = conv.querySelector("#ld-sched-when");
  const confirm = conv.querySelector("#ld-sched-confirm");
  const cancel = conv.querySelector("#ld-sched-cancel");
  if (!toggle || !panel) return;
  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden && when && !when.value) {
      when.value = ldSchedLocalInput(ldSchedQuick("180"));
      ldSchedPaintPreview(conv);
    }
  });
  panel.querySelectorAll("[data-quick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!when) return;
      when.value = ldSchedLocalInput(ldSchedQuick(btn.getAttribute("data-quick")));
      ldSchedPaintPreview(conv);
    });
  });
  if (when) when.addEventListener("change", () => ldSchedPaintPreview(conv));
  if (cancel) cancel.addEventListener("click", () => { panel.hidden = true; conv.removeAttribute("data-sched-id"); });
  if (confirm) confirm.addEventListener("click", async () => {
    const bodyEl = conv.querySelector("#ld-compose-body");
    const subjEl = conv.querySelector("#ld-compose-subject");
    const ccEl = conv.querySelector("#ld-compose-cc");
    const bccEl = conv.querySelector("#ld-compose-bcc");
    const text = bodyEl ? bodyEl.value.trim() : "";
    // Editing an existing schedule only moves the time — the message is
    // already stored, so an empty composer must not block a reschedule.
    const editing = !!conv.getAttribute("data-sched-id");
    if (!editing && !text) { ldToast("Write a message first.", true); return; }
    if (!when || !when.value) { ldToast("Pick a date and time.", true); return; }
    const at = new Date(when.value);
    if (isNaN(at.getTime())) { ldToast("That date and time is not valid.", true); return; }
    if (at.getTime() < Date.now() - 60000) { ldToast("That time has already passed.", true); return; }
    const schedId = conv.getAttribute("data-sched-id");
    confirm.disabled = true;
    try {
      const res = schedId
        ? await fetch("/api/leaddashboard/schedule/update", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ schedule_id: Number(schedId), action: "reschedule", scheduled_at: at.toISOString() }) })
        : await fetch("/api/leaddashboard/schedule", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: j.row_id, from: (conv.querySelector('#ld-compose-from') || {}).value || '', subject: subjEl ? subjEl.value.trim() : "", body_text: text,
              cc: ccEl ? ccEl.value.trim() : "", bcc: bccEl ? bccEl.value.trim() : "", scheduled_at: at.toISOString() }) });
      const rj = await res.json();
      if (!res.ok || !rj.ok) throw new Error(rj.detail || rj.error || res.status);
      panel.hidden = true;
      conv.removeAttribute("data-sched-id");
      ldToast("Scheduled for " + ldSchedHuman(at.toISOString()) + " — it will send from this conversation's mailbox.", false);
      ldSchedLoad(conv, j);
    } catch (e) {
      ldToast("Could not schedule: " + (e.message || e), true);
    } finally { confirm.disabled = false; }
  });
  ldSchedLoad(conv, j);
}

async function ldComposeSend(conv, j) {
  const val = (sel) => { const el = conv.querySelector(sel); return el ? el.value.trim() : ""; };
  const to = val("#ld-compose-to");
  const cc = val("#ld-compose-cc");
  const bcc = val("#ld-compose-bcc");
  const subject = val("#ld-compose-subject");
  const text = val("#ld-compose-body");
  const status = conv.querySelector("#ld-compose-status");
  const send = conv.querySelector("#ld-compose-send");
  if (!ldCanWrite()) { ldToast(ldReadOnlyNote(), true); return; }
  const bad = [to, cc, bcc].flatMap((v) => v ? v.split(/[,;\s]+/) : []).filter((a) => a && !LD_EMAIL_RE.test(a));
  if (bad.length) { ldToast("Invalid email address" + (bad.length > 1 ? "es" : "") + ": " + bad.join(", "), true); return; }
  // The sender must be explicit when the lead's own mailbox is unavailable —
  // never fall back to a disconnected mailbox on the server.
  if (!val("#ld-compose-from")) {
    ldToast("Choose a sender mailbox first — the original one is not available.", true);
    const srch = conv.querySelector("#ld-from-search");
    if (srch) srch.focus();
    return;
  }
  if (!to) { ldToast("Add a recipient in To.", true); return; }
  if (!text) { ldToast("Write a message first.", true); return; }
  if (send) send.disabled = true; // one send per click — the server dedupes for 30 min too
  if (status) status.textContent = "Sending…";
  const tClick = Date.now();
  try {
    const files = (LD_ATTACH[j.row_id] || []).filter((a) => a.url);
    let outText = text;
    const draftId = ldDraftHeldId(j.row_id);
    if (files.length) {
      outText += "\n\n---\n📎 Shared as secure download links (not email attachments):\n" +
        files.map((a) => "• " + a.name + " (" + ldFmtSize(a.size) + ") — " + a.url).join("\n");
    }
    const res = await fetch("/api/leaddashboard/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: j.row_id, subject, body_text: outText, ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}), ...(draftId ? { draft_id: draftId } : {}), ...(ldComposeSend._ack && ldComposeSend._ack.id === j.row_id ? { ack_warning: true } : {}) }),
    });
    const rj = await res.json();
    if (res.ok && rj.sent) {
      LD_ATTACH[j.row_id] = [];
      const tSaved = Date.now();
      if (draftId) ldDraftMarkSent(j.row_id, draftId, outText);
      ldApplySent(j.row_id, rj, { subject, text, ts: rj.sent_at || new Date().toISOString() });
      if (status) status.textContent = "";
      const tMs = rj.timings && rj.timings.total ? rj.timings.total : null;
      console.log("[ld-send] click->indicator " + 0 + "ms | server " + (tSaved - tClick) + "ms" +
        (tMs !== null ? " (pipeline " + tMs + "ms)" : "") + " | painted " + (Date.now() - tClick) + "ms");
      ldToast("Reply sent in " + ((tSaved - tClick) / 1000).toFixed(1) + "s — the conversation is updated.", false);
    } else {
      if (send) send.disabled = false;
      if (status) status.textContent = "";
      const FRIENDLY = {
        no_mailbox: "Could not determine which mailbox received this email.",
        instantly_not_configured: "Instantly is not configured for this workspace.",
        invalid_json: "The reply could not be processed — try again.",
      };
      if (rj.error === "mailbox_auth_failed") {
        const used = rj.mailbox || fromVal || "this mailbox";
        const picked = rj.selected_sender || fromVal || used;
        const same = String(used).toLowerCase() === String(picked).toLowerCase();
        ldToast("Mailbox authentication failed for " + used + "." +
          (same ? "" : " (You selected " + picked + " — Outbound Deck sent via " + used + ".)") +
          " Please reconnect this account before sending — your draft is safe.", true);
        const note = conv.querySelector("#ld-compose-status");
        if (note) note.textContent = "Not sent — reconnect " + used + " in Instantly, then retry.";
        const sendBtn = conv.querySelector("#ld-compose-send");
        if (sendBtn) { sendBtn.disabled = false; }
        return;
      }
      const why = rj.instruction || rj.detail || FRIENDLY[rj.error] || rj.error || ("send failed (" + res.status + ")");
      // Draft guards are advisory for a person typing: show what tripped and
      // offer an explicit "Send anyway" that re-posts with ack_warning.
      const guardRefusal = rj && rj.allow === false && rj.action && rj.action !== "send";
      if (guardRefusal && status) {
        status.innerHTML = "⚠ " + esc(why) + ' <button type="button" class="btn btn-sm" id="ld-send-anyway">Send anyway</button>';
        const anyway = status.querySelector("#ld-send-anyway");
        if (anyway) {
          ldComposeSend._ack = { id: j.row_id };
          anyway.addEventListener("click", () => { status.textContent = ""; ldComposeSend(conv, j); });
        }
        return;
      }
      ldToast("Not sent: " + why, true);
    }
  } catch (err) {
    if (send) send.disabled = false;
    if (status) status.textContent = "";
    ldToast("Not sent: " + String(err).slice(0, 120), true);
  }
}

/** CSP forbids inline handlers (script-src 'self'), so every control here is
 *  wired with addEventListener after each render — the same rule the other
 *  screens follow. */
function ldBind() {
  const root = $("#ld-root");
  if (!root) return;
  // Bind exactly once per #ld-root element. ldRender() rebuilds the root's
  // children on every save/filter/pager action; re-adding these listeners on
  // each pass stacked duplicates, so one click ran the row toggle twice
  // (open, then instantly close) and the next lead appeared unclickable until
  // the page was reloaded. A WeakSet keeps the guard per element.
  const bound = ldBind._bound || (ldBind._bound = new WeakSet());
  if (bound.has(root)) { ldRefreshStaticBits(root); return; }
  bound.add(root);
  for (const id of ["ld-ws", "ld-state", "ld-draft", "ld-from", "ld-to"]) {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", ldFilterChanged);
  }
  const typeSel = document.getElementById("ld-type");
  if (typeSel) typeSel.addEventListener("change", ldFilterChanged);
  const q = document.getElementById("ld-q");
  if (q) q.addEventListener("keydown", (ev) => { if (ev.key === "Enter") ldFilterChanged(); });
  const apply = document.getElementById("ld-apply");
  if (apply) apply.addEventListener("click", ldFilterChanged);
  root.querySelectorAll(".ld-rng").forEach((b) => {
    b.addEventListener("click", () => ldApplyRange(b.getAttribute("data-range")));
  });
  const pdAll = document.getElementById("ld-pd-refresh-all");
  if (pdAll) pdAll.addEventListener("click", () => {
    const ids = ((ldUi.data && ldUi.data.rows) || []).map((r) => r.id);
    ldPdSync(ids, false);
  });
  const prev = document.getElementById("ld-prev");
  if (prev) prev.addEventListener("click", () => ldPage(-1));
  const next = document.getElementById("ld-next");
  if (next) next.addEventListener("click", () => ldPage(1));
  root.addEventListener("click", (ev) => {
    const pbtn = ev.target.closest && ev.target.closest(".ld-pdbtn");
    if (pbtn) { ldPdPopover(pbtn); return; }
    const ropt = ev.target.closest && ev.target.closest(".ld-replyopt");
    if (ropt) {
      const wrap = ropt.closest(".ld-replywrap");
      const menu = wrap && wrap.querySelector(".ld-replymenu");
      if (menu) menu.hidden = true;
      const conv = ropt.closest(".ld-conv");
      const rid = conv ? Number(conv.getAttribute("data-row-id")) : 0;
      const j = LD_THREAD_CACHE[rid];
      const idx = Number(ropt.getAttribute("data-msg-index"));
      const msg = j && j.messages ? j.messages[idx] : null;
      if (conv && j && msg) ldComposeSet(conv, j, ropt.getAttribute("data-mode"), msg);
      // Replying to a specific message opens the composer as well.
      const cw = conv && conv.querySelector(".ld-compose-wrap");
      if (cw) {
        cw.hidden = false;
        const ob = conv.querySelector(".ld-reply-open"); if (ob) ob.hidden = true;
        ldFitSide();
        const bd = cw.querySelector("#ld-compose-body"); if (bd) bd.focus();
      }
      return;
    }
    if (ev.target.closest && ev.target.closest("#ld-refresh")) { ev.preventDefault(); ldRefresh(); return; }
    const openReply = ev.target.closest && ev.target.closest(".ld-open-reply");
    if (openReply) {
      ev.preventDefault();
      const wrap = openReply.closest(".ld-conv") && openReply.closest(".ld-conv").querySelector(".ld-compose-wrap");
      if (wrap) {
        wrap.hidden = false;
        const openBtn = wrap.parentElement.querySelector(".ld-reply-open");
        if (openBtn) openBtn.hidden = true;
        ldFitSide();
        const body = wrap.querySelector("#ld-compose-body");
        if (body) body.focus();
      }
      return;
    }
    const closeReply = ev.target.closest && ev.target.closest(".ld-compose-close");
    if (closeReply) {
      ev.preventDefault();
      const conv = closeReply.closest(".ld-conv");
      const wrap = conv && conv.querySelector(".ld-compose-wrap");
      if (wrap) { wrap.hidden = true; const openBtn = conv.querySelector(".ld-reply-open"); if (openBtn) openBtn.hidden = false; ldFitSide(); }
      return;
    }
    const rs = ev.target.closest && ev.target.closest(".ld-resync");
    if (rs) {
      ev.preventDefault();
      ldResyncAll(rs);
      return;
    }
    const older = ev.target.closest && ev.target.closest(".ld-load-older");
    if (older) {
      ev.preventDefault();
      const rid = Number(older.getAttribute("data-id"));
      older.disabled = true; older.textContent = "Loading…";
      fetch("/api/leaddashboard/thread?id=" + rid + "&limit=500")
        .then((r) => r.json())
        .then((full) => {
          if (!full || !full.ok) throw new Error(full && (full.error || full.fetch_error));
          LD_THREAD_CACHE[String(rid)] = full;
          ldThreadCachePut(String(rid), full);
          const live = document.getElementById("ld-side");
          const t = live ? live.querySelector(".ld-side-body") : null;
          if (t && Number(LD_SELECTED) === rid) ldRenderThread(t, full);
        })
        .catch((e) => ldToast("Could not load earlier messages: " + e, true));
      return;
    }
    const rbtn = ev.target.closest && ev.target.closest(".ld-reply");
    if (rbtn) {
      // the dropdown trigger: toggle its menu
      const menu = rbtn.parentElement && rbtn.parentElement.querySelector(".ld-replymenu");
      if (menu) menu.hidden = !menu.hidden;
      return;
    }
    const btn = ev.target.closest && ev.target.closest(".ld-toggle");
    if (btn) { ldToggle(btn); return; }
    // Anywhere on a lead row opens the conversation — except the controls
    // inside it (the Response Type dropdown must not toggle the thread).
    const row = ev.target.closest && ev.target.closest("tr.ld-row");
    if (row && !ev.target.closest(".ld-typesel") && !ev.target.closest("a, button, select")) {
      const tbtn = row.querySelector(".ld-toggle");
      if (tbtn) ldToggle(tbtn);
      return;
    }
    const tagTile = ev.target.closest && ev.target.closest("[data-tag-kpi]");
    if (tagTile) { ldTagKpiFilter(tagTile.getAttribute("data-tag-kpi")); return; }
    const tile = ev.target.closest && ev.target.closest(".ld-kpi-click");
    if (tile) ldKpiFilter(tile.getAttribute("data-kpi"));
  });
  root.addEventListener("change", (ev) => {
    const tsel = ev.target.closest && ev.target.closest(".ld-tagsel");
    if (tsel) { ldSetTag(tsel); return; }
    const sel = ev.target.closest && ev.target.closest(".ld-typesel");
    if (sel) { ldSetType(sel); return; }
    const stsel = ev.target.closest && ev.target.closest(".ld-statesel");
    if (stsel) ldSetState(stsel);
  });
  root.addEventListener("click", (ev) => {
    const th = ev.target.closest && ev.target.closest(".ld-sortable");
    if (!th) return;
    const key = th.getAttribute("data-sort");
    const dir = ldUi.sort && ldUi.sort.key === key && ldUi.sort.dir === "desc" ? "asc" : "desc";
    ldUi.sort = { key, dir };
    const rows = (ldUi.data && ldUi.data.rows) || [];
    rows.sort((a, b) => {
      let va; let vb;
      if (key === "pd") {
        const rank = (row) => {
          const st = LD_PD.byEmail[(row.lead_email || "").toLowerCase()] || null;
          if (!st) return 5;
          if (st.state === "error") return 6;
          if (st.deal_status === "open") return 0;
          if (st.deal_status === "won") return 1;
          if (st.deal_status === "lost") return 2;
          if (st.state === "no_deal" || st.lead_status) return 3;
          return 4; // not found
        };
        va = rank(a); vb = rank(b);
      }
      else if (key === "tag") { const o = { positive: 0, neutral: 1, negative: 2 }; va = o[a.tag] ?? 1; vb = o[b.tag] ?? 1; }
      else if (key === "state") { va = ldStateLabel(ldStateOf(a)); vb = ldStateLabel(ldStateOf(b)); }
      else if (key === "waiting") { va = ldWaitingMin(a); vb = ldWaitingMin(b); }
      else { va = a[key]; vb = b[key]; }
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === "number" && typeof vb === "number") return dir === "asc" ? va - vb : vb - va;
      return dir === "asc" ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
    });
    const body = document.querySelector("#ld-root .ld-table tbody");
    if (body) body.innerHTML = rows.map(ldRowHtml).join("");
    const head = document.querySelector("#ld-root .ld-table thead tr");
    if (head) {
      head.querySelectorAll("th.ld-sortable").forEach((x) => {
        const k = x.getAttribute("data-sort");
        x.innerHTML = x.innerHTML.replace(/ [▲▼]$/, "") + (k === key ? (dir === "asc" ? " ▲" : " ▼") : "");
      });
    }
  });
}

function ldRender() {
  const data = ldUi.data;
  const root = $("#ld-root");
  if (!root) return;
  if (!data) {
    root.innerHTML = '<div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div>';
    return;
  }
  root.innerHTML =
    '<div class="panel ld3">' +
      '<div class="ld3-hero">' +
        '<div class="ld3-top">' +
          '<div class="ld3-title"><h2>Lead Responses</h2>' +
          '<span class="ld-sub">Every inbound reply Outbound Deck recorded, with the team&#39;s answer — live over the reply-SLA ledger.</span></div>' +
          '<div id="ld-audit-line" class="ld-audit-line"></div>' +
        '</div>' +
        ldKpisHtml(data.kpis) + ldFiltersHtml() +
      '</div>' +
      '<div class="ld3-body">' + ldTableHtml(data.rows) + ldPagerHtml(data) + '</div>' +
    '</div>';
  ldBuildSplit();
  ldBind();
  ldPdLoad();
  ldDraftPollArm();
  ldAuditLine();
}

/** Last daily audit (cron 14:00 UTC): date, reviewed, corrections — one line
 *  under the header. Read-only; silent when there is no run yet. */
let LD_AUDIT_CACHE = null;
async function ldAuditLine() {
  const el = document.getElementById("ld-audit-line");
  if (!el) return;
  try {
    if (!LD_AUDIT_CACHE) {
      const r = await fetch("/api/leaddashboard/audit");
      if (!r.ok) return;
      LD_AUDIT_CACHE = (await r.json()).report || null;
    }
    const a = LD_AUDIT_CACHE;
    if (!a) { el.textContent = "Daily audit: no run recorded yet"; return; }
    el.textContent = "Daily audit " + String(a.run_at || "").slice(0, 10) +
      " — reviewed " + a.reviewed +
      " · corrected TAG " + (a.corrected_tag || 0) +
      " · states " + (a.corrected_state || 0) +
      " · non-lead excluded " + (a.non_lead_excluded || 0) +
      " · manual review " + (a.manual_review || 0);
  } catch (_) { /* the line is optional */ }
}

/** Measure the conversation pane and decide the layout from it, not from a
 *  fixed breakpoint: side-by-side when there is room for a readable thread AND
 *  the full composer, otherwise the thread takes the whole width. Recomputed
 *  whenever the pane opens or the window resizes (zoom included). */
function ldFitSide() {
  const main = document.querySelector("#ld-root .ld-main");
  const side = document.getElementById("ld-side");
  if (!main || !side || side.hidden) { if (main) main.classList.remove("compact", "composing"); return; }
  // While the reply box is open it is the task: the numbers and filters step
  // aside on laptop heights (CSS), so the composer and Send fit on screen.
  // Measured from the unstacked layout, so the result never depends on the last one.
  const wrap = side.querySelector(".ld-compose-wrap");
  main.classList.toggle("composing", !!wrap && !wrap.hidden);
  main.classList.remove("compact", "short-pane");
  // Measure from a CLEAN composer: the height ldDraftFit set last time is not
  // part of the layout, and measuring it made growing the window (1366x768 ->
  // 1440x900 with a held draft) push Send below the fold until the row was
  // reopened (QA E2E-LD-SMOKE-001 finding o).
  const body0 = side.querySelector("#ld-compose-body");
  if (body0 && body0.style) body0.style.height = "";
  const h = side.getBoundingClientRect().height;
  const w = side.getBoundingClientRect().width;
  // STACK ONLY WHEN THE WINDOW IS NARROW. Height alone used to switch to a
  // full-width thread that HID the table, so on a 1440x900 or 1366x768 laptop
  // the list vanished as soon as a conversation opened and the next lead could
  // not be clicked without reloading. The pane keeps the table visible now;
  // short panes get a trimmed composer instead (.short-pane, CSS).
  // Side-by-side needs a pane tall enough for head + thread + composer
  // (~470px). Anything less — a 768px-tall laptop leaves ~315px — stacks the
  // panes instead: the table keeps 42% at the top and the conversation gets
  // 58% below it, which is the only way the composer stays on screen.
  const narrow = window.innerWidth < 1200;
  const tooShort = h > 0 && h < 620;
  main.classList.toggle("compact", narrow || tooShort);
  main.classList.toggle("short-pane", !(narrow || tooShort) && h > 0 && h < 660);
  if (main.classList.contains("compact")) main.classList.remove("short-pane");
  const conv = side.querySelector(".ld-conv.ad-held");
  if (conv) ldDraftFit(conv);
}

/** Table left, conversation pane right. Built on every render; the pane stays
 *  hidden (table full width) until a lead is selected. */
function ldBuildSplit() {
  const panel = document.querySelector("#ld-root .panel");
  if (!panel) return;
  const scroll = panel.querySelector(".ld-scroll");
  if (!scroll || (scroll.parentElement && scroll.parentElement.classList.contains("ld-main"))) return;
  const main = document.createElement("div");
  main.className = "ld-main" + (LD_SELECTED ? " split" : "");
  scroll.replaceWith(main);
  main.appendChild(scroll);
  const aside = document.createElement("aside");
  aside.id = "ld-side";
  aside.hidden = !LD_SELECTED;
  aside.innerHTML = '<div class="ld-side-head">' +
    '<button type="button" id="ld-side-back" class="btn btn-sm" title="Back to the list (Esc)">← List</button>' +
    '<b>Conversation</b>' +
    '<span id="ld-side-lead" class="ld-none"></span>' +
    '<span id="ld-side-mailbox" class="ld-side-mailbox" title="The mailbox this conversation was sent from"></span>' +
    '<span id="ld-side-tag" class="ld-side-tag"></span>' +
    '<button type="button" id="ld-side-close" class="btn btn-sm" title="Close (Esc)">✕</button></div>' +
    '<div class="ld-side-body"></div>';
  main.appendChild(aside);
  // A rebuild (filter change, save that re-renders, page nav) must not leave a
  // blank pane behind: restore the conversation the person was reading.
  const stillThere = LD_SELECTED && ((ldUi.data && ldUi.data.rows) || []).some((r) => r.id === Number(LD_SELECTED));
  if (LD_SELECTED && !stillThere && LD_PINNED !== Number(LD_SELECTED)) LD_SELECTED = null;
  if (LD_SELECTED) {
    ldPaintSideTag();
    const row = ((ldUi.data && ldUi.data.rows) || []).find((r) => r.id === Number(LD_SELECTED));
    const leadEl = aside.querySelector("#ld-side-lead");
    if (leadEl && row) leadEl.textContent = row.lead_email || "";
    const bodyEl = aside.querySelector(".ld-side-body");
    aside.hidden = false;
    main.classList.add("split");
    const sel = String(LD_SELECTED);
    if (bodyEl && LD_THREAD_CACHE[sel]) { ldPaintProspect(LD_THREAD_CACHE[sel]); ldPaintMailbox(LD_THREAD_CACHE[sel]); ldRenderThread(bodyEl, LD_THREAD_CACHE[sel]); }
    else ldLoadThread(Number(LD_SELECTED));   // fetch/in-flight: re-attach to the new pane
    const activeRow = document.querySelector('tr.ld-row .ld-toggle[data-id="' + sel + '"]');
    if (activeRow) { const tr = activeRow.closest("tr.ld-row"); if (tr) tr.classList.add("ld-active"); }
  }
  ldFitSide();
  window.removeEventListener("resize", ldFitSide);
  window.addEventListener("resize", ldFitSide);
  const closeBtn = aside.querySelector("#ld-side-close");
  if (closeBtn) closeBtn.addEventListener("click", ldCloseSide);
  const backBtn = aside.querySelector("#ld-side-back");
  if (backBtn) backBtn.addEventListener("click", ldCloseSide);
}

async function loadLeadDashboard() {
  const q = new URLSearchParams();
  if (ldUi.workspace) q.set("workspace", ldUi.workspace);
  if (ldUi.state) q.set("state", ldUi.state);
  if (ldUi.from) q.set("from", ldUi.from);
  if (ldUi.to) q.set("to", ldUi.to);
  if (ldUi.q) q.set("q", ldUi.q);
  if (ldUi.type) q.set("type", ldUi.type);
  if (ldUi.tag) q.set("tag", ldUi.tag);
  if (ldUi.draft) q.set("draft", ldUi.draft);
  if (ldUi.range) q.set("range", ldUi.range);
  if (ldUi.offset) q.set("offset", String(ldUi.offset));
  const seq = ++ldUi.seq;
  try {
    const r = await fetch("/api/leaddashboard?" + q.toString());
    if (r.status === 401) { document.getElementById("login").style.display = "block"; return; }
    if (r.status === 403) { viewForbidden("Lead Dashboard", SDROPS_WHY); return; }
    const j = await r.json();
    if (seq !== ldUi.seq) return; // a newer request already painted
    ldUi.data = j;
    window.__ldTypes = j.types || window.__ldTypes || [];
    ldRender();
  } catch (err) {
    const root = $("#ld-root");
    if (root) root.innerHTML = '<div class="notice notice-warn">Could not load the Lead Dashboard: ' + esc(String(err).slice(0, 120)) + "</div>";
  }
}

/** Pager: the API pages at 200 rows; this walks the full filtered set. */
function ldPagerHtml(data) {
  const total = data.total || 0;
  const limit = data.limit || 200;
  const offset = data.offset || 0;
  if (!total) return "";
  const from = offset + 1;
  const to = Math.min(offset + limit, total);
  const pages = Math.ceil(total / limit);
  const page = Math.floor(offset / limit) + 1;
  return '<div class="ld-pager">' +
    '<button type="button" class="btn btn-sm" id="ld-prev"' + (offset <= 0 ? " disabled" : "") + '>&#8249; Prev</button>' +
    '<span class="ld-pager-info">Showing ' + from + "&ndash;" + to + " of " + total.toLocaleString() +
    " &middot; page " + page + " / " + pages + "</span>" +
    '<button type="button" class="btn btn-sm" id="ld-next"' + (to >= total ? " disabled" : "") + '>Next &#8250;</button>' +
    "</div>";
}

function ldPage(delta) {
  const limit = (ldUi.data && ldUi.data.limit) || 200;
  ldUi.offset = Math.max(0, ldUi.offset + delta * limit);
  ldUi.data = null;
  ldNavigate();
  loadLeadDashboard();
}

/** TAG KPI clicked: filter to that tag, click again to clear. Combines with
 *  every other filter (state, type, workspace, dates, search). */
function ldTagKpiFilter(tag) {
  ldUi.tag = ldUi.tag === tag ? "" : tag;
  ldUi.offset = 0;
  ldUi.data = null;
  ldNavigate();
  loadLeadDashboard();
}

/** Local-midnight boundaries for the quick ranges — "today" means the user's
 *  own calendar day, converted to the UTC ISO bounds the API compares. */
function ldRangeBounds(kind) {
  const now = new Date();
  const midnight = (offsetDays) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
    return d;
  };
  if (kind === "today") {
    return { from: midnight(0).toISOString(), to: now.toISOString() };
  }
  if (kind === "yesterday") {
    const start = midnight(-1);
    const end = new Date(midnight(0).getTime() - 1);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  // last 7 calendar days, today included -> 6 days back from local midnight
  return { from: midnight(-6).toISOString(), to: now.toISOString() };
}

function ldApplyRange(kind) {
  // clicking the active range clears it
  if (ldUi.range === kind) {
    ldUi.range = "";
    ldUi.from = "";
    ldUi.to = "";
  } else {
    const b = ldRangeBounds(kind);
    ldUi.range = kind;
    ldUi.from = b.from;
    ldUi.to = b.to;
  }
  ldUi.offset = 0;
  ldUi.data = null;
  ldNavigate();
  loadLeadDashboard();
}

/** Repaint just the KPI tiles from the current data — a save must not rebuild
 *  the table (that would collapse the open conversation and lose scroll). */
function ldRepaintKpis() {
  const wrap = document.querySelector(".dl-tiles");
  if (wrap && ldUi.data) wrap.outerHTML = ldKpisHtml(ldUi.data.kpis);
}

/** Small inline "Saving… / Saved" note next to the filters. */
function ldSaveNote(text, tone) {
  let n = document.getElementById("ld-save-note");
  if (!n) return;
  n.textContent = text || "";
  n.className = "ld-save-note" + (tone ? " ld-save-" + tone : "");
  clearTimeout(ldSaveNote._t);
  if (text) ldSaveNote._t = setTimeout(() => { n.textContent = ""; }, 2500);
}

/** A filter control changed: read the controls back into ldUi, repaint the
 *  URL (so the view is shareable, like /sla?days=7) and reload. */
function ldFilterChanged() {
  ldUi.workspace = ($("#ld-ws") || {}).value || "";
  ldUi.state = ($("#ld-state") || {}).value || "";
  ldUi.type = ($("#ld-type") || {}).value || "";
  ldUi.draft = ($("#ld-draft") || {}).value || "";
  ldUi.from = ($("#ld-from") || {}).value || "";
  ldUi.to = ($("#ld-to") || {}).value || "";
  ldUi.q = ($("#ld-q") || {}).value || "";
  // typing dates by hand means a custom range — drop the quick-range label
  const fEl = $("#ld-from"); const tEl = $("#ld-to");
  const fVal = (fEl || {}).value || ""; const tVal = (tEl || {}).value || "";
  const quick = ldUi.range ? ldRangeBounds(ldUi.range) : null;
  if (ldUi.range && (!quick || fVal !== isoToLocalDate(quick.from) || tVal !== isoToLocalDate(quick.to))) {
    ldUi.range = "";
  }
  ldUi.offset = 0;
  ldUi.data = null;
  // Apply with the same filters leaves the URL as it is, so navigate() does
  // nothing. Mount the view again in that case: without it the cleared
  // ldUi.data stayed null under a table that was still on screen, and nothing
  // that reads the rows worked until a full page reload (the AI Draft badges
  // stopped updating, a sent reply did not mark its row). A fresh mount, not
  // loadLeadDashboard(): ldBind() on the same #ld-root would bind twice.
  const before = window.location.pathname + window.location.search;
  ldNavigate();
  if (window.location.pathname + window.location.search === before) viewLeadDashboard();
}

function viewLeadDashboard() {
  state.mounted = "leaddashboard";
  ldReadQuery();
  renderShell("leaddashboard", '<div id="ld-root"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>');
  // This page uses the full window width (the shared .content column caps at
  // 1440px); the class is removed when another view mounts, so no other page
  // is affected.
  const content = document.querySelector(".content");
  if (content) content.classList.add("ld-wide");
  loadLeadDashboard();
  ldAutoArm();
}

// ── Live list ───────────────────────────────────────────────────────────────
// The SLA reconcile runs in the background every minute (team replies sent in
// Instantly close their row there), so the Overdue count and the conversation
// states move without anybody touching the page. Re-read the current view on a
// timer — but never while a reply is being typed or a send/resync is running,
// so an auto-refresh can never eat a draft or fight a send.
const LD_AUTO_MS = 45000;
let ldAutoTimer = null;
async function ldAutoTick() {
  try {
    if (document.hidden) return;
    if (typeof state === "undefined" || state.mounted !== "leaddashboard") return;
    if (LD_RESYNC_ALL.running) return;
    const body = document.getElementById("ld-compose-body");
    if (body && String(body.value || "").trim()) return;
    const active = document.activeElement;
    if (active && active.closest && active.closest(".ld-conv")) return;
    // An open conversation is re-read from Instantly (silently) so a new team
    // reply or prospect message shows up inside the 45s tick — then the list
    // reloads itself inside ldResync. Otherwise just reload the list.
    if (LD_SELECTED) { await ldResync(LD_SELECTED, null, true); return; }
    loadLeadDashboard();
  } catch (_) { /* the timer must never throw */ }
}
function ldAutoArm() {
  if (ldAutoTimer) return;
  ldAutoTimer = setInterval(ldAutoTick, LD_AUTO_MS);
}


// ── Reply composer (2026-11-28) ─────────────────────────────────────────────
// Opens over the page; sends through /api/leaddashboard/reply, which runs the
// same guarded pipeline as the ingest route (recipient guards, 30-minute
// duplicate dedupe, send pause). On success the row updates in place — no
// refresh; on failure nothing on the record changes.

function ldToast(msg, isErr) {
  let t = document.getElementById("ld-toast");
  if (!t) { t = document.createElement("div"); t.id = "ld-toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.className = "ld-toast" + (isErr ? " ld-toast-err" : "");
  t.hidden = false;
  clearTimeout(ldToast._t);
  ldToast._t = setTimeout(() => { t.hidden = true; }, 6000);
}

let LD_SELECTED = null;
function ldCloseSide() {
  LD_SELECTED = null;
  LD_PINNED = null;
  const main = document.querySelector("#ld-root .ld-main");
  // "compact" goes too: it hides the KPI tiles, so a pane measured while it is
  // still set looks tall, the next open drops the compact composer, and Send
  // falls below the fold on every second open (seen at 1440x900).
  if (main) main.classList.remove("split", "compact");
  const side = document.getElementById("ld-side");
  if (side) { side.hidden = true; const b = side.querySelector(".ld-side-body"); if (b) b.innerHTML = ""; }
  document.querySelectorAll("tr.ld-row.ld-active").forEach((tr) => tr.classList.remove("ld-active"));
}


function ldApplySent(id, j, sentMsg) {
  const rows = (ldUi.data && ldUi.data.rows) || [];
  const row = rows.find((r) => r.id === id);
  if (!row) return;
  const sentAt = j.sent_at || new Date().toISOString();
  const prev = row.state;
  row.state = "answered";
  row.team_agent = j.agent || "you";
  row.team_sent_at = sentAt;
  if (row.received_at) {
    const mins = Math.max(0, Math.round((new Date(sentAt).getTime() - new Date(row.received_at).getTime()) / 60000));
    row.latency_min = mins;
  }
  // Put the sent message straight into the cached thread — waiting for a
  // refetch is what made the reply take seconds to appear (and could 429).
  if (sentMsg && LD_THREAD_CACHE[id]) {
    const th = LD_THREAD_CACHE[id];
    th.messages = (th.messages || []).concat([{
      id: "local-" + Date.now(), direction: "out",
      from: (row.mailbox || ""), to: row.lead_email,
      subject: sentMsg.subject || "", ts: sentAt, campaign_id: "", campaign_name: null,
      body: sentMsg.text || "",
    }]);
  }
  const k = ldUi.data && ldUi.data.kpis;
  if (k) {
    if (prev === "overdue") k.overdue = Math.max(0, (k.overdue || 0) - 1);
    else if (prev === "open") k.awaiting = Math.max(0, (k.awaiting || 0) - 1);
    k.responded = (k.responded || 0) + 1;
  }
  // Patch the one row in place: no table rebuild, no scroll jump, the
  // conversation panel and its composer stay exactly where they are.
  ldPatchRow(row);
  ldRepaintKpis();
  const sideBody = LD_SELECTED === id ? document.querySelector("#ld-side .ld-side-body") : null;
  if (sideBody && LD_THREAD_CACHE[id]) ldRenderThread(sideBody, LD_THREAD_CACHE[id]);
}

/** Re-render ONE row's cells, leaving its detail row (the conversation) alone. */
function ldPatchRow(row) {
  const btn = document.querySelector('tr.ld-row .ld-toggle[data-id="' + row.id + '"]');
  const tr = btn ? btn.closest("tr.ld-row") : null;
  if (!tr) return;
  const tmp = document.createElement("tbody");
  tmp.innerHTML = ldRowHtml(row);
  const fresh = tmp.querySelector("tr.ld-row");
  if (!fresh) return;
  tr.replaceWith(fresh);
}

// ── Pipedrive status (read-only cache, 2026-11-28) ─────────────────────────
// The API caches one status per lead email; this paints the badge, opens a
// detail popover, and refreshes on request. Nothing is ever written upstream.

const LD_PD = { byEmail: {}, loading: false, lastSync: null };

function ldPdBadge(st) {
  if (!st) return '<span class="ld-pd ld-pd-pending" title="Not checked yet">…</span>';
  if (st.state === "pending") return '<span class="ld-pd ld-pd-pending">…</span>';
  if (st.state === "not_found") return '<span class="ld-pd ld-pd-notfound" title="No matching person in Pipedrive">Not Found</span>';
  if (st.state === "error") {
    const friendly = st.error === "rate_limited" ? "Rate limited"
      : st.error === "pipedrive_unconfigured" ? "Not configured"
      : "Lookup failed";
    return '<span class="ld-pd ld-pd-error" title="' + esc(st.error || "error") + '">' + friendly + "</span>";
  }
  if (st.deal_status === "won") return '<span class="ld-pd ld-pd-won">Won</span>';
  if (st.deal_status === "lost") return '<span class="ld-pd ld-pd-lost">Lost</span>';
  if (st.deal_status === "open") return '<span class="ld-pd ld-pd-open">Open' + (st.deal_count > 1 ? " +" + (st.deal_count - 1) : "") + "</span>";
  if (st.lead_status) return '<span class="ld-pd ld-pd-lead">' + esc(st.lead_status) + "</span>";
  return '<span class="ld-pd ld-pd-nodeal" title="Person exists, no deal">No Deal</span>';
}

function ldPdCell(r) {
  const email = (r.lead_email || "").toLowerCase();
  const st = LD_PD.byEmail[email] || null;
  return '<button type="button" class="ld-pdbtn" data-email="' + esc(email) + '" title="Pipedrive status — click for details">' + ldPdBadge(st) + "</button>";
}

/** Load cached statuses for the visible rows, then sync the missing ones. */
async function ldPdLoad() {
  const rows = (ldUi.data && ldUi.data.rows) || [];
  if (!rows.length || LD_PD.loading) return;
  const sig = rows.map((r) => r.id).join(",");
  const autoOk = LD_PD.lastAutoSig !== sig && (!LD_PD.lastAutoAt || Date.now() - LD_PD.lastAutoAt > 5 * 60 * 1000);
  LD_PD.loading = true;
  const ids = rows.map((r) => r.id);
  try {
    const res = await fetch("/api/leaddashboard/pd?ids=" + ids.join(","));
    if (res.ok) {
      const j = await res.json();
      if (j.ok) { LD_PD.byEmail = Object.assign({}, LD_PD.byEmail, j.statuses || {}); ldPdRepaint(); }
    }
    // which visible emails are still missing?
    const missing = rows.filter((r) => !LD_PD.byEmail[(r.lead_email || "").toLowerCase()]).map((r) => r.id);
    if (missing.length && autoOk) {
      LD_PD.lastAutoSig = sig;
      LD_PD.lastAutoAt = Date.now();
      await ldPdSync(missing, true);
    }
  } catch (e) { /* status is an enhancement — never break the table */ }
  LD_PD.loading = false;
}

async function ldPdSync(ids, quiet) {
  if (!ids.length) return;
  try {
    const res = await fetch("/api/leaddashboard/pd/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, force: !quiet }),
    });
    if (res.ok) {
      const j = await res.json();
      if (j.ok) {
        LD_PD.byEmail = Object.assign({}, LD_PD.byEmail, j.statuses || {});
        LD_PD.lastSync = new Date();
        ldPdRepaint();
        if (!quiet) {
          if (j.rate_limited) ldToast("Pipedrive is rate-limiting us — refreshed " + (j.refreshed || 0) + ". Try again in a minute.", true);
          else ldToast("Pipedrive status refreshed for " + (j.refreshed || 0) + " lead" + ((j.refreshed || 0) === 1 ? "" : "s") + ".", false);
        }
      }
    }
  } catch (e) { if (!quiet) ldToast("Could not refresh Pipedrive status: " + String(e).slice(0, 100), true); }
}

function ldPdRepaint() {
  document.querySelectorAll(".ld-pdbtn").forEach((btn) => {
    const email = btn.getAttribute("data-email");
    btn.innerHTML = ldPdBadge(LD_PD.byEmail[email] || null);
  });
  const note = document.getElementById("ld-pd-synced");
  if (note) {
    note.textContent = LD_PD.lastSync
      ? "Pipedrive synced " + LD_PD.lastSync.toISOString().slice(11, 16) + " UTC"
      : (Object.keys(LD_PD.byEmail).length ? "Pipedrive: cached" : "");
  }
}

/** Popover with the lead's Pipedrive details + open link + refresh. */
function ldPdPopover(btn) {
  const email = btn.getAttribute("data-email");
  const st = LD_PD.byEmail[email] || null;
  let ov = document.getElementById("ld-pd-pop");
  if (!ov) { ov = document.createElement("div"); ov.id = "ld-pd-pop"; ov.className = "ld-pd-pop"; document.body.appendChild(ov); }
  const base = "https://example-co.pipedrive.com";
  const personLink = st && st.person_id ? base + "/person/" + st.person_id : null;
  const dealLink = st && st.deal_id ? base + "/deal/" + st.deal_id : null;
  const line = (k, v) => v ? '<div class="ld-pd-row"><span>' + k + "</span><b>" + esc(String(v)) + "</b></div>" : "";
  ov.innerHTML =
    '<div class="ld-pd-head">' + esc(email) + "</div>" +
    '<div class="ld-pd-body">' +
    (st ? ldPdBadge(st) : '<span class="ld-pd ld-pd-pending">not checked</span>') +
    line("Person", st && st.person_name) +
    line("Lead status", st && st.lead_status) +
    line("Deal", st && st.deal_title) +
    line("Deal status", st && st.deal_status) +
    line("Deals on person", st ? st.deal_count : null) +
    (st && st.deal_value ? line("Value", st.deal_value) : "") +
    line("Synced", st && st.synced_at ? st.synced_at.slice(0, 16).replace("T", " ") + " UTC" : null) +
    (st && st.error
      ? '<div class="ld-pd-err">' + esc(st.error === "rate_limited"
          ? "Pipedrive rate limit hit — retry in a minute."
          : st.error === "pipedrive_unconfigured" ? "Pipedrive credentials are not configured."
          : "Lookup failed: " + st.error) + "</div>"
      : "") +
    "</div>" +
    '<div class="ld-pd-actions">' +
    (personLink ? '<a class="btn btn-sm" href="' + personLink + '" target="_blank" rel="noopener">Open person ↗</a>' : "") +
    (dealLink ? '<a class="btn btn-sm" href="' + dealLink + '" target="_blank" rel="noopener">Open deal ↗</a>' : "") +
    '<button type="button" class="btn btn-sm" id="ld-pd-refresh">⟳ Refresh</button>' +
    "</div>";
  const r = btn.getBoundingClientRect();
  ov.hidden = false;
  const top = Math.min(r.bottom + 6, window.innerHeight - ov.offsetHeight - 12);
  const left = Math.min(r.left, window.innerWidth - ov.offsetWidth - 12);
  ov.style.top = Math.max(8, top) + "px";
  ov.style.left = Math.max(8, left) + "px";
  const rf = ov.querySelector("#ld-pd-refresh");
  if (rf) rf.addEventListener("click", async () => {
    rf.disabled = true;
    const row = ((ldUi.data && ldUi.data.rows) || []).find((x) => (x.lead_email || "").toLowerCase() === email);
    if (row) await ldPdSync([row.id], false);
    rf.disabled = false;
    ov.hidden = true;
  });
}

// close the popover on any outside click / escape
document.addEventListener("click", (ev) => {
  const ov = document.getElementById("ld-pd-pop");
  if (!ov || ov.hidden) return;
  if (ev.target.closest(".ld-pdbtn") || ev.target.closest("#ld-pd-pop")) return;
  ov.hidden = true;
});
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (LD_SELECTED) { ldCloseSide(); }
  const ov = document.getElementById("ld-pd-pop");
  if (ov) ov.hidden = true;
});

// ── AI reply drafts (2026-12-01) ─────────────────────────────────────────────
// WHY: a JetHatch agent writes a reply draft for each qualifying lead reply.
// This block only SHOWS that draft: the badge in the AI Draft column, the bar
// above the composer, and the text placed in the reply box. The server owns
// every rule (who gets a draft, the guard verdict, attempt and cooldown
// limits, the failure sentence), so nothing here decides anything, and
// nothing here sends: Send stays the one existing button and the one path.
// What this block must protect is the person's own text: a draft never
// replaces something typed without a confirmation.

const LD_DRAFT = {};      // row id -> last GET /api/leaddashboard/draft answer
const LD_DRAFT_BOX = {};  // row id -> { id, text, cleared } the draft the reply box started from
const LD_DRAFT_POLL_MS = 20000;
let ldDraftTimer = null;

const LD_DRAFT_SKIP = {
  negative: "Never drafted: the reply is negative, do-not-contact or automatic.",
  type_not_enabled: "No draft: this response type is not switched on in AI Responder.",
  workspace_not_enabled: "No draft: this workspace is not switched on in AI Responder.",
  off: "No draft: AI reply drafts are switched off.",
};

/** The AI Draft cell of one row, from the server's `ai_draft` summary. */
function ldDraftCell(r) {
  const d = r && r.ai_draft;
  const pill = (cls, label, tip) => '<span class="ad-pill ' + cls + '" title="' + esc(tip) + '">' + label + "</span>";
  if (d && d.status === "queued") return pill("ad-work", "Queued", "Waiting for the JetHatch agent (usually 1 to 3 minutes)");
  if (d && d.status === "drafting") return pill("ad-work", '<span class="ad-spin"></span>Drafting…', "The JetHatch agent is writing (usually 1 to 3 minutes)");
  if (d && d.status === "ready") {
    if (d.used_at) return pill("ad-sent", "Draft sent" + (d.used_edited ? " · edited" : ""), "The reply that was sent started from the AI draft");
    // Answered by hand (or retagged) since the draft was written: nothing is
    // waiting for it any more, so it is not "ready".
    if (d.stale) return pill("ad-none", "Not used", "This reply was answered without the draft, so there is nothing left to send");
    return pill("ad-ready", "✦ Draft ready", "Open the row to review, edit and send");
  }
  if (d && d.status === "refused") return pill("ad-bad", "Refused by guard", "The reply guard refused this draft: open the row to see why");
  if (d && d.status === "failed") return pill("ad-bad", "Draft failed", "No draft came back: open the row to see why");
  return '<span class="ad-none" title="' + esc(LD_DRAFT_SKIP[r && r.ai_draft_skip] || "No AI draft for this reply.") + '">—</span>';
}

function ldDraftTime(iso) {
  const d = new Date(iso || "");
  if (isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + " UTC";
}

const LD_KB_CAT = { pricing: "Pricing", offer: "Offer", objections: "Objection", tone: "Tone", do_not_say: "Do not say", faq: "FAQ" };

/** "Knowledge base used" chips. A deleted entry is a plain chip, not a link;
 *  a link opens in a new tab so a half-written reply is never lost. */
function ldDraftChips(list) {
  if (!list || !list.length) return "";
  return '<div class="ad-kb"><span class="ad-kb-label">Knowledge base used</span>' + list.map((k) => {
    const inner = "<i>" + esc(LD_KB_CAT[k.category] || k.category || "") + "</i>" + esc(k.title || "");
    return k.exists === false
      ? '<span class="ad-chip ad-chip-gone" title="This entry no longer exists">' + inner + "</span>"
      : '<a class="ad-chip" href="/ai-responder?entry=' + encodeURIComponent(k.id) + '" target="_blank" rel="noopener">' + inner + "</a>";
  }).join("") + "</div>";
}

/** Can this person WRITE here? The server needs `edit` on the Lead Dashboard
 *  page for every POST; reading only needs `view`. A Viewer passes every read
 *  test above, so without this the buttons look usable and then refuse with a
 *  raw code. Unknown permissions (first paint, failed /api/users/me) do not
 *  block: the server still refuses. */
const LD_RANK = { none: 0, view: 1, edit: 2, action: 3 };
function ldCanWrite() {
  const st = typeof state !== "undefined" ? state : null;
  if (!st) return true;
  if (st.appRole === "super_admin") return true;
  if (!st.perms || !Object.keys(st.perms).length) return true;
  return (LD_RANK[st.perms.leaddashboard] || 0) >= LD_RANK.edit;
}
function ldReadOnlyNote() {
  return ldCanWrite() ? "" : "Your role can read this dashboard but not send replies or ask for drafts. Ask a Super Admin or Admin for edit access.";
}

function ldDraftBtn(act, label, quiet) {
  // `quiet` was always a style, never a state: it must not disable.
  const off = !ldCanWrite();
  return '<button type="button" class="ad-btn' + (quiet ? " ad-btn-quiet" : "") + '" data-ad="' + act + '"' +
    (off ? ' disabled title="' + esc(ldReadOnlyNote()) + '"' : "") + ">" + label + "</button>";
}

function ldDraftTop(title, meta, acts) {
  return '<div class="ad-bar-top"><b>' + title + '</b><span class="ad-bar-meta">' + esc(meta) + "</span>" +
    (acts ? '<span class="ad-bar-acts">' + acts + "</span>" : "") + "</div>";
}

/** One bar: `head` (title, buttons, the reason) is always in view; `more`
 *  (refused text, knowledge base chips) is the only part that may scroll. */
function ldDraftBar(bad, head, more) {
  return '<div class="ad-bar' + (bad ? " ad-bar-bad" : "") + '"><div class="ad-bar-head">' + head + "</div>" +
    (more ? '<div class="ad-bar-more">' + more + "</div>" : "") + "</div>";
}

/** The draft bar above the composer, from one GET /draft answer. `mode` is
 *  "held" when the ready draft is the text in the reply box, anything else
 *  when it is only on offer. A string builder: no DOM. */
function ldDraftBarHtml(p, mode) {
  if (!p || !p.ok) return "";
  const d = p.draft;
  if (!d) {
    return p.can_draft
      ? ldDraftBar(false, ldDraftTop("AI draft", "none yet for this reply", ldDraftBtn("redraft", "Draft with AI")), "")
      : "";
  }
  const at = ldDraftTime(d.updated_at);
  const n = "attempt " + (Number(d.attempt) || 1);
  if (d.status === "queued" || d.status === "drafting") {
    return ldDraftBar(false, ldDraftTop('<span class="ad-spin"></span>AI draft · ' + (d.status === "queued" ? "Queued" : "Drafting…"),
      n + " · usually 1 to 3 minutes · you can keep writing your own reply", ""), "");
  }
  if (d.status === "ready") {
    if (d.used_at || d.stale) return "";
    const guard = d.guard_state === "unchecked" ? "reply guard not reached, checked again at Send" : "passed the reply guard";
    const meta = "written " + at + " by JetHatch · " + guard + " · " + n;
    return ldDraftBar(false, mode === "held"
      ? ldDraftTop("✦ AI draft", meta, ldDraftBtn("redraft", "↻ Redraft") + ldDraftBtn("clear", "Clear draft", true))
      : ldDraftTop("✦ A draft is ready", meta, ldDraftBtn("use", "Use draft") + ldDraftBtn("redraft", "↻ Redraft", true)),
      ldDraftChips(d.kb_used));
  }
  if (d.status === "refused") {
    const why = String(d.guard_instruction || "").replace(/^Do NOT send this draft\.\s*/, "");
    return ldDraftBar(true,
      ldDraftTop("AI draft refused by the reply guard", at + " · " + n, ldDraftBtn("redraft", "↻ Redraft")) +
      '<div class="ad-why"><b>Why:</b> ' + esc(why || "The reply guard did not allow this draft.") + "</div>",
      '<div class="ad-refused-cap">Refused draft (not placed in the reply box)</div>' +
      '<div class="ad-refused-text">' + esc(d.text || "") + "</div>" +
      ldDraftChips(d.kb_used));
  }
  if (d.status === "failed") {
    return ldDraftBar(true,
      ldDraftTop("AI draft failed", at + " · " + n + (d.max_attempts ? " of " + Number(d.max_attempts) : ""), ldDraftBtn("redraft", "↻ Try again")) +
      '<div class="ad-why"><b>Why:</b> ' + esc(d.error_text || "") + " Nothing was sent to the lead. You can write the reply yourself below.</div>", "");
  }
  return "";
}

const LD_DRAFT_PH_REFUSED = "Write your reply yourself, or click Redraft: the guard’s reason is passed to the agent.";
const LD_DRAFT_SENDNOTE = "Nothing is sent until you click Send. Edit freely first.";

function ldDraftRow(id) {
  return ((ldUi.data && ldUi.data.rows) || []).find((x) => x.id === id) || null;
}

/** The open conversation, when it belongs to this row. */
function ldDraftConv(id) {
  const c = document.querySelector(".ld-conv");
  return c && Number(c.getAttribute("data-row-id")) === id ? c : null;
}

function ldDraftFill(root, id, d) {
  const body = root.querySelector("#ld-compose-body");
  const subj = root.querySelector("#ld-compose-subject");
  if (!body) return;
  body.value = d.text || "";
  // a draft is read from its first line: setting .value leaves the caret at
  // the end, and the next focus() would scroll the box down to it
  body.scrollTop = 0;
  try { body.setSelectionRange(0, 0); } catch (e) { /* not focusable yet */ }
  if (subj && d.subject) subj.value = d.subject;
  LD_DRAFT_BOX[id] = { id: d.id, text: d.text || "" };
}

/** The element that carries "ad-held": the conversation itself, whether the
 *  caller holds it or the box around it. */
function ldDraftHost(root) { return root.querySelector(".ld-conv") || root; }

const LD_DRAFT_BOX_MAX = 280; // px: about 13 lines, the cap in app.css (.ad-held)

/** Size the reply box to the draft it holds. The room comes from the thread
 *  only, down to the thread's own floor (app.css), so the bar, the composer
 *  rows and Send stay where they are. Without a held draft the box goes back
 *  to the stylesheet's size (master's compact composer). */
function ldDraftFit(root) {
  const body = root.querySelector("#ld-compose-body");
  const thread = root.querySelector(".ld-conv-scroll");
  if (!body || !body.style || typeof getComputedStyle !== "function") return;
  body.style.height = "";
  if (!thread || !ldDraftHost(root).classList.contains("ad-held")) return;
  const base = parseFloat(getComputedStyle(body).minHeight) || 0;
  body.style.height = base + "px";
  const spare = thread.getBoundingClientRect().height - (parseFloat(getComputedStyle(thread).minHeight) || 0);
  const want = Math.min(body.scrollHeight + 2, LD_DRAFT_BOX_MAX);
  body.style.height = Math.max(base, Math.min(want, base + Math.floor(spare))) + "px";
  body.scrollTop = 0;
}

/** Paint the bar for the row and, only where it is safe, place a ready draft
 *  in the reply box: the box is empty, or still holds an earlier draft nobody
 *  edited. Typed text is left alone and the draft is offered instead. A
 *  refused or failed draft never reaches the box. */
function ldDraftApply(root, id) {
  const slot = root.querySelector("#ad-slot");
  const body = root.querySelector("#ld-compose-body");
  const p = LD_DRAFT[id];
  if (!slot || !p) return;
  const d = p.draft;
  const row = ldDraftRow(id);
  const held = LD_DRAFT_BOX[id];
  let mode = "";
  let placed = false;
  if (d && d.status === "ready" && !d.used_at && d.text && body) {
    const cur = body.value || "";
    if (held && held.id === d.id) mode = held.cleared ? "offer" : "held";
    else if (!(row && row.state === "answered") && (!cur.trim() || (held && !held.cleared && cur === held.text))) {
      ldDraftFill(root, id, d);
      mode = "held";
      placed = true;
    } else mode = "offer";
  }
  if (body) body.placeholder = d && d.status === "refused" ? LD_DRAFT_PH_REFUSED : LD_COMPOSE_PH;
  const note = root.querySelector(".ld-compose-mode-note");
  if (note && mode === "held" && !note.textContent) { note.textContent = LD_DRAFT_SENDNOTE; note.className = "ld-compose-mode-note ad-sendnote"; }
  if (note && mode !== "held" && note.textContent === LD_DRAFT_SENDNOTE) { note.textContent = ""; note.className = "ld-compose-mode-note"; }
  slot.innerHTML = ldDraftBarHtml(p, mode);
  slot.scrollTop = 0;
  // the taller box belongs to a held draft only; it is sized when the draft is
  // placed (or dropped), not on every poll, so a box the person dragged stays
  const host = ldDraftHost(root);
  const was = host.classList.contains("ad-held");
  if (mode === "held") host.classList.add("ad-held"); else host.classList.remove("ad-held");
  if (placed || was !== (mode === "held")) ldDraftFit(root);
}

/** Called for every freshly built composer (thread or fallback). */
function ldDraftMount(root, j) {
  const id = j.row_id;
  const slot = root.querySelector("#ad-slot");
  if (!slot) return;
  // a fresh composer is empty: the draft it held before has to be placed again
  if (LD_DRAFT_BOX[id] && !LD_DRAFT_BOX[id].cleared) delete LD_DRAFT_BOX[id];
  slot.addEventListener("click", (ev) => {
    const b = ev.target.closest && ev.target.closest("[data-ad]");
    if (!b) return;
    const act = b.getAttribute("data-ad");
    if (act === "redraft") ldDraftRedraft(id);
    else if (act === "clear") ldDraftClear(id);
    else if (act === "use") ldDraftUse(id);
  });
  if (LD_DRAFT[id]) ldDraftApply(root, id);
}

/** Read the row's newest draft. A failure here is silent on purpose: the
 *  conversation and the composer work without a draft. */
async function ldDraftLoad(id) {
  try {
    const res = await fetch("/api/leaddashboard/draft?id=" + encodeURIComponent(id));
    const j = await res.json();
    if (!res.ok || !j || !j.ok) return;
    LD_DRAFT[id] = j;
    const conv = ldDraftConv(id);
    if (conv) ldDraftApply(conv, id);
  } catch (e) { /* drafts are an extra: the reply box stays usable */ }
}

/** Clear draft: client-side only. The draft stays on offer ("Use draft"). */
function ldDraftClear(id) {
  const conv = ldDraftConv(id);
  const body = conv && conv.querySelector("#ld-compose-body");
  if (!conv || !body) return;
  body.value = "";
  const d = LD_DRAFT[id] && LD_DRAFT[id].draft;
  LD_DRAFT_BOX[id] = { id: d ? d.id : 0, text: "", cleared: true };
  ldDraftApply(conv, id);
  body.focus();
}

/** Use draft: asks before replacing anything the person typed. */
function ldDraftUse(id) {
  const conv = ldDraftConv(id);
  const body = conv && conv.querySelector("#ld-compose-body");
  const d = LD_DRAFT[id] && LD_DRAFT[id].draft;
  if (!conv || !body || !d || d.status !== "ready" || !d.text) return;
  if ((body.value || "").trim() && !window.confirm("Replace what is in the reply box with the AI draft?")) return;
  ldDraftFill(conv, id, d);
  ldDraftApply(conv, id);
  ldDraftFit(conv);
}

/** A Redraft refusal in plain words. The codes are the server's (spec 4.5). */
function ldDraftRefusal(j) {
  const s = Math.max(1, Number(j && j.retry_in_s) || 0);
  const text = {
    draft_in_progress: "A draft is already being written for this reply.",
    redraft_cooldown: "Please wait " + s + " second" + (s === 1 ? "" : "s") + " before asking for another draft.",
    attempt_limit: "This reply has reached its limit of AI drafts. Write the reply yourself.",
    ai_responder_off: "AI reply drafts are switched off. An admin can turn them on in AI Responder.",
    not_draftable: "This reply cannot get an AI draft: it is negative, do-not-contact or automatic, or its workspace is not switched on.",
    kb_empty: "There is no active knowledge base entry for this workspace. Add one in AI Responder.",
    daily_cap_reached: "Today’s limit of AI drafts is reached. Write the reply yourself or try again tomorrow.",
    jethatch_unconfigured: "JetHatch is not connected yet, so a draft cannot be written.",
    aidraft_unavailable: "Drafts are not available right now. Try again in a moment.",
    not_found: "This reply is no longer on record.",
    forbidden_page: "Your role can read this dashboard but not ask for drafts. Ask a Super Admin or Admin for edit access.",
    admin_required: "Only a Super Admin or Admin can do that.",
  };
  const code = (j && j.error) || "";
  return Object.prototype.hasOwnProperty.call(text, code) ? text[code] : "The draft could not be requested" + (code ? " (" + code + ")." : ".");
}

/** Redraft / Try again / Draft with AI. Text the person typed stays in the
 *  box: the new draft is offered, never dropped over it. */
async function ldDraftRedraft(id) {
  if (!ldCanWrite()) { ldToast(ldReadOnlyNote(), true); return; }
  const conv = ldDraftConv(id);
  const body = conv && conv.querySelector("#ld-compose-body");
  const held = LD_DRAFT_BOX[id];
  const cur = body ? body.value || "" : "";
  const edited = cur.trim() && !(held && !held.cleared && cur === held.text);
  if (edited && !window.confirm("Ask the agent for a new draft? Your text stays in the reply box; the new draft is offered when it is ready.")) return;
  try {
    const res = await fetch("/api/leaddashboard/draft/redraft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const j = await res.json();
    if (!res.ok || !j.ok || !j.draft) { ldToast(ldDraftRefusal(j), true); return; }
    const view = { id: j.draft.id, status: j.draft.status, attempt: j.draft.attempt, trigger: j.draft.trigger,
      updated_at: new Date().toISOString(), used_at: null, used_edited: null, error: null };
    const row = ldDraftRow(id);
    if (row) { row.ai_draft = view; row.ai_draft_skip = null; ldDraftPatchCell(row); }
    LD_DRAFT[id] = { ok: true, row_id: id, draft: view, can_draft: false };
    const open = ldDraftConv(id);
    if (open) ldDraftApply(open, id);
    ldToast("New AI draft requested: usually 1 to 3 minutes.", false);
    ldDraftPollArm();
  } catch (err) {
    ldToast("The draft could not be requested: " + String(err).slice(0, 120), true);
  }
}

/** Repaint ONE AI Draft cell: no table reload, the open thread stays put. */
function ldDraftPatchCell(row) {
  const td = document.querySelector("#ld-draft-" + row.id);
  if (td) td.innerHTML = ldDraftCell(row);
}

function ldDraftWorking() {
  return ((ldUi.data && ldUi.data.rows) || []).some((r) => r.ai_draft && (r.ai_draft.status === "queued" || r.ai_draft.status === "drafting"));
}

/** Start or stop the 20 s poll: it runs only while this page is mounted, the
 *  tab is visible and at least one visible row is queued or drafting. */
function ldDraftPollArm() {
  if (!ldDraftPollArm.bound && typeof document.addEventListener === "function") {
    ldDraftPollArm.bound = true;
    // back on the tab: one read straight away instead of waiting out the interval
    document.addEventListener("visibilitychange", () => { if (!document.hidden) ldDraftPoll(); else ldDraftPollArm(); });
  }
  const on = state.mounted === "leaddashboard" && !document.hidden && ldDraftWorking();
  if (!on && ldDraftTimer) { clearInterval(ldDraftTimer); ldDraftTimer = null; }
  if (on && !ldDraftTimer) ldDraftTimer = setInterval(ldDraftPoll, LD_DRAFT_POLL_MS);
}

async function ldDraftPoll() {
  if (state.mounted !== "leaddashboard" || document.hidden || !ldDraftWorking()) { ldDraftPollArm(); return; }
  const ids = ldUi.data.rows.map((r) => r.id);
  try {
    const res = await fetch("/api/leaddashboard/drafts?ids=" + ids.join(","));
    const j = await res.json();
    if (res.ok && j && j.ok) ldDraftPollApply(j.drafts || {});
  } catch (e) { /* the next tick reads again */ }
  ldDraftPollArm();
}

/** Apply one poll answer: only the cells whose draft changed are repainted.
 *  A row the server left out has no attempt and is not touched; null clears
 *  a badge. The open row re-reads its draft (the poll never carries text). */
function ldDraftPollApply(drafts) {
  ((ldUi.data && ldUi.data.rows) || []).forEach((row) => {
    const key = String(row.id);
    if (!Object.prototype.hasOwnProperty.call(drafts, key)) return;
    const next = drafts[key] || null;
    const prev = row.ai_draft || null;
    const same = prev && next
      ? prev.id === next.id && prev.status === next.status && prev.used_at === next.used_at && prev.used_edited === next.used_edited
      : !prev && !next;
    if (same) return;
    row.ai_draft = next;
    ldDraftPatchCell(row);
    if (LD_SELECTED === row.id) ldDraftLoad(row.id);
  });
}

/** The draft the reply box started from, sent as `draft_id` with the reply
 *  (also after edits; not after Clear draft). */
function ldDraftHeldId(id) {
  const held = LD_DRAFT_BOX[id];
  return held && !held.cleared && held.id ? held.id : null;
}

/** A reply that started from the draft went out: the badge becomes "Draft
 *  sent" (or "· edited"), with the server's own whitespace-blind comparison. */
function ldDraftMarkSent(id, draftId, sentText) {
  const squash = (t) => String(t || "").replace(/\s+/g, " ").trim();
  const held = LD_DRAFT_BOX[id];
  const edited = !held || squash(sentText) !== squash(held.text);
  const at = new Date().toISOString();
  const row = ldDraftRow(id);
  if (row && row.ai_draft && row.ai_draft.id === draftId) {
    row.ai_draft = { ...row.ai_draft, used_at: at, used_edited: edited };
  }
  const p = LD_DRAFT[id];
  if (p && p.draft && p.draft.id === draftId) { p.draft.used_at = at; p.draft.used_edited = edited; }
  delete LD_DRAFT_BOX[id];
  // Sent rows leave the draft filters at once: a row still listed under
  // "Draft ready" after it was answered reads as work still to do
  // (finding p). All four filters are draft-state dependent.
  const f = ldUi.filters && ldUi.filters.draft;
  if (f) {
    const toggle = document.querySelector('tr.ld-row .ld-toggle[data-id="' + id + '"]');
    const tr = toggle ? toggle.closest("tr.ld-row") : document.querySelector("tr.ld-row.ld-active");
    if (tr && tr.parentNode) {
      tr.parentNode.removeChild(tr);
      const empty = document.querySelector("#ld-root .ld-table tbody");
      if (empty && !empty.querySelector("tr.ld-row")) ldToast("Nothing left in this draft filter.", false);
    }
  }
}
