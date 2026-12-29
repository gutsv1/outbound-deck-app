/* Outbound Deck SPA — the Deals screens (SDR process state, Layer 1).
 *
 * Sixth plain script in the shared global scope, loaded after agents.js so
 * esc() / api() / nfmt() / formatDateTime() / renderShell() (app.js) and
 * agoFromMinutes() (status.js) are in scope at call time.
 *
 * ── WHAT THIS SCREEN IS FOR ──────────────────────────────────────────────────
 *
 * Six SDR bot lanes act on Pipedrive deals and report every action to
 * POST /api/ingest/sdr-event. This file draws what the server DERIVED from
 * those events: per-lane queue depth and the FU 0–5 histogram, the deals a bot
 * raised to a human, a per-deal timeline, the nightly reconcile against
 * Pipedrive (drift / untouched / orphans), and the orchestrator cycle history.
 *
 * ── THE ONE RULE (same as agents.js) ─────────────────────────────────────────
 *
 * NO JUDGEMENT IS MADE IN THIS FILE. `quiet`, `outcome`, `skip_reason`,
 * `quota_level`, `applied`, every "minutes ago" — all decided on the server
 * (src/sdrdeals.ts, src/reconcile.ts) and rendered as a class and a sentence.
 * There is no numeric threshold anywhere below; LANE_QUIET_MINUTES lives on
 * the server only.
 *
 * Render functions are pure string builders and take no DOM, so
 * src/__tests__/deals.ui.test.ts can load this file into node:vm. Anything
 * that touches the document goes through dlSet() and tolerates a missing node.
 * No side effects at top level.
 */

"use strict";

/** Same reasoning as AGENTS_POLL_MS: the overview is a handful of indexed D1
 *  counts, cheap enough to refresh twice a minute. */
const DEALS_POLL_MS = 30000;

let dealsTimer = null;

/** UI state that must SURVIVE A REPAINT (the list re-renders every 30s from
 *  innerHTML). `body` is the last overview received, so a reconcile click can
 *  redraw without a round trip; `driftKind` is the chip the reader picked. */
const dealsUi = {
  screen: null,
  dealId: null,
  body: null,
  drift: null,
  driftKind: "",
  reconcileBusy: false,
  reconcileResult: null,
};

/** Tone per derived deal status (§7.1). `handoff` is open-and-booked — a
 *  success — so it is accent rather than a warning. */
const DEAL_STATUS_TONES = { open: "ok", handoff: "accent", won: "ok", lost: "dead" };

/** Tone per event action (§6.1). Unknown actions render as themselves, muted —
 *  the PILLS rule from app.js. */
const ACTION_TONES = {
  fu_sent: "ok",
  hold: "warn",
  raise_to_human: "dead",
  lost: "dead",
  won: "ok",
  demo_booked: "accent",
  failed: "dead",
  budget_guard: "warn",
  reply_recovered: "accent",
  noop: "muted",
  other: "muted",
};

const DRIFT_KIND_TONES = { status: "dead", stage: "warn", untouched: "warn", orphan: "muted" };

const RUN_OUTCOME_TONES = { done: "ok", skipped: "warn", failed: "dead" };

function dlPill(text, tone, attrs) {
  return `<span class="pill dl-${esc(tone || "muted")}"${attrs || ""}>${esc(text)}</span>`;
}

function dlStatusPill(status) {
  if (!status) return `<span class="cell-muted">—</span>`;
  return dlPill(status, DEAL_STATUS_TONES[status], ` data-status="${esc(status)}"`);
}

function dlLanePill(lane) {
  if (!lane) return `<span class="cell-muted">—</span>`;
  return `<span class="pill dl-lane" data-lane="${esc(lane)}">${esc(lane)}</span>`;
}

/** `2026-09-26 03:00 UTC` — reconcile times are cron times and are shown in
 *  the zone the cron runs in, not the reader's. Sliced, not parsed, so the
 *  same string comes out on every machine. */
function dlStamp(iso, withZone) {
  if (!iso || String(iso).length < 16) return null;
  const s = String(iso);
  return `${s.slice(0, 10)} ${s.slice(11, 16)}${withZone ? " UTC" : ""}`;
}

function dlAgo(mins) {
  const t = agoFromMinutes(mins);
  return t === null ? "—" : t;
}

function dlNum(n) {
  return n === null || n === undefined ? "—" : esc(nfmt(n));
}

/** Writes a screen body if the node exists. The ONLY DOM write in this file,
 *  so every render function stays callable with no document at all. */
function dlSet(html) {
  const el = $("#dl-body");
  if (el) el.innerHTML = html;
}

// ── Overview ─────────────────────────────────────────────────────────────────

/** THE HEADLINE, in a sentence. The reader should not audit six cards to learn
 *  "seven deals are waiting for a human and one lane has gone quiet". `quiet`
 *  is the server's flag; this file only counts the flags. */
function dealsHeadline(body) {
  const lanes = body.lanes || [];
  const raised = (body.totals && body.totals.raised) || 0;
  const quiet = lanes.filter((l) => l.quiet);
  const reporting = lanes.length - quiet.length;
  const head =
    raised === 0
      ? "No deal is waiting for a human"
      : `${nfmt(raised)} ${raised === 1 ? "deal" : "deals"} raised to a human`;
  const parts = [`${nfmt(reporting)} of ${nfmt(lanes.length)} lanes reporting`];
  for (const l of quiet) {
    parts.push(
      `${l.label} quiet${
        l.last_event_minutes_ago === null || l.last_event_minutes_ago === undefined
          ? " — no events yet"
          : ` since ${agoFromMinutes(l.last_event_minutes_ago)}`
      }`,
    );
  }
  const bad = raised > 0 || quiet.length > 0;
  return `<div class="ag-headline dl-headline ${bad ? "is-bad" : "is-ok"}">
    <span class="ag-headline-dot"></span>${esc(head)}
    <span class="ag-headline-sub">${esc(parts.join(" · "))}</span></div>`;
}

/** The FU 0–5 histogram. Six bars, tallest = 100%, the rest proportional; a
 *  lane with no open deals draws six empty slots rather than nothing, so the
 *  card keeps its shape. */
function fuHistogram(fu) {
  const counts = Array.from({ length: 6 }, (_, i) => Number((fu || [])[i]) || 0);
  const max = Math.max(...counts, 0);
  return `<div class="dl-fu" role="img" aria-label="Follow-up counter histogram">${counts
    .map((n, i) => {
      const pct = max === 0 ? 0 : Math.round((n / max) * 100);
      return `<div class="dl-fu-col" data-fu="${i}" title="FU${i}: ${esc(nfmt(n))} open deals">
        <span class="dl-fu-n">${esc(nfmt(n))}</span>
        <div class="dl-fu-track"><div class="dl-fu-bar" style="height:${pct}%"></div></div>
        <span class="dl-fu-lbl">FU${i}</span></div>`;
    })
    .join("")}</div>`;
}

function laneStat(label, n, tone) {
  const hot = tone && n > 0 ? ` is-${tone}` : "";
  return `<div class="dl-stat${hot}"><b>${dlNum(n)}</b><span>${esc(label)}</span></div>`;
}

/** One lane. `is-quiet` follows `l.quiet` from the server and nothing else. */
function laneCard(l) {
  const when =
    l.last_event_minutes_ago === null || l.last_event_minutes_ago === undefined
      ? "no events"
      : agoFromMinutes(l.last_event_minutes_ago);
  const pipe = [
    l.pipeline_id === null || l.pipeline_id === undefined ? null : `pipeline ${l.pipeline_id}`,
    l.stage_id === null || l.stage_id === undefined ? null : `stage ${l.stage_id}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const c = l.last_cycle;
  const cycle = !c
    ? "no cycle reported"
    : `last cycle ${agoFromMinutes(c.minutes_ago)}${
        c.counts && c.counts.sends_needed !== undefined ? ` · ${nfmt(c.counts.sends_needed)} sends needed` : ""
      }${c.counts && c.counts.losts ? ` · ${nfmt(c.counts.losts)} lost` : ""}`;
  const guard = c && c.budget_guard ? `<span class="dl-guard">budget guard</span>` : "";
  return `<article class="panel dl-lane${l.quiet ? " is-quiet" : ""}" data-lane="${esc(l.key)}">
    <div class="dl-lane-head">
      <div><span class="dl-lane-name">${esc(l.label)}</span>
        <span class="dl-lane-brand">${esc(l.brand)}${pipe ? ` · ${esc(pipe)}` : ""}</span></div>
      <span class="dl-lane-when${l.quiet ? " is-quiet" : ""}">${esc(when)}</span>
    </div>
    <div class="dl-stats">
      ${laneStat("Open", l.open)}${laneStat("Held", l.held, "warn")}
      ${laneStat("Raised", l.raised, "dead")}${laneStat("Handoff", l.handoff)}
    </div>
    ${fuHistogram(l.fu)}
    <div class="dl-fu-cap">Follow-up counter across ${dlNum(l.open)} open deals · ${esc(cycle)}${guard}</div>
    <div class="dl-lane-foot">${dlNum(l.lost_7d)} lost · ${dlNum(l.won_7d)} won in 7 days</div>
  </article>`;
}

function raisedRow(r) {
  return `<tr>
    <td><a class="dl-deal" href="/deals/${esc(String(r.deal_id))}">#${esc(String(r.deal_id))}</a></td>
    <td>${dlLanePill(r.lane)}</td>
    <td class="col-num">${esc(dlAgo(r.raised_minutes_ago))}</td>
    <td class="dl-mono">${esc(r.phase || "—")}</td>
    <td class="col-num">${dlNum(r.fu_count)} / 5</td>
    <td>${esc(r.note || "")}${r.pd_title ? `<div class="dl-small">${esc(r.pd_title)}</div>` : ""}</td>
  </tr>`;
}

function raisedPanel(body) {
  const rows = body.raised || [];
  const list =
    rows.length === 0
      ? `<div class="stub dl-stub-sm"><p>No deal is waiting for a human.</p></div>`
      : `<table class="tbl dl-tbl"><thead><tr><th>Deal</th><th>Lane</th><th>Raised</th>
          <th>Phase</th><th>FU</th><th>Why</th></tr></thead>
          <tbody>${rows.map(raisedRow).join("")}</tbody></table>`;
  return `<section class="panel"><div class="panel-head"><span class="panel-label">Raised to a human</span>
    <span class="panel-note">${esc(nfmt(rows.length))} open deals, newest first</span></div>${list}</section>`;
}

function lostPanel(body) {
  const rows = body.lost_reasons || [];
  const total = rows.reduce((a, r) => a + (Number(r.n) || 0), 0);
  const max = Math.max(...rows.map((r) => Number(r.n) || 0), 1);
  const list =
    rows.length === 0
      ? `<div class="stub dl-stub-sm"><p>No deal was lost in the last 30 days.</p></div>`
      : `<table class="tbl dl-tbl"><tbody>${rows
          .map(
            (r) => `<tr><td class="dl-mono">${esc(r.reason)}</td>
            <td class="col-num dl-w50">${dlNum(r.n)}</td>
            <td class="dl-w140"><div class="st-bar dl-bar"><div class="st-bar-fill st-fill-none"
              style="width:${Math.round(((Number(r.n) || 0) / max) * 100)}%"></div></div></td></tr>`,
          )
          .join("")}</tbody></table>`;
  return `<section class="panel"><div class="panel-head"><span class="panel-label">Lost reasons</span>
    <span class="panel-note">last 30 days · ${esc(nfmt(total))} deals</span></div>${list}</section>`;
}

// ── Reconcile ────────────────────────────────────────────────────────────────

/** The skip reasons src/reconcile.ts records, as sentences. Numbers in them
 *  (the percentage) are the run's own, never a threshold repeated here. */
function skipReasonText(run) {
  const pct = run.quota_percent === null || run.quota_percent === undefined ? null : run.quota_percent;
  const at = dlStamp(run.started_at, true) || "the scheduled time";
  switch (run.skip_reason) {
    case "quota_amber":
    case "quota_red":
      return `The Pipedrive daily budget was at <strong>${pct === null ? "—" : `${esc(String(pct))} %`}</strong>
        (${esc(run.quota_level || run.skip_reason.slice(6))}) at ${esc(at)}, and the sweep does not spend
        budget that the agents need.`;
    case "quota_unknown":
      return `The Pipedrive daily budget could not be read at ${esc(at)}, so the sweep did not risk spending it.`;
    case "too_soon":
      return `A reconcile had already started recently enough that ${esc(at)} was skipped.`;
    case "unconfigured":
      return "No Pipedrive token is set on this Worker, so there is nothing to reconcile against.";
    default:
      return `Skipped${run.skip_reason ? ` — <code>${esc(run.skip_reason)}</code>` : ""}.`;
  }
}

function runPill(run, hoursAgo) {
  if (!run) return dlPill("never run", "muted", ' data-run="never"');
  const ago =
    hoursAgo === null || hoursAgo === undefined
      ? ""
      : ` · ${hoursAgo < 1 ? "under an hour ago" : agoFromMinutes(hoursAgo * 60)}`;
  const text =
    run.outcome === "skipped"
      ? `skipped · ${run.skip_reason && run.skip_reason.startsWith("quota") ? "budget" : run.skip_reason || "—"}`
      : `${run.outcome || "unknown"}${ago}`;
  return dlPill(text, RUN_OUTCOME_TONES[run.outcome], ` data-run="${esc(run.outcome || "")}"`);
}

function kvRow(label, value, muted) {
  return `<div class="kv"><dt>${esc(label)}</dt><dd${muted ? ' class="muted"' : ""}>${value}</dd></div>`;
}

/** The reconcile summary on the overview. Three server states get three
 *  different panels: never run, skipped (with the budget sentence and the date
 *  of the findings still on screen), and done/failed. */
function reconcilePanel(rc) {
  rc = rc || {};
  const run = rc.last_run || null;
  const next = rc.next_due_at ? dlStamp(rc.next_due_at, true) : "—";
  let notice = "";
  if (rc.configured === false) {
    notice = `<div class="notice notice-warn dl-notice"><div class="notice-ico">!</div>
      <div><strong>Pipedrive isn’t configured.</strong> The nightly reconcile will record
      <code>skipped · unconfigured</code> until a token is set. Nothing else here is affected.</div></div>`;
  } else if (run && run.outcome === "skipped") {
    const prev = rc.last_done || null;
    const from = prev ? dlStamp(prev.started_at, true) : null;
    notice = `<div class="notice notice-warn dl-notice"><div class="notice-ico">!</div>
      <div><strong>Last night’s reconcile was skipped.</strong> ${skipReasonText(run)}
      ${from ? `Showing findings from <strong>${esc(from)}</strong>.` : "Showing findings from the last successful run."}</div></div>`;
  } else if (run && run.outcome === "failed") {
    notice = `<div class="notice notice-bad dl-notice"><div class="notice-ico">!</div>
      <div><strong>The last reconcile failed.</strong> Findings from the previous successful run are kept.
      ${run.last_error ? `<span class="notice-detail"><code>${esc(run.last_error)}</code></span>` : ""}</div></div>`;
  }

  let rows;
  if (!run) {
    rows =
      kvRow("Next", `${esc(next)}${rc.next_due_at ? " (nightly)" : ""}`) +
      kvRow("Budget", "Read from Status before every run; amber or red skips the night.", true);
  } else {
    const done = run.outcome === "done" ? run : rc.last_done || null;
    const asOf = done && done !== run ? ` <span class="dl-small">as of ${esc(dlStamp(done.started_at) || "")}</span>` : "";
    rows =
      kvRow(
        "Last run",
        `${esc(dlStamp(run.started_at) || "—")}${run.finished_at ? ` → ${esc(String(run.finished_at).slice(11, 19))}` : ""}${
          run.outcome === "skipped" ? ` · <code>${esc(run.skip_reason || "skipped")}</code> · 0 Pipedrive calls` : ` · ${dlNum(run.pages)} pages`
        }`,
      ) +
      (done
        ? kvRow("Scanned", `${dlNum(done.deals_scanned)} deals · ${dlNum(done.in_scope)} in the SDR pipelines${asOf}`) +
          kvRow(
            "Drift",
            `${dlPill(`${nfmt(done.drift_status || 0)} status`, done.drift_status ? "warn" : "muted")}
             ${dlPill(`${nfmt(done.drift_stage || 0)} stage`, done.drift_stage ? "warn" : "muted")}${asOf}`,
          ) +
          kvRow("Untouched", `${dlNum(done.untouched)} open deals with no bot event${asOf}`) +
          kvRow("Orphans", `${dlNum(done.orphans)} deals Outbound Deck knows that Pipedrive no longer lists${asOf}`)
        : kvRow("Findings", "From the last completed run — see the drift list.", true)) +
      kvRow(
        "Budget",
        `${esc(run.quota_level || "unknown")}${
          run.quota_percent === null || run.quota_percent === undefined ? "" : ` · ${esc(String(run.quota_percent))} % remaining at run time`
        }`,
      ) +
      kvRow("Next", esc(next));
  }

  return `<section class="panel dl-reconcile"><div class="panel-head"><span class="panel-label">Reconcile</span>
    ${runPill(run, rc.last_run_hours_ago)}</div>
    ${notice}<div class="kv-list dl-kv">${rows}</div>
    <div class="dl-reconcile-foot">
      <a href="/deals/drift">Open the drift list →</a>
      <a href="/deals/cycles">Cycle history →</a>
      ${reconcileRunControl()}
    </div>${reconcileResultHtml()}</section>`;
}

/** "Run reconcile now" — the one write on this tab. Disabled while in flight;
 *  the outcome is held in dealsUi so the next poll cannot erase it. */
function reconcileRunControl() {
  const busy = dealsUi.reconcileBusy;
  return `<button class="btn-ghost dl-run" type="button" data-reconcile-run="1"${busy ? " disabled" : ""}>${
    busy ? "Running…" : "Run reconcile now"
  }</button>`;
}

function reconcileResultHtml() {
  const r = dealsUi.reconcileResult;
  if (!r) return "";
  return `<div class="ag-nudge-result dl-run-result is-${r.ok ? "ok" : "bad"}" role="status">${r.html}</div>`;
}

const RECONCILE_ERRORS = {
  admin_required: "Only an administrator can run a reconcile.",
  deals_unavailable: "Outbound Deck’s own database didn’t answer. Nothing ran.",
  reconcile_running: "A reconcile is already in progress.",
  reconcile_unavailable: "Outbound Deck’s own database didn’t answer. Nothing ran.",
  not_found: "This Worker has no manual reconcile route yet.",
};

/** What a POST /api/admin/reconcile/run answered, as a sentence. A 200 with a
 *  `run.outcome` of `skipped` is NOT a success — the body decides. */
function reconcileOutcome(status, body) {
  body = body || {};
  if (status === 200 || status === 202) {
    const run = body.run || {};
    if (body.ok === false || run.outcome === "failed") {
      return { ok: false, html: `The reconcile <strong>failed</strong>${run.last_error ? ` — <code>${esc(run.last_error)}</code>` : ""}.` };
    }
    if (run.outcome === "skipped") {
      return { ok: false, html: `The reconcile was <strong>skipped</strong> — ${skipReasonText(run)}` };
    }
    if (status === 202 || !run.outcome) return { ok: true, html: "Reconcile started. This panel refreshes as it finishes." };
    return {
      ok: true,
      html: `Reconcile done — ${esc(nfmt(run.deals_scanned || 0))} deals scanned, ${esc(
        nfmt((run.drift_status || 0) + (run.drift_stage || 0)),
      )} drift, ${esc(nfmt(run.untouched || 0))} untouched.`,
    };
  }
  const code = body.error || `http_${status}`;
  return { ok: false, html: `${esc(RECONCILE_ERRORS[code] || String(code))} <strong>Nothing ran.</strong>` };
}

async function runReconcileNow() {
  if (dealsUi.reconcileBusy) return;
  dealsUi.reconcileBusy = true;
  dealsUi.reconcileResult = null;
  repaintDeals();
  let res;
  let body = null;
  try {
    res = await api("/api/admin/reconcile/run", { method: "POST", headers: { Accept: "application/json" } });
    try {
      body = await res.json();
    } catch (err) {
      body = null;
    }
  } catch (err) {
    dealsUi.reconcileBusy = false;
    if (err.message === "unauthenticated") return;
    dealsUi.reconcileResult = { ok: false, html: "Outbound Deck couldn’t be reached. <strong>Nothing ran.</strong>" };
    repaintDeals();
    return;
  }
  dealsUi.reconcileBusy = false;
  dealsUi.reconcileResult = reconcileOutcome(res.status, body);
  loadDealsScreen();
}

// ── One deal ─────────────────────────────────────────────────────────────────

/** The original action string for an `other` event. The server may send it
 *  as `raw_action`, or only inside `raw` (the body as received, JSON text or
 *  object). Shown AS ITSELF: an action this build does not know is data the
 *  reader can quote at whoever edits the skill, not something to guess at. */
function rawAction(e) {
  if (e.raw_action) return String(e.raw_action);
  let raw = e.raw;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      return null;
    }
  }
  return raw && typeof raw === "object" && raw.action ? String(raw.action) : null;
}

/** The pill plus the one qualifier that action carries: FU number, hold
 *  reason, lost reason, or the raw string for `other`. */
function actionCell(e) {
  const action = e.action || "other";
  let extra = "";
  if (action === "fu_sent" && e.fu_count !== null && e.fu_count !== undefined) extra = `FU ${esc(String(e.fu_count))}`;
  else if (action === "hold" && e.hold_reason) extra = esc(e.hold_reason);
  else if (action === "lost" && e.lost_reason) extra = esc(e.lost_reason);
  else if (action === "other") {
    const raw = rawAction(e);
    extra = raw ? `<span class="dl-raw dl-mono">${esc(raw)}</span>` : "";
  }
  return `${dlPill(action, ACTION_TONES[action], ` data-action="${esc(action)}"`)}${
    extra ? ` <span class="dl-small">${extra}</span>` : ""
  }`;
}

/** One timeline entry. `applied: false` is the out-of-order case: the event is
 *  recorded but did not move the deal, and the row has to say so or the
 *  reader will look for a state change that never happened. */
function timelineRow(e) {
  const late = e.applied === false;
  const meta = [
    e.agent,
    e.phase,
    e.instantly_send_id ? `instantly ${e.instantly_send_id}` : null,
    e.run_id ? `run ${e.run_id}` : null,
  ]
    .filter(Boolean)
    .map(esc)
    .join(" · ");
  const applied = late
    ? `<strong>not applied</strong> — arrived after a newer event`
    : e.applied === true
      ? "applied"
      : "";
  return `<li class="dl-tl-row${late ? " is-late" : ""}" data-event="${esc(String(e.id || e.event_id || ""))}">
    <span class="dl-tl-when"><b>${esc(formatDateTime(e.occurred_at) || e.occurred_at || "—")}</b>${esc(dlAgo(e.minutes_ago))}</span>
    <span class="dl-tl-action">${actionCell(e)}</span>
    <span class="dl-tl-note">${esc(e.note || "")}
      <div class="dl-tl-meta">${meta}${meta && applied ? " · " : ""}${applied}</div></span>
  </li>`;
}

/** The chip in the "What the bot says" head: the one sub-flag a human has to
 *  act on, if any. Raised outranks held outranks failed. */
function dealFlagPill(d) {
  if (d.raised_at) return dlPill("raised to a human", "dead");
  if (d.hold_reason) return dlPill(`held · ${d.hold_reason}`, "warn");
  if (d.failed_at) return dlPill("last run failed", "dead");
  return "";
}

function dealBotPanel(d, lane) {
  const fu = Number(d.fu_count) || 0;
  const rows =
    kvRow("Status", dlStatusPill(d.status)) +
    kvRow("Lane", `${esc(lane ? lane.label : d.lane || "—")}${lane ? ` <span class="dl-small">(${esc(lane.brand)}${lane.pipeline_id ? ` · pipeline ${esc(String(lane.pipeline_id))}` : ""})</span>` : ""}`) +
    kvRow("Phase", `<span class="dl-mono">${esc(d.phase || "—")}</span>`) +
    kvRow(
      "Follow-ups",
      `${esc(String(fu))} of 5 <div class="st-bar dl-bar dl-bar-fu"><div class="st-bar-fill st-fill-ok" style="width:${Math.round((fu / 5) * 100)}%"></div></div>`,
    ) +
    kvRow("Raised", d.raised_at ? esc(dlAgo(d.raised_minutes_ago !== undefined ? d.raised_minutes_ago : null)) + (d.raised_minutes_ago === undefined ? esc(dlStamp(d.raised_at) || "") : "") : "not raised", !d.raised_at) +
    kvRow("Hold", d.hold_reason ? `<span class="dl-mono">${esc(d.hold_reason)}</span>` : "not held", !d.hold_reason) +
    kvRow("Last action", `<span class="dl-mono">${esc(d.last_action || "—")}</span>`) +
    (d.lost_reason ? kvRow("Lost reason", `<span class="dl-mono">${esc(d.lost_reason)}</span>`) : "") +
    kvRow("Person", d.person_email ? esc(d.person_email) : "—", !d.person_email) +
    kvRow("Events", `${dlNum(d.event_count)}${d.first_seen_at ? ` since ${esc(dlStamp(d.first_seen_at) || "")}` : ""}`) +
    kvRow("Last event", esc(dlAgo(d.last_event_minutes_ago)));
  return `<section class="panel"><div class="panel-head"><span class="panel-label">What the bot says</span>${dealFlagPill(d)}</div>
    <div class="kv-list dl-kv">${rows}</div></section>`;
}

function dealPipedrivePanel(d, drift) {
  const pd = d.pipedrive;
  if (!pd) {
    return `<section class="panel"><div class="panel-head"><span class="panel-label">What Pipedrive shows</span></div>
      <div class="stub dl-stub-sm"><p>Not seen by a reconcile yet. The nightly sweep fills this in.</p></div></section>`;
  }
  const flag = drift
    ? `<div class="notice notice-warn dl-notice"><div class="notice-ico">!</div><div><strong>Drift.</strong>
        The bot says <span class="dl-mono">${esc(drift.bot_value === null ? "nothing" : drift.bot_value)}</span>; Pipedrive shows
        <span class="dl-mono">${esc(drift.pipedrive_value === null ? "nothing" : drift.pipedrive_value)}</span>
        (${esc(drift.kind)}). Detected ${esc(dlStamp(drift.detected_at) || "—")}.</div></div>`
    : "";
  const rows =
    kvRow("Status", dlStatusPill(pd.status)) +
    kvRow("Stage", `${dlNum(pd.stage_id)}${pd.pipeline_id ? ` · pipeline ${esc(String(pd.pipeline_id))}` : ""}`) +
    kvRow("Owner", dlNum(pd.owner_id)) +
    kvRow("Title", esc(pd.title || "—")) +
    kvRow("Updated", esc(dlStamp(pd.updated_at) || "—"));
  return `<section class="panel"><div class="panel-head"><span class="panel-label">What Pipedrive shows</span>
    <span class="panel-note">reconciled ${esc(pd.seen_hours_ago === null || pd.seen_hours_ago === undefined ? "—" : pd.seen_hours_ago < 1 ? "under an hour ago" : agoFromMinutes(pd.seen_hours_ago * 60))}</span></div>
    ${flag}<div class="kv-list dl-kv">${rows}</div></section>`;
}

/** The whole /deals/:id body, from GET /api/deals/:id. */
function dealHtml(body) {
  const d = body.deal;
  const events = body.events || [];
  const lanes = (dealsUi.body && dealsUi.body.lanes) || [];
  const lane = lanes.find((l) => l.key === d.lane) || null;
  const trunc = body.events_truncated
    ? `<div class="notice notice-warn dl-notice"><div class="notice-ico">!</div><div>Only the newest
        ${esc(nfmt(events.length))} of ${dlNum(d.event_count)} events are shown.</div></div>`
    : "";
  return `<div class="dl-grid-deal">
    <div class="dl-col">${dealBotPanel(d, lane)}${dealPipedrivePanel(d, body.drift)}</div>
    <section class="panel"><div class="panel-head"><span class="panel-label">Timeline</span>
      <span class="panel-note">${esc(nfmt(events.length))} events, newest first</span></div>
      ${trunc}${
        events.length === 0
          ? `<div class="stub dl-stub-sm"><p>No events for this deal.</p></div>`
          : `<ul class="dl-tl">${events.map(timelineRow).join("")}</ul>`
      }</section>
  </div>`;
}

// ── Drift & untouched ────────────────────────────────────────────────────────

function driftRow(it) {
  return `<tr data-kind="${esc(it.kind)}">
    <td><a class="dl-deal" href="/deals/${esc(String(it.deal_id))}">#${esc(String(it.deal_id))}</a></td>
    <td>${dlLanePill(it.lane)}</td>
    <td>${dlPill(it.kind, DRIFT_KIND_TONES[it.kind], ` data-kind="${esc(it.kind)}"`)}</td>
    <td class="dl-mono">${it.bot_value === null || it.bot_value === undefined ? '<span class="cell-muted">no bot event</span>' : esc(it.bot_value)}</td>
    <td class="dl-mono">${it.pipedrive_value === null || it.pipedrive_value === undefined ? '<span class="cell-muted">not listed</span>' : esc(it.pipedrive_value)}</td>
    <td class="dl-muted">${esc(it.pd_title || "—")}</td>
  </tr>`;
}

function driftChip(kind, label, n) {
  const on = dealsUi.driftKind === kind;
  return `<button class="dl-chip${on ? " is-on" : ""}" type="button" data-drift-kind="${esc(kind)}"
    aria-pressed="${on ? "true" : "false"}">${esc(label)} ${esc(nfmt(n))}</button>`;
}

function driftTile(label, n, note, tone) {
  return `<div class="panel dl-tile"><div class="dl-stat${tone && n > 0 ? ` is-${tone}` : ""}"><b>${dlNum(n)}</b><span>${esc(label)}</span></div>
    <div class="dl-small">${esc(note)}</div></div>`;
}

/** The /deals/drift body, from GET /api/deals/drift. Items are filtered by
 *  kind here, in the browser, from one fetch — the list is capped upstream, so
 *  a chip is instant and costs no request. */
function driftHtml(body) {
  const run = body.run || null;
  const items = body.items || [];
  const by = { status: 0, stage: 0, untouched: 0, orphan: 0 };
  for (const it of items) if (by[it.kind] !== undefined) by[it.kind] += 1;
  const shown = dealsUi.driftKind ? items.filter((it) => it.kind === dealsUi.driftKind) : items;

  if (!run) {
    return `<div class="panel"><div class="stub"><h3>No reconcile has run yet</h3>
      <p>The nightly sweep compares every deal Outbound Deck knows against Pipedrive and lists the
      differences here. ${reconcileRunControl()}</p></div>${reconcileResultHtml()}</div>`;
  }
  const tiles = `<div class="dl-tiles">
    ${driftTile("Deals scanned", run.deals_scanned, `${dlStamp(run.started_at, true) || "—"} · ${run.outcome || "—"}`)}
    ${driftTile("Drift", by.status + by.stage, `${nfmt(by.status)} status · ${nfmt(by.stage)} stage`, "dead")}
    ${driftTile("Untouched", by.untouched, "open in Pipedrive, no bot event", "warn")}
    ${driftTile("Orphans", by.orphan, "known here, gone upstream")}
  </div>`;
  const chips = `<div class="dl-chips">
    ${driftChip("", "All", body.total === undefined ? items.length : body.total)}
    ${driftChip("status", "Status", by.status)}${driftChip("stage", "Stage", by.stage)}
    ${driftChip("untouched", "Untouched", by.untouched)}${driftChip("orphan", "Orphan", by.orphan)}
    <span class="dl-chips-right">${reconcileRunControl()}</span></div>${reconcileResultHtml()}`;
  const more =
    body.total !== undefined && body.total > items.length
      ? `<tr><td colspan="6" class="dl-muted dl-small">… ${esc(nfmt(body.total - items.length))} more not shown</td></tr>`
      : "";
  const table =
    shown.length === 0
      ? `<div class="stub dl-stub-sm"><p>${
          items.length === 0
            ? "No drift. Pipedrive and the bot agree on every deal in scope."
            : "Nothing of this kind in the last run."
        }</p></div>`
      : `<table class="tbl dl-tbl"><thead><tr><th>Deal</th><th>Lane</th><th>Kind</th>
          <th>Bot says</th><th>Pipedrive shows</th><th>Title</th></tr></thead>
          <tbody>${shown.map(driftRow).join("")}${more}</tbody></table>`;
  return `${tiles}<section class="panel"><div class="panel-head"><span class="panel-label">Drift &amp; untouched</span>
    <span class="panel-note">from the last reconcile · ${esc(dlStamp(run.started_at, true) || "—")}</span></div>
    ${chips}${table}</section>`;
}

// ── Cycle history ────────────────────────────────────────────────────────────

const CYCLE_QUOTE_MAX = 240;

/** One orchestrator cycle. The summary is a DATED QUOTE, never live state —
 *  the src/runstate.ts rule: an orchestrator's own account of itself was once
 *  wrong for twelve hours. */
function cycleRow(c) {
  const counts = Object.entries(c.counts || {})
    .filter(([, v]) => typeof v === "number")
    .map(([k, v]) => `<span>${esc(k.replace(/_/g, " "))} <b>${esc(nfmt(v))}</b></span>`)
    .join("");
  const q = c.summary ? String(c.summary) : "";
  const short = q.length > CYCLE_QUOTE_MAX ? `${q.slice(0, CYCLE_QUOTE_MAX - 1)}…` : q;
  return `<li class="dl-tl-row${c.budget_guard ? " is-guard" : ""}" data-cycle="${esc(String(c.id || ""))}">
    <span class="dl-tl-when"><b>${esc(formatDateTime(c.occurred_at) || c.occurred_at || "—")}</b>reported ${esc(dlAgo(c.minutes_ago))}</span>
    <span class="dl-tl-action">${dlLanePill(c.agent)}${c.budget_guard ? `<div class="dl-guard">budget guard</div>` : ""}</span>
    <span class="dl-tl-note">${counts ? `<div class="dl-counts">${counts}</div>` : ""}${
      q ? `<div class="dl-cycle-quote" title="${esc(q)}">“${esc(short)}”</div>` : ""
    }</span>
  </li>`;
}

function cyclesHtml(body) {
  const cycles = body.cycles || [];
  return `<section class="panel"><div class="panel-head"><span class="panel-label">Cycle history</span>
    <span class="panel-note">newest ${esc(nfmt(cycles.length))} orchestrator cycles across all lanes · each a dated quote, not live state</span></div>
    ${
      cycles.length === 0
        ? `<div class="stub dl-stub-sm"><p>No orchestrator has reported a cycle yet.</p></div>`
        : `<ul class="dl-tl dl-tl-cycles">${cycles.map(cycleRow).join("")}</ul>`
    }</section>`;
}

// ── Error and empty states ───────────────────────────────────────────────────

/** The 503 shape: D1 is unusable, so there is nothing to draw. Distinct from
 *  an agent failing to post, which never reaches this page at all. */
function dealsUnreachableHtml(body) {
  return `<div class="panel"><div class="stub"><h3>The database is unreachable</h3>
    <p>Deals are read from D1, which isn’t answering${
      body && body.last_error ? ` — <code>${esc(body.last_error)}</code>` : ""
    }. This is Outbound Deck, not the agents: nothing they post is lost, and their curl
    ignores the failure. <a href="/status">Check the Worker’s own status</a>.</p></div></div>`;
}

function dealsForbiddenHtml() {
  return `<div class="panel"><div class="stub"><h3>Only an administrator can see this</h3>
    <p>${esc(DEALS_WHY)} <a href="/status">Back to Status</a>.</p>
    <p class="dl-small dl-muted">GET /api/deals answered <span class="dl-mono">403 admin_required</span></p></div></div>`;
}

function dealsErrorHtml(code) {
  return `<div class="panel"><div class="stub"><h3>Couldn’t read deals</h3>
    <p><code>${esc(String(code))}</code> — this is Outbound Deck failing to answer, not the agents.
    <a href="/status">Check the Worker’s own status</a></p></div></div>`;
}

/** Mockup A: the first visit after deploy, before any agent has been wired. */
function dealsEmptyHtml(body) {
  return `<div class="panel dl-empty"><div class="stub"><h3>Nothing reported yet</h3>
    <p>No agent has posted an event to <code>POST /api/ingest/sdr-event</code>. The lanes below fill
    in as soon as <code>handle-sdr-prospect</code> runs start posting — see <strong>DEPLOY.md</strong>
    for the one curl each run appends.</p>
    <p class="dl-small">Unknown lanes are accepted and dropped, never rejected: check
    <code>rejections_24h_by_code.unknown_agent</code> on <a href="/status">Status</a> if events are
    being sent and nothing appears here.</p></div></div>
    <div class="dl-grid-3">${(body.lanes || []).map(laneCard).join("")}</div>
    <div class="dl-grid-2">${raisedPanel(body)}${reconcilePanel(body.reconcile)}</div>`;
}

/** The whole overview body, pure. `lanes` absent is the 503 shape. */
function dealsHtml(body) {
  body = body || {};
  if (!Array.isArray(body.lanes)) return dealsUnreachableHtml(body);
  if (!body.totals || body.totals.deals === 0) return dealsEmptyHtml(body);
  return `${dealsHeadline(body)}
    <div class="dl-grid-3">${body.lanes.map(laneCard).join("")}</div>
    <div class="dl-grid-2">${raisedPanel(body)}<div class="dl-col">${lostPanel(body)}${reconcilePanel(body.reconcile)}</div></div>`;
}

function dealsSkeleton() {
  const card = `<div class="panel dl-lane"><span class="sk" style="width:38%"></span>
    <span class="sk" style="width:62%;height:18px"></span><span class="sk" style="width:52%"></span></div>`;
  return `<div class="dl-grid-3">${card}${card}${card}</div>`;
}

// ── Paint ────────────────────────────────────────────────────────────────────

function paintDeals(body) {
  dealsUi.body = body;
  const stamp = $("#dl-stamp");
  if (stamp) stamp.textContent = "Checked just now";
  dlSet(dealsHtml(body));
}

function paintDrift(body) {
  dealsUi.drift = body;
  dlSet(driftHtml(body));
}

function paintDeal(body) {
  const d = body.deal || {};
  const sub = $("#dl-sub");
  if (sub) {
    sub.innerHTML = `<a href="/deals">← Deals</a> · ${esc(d.lane || "—")}${
      d.pipedrive && d.pipedrive.title ? ` · ${esc(d.pipedrive.title)}` : d.person_email ? ` · ${esc(d.person_email)}` : ""
    }`;
  }
  dlSet(dealHtml(body));
}

/** Redraws the current screen from the LAST BODY RECEIVED, no network — so
 *  pressing "Run reconcile now" looks like it did something at once. */
function repaintDeals() {
  if (dealsUi.screen === "drift" && dealsUi.drift) return paintDrift(dealsUi.drift);
  if (dealsUi.screen === "overview" && dealsUi.body) return paintDeals(dealsUi.body);
}

// ── The views ────────────────────────────────────────────────────────────────

const DEALS_SUBS = {
  overview: "What the SDR bot fleet has done to each Pipedrive deal — and what Pipedrive shows.",
  drift: `<a href="/deals">← Overview</a> · reconcile findings`,
  cycles: `<a href="/deals">← Overview</a> · cycle history`,
  deal: `<a href="/deals">← Deals</a>`,
};

/** One chrome for four screens. Mounted per screen (the sub-line and title
 *  differ), body repainted by the poll. */
function mountDeals(screen, title) {
  const key = `deals:${screen}`;
  if (state.mounted === key && dealsUi.screen === screen) return;
  state.mounted = key;
  dealsUi.screen = screen;
  dealsUi.reconcileResult = null;
  dealsUi.driftKind = "";
  renderShell(
    "deals",
    `<div class="page-head">
      <div>
        <h1 class="page-title">${esc(title)}</h1>
        <div class="page-sub" id="dl-sub">${DEALS_SUBS[screen]}</div>
      </div>
      <div class="head-right">
        <span class="st-stamp" id="dl-stamp" role="status" aria-live="polite"></span>
        <button class="btn-ghost" id="dl-refresh" type="button">
          ${STATUS_ICONS.refresh}<span>Refresh</span></button>
      </div>
    </div>
    <div id="dl-body">${dealsSkeleton()}</div>`,
  );
  $("#dl-refresh").addEventListener("click", () => loadDealsScreen());
  // DELEGATED on the container: #dl-body survives every repaint, the buttons
  // inside it do not.
  $("#dl-body").addEventListener("click", (ev) => {
    const run = ev.target.closest("[data-reconcile-run]");
    if (run && !run.disabled) return runReconcileNow();
    const chip = ev.target.closest("[data-drift-kind]");
    if (chip) {
      dealsUi.driftKind = chip.getAttribute("data-drift-kind");
      repaintDeals();
    }
  });
}

function viewDeals(screen) {
  mountDeals(screen || "overview", "Deals");
  loadDealsScreen();
}

function viewDealDetail(id) {
  dealsUi.dealId = String(id);
  mountDeals("deal", `Deal #${id}`);
  loadDealsScreen();
}

function scheduleDealsPoll() {
  clearTimeout(dealsTimer);
  dealsTimer = setTimeout(() => {
    if (!String(state.mounted || "").startsWith("deals:")) return;
    loadDealsScreen();
  }, DEALS_POLL_MS);
}

/** One GET, with the three failure shapes every screen shares: 403 (the API
 *  disagrees with the rail about who this is), 503 (D1), anything else. */
async function dealsGet(path) {
  const res = await api(path);
  let body = null;
  try {
    body = await res.json();
  } catch (err) {
    body = null;
  }
  return { status: res.status, body: body || {} };
}

function dealsFailureHtml(status, body) {
  if (status === 403) return dealsForbiddenHtml();
  if (status === 503) return dealsUnreachableHtml(body);
  return dealsErrorHtml((body && body.error) || `http_${status}`);
}

async function loadDealsScreen() {
  const screen = dealsUi.screen;
  const key = state.mounted;
  const stamp = $("#dl-stamp");
  if (stamp) stamp.textContent = "Checking…";
  try {
    if (screen === "deal") {
      const { status, body } = await dealsGet(`/api/deals/${encodeURIComponent(dealsUi.dealId)}`);
      if (state.mounted !== key) return;
      if (status === 404) {
        dlSet(`<div class="panel"><div class="stub"><h3>No such deal</h3>
          <p>No agent has reported deal #${esc(dealsUi.dealId)}. <a href="/deals">Back to Deals</a></p></div></div>`);
      } else if (status !== 200) dlSet(dealsFailureHtml(status, body));
      else paintDeal(body);
    } else if (screen === "drift") {
      const { status, body } = await dealsGet("/api/deals/drift?limit=500");
      if (state.mounted !== key) return;
      if (status !== 200) dlSet(dealsFailureHtml(status, body));
      else paintDrift(body);
    } else if (screen === "cycles") {
      // The overview already carries the newest cycles (§4.2); a dedicated
      // route is used when the Worker has one and the overview otherwise.
      let r = await dealsGet("/api/deals/cycles");
      if (r.status === 404) r = await dealsGet("/api/deals");
      if (state.mounted !== key) return;
      if (r.status !== 200) dlSet(dealsFailureHtml(r.status, r.body));
      else dlSet(cyclesHtml(r.body));
    } else {
      const { status, body } = await dealsGet("/api/deals");
      if (state.mounted !== key) return;
      if (status === 503) paintDeals(body);
      else if (status !== 200) dlSet(dealsFailureHtml(status, body));
      else paintDeals(body);
    }
  } catch (err) {
    if (err.message === "unauthenticated") return;
    if (state.mounted !== key) return;
    dlSet(dealsErrorHtml(err.message));
  }
  if (stamp && stamp.textContent === "Checking…") stamp.textContent = "Checked just now";
  scheduleDealsPoll();
}
