// Orchestrator RUN STATE -- whether an agent's orchestrator is
// actually doing work right now, and on what.
//
// ── WHY THIS IS NOT THE SAME QUESTION src/agents.ts ANSWERS ──────────────────
//
// The fleet panel answers "is this agent healthy", from `status`, `error_*`
// and how long ago its session was touched. That catches the stall whose
// symptom is SILENCE: the session stops being written to, `updated_at` stops
// moving, and after 30 minutes the row goes amber.
//
// It cannot catch the stall whose symptom is NOISE. During the twelve-hour
// incident the orchestrator kept reporting "mid-generation, last activity 13s
// ago" and its message count kept climbing, so every timestamp said progress
// -- while the box sat at `cpu_usage` 0.0. Nothing was running. The messages
// were the orchestrator describing work it was not doing.
//
// So the two features divide the failure space, and neither is redundant:
//
//   session stopped moving        -> src/agents.ts   `stalled` / `quiet`
//   session moving, CPU flat      -> HERE            `stalled`
//
// CPU is the signal that cannot lie, because it is not produced by the thing
// under suspicion. An orchestrator can write "Phase 2, claiming 800153" while
// wedged; it cannot fake a busy CPU.
//
// ── ...AND WHY CPU ALONE IS NOT ENOUGH EITHER ────────────────────────────────
//
// `cpu_usage` 0.0 is the NORMAL reading for a healthy SDR orchestrator. These
// agents work in cycles and spend most of their life between them; Saleout
// (3fe49ab2) and plqi (962b7ae6) both read exactly 0.0 while genuinely idle.
// A panel that called one 0.0 a stall would be wrong about most of the fleet
// most of the time, and would be ignored within a day.
//
// The discriminator is therefore not the value but the RUN of values, taken
// together with what the session was claiming at each reading. See stallStreak().

import type { Env } from "./types";

// ── The thresholds, on the server and in one place ───────────────────────────
// Same rule as src/agents.ts and src/quota.ts: thresholds get quietly
// mistyped, and only a unit test on this side can put a value on each side of
// one. public/agents.js maps a state onto a colour and judges nothing.

/** At or below this percent, the box is doing NOTHING.
 *
 *  Not 0 exactly. A container at rest still shows a fraction of a percent from
 *  its own supervisor and whatever else shares the host, and a rule written
 *  against `=== 0` would miss a genuine stall reading 0.4 while gaining
 *  nothing. Set low deliberately: this is "the CPU is at rest", not "the CPU
 *  is quiet", and an orchestrator that is actually executing a tool call,
 *  spawning a sub-agent or parsing a queue is nowhere near 1%. */
export const CPU_IDLE_PERCENT = 1;

/** How recently a session must have been touched to still be CLAIMING that
 *  work is in progress.
 *
 *  Tight on purpose, and this is the constant that stops the false positive.
 *  An agent idle between cycles is not writing to its session, so its
 *  `updated_at` ages out of this window within minutes and the row reads
 *  "idle between cycles" -- correctly, and without ever entering the stall
 *  arithmetic. An agent wedged mid-generation keeps its session fresh (that
 *  was the whole deception: "last activity 13s ago"), so it stays inside this
 *  window on every sample and the streak accumulates.
 *
 *  Five minutes rather than src/agents.ts's 30: that one is asking "has this
 *  gone quiet", which is a question about hours. This one is asking "is it
 *  claiming to be busy RIGHT NOW", which is a question about the last cycle. */
export const RUN_ACTIVE_MINUTES = 5;

/** N -- HOW MANY CONSECUTIVE ZERO-CPU SAMPLES BEFORE THIS IS CALLED A STALL.
 *
 *  Three. The reasoning, since this is the number the whole feature turns on:
 *
 *  ONE is worthless. It is the reading a healthy agent gives between cycles,
 *  which is most of the time. Saleout and plqi are the standing proof.
 *
 *  TWO is nearly worthless for the same reason: samples are taken at most once
 *  per FLEET_TTL_SECONDS, so two readings can both land inside a single quiet
 *  gap between two cycles of ordinary work.
 *
 *  THREE consecutive samples are at least two TTLs -- two full minutes -- of
 *  continuously idle CPU, during which the session was RE-CONFIRMED as active
 *  at every single reading (see stallStreak: the session check is per sample,
 *  not once at the end). A healthy agent cannot produce that: if it is idle
 *  between cycles its session goes quiet and breaks the streak on the session
 *  test, and if it is working its CPU breaks the streak on the CPU test. To
 *  score three it has to insist it is mid-generation for two minutes while
 *  running nothing, which is precisely the incident.
 *
 *  Higher would be safer and slower. Four samples is three-plus minutes before
 *  the panel will say anything, and the failure being caught lasted TWELVE
 *  HOURS -- the cost of another minute is zero and the cost of a false alarm
 *  is the whole panel's credibility. Three is the point where the evidence
 *  stops being explicable by an ordinary idle gap; going past it buys
 *  confidence nobody needs against a twelve-hour clock. */
export const STALL_SAMPLES = 3;

/** A streak is broken by a GAP IN OBSERVATION, not just by a busy reading.
 *
 *  Samples are written only when someone loads the page and the cache is cold,
 *  so "the last three rows" can span three minutes or three days. Three
 *  zero-CPU readings taken a day apart are not evidence of a two-minute stall;
 *  they are three unrelated glimpses of an agent that was idle each time
 *  somebody happened to look.
 *
 *  Ten minutes is generous against a 60s sampling interval -- it tolerates a
 *  page nobody opened for a few minutes -- while refusing to treat yesterday's
 *  reading as the one before this morning's. */
export const STALL_SAMPLE_MAX_GAP_MINUTES = 10;

/** How many samples per agent are kept. Only the newest STALL_SAMPLES are ever
 *  read; the rest are headroom so N can be raised without waiting for history
 *  to rebuild, and so a human debugging a verdict can see one step past it. */
export const RUN_SAMPLE_KEEP = 8;

// ── The states ───────────────────────────────────────────────────────────────

/** WORKING -- CPU above idle. The orchestrator is executing something.
 *
 *  IDLE -- CPU at rest, and no stall streak. This is the NORMAL state for an
 *  SDR orchestrator between cycles and must never render as a fault; it is the
 *  state Saleout and plqi are in whenever they read 0.0.
 *
 *  STALLED -- STALL_SAMPLES consecutive readings of "the session says it is
 *  working and the CPU says nothing is". The one this feature exists for.
 *
 *  DOWN -- the agent is not running, or its metrics could not be read. */
export type RunState = "working" | "idle" | "stalled" | "down";

/** Why a `down`, because the three causes need three different sentences and
 *  a single word for all of them would misreport two of them.
 *
 *  In particular `metrics_unreachable` is OUR call failing, not the agent
 *  falling over -- the agent may be perfectly fine. The page has to say "can't
 *  read this" rather than "this is dead", or a blip in one API turns into six
 *  rows claiming an outage that is not happening. */
export type RunReason =
  | "agent_not_running"
  | "metrics_unreachable"
  | "no_reading_yet"
  | null;

/** One stored reading. Absolute timestamps only -- the verdict is re-derived
 *  against the clock on every read, never stored. */
export interface RunSample {
  sampled_at: string;
  /** Percent 0-100, or NULL for "the metrics call failed". The distinction is
   *  load-bearing: a failed call is not an idle CPU, and conflating them would
   *  manufacture a stall out of an upstream outage. */
  cpu_usage: number | null;
  /** The session's `updated_at` AS IT WAS when this sample was taken. */
  session_updated_at: string | null;
  session_id: string | null;
  /** The agent's name when sampled (0016). Lets Directives map a lane to an
   *  agent id without a fleet snapshot (F59). NULL on rows older than 0016. */
  agent_name?: string | null;
  /** 1 when `session_id` passed isOrchestratorSession() at sampling time, 0
   *  when it was a plain chat, NULL when unknown (pre-0016). Only 1 may be
   *  posted into (F58). */
  session_orchestrator?: number | null;
  /** The agent's upstream status when sampled (0017), verbatim. NULL when
   *  unknown (pre-0017); only "running" may be posted to (F63). */
  agent_status?: string | null;
}

export interface RunVerdict {
  state: RunState;
  reason: RunReason;
  /** The newest reading, for display. Null when there is none. */
  cpu_usage: number | null;
  cpu_cores_used: number | null;
  memory_percent: number | null;
  /** When the newest reading was taken, so the page can date it rather than
   *  present a 59-second-old sample as live. */
  sampled_at: string | null;
  sampled_minutes_ago: number | null;
  /** How many consecutive samples satisfied BOTH stall conditions. Reported so
   *  the row can say "2 of 3" -- a stall building is worth seeing before it
   *  trips, and it also makes the rule auditable from the page itself. */
  zero_streak: number;
  /** N, echoed so public/agents.js never repeats the constant. */
  stall_samples: number;
}

function minutesBetween(fromIso: string | null | undefined, toMs: number): number | null {
  if (!fromIso) return null;
  const then = Date.parse(fromIso);
  if (Number.isNaN(then)) return null;
  // Clamped at zero for the reason src/health.ts and src/quota.ts clamp: a
  // timestamp from a host whose clock runs fast must not report a negative
  // age, which reads as a bug in the dashboard rather than in the clock.
  return Math.max(0, (toMs - then) / 60_000);
}

/** Was this sample's CPU at rest? NULL cpu is NOT at rest -- it is unknown,
 *  and unknown must never count toward a stall. */
function cpuAtRest(s: RunSample): boolean {
  return s.cpu_usage !== null && Number.isFinite(s.cpu_usage) && s.cpu_usage <= CPU_IDLE_PERCENT;
}

/** Was the session claiming to be active AT THE MOMENT this sample was taken?
 *
 *  Measured sample-time against session-time, both absolute and both stored on
 *  the row. Deliberately NOT measured against `now`: a session touched once,
 *  five samples ago, would otherwise make all five of those samples look
 *  freshly active for the next five minutes -- turning a single burst of
 *  activity into a fabricated streak. */
function sessionClaimedActive(s: RunSample): boolean {
  if (!s.session_updated_at) return false;
  const at = Date.parse(s.sampled_at);
  if (Number.isNaN(at)) return false;
  const age = minutesBetween(s.session_updated_at, at);
  return age !== null && age <= RUN_ACTIVE_MINUTES;
}

/** THE RULE. Counts how many of the newest samples, in an unbroken run, show
 *  an at-rest CPU while the session insisted it was working.
 *
 *  `samples` must be NEWEST FIRST. Four things break the run, and each is a
 *  way the evidence stops being about one continuous stall:
 *
 *    1. the CPU was busy            -- it was working
 *    2. the CPU was unknown         -- we did not read it; absence of evidence
 *    3. the session had gone quiet  -- then it is idle between cycles, which
 *                                      is the normal state and not a fault
 *    4. too long since the previous -- an observation gap, not a continuous
 *       counted sample                 stall (STALL_SAMPLE_MAX_GAP_MINUTES)
 *
 *  A change of session id also breaks it: a new orchestrator run starting is
 *  not a continuation of the previous one's silence. */
export function stallStreak(samples: RunSample[]): number {
  let streak = 0;
  let previousAt: number | null = null;
  const sessionId = samples[0]?.session_id ?? null;

  for (const s of samples) {
    if (!cpuAtRest(s)) break;
    if (!sessionClaimedActive(s)) break;
    if ((s.session_id ?? null) !== sessionId) break;

    const at = Date.parse(s.sampled_at);
    if (Number.isNaN(at)) break;
    if (previousAt !== null && (previousAt - at) / 60_000 > STALL_SAMPLE_MAX_GAP_MINUTES) break;

    previousAt = at;
    streak += 1;
  }
  return streak;
}

export interface RunInput {
  /** The agent's upstream `status`. */
  status: string;
  /** Newest first. */
  samples: RunSample[];
  cpu_cores_used: number | null;
  memory_percent: number | null;
}

/** The verdict. A pure function of (samples, thresholds, now) -- which is why
 *  0009 stores raw readings and nothing derived.
 *
 *  ORDER OF THE BRANCHES, which is the order of their certainty:
 *
 *    down     -- we know the agent is not running, or we know we cannot see
 *                it. Both are facts about observation, and neither leaves any
 *                room to infer what the orchestrator is doing.
 *    stalled  -- the streak rule has fired. Above `working` because the whole
 *                point is that a stalled agent LOOKS busy; if the session's
 *                claims could outrank the CPU evidence, the page would report
 *                the incident as healthy exactly as the old tooling did.
 *    working  -- CPU above idle.
 *    idle     -- everything else, and the ordinary state of a healthy agent.
 *
 *  NOTE ON `working`: the brief defines it as "CPU above idle AND session
 *  touched recently". It is implemented as CPU above idle alone, because the
 *  strict conjunction leaves a real case with no state to land in -- an agent
 *  burning CPU whose session has gone quiet. Calling that `idle` would be a
 *  flat lie about a busy box, so CPU wins: it is doing something. The "session
 *  has gone quiet" concern is not dropped, it is simply already src/agents.ts's
 *  `stalled`/`quiet`, and that chip renders on the same row. */
export function runState(i: RunInput, now: number): RunVerdict {
  const newest = i.samples[0] ?? null;
  const streak = stallStreak(i.samples);

  const base = {
    cpu_usage: newest?.cpu_usage ?? null,
    cpu_cores_used: i.cpu_cores_used,
    memory_percent: i.memory_percent,
    sampled_at: newest?.sampled_at ?? null,
    sampled_minutes_ago: newest ? minutesBetween(newest.sampled_at, now) : null,
    zero_streak: streak,
    stall_samples: STALL_SAMPLES,
  };

  if (i.status !== "running") return { ...base, state: "down", reason: "agent_not_running" };
  // No row at all. Only reachable in the window between this migration landing
  // and the first upstream refresh, when 0008's cache is already warm and is
  // served without taking a sample. Reported as its own reason so the page can
  // say "waiting for the first reading" rather than accusing a running agent
  // of being down.
  if (newest === null) return { ...base, state: "down", reason: "no_reading_yet" };
  if (newest.cpu_usage === null) return { ...base, state: "down", reason: "metrics_unreachable" };

  if (streak >= STALL_SAMPLES) return { ...base, state: "stalled", reason: null };
  if (!cpuAtRest(newest)) return { ...base, state: "working", reason: null };
  return { ...base, state: "idle", reason: null };
}

// ── WHAT IT SAID IT WAS DOING. BEST EFFORT, AND SEPARATELY ───────────────────
//
// The run state above is decided on CPU, which is a measurement. This section
// reads PROSE -- the newest assistant message in the orchestrator session --
// and tries to pull "Phase 2, claiming 800153" out of it.
//
// ── THIS WILL BREAK, AND THAT IS ACCEPTED ──
//
// These agents report in English, written by a model, with no contract of any
// kind. The moment somebody rewords a prompt, every pattern below stops
// matching. That is not a risk to be mitigated, it is the nature of the input,
// and the design follows from admitting it:
//
//   1. IT IS NEVER PRESENTED AS LIVE STATE. It is rendered as a QUOTE with the
//      timestamp it was written at. "Phase 2, claiming 800153" as a status
//      field would be a claim the page cannot stand behind -- the twelve-hour
//      stall was twelve hours of exactly such a claim being true-looking and
//      false. As "said 4 minutes ago: ..." it is evidence the reader weighs,
//      which is all it ever was.
//   2. A FAILURE RENDERS NOTHING. Not a stale value, not an error, not "?".
//      The line is absent. A parser that cannot read today's wording has
//      nothing to say, and saying nothing is the honest output.
//   3. IT CANNOT TOUCH THE RUN STATE. Nothing in this section is an input to
//      runState(). The CPU verdict is computed from samples alone and is
//      unaffected by a message that failed to parse, failed to fetch, or
//      never existed -- which is the property AGENT-U-041 pins.

/** How old a quote may be before it is dropped entirely.
 *
 *  Two jobs. The obvious one: "what it last reported" is not a useful phrase
 *  about a message from three hours ago, and a very old quote beside a live
 *  CPU reading invites the reader to treat the two as contemporaneous.
 *
 *  The load-bearing one: it is the backstop for the undocumented message
 *  ordering (see listMessages). If upstream paginates oldest-first, the "newest
 *  assistant message" we pick is actually one of the session's FIRST messages,
 *  and on any busy session that is hours stale. This drops it. The failure mode
 *  becomes a missing line instead of a confidently wrong one. */
export const QUOTE_MAX_AGE_MINUTES = 180;

/** Longest quote rendered. Orchestrators write paragraphs; the row has one
 *  line. Truncated with an ellipsis rather than reflowed, so it is visibly a
 *  fragment and nobody reads a cut-off sentence as a complete thought. */
export const QUOTE_MAX_CHARS = 220;

export interface OrchestratorNote {
  /** The raw sentence, trimmed and truncated. Always present. */
  quote: string;
  at: string;
  minutes_ago: number | null;
  /** The structured reading, when anything matched. All null is legal and
   *  means "we have a quote but could not parse it" -- the quote still
   *  renders, the summary does not. */
  phase: number | null;
  item: string | null;
  done: number | null;
  total: number | null;
  failed_waiting: number | null;
  /** The one-line rendering: "Phase 2, claiming 800153". EMPTY STRING when
   *  nothing matched, which is the signal to render no summary at all. */
  summary: string;
}

/** The first line with any content -- orchestrators lead with the headline and
 *  follow with detail, and the headline is the part that fits in a row. */
function firstLine(content: string): string {
  for (const raw of content.split("\n")) {
    const line = raw.replace(/[*_`#>]/g, "").trim();
    if (line) return line;
  }
  return "";
}

/** Pulls structure out of prose, one independent pattern per fact.
 *
 *  INDEPENDENT is the point: each regex fails on its own without taking the
 *  others down, so a reworded phase line still leaves "395/395" readable. A
 *  single grammar over the whole sentence would be all-or-nothing against
 *  input that has no grammar. */
function parseFacts(text: string): Pick<
  OrchestratorNote,
  "phase" | "item" | "done" | "total" | "failed_waiting"
> {
  const num = (m: RegExpMatchArray | null, at = 1): number | null => {
    if (!m) return null;
    const n = Number(m[at]);
    return Number.isFinite(n) ? n : null;
  };

  const progress = text.match(/\b(\d{1,6})\s*\/\s*(\d{1,6})\b/);
  return {
    phase: num(text.match(/\bphase\s+(\d{1,2})\b/i)),
    // Deal/lead ids: a run of digits long enough not to collide with the small
    // numbers in "Phase 2" or "395/395". Anchored on a verb so a bare number
    // in a sentence is not mistaken for the thing being worked on.
    item:
      text.match(
        /\b(?:claiming|claimed|working on|processing|picked up|starting)\s+#?(\d{4,})\b/i,
      )?.[1] ?? null,
    done: num(progress, 1),
    total: num(progress, 2),
    failed_waiting: num(text.match(/failed\s+queue:?\s*(\d{1,6})/i)),
  };
}

/** Assembles the one-liner. Order is narrative -- where it is, what it is on,
 *  how far through, what is stuck -- not the order the regexes ran. */
function summarise(f: ReturnType<typeof parseFacts>): string {
  const parts: string[] = [];
  if (f.phase !== null) parts.push(`Phase ${f.phase}`);
  if (f.item !== null) parts.push(`claiming ${f.item}`);
  if (f.done !== null && f.total !== null) parts.push(`${f.done}/${f.total} done`);
  if (f.failed_waiting !== null) parts.push(`failed queue: ${f.failed_waiting} waiting`);
  return parts.join(", ");
}

/** Builds the note, or returns null.
 *
 *  NULL FOR EVERY FAILURE, and there is no other return shape: no message, a
 *  message with no prose, an unparseable timestamp, a quote too old to mean
 *  anything. The caller renders nothing on null, so every one of those becomes
 *  an absent line rather than a wrong one.
 *
 *  Wrapped in a try/catch it should never need. This runs untrusted third-party
 *  text through regexes on the request path of a monitoring page; if any of it
 *  ever throws, the page must still draw the CPU verdict it was really there
 *  for. Silence here costs one line; an exception would cost the screen. */
export function orchestratorNote(
  message: { role: string; content?: string | null; created_at: string } | null,
  now: number,
): OrchestratorNote | null {
  try {
    if (!message || message.role !== "assistant") return null;
    const text = firstLine(message.content ?? "");
    if (!text) return null;

    const age = minutesBetween(message.created_at, now);
    if (age === null || age > QUOTE_MAX_AGE_MINUTES) return null;

    const facts = parseFacts(text);
    return {
      quote: text.length > QUOTE_MAX_CHARS ? `${text.slice(0, QUOTE_MAX_CHARS - 1)}…` : text,
      at: message.created_at,
      minutes_ago: Math.floor(age),
      ...facts,
      summary: summarise(facts),
    };
  } catch {
    return null;
  }
}

// ── The sample store ─────────────────────────────────────────────────────────
//
// Same two rules as the fleet cache in src/agents.ts, for the same reasons:
// nothing here throws, and a failure to persist must not turn a successful
// fleet read into a rendered error. A lost sample costs one reading of history
// -- the streak simply does not advance -- which errs toward saying nothing,
// the safe direction for an alarm.

const SAMPLES = "sdr_agent_run_samples";

/** Every stored sample, newest first, grouped by agent.
 *
 *  ONE QUERY, NO `IN` CLAUSE. The table is bounded at RUN_SAMPLE_KEEP rows per
 *  agent by the writer below -- a few dozen rows in total -- so a full ordered
 *  scan is cheaper than building placeholders, and it does not have to be kept
 *  in step with the fleet's agent list. */
export async function readRunSamples(env: Env): Promise<Map<string, RunSample[]>> {
  const out = new Map<string, RunSample[]>();
  try {
    const res = await env.DB.prepare(
      `SELECT agent_id, sampled_at, cpu_usage, session_updated_at, session_id,
              agent_name, session_orchestrator, agent_status
         FROM ${SAMPLES} ORDER BY agent_id, sampled_at DESC`,
    ).all<RunSample & { agent_id: string }>();

    for (const row of res.results ?? []) {
      const list = out.get(row.agent_id) ?? [];
      list.push({
        sampled_at: row.sampled_at,
        cpu_usage: row.cpu_usage ?? null,
        session_updated_at: row.session_updated_at ?? null,
        session_id: row.session_id ?? null,
        agent_name: row.agent_name ?? null,
        session_orchestrator: row.session_orchestrator ?? null,
        agent_status: row.agent_status ?? null,
      });
      out.set(row.agent_id, list);
    }
  } catch (err) {
    // An un-migrated database, mid-deploy. The page still draws: every agent
    // reports `no_reading_yet` rather than the route 503ing on a table that
    // exists for a secondary panel on the row.
    console.warn(`sdr_run_samples_read_failed -- ${String(err).slice(0, 160)}`);
  }
  return out;
}

export interface RunSampleWrite extends RunSample {
  agent_id: string;
}

/** Appends this refresh's readings and prunes the history.
 *
 *  Called ONLY on a real upstream refresh, never on a cache hit. That is what
 *  makes consecutive rows at least one FLEET_TTL_SECONDS apart and what lets
 *  STALL_SAMPLES be read as a duration: you cannot count a sample you did not
 *  take, and a page refreshed ten times in a minute must not be able to
 *  manufacture ten readings of the same instant.
 *
 *  Batched so the inserts and their prune land together -- and so six agents
 *  cost one round trip to D1 rather than twelve. */
export async function recordRunSamples(env: Env, rows: RunSampleWrite[], now: Date): Promise<void> {
  if (rows.length === 0) return;
  const iso = now.toISOString();
  try {
    const statements = rows.flatMap((r) => [
      env.DB.prepare(
        `INSERT INTO ${SAMPLES} (agent_id, sampled_at, cpu_usage, session_updated_at, session_id,
                                 agent_name, session_orchestrator, agent_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, sampled_at) DO UPDATE SET
           cpu_usage = excluded.cpu_usage,
           session_updated_at = excluded.session_updated_at,
           session_id = excluded.session_id,
           agent_name = excluded.agent_name,
           session_orchestrator = excluded.session_orchestrator,
           agent_status = excluded.agent_status`,
      ).bind(r.agent_id, iso, r.cpu_usage, r.session_updated_at, r.session_id,
        r.agent_name ?? null, r.session_orchestrator ?? null, r.agent_status ?? null),
      // Prune by KEEPING the newest N rather than deleting by age: an agent
      // nobody has looked at for a week should keep its last few readings, not
      // have them expire into `no_reading_yet` for having been quiet.
      env.DB.prepare(
        `DELETE FROM ${SAMPLES} WHERE agent_id = ?1 AND sampled_at NOT IN (
           SELECT sampled_at FROM ${SAMPLES} WHERE agent_id = ?1
           ORDER BY sampled_at DESC LIMIT ?2)`,
      ).bind(r.agent_id, RUN_SAMPLE_KEEP),
    ]);
    await env.DB.batch(statements);
  } catch (err) {
    console.warn(`sdr_run_samples_write_failed -- ${String(err).slice(0, 160)}`);
  }
}

/** Minutes since the newest sample of ANY agent, or null when there are none.
 *
 *  THE CRON SAMPLER'S GATE, and it costs one indexed MAX()
 *  before any upstream call is considered. Three things fall out of gating on
 *  the DATA rather than on the clock:
 *
 *    1. It does not depend on cron alignment. A tick that was skipped, retried
 *       or fired late still samples as soon as the history is old enough,
 *       instead of waiting for a minute number to come round again.
 *    2. IT STANDS DOWN WHEN A HUMAN IS WATCHING. A page being refreshed is
 *       already writing samples a TTL apart; a cron that sampled anyway would
 *       spend 1+2N subrequests duplicating them, and would shorten the wall
 *       clock that STALL_SAMPLES consecutive readings represent. Nobody
 *       looking means nothing else is sampling, which is exactly the gap this
 *       feature exists to close.
 *    3. The skip path costs ZERO subrequests, which is what makes adding this
 *       to a once-a-minute tick affordable at all.
 *
 *  Never throws: an un-migrated or unreachable D1 answers null, which reads as
 *  "no history" and lets the sampler try. Erring toward taking a sample is the
 *  right direction -- the cost of a spare reading is one row. */
export async function newestSampleMinutes(env: Env, now: number): Promise<number | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT MAX(sampled_at) AS newest FROM ${SAMPLES}`,
    ).first<{ newest: string | null }>();
    return minutesBetween(row?.newest ?? null, now);
  } catch (err) {
    console.warn(`sdr_run_samples_age_failed -- ${String(err).slice(0, 160)}`);
    return null;
  }
}
