/* Integrations screen (/integrations, admin only, 2026-11-08).
 * Two sections: MCP access (endpoint, personal tokens, setup snippets) and
 * Connected services (read-only status from GET /api/integrations).
 * The raw token is shown ONCE, right after creation, and never again. */
"use strict";

const intUi = { data: null, tokens: null, fresh: null, client: "claude-code", busy: false, error: null };

const INT_CLIENTS = [
  ["claude-code", "Claude Code"],
  ["claude-desktop", "Claude Desktop"],
  ["cursor", "Cursor"],
  ["jethatch", "JetHatch"],
  ["curl", "Test with curl"],
];

function intAgo(iso) {
  if (!iso) return "Never";
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return "—";
  if (s < 60) return "Just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return Math.floor(s / 86400) + " d ago";
}

function intEndpoint() {
  return (intUi.data && intUi.data.mcp && intUi.data.mcp.endpoint) || window.location.origin + "/mcp";
}

function intSnippet(client, token) {
  const url = intEndpoint();
  const t = token || "obd_YOUR_TOKEN";
  if (client === "claude-code") {
    return 'claude mcp add --transport http outbound-deck ' + url + ' \\\n  --header "Authorization: Bearer ' + t + '"';
  }
  if (client === "claude-desktop") {
    return JSON.stringify({ mcpServers: { "outbound-deck": {
      command: "npx",
      args: ["-y", "mcp-remote", url, "--header", "Authorization:${OBD_AUTH}"],
      env: { OBD_AUTH: "Bearer " + t },
    } } }, null, 2);
  }
  if (client === "cursor") {
    return JSON.stringify({ mcpServers: { "outbound-deck": { url: url, headers: { Authorization: "Bearer " + t } } } }, null, 2);
  }
  if (client === "jethatch") {
    return "Name:    Outbound Deck\nType:    Remote MCP (Streamable HTTP)\nURL:     " + url + "\nHeader:  Authorization: Bearer " + t;
  }
  return "curl -s " + url + " \\\n  -H 'Authorization: Bearer " + t + "' \\\n  -H 'Content-Type: application/json' \\\n" +
    "  -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}'";
}

function intSnippetHint(client) {
  return {
    "claude-code": "Run this in a terminal. Then ask Claude things like “which SDR lanes are breaching the reply SLA?”",
    "claude-desktop": "Paste into Settings → Developer → Edit Config (claude_desktop_config.json), then restart Claude Desktop. Needs Node.js.",
    cursor: "Paste into ~/.cursor/mcp.json (or .cursor/mcp.json in a project), then enable “outbound-deck” under Settings → MCP.",
    jethatch: "Add a new MCP server on the agent's Tools settings with these values.",
    curl: "A quick check that the token works: lists every tool the server offers.",
  }[client] || "";
}

function intCopyBtn(id, label) {
  return '<button type="button" class="btn-ghost int-copy" data-copy="' + esc(id) + '">' + esc(label || "Copy") + "</button>";
}

function intMcpHtml() {
  const m = (intUi.data && intUi.data.mcp) || {};
  const fresh = intUi.fresh;
  const tokens = intUi.tokens || [];
  const rows = tokens.length
    ? tokens.map((t) => {
      const pill = t.state === "active" ? "pill-ready" : t.state === "expired" ? "pill-pending" : "pill-dead";
      const label = t.state === "active" ? "Active" : t.state === "expired" ? "Expired" : "Revoked";
      return '<tr data-token-row="' + esc(t.id) + '"><td><strong>' + esc(t.name) + '</strong><div class="int-mono int-faint">' + esc(t.token_hint) + "</div></td>" +
        "<td>" + esc(t.owner_name || t.owner_email) + (t.mine ? ' <span class="int-faint">(you)</span>' : "") + "</td>" +
        '<td><span class="pill ' + pill + '">' + label + "</span></td>" +
        "<td>" + esc(intAgo(t.last_used_at)) + '<div class="int-faint">' + esc(t.calls_7d || 0) + " calls · 7d</div></td>" +
        "<td>" + esc(t.expires_at ? formatUtc(t.expires_at) : "Never") + "</td>" +
        '<td class="int-right">' + (t.state === "active"
          ? '<button type="button" class="btn-link btn-danger" data-revoke="' + esc(t.id) + '" data-name="' + esc(t.name) + '">Revoke</button>'
          : "") + "</td></tr>";
    }).join("")
    : '<tr><td colspan="6"><div class="int-empty">No tokens yet. Create one to connect Claude, Cursor or a JetHatch agent.</div></td></tr>';

  const tabs = INT_CLIENTS.map(([k, l]) =>
    '<button type="button" role="tab" class="seg-btn' + (intUi.client === k ? " is-on" : "") + '" data-client="' + k + '" aria-selected="' + (intUi.client === k) + '">' + esc(l) + "</button>").join("");

  return '<section class="panel int-panel" aria-labelledby="int-mcp-h">' +
    '<div class="panel-head"><div><div class="panel-label" id="int-mcp-h">MCP ACCESS</div>' +
    '<div class="panel-note">Let AI assistants read Outbound Deck (deals, reply SLA, bookings, reports, mailbox health and more) and run the lead Customizer: search BuiltWith, personalize, get the leads back. Only the customize tools change anything: they queue a job.</div></div>' +
    '<div class="int-stats"><span><b>' + esc(m.active_tokens || 0) + "</b> active tokens</span><span><b>" + esc(m.calls_24h || 0) + "</b> calls · 24h</span></div></div>" +
    '<div class="int-body">' +
    '<div class="int-endpoint"><span class="int-k">Server URL</span><code class="int-mono" id="int-url">' + esc(intEndpoint()) + "</code>" + intCopyBtn("int-url") + "</div>" +
    (fresh
      ? '<div class="notice notice-info int-fresh" role="status"><div><strong>Token “' + esc(fresh.name) + '” created. Copy it now — it will not be shown again.</strong>' +
        '<div class="int-endpoint int-endpoint-tight"><code class="int-mono int-secret" id="int-fresh">' + esc(fresh.token) + "</code>" + intCopyBtn("int-fresh") +
        '<button type="button" class="btn-link" id="int-fresh-done">Done</button></div></div></div>'
      : "") +
    '<form class="int-create" id="int-create" autocomplete="off">' +
    '<label class="int-field"><span class="int-k">Token name</span><input id="int-name" name="name" maxlength="60" required placeholder="e.g. Claude Desktop – Pedro"></label>' +
    '<label class="int-field"><span class="int-k">Expires</span><select id="int-exp"><option value="30">In 30 days</option><option value="90" selected>In 90 days</option><option value="365">In 1 year</option><option value="0">Never</option></select></label>' +
    '<button type="submit" class="btn-primary" id="int-create-btn"' + (intUi.busy ? " disabled" : "") + ">Create token</button>" +
    (intUi.error ? '<span class="int-err" role="alert">' + esc(intUi.error) + "</span>" : "") + "</form>" +
    '<div class="table-scroll"><table class="tbl int-table"><thead><tr><th>TOKEN</th><th>OWNER</th><th>STATUS</th><th>LAST USED</th><th>EXPIRES</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
    '<div class="int-setup"><div class="int-k">Connect a client</div><div class="seg int-tabs" role="tablist">' + tabs + "</div>" +
    '<p class="int-hint">' + esc(intSnippetHint(intUi.client)) + "</p>" +
    '<div class="int-code-wrap"><pre class="int-code" id="int-snippet">' + esc(intSnippet(intUi.client, fresh && fresh.token)) + "</pre>" + intCopyBtn("int-snippet") + "</div>" +
    '<p class="int-hint int-faint">Tokens act as the admin who created them and stop working if that person is removed. Limit: 60 calls per minute per token. Every call is logged.</p></div>' +
    "</div></section>";
}

function intServicesHtml() {
  const list = (intUi.data && intUi.data.services) || [];
  const cards = list.map((s) => {
    const status = s.configured ? '<span class="pill pill-ready">Connected</span>' : '<span class="pill pill-dead">Not configured</span>';
    const det = (s.details || []).map((d) =>
      '<li><span>' + esc(d.label) + '</span><b class="' + (d.tone ? "int-tone-" + d.tone : "") + '">' + esc(d.value) + "</b></li>").join("");
    return '<article class="int-card" data-service="' + esc(s.key) + '"><div class="int-card-head"><h3>' + esc(s.name) + "</h3>" + status + "</div>" +
      '<p class="int-card-purpose">' + esc(s.purpose) + "</p>" +
      (s.last_activity_label ? '<div class="int-last"><span>' + esc(s.last_activity_label) + "</span><b>" + esc(intAgo(s.last_activity_at)) + "</b></div>" : "") +
      (det ? '<ul class="int-det">' + det + "</ul>" : "") + "</article>";
  }).join("");
  return '<section class="panel int-panel" aria-labelledby="int-svc-h"><div class="panel-head"><div><div class="panel-label" id="int-svc-h">CONNECTED SERVICES</div>' +
    '<div class="panel-note">What Outbound Deck is wired to. Keys are managed as Worker secrets and are never shown here.</div></div></div>' +
    '<div class="int-grid">' + (cards || '<div class="int-empty">No services reported.</div>') + "</div></section>";
}

function renderIntegrations() {
  const root = $("#int-root");
  if (!root) return;
  root.innerHTML = '<div class="page-head"><div><h1 class="page-title">Integrations</h1>' +
    '<p class="page-sub">Connect AI assistants to Outbound Deck over MCP, and check the services Outbound Deck talks to.</p></div></div>' +
    intMcpHtml() + intServicesHtml();
  bindIntegrations();
}

function bindIntegrations() {
  document.querySelectorAll("[data-client]").forEach((b) => b.addEventListener("click", () => {
    intUi.client = b.getAttribute("data-client");
    renderIntegrations();
  }));
  document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => {
    const el = document.getElementById(b.getAttribute("data-copy"));
    if (!el) return;
    const done = () => { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(el.textContent).then(done, () => {});
  }));
  const doneBtn = $("#int-fresh-done");
  if (doneBtn) doneBtn.addEventListener("click", () => { intUi.fresh = null; renderIntegrations(); });
  const form = $("#int-create");
  if (form) form.addEventListener("submit", createIntToken);
  document.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", () => revokeIntToken(b)));
}

async function createIntToken(ev) {
  ev.preventDefault();
  const name = ($("#int-name").value || "").trim();
  if (!name) return;
  intUi.busy = true; intUi.error = null;
  try {
    const res = await api("/api/integrations/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ name: name, expires_days: Number($("#int-exp").value) }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) throw new Error(body.error || "create_failed");
    intUi.fresh = { name: body.name, token: body.token };
  } catch (err) {
    intUi.error = "Could not create the token (" + String(err.message || err) + ").";
  }
  intUi.busy = false;
  await loadIntegrations();
}

async function revokeIntToken(btn) {
  const id = btn.getAttribute("data-revoke");
  if (!window.confirm("Revoke “" + btn.getAttribute("data-name") + "”? Any client using it stops working immediately.")) return;
  btn.disabled = true;
  try {
    await api("/api/integrations/tokens/" + encodeURIComponent(id), { method: "DELETE" });
  } catch (err) { /* re-read shows the truth */ }
  await loadIntegrations();
}

async function loadIntegrations() {
  try {
    const [a, b] = await Promise.all([api("/api/integrations"), api("/api/integrations/tokens")]);
    const da = await a.json(), db = await b.json();
    if (!a.ok || !da.ok || !b.ok || !db.ok) throw new Error("unavailable");
    intUi.data = da; intUi.tokens = db.tokens;
  } catch (err) {
    if (state.mounted !== "integrations") return;
    const root = $("#int-root");
    if (root) root.innerHTML = '<div class="notice notice-warn"><strong>Integrations could not be loaded.</strong><span>Reload the page to try again.</span></div>';
    return;
  }
  if (state.mounted === "integrations") renderIntegrations();
}

function viewIntegrations() {
  state.mounted = "integrations";
  renderShell("integrations", '<div id="int-root"><div class="panel"><div class="sk sk-line"></div><div class="sk sk-line"></div></div></div>');
  loadIntegrations();
}
