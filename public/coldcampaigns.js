/* Cold Emailing Campaigns (/cold-campaigns, admin only, 2026-11-06).
 * Per-campaign funnel for the NEW + LEGACY Instantly campaigns, plus a
 * "Sample copy" viewer for the first steps. src/coldcampaigns.ts computes
 * every count and rate; this file only draws them. Every server string goes
 * through esc(). Loading this file only declares names. */
"use strict";

const ccUi = { seq: 0, data: null, range: null, weekFrom: null, sample: null, msg: null };
const CC_STATUS = { 0: "Draft", 1: "Active", 2: "Paused", 3: "Completed", 4: "Subsequences", "-99": "Suspended", "-1": "Unhealthy", "-2": "Bounce protect" };
const CC_METRICS = [["contacted", "Contacted"], ["replies", "Replied"], ["positive", "Positive"], ["booked", "Booked"], ["held", "Held"], ["won", "Won"]];
const ccN = (v) => (v === null || v === undefined ? "—" : nfmt(Number(v)));
const ccPct = (r) => (r.pct === null ? "—" : Number(r.pct).toFixed(2) + "%");
const ccDay = (d) => d.toISOString().slice(0, 10);
function ccShift(day, n) { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ccDay(d); }

function ccHead() {
  return '<div class="page-head rp-head cc-head"><div><h1 class="page-title">Cold Emailing Campaigns</h1><p class="page-sub">' +
    "Funnel per campaign for the LEGACY (running) and NEW (follow-ups only) campaigns. Contacted, Replied (human replies) and Positive come from Instantly; " +
    "Booked, Held and Won are deals traced to the campaign through the reply. Rates use the Reports targets.</p></div>" +
    '<div class="cc-actions">' +
    '<button class="btn-ghost cc-preset" data-p="week" type="button">This week</button>' +
    '<button class="btn-ghost cc-preset" data-p="last" type="button">Last week</button>' +
    '<button class="btn-ghost cc-preset" data-p="14" type="button">Last 14 days</button>' +
    '<button class="btn-ghost mh-refresh cc-sync" type="button">Refresh from Instantly</button></div></div>';
}

function ccRateCells(rates) {
  return rates.map((r) => '<td class="' + (r.met === true ? "cc-met" : r.met === false ? "cc-miss" : "") + '" title="' +
    esc(r.label + (r.target !== null ? " · target " + r.target + "%" : "")) + '">' + esc(ccPct(r)) + "</td>").join("");
}

function ccLeft(r) {
  if (r.leads_left === null) return "<td>—</td>";
  if (r.leads_left === 0) return '<td class="cc-left cc-miss"><b>0</b><small>empty</small></td>';
  const cls = r.days_left !== null && r.days_left < 2 ? "cc-miss" : r.days_left !== null && r.days_left < 7 ? "cc-warn" : "";
  const days = r.days_left === null ? "" : '<small>' + esc(r.days_left < 1 ? "<1 day" : "~" + r.days_left + " days") + "</small>";
  return '<td class="cc-left ' + cls + '" title="' + esc("New leads contacted per day (last 7 days): " + nfmt(r.new_per_day)) + '"><b>' +
    esc(nfmt(r.leads_left) + (r.leads_left_capped ? "+" : "")) + "</b>" + days + "</td>";
}

function ccRow(r) {
  const st = CC_STATUS[String(r.status)] || "—";
  return '<tr data-id="' + esc(r.campaign_id) + '"><th><span class="cc-name">' + esc(r.brand + " · " + r.kind) + "</span>" +
    '<span class="cc-st cc-st-' + esc(String(r.status)) + '">' + esc(st) + "</span></th>" + ccLeft(r) +
    CC_METRICS.map(([k]) => "<td>" + esc(ccN(r.counts[k])) + "</td>").join("") + ccRateCells(r.rates) +
    '<td><button class="btn-ghost cc-sample" type="button" data-id="' + esc(r.campaign_id) + '">Sample copy</button></td></tr>' +
    (ccUi.sample && ccUi.sample.id === r.campaign_id ? '<tr class="cc-sample-row"><td colspan="15">' + ccSampleHtml() + "</td></tr>" : "");
}

function ccTotalRow(label, t) {
  return '<tr class="cc-total"><th>' + esc(label) + "</th><td></td>" + CC_METRICS.map(([k]) => "<td>" + esc(ccN(t.counts[k])) + "</td>").join("") +
    ccRateCells(t.rates) + "<td></td></tr>";
}

function ccTable(d) {
  const head = "<thead><tr><th>Campaign</th><th>Leads left</th>" + CC_METRICS.map(([, l]) => "<th>" + esc(l) + "</th>").join("") +
    (d.totals.all.rates || []).map((r) => "<th>" + esc(r.label) + (r.target !== null ? "<small>target " + esc(String(r.target)) + "%</small>" : "") + "</th>").join("") +
    "<th></th></tr></thead>";
  let body = "";
  for (const fam of ["LEGACY", "NEW"]) {
    const rows = d.rows.filter((r) => r.family === fam);
    if (!rows.length) continue;
    body += '<tr class="cc-fam"><th colspan="15">' + esc(fam === "LEGACY" ? "LEGACY · running" : "NEW · follow-ups only") + "</th></tr>" + rows.map(ccRow).join("");
    const t = d.totals.by_family.find((x) => x.family === fam);
    if (t) body += ccTotalRow(fam + " total", t);
  }
  body += ccTotalRow("All campaigns", d.totals.all);
  return '<div class="cc-wrap"><table class="fn-table cc-table">' + head + "<tbody>" + body + "</tbody></table></div>";
}

function ccKpis(t) {
  return '<div class="cc-kpis">' + CC_METRICS.map(([k, l]) => '<div class="cc-kpi"><span>' + esc(l) + "</span><b>" + esc(ccN(t.counts[k])) + "</b></div>").join("") + "</div>";
}

function ccSampleHtml() {
  const s = ccUi.sample;
  if (!s) return "";
  if (s.loading) return '<div class="cc-sample-box"><p class="panel-note">Loading sample copy from Instantly…</p></div>';
  if (!s.data || !s.data.ok) return '<div class="cc-sample-box"><p class="panel-note">Could not load the sample (' + esc((s.data && s.data.error) || "error") + ").</p></div>";
  const d = s.data;
  const leads = d.samples.length ? d.samples.map((l, i) =>
    '<article class="cc-lead"><header><b>Lead ' + (i + 1) + "</b> · " + esc(l.company || "—") + (l.website ? " · " + esc(l.website) : "") + " · " + esc(l.email || "") + "</header>" +
    l.steps.map((st) => '<div class="cc-step"><div class="cc-step-h">Step ' + st.step + (st.step > 1 && st.delay !== null ? " · +" + esc(String(st.delay)) + " days" : "") + "</div>" +
      '<div class="cc-subj"><span>Subject:</span> ' + esc(st.subject || "(same thread, no subject)") + "</div>" +
      '<pre class="cc-body">' + esc(st.body) + "</pre></div>").join("") +
    (l.missing.length ? '<p class="cc-missing">Missing variables for this lead: ' + esc(l.missing.join(", ")) + "</p>" : "") + "</article>").join("")
    : '<p class="panel-note">This campaign has no leads to sample.</p>';
  return '<div class="cc-sample-box"><div class="cc-sample-h"><b>' + esc(d.name) + "</b> · first " + d.templates.length + " of " + d.total_steps +
    ' steps, rendered for random leads <button class="btn-ghost cc-sample-again" type="button" data-id="' + esc(d.campaign_id) + '">Another sample</button>' +
    ' <button class="btn-ghost cc-sample-close" type="button">Close</button></div><div class="cc-leads">' + leads + "</div></div>";
}

function ccPaint() {
  const body = $("#cc-body");
  if (!body) return;
  const d = ccUi.data;
  if (!d) { body.innerHTML = typeof mhSkeletons === "function" ? mhSkeletons() : ""; return; }
  if (!d.ok) { body.innerHTML = '<p class="panel-note">Could not load campaigns (' + esc(d.error || "error") + ").</p>"; return; }
  const sync = d.sync ? "Instantly synced " + esc(new Date(d.sync.at).toLocaleString()) + (d.sync.errors && d.sync.errors.length ? " · issues: " + esc(d.sync.errors.join(", ")) : "") : "Not synced yet";
  body.innerHTML = '<p class="fn-range"><b>' + esc(d.from) + " → " + esc(d.to) + "</b> · " + sync + (ccUi.msg ? " · " + esc(ccUi.msg) : "") + "</p>" +
    (d.rows.length ? ccKpis(d.totals.all) + ccTable(d) : '<p class="panel-note">No NEW or LEGACY campaigns synced yet. Use “Refresh from Instantly”.</p>') +
    '<p class="cc-foot">Leads left = leads in the campaign not yet emailed (counted up to 1,500). Days left = leads left ÷ new leads contacted per day over the last 7 days. ' +
    "Positive = leads Instantly marks as an opportunity. Booked/Held/Won only count deals whose reply note names the campaign, so they can be lower than the brand totals on Reports.</p>";
}

async function ccLoad() {
  const seq = ++ccUi.seq;
  ccUi.data = null; ccPaint();
  const q = ccUi.range ? "?from=" + encodeURIComponent(ccUi.range.from) + "&to=" + encodeURIComponent(ccUi.range.to) : "";
  let d;
  try {
    const res = await api("/api/cold-campaigns" + q);
    d = (await res.json().catch(() => null)) || { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (seq !== ccUi.seq) return;
  if (!ccUi.range && d.ok) ccUi.weekFrom = d.from;
  ccUi.data = d; ccPaint();
}

async function ccSample(id) {
  ccUi.sample = { id, loading: true, data: null }; ccPaint();
  let d;
  try {
    const res = await api("/api/cold-campaigns/" + encodeURIComponent(id) + "/sample");
    d = (await res.json().catch(() => null)) || { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (!ccUi.sample || ccUi.sample.id !== id) return;
  ccUi.sample = { id, loading: false, data: d }; ccPaint();
}

function ccBind(root) {
  root.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("cc-preset")) {
      const p = b.getAttribute("data-p"); const d = ccUi.data && ccUi.data.ok ? ccUi.data : null;
      if (p === "week") ccUi.range = null;
      else if (p === "last") { const wf = ccUi.weekFrom || (d && d.from); if (!wf) return; ccUi.range = { from: ccShift(wf, -7), to: ccShift(wf, -1) }; }
      else if (p === "14") { const t = ccDay(new Date()); ccUi.range = { from: ccShift(t, -13), to: t }; }
      ccUi.sample = null; return ccLoad();
    }
    if (b.classList.contains("cc-sample") || b.classList.contains("cc-sample-again")) {
      const id = b.getAttribute("data-id");
      if (b.classList.contains("cc-sample") && ccUi.sample && ccUi.sample.id === id) { ccUi.sample = null; return ccPaint(); }
      return ccSample(id);
    }
    if (b.classList.contains("cc-sample-close")) { ccUi.sample = null; return ccPaint(); }
    if (b.classList.contains("cc-sync")) {
      b.disabled = true; ccUi.msg = "refreshing from Instantly…"; ccPaint();
      try { await api("/api/cold-campaigns/sync", { method: "POST" }); } catch (err) { if (String(err && err.message) === "unauthenticated") throw err; }
      b.disabled = false; ccUi.msg = null; return ccLoad();
    }
  });
}

function viewColdCampaigns() {
  const remount = state.mounted !== "cold-campaigns" || !$("#cc-root");
  state.mounted = "cold-campaigns";
  if (remount) {
    ccUi.data = null; ccUi.sample = null;
    renderShell("cold-campaigns", '<div id="cc-root">' + ccHead() + '<div id="cc-body"></div></div>');
    const root = $("#cc-root");
    if (root) ccBind(root);
  }
  ccLoad();
}
