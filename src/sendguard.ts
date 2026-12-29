// Send-reply recipient guards + post-send task closing (2026-11-05, Rue sheet
// rows 2 and 6; /srv/rue-ai-improvements/findings-rows2-6.md).
//
// Row 2: Instantly POST /emails/reply addresses the reply to the SENDER of
// the email in reply_to_uuid. ~1,007 sends in 14 days were threaded on our
// own earlier send, so they went to our own mailbox (802311, 11-03 11:09 ->
// m.sutton@getbrytsolutions.example) and never reached the lead. checkRecipient()
// runs BEFORE evaluateDraft (no autobook side effects for a refused send):
//  1. lead_email (required only with SDR_REQUIRE_LEAD_EMAIL=strict, else
//     derived from the thread) is not one of ours        -> lead_email_required / recipient_is_our_mailbox
//  2. reply_to_uuid is one of our sent emails (D1)       -> reply_to_own_email (fail-closed)
//  3. Instantly GET /emails/{id}: ue_type must be 2, and the sender (the
//     reply's recipient) must not be one of ours          -> reply_to_not_received / recipient_is_our_mailbox
//     A lookup failure or timeout fails open with a warning: check 2 already
//     catches the dominant pattern.
// Row 6: closeReplyTasks() marks done (never deletes) the deal's open
// Adam-owned "Follow up on Instantly reply" tasks after a successful send, and
// the AC-SEQ email step this send executed. Failures are warnings only.

import type { Env } from "./types";
import { SDR_OWNER_ID } from "./types";
import { getEmail, instantlyReadKey, type InstantlyEmail, type InstantlyRead } from "./instantly";
import { listDealActivities, updateActivity } from "./pipedrive";
import { SEQ_TAG_RE } from "./linkseq";

export type RecipientRefusal =
  | "lead_email_required" | "recipient_is_our_mailbox" | "reply_to_own_email" | "reply_to_not_received";

export interface RecipientVerdict {
  refuse: { action: RecipientRefusal; instruction: string; [k: string]: unknown } | null;
  /** D1 unreachable: the caller answers 503 retryable (fail-closed). */
  unavailable: boolean;
  warnings: string[];
  /** lead_email as given, else derived from the thread (null = unknown). */
  lead: string | null;
  /** The GET /emails/{reply_to_uuid} result, for the mailbox guard to reuse. */
  email?: InstantlyRead<InstantlyEmail>;
}

const EMAIL_RE = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
/** A shared webmail domain says nothing about who owns an address. */
const FREEMAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "zoho.com"]);
const domainOf = (a: string): string => a.slice(a.lastIndexOf("@") + 1);

const FIX_REPLY_TO = "Use the id of the lead's latest RECEIVED email (ue_type 2) in this thread as reply_to_uuid. Never thread on an email we sent: Instantly addresses the reply to that email's sender. If the lead never replied, do not use send-reply; leave follow-ups to the Instantly campaign.";

/** One of our sending mailboxes/domains (Mailbox Health inventory + the eaccount). Throws on D1 failure. */
async function isOurs(env: Env, addr: string, eaccount: string): Promise<boolean> {
  const a = addr.toLowerCase();
  const d = domainOf(a);
  if (a === eaccount.toLowerCase()) return true;
  if (FREEMAIL.has(d)) return false;
  if (d === domainOf(eaccount.toLowerCase())) return true;
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM sdr_mh_mailboxes WHERE email = ?1 UNION ALL SELECT 1 AS x FROM sdr_mh_domains WHERE domain = ?2 LIMIT 1",
  ).bind(a, d).first<{ x: number }>();
  return row !== null;
}

/** lead_email strictness: only the literal "strict" refuses a send without
 *  it. Default "derive": lanes did not pass lead_email as of 10-30
 *  (reply-sla-abe-followup), so the recipient is taken from the thread
 *  (Instantly sender of reply_to_uuid, else the reply-SLA deadline row) and
 *  the row is flagged lead_email_missing until the lanes send it. */
export function leadEmailStrict(env: { SDR_REQUIRE_LEAD_EMAIL?: string }): boolean {
  return env.SDR_REQUIRE_LEAD_EMAIL === "strict";
}

const ok = (warnings: string[], lead: string | null): RecipientVerdict => ({ refuse: null, unavailable: false, warnings, lead });
const no = (warnings: string[], refuse: NonNullable<RecipientVerdict["refuse"]>): RecipientVerdict => ({ refuse, unavailable: false, warnings, lead: null });
const ourMailbox = (addr: string, why: string): NonNullable<RecipientVerdict["refuse"]> =>
  ({ action: "recipient_is_our_mailbox", recipient: addr, instruction: `${why} ${addr} is one of OUR sending mailboxes/domains, not the lead. ${FIX_REPLY_TO}` });

/** Budget for the reply_to_uuid lookup (ws2 retry included), hard-capped
 *  even if the upstream ignores the abort signal. */
export const RECIPIENT_LOOKUP_MS = 2000;
async function lookupEmail(env: Env, key: string, workspace: string, replyTo: string): Promise<InstantlyRead<InstantlyEmail> | null> {
  const started = Date.now();
  const work = (async () => {
    let r = await getEmail(env, key, replyTo, RECIPIENT_LOOKUP_MS);
    const ws2 = workspace === "salescanyon" ? instantlyReadKey(env, "salescanyon_ws2") : null;
    const left = RECIPIENT_LOOKUP_MS - (Date.now() - started);
    if (!r.ok && r.error === "not_found" && ws2 && left >= 50) r = await getEmail(env, ws2, replyTo, left);
    return r;
  })();
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<InstantlyRead<InstantlyEmail>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, status: 0, retryable: true, error: "timeout" }), RECIPIENT_LOOKUP_MS);
  });
  try { return await Promise.race([work, cap]); } catch { return null; } finally { clearTimeout(timer); }
}

export async function checkRecipient(env: Env, i: { workspace: string; replyTo: string; eaccount: string; leadEmail: string | null }): Promise<RecipientVerdict> {
  const warnings: string[] = [];
  const given = i.leadEmail?.trim().toLowerCase() ?? "";
  let lead: string | null = EMAIL_RE.test(given) ? given : null;
  if (!lead && leadEmailStrict(env)) {
    return no(warnings, { action: "lead_email_required", instruction: "lead_email is required: pass the lead's own email address (the person this reply must reach), then resend." });
  }
  let deadlineLead: string | null = null;
  try {
    if (lead && await isOurs(env, lead, i.eaccount)) return no(warnings, ourMailbox(lead, "lead_email"));
    const own = await env.DB.prepare("SELECT id, created_at FROM sdr_sent_replies WHERE instantly_email_id = ? AND sent = 1 LIMIT 1")
      .bind(i.replyTo).first<{ id: number; created_at: string }>();
    if (own) {
      return no(warnings, { action: "reply_to_own_email", own_send_at: own.created_at, instruction: `reply_to_uuid ${i.replyTo} is one of OUR OWN sent emails (sent ${own.created_at}); Instantly would deliver this reply to our own mailbox, not the lead. ${FIX_REPLY_TO}` });
    }
    if (!lead) {
      deadlineLead = (await env.DB.prepare("SELECT lead_email FROM sdr_reply_deadlines WHERE email_id = ? LIMIT 1")
        .bind(i.replyTo).first<{ lead_email: string | null }>().catch(() => null))?.lead_email?.toLowerCase() ?? null;
    }
  } catch (e) {
    console.warn(`sdr_send_guard ${JSON.stringify({ error: "d1", detail: String(e).slice(0, 120) })}`);
    return { refuse: null, unavailable: true, warnings, lead: null };
  }
  if (!lead) warnings.push("lead_email_missing");
  // Instantly: what kind of email is reply_to_uuid, and who sent it (= who the reply goes to)?
  let em: InstantlyEmail | null = null;
  let fetched: InstantlyRead<InstantlyEmail> | undefined;
  const key = instantlyReadKey(env, i.workspace);
  if (!key) warnings.push("reply_to_lookup_no_key");
  else {
    const r = await lookupEmail(env, key, i.workspace, i.replyTo);
    if (r) fetched = r;
    if (r && r.ok) em = r.data; else warnings.push(`reply_to_lookup_${r ? r.error : "threw"}`);
  }
  if (em && em.ue_type !== null && em.ue_type !== 2) {
    return no(warnings, { action: "reply_to_not_received", ue_type: em.ue_type, instruction: `reply_to_uuid ${i.replyTo} is not an email the lead sent us (Instantly ue_type ${em.ue_type}; only 2 = received is allowed). Replying to it would go to our own mailbox. ${FIX_REPLY_TO}` });
  }
  if (em && em.ue_type === null) warnings.push("reply_to_ue_type_unknown");
  const recipient = em?.from_address ?? null;
  const derived = lead ? null : (recipient ?? deadlineLead ?? (em?.lead ? em.lead.toLowerCase() : null));
  for (const [addr, why] of [[recipient, "Instantly would send this reply to"], [derived, "The lead resolved from this thread,"]] as const) {
    if (!addr || addr === lead) continue;
    let ours = false;
    try { ours = await isOurs(env, addr, i.eaccount); } catch { warnings.push("recipient_check_d1"); }
    if (ours) return no(warnings, ourMailbox(addr, why));
  }
  if (lead && recipient && recipient !== lead) warnings.push("recipient_not_lead_email");
  if (derived) warnings.push("lead_email_derived");
  return { ...ok(warnings, lead ?? derived), email: fetched };
}

/** The deal-creator's reply-check task; the reply we just sent answers it. */
export const REPLY_CHECK_TASK_RE = /^\s*Follow up on Instantly reply\b/i;
const SEQ_EMAIL_RE = /^\s*Follow up #(\d+)\b/i;
/** An AC-SEQ email step counts as "this send" when due no later than this after now. */
const SEQ_DUE_SLACK_MS = 2 * 3600_000;

function dueTs(a: { due_date: string | null; due_time: string | null }): number {
  if (!a.due_date) return Number.POSITIVE_INFINITY;
  const t = Date.parse(`${a.due_date}T${a.due_time && /^\d{2}:\d{2}/.test(a.due_time) ? a.due_time.slice(0, 5) : "00:00"}:00Z`);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** After a successful send: mark done (PUT done=1, never delete) the deal's
 *  open Adam-owned "Follow up on Instantly reply" tasks, and, on an AC-SEQ
 *  send (sequence_step given), the email step it executed: the open
 *  "Follow up #n - AC-SEQ" task due by now (+2h) whose n = sequence_step,
 *  else the earliest such task. Never throws; problems come back as warnings. */
export async function closeReplyTasks(env: Env, dealId: number, sequenceStep: unknown, now: Date): Promise<{ closed: number[]; warnings: string[] }> {
  const closed: number[] = [];
  const warnings: string[] = [];
  try {
    const acts = await listDealActivities(env, dealId);
    if (!acts.ok) return { closed, warnings: ["task_close_list_failed"] };
    const open = acts.data.activities.filter((a) => !a.done);
    const targets = open.filter((a) => a.user_id === SDR_OWNER_ID && REPLY_CHECK_TASK_RE.test(a.subject ?? ""));
    if (sequenceStep !== undefined && sequenceStep !== null) {
      const n = typeof sequenceStep === "number" ? sequenceStep : Number(/\d+/.exec(String(sequenceStep))?.[0] ?? NaN);
      const due = open
        .filter((a) => SEQ_TAG_RE.test(a.subject ?? "") && SEQ_EMAIL_RE.test(a.subject ?? "") && dueTs(a) <= now.getTime() + SEQ_DUE_SLACK_MS)
        .sort((x, y) => dueTs(x) - dueTs(y));
      const step = due.find((a) => Number(SEQ_EMAIL_RE.exec(a.subject ?? "")?.[1]) === n) ?? due[0];
      if (step) targets.push(step); else warnings.push("seq_step_task_not_found");
    }
    for (const a of targets) {
      const r = await updateActivity(env, a.id, { done: true }).catch(() => null);
      if (r && r.ok) closed.push(a.id); else warnings.push(`task_close_failed:${a.id}`);
    }
  } catch (e) {
    warnings.push("task_close_threw");
    console.warn(`sdr_send_guard ${JSON.stringify({ error: "task_close", deal_id: dealId, detail: String(e).slice(0, 120) })}`);
  }
  return { closed, warnings };
}
