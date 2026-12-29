// Self-assigned call tasks (2026-10-08, deal 800140): an Adam handler told a
// hot lead "you'll get a call at 4:45 PM ET" and assigned the DEMO CALL task
// to Adam Stone, so nobody would have called. Adam cannot call or send
// invites, so any open call/demo task it owns is moved to the human SDR.
// Runs on the audit's */10 cron; skips on a red Pipedrive budget.

import type { Env } from "./types";
import { HUMAN_SDR_USER_ID, SDR_OWNER_ID } from "./types";
import { listOpenActivitiesFor, reassignActivity, type OpenActivity } from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";

const MAX_PER_RUN = 25;
// 2026-10-14 (801739): "SDR call with Leo - Fri Oct 23" was 9 days out and
// did not start with "call", so it stayed on Adam. Look 30 days ahead and
// match named calls ("SDR call", "intro call", "discovery call") anywhere.
const NAMED_CALL_RE = /\b(?:sdr|intro|introductory|discovery|zoom|strategy|demo) call\b/i;
const CALL_SUBJECT_RE =
  /^\W*(?:demo call|call to book|lead gave availability|call(?:\b| -)|book (?:the )?demo|lock (?:the )?(?:demo )?slot|send (?:the )?zoom invite|confirm (?:the )?demo)/i;

// 2026-10-19 (Abe via Pedro, Slack D0EXAMPL019): Saleout creates "BFY YES" tasks
// for the "Built for You" outbound test (Instantly campaign b4d81a46) and Abe
// builds the agent by hand from them. They must stay exactly where Saleout put
// them: never reassigned to the human SDR here, and never completed by the
// lanes' close-out flows (the activity guard reads this too).
export const BFY_TASK_RE = /^BFY YES/i;

export function isCallTask(a: Pick<OpenActivity, "subject" | "type">): boolean {
  if (BFY_TASK_RE.test(a.subject)) return false;
  return a.type === "call" || a.type === "meeting" || CALL_SUBJECT_RE.test(a.subject) || NAMED_CALL_RE.test(a.subject);
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export async function runCallTaskReassign(env: Env, now = new Date()): Promise<{ checked: number; moved: number; skipped?: string }> {
  const q = await readQuota(env);
  if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") return { checked: 0, moved: 0, skipped: "quota_red" };
  const list = await listOpenActivitiesFor(env, SDR_OWNER_ID, ymd(new Date(now.getTime() - 86400_000)), ymd(new Date(now.getTime() + 30 * 86400_000)));
  if (!list.ok) {
    console.log(`sdr_call_reassign ${JSON.stringify({ error: list.detail.slice(0, 120) })}`);
    return { checked: 0, moved: 0, skipped: "list_failed" };
  }
  let moved = 0;
  for (const a of list.data.filter(isCallTask).slice(0, MAX_PER_RUN)) {
    const r = await reassignActivity(env, a.id, HUMAN_SDR_USER_ID);
    console.log(`sdr_call_reassign ${JSON.stringify({ activity_id: a.id, deal_id: a.deal_id, subject: a.subject.slice(0, 60), moved: r.ok })}`);
    if (r.ok) moved++;
  }
  return { checked: list.data.length, moved };
}