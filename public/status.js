/* Outbound Deck SPA — the Status screen (TASK-004-021; opened to every
 * signed-in user by TASK-004-022).
 *
 * A plain script in the same global scope as app.js / invites.js, loaded
 * after app.js so esc() / api() / nfmt() / renderShell() are in scope at call
 * time.
 *
 * ── WHAT THIS SCREEN IS FOR ────────────────────────────────────────────────
 *
 * Answering "is this thing healthy" without opening a terminal. Everything on
 * it is a number the monitor script (outbound-deck-monitor/check.sh) already prints
 * to a shell that nobody is watching.
 *
 * ── THE ONE RULE ───────────────────────────────────────────────────────────
 *
 * NO JUDGEMENT IS MADE IN THIS FILE. The amber/red decision for the Pipedrive
 * budget is made on the server (quotaLevel() in src/quota.ts) and arrives as
 * `level`; this file maps a level onto a class name. A threshold implemented
 * twice is a threshold that will disagree with itself, and only the server's
 * copy can be unit tested.
 *
 */

"use strict";

/** How often the page re-reads /api/status while it is on screen.
 *
 *  MATCHED TO THE SERVER'S QUOTA CACHE (QUOTA_TTL_SECONDS = 60), not chosen for
 *  smoothness. Pipedrive's daily token budget is already ~75% consumed and the
 *  only way to read it is to spend some of it, so this page refreshing faster
 *  than the cache expires would buy nothing but cost budget. Every other number
 *  here is a local D1 count and could be polled far harder; they ride along.
 *
 *  30s, so a refresh lands within one TTL of the cache expiring rather than
 *  exactly on it — a poll interval equal to the TTL probes upstream on almost
 *  every tick, which is the behaviour this is trying to avoid. */
const STATUS_POLL_MS = 30000;

/** The live poll timer. Module-scope and cleared on every mount, because
 *  navigating away does not tear this file down: a timer left running would
 *  keep polling from a page that is no longer on screen, and
 *  would write into a DOM that has been replaced. */
let statusTimer = null;

const STATUS_ICONS = {
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>`,
};

/** `1.28M`, `5.09M`, `12.4K` — the shape the monitor prints and the shape a
 *  five-million-token budget has to be shown in. The exact figure is in the
 *  title attribute for anyone who wants it; seven digits in a stat tile is a
 *  number nobody reads. */
function compact(n) {
  if (n === null || n === undefined) return null;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
  return nfmt(n);
}

/** `4 minutes ago`, `just now`, `3 hours ago`. Relative, because the question
 *  this page answers is "how long has it been" and an absolute timestamp makes
 *  the reader do the subtraction. */
function agoFromMinutes(mins) {
  if (mins === null || mins === undefined) return null;
  if (mins < 1) return "just now";
  if (mins === 1) return "1 minute ago";
  if (mins < 60) return `${nfmt(mins)} minutes ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "1 day ago" : `${nfmt(d)} days ago`;
}

function agoFromSeconds(secs) {
  if (secs === null || secs === undefined) return null;
  if (secs < 60) return secs <= 1 ? "just now" : `${secs}s ago`;
  return agoFromMinutes(Math.floor(secs / 60));
}

// ── The view ───────────────────────────────────────────────────────────────

function viewStatus() {
  // The chrome is mounted once: the poll below
  // repaints only the body, so a refresh landing mid-scroll does not move the
  // page under the reader.
  if (state.mounted !== "status") {
    state.mounted = "status";
    renderShell(
      "status",
      `<div class="page-head">
        <div>
          <h1 class="page-title">Status</h1>
          <div class="page-sub">The Worker, ingest rejections, and Pipedrive’s remaining budget.</div>
        </div>
        <div class="head-right">
          <span class="st-stamp" id="st-stamp" role="status" aria-live="polite"></span>
          <button class="btn-ghost" id="st-refresh" type="button">
            ${STATUS_ICONS.refresh}<span>Refresh</span></button>
        </div>
      </div>
      <div id="st-body">${statusSkeleton()}</div>`,
    );
    $("#st-refresh").addEventListener("click", () => loadStatus());
  }

  loadStatus();
}

/** Restarts the poll from NOW on every load, rather than on a standing
 *  interval: a manual Refresh should reset the clock, not land 200ms before an
 *  automatic one and double the work. */
function scheduleStatusPoll() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    // The guard that makes this safe. Any other screen mounting means this page
    // is gone, and a poll that repainted #st-body would be writing into a
    // detached node while making a request nobody asked it to.
    if (state.mounted !== "status") return;
    loadStatus();
  }, STATUS_POLL_MS);
}

async function loadStatus() {
  const stamp = $("#st-stamp");
  if (stamp) stamp.textContent = "Checking…";

  let body;
  try {
    const res = await api("/api/status");
    body = await res.json();
    // A 503 from this route is a PAYLOAD, not a failure: it reports a Worker
    // that cannot reach D1, which is exactly what the page is for. Only a
    // genuinely unparseable answer is an error.
    if (!res.ok && res.status !== 503) {
      throw new Error((body && body.error) || `http_${res.status}`);
    }
  } catch (err) {
    if (err.message === "unauthenticated") return;
    if (state.mounted !== "status") return;
    if (stamp) stamp.textContent = "";
    $("#st-body").innerHTML = `<div class="panel"><div class="stub">
      <h3>Couldn’t read the status</h3>
      <p>${esc(String(err.message))} — the Worker may be down, which is itself
      the answer.</p></div></div>`;
    scheduleStatusPoll();
    return;
  }

  // A response that arrived after the reader navigated away.
  if (state.mounted !== "status") return;

  paintStatus(body);
  scheduleStatusPoll();
}

function statusSkeleton() {
  const tile = `<div class="st-tile"><span class="sk" style="width:52%"></span>
    <span class="sk" style="width:74%;height:22px"></span></div>`;
  return `<div class="st-tiles">${tile}${tile}${tile}</div>
    <div class="panel"><div class="panel-head"><span class="panel-label">Ingest rejections</span></div>
      <div class="panel-body"><span class="sk" style="width:100%;height:60px"></span></div></div>`;
}

/** One stat tile. `tone` is a class, never a decision — see the file header. */
function stTile(label, value, note, tone) {
  const has = value !== null && value !== undefined && value !== "";
  return `<div class="st-tile${tone ? ` st-${tone}` : ""}">
    <div class="st-tile-label">${esc(label)}</div>
    <div class="st-tile-value${has ? "" : " is-empty"}">${has ? value : "&mdash;"}</div>
    ${note ? `<div class="st-tile-note">${note}</div>` : ""}
  </div>`;
}

/** Worker liveness: three booleans, and the tile is only green when all three
 *  are. `ok` is reported by the server rather than re-computed here. */
function stWorkerTile(w) {
  const flag = (label, up) =>
    `<span class="st-flag ${up ? "is-up" : "is-down"}">${esc(label)}</span>`;
  return stTile(
    "Worker",
    w.ok ? "Healthy" : "Degraded",
    `${flag("db", w.db)}${flag("r2", w.r2)}`,
    w.ok ? "ok" : "dead",
  );
}

/** THE TILE THE BRIEF CARES ABOUT MOST: the daily token budget, as a bar.
 *
 *  The bar is the REMAINING share, so it empties left to right as the day is
 *  spent — a bar that filled up as budget ran out would be the wrong metaphor
 *  for a thing you have less of.
 *
 *  `level` comes from the server (amber under 20%, red under 10%). At the last
 *  real reading the budget was 1.28M of 5.09M, so this tile renders AMBER
 *  immediately. That is correct, and it is the whole reason the page exists. */
function stQuotaTile(pd) {
  const d = pd.daily;
  const pct = d.percent;
  const level = d.level === "unknown" ? "none" : d.level;

  let note;
  if (!pd.configured) {
    note = `<span class="st-tile-warn">No API token set — the drain is holding every deal</span>`;
  } else if (pct === null) {
    note = `<span class="st-tile-warn">${esc(pd.last_error || "Never read")}</span>`;
  } else {
    const age = agoFromSeconds(pd.observed_seconds_ago);
    note = `<div class="st-bar" role="img"
        aria-label="${esc(String(pct))} percent of the daily Pipedrive token budget remaining">
        <div class="st-bar-fill st-fill-${esc(level)}" style="width:${pct}%"></div></div>
      <div class="st-bar-foot">
        <span title="${esc(nfmt(d.remaining))} of ${esc(nfmt(d.limit))} tokens">${esc(
          `${compact(d.remaining)} of ${compact(d.limit)} tokens`,
        )}</span>
        ${age ? `<span class="st-tile-faint">read ${esc(age)}</span>` : ""}
      </div>
      ${pd.last_error ? `<div class="st-tile-warn">Last check failed: ${esc(pd.last_error)}</div>` : ""}`;
  }

  return stTile("Pipedrive daily budget", pct === null ? null : `${nfmt(pct)}%`, note, level);
}

function stWindowTile(pd) {
  const w = pd.window;
  if (w.limit === null || w.remaining === null) return "";
  return stTile(
    "Pipedrive burst window",
    `${nfmt(w.remaining)} / ${nfmt(w.limit)}`,
    `<span class="st-tile-faint">Short-window request allowance</span>`,
    "none",
  );
}

// ── Ingest rejections ───────────────────────────────────

/** The 24h rejection count, BROKEN DOWN. A bare total says something is wrong;
 *  the breakdown says what — an `unknown_client` spike is an onboarding gap and
 *  an `unauthorized` spike is a rotated secret, and guessing between them is
 *  what this exists to stop (src/health.ts says the same thing about the same
 *  numbers).
 *
 *  Zero gets a sentence rather than an empty panel: "nothing was rejected" and
 *  "rejections were not measured" must not look alike. */
function stRejectionsPanel(ingest) {
  const codes = Object.keys(ingest.by_code_24h);
  const body = codes.length === 0
    ? `<p class="st-quiet">No ingest request was rejected in the last 24 hours.</p>`
    : `<div class="st-codes">${codes
        .map(
          (code) => `<div class="st-code">
            <span class="st-code-n">${esc(nfmt(ingest.by_code_24h[code]))}</span>
            <code class="st-code-name">${esc(code)}</code></div>`,
        )
        .join("")}</div>`;

  return `<section class="panel">
    <div class="panel-head"><span class="panel-label">Ingest rejections</span>
      <span class="panel-note">${esc(nfmt(ingest.total_24h))} in 24h</span></div>
    <div class="panel-body">${body}</div>
  </section>`;
}

// ── Paint ──────────────────────────────────────────────────────────────────

function paintStatus(body) {
  const stamp = $("#st-stamp");
  if (stamp) {
    // Says where the Pipedrive figure came from, because "cached" is the
    // difference between a number that cost a call and one that did not — and
    // this page is explicitly not allowed to cost one per load.
    const cached = body.pipedrive && body.pipedrive.cached;
    stamp.textContent = `Checked just now${cached ? " · quota from cache" : ""}`;
  }

  // The 503 shape: D1 is unreachable, so there are no numbers to draw. Saying
  // so IS the status, and inventing zeroes would be the most dangerous thing
  // this page could do (src/status.ts omits them for the same reason).
  if (!body.ingest || !body.pipedrive) {
    const w = body.worker || { ok: false, db: false, r2: false };
    $("#st-body").innerHTML = `<div class="st-tiles">${stWorkerTile(w)}</div>
      <div class="panel"><div class="stub"><h3>The database is unreachable</h3>
      <p>Every other number on this page is read from D1, so none of them can be
      shown${body.detail ? ` — <code>${esc(body.detail)}</code>` : ""}. The Worker
      itself is answering, which is why you are reading this.</p></div></div>`;
    return;
  }

  $("#st-body").innerHTML = `
    <div class="st-tiles">
      ${stWorkerTile(body.worker)}
      ${stQuotaTile(body.pipedrive)}
      ${stWindowTile(body.pipedrive)}
    </div>
    ${stRejectionsPanel(body.ingest)}`;
}
