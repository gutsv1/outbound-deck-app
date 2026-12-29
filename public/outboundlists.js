/* Outbound control center (/outbound, slice 1), part 2: the Block lists and
 * the Campaign board tabs. Painted by public/outbound.js (obBodyHtml) and
 * driven by its delegated listeners through obListsClick / obListsSubmit.
 * Normalization, counts, gates and bounce % all come from the server. The
 * board is read-only: no write action exists in slice 1. Loading this file
 * only declares names. */
"use strict";

const OB_KIND_TEXT = { client: "Client", dnc: "Do not contact" };

function obBlPath(offset) {
  const p = [];
  if (obUi.blKind) p.push("kind=" + encodeURIComponent(obUi.blKind));
  if (obUi.blQ) p.push("q=" + encodeURIComponent(obUi.blQ));
  if (offset) p.push("offset=" + offset);
  return "/api/outbound/blocklist" + (p.length ? "?" + p.join("&") : "");
}

function obBlPasteForm() {
  return '<form class="ob-paste" autocomplete="off"><div class="ob-paste-row">' +
    '<select class="ob-sel" name="kind" aria-label="List"><option value="client">Client list</option><option value="dnc">Do-not-contact list</option></select>' +
    '<input class="ob-input" name="reason" maxlength="200" placeholder="Reason (optional)" aria-label="Reason"></div>' +
    '<textarea class="ob-input ob-textarea" name="values" rows="5" aria-label="Domains or emails" placeholder="Paste domains or emails — one per line, or separated by commas. https://www.acme.com/about becomes acme.com."></textarea>' +
    '<div class="ob-paste-row"><button class="btn-primary ob-bl-add" type="submit">Add to list</button>' +
    '<a class="btn-link ob-export" href="/api/outbound/blocklist/export" target="_blank" rel="noopener">Plain-text export</a></div></form>';
}

function obBlFilters(data) {
  const c = (data && data.counts) || {};
  const opt = (v, label) => '<option value="' + v + '"' + (obUi.blKind === v ? " selected" : "") + ">" + esc(label) + "</option>";
  return '<form class="ob-bl-filter" role="search">' +
    '<select class="ob-sel" name="kind" aria-label="Show">' + opt("", "All lists") + opt("client", "Clients · " + obNum(c.client)) + opt("dnc", "Do not contact · " + obNum(c.dnc)) + "</select>" +
    '<input class="ob-input ob-bl-q" name="q" value="' + esc(obUi.blQ) + '" placeholder="Search domains or emails" aria-label="Search the block list">' +
    '<button class="btn-ghost" type="submit">Search</button></form>';
}

function obBlTable(data) {
  const items = data.items || [];
  if (!items.length) return '<p class="ob-empty">' + (obUi.blQ || obUi.blKind ? "Nothing matches." : "The block lists are empty. Paste values above.") + "</p>";
  const rows = items.map((r) => '<tr data-value="' + esc(r.value) + '"><td class="ob-td-val">' + esc(r.value) + '</td><td><span class="mh-badge ob-k-' + esc(r.kind) + '">' +
    esc(OB_KIND_TEXT[r.kind] || r.kind) + "</span></td><td>" + esc(r.reason || "") + "</td><td>" + esc(r.added_by || "") + "</td><td>" + obDate(r.created_at) +
    '</td><td><button type="button" class="btn-link ob-bl-del" data-id="' + esc(r.id) + '" aria-label="Delete ' + esc(r.value) + '">Delete</button></td></tr>').join("");
  const more = data.total > (data.filters.offset || 0) + items.length;
  return '<div class="mh-table-scroll"><table class="tbl ob-table ob-bl-table"><thead><tr><th>VALUE</th><th>LIST</th><th>REASON</th><th>ADDED BY</th><th>ADDED</th><th></th></tr></thead><tbody>' +
    rows + '</tbody></table></div><p class="mh-pager">Showing ' + obNum((data.filters.offset || 0) + items.length) + " of " + obNum(data.total) +
    (more ? ' · <button type="button" class="btn-link ob-bl-more">Show more</button>' : "") + "</p>";
}

function obBlView(data) {
  const top = obBlPasteForm();
  if (!data) return top + '<div class="panel ob-loading"><p>Loading block lists…</p></div>';
  if (!data.ok) return top + obError(data.error);
  return top + obBlFilters(data) + obBlTable(data);
}

// -- Campaign board (read-only) ------------------------------------------------------

function obGate(g) {
  const lvl = g && ["green", "yellow", "red"].includes(g.level) ? g.level : "waiting";
  return '<span class="mh-badge ob-gate ob-gate-' + lvl + '">' + esc(((g && g.label) || "no sends yet").toUpperCase()) + "</span>";
}

/** Lead quality gate line under a campaign (src/obgate.ts; the host decides the state). */
function obQuality(q) {
  if (!q) return '<tr class="ob-quality"><td></td><td colspan="8"><span class="mh-badge ob-gate ob-gate-waiting">QUALITY GATE: NO REPORT</span></td></tr>';
  const lvl = q.state === "PAUSED-BY-GATE" ? "red" : q.state === "WARN" ? "yellow" : "green";
  return '<tr class="ob-quality" data-gate-state="' + esc(q.state) + '"><td></td><td colspan="8"><span class="mh-badge ob-gate ob-gate-' + lvl + '">' + esc(q.state) + "</span> " +
    "pending " + obNum(q.pending) + " \u00b7 verified " + obPct(q.verified_pct) + " \u00b7 catch-alls " + obNum(q.catchall) +
    " \u00b7 moved to HOLD " + obNum(q.moved_total) + " \u00b7 last sweep " + (q.sweep_age_min == null ? "never" : obNum(q.sweep_age_min) + " min ago") +
    (q.stale ? ' \u00b7 <b class="is-stale">gate report stale</b>' : "") + (q.reason ? ' <span class="ob-quality-why">' + esc(q.reason) + "</span>" : "") + "</td></tr>";
}

function obCampRow(label, list) {
  if (!list || !list.length) return '<tr class="ob-camp-missing"><th scope="row">' + esc(label) + '</th><td colspan="8">No “NEW ·” campaign found</td></tr>';
  return list.map((c) => '<tr data-campaign="' + esc(c.id) + '"><th scope="row">' + esc(label) + '<span class="ob-camp-name">' + esc(c.name) + "</span></th>" +
    '<td><span class="ob-live ' + (c.live ? "is-live" : "") + '">' + esc(c.status_text) + "</span></td>" +
    '<td class="num">' + obNum(c.leads) + '</td><td class="num">' + obNum(c.sent) + '</td><td class="num">' + obNum(c.replies) +
    '</td><td class="num">' + obNum(c.bounced) + '</td><td class="num">' + obPct(c.bounce_pct) + "</td><td>" + obGate(c.gate) + "</td><td>" + obDate(c.launched_at) + "</td></tr>" + obQuality(c.quality)).join("");
}

function obCampCard(b) {
  const t = b.totals || {};
  const hold = b.hold || { leads: 0, campaigns: [] };
  return '<section class="ob-camp mh-card ob-gate-card-' + esc((t.gate && t.gate.level) || "waiting") + '" data-bucket="' + esc(b.bucket) + '">' +
    '<div class="ob-camp-head"><h2 class="ob-bucket-title">' + esc(obBucket(b.bucket)) + "</h2>" + obGate(t.gate) +
    '<span class="ob-camp-meta">Bounce ' + obPct(t.bounce_pct) + " · sent " + obNum(t.sent) + " · replies " + obNum(t.replies) + " · launched " + obDate(b.launched_at) + "</span></div>" +
    '<div class="mh-table-scroll"><table class="tbl ob-table ob-camp-table"><thead><tr><th></th><th>STATUS</th><th>LEADS</th><th>SENT</th><th>REPLIES</th><th>BOUNCED</th><th>BOUNCE %</th><th>GATE</th><th>LAUNCHED</th></tr></thead><tbody>' +
    obCampRow("DM", b.dm) + obCampRow("Generic", b.generic) + "</tbody></table></div>" +
    (b.quality ? '<p class="ob-hold"><b>Catch-all release</b> ' + (b.quality.catchall_release_ok ? "allowed (bucket bounce under 2%)" : "blocked (bucket bounce 2%+ or under 100 sent)") + "</p>" : "") +
    '<p class="ob-hold"><b>HOLD</b> ' + obNum(hold.leads) + " leads waiting" + (hold.campaigns.length ? " in " + hold.campaigns.map((c) => esc(c.name) + " (" + esc(c.status_text) + ")").join(", ") : " · no “HOLD ·” campaign found") + "</p></section>";
}

function obWsLine(states) {
  return '<p class="ob-ws">' + (states || []).map((s) => '<span class="ob-ws-item' + (s.stale ? " is-stale" : "") + '">' + esc(s.workspace) + ": " +
    (s.fetched_at ? "read " + obNum(s.age_min) + " min ago" : "never read") + (s.state !== "ok" ? " · " + esc(s.state) : "") + "</span>").join("") + "</p>";
}

function obCampView(data) {
  if (!data) return '<div class="panel ob-loading"><p>Reading Instantly…</p></div>';
  if (!data.ok) return obError(data.error);
  const g = data.gate || {};
  return '<p class="ob-gate-legend">Read-only, live from Instantly (cached ' + obNum(data.cache_minutes) + " min). Gate: bounce under " + obNum(g.green_below_pct) + "% " + obGate({ level: "green", label: "ready to scale" }) +
    " · " + obNum(g.green_below_pct) + "–" + obNum(g.red_from_pct) + "% " + obGate({ level: "yellow", label: "watch" }) + " · " + obNum(g.red_from_pct) + "%+ " + obGate({ level: "red", label: "pause" }) + "</p>" +
    obWsLine(data.workspaces) + '<div class="ob-camps">' + (data.buckets || []).map(obCampCard).join("") + "</div>" +
    (data.other && data.other.length ? '<p class="ob-other">Unmatched NEW/HOLD campaigns: ' + data.other.map((c) => esc(c.name)).join(", ") + "</p>" : "");
}

// -- Events (called by obBind in outbound.js) -------------------------------------

async function obBlReload() {
  obUi.bl = await obJson(obBlPath());
  obPaint();
}

function obListsClick(t, id) {
  if (t.classList.contains("ob-bl-del") && id) {
    const row = t.closest("tr");
    const value = row ? row.getAttribute("data-value") : "";
    if (!window.confirm("Remove " + value + " from the block list?")) return;
    obSend("/api/outbound/blocklist/" + id, "DELETE", {}).then((r) => {
      obUi.msg = r.ok ? { tone: "ok", text: "Removed " + value + "." } : { tone: "err", text: "Not removed: " + (r.error || "error") };
      return obBlReload();
    });
  } else if (t.classList.contains("ob-bl-more") && obUi.bl && obUi.bl.ok) {
    const prev = obUi.bl;
    obJson(obBlPath((prev.filters.offset || 0) + prev.items.length)).then((d) => {
      if (!d.ok) { obUi.msg = { tone: "err", text: "Could not load more: " + (d.error || "error") }; obPaint(); return; }
      obUi.bl = Object.assign({}, d, { items: prev.items.concat(d.items), filters: Object.assign({}, d.filters, { offset: 0 }) });
      obPaint();
    });
  }
}

async function obBlPaste(form) {
  const f = new FormData(form);
  const values = String(f.get("values") || "");
  if (!values.trim()) return;
  const r = await obSend("/api/outbound/blocklist", "POST", { kind: f.get("kind"), values, reason: String(f.get("reason") || "") });
  if (r.ok) {
    const bits = ["Added " + nfmt(r.added)];
    if (r.duplicates) bits.push(nfmt(r.duplicates) + " already listed");
    if (r.invalid_count) bits.push(nfmt(r.invalid_count) + " not a domain or email: " + r.invalid.slice(0, 5).join(", ") + (r.invalid_count > 5 ? "…" : ""));
    obUi.msg = { tone: r.invalid_count ? "warn" : "ok", text: bits.join(" · ") + "." };
  } else obUi.msg = { tone: "err", text: "Not added: " + (r.error || "error") };
  await obBlReload();
}

function obListsSubmit(form) {
  if (form.classList.contains("ob-paste")) obBlPaste(form);
  else if (form.classList.contains("ob-bl-filter")) {
    const f = new FormData(form);
    obUi.blKind = ["client", "dnc"].includes(f.get("kind")) ? f.get("kind") : "";
    obUi.blQ = String(f.get("q") || "").trim().slice(0, 100);
    obBlReload();
  }
}
