// Link flow + 10-day follow-up sequence, PelicanIQ (59) and Westpeak (12)
// only (2026-10-20, Jasper/Pedro in #adam-stone-squad):
//  - the lead names an open time -> autobook books it (unchanged);
//  - otherwise the reply may carry the calendar link;
//  - once a link goes out unbooked, every step of the sequence is created at
//    once: Adam follow-up emails at 2h, 2d, 4d, 6d, 7d, 8d, 9d, 10d; SDR calls
//    at 24h, 3d, 5d (round robin over the five SDRs, weekdays only); a
//    close-if task on day 11 (mark Lost);
//  - any later non-sequence send on the deal means the lead answered, so the
//    open sequence tasks are deleted (Adam only deletes tasks tagged AC-SEQ,
//    which it created itself; human-made tasks are never touched).

import type { Env } from "./types";
import { SDR_OWNER_ID } from "./types";
import { createActivity, deleteActivity, listDealActivities } from "./pipedrive";

export const LINK_FLOW_PIPELINES = new Set([12, 59]);
export const SEQ_TAG = "AC-SEQ";
export const SEQ_TAG_RE = /\bAC-SEQ\b/;
/** Kip Carlson, Kirsten Moy, Ara Preston, Mark Sutton, Rue Tanner. */
export const SEQ_SDRS = [10000121, 1000114, 10000114, 10000128, 10000198];

type Kind = "email" | "call" | "close";
export const SEQ_STEPS: { hours: number; kind: Kind }[] = [
  { hours: 2, kind: "email" }, { hours: 24, kind: "call" }, { hours: 48, kind: "email" },
  { hours: 72, kind: "call" }, { hours: 96, kind: "email" }, { hours: 120, kind: "call" },
  { hours: 144, kind: "email" }, { hours: 168, kind: "email" }, { hours: 192, kind: "email" },
  { hours: 216, kind: "email" }, { hours: 240, kind: "email" }, { hours: 264, kind: "close" },
];

/** A call that lands on a Pacific Saturday/Sunday moves to Monday, same time. */
export function weekdayOnly(ts: number): number {
  const wd = new Date(ts).toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Los_Angeles" });
  return wd === "Sat" ? ts + 2 * 86400_000 : wd === "Sun" ? ts + 86400_000 : ts;
}

export interface SeqActivity { subject: string; user_id: number; due: number; type: string; note: string }

/** The sequence for one deal, pure (tests pin it). `firstCallHours` is 3 when
 *  the lead proposed a time we could not book (Rue 10-19: SDR within 3h). */
export function planSequence(dealId: number, start: Date, firstCallHours = 24): SeqActivity[] {
  let email = 0, call = 0;
  return SEQ_STEPS.map((s) => {
    const hours = s.kind === "call" && call === 0 ? firstCallHours : s.hours;
    let due = start.getTime() + hours * 3600_000;
    if (s.kind === "email") {
      email++;
      return { subject: `Follow up #${email} - ${SEQ_TAG}: link sent, no booking yet`, user_id: SDR_OWNER_ID, due, type: "task",
        note: email === 1 ? "Email: did you receive the link I sent, and were you able to find a time?" : "Email follow-up: nudge the lead to book from the link (or reply with a time)." };
    }
    if (s.kind === "call") {
      call++;
      due = weekdayOnly(due);
      return { subject: `Call to Book - ${SEQ_TAG} ${call}/3: link sent, no booking`, user_id: SEQ_SDRS[(dealId + call) % SEQ_SDRS.length], due, type: "call",
        note: "Adam sent the demo link and the lead hasn't booked. Check Pipedrive/Instantly first: if the lead already answered Adam, skip. If you reach them, book the demo and delete the remaining AC-SEQ tasks." };
    }
    return { subject: `Close if no reply - ${SEQ_TAG}: mark Lost (10-day sequence ended)`, user_id: SDR_OWNER_ID, due, type: "task",
      note: "No response to the 10-day link sequence. Mark the deal Lost unless the lead booked or replied." };
  });
}

/** Delete the deal's open AC-SEQ tasks (the lead answered). */
export async function clearSequence(env: Env, dealId: number): Promise<number> {
  const acts = await listDealActivities(env, dealId);
  if (!acts.ok) return 0;
  let n = 0;
  for (const a of acts.data.activities) {
    if (a.done || !SEQ_TAG_RE.test(a.subject ?? "")) continue;
    const r = await deleteActivity(env, a.id);
    if (r.ok) n++;
  }
  return n;
}

/** Create the sequence unless the deal already has open AC-SEQ tasks. */
export async function startSequence(env: Env, dealId: number, start: Date, firstCallHours = 24): Promise<number> {
  const acts = await listDealActivities(env, dealId);
  if (acts.ok && acts.data.activities.some((a) => !a.done && SEQ_TAG_RE.test(a.subject ?? ""))) return 0;
  let n = 0;
  for (const s of planSequence(dealId, start, firstCallHours)) {
    const iso = new Date(s.due).toISOString();
    const r = await createActivity(env, { subject: s.subject, type: s.type, due_date: iso.slice(0, 10), due_time: iso.slice(11, 16), user_id: s.user_id, deal_id: dealId, note: s.note });
    if (r.ok) n++;
  }
  return n;
}
