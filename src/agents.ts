// GET /api/agents -- the JetHatch agent fleet that runs the SDR
// orchestrator loops, and whether any of them has quietly stopped working.
//
// ── THE FAILURE THIS EXISTS TO MAKE OBVIOUS ─────────────────────────────────
//
// One agent had a sub-agent wedged on a single deal for ~12 hours: spawned
// with a 7200s timeout that was never enforced, while its orchestrator's "if
// already running, do nothing" guard meant the orchestrator would never
// intervene. Its entire queue -- 1144 items -- sat behind that one call.
//
// Nobody noticed, because nothing watched. The agent was `running` the whole
// time and its uptime kept climbing, so every field the API reports directly
// said it was fine. The ONLY evidence was a negative: a session whose
// `updated_at` had stopped moving.
//
// That is why this page derives states instead of listing fields, and why the
// sort puts the unhealthy first. A wall of green tiles with the broken agent
// somewhere in it would reproduce the exact failure it is meant to catch.
//
// ── SESSION-GATED, AND NOT TENANT-SCOPED ────────────────────────────────────
//
// This shipped session-gated, like /api/status, on the argument that watching
// the pipeline is not an administrative privilege. TASK-004-024 overturns that
// for THIS page, and the distinction is worth keeping straight:
//
//   Status answers "is the pipeline moving" in facts a client can already
//   observe -- their calls arrived, or they did not. It names no Westpeak
//   internal, and its conversation counts are scoped to the viewer.
//
//   This page answers the same question by NAMING THE MACHINERY: agent names,
//   runtime error messages, session titles, and -- as of TASK-004-024 -- the
//   orchestrator's own prose about which phase and which item it is on. None
//   of that is a fact a client member needs, and all of it is Westpeak's
//   internal operational detail.
//
// So the rule is not "monitoring is an admin privilege". It is "internal
// operational detail is". Status is untouched and still answers any session.
//
// Nothing here is tenant-scoped, and now nothing needs to be: an admin has no
// scope to apply. The fleet is Westpeak's automation infrastructure and names
// no client's calls -- that part of TASK-004-022's line still holds, it just
// no longer decides who may read it.
//
// ── A SEPARATE ROUTE FROM /api/status, DELIBERATELY ─────────────────────────
//
// This is the only route in the app that depends on a third party being up.
// Folding it into /api/status would mean a JetHatch outage could degrade the
// page that reports on THIS product -- a monitor taking down monitoring. Its
// own route and its own view means the blast radius of an upstream failure is
// the panel that is reporting the failure, and nothing else.

import type { Env, SdrUser } from "./types";
import { isFresh } from "./quota";
import {
  getMetrics,
  listAgents,
  listMessages,
  listSessions,
  type JhAgent,
  type JhMessage,
  type JhMetrics,
  type JhSession,
} from "./jethatch";
import {
  newestSampleMinutes,
  orchestratorNote,
  readRunSamples,
  recordRunSamples,
  runState,
  type OrchestratorNote,
  type RunSample,
  type RunSampleWrite,
  type RunVerdict,
} from "./runstate";
import {
  cooldownRemaining,
  nudgeMessage,
  nudgeVariant,
  readCooldownNudge,
  readNudges,
  recordNudge,
  NUDGE_COOLDOWN_MINUTES,
  type NudgeRecord,
  type NudgeSummary,
  type NudgeVariant,
} from "./nudge";
import { isConfigured, postSessionMessage } from "./jethatch";

const TABLE = "sdr_agent_fleet_cache";
const ROW = "current";
const TAG = "sdr_agent_fleet";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** How long a snapshot is served without asking JetHatch again.
 *
 *  60s is not a guess at how fast an agent changes -- it is a cap on how much
 *  of somebody else's rate limit THIS PAGE may spend. One fleet read costs
 *  1 + N upstream calls against a 100/minute budget, so an uncached page with
 *  two people watching would burn a quarter of it observing six agents. */
export const FLEET_TTL_SECONDS = 60;

/** The floor under an admin's forced re-read (`GET /api/agents?fresh=1`, the
 *  Directives Refresh, F116): it may skip the 60 s TTL, but not more often
 *  than once per this many seconds fleet-wide -- the same budget argument
 *  as the TTL, for a button an admin can press repeatedly. */
export const FLEET_FORCE_MIN_SECONDS = 10;

/** ── THE POLICY, IN ONE PLACE AND ON THE SERVER ────────────────────────────
 *
 *  Server-side rather than in public/agents.js, for the reason quotaLevel()
 *  gives in src/quota.ts: these are thresholds, thresholds get quietly
 *  mistyped, and a unit test can only reach them here. The browser maps a
 *  state onto a colour and makes no judgement of its own.
 *
 *  STRICTLY OVER for the two idle bands, because "has not been updated in
 *  > 30 min" is what was asked for: exactly 30 minutes is not yet stalled and
 *  exactly 120 is not yet quiet. `burning` is >= because "80%+" is. */
export const STALLED_MINUTES = 30;
export const QUIET_MINUTES = 120;
export const BURNING_PERCENT = 80;

/** How recent a `last_error_at` still counts as "errored". An error from last
 *  week on an agent that has worked fine since is history, not an alarm --
 *  and colouring it red forever would train whoever is on call to ignore the
 *  one state that has to mean something. */
export const ERROR_RECENT_MINUTES = 60;

/** Upstream `limit` is capped at 100 and the real fleet is six. This is a
 *  guard on the SUBREQUEST count, not on the fleet size, and a Worker has a
 *  hard ceiling on those.
 *
 *  LOWERED FROM 25 BY TASK-004-024, because the arithmetic changed. A fleet
 *  read used to cost 1 + N calls (agents, then sessions); it now costs up to
 *  1 + 3N -- sessions, metrics, and the orchestrator's messages, one each per
 *  agent. At the old cap that is 76 subrequests for a fleet nobody has, and
 *  the old cap was already over the 50-subrequest tier.
 *
 *  15 keeps the worst case at 46. The real fleet is six, which costs 19.
 *
 *  A fleet that ever exceeds this shows the first 15 BY NAME -- deterministic,
 *  but at that point it wants pagination rather than a bigger number, because
 *  the ceiling is the Worker's and not ours to raise. */
export const FLEET_AGENT_CAP = 15;

/** Agents that are never SDR infrastructure and must not appear on this page.
 *  Keyed by id rather than name so a rename cannot silently reintroduce one. */
export const EXCLUDED_AGENT_IDS = new Set<string>([
  "abf56e77-493b-43e4-ac4e-925b58ffc075", // Umotud Bikusa -- finance, permanently stopped
]);

// ── The derived states ───────────────────────────────────────────────────────

export type FleetState = "errored" | "quiet" | "stalled" | "burning" | "stopped" | "ok";

/** Every signal that applies, not just the winning one. The chip shows the
 *  state; these let the row ALSO say "and it is at 94% of its context", which
 *  a single label would have thrown away. */
export interface FleetSignals {
  errored: boolean;
  quiet: boolean;
  stalled: boolean;
  burning: boolean;
}

/** What the rules need, and nothing else -- so they can be tested at their
 *  boundaries without an agent, a session or a network. */
export interface StateInput {
  status: string;
  error_message: string | null;
  last_error_minutes: number | null;
  /** Minutes since the agent's newest orchestrator session was touched, or
   *  since it STARTED when it has no sessions at all. Null when neither is
   *  known -- in which case the idle rules cannot fire, because an unknown
   *  age is not a long one. */
  idle_minutes: number | null;
  token_percent: number | null;
}

export function agentSignals(i: StateInput): FleetSignals {
  const running = i.status === "running";
  const idle = i.idle_minutes;
  // `quiet` and `stalled` are the same measurement at two thresholds, so they
  // are made EXCLUSIVE here: an agent idle for 12 hours is quiet and is not
  // also "stalled", or the row would carry two chips saying one thing.
  const quiet = running && idle !== null && idle > QUIET_MINUTES;
  return {
    errored:
      (i.error_message !== null && i.error_message.trim() !== "") ||
      (i.last_error_minutes !== null && i.last_error_minutes <= ERROR_RECENT_MINUTES),
    quiet,
    stalled: running && idle !== null && idle > STALLED_MINUTES && !quiet,
    burning: i.token_percent !== null && i.token_percent >= BURNING_PERCENT,
  };
}

/** The ONE state the chip shows. The order of these branches is the order of
 *  their claims, not of their severity (that is STATE_RANK below):
 *
 *    errored  -- something actually failed, and that outranks any inference.
 *    stopped  -- not running. `stalled`/`quiet` are defined only for a
 *                RUNNING agent, and a stopped one is not stalled, it is off.
 *                It also cannot be `burning`: that is about a live session
 *                walking into its context limit, which a stopped agent is
 *                not doing.
 *    quiet    -- idle past the 2h band.
 *    stalled  -- idle past the 30m band.
 *    burning  -- working, but about to hit the context wall.
 */
export function agentState(i: StateInput): FleetState {
  const s = agentSignals(i);
  if (s.errored) return "errored";
  if (i.status !== "running") return "stopped";
  if (s.quiet) return "quiet";
  if (s.stalled) return "stalled";
  if (s.burning) return "burning";
  return "ok";
}

/** SORT ORDER, WHICH IS THE WHOLE POINT OF THE PAGE. Higher sorts first.
 *
 *  `quiet` outranks `stalled` because it is the SAME failure, longer: an
 *  agent that has not moved in 12 hours is in worse shape than one that has
 *  not moved in 31 minutes, and the row that has been broken longest is the
 *  one to look at first.
 *
 *  `stopped` sits above `ok` but below `burning`. All six production agents
 *  are meant to run continuously, so a stopped one is worth seeing above the
 *  green rows -- but it is frequently deliberate, and an agent about to run
 *  out of context is not. */
export const STATE_RANK: Record<FleetState, number> = {
  errored: 5,
  quiet: 4,
  stalled: 3,
  burning: 2,
  stopped: 1,
  ok: 0,
};

/** At or above this rank, something needs a human. Drawn as the page's
 *  headline count, so "0 need attention" is a sentence the reader can trust
 *  rather than a wall of tiles they have to scan. */
export const NEEDS_ATTENTION_RANK = STATE_RANK.burning;

// ── Reading the fleet ────────────────────────────────────────────────────────

/** Minutes between `iso` and now, floored, never negative -- the same shape
 *  src/health.ts and src/status.ts use, and negative-clamped for the same
 *  reason: a timestamp from a host whose clock runs fast must not report as a
 *  negative age, which reads as a bug in the dashboard rather than the clock. */
function minutesSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((now - then) / 60_000));
}

/** Percent of a session's context window consumed, rounded DOWN.
 *
 *  Floored, and the BURNING_PERCENT comparison is made against this same
 *  floored number rather than the raw ratio. Deciding on the ratio and
 *  displaying the floor would let a row read "79%" while wearing a chip that
 *  says it is over 80 -- a page arguing with itself. One number, one meaning.
 *
 *  Null rather than 0 when there is nothing to divide: a session with no
 *  reported limit is unmeasured, not empty. */
export function tokenPercent(used: number | null, max: number | null): number | null {
  if (used === null || max === null || max <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((used / max) * 100)));
}

/** THE SESSION THE HEALTH RULES ARE ABOUT.
 *
 *  Sessions arrive newest-first (src/jethatch.ts sorts them). An ORCHESTRATOR
 *  session -- one with `active_orchestrator_skill_id` set -- is preferred over
 *  a newer plain chat, because the question this page answers is whether the
 *  SDR loop is moving. An agent whose orchestrator has been wedged for 12
 *  hours must not read as healthy because somebody said hello to it an hour
 *  ago in a different session.
 *
 *  Falls back to the newest session of any kind when the agent has no
 *  orchestrator session at all; the report says which it got. */
/** Shared definition of the real SDR loop, not an ad-hoc chat. THE ONE RULE
 *  (F56): the Agents page tag and quote, the nudge gates and Directives all
 *  decide with this; pickSession() only uses the skill id to ORDER matches. */
export function isOrchestratorSession(s: JhSession): boolean {
  return !!s.active_orchestrator_skill_id || /orchestrator/i.test(s.title ?? "");
}

export function pickSession(sessions: JhSession[]): JhSession | null {
  return (
    sessions.find((s) => !!s.active_orchestrator_skill_id) ??
    sessions.find(isOrchestratorSession) ??
    sessions[0] ??
    null
  );
}

/** What is stored in the cache: the RAW reading. See 0008 for why the derived
 *  states are NOT cached. */
export interface FleetSnapshot {
  agents: {
    agent: JhAgent;
    session: JhSession | null;
    session_error: string | null;
    /** The live resource reading. Null when the call failed --
     *  which is NOT the same as zero CPU and must never be flattened into it. */
    metrics?: JhMetrics | null;
    /** The newest message from the orchestrator session, kept RAW so the
     *  parse happens on read. Same rule as the health states: a derived value
     *  in the cache is a value that cannot be corrected without waiting for a
     *  TTL, and this one's parser is the part most likely to need correcting. */
    message?: JhMessage | null;
  }[];
}

/** One upstream read of the whole fleet. Never throws; a failure to list the
 *  agents is fatal to the snapshot, a failure to list ONE agent's sessions is
 *  not -- that agent is reported with its sessions unavailable and the other
 *  five are still drawn. Losing the whole page because one call 500'd is the
 *  behaviour this feature exists to replace. */
/** WHICH AGENTS THIS PRODUCT IS ABOUT. Extracted by TASK-004-025 so the cron
 *  sampler and the page apply one rule rather than two copies of it -- a
 *  sampler that watched an agent the page excludes would write history nothing
 *  reads, and one that missed an agent the page includes would leave exactly
 *  the row a human is staring at with no streak behind it.
 *
 *  Capped deterministically -- sorted by name first, so which agents fall off
 *  a fleet larger than the cap is stable between reads rather than dependent
 *  on upstream ordering.
 *
 *  EXCLUDED BY ID, not by status. Umotud Bikusa is a finance agent that has
 *  nothing to do with the SDR pipeline and is permanently stopped, so it would
 *  sit near the top of every read flagged `stopped` -- a standing false alarm,
 *  which is how a monitor earns being ignored. Excluding it by id rather than
 *  hiding stopped agents in general is deliberate: if one of the six real SDR
 *  agents stops, that is exactly the failure this page exists to surface. */
export function selectFleet(agents: JhAgent[]): JhAgent[] {
  return [...agents]
    .filter((a) => !EXCLUDED_AGENT_IDS.has(a.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, FLEET_AGENT_CAP);
}

async function snapshot(env: Env): Promise<{ ok: true; data: FleetSnapshot } | { ok: false; detail: string }> {
  const agents = await listAgents(env);
  if (!agents.ok) return { ok: false, detail: agents.detail };

  const fleet = selectFleet(agents.data);

  // PARALLEL, unlike the D1 reads in src/status.ts, which are deliberately
  // sequential. These are independent round trips to a third party: serialised
  // they put the page's latency at N x RTT for no benefit, and they cannot
  // produce a partial read the way six dependent SQL statements could -- each
  // one either answers about its own agent or reports its own failure.
  const rows = await Promise.all(
    fleet.map(async (agent) => {
      // The metrics call does not depend on the sessions call, so the two go
      // out together. It is also the one call whose result the run state
      // cannot do without, which is why it is not conditional on anything.
      const [sessions, metrics] = await Promise.all([
        listSessions(env, agent.id),
        getMetrics(env, agent.id),
      ]);

      // A failed metrics read is stored as NULL cpu, deliberately reaching the
      // sample table as "unknown" rather than being dropped. A dropped reading
      // would leave yesterday's sample sitting at the head of the list looking
      // current; a NULL one breaks the stall streak and says so on the row.
      const reading = metrics.ok ? metrics.data : null;

      if (!sessions.ok) {
        return { agent, session: null, session_error: sessions.detail, metrics: reading, message: null };
      }
      const session = pickSession(sessions.data);

      // ONLY for an orchestrator session, and only when there is one. The
      // quote is meant to be what the SDR LOOP last reported; lifting a line
      // out of somebody's ad-hoc chat with the same agent and captioning it
      // as the orchestrator's progress would be worse than showing nothing.
      // It also keeps the call off agents that have no loop to report on.
      const message =
        session && isOrchestratorSession(session)
          ? await newestAssistantMessage(env, session.id)
          : null;

      return { agent, session, session_error: null, metrics: reading, message };
    }),
  );

  return { ok: true, data: { agents: rows } };
}

/** The newest assistant message in a session, or null.
 *
 *  Null for every failure, and the caller never learns which: an unreadable
 *  message list is a line that does not render, not an error the page reports.
 *  This is the LEAST important thing on the row -- it is decoration on a CPU
 *  measurement -- and it must not be able to make noise about itself.
 *
 *  Tool rows are skipped rather than stopping the search: an orchestrator that
 *  narrated its phase and then fired six tool calls still has that narration
 *  as its newest PROSE, and stopping at the first non-assistant row would lose
 *  it whenever the session ended mid-tool-run. */
async function newestAssistantMessage(env: Env, sessionId: string): Promise<JhMessage | null> {
  const res = await listMessages(env, sessionId);
  if (!res.ok) return null;
  return res.data.find((m) => m.role === "assistant" && (m.content ?? "").trim() !== "") ?? null;
}

// ── The cache row ────────────────────────────────────────────────────────────
//
// Same two rules as src/quota.ts, for the same reasons:
//   1. NOTHING HERE EVER THROWS. A failed cache write must not turn a
//      successful fleet read into a rendered error.
//   2. A FAILED REFRESH STILL HOLDS THE TTL OPEN. Otherwise a rejected key
//      would be retried once per page load -- the monitor becoming the
//      problem, which is the exact thing this cache exists to prevent.
//
// Freshness -- including the rule that a `checked_at` IN THE FUTURE is stale
// rather than infinitely fresh -- is isFresh() from src/quota.ts, imported
// rather than re-implemented. That bug has already been shipped once in this
// repo (0007's cache froze permanently against a fast clock); a second copy of
// the comparison is a second chance to get it wrong.

export interface FleetRow {
  payload: string | null;
  observed_at: string | null;
  checked_at: string;
  last_error: string | null;
}

export async function readFleetRow(env: Env): Promise<FleetRow | null> {
  return env.DB.prepare(
    `SELECT payload, observed_at, checked_at, last_error FROM ${TABLE} WHERE name = ?`,
  )
    .bind(ROW)
    .first<FleetRow>();
}

/** Stores a reading. Clears `last_error`: a snapshot that arrived IS the
 *  evidence that whatever failed last time is no longer failing. */
export async function recordFleet(env: Env, snap: FleetSnapshot, now: Date): Promise<void> {
  const iso = now.toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO ${TABLE} (name, payload, observed_at, checked_at, last_error)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(name) DO UPDATE SET
         payload = excluded.payload,
         observed_at = excluded.observed_at,
         checked_at = excluded.checked_at,
         last_error = NULL`,
    )
      .bind(ROW, JSON.stringify(snap), iso, iso)
      .run();
  } catch (err) {
    console.warn(`${TAG}_write_failed -- ${String(err).slice(0, 160)}`);
  }
}

/** Records that a refresh was ATTEMPTED and failed.
 *
 *  The previous `payload` and `observed_at` are deliberately KEPT and only
 *  `checked_at` moves, which is why those columns are separate. Two things
 *  fall out of it: the page can still show the last known fleet while saying
 *  the last check failed -- and saying how old it is -- and the TTL holds, so
 *  a rotated key costs one upstream call a minute rather than one per load. */
export async function recordFleetError(env: Env, detail: string, now: Date): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO ${TABLE} (name, checked_at, last_error) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         checked_at = excluded.checked_at,
         last_error = excluded.last_error`,
    )
      .bind(ROW, now.toISOString(), detail.slice(0, 200))
      .run();
  } catch (err) {
    console.warn(`${TAG}_error_write_failed -- ${String(err).slice(0, 160)}`);
  }
}

// ── The report ───────────────────────────────────────────────────────────────

export interface FleetSessionReport {
  id: string;
  title: string;
  updated_at: string;
  /** How long since this session was touched. THE NUMBER THE WHOLE PAGE TURNS
   *  ON -- it is the only evidence that a `running` agent has stopped. */
  idle_minutes: number | null;
  tool_call_count: number | null;
  token_used: number | null;
  token_max: number | null;
  token_percent: number | null;
  /** False when the agent had no orchestrator session and this is just its
   *  newest chat. Rendered, because "the SDR loop last moved 4 minutes ago"
   *  and "somebody chatted with it 4 minutes ago" are different claims. */
  is_orchestrator: boolean;
}

export interface FleetAgentReport {
  id: string;
  name: string;
  status: string;
  state: FleetState;
  signals: FleetSignals;
  /** Minutes since `started_at`. 117 days on the real fleet, which is why the
   *  browser renders it in days rather than minutes. */
  uptime_minutes: number | null;
  cores: number | null;
  memory: number | null;
  error_message: string | null;
  last_error_at: string | null;
  last_error_minutes: number | null;
  /** Null when the agent has no sessions, or when listing them failed. */
  session: FleetSessionReport | null;
  /** Why `session` is null, when the reason was a failed call rather than an
   *  agent that simply has none. */
  session_error: string | null;
  /** The idle measurement the state was decided on -- from the session when
   *  there is one, and from `started_at` when there is not. An agent that has
   *  been up 117 days and never opened a session IS quiet; a freshly started
   *  one is not, and without this fallback both would read as `ok`. */
  idle_minutes: number | null;
  /** Which of the two the number above came from, so the page never presents
   *  an uptime as though it were session activity. */
  idle_from: "session" | "started" | "unknown";
  /** IS THE ORCHESTRATOR ACTUALLY RUNNING. Derived from CPU
   *  samples, independently of everything above -- `state` is about the
   *  agent's health, this is about whether work is happening right now. */
  run: RunVerdict;
  /** What it last SAID it was doing. Best effort, frequently null, and never
   *  an input to `run`. */
  note: OrchestratorNote | null;
  /** THE "RUN ORCHESTRATOR" BUTTON'S STATE, decided here and
   *  not in the browser. */
  nudge: AgentNudge;
}

/** Everything the row needs to draw the button, decided on the server.
 *
 *  public/agents.js does not compute whether a cooldown has elapsed, does not
 *  know NUDGE_COOLDOWN_MINUTES, and above all does not compose the message --
 *  see the header of src/nudge.ts for why the text is not something a client
 *  is allowed to supply. The browser renders these fields and judges nothing,
 *  the same rule the health states follow. */
export interface AgentNudge {
  /** False means the button is DISABLED, and `blocked` says why. Never a
   *  silent no-op: a control that does nothing without saying so is worse
   *  than no control. */
  available: boolean;
  blocked: "cooldown" | "no_orchestrator_session" | "unconfigured" | null;
  /** Minutes left, for the disabled button's label. Null unless `blocked` is
   *  `cooldown`. */
  cooldown_minutes: number | null;
  /** Which of the two messages this agent would get RIGHT NOW, and its exact
   *  text. Sent to the browser so the confirmation can show what will be sent
   *  rather than asking for consent to something unseen.
   *
   *  ADVISORY ONLY. The route re-derives both from the state at POST time and
   *  never trusts anything the browser echoes back, so a snapshot that ages
   *  between the render and the click sends the message that matches reality
   *  rather than the one that was previewed. The response then reports which
   *  variant actually went. */
  variant: NudgeVariant;
  message: string;
  /** The last nudge of either outcome -- "nudged by toby@ 4m ago", or the
   *  error from a post JetHatch refused. Null when this agent has never been
   *  nudged. */
  last: NudgeRecord | null;
  last_minutes_ago: number | null;
}

/** Builds the button's state for one row.
 *
 *  ORDER OF THE BLOCKS is the order of their permanence, so the reader is told
 *  the most fundamental reason rather than the most recent one:
 *
 *    unconfigured            -- no key. Nothing can be sent to anybody.
 *    no_orchestrator_session -- there is no thread to post into. Reporting a
 *                               cooldown here would imply a button that would
 *                               otherwise work.
 *    cooldown                -- it would work, just not yet. */
function agentNudge(
  entry: FleetSnapshot["agents"][number],
  run: RunVerdict,
  seen: NudgeSummary | null,
  configured: boolean,
  now: number,
): AgentNudge {
  const variant = nudgeVariant(run.state);
  const session = entry.session;
  // The COOLDOWN is measured against the last DELIVERED nudge; the row
  // DISPLAYS the last of either outcome. See NudgeSummary in src/nudge.ts for
  // why those must not be the same row.
  const remaining = cooldownRemaining(seen?.last_ok ?? null, now);
  const base = {
    variant,
    message: nudgeMessage(variant, run.zero_streak),
    last: seen?.last ?? null,
    last_minutes_ago: minutesSince(seen?.last.nudged_at, now),
  };

  if (!configured) return { ...base, available: false, blocked: "unconfigured", cooldown_minutes: null };
  // NEVER A NEW THREAD. An agent whose newest session is somebody's ad-hoc
  // chat has no orchestrator loop to restart, and posting a recovery
  // instruction into a human's conversation would start the parallel thread
  // this feature exists to avoid -- one somebody then has to reconcile.
  if (!session || !isOrchestratorSession(session)) {
    return { ...base, available: false, blocked: "no_orchestrator_session", cooldown_minutes: null };
  }
  if (remaining !== null) {
    return { ...base, available: false, blocked: "cooldown", cooldown_minutes: remaining };
  }
  return { ...base, available: true, blocked: null, cooldown_minutes: null };
}

function agentReport(
  entry: FleetSnapshot["agents"][number],
  samples: RunSample[],
  seenNudge: NudgeSummary | null,
  configured: boolean,
  now: number,
): FleetAgentReport {
  const { agent, session, session_error } = entry;
  const sessionIdle = minutesSince(session?.updated_at, now);
  const uptime = minutesSince(agent.started_at, now);
  const idle = sessionIdle !== null ? sessionIdle : uptime;
  const percent = tokenPercent(session?.token_used ?? null, session?.token_max ?? null);
  const lastErrorMinutes = minutesSince(agent.last_error_at, now);

  const input: StateInput = {
    status: agent.status,
    error_message: agent.error_message ?? null,
    last_error_minutes: lastErrorMinutes,
    idle_minutes: idle,
    token_percent: percent,
  };

  // Computed once and used twice: it decides the row's run chip AND which of
  // the two messages the button would send. Deriving it a second time inside
  // agentNudge() would be a second copy of the rule, free to disagree with the
  // chip the admin is looking at when they press the button.
  const run = runState(
    {
      status: agent.status,
      samples,
      cpu_cores_used: entry.metrics?.cpu_cores_used ?? null,
      memory_percent: entry.metrics?.memory_percent ?? null,
    },
    now,
  );

  return {
    id: agent.id,
    name: agent.name,
    status: agent.status,
    state: agentState(input),
    signals: agentSignals(input),
    uptime_minutes: uptime,
    cores: agent.cores ?? null,
    memory: agent.memory ?? null,
    error_message: agent.error_message ?? null,
    last_error_at: agent.last_error_at ?? null,
    last_error_minutes: lastErrorMinutes,
    session:
      session === null
        ? null
        : {
            id: session.id,
            title: session.title,
            updated_at: session.updated_at,
            idle_minutes: sessionIdle,
            tool_call_count: session.tool_call_count ?? null,
            token_used: session.token_used ?? null,
            token_max: session.token_max ?? null,
            token_percent: percent,
            is_orchestrator: isOrchestratorSession(session),
          },
    session_error,
    idle_minutes: idle,
    idle_from: sessionIdle !== null ? "session" : uptime !== null ? "started" : "unknown",
    run,
    // Computed AFTER the run verdict and from a different input entirely.
    // orchestratorNote() cannot throw and returns null for every failure, so
    // there is no path from a reworded orchestrator prompt to a wrong CPU
    // state -- the property AGENT-U-041 pins.
    note: orchestratorNote(entry.message ?? null, now),
    nudge: agentNudge(entry, run, seenNudge, configured, now),
  };
}

/** UNHEALTHY FIRST. Within a rank, the one that has been broken LONGEST,
 *  then by name so the order is stable between polls -- a list that reshuffled
 *  every 30 seconds would be unreadable. */
/** The rank a row actually sorts on.
 *
 *  A stalled ORCHESTRATOR has to lift the row even when the agent's health
 *  state is `ok`, which is the usual case: its session is moving, so none of
 *  the health rules fire. Without this, the one row the page was built to
 *  surface would sort to the bottom underneath five green ones -- the exact
 *  failure src/agents.ts's header says the sort exists to prevent.
 *
 *  Lifted to `quiet`'s rank, not above `errored`. A stalled orchestrator and a
 *  quiet one are the same problem -- work has stopped -- and an agent whose
 *  runtime reported a concrete error still outranks an inference, however good
 *  the inference. */
function sortRank(a: FleetAgentReport): number {
  return a.run.state === "stalled"
    ? Math.max(STATE_RANK[a.state], STATE_RANK.quiet)
    : STATE_RANK[a.state];
}

function bySeverity(a: FleetAgentReport, b: FleetAgentReport): number {
  const rank = sortRank(b) - sortRank(a);
  if (rank !== 0) return rank;
  const idle = (b.idle_minutes ?? -1) - (a.idle_minutes ?? -1);
  if (idle !== 0) return idle;
  return a.name.localeCompare(b.name);
}

export interface FleetReport {
  /** False when JETHATCH_API_KEY is unset. Distinct from "configured but
   *  unreadable": one is a deploy step, the other is an outage, and the page
   *  says something different for each. */
  configured: boolean;
  /** False when the panel is showing an upstream failure. NOT the health of
   *  the fleet -- an `ok: true` report can be full of stalled agents. */
  ok: boolean;
  agents: FleetAgentReport[];
  /** How many are at or above NEEDS_ATTENTION_RANK, OR whose orchestrator has
   *  been caught stalled.
   *
   *  THE RUN STATE HAD TO BE FOLDED IN HERE. A stalled orchestrator is very
   *  often `ok` by the health rules -- its session is being written to, so it
   *  is not idle, not errored and not stopped. That is the entire deception.
   *  Counting only the health states would let the headline read "All 6 agents
   *  working" over a row that says Stalled, which is the twelve-hour incident
   *  reproduced in a smaller font.
   *
   *  Only `stalled` joins it. `down` does not: an agent that is deliberately
   *  stopped already ranks as `stopped`, and a `down` caused by an unreadable
   *  metrics endpoint is a fact about OUR call, not an agent that needs
   *  anyone's attention. */
  needs_attention: number;
  /** How many orchestrators are stalled, on its own as well as in the count
   *  above -- the page says "1 orchestrator stalled" rather than making the
   *  reader diff two numbers. */
  run_stalled: number;
  observed_at: string | null;
  observed_minutes_ago: number | null;
  checked_at: string | null;
  /** True when this response cost NO upstream call. */
  cached: boolean;
  last_error: string | null;
}

/** Turns a cache row into the rendered answer. The states are derived HERE,
 *  against `now`, from the absolute timestamps in the stored payload -- never
 *  read back from the cache -- so a snapshot that is 59 seconds old still
 *  reports idle times that are correct to the second. */
function report(
  row: FleetRow | null,
  samples: Map<string, RunSample[]>,
  nudges: Map<string, NudgeSummary>,
  configured: boolean,
  cached: boolean,
  now: number,
): FleetReport {
  let agents: FleetAgentReport[] = [];
  let parseError: string | null = null;

  if (row?.payload) {
    try {
      const snap = JSON.parse(row.payload) as FleetSnapshot;
      agents = (snap.agents ?? [])
        .map((entry) =>
          agentReport(
            entry,
            samples.get(entry.agent.id) ?? [],
            nudges.get(entry.agent.id) ?? null,
            configured,
            now,
          ),
        )
        .sort(bySeverity);
    } catch (err) {
      // A corrupt row must not 500 the page. Reported as an error the reader
      // can see; the next successful refresh overwrites it.
      parseError = `fleet_cache_unreadable: ${String(err).slice(0, 120)}`;
    }
  }

  const lastError = parseError ?? row?.last_error ?? null;
  return {
    configured,
    ok: configured && lastError === null,
    agents,
    needs_attention: agents.filter(
      (a) => STATE_RANK[a.state] >= NEEDS_ATTENTION_RANK || a.run.state === "stalled",
    ).length,
    run_stalled: agents.filter((a) => a.run.state === "stalled").length,
    observed_at: row?.observed_at ?? null,
    observed_minutes_ago: minutesSince(row?.observed_at, now),
    checked_at: row?.checked_at ?? null,
    cached,
    last_error: lastError,
  };
}

/** This refresh's readings, one row per agent, in the shape 0009 stores.
 *
 *  `session_updated_at` is captured HERE, from the snapshot that was just
 *  read, rather than looked up when the streak is computed. That is the whole
 *  reason the column exists: the stall rule asks "was the session claiming to
 *  be active AT THE MOMENT the CPU was read", and answering it later against
 *  the newest known session time would let one burst of activity make every
 *  historical sample look active in retrospect. */
function sampleRows(snap: FleetSnapshot): RunSampleWrite[] {
  return snap.agents.map((entry) => ({
    agent_id: entry.agent.id,
    // Overwritten by recordRunSamples with its own `now`; the field is here to
    // satisfy the shape, and the writer owns the clock so that every row in a
    // batch shares one timestamp.
    sampled_at: "",
    cpu_usage: entry.metrics?.cpu_usage ?? null,
    session_updated_at: entry.session?.updated_at ?? null,
    session_id: entry.session?.id ?? null,
    agent_name: entry.agent.name,
    session_orchestrator: entry.session ? (isOrchestratorSession(entry.session) ? 1 : 0) : null,
    agent_status: entry.agent.status ?? null,
  }));
}

// ── The route ────────────────────────────────────────────────────────────────

/** ADMIN ONLY. The router's gate has established a live
 *  session; this adds the role check, and answers a member `403
 *  admin_required` -- the same body src/invites.ts answers, because it is the
 *  same refusal and the browser already knows how to draw it.
 *
 *  The check is FIRST, before the cache read and before any outbound call: a
 *  member must not be able to make this Worker spend JetHatch's rate limit.
 *
 *  Reasoning for the gate itself is at the top of this file. `user` is read
 *  for the role and for nothing else -- there is still no tenant scope here,
 *  because none of this is about a tenant's calls.
 *
 *  ── FAIL SOFT, WHICH IS MOST OF WHAT THIS FUNCTION DOES ──
 *
 *  An unreachable JetHatch, a rejected key and an unset key are all answered
 *  200 with `last_error` set, NOT 5xx. A 503 here would say "Outbound Deck is
 *  broken" when the truth is "a third party is", and the browser would draw a
 *  dead page instead of the sentence explaining it. The only 503 this route
 *  can produce is D1 being unusable -- OUR infrastructure, the same condition
 *  src/status.ts reports the same way. */
export async function handleAgents(
  env: Env, user: SdrUser, opts: { force?: boolean } = {},
): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);

  const now = Date.now();

  try {
    const cached = await readFleetRow(env);

    /** The two D1 side-tables the report needs, read TOGETHER -- they are
     *  independent of each other and of the snapshot, so serialising them
     *  would add a round trip to every load for no benefit. */
    const draw = async (row: FleetRow | null, fromCache: boolean): Promise<Response> => {
      const [samples, nudges] = await Promise.all([readRunSamples(env), readNudges(env)]);
      return json(report(row, samples, nudges, isConfigured(env.JETHATCH_API_KEY), fromCache, now));
    };

    // Fails closed (R-4): no key means no call, not a call that 401s. Anything
    // a previously configured deploy left behind is still shown, with
    // `configured: false` beside it.
    if (!isConfigured(env.JETHATCH_API_KEY)) return draw(cached, true);

    // A CACHE HIT TAKES NO SAMPLE. The stored ones are still read and the run
    // states re-derived from them against `now`, so the row stays honest about
    // how old its CPU reading is -- but no new sample is appended, because no
    // reading was taken. This is what keeps consecutive samples at least one
    // TTL apart and lets STALL_SAMPLES be read as a duration: ten page loads
    // in a minute must not be able to manufacture ten readings.
    //
    // A FORCED read (F116) only lowers the TTL to FLEET_FORCE_MIN_SECONDS.
    // Inside the normal TTL it still takes no sample, for the same reason.
    const withinTtl = isFresh(cached, now, FLEET_TTL_SECONDS);
    if (isFresh(cached, now, opts.force ? FLEET_FORCE_MIN_SECONDS : FLEET_TTL_SECONDS)) {
      return draw(cached, true);
    }

    const snap = await snapshot(env);
    if (!snap.ok) {
      // Nothing was read, so nothing is sampled -- NOT a row of nulls. A
      // JetHatch outage is not evidence about anybody's CPU, and writing it in
      // as one would break every streak and then, once upstream recovered,
      // start counting again from an outage. The page shows the last samples
      // with their real age on them.
      await recordFleetError(env, snap.detail, new Date(now));
      return draw(await readFleetRow(env), false);
    }

    await recordFleet(env, snap.data, new Date(now));
    if (!withinTtl) await recordRunSamples(env, sampleRows(snap.data), new Date(now));
    return draw(await readFleetRow(env), false);
  } catch (err) {
    // A reachable but un-migrated database answers SELECT 1 and then throws on
    // the first real table. This page reporting itself as broken is more
    // useful than a 500 -- the same call src/status.ts makes.
    return json(
      {
        configured: isConfigured(env.JETHATCH_API_KEY),
        ok: false,
        agents: [],
        needs_attention: 0,
        run_stalled: 0,
        error: "fleet_unavailable",
        last_error: String(err).slice(0, 200),
      },
      503,
    );
  }
}

// ── POST /api/agents/{id}/nudge -- "Run orchestrator" ────────

/** The one route in this product that makes something happen to a production
 *  agent. Everything about its shape is about being careful with that.
 *
 *  ── IT DOES NOT READ THE FLEET UPSTREAM ──
 *
 *  The session id and the run state both come from the CACHE the page is
 *  already showing, never from a fresh 1+3N read. Two reasons, and the second
 *  is the important one:
 *
 *    1. Cost. A button that spent nineteen upstream calls before sending one
 *       message would make the recovery path the most expensive thing on the
 *       page, and it is pressed exactly when upstream is already unhappy.
 *    2. HONESTY. The admin pressed the button against what the page showed
 *       them. Re-reading upstream first would mean the message sent could be
 *       decided by a state they never saw -- including sending the plain nudge
 *       to an agent the page told them was stalled, which is the one
 *       substitution this feature exists to prevent.
 *
 *  So the snapshot is the contract, and a stale one is refused rather than
 *  papered over: with no cached entry for this agent there is no session id
 *  this code is willing to invent.
 *
 *  ── THE VARIANT IS RE-DERIVED HERE ANYWAY ──
 *
 *  From the samples, against the clock, at POST time -- not taken from the
 *  request. The browser sends an agent id and nothing else. See the header of
 *  src/nudge.ts: if the text were a parameter this would be an authenticated
 *  relay for posting arbitrary instructions into a production orchestrator. */
export async function handleNudge(env: Env, user: SdrUser, agentId: string): Promise<Response> {
  // FIRST, as in handleAgents: a member must not be able to reach any of the
  // work below, let alone cause a write to somebody else's fleet.
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);

  const now = Date.now();

  try {
    if (!isConfigured(env.JETHATCH_API_KEY)) {
      // Fails CLOSED (R-4), and 503 rather than the read route's 200: the page
      // may honestly draw an unconfigured fleet, but an ACTION that cannot be
      // performed must not answer as though it were.
      return json({ ok: false, error: "jethatch_unconfigured" }, 503);
    }

    const row = await readFleetRow(env);
    const entry = findEntry(row, agentId);
    if (entry === null) {
      // No snapshot, a snapshot that predates this agent, or an excluded one.
      // 404 rather than a fresh upstream read: this route will not invent a
      // session id, and "open the page first" is a true and actionable answer.
      return json({ ok: false, error: "agent_unknown" }, 404);
    }

    const session = entry.session;
    if (!session || !isOrchestratorSession(session)) {
      // NEVER A NEW THREAD, and never somebody's ad-hoc chat. A parallel
      // conversation is one a human then has to reconcile against the real
      // orchestrator log.
      return json({ ok: false, error: "no_orchestrator_session" }, 409);
    }

    // THE COOLDOWN, ON THE SERVER. The disabled button is one browser's
    // opinion; the race this guards is two browsers, and only D1 sees both.
    const lastOk = await readCooldownNudge(env, agentId);
    const remaining = cooldownRemaining(lastOk, now);
    if (remaining !== null && lastOk !== null) {
      // SAYS WHY, and says WHO -- the whole reason the cooldown exists is that
      // the other admin already did this, and a bare 429 would leave the
      // reader to guess that.
      return json(
        {
          ok: false,
          error: "nudge_cooldown",
          cooldown_minutes: remaining,
          cooldown_total_minutes: NUDGE_COOLDOWN_MINUTES,
          last: lastOk,
          last_minutes_ago: minutesSince(lastOk.nudged_at, now),
        },
        429,
      );
    }

    const samples = await readRunSamples(env);
    const run = runState(
      {
        status: entry.agent.status,
        samples: samples.get(agentId) ?? [],
        cpu_cores_used: entry.metrics?.cpu_cores_used ?? null,
        memory_percent: entry.metrics?.memory_percent ?? null,
      },
      now,
    );
    const variant = nudgeVariant(run.state);
    const message = nudgeMessage(variant, run.zero_streak);

    const sent = await postSessionMessage(env, session.id, message);

    // RECORDED EITHER WAY. A failure has to reach the row, and it must not
    // start a cooldown -- readCooldownNudge() filters on ok = 1 for exactly
    // that reason.
    const record = {
      agent_id: agentId,
      nudged_by: user.email,
      variant,
      session_id: session.id,
      ok: sent.ok,
      error: sent.ok ? null : sent.detail,
    };
    const recorded = await recordNudge(env, record, new Date(now));

    // 200 EVEN WHEN THE POST FAILED, which is the same call handleAgents
    // makes and for the same reason: a third party refusing must not make this
    // screen look broken. The body is not ambiguous about it -- `ok` is false
    // and `nudge.error` carries the sentence the row renders. The route's own
    // failures are still 4xx/5xx above and below this line.
    return json({
      ok: sent.ok,
      nudge: { ...record, nudged_at: new Date(now).toISOString() },
      message,
      // False means the message WAS delivered but the ledger write failed --
      // so the cooldown is not holding and the row will not remember. Worth
      // saying out loud rather than reporting a clean success.
      recorded,
      cooldown_total_minutes: NUDGE_COOLDOWN_MINUTES,
    });
  } catch (err) {
    // D1 unusable -- OUR infrastructure, the same 503 handleAgents answers.
    return json({ ok: false, error: "nudge_unavailable", detail: String(err).slice(0, 200) }, 503);
  }
}

/** The cached snapshot entry for one agent, or null.
 *
 *  Honours EXCLUDED_AGENT_IDS: an agent the page refuses to draw is an agent
 *  this route refuses to poke, even if a stale payload still names it. */
function findEntry(row: FleetRow | null, agentId: string): FleetSnapshot["agents"][number] | null {
  if (!row?.payload) return null;
  if (EXCLUDED_AGENT_IDS.has(agentId)) return null;
  try {
    const snap = JSON.parse(row.payload) as FleetSnapshot;
    return (snap.agents ?? []).find((e) => e.agent.id === agentId) ?? null;
  } catch {
    // A corrupt cache row is "we do not know this agent", not a 500.
    return null;
  }
}

// ── CRON FLEET SAMPLING ──────────────────────────────────────
//
// THE GAP THIS CLOSES. Through TASK-004-024, samples were written only when
// somebody loaded the page with a cold cache. So a stall beginning at 3am was
// invisible until a human looked -- and then took THREE MORE REFRESHES to
// confirm, because the streak started from scratch at the moment they arrived.
// The twelve-hour incident is precisely a stall nobody was looking at.
//
// Sampling on the tick means the history already exists when somebody opens
// the page, and the verdict is available on the first render rather than the
// third.

/** How stale the sample history must be before the cron takes a reading.
 *
 *  FIVE MINUTES, and the ceiling on this number is not a matter of taste:
 *  stallStreak() breaks a run when consecutive samples are more than
 *  STALL_SAMPLE_MAX_GAP_MINUTES (10) apart, so a sampler slower than that
 *  could never assemble a streak at all and the whole feature would be
 *  decoration. Five leaves exactly one tick of slack -- a single missed cycle
 *  puts two samples 10 minutes apart, which the rule still accepts, and two
 *  missed cycles correctly break the run.
 *
 *  Unattended detection is therefore STALL_SAMPLES readings at 5 minutes =
 *  about 10 minutes, against a failure that previously ran for twelve hours.
 *
 *  ── AND THE SUBREQUEST BUDGET, WHICH IS THE REASON IT IS NOT EVERY TICK ──
 *
 *  This work shares an invocation with the fetch drain, which claims up to
 *  CLAIM_LIMIT (20) jobs and fetches each one, against a 50-subrequest tier.
 *  A sampling pass costs 1+2N -- 13 for the real fleet of six. Every minute
 *  that is 13 subrequests and a JetHatch call 1,440 times a day for nothing;
 *  on the same tick as a full drain it also risks the ceiling that
 *  FLEET_AGENT_CAP was lowered to respect. Once per five minutes costs an
 *  average of 2.6 subrequests a minute and leaves the drain its headroom. */
export const SAMPLE_MIN_INTERVAL_MINUTES = 5;

/** The sampler's hard deadline.
 *
 *  Handed to fetch() as an AbortSignal rather than raced against, so a hung
 *  JetHatch actually releases the socket and the subrequest instead of merely
 *  being stopped waiting for. Ten seconds is generous for 13 parallel calls
 *  and far inside the minute before the next tick. */
export const SAMPLE_DEADLINE_MS = 10_000;

export interface SampleResult {
  /** Rows written. Zero is a legitimate answer for an empty fleet. */
  sampled: number;
  /** Why nothing was written, when nothing was. Returned rather than logged so
   *  a test can assert the gate held without reading console output. */
  skipped: "unconfigured" | "too_soon" | "upstream_failed" | null;
}

/** One sampling pass. NEVER THROWS, and returns what it did.
 *
 *  ── WHY IT DOES NOT READ MESSAGES, AND DOES NOT WRITE THE FLEET CACHE ──
 *
 *  A page read costs 1+3N: agents, then sessions + metrics + the orchestrator's
 *  newest message per agent. SAMPLING NEEDS ONLY 1+2N. The quote is decoration
 *  on a CPU measurement -- it is never an input to the run state (AGENT-U-041)
 *  and it is re-read whenever a human actually opens the page. Fetching it on
 *  a schedule nobody is watching would spend a third of the budget on prose
 *  that would be stale by the time anyone read it.
 *
 *  It follows that this must NOT write sdr_agent_fleet_cache. A payload built
 *  here would have `message: null` on every row, so the first person to open
 *  the page would be served a cache-fresh fleet with every quote missing --
 *  the page would look worse at 3am than it did before this existed. The two
 *  writers stay separated by what they are for: the cron owns the SAMPLE
 *  HISTORY, the page owns the SNAPSHOT, and they meet in the same table of raw
 *  readings that stallStreak() consumes. */
export async function runFleetSampling(env: Env, now: Date = new Date()): Promise<SampleResult> {
  // Fails closed (R-4), and before the D1 read: no key means no call.
  if (!isConfigured(env.JETHATCH_API_KEY)) return { sampled: 0, skipped: "unconfigured" };

  const age = await newestSampleMinutes(env, now.getTime());
  if (age !== null && age < SAMPLE_MIN_INTERVAL_MINUTES) {
    return { sampled: 0, skipped: "too_soon" };
  }

  const signal = AbortSignal.timeout(SAMPLE_DEADLINE_MS);

  const agents = await listAgents(env, signal);
  if (!agents.ok) {
    // NOTHING IS WRITTEN, deliberately -- not a row of nulls. A JetHatch
    // outage is not evidence about anybody's CPU, and recording it as one
    // would break every streak and then start counting again from the outage.
    // The identical call handleAgents makes on a failed refresh.
    return { sampled: 0, skipped: "upstream_failed" };
  }

  const fleet = selectFleet(agents.data);

  // Parallel, for the reason snapshot() gives: independent round trips to a
  // third party, and one agent's failure is its own.
  const rows: RunSampleWrite[] = await Promise.all(
    fleet.map(async (agent) => {
      const [sessions, metrics] = await Promise.all([
        listSessions(env, agent.id, signal),
        getMetrics(env, agent.id, signal),
      ]);
      const session = sessions.ok ? pickSession(sessions.data) : null;
      return {
        agent_id: agent.id,
        // Overwritten by recordRunSamples with its own clock, so every row in
        // the batch shares one timestamp.
        sampled_at: "",
        // A failed metrics read reaches the table as NULL -- "unknown", which
        // BREAKS a streak -- and never as 0.0, which would extend one.
        cpu_usage: metrics.ok ? (metrics.data.cpu_usage ?? null) : null,
        session_updated_at: session?.updated_at ?? null,
        session_id: session?.id ?? null,
        // F58/F59: what Directives needs to trust this sample without a snapshot.
        agent_name: agent.name,
        session_orchestrator: session ? (isOrchestratorSession(session) ? 1 : 0) : null,
        // F63: a stale snapshot cannot say the agent was stopped since; this can.
        agent_status: agent.status ?? null,
      };
    }),
  );

  await recordRunSamples(env, rows, now);
  return { sampled: rows.length, skipped: null };
}
