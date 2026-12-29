// Lead Automation engine (2026-12-04, run a629f256, Phase 2 tasks 18-21).
//
// WHY this file exists: an engine run is a multi-tick state machine
// (preflight -> pulling -> filtering -> verifying -> loading, spec 7.1)
// worked on the minute cron. This is the cron entry: evaluate the rules
// (laeval.ts), then claim a bounded number of due runs and advance each by
// ONE stage step under a lease (lastate.ts).
//
// Rules:
//  - Dark unless the LA_ENGINE_AVAILABLE secret is "1": no D1 read, no fetch.
//  - Bounded per tick: <= LA_ENGINE_RUNS_PER_TICK runs, and no new step
//    starts LA_ENGINE_TICK_BUDGET_MS after the tick began (lease headroom).
//  - One worker per run: claimRun is a compare-and-swap on status +
//    lease_until; one open run per rule is held by the queue INSERTs.
//  - A crash inside a step is caught: the run retries the same stage as
//    internal_error on the ladder (EC-031). A crash that kills the isolate
//    leaves the lease to expire; the reclaim counts it as an attempt and
//    LA_STAGE_MAX_ATTEMPTS of them fail the run internal_error.
//  - A stage without a handler is released untouched.
//  - Once an hour (LA_PRUNE_MINUTE) old non-uploaded lead rows are pruned.
//  - The tick's MX / site-probe budgets (TickCtx) are shared by its runs.
//  - NEVER THROWS (cron rule); scheduled() wraps it in its own
//    waitUntil + try/catch besides.

import { evaluateRules, type EvalResult } from "./laeval";
import { runFiltering } from "./lafilter";
import { pruneLeads, runLoading } from "./laload";
import { runPreflight } from "./lapreflight";
import { runPulling } from "./lapull";
import { runVerifying } from "./laverify";
import { newLaDnsBudget } from "./mhdns";
import { newSiteBudget } from "./sitelang";
import {
  claimRun, errText, eventStmt, finishRun, OPEN_STATUSES_SQL, retryRun, type EngineRun, type Lease, type TickCtx,
} from "./lastate";
import {
  laEngineAvailable, LA_ENGINE_RUNS_PER_TICK, LA_ENGINE_TICK_BUDGET_MS, LA_PRUNE_MINUTE, LA_STAGE_MAX_ATTEMPTS, type Env,
} from "./types";

export { evaluateRules } from "./laeval";

const LOG = "sdr_lead_automation";

/** One stage step of a claimed run. It must leave the run advanced,
 *  settled, scheduled for retry, or released (lease.release()). */
export type StageHandler = (env: Env, run: EngineRun, lease: Lease, now: Date, ctx: TickCtx) => Promise<unknown>;

/** Stage -> its step. */
export const STAGE_HANDLERS: Partial<Record<string, StageHandler>> = {
  preflight: runPreflight,
  pulling: runPulling,
  filtering: runFiltering,
  verifying: runVerifying,
  loading: runLoading,
};

const DUE_SQL = `SELECT id, status, lease_until FROM lg_la_runs WHERE origin = 'engine' AND status IN ${OPEN_STATUSES_SQL}
  AND (lease_until IS NULL OR lease_until < ?1) AND (next_attempt_at IS NULL OR next_attempt_at <= ?1)
  ORDER BY COALESCE(next_attempt_at, created_at), id LIMIT ?2`;

export interface EngineTick { claimed: number; steps: Record<string, number> }

/** Advance due engine runs by one step each. NEVER THROWS. */
export async function runLeadAutomation(env: Env, now: Date = new Date()): Promise<EngineTick> {
  const out: EngineTick = { claimed: 0, steps: {} };
  if (!laEngineAvailable(env)) return out;
  const began = Date.now();
  const ctx: TickCtx = { dns: newLaDnsBudget(), site: newSiteBudget() };
  const bump = (k: string) => { out.steps[k] = (out.steps[k] ?? 0) + 1; };
  let due: { id: number; status: string; lease_until: string | null }[];
  try {
    due = (await env.DB.prepare(DUE_SQL).bind(now.toISOString(), LA_ENGINE_RUNS_PER_TICK)
      .all<{ id: number; status: string; lease_until: string | null }>()).results ?? [];
  } catch (err) {
    console.warn(`${LOG} engine_due_failed ${JSON.stringify({ error: errText(err) })}`);
    return out;
  }
  for (const seen of due) {
    if (Date.now() - began > LA_ENGINE_TICK_BUDGET_MS) break;
    let c: Awaited<ReturnType<typeof claimRun>> = null;
    try {
      c = await claimRun(env, seen, now);
      if (!c) { bump("lost_claim"); continue; }
      out.claimed += 1;
      const { run, lease } = c;
      if (c.wasQueued) {
        await eventStmt(env, run.id, "stage", "preflight", { stage: "preflight", text: "Preflight started." }, now.toISOString()).run();
      }
      if (c.crashed && run.attempts >= LA_STAGE_MAX_ATTEMPTS) {
        await finishRun(env, lease, run, "failed", "internal_error",
          `the run's lease expired ${run.attempts} times without finishing its ${run.stage} step`, now);
        bump("lease_exhausted");
        continue;
      }
      const step = STAGE_HANDLERS[run.stage ?? "preflight"];
      if (!step) { await lease.release(); bump(`waiting_${run.stage}`); continue; }
      await step(env, run, lease, now, ctx);
      if (!lease.lost) await lease.release();
      bump(run.stage ?? "preflight");
    } catch (err) {
      bump("error");
      console.warn(`${LOG} engine_step_failed ${JSON.stringify({ run_id: seen.id, error: errText(err) })}`);
      if (c && !c.lease.lost) {
        try {
          await retryRun(env, c.lease, c.run, "internal_error", errText(err), now);
        } catch (e2) {
          console.warn(`${LOG} engine_retry_failed ${JSON.stringify({ run_id: seen.id, error: errText(e2) })}`);
        }
      }
    }
  }
  if (out.claimed) console.log(`${LOG} engine_tick ${JSON.stringify(out)}`);
  return out;
}

/** The minute-cron slot: evaluate, advance runs, and once an hour prune
 *  old lead rows. NEVER THROWS. */
export async function runLeadAutomationEngine(
  env: Env, now: Date = new Date(),
): Promise<{ evaluate: EvalResult; tick: EngineTick; pruned: number }> {
  const evaluate = await evaluateRules(env, now);
  const tick = await runLeadAutomation(env, now);
  const pruned = laEngineAvailable(env) && now.getUTCMinutes() === LA_PRUNE_MINUTE ? await pruneLeads(env, now) : 0;
  return { evaluate, tick, pruned };
}
