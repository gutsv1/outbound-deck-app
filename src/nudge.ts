// "Run orchestrator" -- the one button in this product that
// causes something to happen to a production agent.
//
// ── WHAT IT IS, AND THE INCIDENT IT COMES FROM ──────────────────────────────
//
// TASK-004-023 and -024 built a monitor: it can see that an orchestrator has
// been wedged for twelve hours. It could do nothing about it. Clearing that
// deadlock by hand was one POST of one message into the orchestrator's own
// chat session, and it worked. This is that POST, with a gate, a confirmation,
// a cooldown and a record on it.
//
// ── THE MESSAGE IS CHOSEN ON THE SERVER, AND THAT IS A SECURITY PROPERTY ────
//
// The browser sends an agent id and NOTHING ELSE. It does not send the text,
// and there is no endpoint that will post text supplied by a caller. If the
// message were a request parameter, /api/agents/{id}/nudge would be an
// authenticated relay for posting arbitrary instructions into a production
// SDR orchestrator's session, which is a much bigger thing than a button.
//
// So the wording lives here, next to the rule that picks it, in the same
// place and for the same reason the thresholds in src/runstate.ts do: only a
// unit test on this side can assert that a stalled agent is told something
// different from an idle one.
//
// ── WHY THE TWO MESSAGES ARE NOT THE SAME MESSAGE ───────────────────────────
//
// This is the part that matters, and it is the lesson from clearing the real
// deadlock.
//
// A stalled orchestrator is almost never idle-and-forgetful. It is wedged
// BEHIND something -- in the incident, a sub-agent spawned with a 7200s
// timeout that was never enforced, which its "if already running, do nothing"
// guard meant it would wait on forever. Sending that orchestrator "run the
// orchestrator" stacks another instruction behind the wedge. It does not
// unstick anything, and it is worse than doing nothing, because the queue
// grows while the page now shows somebody has acted.
//
// The message that WORKED named the problem and told it what to do about the
// thing it was stuck on. That is `stalledMessage()` below.

import type { Env } from "./types";
import type { RunState } from "./runstate";
import { STALL_SAMPLES } from "./runstate";

/** How long a nudged agent is left alone.
 *
 *  Ten minutes, measured from the last SUCCESSFUL nudge. It is not a rate
 *  limit on this Worker -- one POST costs nothing. It is a floor on how long
 *  the orchestrator gets to act before anyone concludes it did not, and it is
 *  the thing that stops two admins on the same page from sending the same
 *  instruction twice. An orchestrator told to cancel a sub-agent and continue
 *  needs longer than a page refresh to do it. */
export const NUDGE_COOLDOWN_MINUTES = 10;

/** Rows kept per agent. The same bounded-history discipline as
 *  RUN_SAMPLE_KEEP: only the newest is ever read, the rest are there so a
 *  human auditing "who has been poking this agent" has more than one line. */
export const NUDGE_KEEP = 8;

/** Which message an agent gets. Derived from the RUN state (the CPU-derived
 *  verdict in src/runstate.ts), never from the health state in src/agents.ts:
 *  the health rules answer "has this gone silent", and a wedged orchestrator
 *  is the opposite of silent -- it is noisy and wrong, which is why it reads
 *  `ok` there and `stalled` here. */
export type NudgeVariant = "stalled" | "idle";

export function nudgeVariant(run: RunState): NudgeVariant {
  return run === "stalled" ? "stalled" : "idle";
}

/** The plain nudge. One sentence, on purpose.
 *
 *  This goes to an orchestrator that is idle between cycles -- which is the
 *  NORMAL state of a healthy SDR agent -- and the only thing wanted from it is
 *  that it starts its next cycle now instead of whenever it would have. There
 *  is no diagnosis to deliver, so delivering one would be inventing a problem
 *  and inviting the agent to go looking for it. */
export function idleMessage(): string {
  return "Run the orchestrator.";
}

/** The recovery instruction. THE ONE THAT CLEARED THE TWELVE-HOUR DEADLOCK.
 *
 *  Reconstructed from the description of the message that worked, not copied
 *  from it -- the original is in a chat transcript this branch does not have.
 *  Every clause below is load-bearing and is there because of how the real
 *  hang behaved:
 *
 *    "idle CPU across N samples while this session reports activity"
 *        -- names the EVIDENCE, and names it as a contradiction. An
 *           orchestrator asked "are you stuck?" consults the same session
 *           state that is lying to it and answers no. Told that an outside
 *           measurement disagrees with its own account, it has something to
 *           check that is not itself.
 *
 *    "a sub-agent still running past its spawn timeout"
 *        -- points at the wedge. This was the actual shape of the incident
 *           and it is the first thing worth looking at; an orchestrator that
 *           finds nothing there has lost ten seconds.
 *
 *    "push that item to the failed queue rather than marking it done"
 *        -- THE CLAUSE THAT IS EASIEST TO DROP AND MOST EXPENSIVE TO LOSE.
 *           A cancelled sub-agent produced no result. An orchestrator that
 *           marks its item done to get moving again silently drops a real
 *           deal, and the queue looks healthy afterwards -- the failure
 *           becomes invisible, which is how this whole class of bug got
 *           twelve hours in the first place. Failed is recoverable. Done is
 *           a lie that nobody will ever find.
 *
 *    "and continue"
 *        -- the point of the whole exercise. Without it the orchestrator can
 *           reasonably cancel the sub-agent and then stop, waiting to be told
 *           what to do next, which is the same outage with a tidier cause.
 *
 *  `streak` is the measured number of consecutive idle readings rather than
 *  the constant, so the message reports what was actually observed. */
export function stalledMessage(streak: number): string {
  const n = Math.max(streak, STALL_SAMPLES);
  return (
    `Your run state has read idle CPU across ${n} consecutive samples while ` +
    `this session still reports activity. Work has stopped even though the ` +
    `session looks alive. Check whether a sub-agent is still running past its ` +
    `spawn timeout. If one is, cancel it, push that item to the failed queue ` +
    `rather than marking it done, and continue with the next item.`
  );
}

/** The text for a variant. One entry point so the route, the preview shown in
 *  the confirmation, and the tests cannot drift into three wordings. */
export function nudgeMessage(variant: NudgeVariant, streak: number): string {
  return variant === "stalled" ? stalledMessage(streak) : idleMessage();
}

// ── The record ──────────────────────────────────────────────────────────────
//
// Same two rules as the fleet cache and the sample store: NOTHING HERE EVER
// THROWS, and a failed write must not turn a delivered nudge into a rendered
// error. The asymmetry is deliberate and runs the other way from 0009's: a
// lost SAMPLE costs one reading of history, but a lost NUDGE RECORD means the
// cooldown does not hold and the row does not say who acted. So the write is
// awaited before the response is built, and its failure is reported ON the
// response rather than swallowed silently.

const TABLE = "sdr_agent_nudges";

/** One row, as the page renders it. */
export interface NudgeRecord {
  agent_id: string;
  nudged_at: string;
  nudged_by: string;
  variant: NudgeVariant;
  session_id: string | null;
  ok: boolean;
  error: string | null;
}

interface NudgeRow {
  agent_id: string;
  nudged_at: string;
  nudged_by: string;
  variant: string;
  session_id: string | null;
  ok: number;
  error: string | null;
}

function toRecord(row: NudgeRow): NudgeRecord {
  return {
    agent_id: row.agent_id,
    nudged_at: row.nudged_at,
    nudged_by: row.nudged_by,
    // Narrowed on read rather than trusted: the column is TEXT, and a row
    // written by a future variant this build does not know about must render
    // as the plain nudge instead of as an unmapped word on the page.
    variant: row.variant === "stalled" ? "stalled" : "idle",
    session_id: row.session_id ?? null,
    ok: row.ok === 1,
    error: row.error ?? null,
  };
}

/** TWO DIFFERENT ROWS, AND CONFLATING THEM IS A REAL BUG.
 *
 *  `last` is the newest nudge of EITHER outcome -- what the row displays,
 *  because "toby@ tried four minutes ago and JetHatch refused it" is the most
 *  useful thing the page can say at that moment.
 *
 *  `last_ok` is the newest DELIVERED one, and it is the only thing the
 *  cooldown may be measured against. Measuring the cooldown against `last`
 *  would mean a post upstream rejected -- one that delivered nothing at all --
 *  disabled the recovery button for ten minutes. The moment JetHatch is
 *  refusing is the exact moment an admin needs to be able to retry. */
export interface NudgeSummary {
  last: NudgeRecord;
  last_ok: NudgeRecord | null;
}

/** THE NEWEST NUDGE FOR EVERY AGENT, in one query.
 *
 *  One statement with no `IN` clause, for the reason readRunSamples() gives:
 *  the table is bounded at NUDGE_KEEP rows per agent, so an ordered scan is
 *  cheaper than building placeholders and does not have to be kept in step
 *  with the fleet's agent list. Newest-first per agent, so the first row seen
 *  is `last` and the first delivered one is `last_ok`. */
export async function readNudges(env: Env): Promise<Map<string, NudgeSummary>> {
  const out = new Map<string, NudgeSummary>();
  try {
    const res = await env.DB.prepare(
      `SELECT agent_id, nudged_at, nudged_by, variant, session_id, ok, error
         FROM ${TABLE} ORDER BY agent_id, nudged_at DESC`,
    ).all<NudgeRow>();
    for (const row of res.results ?? []) {
      const record = toRecord(row);
      const seen = out.get(row.agent_id);
      if (!seen) {
        out.set(row.agent_id, { last: record, last_ok: record.ok ? record : null });
      } else if (seen.last_ok === null && record.ok) {
        seen.last_ok = record;
      }
    }
  } catch (err) {
    // An un-migrated database, mid-deploy. The fleet still draws; the rows
    // simply carry no nudge history and the button is offered. Erring toward
    // offering it is right: the cooldown's job is to stop a DUPLICATE, and
    // with no history there is nothing to duplicate.
    console.warn(`sdr_agent_nudges_read_failed -- ${String(err).slice(0, 160)}`);
  }
  return out;
}

/** The newest SUCCESSFUL nudge for one agent -- the only thing the cooldown is
 *  measured against.
 *
 *  `ok = 1` is the whole point of the filter. A post JetHatch rejected
 *  delivered nothing, so it must not lock the button for ten minutes; the
 *  admin has to be able to try again as soon as upstream recovers. The failed
 *  row is still written, and still renders. */
export async function readCooldownNudge(env: Env, agentId: string): Promise<NudgeRecord | null> {
  const row = await env.DB.prepare(
    `SELECT agent_id, nudged_at, nudged_by, variant, session_id, ok, error
       FROM ${TABLE} WHERE agent_id = ? AND ok = 1
       ORDER BY nudged_at DESC LIMIT 1`,
  )
    .bind(agentId)
    .first<NudgeRow>();
  return row === null ? null : toRecord(row);
}

/** Minutes left on the cooldown, or null when there is none.
 *
 *  A `nudged_at` IN THE FUTURE is treated as EXPIRED, not as an infinite
 *  cooldown -- the same call isFresh() makes in src/quota.ts, and for the same
 *  reason it was made there after a fast clock froze a cache permanently. A
 *  corrupt timestamp must not be able to disable a recovery button forever;
 *  that is the one failure mode a recovery button cannot have.
 *
 *  Rounded UP, so a cooldown with forty seconds left says "1 minute" rather
 *  than "0 minutes" beside a button that is still disabled. */
export function cooldownRemaining(
  record: NudgeRecord | null,
  now: number,
  minutes = NUDGE_COOLDOWN_MINUTES,
): number | null {
  if (record === null) return null;
  const at = Date.parse(record.nudged_at);
  if (Number.isNaN(at)) return null;
  const elapsed = (now - at) / 60_000;
  if (elapsed < 0) return null;
  if (elapsed >= minutes) return null;
  return Math.max(1, Math.ceil(minutes - elapsed));
}

/** Writes the outcome and prunes. Returns false when the write failed, so the
 *  caller can say so rather than reporting a nudge it did not manage to
 *  record -- an unrecorded nudge is one the cooldown will not stop happening
 *  again a second later, and the reader deserves to know that. */
export async function recordNudge(
  env: Env,
  record: Omit<NudgeRecord, "nudged_at">,
  now: Date,
): Promise<boolean> {
  const iso = now.toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO ${TABLE} (agent_id, nudged_at, nudged_by, variant, session_id, ok, error)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, nudged_at) DO UPDATE SET
           nudged_by = excluded.nudged_by,
           variant = excluded.variant,
           session_id = excluded.session_id,
           ok = excluded.ok,
           error = excluded.error`,
      ).bind(
        record.agent_id,
        iso,
        record.nudged_by,
        record.variant,
        record.session_id,
        record.ok ? 1 : 0,
        record.error === null ? null : record.error.slice(0, 200),
      ),
      // Prune by KEEPING the newest N, the same shape recordRunSamples() uses:
      // an agent nobody has nudged for a month should keep its last few rows
      // rather than have its history expire for having been healthy.
      env.DB.prepare(
        `DELETE FROM ${TABLE} WHERE agent_id = ?1 AND nudged_at NOT IN (
           SELECT nudged_at FROM ${TABLE} WHERE agent_id = ?1
           ORDER BY nudged_at DESC LIMIT ?2)`,
      ).bind(record.agent_id, NUDGE_KEEP),
    ]);
    return true;
  } catch (err) {
    console.warn(`sdr_agent_nudges_write_failed -- ${String(err).slice(0, 160)}`);
    return false;
  }
}
