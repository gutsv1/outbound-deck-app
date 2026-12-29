/* Outbound Deck SPA — the Agents screen.
 *
 * A fifth plain script in the same global scope as app.js / detail.js /
 * invites.js / status.js, loaded after app.js so esc() / api() / nfmt() /
 * renderShell() are in scope at call time. agoFromMinutes() comes from
 * status.js, which loads before this one.
 *
 * ── WHAT THIS SCREEN IS FOR ────────────────────────────────────────────────
 *
 * Six JetHatch agents run the SDR orchestrator loops. One of them had a
 * sub-agent wedged on a single deal for twelve hours — 1144 queued items
 * stuck behind it — and nobody noticed, because the agent reported `running`
 * the whole time and its uptime kept climbing. Every field the API serves
 * directly said it was fine.
 *
 * So this screen is not a list of fields. It draws the DERIVED state, it puts
 * the broken agents first, and it says how long each one has been that way.
 *
 * ── THE ONE RULE ───────────────────────────────────────────────────────────
 *
 * NO JUDGEMENT IS MADE IN THIS FILE. `state` is decided on the server
 * (agentState() in src/agents.ts) and arrives already sorted; this file maps a
 * state onto a class name and a word. A threshold implemented twice is a
 * threshold that will disagree with itself, and only the server's copy can be
 * unit tested.
 */

"use strict";

/** Matched to FLEET_TTL_SECONDS (60) on the server, and 30s for the same
 *  reason STATUS_POLL_MS is: a poll interval EQUAL to the TTL calls upstream
 *  on almost every tick, which is what the cache exists to prevent. Landing
 *  twice per TTL means every other load is free. */
const AGENTS_POLL_MS = 30000;

/** Cleared on every mount — navigating away does not tear this file down, and
 *  a timer left running would poll from a screen nobody is looking at and
 *  write into a DOM that has been replaced. */
let agentsTimer = null;

/** THE STATE TABLE. One row per state the server can send.
 *
 *  `tone` is a class name, never a decision. `why` is the sentence under the
 *  chip: a chip that says "Quiet" and nothing else makes the reader go and
 *  learn what the threshold was, and the whole point is that they should not
 *  have to. An unknown state renders as itself rather than being mapped onto
 *  a guess — the same rule PILLS follows in app.js. */
const AGENT_STATES = {
  errored: { text: "Errored", tone: "dead", why: "The agent reported an error" },
  quiet: { text: "Quiet", tone: "dead", why: "Nothing touched in over 2 hours" },
  stalled: { text: "Stalled", tone: "warn", why: "No activity for over 30 minutes" },
  burning: { text: "Burning context", tone: "warn", why: "Close to the session token limit" },
  stopped: { text: "Stopped", tone: "muted", why: "Not running" },
  ok: { text: "Working", tone: "ok", why: "Active in the last 30 minutes" },
};

function agentChip(state) {
  const s = AGENT_STATES[state];
  if (!s) return `<span class="pill pill-muted">${esc(state)}</span>`;
  return `<span class="pill ag-${s.tone}" data-state="${esc(state)}">${esc(s.text)}</span>`;
}

/** `117 days`, `4 hours`, `12 minutes`. Uptime is a DURATION, not an age, so
 *  it does not get the "ago" that agoFromMinutes() adds. */
function duration(mins) {
  if (mins === null || mins === undefined) return null;
  if (mins < 60) return mins === 1 ? "1 minute" : `${nfmt(mins)} minutes`;
  const h = Math.floor(mins / 60);
  if (h < 48) return h === 1 ? "1 hour" : `${h} hours`;
  return `${nfmt(Math.floor(h / 24))} days`;
}

/** `20.0K / 200K` — the shape a context window has to be shown in. */
function tokens(used, max) {
  if (used === null || used === undefined) return "—";
  return max === null || max === undefined
    ? esc(compact(used))
    : `${esc(compact(used))} <span class="ag-of">of</span> ${esc(compact(max))}`;
}

/** ── IS THE ORCHESTRATOR ACTUALLY RUNNING ──────────────────
 *
 *  A SECOND, SEPARATE VERDICT on the same row, not a replacement for the
 *  health chip. They answer different questions and can legitimately
 *  disagree: the agent whose orchestrator is wedged reads `ok` on the left —
 *  its session IS moving — and `Stalled` here. Collapsing them into one chip
 *  would have to pick a winner, and picking the health state is exactly how
 *  the twelve-hour hang stayed invisible.
 *
 *  `why` is written to be read by somebody who has not been told what the
 *  rule is. "Idle between cycles" must not look like a fault: it is the
 *  ordinary state of a healthy SDR orchestrator and it is deliberately the
 *  only non-ok state here that is toned `ok`. */
const RUN_STATES = {
  working: { text: "Working", tone: "ok", why: "The orchestrator is using CPU right now" },
  idle: { text: "Idle between cycles", tone: "ok", why: "Nothing running — normal between cycles" },
  stalled: {
    text: "Stalled",
    tone: "dead",
    why: "Its session says it is working, but the CPU has been idle",
  },
  down: { text: "Down", tone: "muted", why: "Not running" },
};

/** The `down` reasons need three different sentences. `metrics_unreachable`
 *  in particular is OUR call failing, not the agent falling over — saying
 *  "Down" flatly there would report an API blip as an outage. */
const RUN_REASONS = {
  agent_not_running: "The agent itself is not running",
  metrics_unreachable: "Couldn’t read this agent’s CPU — it may be fine",
  no_reading_yet: "No CPU reading taken yet",
};

/** A CPU sample is a POINT IN TIME and is labelled as one. Sub-minute reads
 *  as "just now" rather than "0 minutes ago", which reads as a bug. */
function readAgo(mins) {
  if (mins === null || mins === undefined) return "";
  return mins < 1 ? "just now" : agoFromMinutes(Math.floor(mins));
}

/** The run-state strip. */
function agentRun(a) {
  const r = a.run;
  if (!r) return "";
  const s = RUN_STATES[r.state] || { text: r.state, tone: "muted", why: "" };
  const why = (r.reason && RUN_REASONS[r.reason]) || s.why;

  // The evidence, in the row, so the verdict is auditable from the page. A
  // stall that is BUILDING is worth seeing before it trips — "2 of 3" tells
  // the reader the rule is watching and how close it is. The denominator is
  // the server's STALL_SAMPLES, never a number repeated in this file.
  const streak =
    r.zero_streak > 0 && r.state !== "down"
      ? `<span class="ag-run-streak${r.state === "stalled" ? " is-dead" : ""}">${esc(
          String(r.zero_streak),
        )} of ${esc(String(r.stall_samples))} idle readings</span>`
      : "";

  // "CPU — · read just now" claims a reading that did not happen. When the
  // metrics call failed we TRIED just now and got nothing, and the sentence
  // has to say that — found by rendering, like most of this file's wording.
  const unread = r.cpu_usage === null || r.cpu_usage === undefined;
  const cpu = unread ? "—" : `${esc(r.cpu_usage.toFixed(1))}%`;
  const when =
    r.sampled_minutes_ago === null
      ? ""
      : ` · ${unread ? "last tried" : "read"} ${esc(readAgo(r.sampled_minutes_ago))}`;

  return `<div class="ag-run ag-run-${s.tone}">
    <div class="ag-run-head">
      <span class="ag-run-label">Orchestrator</span>
      <span class="pill ag-${s.tone}" data-run="${esc(r.state)}">${esc(s.text)}</span>
      ${streak}
      <span class="ag-run-cpu">CPU <strong>${cpu}</strong>${when}</span>
    </div>
    <div class="ag-run-why">${esc(why)}</div>
    ${agentNote(a)}
  </div>`;
}

/** WHAT IT SAID IT WAS DOING — and nothing at all when it cannot be read.
 *
 *  Rendered as a QUOTE with the time it was written, never as a status field.
 *  The whole reason this page exists is that an orchestrator's own account of
 *  itself was wrong for twelve hours; presenting that account as live state
 *  would rebuild the trap. As «said 4 minutes ago: “…”» it is evidence the
 *  reader weighs against the CPU reading beside it.
 *
 *  Returns "" for every failure — no message, nothing parseable, a quote too
 *  old. Not a dash, not "unknown", not an error. A parser that cannot read
 *  today's wording has nothing to say. */
function agentNote(a) {
  const n = a.note;
  if (!n) return "";
  return `<div class="ag-note">
    <span class="ag-note-when">Last reported ${esc(readAgo(n.minutes_ago))}</span>
    ${n.summary ? `<span class="ag-note-sum">${esc(n.summary)}</span>` : ""}
    <span class="ag-note-quote" title="${esc(n.quote)}">“${esc(n.quote)}”</span>
  </div>`;
}

/** ── "RUN ORCHESTRATOR" ────────────────────────────────────
 *
 *  The one control in this product that makes something happen to a
 *  production agent. Nothing below decides anything: `available`, `blocked`,
 *  `cooldown_minutes`, `variant` and the message text all arrive from
 *  agentNudge() in src/agents.ts, for the reason at the top of this file and
 *  one more — the message is chosen on the server so that this endpoint can
 *  never become a relay for text a browser supplied (src/nudge.ts).
 *
 *  What this file DOES own is the wording of the confirmation, and that is
 *  the part worth being careful about. */

/** Per-agent UI state that must SURVIVE A REPAINT. The list re-renders every
 *  30s from innerHTML, so anything held in the DOM alone — the outcome of a
 *  nudge, the fact that one is in flight — would vanish on the next poll,
 *  under the reader, seconds after they acted. */
const nudgeUi = { confirming: null, busy: null, results: new Map(), deferred: null };

/** Escape closes the confirmation. A dialog for something this consequential
 *  has to be dismissable the way every other dialog is, without hunting for
 *  the one button that cancels.
 *
 *  Bound ONCE, at load, rather than on each mount: this file is evaluated once
 *  per page load but viewAgents() runs again on every visit to the screen, so
 *  binding it there would stack another listener on `document` each time
 *  somebody navigated back. It costs nothing on the other screens — with no
 *  dialog open it does nothing at all. */
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && nudgeUi.confirming) closeNudgeConfirm();
});

/** THE TWO ACTIONS, IN THE WORDS THE ADMIN IS ASKED TO AGREE TO.
 *
 *  These are materially different things to do to a production orchestrator
 *  and the dialog has to say WHICH ONE is about to happen — a confirmation
 *  that describes the other action is worse than no confirmation, because it
 *  collects consent for something that will not occur.
 *
 *  `verb` is the confirm button's own label rather than a bare "Confirm", so
 *  the last thing under the pointer still names the action.
 *  `tag` is the same distinction on the row itself, before the dialog opens. */
const NUDGE_KINDS = {
  idle: {
    tag: "plain nudge",
    title: "Start this orchestrator's next cycle?",
    lede: "This agent is idle between cycles — which is its normal state.",
    what: `It will be asked to begin its next cycle now instead of when it
      would have. No diagnosis is sent, because there is nothing wrong with it.`,
    verb: "Send the nudge",
  },
  stalled: {
    tag: "recovery instruction",
    title: "Send the recovery instruction to this orchestrator?",
    lede: "This agent's orchestrator is STALLED — its session reports activity while its CPU has been idle.",
    what: `It will be told to check for a sub-agent running past its spawn
      timeout, cancel it, push that item to the FAILED queue rather than
      marking it done, and carry on. This is not a plain nudge: a plain nudge
      would stack another instruction behind whatever it is wedged on.`,
    verb: "Send the recovery instruction",
  },
};

function nudgeKind(variant) {
  return NUDGE_KINDS[variant] || NUDGE_KINDS.idle;
}

/** WHY THE BUTTON IS DISABLED, ALWAYS IN WORDS BESIDE IT.
 *
 *  A disabled control that does not say why is a control that looks broken.
 *  `cooldown` is the only one that is temporary, so it is the only one that
 *  carries a number — and the number comes from the server, which measures it
 *  against the last DELIVERED nudge and is the only copy that can hold across
 *  two browsers. */
function nudgeBlockedWhy(n) {
  if (n.blocked === "cooldown") {
    const m = n.cooldown_minutes;
    return `Already nudged — can be run again in ${esc(String(m))} ${m === 1 ? "minute" : "minutes"}`;
  }
  if (n.blocked === "no_orchestrator_session") {
    return "No orchestrator session to post into — this agent has no loop to restart";
  }
  if (n.blocked === "unconfigured") return "JetHatch isn’t configured on this Worker";
  return "";
}

/** The failure codes src/jethatch.ts and the route produce, as sentences.
 *  An unrecognised code is shown AS ITSELF rather than mapped onto a guess —
 *  the same rule AGENT_STATES follows. */
const NUDGE_ERRORS = {
  jethatch_key_rejected: "JetHatch rejected the API key for writing — it can read the fleet but not post.",
  jethatch_session_not_found: "That session no longer exists upstream. Refresh and try again.",
  jethatch_rate_limited: "JetHatch is rate-limiting this Worker. Try again shortly.",
  jethatch_unconfigured: "No JetHatch API key is set on this Worker.",
  no_orchestrator_session: "This agent has no orchestrator session to post into.",
  agent_unknown: "This agent isn’t in the fleet snapshot. Refresh the page first.",
  admin_required: "Only an administrator can run an orchestrator.",
  nudge_unavailable: "Outbound Deck’s own database didn’t answer. Nothing was sent.",
};

function nudgeErrorText(code) {
  if (!code) return "It didn’t go through.";
  if (NUDGE_ERRORS[code]) return NUDGE_ERRORS[code];
  if (String(code).startsWith("jethatch_unreachable")) {
    return "JetHatch couldn’t be reached, so nothing was sent.";
  }
  return String(code);
}

/** WHO ALREADY POKED THIS AGENT — "Nudged by toby@westpeak.example 4 minutes ago".
 *
 *  The single most valuable line in this block, and the reason the server
 *  keeps a table rather than a counter. Two admins watching a stalled fleet
 *  is the ordinary case, not the exotic one: the second one to arrive has to
 *  be able to SEE that the first has already acted, thirty seconds earlier,
 *  or they send the same instruction again.
 *
 *  A FAILED nudge renders here too, and says so. It is not a cooldown — the
 *  server deliberately does not start one for a post that delivered nothing —
 *  so the line has to make clear that the work was NOT started, otherwise it
 *  reads as "somebody has this in hand" when nobody does. */
function nudgeLast(n, suppressed) {
  const last = n.last;
  if (!last) return "";
  // NOT TWICE. When this browser is showing the outcome of a nudge it just
  // sent, that banner and this line are describing the SAME event -- and in
  // the failure case both spell out the whole error sentence, one above the
  // other. The banner is the more specific of the two, so the record line
  // stands down until it clears. Another admin's browser has no banner and
  // still sees the line, which is the case it exists for.
  if (suppressed) return "";
  const when = agoFromMinutes(n.last_minutes_ago) || "just now";
  const kind = nudgeKind(last.variant).tag;
  if (last.ok) {
    // The "·" is load-bearing. Without it the line renders as "Nudged by
    // toby@westpeak.example just now recovery instruction", which reads as one
    // run-on sentence -- the pill is only visually separated, and the sentence
    // has to hold up as words too. Found by rendering it.
    return `<div class="ag-nudge-last">
      <span class="ag-nudge-dot is-ok"></span>Nudged by <strong>${esc(last.nudged_by)}</strong>
      ${esc(when)} · <span class="ag-nudge-kind">${esc(kind)}</span></div>`;
  }
  return `<div class="ag-nudge-last is-bad">
    <span class="ag-nudge-dot is-bad"></span><strong>${esc(last.nudged_by)}</strong> tried
    ${esc(when)} and it did not go through — <span class="ag-nudge-err">${esc(
      nudgeErrorText(last.error),
    )}</span> <span class="ag-nudge-kind">nothing was started</span></div>`;
}

/** The outcome of a nudge THIS BROWSER just sent, held in nudgeUi.results so
 *  it survives the 30s repaint that would otherwise erase it mid-read. */
function nudgeResult(id) {
  const r = nudgeUi.results.get(id);
  if (!r) return "";
  return `<div class="ag-nudge-result is-${r.ok ? "ok" : "bad"}" role="status">${r.html}</div>`;
}

/** The block itself. Rendered on EVERY row, disabled ones included: a row
 *  where the control is simply absent cannot say why it is absent. */
function nudgeBlock(a) {
  const n = a.nudge;
  if (!n) return "";
  const busy = nudgeUi.busy === a.id;
  const why = nudgeBlockedWhy(n);
  // WHICH MESSAGE THIS WOULD SEND, on the row, before anything is clicked.
  // The dialog says it too, but a reader scanning the page should not have to
  // open a modal to learn that one of these six buttons does something
  // different from the other five.
  const tag = n.available
    ? `<span class="ag-nudge-will">sends the ${esc(nudgeKind(n.variant).tag)}</span>`
    : "";
  return `<div class="ag-nudge">
    <div class="ag-nudge-act">
      <button class="btn-nudge" type="button" data-nudge="${esc(a.id)}"
        ${n.available && !busy ? "" : "disabled"}>${busy ? "Sending…" : "Run orchestrator"}</button>
      ${tag}${why ? `<span class="ag-nudge-why">${why}</span>` : ""}
    </div>
    ${nudgeLast(n, nudgeUi.results.has(a.id))}${nudgeResult(a.id)}
  </div>`;
}

// ── The view ────────────────────────────────────────────────────────────────

function viewAgents() {
  if (state.mounted !== "agents") {
    state.mounted = "agents";
    renderShell(
      "agents",
      `<div class="page-head">
        <div>
          <h1 class="page-title">Agents</h1>
          <div class="page-sub">The JetHatch agents running the SDR orchestrator loops.</div>
        </div>
        <div class="head-right">
          <span class="st-stamp" id="ag-stamp" role="status" aria-live="polite"></span>
          <button class="btn-ghost" id="ag-refresh" type="button">
            ${STATUS_ICONS.refresh}<span>Refresh</span></button>
        </div>
      </div>
      <div id="ag-body">${agentsSkeleton()}</div>`,
    );
    $("#ag-refresh").addEventListener("click", () => loadAgents());

    // DELEGATED, on the container rather than the buttons. #ag-body survives
    // every repaint; the rows inside it do not, so a listener bound to a
    // button would be thrown away by the next poll — silently, leaving a
    // control that looks live and does nothing.
    $("#ag-body").addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-nudge]");
      if (btn && !btn.disabled) openNudgeConfirm(btn.getAttribute("data-nudge"));
    });
    nudgeHost().addEventListener("click", (ev) => {
      const send = ev.target.closest("[data-nudge-send]");
      if (send) return sendNudge(send.getAttribute("data-nudge-send"));
      if (ev.target.closest("[data-nudge-close]")) closeNudgeConfirm();
    });
  }

  // A fresh mount starts with no outcomes and no open dialog: last visit's
  // "Sent the recovery instruction" must not greet the next one.
  nudgeUi.results.clear();
  nudgeUi.confirming = null;
  nudgeUi.deferred = null;
  dialogScrollLock(false);
  nudgeHost().innerHTML = "";

  loadAgents();
}

function scheduleAgentsPoll() {
  clearTimeout(agentsTimer);
  agentsTimer = setTimeout(() => {
    if (state.mounted !== "agents") return;
    loadAgents();
  }, AGENTS_POLL_MS);
}

async function loadAgents() {
  const stamp = $("#ag-stamp");
  if (stamp) stamp.textContent = "Checking…";

  let body;
  try {
    const res = await api("/api/agents");
    body = await res.json();
    // A 503 from this route means D1 is unusable — OUR infrastructure, and a
    // payload rather than a failure. An upstream JetHatch outage never gets
    // here at all: it arrives as a 200 with `last_error` set, because a third
    // party being down must not make this screen look broken.
    if (!res.ok && res.status !== 503) {
      throw new Error((body && body.error) || `http_${res.status}`);
    }
  } catch (err) {
    if (err.message === "unauthenticated") return;
    if (state.mounted !== "agents") return;
    if (stamp) stamp.textContent = "";
    $("#ag-body").innerHTML = `<div class="panel"><div class="stub">
      <h3>Couldn’t read the fleet</h3>
      <p>${esc(String(err.message))} — this is Outbound Deck failing to answer, not
      JetHatch. <a href="/status">Check the Worker’s own status</a></p></div></div>`;
    scheduleAgentsPoll();
    return;
  }

  if (state.mounted !== "agents") return;

  paintAgents(body);
  scheduleAgentsPoll();
}

function agentsSkeleton() {
  const row = `<div class="ag-card"><span class="sk" style="width:38%"></span>
    <span class="sk" style="width:62%;height:18px"></span></div>`;
  return `<div class="ag-list">${row}${row}${row}</div>`;
}

/** THE HEADLINE. A count, in a sentence, above the list.
 *
 *  This exists because of the failure mode the brief names: a wall of green
 *  tiles that buries the one broken agent. The reader should not have to audit
 *  six cards to learn the answer is "one of them is stuck" — and when nothing
 *  is wrong, "All 6 working" is a far better thing to read than six tiles they
 *  still have to check. */
function agentsHeadline(body) {
  const n = body.needs_attention;
  const total = body.agents.length;
  if (total === 0) return "";
  const text =
    n === 0
      ? `All ${nfmt(total)} agents working`
      : `${nfmt(n)} of ${nfmt(total)} ${n === 1 ? "agent needs" : "agents need"} attention`;
  // NAMED SEPARATELY, because "needs attention" does not say WHAT and this is
  // the one the page was rebuilt for. A stalled orchestrator is the finding a
  // reader must not have to open a row to discover.
  const stalled = body.run_stalled;
  const orch =
    stalled > 0
      ? `<span class="ag-headline-sub">${esc(nfmt(stalled))} ${
          stalled === 1 ? "orchestrator is" : "orchestrators are"
        } stalled</span>`
      : "";
  return `<div class="ag-headline ${n === 0 ? "is-ok" : "is-bad"}">
    <span class="ag-headline-dot"></span>${esc(text)}${orch}</div>`;
}

/** THE UPSTREAM FAILURE BANNER — the fail-soft contract, drawn.
 *
 *  It is a banner ABOVE the list rather than a replacement for it, because a
 *  failed refresh keeps the last known fleet (src/agents.ts) and stale agents
 *  with a date on them are worth more than an empty screen. `configured:
 *  false` is a DIFFERENT sentence from a failed call: one is a deploy step
 *  nobody has done, the other is something that broke. */
function agentsError(body) {
  if (body.configured === false) {
    return `<div class="notice notice-warn"><div class="notice-ico">!</div>
      <div><strong>JetHatch isn’t configured.</strong> No API key is set on this
      Worker, so the fleet cannot be read. Nothing else on Outbound Deck is
      affected.</div></div>`;
  }
  if (!body.last_error) return "";
  // "Showing the fleet as it was just now" beside "couldn't reach JetHatch"
  // reads as a contradiction, so under a minute drops the age rather than
  // printing one that argues with the sentence next to it.
  const stale =
    body.observed_minutes_ago === null
      ? "Nothing has been read yet."
      : body.observed_minutes_ago < 1
        ? "Showing the last good reading."
        : `Showing the fleet as it was ${esc(agoFromMinutes(body.observed_minutes_ago))}.`;
  return `<div class="notice notice-bad"><div class="notice-ico">!</div>
    <div><strong>Couldn’t reach JetHatch.</strong> ${stale}
    <span class="notice-detail"><code>${esc(body.last_error)}</code></span></div></div>`;
}

/** The session line: WHEN THE SDR LOOP LAST MOVED, which is the only evidence
 *  a `running` agent has stopped working.
 *
 *  `is_orchestrator` is rendered because "the SDR loop last moved 4 minutes
 *  ago" and "somebody chatted with it 4 minutes ago" are different claims and
 *  the page must not pass one off as the other. */
function agentSession(a) {
  if (a.session === null) {
    const why = a.session_error
      ? `Couldn’t read its sessions — <code>${esc(a.session_error)}</code>`
      : "No sessions yet";
    return `<div class="ag-session is-empty">${why}</div>`;
  }

  const s = a.session;
  const pct = s.token_percent;
  // THE COLOUR FOLLOWS THE SERVER'S SIGNAL, not a threshold repeated here.
  // Writing `pct >= 80` in this file would be a second copy of
  // BURNING_PERCENT, free to drift from the one in src/agents.ts that the
  // chip and the sort order both use — and only that one can be tested.
  const fill = pct === null ? "none" : a.signals.burning ? "red" : "ok";
  return `<div class="ag-session">
    <div class="ag-session-head">
      <span class="ag-session-title" title="${esc(s.title)}">${esc(s.title)}</span>
      ${s.is_orchestrator ? "" : '<span class="ag-tag">not an orchestrator session</span>'}
    </div>
    <div class="ag-metrics">
      <div class="ag-metric">
        <span class="ag-metric-label">Last activity</span>
        <span class="ag-metric-value">${esc(agoFromMinutes(s.idle_minutes) || "—")}</span>
      </div>
      <div class="ag-metric">
        <span class="ag-metric-label">Tool calls</span>
        <span class="ag-metric-value">${
          s.tool_call_count === null ? "—" : esc(nfmt(s.tool_call_count))
        }</span>
      </div>
      <div class="ag-metric ag-metric-wide">
        <span class="ag-metric-label">Context
          ${pct === null ? "" : `<span class="ag-pct is-${fill}">${esc(String(pct))}%</span>`}
        </span>
        <span class="ag-metric-value">${tokens(s.token_used, s.token_max)}</span>
        ${/* FILLS as the window is CONSUMED — the opposite of the quota bar on
              Status, deliberately. That one shows budget remaining and empties
              as it is spent; this one shows a window filling up toward a wall,
              and those are the right metaphors for the two things. */
          pct === null
            ? ""
            : `<div class="st-bar ag-bar"><div class="st-bar-fill st-fill-${fill}"
                 style="width:${esc(String(Math.max(2, pct)))}%"></div></div>`
        }
      </div>
    </div>
  </div>`;
}

/** One agent. A full-width row rather than a tile in a grid, because the
 *  reading order is the severity order — the broken one is at the top and has
 *  to be unmissable there, which a three-across grid of equal squares would
 *  throw away. */
function agentCard(a) {
  const s = AGENT_STATES[a.state] || { tone: "muted", why: "" };
  // THE CARD'S EDGE FOLLOWS THE WORSE OF THE TWO VERDICTS. A stalled
  // orchestrator is usually `ok` by the health rules, and a green left edge on
  // the one row that matters would undo what the sort just did — the reader
  // scans edges before they read chips.
  const tone = a.run && a.run.state === "stalled" ? "dead" : s.tone;
  const specs = [
    a.cores === null ? null : `${esc(nfmt(a.cores))} cores`,
    a.memory === null ? null : `${esc(nfmt(a.memory))}GB`,
  ]
    .filter(Boolean)
    .join(" · ");

  // The SECOND signal, when there is one. The chip shows the state that won;
  // an agent can be wedged AND about to run out of context, and dropping the
  // second fact because the first outranked it would hide half the problem.
  const also =
    a.signals.burning && a.state !== "burning"
      ? `<span class="ag-also">also burning context</span>`
      : "";

  const error = a.error_message
    ? `<div class="ag-error"><span class="ag-error-label">Error${
        a.last_error_minutes === null ? "" : ` · ${esc(agoFromMinutes(a.last_error_minutes))}`
      }</span><code>${esc(a.error_message)}</code></div>`
    : "";

  return `<article class="ag-card ag-${tone}" data-agent="${esc(a.name)}">
    <div class="ag-card-head">
      <div class="ag-id">
        <span class="ag-name">${esc(a.name)}</span>
        <span class="ag-specs">${esc(a.status)}${specs ? ` · ${specs}` : ""}${
          a.uptime_minutes === null ? "" : ` · up ${esc(duration(a.uptime_minutes))}`
        }</span>
      </div>
      <div class="ag-state">${agentChip(a.state)}${also}</div>
    </div>
    <div class="ag-why">${esc(s.why)}${
      // THE DURATION, beside the two states whose evidence IS a duration.
      // "Quiet" is a word; "Quiet, 12 hours" is what makes a twelve-hour hang
      // impossible to skim past, and it is most of why this page works.
      //
      // Only stalled and quiet. A burning agent's idle time is 0 minutes and
      // has nothing to do with why it is flagged — "Close to the session token
      // limit — 0 minutes" is a sentence that reads as a bug. An errored one
      // already carries its own timestamp in the block below.
      (a.state === "stalled" || a.state === "quiet") && a.idle_minutes !== null
        ? ` — <strong>${esc(duration(a.idle_minutes))}</strong>${
            a.idle_from === "started" ? " since it started" : ""
          }`
        : ""
    }</div>
    ${error}
    ${agentRun(a)}
    ${agentSession(a)}
    ${nudgeBlock(a)}
  </article>`;
}

/** The indented template literals in NUDGE_KINDS are written for reading in
 *  this file, not for rendering. Collapsed rather than re-flowed by CSS so
 *  the tests see the same one-line sentence a reader does. */
function squash(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

/** ── THE CONFIRMATION ──────────────────────────────────────────────────────
 *
 *  It asks first because pressing this starts real work against production
 *  deals, and it NAMES WHICH OF THE TWO ACTIONS it is about to take, three
 *  times over: the badge, the title, and the confirm button's own label.
 *
 *  That redundancy is deliberate. A dialog that reads "are you sure?" over a
 *  button that says "Confirm" collects agreement to a thing the reader has
 *  not been told — and the two things this dialog can do are not variations
 *  of one action. One asks a healthy agent to start its next cycle. The other
 *  tells a wedged one to cancel a running sub-agent and fail an item.
 *
 *  The exact text is shown, from the server (`nudge.message`), because the
 *  admin is authorising a message they did not write and cannot edit. */
function nudgeConfirmHtml(a) {
  const n = a.nudge;
  const k = nudgeKind(n.variant);
  return `<div class="nudge-scrim" data-nudge-close="1"></div>
    <div class="nudge-modal ag-nudge-${esc(n.variant)}" role="dialog" aria-modal="true"
      aria-labelledby="nudge-title">
      <div class="nudge-head">
        <span class="nudge-badge is-${esc(n.variant)}">${esc(k.tag)}</span>
        <span class="nudge-who">${esc(a.name)}</span>
      </div>
      <h2 class="nudge-title" id="nudge-title">${esc(k.title)}</h2>
      <p class="nudge-lede">${esc(squash(k.lede))}</p>
      <p class="nudge-what">${esc(squash(k.what))}</p>
      <div class="nudge-warn"><span class="nudge-warn-ico">!</span>
        This starts real work against production deals.</div>
      <div class="nudge-msg-label">The message that will be sent</div>
      <blockquote class="nudge-msg">${esc(n.message)}</blockquote>
      <div class="nudge-acts">
        <button class="btn-ghost" type="button" data-nudge-close="1">Cancel</button>
        <button class="btn-nudge-go is-${esc(n.variant)}" type="button"
          data-nudge-send="${esc(a.id)}">${esc(k.verb)}</button>
      </div>
    </div>`;
}

/** The dialog lives OUTSIDE #ag-body, which is replaced wholesale every poll.
 *  A modal rendered inside it would be torn out from under the reader, with
 *  their pointer already moving toward a button. */
function nudgeHost() {
  let el = $("#ag-nudge-host");
  if (!el) {
    el = document.createElement("div");
    el.id = "ag-nudge-host";
    document.body.appendChild(el);
  }
  return el;
}

function openNudgeConfirm(id) {
  const a = (nudgeUi.fleet || []).find((x) => x.id === id);
  // Only from the snapshot on screen: the dialog quotes the message and names
  // the variant, and there is nothing honest to show for a row this browser
  // has not drawn.
  if (!a || !a.nudge || !a.nudge.available) return;
  nudgeUi.confirming = id;
  dialogScrollLock(true);
  nudgeHost().innerHTML = nudgeConfirmHtml(a);
  const go = $("[data-nudge-send]");
  if (go) go.focus();
}

function closeNudgeConfirm() {
  nudgeUi.confirming = null;
  dialogScrollLock(false);
  nudgeHost().innerHTML = "";
  // The poll that arrived while the dialog was open, applied now. Held rather
  // than dropped, so closing the dialog shows current data rather than
  // whatever was on screen when it opened.
  if (nudgeUi.deferred) {
    const body = nudgeUi.deferred;
    nudgeUi.deferred = null;
    paintAgents(body);
  }
}

/** THE POST. An agent id and nothing else — see the header of src/nudge.ts:
 *  the text is not a parameter, and must never become one. */
async function sendNudge(id) {
  if (nudgeUi.busy) return;
  // The variant the ADMIN AGREED TO. The server re-derives its own at POST
  // time from state that may have moved, which is right — but if the two
  // disagree, the reader consented to a description of a different action and
  // has to be told what actually went.
  const agreed = nudgeUi.confirming
    ? ((nudgeUi.fleet || []).find((x) => x.id === id) || { nudge: {} }).nudge.variant
    : null;
  closeNudgeConfirm();
  nudgeUi.busy = id;
  nudgeUi.results.delete(id);
  repaintAgents();

  let res;
  let body;
  try {
    res = await api(`/api/agents/${encodeURIComponent(id)}/nudge`, {
      method: "POST",
      headers: { Accept: "application/json" },
    });
    body = await res.json();
  } catch (err) {
    nudgeUi.busy = null;
    if (err.message === "unauthenticated") return;
    // A request that never completed did not reach JetHatch. Saying so
    // matters: the admin needs to know whether to retry or wait.
    nudgeUi.results.set(id, {
      ok: false,
      html: "Outbound Deck couldn’t be reached. <strong>Nothing was sent.</strong>",
    });
    repaintAgents();
    return;
  }
  nudgeUi.busy = null;
  nudgeUi.results.set(id, nudgeOutcome(res.status, body || {}, agreed));
  // Re-read rather than patch the row by hand: the cooldown, the "nudged by"
  // line and the run state are all the server's to say, and a row assembled
  // from a response would be a second, divergent copy of them.
  loadAgents();
}

/** What just happened, as the sentence the row will carry.
 *
 *  A 200 IS NOT AUTOMATICALLY A SUCCESS here. The route answers 200 with
 *  `ok: false` when JetHatch refused the post — a third party being down must
 *  not make this screen look broken — so the body decides, not the status. */
function nudgeOutcome(status, body, agreed) {
  if (status === 429) {
    const m = body.cooldown_minutes;
    const who = body.last ? ` by <strong>${esc(body.last.nudged_by)}</strong>` : "";
    const ago = body.last_minutes_ago === null ? "" : ` ${esc(agoFromMinutes(body.last_minutes_ago) || "just now")}`;
    return {
      ok: false,
      html: `Already nudged${who}${ago}. Nothing was sent — it can be run again in
        ${esc(String(m))} ${m === 1 ? "minute" : "minutes"}.`,
    };
  }
  if (status !== 200) {
    return { ok: false, html: `${esc(nudgeErrorText(body.error))} <strong>Nothing was sent.</strong>` };
  }
  if (!body.ok) {
    const sent = body.nudge || {};
    return {
      ok: false,
      // "JetHatch refused it — JetHatch rejected the API key" says the name
      // twice; the error sentences already name who refused.
      html: `The post was refused — ${esc(nudgeErrorText(sent.error))}
        <strong>The orchestrator was not started</strong>, and this did not start a cooldown.`,
    };
  }

  const kind = nudgeKind((body.nudge || {}).variant);
  // THE SUBSTITUTION WARNING. The page previewed one action and the server,
  // re-deriving from fresher state, sent the other. Rare, and exactly the
  // case a confirmation dialog exists to protect — so it is reported rather
  // than quietly rendered as a success.
  const swapped =
    agreed && body.nudge && body.nudge.variant !== agreed
      ? ` <strong>Note:</strong> the agent’s state changed between the confirmation and
        the send, so the ${esc(kind.tag)} went instead of the ${esc(nudgeKind(agreed).tag)}.`
      : "";
  // `recorded: false` means DELIVERED BUT NOT LOGGED — so no cooldown is
  // holding and the row will not remember. Worth saying out loud.
  const unlogged =
    body.recorded === false
      ? ` It could not be written to the log, so no cooldown is holding — <strong>take care
        not to send it twice</strong>.`
      : "";
  return { ok: true, html: `Sent the ${esc(kind.tag)}.${swapped}${unlogged}` };
}

// ── Paint ───────────────────────────────────────────────────────────────────

/** Redraws from the LAST BODY RECEIVED, with no network call. Used when only
 *  this file's own state changed — a nudge went in flight, an outcome came
 *  back — so pressing the button does not have to wait a round trip to look
 *  like it did anything. */
function repaintAgents() {
  if (nudgeUi.body) paintAgents(nudgeUi.body);
}

function paintAgents(body) {
  // HELD, NOT DROPPED, while the confirmation is open. Repainting underneath
  // an open dialog would replace the row being confirmed and, worse, leave
  // the dialog quoting a message from a snapshot no longer on screen.
  // closeNudgeConfirm() applies whatever arrived in the meantime.
  if (nudgeUi.confirming) {
    nudgeUi.deferred = body;
    return;
  }
  nudgeUi.body = body;
  nudgeUi.fleet = Array.isArray(body.agents) ? body.agents : [];

  const stamp = $("#ag-stamp");
  if (stamp) {
    // Says where the numbers came from. This page is explicitly not allowed to
    // call JetHatch on every load, so "from cache" is the visible evidence
    // that it did not.
    stamp.textContent = `Checked just now${body.cached ? " · fleet from cache" : ""}`;
  }

  // The 503 shape: D1 is unusable, so there is no cache to read and nothing to
  // draw. Distinct from an upstream failure, which arrives as a 200.
  if (!Array.isArray(body.agents)) {
    $("#ag-body").innerHTML = `<div class="panel"><div class="stub">
      <h3>The database is unreachable</h3>
      <p>The fleet is served from a cache in D1, which isn’t answering${
        body.last_error ? ` — <code>${esc(body.last_error)}</code>` : ""
      }. This is Outbound Deck, not JetHatch.</p></div></div>`;
    return;
  }

  const list =
    body.agents.length === 0
      ? `<div class="panel"><div class="stub"><h3>No agents</h3>
         <p>${
           body.configured === false
             ? "Set the JetHatch API key on this Worker and the fleet will appear here."
             : "JetHatch answered, and this organization has no agents in it."
         }</p></div></div>`
      : `<div class="ag-list">${body.agents.map(agentCard).join("")}</div>`;

  $("#ag-body").innerHTML = `${agentsError(body)}${agentsHeadline(body)}${list}`;
}
