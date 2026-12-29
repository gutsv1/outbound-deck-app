/* Lead Sources (/lead-sources, admin only, 2026-11-20).
 * Per-source scoreboard and the criteria for feeding the outbound campaigns.
 * src/leadsourcescore.ts serves a dated snapshot and the verdicts; this file
 * only draws them. Every server string goes through esc(). Loading this file
 * only declares names. */
"use strict";

const lsUi = { seq: 0, data: null, brand: "CloudPeak" };
const LS_VERDICT = { scale: ["Scale", "ls-scale"], watch: ["Watch", "ls-watch"], pause: ["Pause", "ls-pause"], early: ["Too early", "ls-early"] };
const lsPer1k = (n, d) => (d > 0 ? ((n / d) * 1000).toFixed(n / d >= 0.01 ? 1 : 2) : "—");

function lsHead() {
  return '<div class="page-head rp-head"><div><h1 class="page-title">Lead Sources</h1><p class="page-sub">' +
    "Which lead sources turn into positive replies, and the rules for what we load next. " +
    "Positive = leads Instantly marks as interested. Rates are per 1,000 leads contacted.</p></div></div>";
}

function lsList(title, items, ordered) {
  const tag = ordered ? "ol" : "ul";
  return '<section class="ls-card"><h2>' + esc(title) + "</h2><" + tag + ">" + items.map((t) => "<li>" + esc(t) + "</li>").join("") + "</" + tag + "></section>";
}

function lsRow(r, name) {
  const v = LS_VERDICT[r.verdict] || LS_VERDICT.early;
  return "<tr><th>" + esc(name) + "</th><td>" + esc(nfmt(r.loaded)) + "</td><td>" + esc(nfmt(r.contacted)) + "</td><td>" +
    esc(lsPer1k(r.replied, r.contacted)) + "</td><td>" + esc(nfmt(r.positive)) + " : " + esc(nfmt(r.negative)) + '</td><td class="ls-rate ' + v[1] + '">' +
    esc(lsPer1k(r.positive, r.contacted)) + '</td><td><span class="ls-pill ' + v[1] + '">' + esc(v[0]) + "</span></td></tr>";
}

function lsTable(title, note, first, rows, nameOf) {
  if (!rows.length) return "";
  const sorted = rows.slice().sort((a, b) => (b.contacted ? b.positive / b.contacted : -1) - (a.contacted ? a.positive / a.contacted : -1) || b.loaded - a.loaded);
  return '<section class="ls-card"><h2>' + esc(title) + "</h2>" + (note ? '<p class="cc-foot">' + esc(note) + "</p>" : "") +
    '<div class="cc-wrap"><table class="fn-table cc-table ls-table"><thead><tr><th>' + esc(first) +
    "</th><th>Loaded</th><th>Contacted</th><th>Replies per 1,000</th><th>Positive : negative</th><th>Positives per 1,000</th><th>Verdict</th></tr></thead><tbody>" +
    sorted.map((r) => lsRow(r, nameOf(r))).join("") + "</tbody></table></div></section>";
}

function lsPaint() {
  const body = $("#ls-body");
  if (!body) return;
  const d = lsUi.data;
  if (!d) { body.innerHTML = typeof mhSkeletons === "function" ? mhSkeletons() : ""; return; }
  if (!d.ok) { body.innerHTML = '<p class="panel-note">Could not load lead sources (' + esc(d.error || "error") + ").</p>"; return; }
  const brands = Array.from(new Set(d.sources.map((r) => r.brand)));
  if (!brands.includes(lsUi.brand)) lsUi.brand = brands[0];
  const b = lsUi.brand, rl = d.rules;
  const tabs = '<div class="cc-actions ls-tabs">' + brands.map((x) =>
    '<button class="btn-ghost ls-brand' + (x === b ? " ls-on" : "") + '" type="button" data-b="' + esc(x) + '">' + esc(x) + "</button>").join("") + "</div>";
  const rule = "Verdict: Scale at " + rl.scale + "+ positives per 1,000 contacted, Watch from " + rl.pause + " to " + rl.scale +
    ", Pause below " + rl.pause + ". Too early = fewer than " + nfmt(rl.min_contacted) + " contacted. Target: " + rl.target + " per 1,000.";
  body.innerHTML = '<p class="fn-range"><b>Snapshot of ' + esc(d.as_of) + "</b> · " + esc(d.window) + "</p>" +
    lsList("What the data says", d.findings, false) + tabs +
    lsTable("By source · " + b, rule, "Source", d.sources.filter((r) => r.brand === b), (r) => r.label) +
    lsTable("By inbox host · " + b, "Where the lead's email is hosted.", "Host", d.hosts.filter((r) => r.brand === b), (r) => r.code) +
    lsTable("By country · " + b, "Country of the business, from the source list.", "Country", d.countries.filter((r) => r.brand === b), (r) => r.code) +
    lsList("Criteria for loading leads", d.criteria, true) + lsList("Changed on " + d.as_of, d.changes, false) + lsList("Still open", d.open, false);
}

async function lsLoad() {
  const seq = ++lsUi.seq;
  lsUi.data = null; lsPaint();
  let d;
  try {
    const res = await api("/api/lead-sources/scoreboard");
    d = (await res.json().catch(() => null)) || { ok: false, error: "bad_response" };
  } catch (e) {
    if (String(e && e.message) === "unauthenticated") throw e;
    d = { ok: false, error: "network" };
  }
  if (seq !== lsUi.seq) return;
  lsUi.data = d; lsPaint();
}

function viewLeadSources() {
  const remount = state.mounted !== "lead-sources" || !$("#ls-root");
  state.mounted = "lead-sources";
  if (remount) {
    renderShell("lead-sources", '<div id="ls-root">' + lsHead() + '<div id="ls-body"></div></div>');
    const root = $("#ls-root");
    if (root) root.addEventListener("click", (e) => {
      const t = e.target.closest ? e.target.closest(".ls-brand") : null;
      if (t) { lsUi.brand = t.getAttribute("data-b"); lsPaint(); }
    });
  }
  lsLoad();
}
