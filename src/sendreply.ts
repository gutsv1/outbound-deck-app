// POST /api/ingest/send-reply -- the ONLY way an Adam Stone lane can send an
// Instantly reply (2026-10-08). Agents asked to run reply-guard themselves
// kept sending from paths that skipped it (12 of 25 replies after v5 still
// pasted the Calendly link), so Outbound Deck now holds the only Instantly keys
// that can send: it runs the same evaluateDraft() and sends only on allow.
//
// Body: {agent, deal_id, workspace, reply_to_uuid, eaccount, subject,
//        body_text | body_html, inbound, lead_email, lead_timezone?,
//        lead_country?, sequence_step?, book_demo_failed?, cc?}
// 2026-11-05: lead_email (required with SDR_REQUIRE_LEAD_EMAIL=strict), and checkRecipient() (sendguard.ts)
// refuses a reply that Instantly would deliver to one of our own mailboxes
// (lead_email_required / recipient_is_our_mailbox / reply_to_own_email /
// reply_to_not_received) before evaluateDraft runs.
// Answer: the guard result plus {sent, instantly_email_id} -- on allow=false
// nothing is sent and the agent follows `instruction` (e.g. offer `slots`).
//
// Mailbox Health guards (MH-9/10): evaluateMailboxGuards() runs
// after evaluateDraft() and BEFORE the duplicate check, also when the draft
// was refused (it records, the refusal still wins). Shadow (MH_GUARD_MODE not
// exactly "active", the default): the response and the Instantly send are
// byte-identical to the no-guard path -- nothing from the guard result is
// spread into any response. Active: a block refuses with 200 {...verdict,
// allow:false, action, sent:false, expected_eaccount?, instruction}, recorded
// with guard_action = action, sent 0 and NO error (K1: not a send attempt).
// A guard failure or a guard slower than GUARD_CAP_MS is logged and the send
// goes on (never a 500, never a block on missing data).

import { checkSendBrand } from "./brandguard";
import { clearSequence, LINK_FLOW_PIPELINES, startSequence } from "./linkseq";
import type { Env } from "./types";
import { MH_GUARD_LOOKUP_TIMEOUT_MS } from "./types";
import { evaluateMailboxGuards, type GuardInput, type GuardResult } from "./mailboxguard";
import { bearerAuthorized, recordRejection } from "./ingest";
import { evaluateDraft } from "./replyguard";
import { AUTOBOOK_PIPELINES, autobookSchedulingUrl } from "./autobook";
import { markAnswered } from "./replysla";
import { INSTANTLY_WORKSPACES, instantlyKey, sendReply } from "./instantly";
import { sha256Hex } from "./crypto";
import { checkRecipient, closeReplyTasks } from "./sendguard";
import { isWorkspacePaused, PAUSED_REFUSAL } from "./sendpause";
import { existingCustomerRefusal, findWonDealElsewhere, lookupWarning } from "./customerguard";

const MAX = 20_000;
const DEDUPE_MINUTES = 30;
// Outer bound on the whole guard step: the module already races its one
// Instantly fallback against MH_GUARD_LOOKUP_TIMEOUT_MS; this also covers the
// D1 reads/writes around it, so a send never waits much past ~2.5 s.
const GUARD_CAP_MS = MH_GUARD_LOOKUP_TIMEOUT_MS + 300;
const guardWarn = (error: string, e?: unknown): void =>
  console.warn(`sdr_mh_guard ${JSON.stringify({ error, ...(e === undefined ? {} : { detail: String(e).slice(0, 120) }) })}`);

/** evaluateMailboxGuards bounded by GUARD_CAP_MS; null = no guard result (send goes on). */
async function runGuards(env: Env, input: GuardInput, now: Date): Promise<GuardResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      evaluateMailboxGuards(env, input, now),
      new Promise<null>((resolve) => { timer = setTimeout(() => { guardWarn("guard_timeout"); resolve(null); }, GUARD_CAP_MS); }),
    ]);
  } catch (e) {
    guardWarn("guard_threw", e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Point the guard rows at the sdr_sent_replies row of this request (the
 *  Would-have-acted panel shows the real outcome). Never throws. */
async function linkGuardRows(env: Env, guards: GuardResult | null, sentReplyId: unknown): Promise<void> {
  const ids = guards?.event_ids ?? [];
  if (ids.length === 0 || typeof sentReplyId !== "number") return;
  try {
    await env.DB.prepare(`UPDATE sdr_mh_guard_events SET sent_reply_id = ? WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .bind(sentReplyId, ...ids).run();
  } catch (e) {
    guardWarn("guard_link", e);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}
const str = (v: unknown, n = MAX): string | null => (typeof v === "string" && v.trim() !== "" ? v.slice(0, n) : null);
const htmlToText = (h: string): string =>
  h.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

export async function handleSendReply(request: Request, env: Env, now = new Date()): Promise<Response> {
  const route = "send-reply";
  if (request.method !== "POST") {
    await recordRejection(env, route, "method_not_allowed", { detail: request.method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!bearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  return processSendReply(env, b, now);
}

/** The send pipeline proper (guards -> dedupe -> Instantly -> record -> mark
 *  answered). Shared by the bearer ingest route and the Lead Dashboard's
 *  session-gated Reply button — one implementation, one set of guards. */
export async function processSendReply(env: Env, b: Record<string, unknown>, now = new Date()): Promise<Response> {
  // Cheap phase timings — surfaced to the caller and logged, so a slow send
  // can be attributed instead of guessed at. Never alters behaviour.
  const t0 = Date.now();
  const T: Record<string, number> = {};
  const mark = (name: string) => { T[name] = Date.now() - t0; };
  const ws = str(b.workspace, 40)?.toLowerCase() ?? null;
  const replyTo = str(b.reply_to_uuid, 80);
  const eaccount = str(b.eaccount, 200);
  const subject = str(b.subject, 500);
  const html = str(b.body_html);
  const textBody = str(b.body_text) ?? (html ? htmlToText(html) : null);
  const inbound = typeof b.inbound === "string" ? b.inbound.slice(0, MAX) : null;
  if (!ws || !(INSTANTLY_WORKSPACES as readonly string[]).includes(ws)) return json({ ok: false, error: "workspace_invalid", allowed: INSTANTLY_WORKSPACES }, 400);
  if (!replyTo || !eaccount || !subject || !textBody || inbound === null) {
    return json({ ok: false, error: "required: workspace, reply_to_uuid, eaccount, subject, body_text|body_html, inbound" }, 400);
  }
  const key = instantlyKey(env, ws);
  if (!key) return json({ ok: false, error: "instantly_not_configured", workspace: ws }, 503);
  const dealId = typeof b.deal_id === "number" ? b.deal_id : typeof b.deal_id === "string" && /^\d+$/.test(b.deal_id) ? Number(b.deal_id) : null;
  const agent = str(b.agent, 40);
  const bodySha = await sha256Hex(`${replyTo}\n${textBody}`);
  const leadEmail = str(b.lead_email, 200);

  // 2026-11-24: workspace send pause (sendpause.ts) -- first refusal, before any
  // lookup, so a paused workspace never reaches Instantly or auto-books.
  // 2026-11-28: the pause is a stop on AI SDR replies ("leave the thread for
  // a human"); a session-authenticated human sending from the Lead Dashboard
  // IS that human, so human_send bypasses the pause (logged). AI lanes are
  // still hard-stopped.
  const humanSend = b.human_send === true;
  if (humanSend && isWorkspacePaused(env, ws)) {
    console.log(`sdr_send_reply ${JSON.stringify({ agent: str(b.agent, 40), workspace: ws, human_send: true, paused_workspace_bypassed: true })}`);
  }
  if (!humanSend && isWorkspacePaused(env, ws)) {
    await env.DB.prepare(
      "INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL)",
    ).bind(dealId, agent, ws, replyTo, eaccount, bodySha, PAUSED_REFUSAL.action, now.toISOString()).run();
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: PAUSED_REFUSAL.action })}`);
    return json({ ok: true, allow: false, sent: false, ...PAUSED_REFUSAL, instruction: `Do NOT send this draft. ${PAUSED_REFUSAL.instruction}` });
  }

  // 2026-11-05 (Rue row 2): who will this reply actually reach? Runs before
  // evaluateDraft so a refused send never auto-books. See sendguard.ts.
  const rcpt = await checkRecipient(env, { workspace: ws, replyTo, eaccount, leadEmail });
  mark("recipient");
  if (rcpt.unavailable) {
    return json({ ok: false, sent: false, retryable: true, error: "self_send_check_unavailable", instruction: "Could not verify reply_to_uuid against our send log. Retry shortly; do not send this another way." }, 503);
  }
  if (rcpt.refuse) {
    await env.DB.prepare(
      "INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)",
    ).bind(dealId, agent, ws, replyTo, eaccount, bodySha, rcpt.refuse.action, now.toISOString(), rcpt.warnings.join(",") || null).run();
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: rcpt.refuse.action })}`);
    return json({ ok: true, allow: false, sent: false, ...rcpt.refuse, instruction: `Do NOT send this draft. ${rcpt.refuse.instruction}` });
  }

  // The remaining checks are independent (customer, brand, draft, mailbox
  // health) — they used to run one after another, which is where most of the
  // pre-send latency came from. They run together now; the REFUSAL ORDER is
  // unchanged (customer -> brand -> draft -> mailbox), so the outcome is the
  // same, just sooner.
  const custP = rcpt.lead ? findWonDealElsewhere(env, rcpt.lead, dealId, now) : Promise.resolve(null);
  const brandP = checkSendBrand(env, { workspace: ws, dealId, body: html ? `${textBody}\n${html}` : textBody });
  const draftP = evaluateDraft(env, b, inbound, html ? `${textBody}\n${html}` : textBody);
  const guardsP = runGuards(env, {
    workspace: ws, agent, deal_id: dealId, reply_to_uuid: replyTo, eaccount, body_text: textBody,
    lead_email: leadEmail,
    ...(rcpt.email ? { prefetched_email: rcpt.email } : {}),
  }, now);

  // 2026-11-12 (IKU Unorifur 802285 / dup 802350): a lead with a WON deal
  // other than this one is the AE's customer. Before evaluateDraft, so a
  // refused send never auto-books. Fails open with a warning (customerguard.ts).
  if (rcpt.lead) {
    const cust = await custP as Awaited<ReturnType<typeof findWonDealElsewhere>>;
    if (!cust.ok) rcpt.warnings.push(lookupWarning(cust.error));
    else if (cust.won) {
      const refuse = existingCustomerRefusal(cust.won, dealId);
      await env.DB.prepare(
        "INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)",
      ).bind(dealId, agent, ws, replyTo, eaccount, bodySha, refuse.action, now.toISOString(), rcpt.warnings.join(",") || null).run();
      console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: refuse.action, won_deal_id: refuse.won_deal_id })}`);
      return json({ ok: true, allow: false, sent: false, ...refuse, instruction: `Do NOT send this draft. ${refuse.instruction}` });
    }
  } else {
    rcpt.warnings.push("existing_customer_no_lead");
  }

  // 2026-11-16 brand guard (brandguard.ts): no SalesCanyon offers or
  // SalesCanyon-pipeline deals on threads outside the SalesCanyon workspaces.
  const brand = await brandP;
  if (brand.warning) rcpt.warnings.push(brand.warning);
  if (brand.refuse) {
    await env.DB.prepare(
      "INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)",
    ).bind(dealId, agent, ws, replyTo, eaccount, bodySha, brand.refuse.action, now.toISOString(), [brand.refuse.reason, ...rcpt.warnings].join(",")).run();
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: brand.refuse.action, reason: brand.refuse.reason })}`);
    return json({ ok: true, allow: false, sent: false, ...brand.refuse, instruction: `Do NOT send this draft. ${brand.refuse.instruction}` });
  }

  // Guard on the exact body that will be sent (html checked too: a link can
  // hide in an href).
  const verdict = await draftP;
  const vv = verdict as Record<string, unknown>;
  const warnings: string[] = [...(Array.isArray(vv.language_warnings) ? (vv.language_warnings as string[]).map((w) => `lang:${w}`) : []), ...rcpt.warnings];
  // Guards: after evaluateDraft, before the duplicate check (spec 6/10.2).
  const guards = await guardsP;
  mark("guards");
  const record = async (sent: number, id: string | null, error: string | null, action: string = verdict.action) => {
    const res = await env.DB.prepare(
      "INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(dealId, agent, ws, replyTo, eaccount, bodySha, action, sent, id, error, now.toISOString(), warnings.join(",") || null).run();
    await linkGuardRows(env, guards, res.meta?.last_row_id);
    return res;
  };

  // A human typing in the Lead Dashboard may knowingly do what the draft
  // guards warn against (e.g. "I've booked you in" when the booking is real).
  // For those sends only, a refusal becomes a confirmation step: the client
  // shows the warning and re-sends with ack_warning once the person accepts.
  const ackHuman = b.human_send === true && b.ack_warning === true;
  if (!verdict.allow && ackHuman) {
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, overrode: verdict.action, human: true })}`);
    // The person read the warning and chose to send: clear the refusal so the
    // rest of the pipeline (dedupe, send, record) proceeds normally.
    verdict.allow = true;
    if (verdict.action) delete (verdict as { action?: string }).action;
  }
  if (!verdict.allow && !ackHuman) {
    await record(0, null, null);
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: verdict.action })}`);
    return json({ ...verdict, sent: false });
  }
  // Active mode only (guards.action is null in shadow): refuse, no error (K1).
  if (guards?.mode === "active" && guards.action) {
    await record(0, null, null, guards.action);
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: guards.action })}`);
    return json({
      ...verdict, allow: false, action: guards.action, sent: false,
      ...(guards.action === "wrong_mailbox" ? { expected_eaccount: guards.expected_eaccount } : {}),
      instruction: guards.instruction,
    });
  }
  const dup = await env.DB.prepare(
    "SELECT instantly_email_id FROM sdr_sent_replies WHERE reply_to_uuid = ? AND body_sha = ? AND sent = 1 AND created_at >= ? LIMIT 1",
  ).bind(replyTo, bodySha, new Date(now.getTime() - DEDUPE_MINUTES * 60_000).toISOString()).first<{ instantly_email_id: string | null }>();
  if (dup) {
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, action: "duplicate" })}`);
    return json({ ...verdict, sent: false, duplicate: true, instantly_email_id: dup.instantly_email_id });
  }
  mark("dedupe");
  if (b.validate_only === true) {
    return json({
      ok: true, sent: false, validate_only: true,
      allow: verdict.allow && !(guards?.mode === "active" && guards.action),
      timings: { ...T, total: Date.now() - t0 },
    });
  }
  const input = {
    reply_to_uuid: replyTo, eaccount, subject,
    body: html ? { html, text: textBody } : { text: textBody },
    ...(str(b.cc, 500) ? { cc_address_email_list: str(b.cc, 500)! } : {}),
    ...(str(b.bcc, 500) ? { bcc_address_email_list: str(b.bcc, 500)! } : {}),
  };
  let res = await sendReply(env, key, input);
  // 2026-10-14: lanes send SalesCanyon "WS 2" threads as workspace=salescanyon;
  // those mailboxes only exist in the second workspace, so retry there.
  const ws2Key = instantlyKey(env, "salescanyon_ws2");
  if (!res.ok && res.status === 404 && ws === "salescanyon" && ws2Key) res = await sendReply(env, ws2Key, input);
  if (!res.ok) {
    await record(0, null, res.detail.slice(0, 300));
    console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: false, error: res.detail.slice(0, 120) })}`);
    // 2026-10-14 (SalesCanyon stall): a 404 means this thread's mailbox or email
    // was removed from Instantly. Answering 502 made the lane treat it as an
    // outage and pause ALL SalesCanyon replies for 2.5 days. Only 5xx/network
    // failures are retryable; anything else is permanent for this thread.
    const retryable = res.status === 0 || res.status === 429 || res.status >= 500;
    if (res.status === 404) {
      return json({ ...verdict, ok: false, sent: false, retryable: false, error: "instantly_thread_gone", detail: res.detail,
        instruction: "NOT an outage: this thread's sending mailbox or email no longer exists in Instantly, so it cannot be replied to. Do not retry it and do not pause other deals. Create a task for the human SDR to contact the lead from a working mailbox, then continue with the rest of the queue." }, 422);
    }
    if (/ACC_AUTH_ERROR|Authentication failed/i.test(res.detail || "")) {
      return json({ ...verdict, ok: false, sent: false, retryable: false,
        error: "mailbox_auth_failed", mailbox: eaccount,
        detail: `Mailbox authentication failed for ${eaccount}. Please reconnect this account before sending.`,
        instruction: "The message was NOT sent. Reconnect this mailbox in Instantly, then retry. Do not switch to another sender without the user's choice." }, 422);
    }
    mark("total");
    return json({ ...verdict, ok: false, sent: false, retryable, error: "instantly_send_failed", detail: res.detail, timings: { ...T, total: Date.now() - t0 } }, retryable ? 502 : 422);
  }
  mark("instantly_send");
  const sentRow = await record(1, res.id, null);
  mark("record");
  // 2026-10-28 reply-SLA: a successful send to this lead closes any open
  // deadline the webhook stamped for it (latency recorded). reply_to_uuid is
  // the inbound email id the deadline row carries; lead_email widens the
  // close to the lead's earlier replies. Never throws.
  await markAnswered(env, leadEmail, replyTo, now);
  // 2026-11-05 (Rue row 6): the reply answers the deal's "Follow up on
  // Instantly reply" task, and an AC-SEQ send is its step's email. Mark them
  // done; a failure is a warning on the row, never a failed send.
  let tasksClosed: number[] | undefined;
  if (dealId !== null && dealId > 0) {
    const tc = await closeReplyTasks(env, dealId, b.sequence_step, now);
    tasksClosed = tc.closed;
    if (tc.warnings.length > 0) {
      warnings.push(...tc.warnings);
      const rowId = sentRow.meta?.last_row_id;
      if (typeof rowId === "number") {
        await env.DB.prepare("UPDATE sdr_sent_replies SET warnings = ? WHERE id = ?").bind(warnings.join(","), rowId).run()
          .catch((e) => console.warn(`sdr_send_guard ${JSON.stringify({ error: "warnings_update", detail: String(e).slice(0, 120) })}`));
      }
    }
  }
  // 2026-10-15 auto-booking + 24h call rule (Westpeak 12, PelicanIQ 59): remember
  // the open slots (or the link) this send offered, so the lead's pick can be
  // booked and a no-book after 24h gets a call.
  const v = verdict as Record<string, unknown>;
  const offeredSlots = Array.isArray(v.offered_slots) ? (v.offered_slots as string[]) : [];
  if (dealId !== null && typeof v.pipeline_id === "number" && AUTOBOOK_PIPELINES.has(v.pipeline_id) && (offeredSlots.length > 0 || v.link_sent === true)) {
    await env.DB.prepare(
      "INSERT INTO sdr_slot_offers (deal_id, pipeline_id, lead_tz, slots_json, link_sent, scheduling_url, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(dealId, v.pipeline_id, str(b.lead_timezone, 64), JSON.stringify(offeredSlots), v.link_sent === true ? 1 : 0, autobookSchedulingUrl(v.pipeline_id), new Date().toISOString())
      .run().catch((e) => console.log(`sdr_slot_offer_error ${String(e).slice(0, 120)}`));
  }
  // 2026-10-20 link flow (PelicanIQ 59, Westpeak 12): a normal send means the
  // lead answered -> drop the open AC-SEQ tasks; if this send carries the link
  // and nothing was booked, start the 10-day sequence. Sequence follow-ups
  // themselves pass sequence_step and leave the tasks alone.
  let sequence: { cleared: number; created: number } | undefined;
  if (dealId !== null && typeof v.pipeline_id === "number" && LINK_FLOW_PIPELINES.has(v.pipeline_id) && b.sequence_step === undefined) {
    const ab = v.autobook as { status?: string } | undefined;
    const booked = ab?.status === "booked" || ab?.status === "already_booked";
    const cleared = await clearSequence(env, dealId).catch(() => 0);
    const created = v.link_sent === true && !booked
      ? await startSequence(env, dealId, new Date(), ab?.status === "not_open" ? 3 : 24).catch(() => 0) : 0;
    sequence = { cleared, created };
    console.log(`sdr_link_sequence ${JSON.stringify({ deal_id: dealId, cleared, created })}`);
  }
  console.log(`sdr_send_reply ${JSON.stringify({ agent, deal_id: dealId, workspace: ws, sent: true, id: res.id, ...(warnings.length > 0 ? { warnings } : {}), ...(tasksClosed?.length ? { tasks_closed: tasksClosed } : {}) })}`);
  mark("total");
  return json({ ...verdict, sent: true, instantly_email_id: res.id, timings: { ...T, total: Date.now() - t0 }, ...(sequence ? { sequence } : {}), ...(tasksClosed?.length ? { tasks_closed: tasksClosed } : {}) });
}
