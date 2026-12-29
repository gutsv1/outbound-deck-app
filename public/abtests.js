/* A/B Tests tab (/reports?tab=abtests, sc-00001). Each arm is its own
 * Instantly campaign; src/abtests.ts + src/abstats.ts compute every count,
 * rate, p-value and winner -- this file only draws them. A winner badge is
 * drawn only when the server's verdict is "significant" (p < alpha).
 * Every server string goes through esc(). Loading this file only declares names. */
"use strict";

const AB_COLORS = ["#2f6fed", "#d9622b", "#2a9d6f", "#8a5cd6"];
const AB_WORKSPACES = [["pelicaniq", "PelicanIQ"], ["westpeak", "Westpeak"], ["inlume", "Inlume"], ["salescanyon", "SalesCanyon"], ["salescanyon_ws2", "SalesCanyon WS 2"]];
const AB_KPI = { reply: "Reply rate", positive: "Positive rate", bounce: "Bounce rate (lower wins)" };
const abUi = { form: false, msg: null, err: false };

const abPct = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2) + "%");
const abN = (v) => (v === null || v === undefined ? "—" : nfmt(Number(v)));

/** "p = 0.0123" with small values kept readable. */
function abP(p) {
  if (p === null || p === undefined) return "";
  return "p = " + (p < 0.0001 ? "< 0.0001" : Number(p).toFixed(4));
}

/** One KPI verdict in plain words. `th` = the server's thresholds. */
function abVerdict(v, arms, th) {
  const name = (i) => (arms[i] ? arms[i].label : "?");
  if (!v) return "";
  let txt;
  if (v.state === "significant") txt = name(v.winner) + " wins · " + abP(v.p);
  else if (v.state === "no_difference") txt = "No significant difference yet · " + abP(v.p);
  else if (v.state === "insufficient") {
    txt = "Not enough data" + (v.reason === "contacted_below_min" ? " (needs ≥ " + th.min_contacted + " contacted per arm)" : " (needs ≥ " + th.min_events + " expected events per arm)");
    if (v.leader !== null && v.leader !== undefined) txt += " · leading: " + name(v.leader);
  } else txt = v.reason === "positive_unknown" ? "Positives not counted yet" : "Needs two arms";
  return '<div class="ab-verdict ab-' + esc(v.state) + '" data-kpi="' + esc(v.kpi) + '"><b>' + esc(AB_KPI[v.kpi] || v.kpi) + ":</b> " + esc(txt) + "</div>";
}

function abStat(label, value, cls) {
  return '<div class="ab-stat' + (cls ? " " + cls : "") + '"><span>' + esc(label) + "</span><b>" + esc(value) + "</b></div>";
}

/** One arm card; badges for the KPIs this arm significantly wins. */
function abArm(a, i, t) {
  const wins = ["reply", "positive", "bounce"].filter((k) => t.verdicts[k] && t.verdicts[k].state === "significant" && t.verdicts[k].winner === i);
  const badges = wins.map((k) => '<span class="ab-win" data-kpi="' + k + '">Winner · ' + esc(AB_KPI[k]) + "</span>").join("");
  const pos = a.positive === null ? "—" : abN(a.positive) + (a.positive_complete ? "" : "*");
  return '<article class="ab-arm" data-arm="' + i + '" style="border-top-color:' + AB_COLORS[i % AB_COLORS.length] + '">' +
    '<header><h3>' + esc(String.fromCharCode(65 + i)) + " · " + esc(a.label) + "</h3>" + badges + "</header>" +
    '<p class="ab-camp">' + esc(a.campaign_id) + (a.campaign_status_text ? " · " + esc(a.campaign_status_text) : "") + "</p>" +
    '<div class="ab-stats">' + abStat("Contacted", abN(a.contacted)) + abStat("Sent", abN(a.sent)) + abStat("Replies", abN(a.replies)) +
    abStat("Reply rate", abPct(a.reply_pct), "ab-kpi") + abStat("Positive", pos) + abStat("Positive rate", abPct(a.positive_pct), "ab-kpi") +
    abStat("Positive of replies", abPct(a.positive_of_replies_pct)) + abStat("Bounce rate", abPct(a.bounce_pct), "ab-kpi") + "</div>" +
    (a.positive_complete || a.positive === null ? "" : '<p class="ab-note">* positive count incomplete this hour (last full count shown)</p>') +
    '<div class="ab-drill-btns"><button type="button" class="btn-ghost ab-drill" data-test="' + esc(t.id) + '" data-pos="' + esc(a.position) + '" data-kind="replies">Replies</button>' +
    '<button type="button" class="btn-ghost ab-drill" data-test="' + esc(t.id) + '" data-pos="' + esc(a.position) + '" data-kind="bounces">Bounces</button></div>' + "</article>";
}

/** One test: header, arm cards, verdicts, cumulative trend charts. */
function abTest(t, th) {
  const arms = t.arms || [];
  const tr = t.trend || { days: [], arms: [] };
  const series = (k) => tr.arms.map((a, i) => ({ name: a.label, color: AB_COLORS[i % AB_COLORS.length], vals: a[k] || tr.days.map(() => null) }));
  const charts = tr.days.length ? '<div class="rp-charts">' + rpChart("Reply rate (cumulative, % of contacted)", tr.days, series("reply_pct"), abPct) +
    rpChart("Positive rate (cumulative, % of contacted)", tr.days, series("positive_pct"), abPct) +
    rpChart("Bounce rate (cumulative, % of contacted, lower is better)", tr.days, series("bounce_pct"), abPct) + "</div>"
    : '<p class="panel-note">No daily snapshots yet. The first lands within the hour.</p>';
  const ended = t.status === "ended";
  const meta = [AB_WORKSPACES.reduce((s, w) => (w[0] === t.workspace ? w[1] : s), t.workspace), "started " + String(t.started_at || "").slice(0, 10)];
  if (ended) meta.push("ended " + String(t.ended_at || "").slice(0, 10));
  meta.push(t.fetched_at ? "Instantly read " + String(t.fetched_at).slice(0, 16).replace("T", " ") + " UTC" : "not read from Instantly yet");
  return '<section class="ab-test" data-test="' + esc(t.id) + '"><div class="ab-test-head"><div><h2 class="ab-title">' + esc(t.name) +
    ' <span class="pill ab-status-' + esc(t.status) + '">' + (ended ? "Ended" : "Active") + "</span></h2>" +
    (t.hypothesis ? '<p class="ab-hyp">' + esc(t.hypothesis) + "</p>" : "") + '<p class="fn-sub">' + esc(meta.join(" · ")) + "</p></div>" +
    (ended ? "" : '<button type="button" class="btn-ghost ab-end" data-id="' + esc(t.id) + '">End test</button>') + "</div>" +
    '<div class="ab-arms">' + arms.map((a, i) => abArm(a, i, t)).join("") + "</div>" +
'<div class="ab-drill-panel" data-test="' + esc(t.id) + '"></div>' +
    '<div class="ab-verdicts">' + abVerdict(t.verdicts.reply, arms, th) + abVerdict(t.verdicts.positive, arms, th) + abVerdict(t.verdicts.bounce, arms, th) + "</div>" + charts + "</section>";
}

function abArmRow(i) {
  return '<div class="ab-arm-row"><input class="ob-input ab-f-label" maxlength="60" placeholder="Arm ' + String.fromCharCode(65 + i) + ' label" aria-label="Arm label">' +
    '<input class="ob-input ab-f-camp" placeholder="Instantly campaign id" aria-label="Campaign id"></div>';
}

function abForm() {
  if (!abUi.form) return "";
  return '<form class="ab-form panel" onsubmit="return false"><h3>New A/B test</h3>' +
    '<label>Name<input class="ob-input ab-f-name" maxlength="200" required></label>' +
    '<label>Hypothesis<input class="ob-input ab-f-hyp" maxlength="1000"></label>' +
    '<label>Instantly workspace<select class="ob-input ab-f-ws">' + AB_WORKSPACES.map((w) => '<option value="' + w[0] + '">' + esc(w[1]) + "</option>").join("") + "</select></label>" +
    '<div class="ab-f-arms">' + abArmRow(0) + abArmRow(1) + "</div>" +
    '<div class="ab-f-actions"><button type="button" class="btn-ghost ab-add-arm">+ Add arm</button><button type="button" class="btn-primary ab-create">Create test</button>' +
    '<button type="button" class="btn-ghost ab-cancel">Cancel</button></div></form>';
}

/** The whole tab body for one GET /api/ab-tests answer. */
function abRender(d) {
  const th = d.thresholds || { alpha: 0.05, min_contacted: 200, min_events: 5 };
  const msg = abUi.msg ? '<p class="fn-msg' + (abUi.err ? " ab-err" : "") + '" role="status">' + esc(abUi.msg) + "</p>" : "";
  const tests = (d.tests || []);
  const note = '<p class="fn-src">Each arm is its own Instantly campaign (read-only, refreshed hourly). Rates are on leads contacted. ' +
    "Positive = unique leads marked Interested, Meeting booked, Meeting completed or Won. Winner = two-proportion z-test, p < " + esc(th.alpha) +
    "; not enough data below " + esc(th.min_contacted) + " contacted per arm or " + esc(th.min_events) + " expected events per arm.</p>";
  return '<div id="ab-root"><div class="fn-nav">' + (abUi.form ? "" : '<button type="button" class="btn-primary ab-new">New A/B test</button>') + "</div>" + msg + abForm() +
    (tests.length ? tests.map((t) => abTest(t, th)).join("") : '<div class="panel"><div class="degraded"><h3>No A/B tests yet</h3></div></div>') + note + "</div>";
}

/** POST JSON; returns the server body (never throws except unauthenticated). */
async function abPost(path, body) {
  try {
    const res = await api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    return await res.json().catch(() => ({ ok: false, error: "bad_response" }));
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    return { ok: false, error: "network" };
  }
}

/** The create body from the form, as the server validates it. */
function abFormBody(root) {
  const val = (sel) => { const el = root.querySelector(sel); return el ? el.value.trim() : ""; };
  const labels = [...root.querySelectorAll(".ab-f-label")].map((e) => e.value.trim());
  const camps = [...root.querySelectorAll(".ab-f-camp")].map((e) => e.value.trim());
  const arms = labels.map((label, i) => ({ label, campaign_id: camps[i] || "" })).filter((a) => a.label || a.campaign_id);
  return { name: val(".ab-f-name"), hypothesis: val(".ab-f-hyp"), workspace: val(".ab-f-ws"), arms };
}

/** Shows a create error inside the form without redrawing it (keeps the typing). */
function abFormError(root, text) {
  const form = root.querySelector(".ab-form");
  if (!form) return;
  let m = form.querySelector(".ab-form-msg");
  if (!m) { form.insertAdjacentHTML("afterbegin", '<p class="fn-msg ab-err ab-form-msg" role="alert"></p>'); m = form.querySelector(".ab-form-msg"); }
  m.textContent = text;
}

/** Wire the tab's controls on `root` (once). `reload()` re-reads the list. */
function abBind(root, reload) {
  root.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.classList.contains("ab-new")) { abUi.form = true; abUi.msg = null; return reload(); }
    if (t.classList.contains("ab-cancel")) { abUi.form = false; return reload(); }
    if (t.classList.contains("ab-add-arm")) {
      const box = root.querySelector(".ab-f-arms");
      const n = box ? box.querySelectorAll(".ab-arm-row").length : 4;
      if (box && n < 4) box.insertAdjacentHTML("beforeend", abArmRow(n));
      if (n + 1 >= 4) t.disabled = true;
      return;
    }
    if (t.classList.contains("ab-create")) {
      t.disabled = true;
      const r = await abPost("/api/ab-tests", abFormBody(root));
      t.disabled = false;
      if (!r.ok) return abFormError(root, "Create failed: " + (r.error || "error") + (r.missing ? " (" + r.missing.join(", ") + ")" : ""));
      abUi.form = false; abUi.err = false; abUi.msg = "Test created" + (r.refresh && r.refresh !== "ok" ? " (first Instantly read: " + r.refresh + ")" : "") + ".";
      return reload();
    }
    if (t.classList.contains("ab-drill")) return abDrill(root, t);
    if (t.classList.contains("ab-drill-close")) { const pnl = t.closest(".ab-drill-panel"); if (pnl) pnl.innerHTML = ""; return; }
    if (t.classList.contains("ab-end")) {
      if (!window.confirm("End this A/B test? Its numbers stop refreshing; the history stays.")) return;
      const r = await abPost("/api/ab-tests/" + encodeURIComponent(t.getAttribute("data-id")) + "/end");
      abUi.err = !r.ok; abUi.msg = r.ok ? "Test ended." : "End failed: " + (r.error || "error");
      return reload();
    }
  });
}

/* ---- Standalone screen (/ab-tests, rail item "A/B Tests", admin only) ----
 * Moved out of the Reports tabs (Pedro, 2026-11-04). Old links to
 * /reports?tab=abtests are redirected here by routeNow(). */
const abScreen = { seq: 0, data: null };

function abHead() {
  return '<div class="page-head rp-head"><div><h1 class="page-title">A/B Tests</h1><p class="page-sub">' +
    "Outbound tests run as separate Instantly campaigns, one per arm. Reply, positive and bounce rate are on contacted leads; a winner is called only when p &lt; 0.05 (lower bounce wins).</p></div>" +
    '<div class="ae-head-actions"><button class="btn-ghost mh-refresh ab-refresh" type="button">Refresh</button></div></div>';
}

function abScreenPaint() {
  const body = $("#ab-body");
  if (!body) return;
  const d = abScreen.data;
  if (!d) { body.innerHTML = typeof mhSkeletons === "function" ? mhSkeletons() : ""; return; }
  if (!d.ok) { body.innerHTML = typeof rpError === "function" ? rpError(d.error) : '<p class="panel-note">Could not load A/B tests (' + esc(d.error || "error") + ").</p>"; return; }
  body.innerHTML = abRender(d);
}

async function abScreenLoad() {
  const seq = ++abScreen.seq;
  abScreen.data = null;
  abScreenPaint();
  let d;
  try {
    const res = await api("/api/ab-tests");
    const b = await res.json().catch(() => null);
    d = b && typeof b === "object" ? b : { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (seq !== abScreen.seq) return;
  abScreen.data = d;
  abScreenPaint();
}

function viewAbTests() {
  const remount = state.mounted !== "ab-tests" || !$("#ab-root");
  state.mounted = "ab-tests";
  if (remount) {
    abScreen.data = null;
    renderShell("ab-tests", '<div id="ab-root">' + abHead() + '<div id="ab-body"></div></div>');
    const root = $("#ab-root");
    if (root) {
      abBind(root, abScreenLoad);
      root.addEventListener("click", (e) => { if (e.target.closest(".ab-refresh")) abScreenLoad(); });
    }
  }
  abScreenLoad();
}

/* ---- Drill-down: one arm's replies or bounces (2026-11-06, Pedro) ---- */
function abWhen(iso) { return iso ? String(iso).slice(0, 16).replace("T", " ") + " UTC" : "—"; }

function abDrillReplies(d) {
  const s = d.summary || {};
  const head = '<p class="fn-sub">' + abN(s.messages || 0) + " messages from " + abN(s.leads || 0) + " leads · <b>" + abN(s.human_leads || 0) +
    "</b> written by a person · " + abN(s.auto_leads || 0) + " auto-reply / helpdesk only" + (d.complete ? "" : " · showing the newest 300") + "</p>";
  if (!(d.items || []).length) return head + '<p class="panel-note">No replies yet.</p>';
  const rows = d.items.slice().sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "human" ? -1 : 1)).map((r) =>
    '<details class="ab-msg ab-msg-' + esc(r.kind) + '"><summary><span class="pill ab-kind-' + esc(r.kind) + '">' + (r.kind === "human" ? "Reply" : "Auto / helpdesk") + "</span> " +
    "<b>" + esc(r.from || r.lead) + "</b> · " + esc(r.subject || "(no subject)") + ' <span class="ab-when">' + esc(abWhen(r.received_at)) + "</span></summary>" +
    '<pre class="ab-msg-body">' + esc(r.text || "") + "</pre></details>").join("");
  return head + '<div class="ab-msgs">' + rows + "</div>";
}

function abDrillBounces(d) {
  const s = d.summary || {}; const by = s.by_reason || {};
  const order = [["mailbox_rejected", "Mailbox rejected"], ["no_mail_server", "No mail server"], ["no_domain", "Domain does not exist"], ["unknown", "Unknown"]];
  const chips = order.filter((o) => by[o[0]]).map((o) => '<span class="pill ab-reason-' + o[0] + '">' + esc(o[1]) + ": " + abN(by[o[0]]) + "</span>").join(" ");
  const head = '<p class="fn-sub">' + abN(s.bounced || 0) + " bounced leads " + chips + "</p>" +
    '<p class="ab-note">Instantly does not hand out the bounce message itself; the reason comes from a live check of the domain\'s mail server (MX).</p>';
  if (!(d.items || []).length) return head + '<p class="panel-note">No bounces.</p>';
  const rows = d.items.map((b) => "<tr><td>" + esc(b.email) + "</td><td>" + esc(b.company || "") + "</td><td>" + esc(b.reason_text) + "</td><td>" +
    esc(b.provider || "—") + "</td><td>" + esc(b.step === "0_0_0" ? "Email 1" : b.step === "0_1_0" ? "Email 2" : b.step || "—") + "</td><td>" + esc(b.sender || "—") + "</td></tr>").join("");
  return head + '<div class="table-wrap"><table class="table ab-bounce-table"><thead><tr><th>Email</th><th>Company</th><th>Reason</th><th>Recipient provider</th><th>Bounced on</th><th>Sent from</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
}

async function abDrill(root, btn) {
  const id = btn.getAttribute("data-test"), pos = btn.getAttribute("data-pos"), kind = btn.getAttribute("data-kind");
  const pnl = root.querySelector('.ab-drill-panel[data-test="' + id + '"]');
  if (!pnl) return;
  const card = btn.closest(".ab-arm"); const label = card ? card.querySelector("h3").textContent : "";
  const title = '<div class="ab-drill-head"><h3>' + esc(label) + " · " + (kind === "replies" ? "Replies" : "Bounces") + '</h3><button type="button" class="btn-ghost ab-drill-close">Close</button></div>';
  pnl.innerHTML = '<div class="panel ab-drill-box">' + title + '<p class="panel-note">Loading from Instantly…</p></div>';
  let d;
  try {
    const res = await api("/api/ab-tests/" + encodeURIComponent(id) + "/arms/" + encodeURIComponent(pos) + "/messages?kind=" + kind);
    d = await res.json().catch(() => ({ ok: false, error: "bad_response" }));
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  const body = !d.ok ? '<p class="panel-note ab-err">Could not load (' + esc(d.error || "error") + ")." + (d.error === "budget" ? " The Instantly call budget for today is used up." : "") + "</p>"
    : kind === "replies" ? abDrillReplies(d) : abDrillBounces(d);
  pnl.innerHTML = '<div class="panel ab-drill-box">' + title + body + "</div>";
}
