// The reply-SLA endpoint (2026-10-28, Abe's reply-speed escalation: every
// interested reply answered within the SLA, alert past 30 min).
//
// ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
//
// The lanes run on 20-minute polling sweeps, so every reply waits at least
// one sweep, catch-up windows hit the lookup cap and strand candidates (the
// 10-28 Westi stall: 95 candidates tagged lookup_cap = deal_id 0, skipped),
// and the only alerts fired at 60-120 minutes. The fix is PUSH: the Instantly
// reply webhooks already reach our listener; the listener hops each reply
// HERE, and this module stamps a deadline and pings the owning lane's
// orchestrator session within ~a minute of the lead writing. The sweep stays
// as the backstop.
//
// ── THE HOP ──────────────────────────────────────────────────────────────────
//
// POST /api/ingest/reply-sla, bearer-gated on OUTBOUND_DECK_INGEST_TOKEN like the
// other ingest routes (the listener already holds nothing else; the same
// secret as the dashboard's ingest hop keeps ONE bearer per product). The
// listener posts {workspace, lead_email, email_id, received_at, subject,
// body_text}. Classification reuses the warm rules that the watchdog's
// unanswered check already proved against two weeks of live traffic, ported
// to TypeScript here so the Worker answers without a round-trip to this box.
//
// On warm: one deadline row (deduped), an IMMEDIATE lane ping through the
// same postSessionMessage() the admin nudge button uses. The ping is a
// HINT, not an instruction: the lane's own sweep SOP decides what to send,
// and the server-side guard stays the only sender.
//
// On not-warm: a 'skipped' row with the reason, so a re-webhook never
// re-classifies and the verdicts stay auditable.
//
// Mailbox Health (MH-5, GAP-2): an optional `eaccount` (our receiving
// mailbox, <= 200, lower-cased; malformed/over-long -> NULL, never cut, G5)
// is stored on the row. Every NEW row (warm or not, never a duplicate) is
// checked by detectSpamReport(); a match writes sdr_mh_spam_reports, one
// spam_report feed event and one queued Slack alert. The RESPONSE NEVER
// CHANGES (no new keys, same status) and that code never throws or calls
// Instantly -- an unresolved mailbox is the sweep's job (task 11).
//
// The send-reply path calls markAnswered(): the first successful send to the
// lead after received_at closes the deadline with latency_min set. The */10
// SLA tick (runSlaTick) flips past-deadline open rows to 'overdue' and
// alerts Slack once per reply.
//
// ── WHICH LANE ───────────────────────────────────────────────────────────────
//
// Workspace -> lane: the sdr_lanes table already carries pipeline_id per
// lane, but a reply has no deal yet (the orphan class is exactly why this
// exists), so mapping runs on the WORKSPACE the webhook names. saleout runs
// the SalesCanyon workspace, westi Westpeak, plqi PelicanIQ. A workspace
// with no lane row answers 202 with lane=null -- counted, never 4xx, the
// same rule as sdr-event's unknown_agent.

import { MH_EVENT_DETAIL_MAX, type Env } from "./types";
import { bearerAuthorized, recordRejection } from "./ingest";
import { postSessionMessage } from "./jethatch";
import { isWorkspacePaused } from "./sendpause";
import { extractReplyLines } from "./intent";
import { detectSpamReport } from "./mailboxhealth";
import { enqueueAiDraft } from "./aidraft";
import { alertKeys, queueAlert } from "./mhalerts";
import { mhLaneFor } from "./mhlane";
import { classifyResponse, isInternalSender } from "./ldclassify";
import { instantlyKey, getEmail } from "./instantly";
import { meetingConfirmedInThread } from "./ldclassify";

/** The SLA window. 2026-10-30 Abe: 15-minute replies read as AI, send
 *  30-45 min after the lead writes. The promise is "drafted within minutes,
 *  delivered 30-45 min"; the ALERT deadline is the 60-min mark. */
export const SLA_MINUTES = 60;
export const SEND_WINDOW = "30-45";

/** 2026-11-25 Abe: an hour is too slow for SalesCanyon, aim for 15-20 min.
 *  SalesCanyon only -- the other workspaces keep the 30-45 / 60-min rule.
 *  `floor` is the earliest send (minutes after the lead wrote) and the
 *  minute the "send now" re-ping fires; `sla` is the alert deadline. */
export interface SlaRule { window: string; floor: number; sla: number; resend: boolean }
const DEFAULT_RULE: SlaRule = { window: SEND_WINDOW, floor: 30, sla: SLA_MINUTES, resend: false };
const FAST_RULE: SlaRule = { window: "15-20", floor: 15, sla: 30, resend: true };
const FAST_WORKSPACES = ["salescanyon", "salescanyon_ws2"];
export function slaRuleFor(ws: string): SlaRule {
  return FAST_WORKSPACES.includes(ws) ? FAST_RULE : DEFAULT_RULE;
}

/** Workspaces whose breaches page Slack (Abe's DM). Abe owns the SalesCanyon
 *  workspace only; other workspaces still flip to overdue and log. Override
 *  with SLA_ALERT_WORKSPACES (comma list). */
const DEFAULT_ALERT_WORKSPACES = ["salescanyon", "salescanyon_ws2"];

/** A webhook re-delivery carries a NEW email id each time (10-29: one lead,
 *  25 rows in 77s), so email-id dedupe alone cannot catch it. Any second
 *  reply from the same lead within this window is the same conversation. */
const DEDUPE_WINDOW_MIN = 10;

const MAX_PREVIEW = 300;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const str = (v: unknown, n: number): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, n) : null;

/** Mailbox Health (MH-5, GAP-2): the listener may name OUR mailbox the lead
 *  wrote to. Spec section 6: string <= 200 chars, lower-cased. */
export const EACCOUNT_MAX = 200;
const EACCOUNT_RE = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']+$/;

/** G5: a malformed or over-long eaccount is DROPPED to NULL, never cut (a
 *  truncated address would read as a wrong mailbox to the send guard).
 *  Absent, non-string, blank -> NULL; the hop behaves as before. */
export function normaliseEaccount(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  if (e === "" || e.length > EACCOUNT_MAX || !EACCOUNT_RE.test(e)) return null;
  return e;
}

/** Workspace -> lane key for the reply-SLA / send paths (the workspace a
 *  webhook or send-reply names). Kept literal rather than derived from
 *  sdr_lanes (whose brand strings are prose, not workspace names). Mailbox
 *  health does NOT use this: inlume / bryt mailboxes live in the westpeak
 *  workspace, so MH lanes come from mhLaneFor (mhlane.ts, by domain). */
export function laneForWorkspace(ws: string): string | null {
  switch (ws) {
    case "salescanyon":
    case "salescanyon_ws2":
      return "saleout";
    case "westpeak":
      return "westi";
    case "pelicaniq":
      return "plqi";
    case "inlume":
      return "inlu";
    case "bryt":
      return "bry";
    default:
      return null;
  }
}

// ── Warm classification ─────────────────────────────────────────────────────
// Port of /srv/sdr-ops/watchdog/reply_filters.py `warm()` -- the rules the
// SC watchdog ran live against two weeks of replies. Same order: interest
// tags, denylist, blank/sig-only, hard auto-reply/no/bulk markers, then the
// courtesy (soft) markers unless the lead asked for something. All regexes below are the Python ones translated, `\b` semantics
// and casing preserved where it matters.

// AUTO is split in two (2026-10-30, Abe: House of Aureon + Kavati never
// alerted). HARD markers are machine mail whatever else the text says. SOFT
// markers are courtesy phrases a human also writes ("Thank you for reaching
// out, could you please send...") -- they only make a reply non-warm when the
// text carries no explicit ask (ASK_RE). Before the split the courtesy list ran
// first and discarded every warm reply that opened politely.
/** Automated customer-feedback / conversation-rating notifications
 *  (Richpanel "Rate your conversation", CSAT surveys, "how did we do?").
 *  They come from a real domain with real words, so the courtesy-phrase
 *  checks let them through (support@epurireko.example, 2026-12-02). */
/** Machine senders and transactional/system notifications. The address alone
 *  is a strong hint but never the whole test: a real person can write from a
 *  shared alias, so the content markers have to agree (do-not-reply@,
 *  no-reply@, mailer-daemon@, postmaster@ are machine-only by convention). */
const MACHINE_SENDER_RE = /^(?:do[-.]?not[-.]?reply|donotreply|no[-.]?reply|noreply|mailer[-.]?daemon|postmaster|bounce[sd]?|notifications?|alerts?|system|automated|auto[-.]?confirm|updates?)(?:[+._-].*)?$/i;
const AUTOMATED_CONTENT_RE = /\b(this is an automated (message|notification|email|response)|please do not reply to this (email|message)|do not reply to this (email|message)|this (email|message) was sent automatically|automated system (message|notification)|you are receiving this (email|message) because|password (reset|change) (request|link)|verify your (email|account)|your (one[- ]time|verification) code|ticket\s*#?\d+|reference (number|id)\s*[:#])/i;

const FEEDBACK_RE = /\b(rate your (conversation|chat|experience|support|service)|click to (give|leave) (a )?rating|how did we do|how are we doing|help us understand how we are doing|leave (us )?a (review|rating)|customer satisfaction (survey|score)|tell us how we did|your feedback (matters|helps))\b/i;

const AUTO_RE =
  /automatic reply|auto.?reply|out of (the )?office|\booo\b|undeliverable|delivery status|mail delivery|returned mail|delivery failure|away from|on (annual )?leave|vacation|no longer (with|work)|left the company|autoresponder|we (have )?received your|received your (e-?mail|message)|acknowledge receipt|verify that you are a|request \(?\d+|has been (received|updated|raised)|reply above this line|escreva abaixo|new e-?mail address|update your records|no longer (monitored|active)|bounced|view (this|it|the) .{0,20}browser|paid guest posts?|link insertions?|vielen dank|danke f[üu]r|merci (pour|de) votre|merci d'avoir|gracias por|obrigado pelo|agradecemos|mensagem autom|envoi automatique|absente?\b|au(ss|ß)er haus|congé|nicht im b[üu]ro|smartscan|expired without|ticket|case #|new case|do not reply|no-?reply|mailer-daemon|postmaster|after hours|delay in response|service request|support request|your (ticket|request) (number|id)|has accepted this invitation|new event has been scheduled|calendar invitation|calendly|mc_cid=|view this email|感谢您|شكرا|בחופשה/i;

const SOFT_AUTO_RE =
  /thank(s| you) for (your )?(e-?mail|message|mail|contacting|reaching out|interest|enquiry|inquiry|getting in touch|sending)|thx for an? e-?mail|will (get back|respond|reply|answer)|as soon as possible|is very important to us|someone will|our (team|representatives) will|we look forward to/i;

/** An explicit ask from the lead: enough to outweigh a courtesy opener. */
export const ASK_RE =
  /\b(could|can|would|will) you (please |kindly )?(send|share|tell|provide|call|explain|give|show|email)|\b(please|pls|kindly) send (me|us|over)\b|\bsend (me|us|over)\b|\b(pricing|price|prices|cost|costs|how much|quote|demo|meeting|interested|more info|more information|more details|brochure|proposal|schedule a|book a|set up a call|call me|my number|phone number)\b/i;

const BULK_RE =
  /unsubscribe|manage (your )?(email )?preferences|view (it |this )?(email )?in (your )?browser|\d+% off|discount code|daily update|weekly digest|benutzerkonto|new user account|sent out in error/i;

const NO_RE =
  /^\W*(no|nope|stop|remove|unsubscribe|not interested|no thanks?|no thank you)\b|\b(not interested|we don'?t need|please remove|stop (emailing|sending)|no idea what you|we are good,? thank)\b/i;

const HUMAN_RE =
  /\?|\b(yes|yeah|yeh|yep|sure|interested|call( me)?|phone|number|price|pricing|cost|how much|demo|meeting|link|details|more info|send me|schedule|book|available|tomorrow|tell me|go on|let'?s|happy to (chat|talk)|love to|would like|sounds good)\b|[一-鿿]/;

const DENY_DOMAINS = new Set([
  "itanopu-masil.example", "atatepub-lo.example", "irinakuvobapa.example",
  "b3gipaf.example", "fotokidevurivudu.example",
]);

export interface WarmVerdict {
  warm: boolean;
  reason: string;
}

/** `body` is the lead's own words (the listener already cuts the quoted
 *  thread); `head` is subject + sender. Mirrors warm() in reply_filters.py. */
export function classifyWarm(head: string, body: string): WarmVerdict {
  const domain = head.split("@").pop()?.toLowerCase() ?? "";
  if (DENY_DOMAINS.has(domain)) return { warm: false, reason: "denylist" };
  const first = body.slice(0, 500);
  const words = first
    .replace(/https?:\/\/\S+|\S+@\S+/g, " ")
    .match(/[A-Za-z\u00c0-\u024f\u4e00-\u9fff]{2,}/g);
  if (!words || words.length < 2 || /^\W*(--|best regards|regards|thanks,?\s*$)/i.test(first)) {
    return { warm: false, reason: "blank_or_signature" };
  }
  const lead260 = first.slice(0, 260);
  if (FEEDBACK_RE.test(first) || FEEDBACK_RE.test(head)) {
    return { warm: false, reason: "auto_or_no_or_bulk" };
  }
  // machine sender address -> automated, unless the body reads like a person
  const senderLocal = (head.split("@")[0] || "").trim();
  if (MACHINE_SENDER_RE.test(senderLocal) && !ASK_RE.test(first)) {
    return { warm: false, reason: "auto_or_no_or_bulk" };
  }
  if (AUTOMATED_CONTENT_RE.test(first)) {
    return { warm: false, reason: "auto_or_no_or_bulk" };
  }
  if (AUTO_RE.test(head) || AUTO_RE.test(lead260) || NO_RE.test(lead260) || BULK_RE.test(body)) {
    return { warm: false, reason: "auto_or_no_or_bulk" };
  }
  // Two+ distinct courtesy phrases = an autoresponder, ask or not (Eatlean,
  // Oxfordshire Stoves 10-30). Bare "please call/provide" directs US, so it is
  // not counted as an ask.
  const softHits = new Set((first.match(new RegExp(SOFT_AUTO_RE.source, "gi")) ?? []).map((m) => m.toLowerCase()));
  if (softHits.size >= 2 || ((SOFT_AUTO_RE.test(head) || SOFT_AUTO_RE.test(lead260)) && !ASK_RE.test(first))) {
    return { warm: false, reason: "auto_or_no_or_bulk" };
  }
  return { warm: true, reason: "human_signal" };
}

// ── Lane ping ────────────────────────────────────────────────────────────────

/** The lane agent's CURRENT orchestrator session, or null. Same shape the
 *  cron sampler uses (agent id -> newest sample's session); reading samples
 *  keeps this off the live fleet API for the ping hot path -- one D1 query. */
async function sessionForLane(env: Env, lane: string): Promise<{ sessionId: string; agentId: string } | null> {
  const row = await env.DB.prepare(
    `SELECT s.agent_id, s.session_id FROM sdr_agent_run_samples s
       JOIN (SELECT agent_id, MAX(sampled_at) AS m FROM sdr_agent_run_samples GROUP BY agent_id) t
         ON t.agent_id = s.agent_id AND t.m = s.sampled_at
      WHERE LOWER(s.agent_name) = ? AND s.session_id IS NOT NULL AND s.agent_status = 'running'
      ORDER BY s.sampled_at DESC LIMIT 1`,
  ).bind(lane).first<{ agent_id: string; session_id: string }>();
  return row ? { sessionId: row.session_id, agentId: row.agent_id } : null;
}

function pingText(lane: string, ws: string, lead: string, deadlineIso: string, preview: string | null): string {
  const rule = slaRuleFor(ws);
  return (
    `REPLY-SLA ping (reply-sla endpoint): a warm lead reply is waiting in the ${ws} workspace. ` +
    `Lead: ${lead}. ${preview ? `Message: "${preview}" ` : ""}` +
    `Per the current reply-SLA rule: classify and DRAFT now, send ${rule.window} min after the lead wrote ` +
    `(never sooner than ${rule.floor} -- faster reads as AI), via send-reply only. Alert deadline: ${deadlineIso}Z (${rule.sla}-min SLA). ` +
    `${rule.resend ? `You get a second "send now" ping at minute ${rule.floor}; send on it, do not wait for the sweep. ` : ""}` +
    `${dealRule(ws)} This is the push ` +
    `path -- no waiting for the sweep; the sweep remains your backstop.`
  );
}

/** Workspace -> the pipeline + "Positive Contact Made" stage the reply
 *  listener (instantly-webhook-listener DEAL_CONFIG) creates the deal in. */
export const WORKSPACE_DEAL_TARGET: Readonly<Record<string, { pipeline_id: number; stage_id: number; name: string }>> = {
  salescanyon: { pipeline_id: 63, stage_id: 431, name: "SalesCanyon" },
  salescanyon_ws2: { pipeline_id: 63, stage_id: 431, name: "SalesCanyon" },
  westpeak: { pipeline_id: 12, stage_id: 55, name: "Westpeak" },
  pelicaniq: { pipeline_id: 59, stage_id: 371, name: "PelicanIQ" },
  inlume: { pipeline_id: 37, stage_id: 183, name: "Inlume" },
  bryt: { pipeline_id: 45, stage_id: 251, name: "Bryt" },
};

/** 2026-11-12: the old "create it first" line made the lane create its own
 *  deal seconds after the reply -- in the SalesCanyon pipeline (63) for
 *  Inlume/Westpeak leads -- before the listener's 5-min retry created the
 *  correct one, leaving a duplicate pair and bookings counted against the
 *  wrong pipeline (Rue, 802376 / 802298 / 802402).
 *  2026-11-16: the remaining "create it yourself if still missing" fallback
 *  produced 182 of 183 duplicate deals in one week (Rue: "every reply makes a
 *  new deal") -- persons/search lags a fresh person by minutes (listener
 *  802532, lane 802545) and lanes skipped AE-owned deals (802389 -> 802519).
 *  The listener + the orphan check own deal creation; a lane NEVER creates one. */
const DEAL_LOOKUP_RULE =
  `Look the deal up by the lead's exact email across ALL persons with that email and ALL owners ` +
  `(an AE-owned deal counts; if the open deal is owned by someone other than Adam Stone, the lead is theirs -- do not reply). ` +
  `If no deal exists yet, skip this lead for now; the sweep will bring it back.`;

export function dealRule(ws: string): string {
  const t = WORKSPACE_DEAL_TARGET[ws];
  const head =
    `Do NOT create a Pipedrive deal -- ever. The reply listener creates it within ~5 min ` +
    (t ? `in the ${t.name} pipeline (${t.pipeline_id}, stage ${t.stage_id} Positive Contact Made) ` : "") +
    `and Outbound Deck's orphan check creates any that are still missing. ${DEAL_LOOKUP_RULE}`;
  return t ? `${head} Only use a deal in the ${t.name} pipeline (${t.pipeline_id}) for this lead, never one in another pipeline.` : head;
}

// ── Handlers ────────────────────────────────────────────────────────────────

const MH_LOG = "sdr_mailbox_health";

interface SpamInput {
  ws: string; lead: string; emailId: string | null; eaccount: string | null;
  bodyText: string | null; receivedAt: Date; deadlineId: number; now: Date;
}

const SPAM_INSERT_SQL = `INSERT INTO sdr_mh_spam_reports
  (workspace, lead_email, email_id, eaccount, domain, attribution, phrase, received_at, resolve_attempts, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT(workspace, email_id) DO NOTHING`;
const SPAM_EVENT_SQL = `INSERT INTO sdr_mh_events (at, kind, severity, hp_delta, workspace, lane, domain, email, detail, shadow)
  VALUES (?, 'spam_report', 'damage', NULL, ?, ?, ?, ?, ?, 0)`;

/** MH-5 / spec 10.3: a lead telling us our mail landed in spam. Runs only on
 *  a NEW deadline row (after the dedupe AND after the row is written), so a
 *  webhook re-delivery -- which carries a new email id -- never counts twice.
 *  Reads extractReplyLines() (= `.full` with line breaks kept), not `.core`
 *  (F1). No eaccount -> the row stays unresolved (attribution NULL) for the
 *  sweep's GET /emails/{id} (task 11); nothing upstream is called here. Never throws: the hop's response is fixed. */
async function recordSpamReport(env: Env, x: SpamInput): Promise<void> {
  try {
    if (!x.bodyText) return;
    const hit = detectSpamReport(extractReplyLines(x.bodyText));
    if (!hit.matched) return;
    // email_id is NOT NULL + the dedupe key; a listener that omits it gets a
    // per-deadline id, and with no mailbox either it can never be resolved.
    const id = x.emailId ?? `deadline:${x.deadlineId}`;
    const domain = x.eaccount ? x.eaccount.slice(x.eaccount.indexOf("@") + 1) : null;
    const attribution = x.eaccount ? "mailbox" : x.emailId ? null : "unattributed";
    const at = x.now.toISOString();
    const r = await env.DB.prepare(SPAM_INSERT_SQL).bind(
      x.ws, x.lead, id, x.eaccount, domain, attribution, hit.phrase, x.receivedAt.toISOString(), at,
    ).run();
    const fresh = r.meta.changes === 1;
    console.log(`${MH_LOG} ${JSON.stringify({ spam_report: true, workspace: x.ws, email_id: id, new: fresh, resolved: x.eaccount !== null })}`);
    if (!fresh) return;
    const detail = `Lead reports spam folder · ${x.eaccount ?? "mailbox not yet known"}`.slice(0, MH_EVENT_DETAIL_MAX);
    try {
      await env.DB.prepare(SPAM_EVENT_SQL)
        .bind(at, x.ws, x.ws === "westpeak" ? mhLaneFor(x.ws, domain) : laneForWorkspace(x.ws) ?? "unmapped",
          domain, x.eaccount, detail).run();
    } catch (err) {
      console.warn(`${MH_LOG} ${JSON.stringify({ spam_event_failed: true, error: String(err).slice(0, 160) })}`);
    }
    await queueAlert(env, "spam_report", alertKeys.spam(x.lead, x.eaccount, id), {
      lead_email: x.lead, eaccount: x.eaccount, email_id: x.emailId, workspace: x.ws, phrase: hit.phrase,
    }, x.now);
  } catch (err) {
    console.warn(`${MH_LOG} ${JSON.stringify({ spam_report_failed: true, error: String(err).slice(0, 160) })}`);
  }
}

/** POST /api/ingest/reply-sla -- the webhook hop. 202 on every accepted
 *  webhook (accepted ≠ warm), 4xx only for malformed/unauthorized requests,
 *  the same rule as sdr-event: a misconfigured listener must reach
 *  /api/health, not vanish. */
export async function handleReplySlaIngest(request: Request, env: Env, now = new Date()): Promise<Response> {
  const route = "reply-sla";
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
  const ws = str(b.workspace, 40)?.toLowerCase() ?? null;
  const lead = str(b.lead_email, 200)?.toLowerCase() ?? null;
  const receivedRaw = typeof b.received_at === "number" && Number.isFinite(b.received_at) ? String(b.received_at) : str(b.received_at, 40);
  const emailId = str(b.email_id, 120);
  const subject = str(b.subject, 500);
  const bodyText = str(b.body_text, 20_000);
  const eaccount = normaliseEaccount(b.eaccount);
  if (!ws || !lead || !receivedRaw) return json({ ok: false, error: "required: workspace, lead_email, received_at" }, 400);
  const receivedAt = new Date(/^\d{10,13}$/.test(receivedRaw) ? Number(receivedRaw) : receivedRaw);
  if (Number.isNaN(receivedAt.getTime())) return json({ ok: false, error: "received_at_invalid" }, 400);

  // Dedupe on the message identity first. The old rule also skipped ANY row
  // for the same lead inside DEDUPE_WINDOW_MIN, which silently threw away
  // distinct emails when a prospect fired several in a row: Raman Sharma
  // (titanbilling, 2026-11-27) sent "cancel my subscription" and then "Am in
  // the meeting" 14 minutes apart -- both were dropped as duplicates of an
  // earlier reply, so the dashboard never learned the meeting happened.
  // The lead+time fallback now only applies when there is no message id.
  // Two different things look alike here.
  //  (1) One physical message reaching Instantly several times: same lead, SAME
  //      TEXT, seconds apart, but a different email_id per campaign copy
  //      (service@alifavemaf.example arrived 21 times in 41s). Keyed on the text and
  //      a short window, because the ids differ by design.
  //  (2) Genuinely distinct messages: different text (even 47s apart), which must
  //      be kept — ecommercevault-style rapid-fire replies are real.
  // Must be shaped like the STORED preview: the ledger keeps bodyText only
  // (no subject) and keeps its newlines, so comparing subject+body against it
  // never matched and the text-dedupe path was dead — three campaign copies of
  // the same message (3 mailboxes, 33s apart) all inserted rows
  // (debra@lesonakadetatoren.example, 15 Dec). Strip all whitespace on both sides.
  const previewText = (bodyText ?? "").replace(/\s+/g, "").slice(0, 100);
  const findDupe = () => env.DB.prepare(
    `SELECT id, state FROM sdr_reply_deadlines
      WHERE (? IS NOT NULL AND email_id = ?)
         OR (lead_email = ?
             AND substr(replace(replace(replace(coalesce(preview,''), char(10), ''), char(13), ''), ' ', ''), 1, 100) = ?
             AND ABS(julianday(received_at) - julianday(?)) * 1440 <= ?)
         -- sentinel twins: the same lead inside 12 s is one physical message
         -- copied across mailboxes even when one copy stored a 'skipped:'
         -- placeholder preview and the other the real text (7 such rows were
         -- consolidated by hand on 2026-12-16; this stops new ones).
         OR (lead_email = ?
             AND ABS(julianday(received_at) - julianday(?)) * 1440 <= 0.2)
         OR (email_id IS NULL AND lead_email = ?
             AND ABS(julianday(received_at) - julianday(?)) * 1440 <= ?)
      ORDER BY id LIMIT 1`,
  ).bind(
    emailId, emailId,
    lead, previewText, receivedAt.toISOString(), 10,
    lead, receivedAt.toISOString(),
    lead, receivedAt.toISOString(), DEDUPE_WINDOW_MIN,
  ).first<{ id: number; state: string }>();
  const duplicate = (row: { id: number; state: string } | null) =>
    json({ ok: true, duplicate: true, id: row?.id ?? null, state: row?.state ?? null });
  const dupe = await findDupe();
  if (dupe) return duplicate(dupe);

  // Our own staff replying from their corporate mailbox (westpeak.example /
  // pelicaniq.example) lands in the campaign mailbox as a "received" message
  // (ue_type 2) and was stored as a prospect reply — the second record for
  // ross@libatubalodukuvu.example was aron.klyne@westpeak.example answering him
  // (11 Dec 18:54). Check the sender before creating any row.
  if (emailId) {
    const readWs = ws === "inlume" ? "westpeak" : ws;
    const key = instantlyKey(env, readWs);
    if (key) {
      const em = await getEmail(env, key, emailId);
      if (em.ok && isInternalSender(em.data.from_address)) {
        console.log(`sdr_reply_sla_internal_sender ${JSON.stringify({ workspace: ws, lead, emailId, from: em.data.from_address })}`);
        return json({ ok: true, skipped: "internal_sender", from: em.data.from_address });
      }
    }
  }

  const verdict = classifyWarm(`${subject ?? ""} ${lead}`, bodyText ?? "");
  const deadline = new Date(receivedAt.getTime() + slaRuleFor(ws).sla * 60_000);

  if (!verdict.warm) {
    // A rate-card reply ("Here are our current rates: $11 …") reads like a
    // bulk/auto template to the warm gate, so it landed as a placeholder-less
    // skipped row and its Counter Offer was lost (hello@padasigokefi.example,
    // 27 Dec). Explicit counter offers / opt-outs are outcomes, not noise:
    // store them with their real classification instead of skipping.
    const nonWarmCls = classifyResponse(`${subject ?? ""}\n${bodyText ?? ""}`);
    if (nonWarmCls.type === "counter_offer" || nonWarmCls.type === "dnc") {
      const r2 = await env.DB.prepare(
        `INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, preview, eaccount, created_at, response_type, tag)
         VALUES (?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(ws, lead, emailId, receivedAt.toISOString(), deadline.toISOString(), bodyText?.slice(0, MAX_PREVIEW) ?? null, eaccount, now.toISOString(), nonWarmCls.type, "negative").run();
      if (r2.meta.changes === 0) return duplicate(await findDupe());
      console.log(`sdr_reply_sla ${JSON.stringify({ workspace: ws, lead, warm: false, classified: nonWarmCls.type, reason: verdict.reason, id: r2.meta.last_row_id })}`);
      return json({ ok: true, warm: false, reason: verdict.reason, classified: nonWarmCls.type, id: r2.meta.last_row_id });
    }
    const r = await env.DB.prepare(
      `INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, preview, eaccount, created_at)
       VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?, ?) ON CONFLICT DO NOTHING`,
    ).bind(ws, lead, emailId, receivedAt.toISOString(), deadline.toISOString(), `skipped:${verdict.reason}`, eaccount, now.toISOString()).run();
    if (r.meta.changes === 0) return duplicate(await findDupe());
    await recordSpamReport(env, { ws, lead, emailId, eaccount, bodyText, receivedAt, deadlineId: r.meta.last_row_id, now });
    console.log(`sdr_reply_sla ${JSON.stringify({ workspace: ws, lead, warm: false, reason: verdict.reason, id: r.meta.last_row_id })}`);
    return json({ ok: true, warm: false, reason: verdict.reason, id: r.meta.last_row_id });
  }

  const lane = laneForWorkspace(ws);
  let pingedAt: string | null = null;
  let pingError: string | null = null;
  if (lane && isWorkspacePaused(env, ws)) {
    pingError = "workspace_paused";
  } else if (lane) {
    const sess = await sessionForLane(env, lane);
    if (sess) {
      const msg = pingText(lane, ws, lead, deadline.toISOString(), bodyText?.slice(0, MAX_PREVIEW) ?? null);
      const res = await postSessionMessage(env, sess.sessionId, msg);
      if (res.ok) pingedAt = now.toISOString();
      else pingError = res.detail;
    } else {
      pingError = "no_running_session";
    }
  } else {
    pingError = "no_lane_for_workspace";
  }

  // An explicit stop-contact request must never enter the reply queue: it is
  // not a conversation to answer, and left as 'open' it would age into an
  // overdue alert for someone who asked us to stop writing.
  const stopRequest = classifyResponse(`${subject ?? ""}\n${bodyText ?? ""}`);
  const isDnc = stopRequest.type === "dnc";
  const r = await env.DB.prepare(
    `INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, lane, preview, pinged_at, ping_error, eaccount, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).bind(
    ws, lead, emailId, receivedAt.toISOString(), deadline.toISOString(),
    isDnc ? "closed" : "open",
    lane, bodyText?.slice(0, MAX_PREVIEW) ?? null, pingedAt, pingError, eaccount, now.toISOString(),
  ).run();
  // The same reply posted twice at once passes the read above both times; the
  // unique index keeps one row and the other request is told so.
  if (r.meta.changes === 0) return duplicate(await findDupe());
  if (isDnc) {
    await env.DB.prepare(
      "UPDATE sdr_reply_deadlines SET response_type = 'dnc', tag = 'negative' WHERE id = ?",
    ).bind(r.meta.last_row_id).run();
  } else if (stopRequest.type !== "needs_review") {
    // Persist the classification computed from the FULL body. The read-time
    // fallback classifies from `preview`, which is truncated at MAX_PREVIEW
    // (300) characters — a pitch or rejection sentence past the cut was
    // invisible and the opening lines decided the TAG
    // (info@rovitipiv.example: "At Simply Financial Management Inc., we help" was
    // cut exactly at 300 chars, leaving a "?" headline to look like an enquiry).
    if (stopRequest.nonHuman) {
      await env.DB.prepare(
        "UPDATE sdr_reply_deadlines SET response_type = ?, tag = NULL, state = 'skipped', answered_at = NULL WHERE id = ?",
      ).bind(stopRequest.type, r.meta.last_row_id).run();
    } else {
      await env.DB.prepare(
        "UPDATE sdr_reply_deadlines SET response_type = ?, tag = ? WHERE id = ?",
      ).bind(stopRequest.type, stopRequest.tag, r.meta.last_row_id).run();
    }
  }
  await recordSpamReport(env, { ws, lead, emailId, eaccount, bodyText, receivedAt, deadlineId: r.meta.last_row_id, now });
  // AI reply drafts: queue at most one draft request for this new warm row.
  // Never throws, makes no outbound call, and the response below is the same
  // bytes with the feature on or off.
  await enqueueAiDraft(env, {
    id: r.meta.last_row_id, workspace: ws, lead_email: lead, state: "open", response_type: null, tag: null,
    body: `${subject ?? ""}\n${bodyText ?? ""}`,
  }, now);
  console.log(
    `sdr_reply_sla ${JSON.stringify({ workspace: ws, lead, warm: true, lane, pinged: pingedAt !== null, ping_error: pingError, id: r.meta.last_row_id })}`,
  );
  return json({ ok: true, warm: true, lane, pinged: pingedAt !== null, ping_error: pingError, id: r.meta.last_row_id });
}

/** Called from the send-reply path: close every open/overdue deadline the
 *  send answers. The send's reply_to_uuid IS the inbound email id the
 *  webhook stamped (verified 10-30), so that row matches directly; the lead
 *  is then resolved from it (or taken from lead_email when the lane passes
 *  one) and every earlier reply from that lead closes too, in any workspace.
 *  Before 10-30 this matched on eaccount -- our own mailbox -- and closed
 *  nothing (0 of 1,616), so every answered reply still alerted.
 *  Never throws: a failed close must not fail the send the lane just made. */
export async function markAnswered(
  env: Env, leadEmail: string | null, replyToUuid: string | null, sentAt: Date,
): Promise<void> {
  try {
    let lead = leadEmail?.trim().toLowerCase() || null;
    if (!lead && replyToUuid) {
      const row = await env.DB.prepare(
        `SELECT lead_email FROM sdr_reply_deadlines WHERE email_id = ? LIMIT 1`,
      ).bind(replyToUuid).first<{ lead_email: string }>();
      lead = row?.lead_email ?? null;
    }
    if (!replyToUuid && !lead) return;
    const at = sentAt.toISOString();
    const res = await env.DB.prepare(
      `UPDATE sdr_reply_deadlines
         SET state = 'answered', answered_at = ?, latency_min = MAX(0, (julianday(?) - julianday(received_at)) * 1440)
       WHERE state IN ('open', 'overdue')
         AND ((? IS NOT NULL AND email_id = ?) OR (? IS NOT NULL AND lead_email = ? AND received_at < ?))`,
    ).bind(at, at, replyToUuid, replyToUuid, lead, lead, at).run();
    const n = res.meta.changes ?? 0;
    if (n > 0) console.log(`sdr_reply_sla_answered ${JSON.stringify({ lead, reply_to_uuid: replyToUuid, closed: n })}`);
  } catch (err) {
    console.warn(`sdr_reply_sla_answered_failed ${String(err).slice(0, 160)}`);
  }
}

/** Slack incoming webhook, the same sink the status page uses
 *  (SLACK_WEBHOOK_URL Worker secret). Unset => alerts are logged only, so a
 *  deploy without the secret degrades to the log, never to a crash. */
async function alertSlack(env: Env, text: string): Promise<void> {
  const url = env.SLACK_WEBHOOK_URL;
  if (!url) {
    console.log(`sdr_reply_sla_alert ${JSON.stringify({ delivered: false, text })}`);
    return;
  }
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (err) {
    console.warn(`sdr_reply_sla_alert_failed ${String(err).slice(0, 120)}`);
  }
}

/** The minute tick's "send now" re-ping (2026-11-25). Lanes draft on the
 *  first ping and then sent on their next sweep, 45-120 min after the lead
 *  wrote. For the fast workspaces this pings the lane again once the reply
 *  is `floor` minutes old, so the draft goes out inside the window. Once per
 *  reply (send_pinged_at); a failed delivery retries next minute until the
 *  row is answered or overdue. Never throws. */
export async function runSendNowTick(env: Env, now = new Date()): Promise<void> {
  try {
    for (const ws of FAST_WORKSPACES) {
      const rule = slaRuleFor(ws);
      const lane = laneForWorkspace(ws);
      if (!lane || isWorkspacePaused(env, ws)) continue;
      const rows = await env.DB.prepare(
        `SELECT id, lead_email FROM sdr_reply_deadlines
          WHERE state = 'open' AND workspace = ? AND send_pinged_at IS NULL
            AND received_at <= ? AND deadline_at > ?
          ORDER BY received_at ASC LIMIT 10`,
      ).bind(ws, new Date(now.getTime() - rule.floor * 60_000).toISOString(), now.toISOString())
        .all<{ id: number; lead_email: string }>();
      if (rows.results.length === 0) continue;
      const sess = await sessionForLane(env, lane);
      if (!sess) continue;
      for (const r of rows.results) {
        const res = await postSessionMessage(
          env, sess.sessionId,
          `REPLY-SLA send-now ping: the reply from ${r.lead_email} (${ws} workspace) is ${rule.floor} min old. ` +
          `Send your drafted answer NOW via send-reply (target ${rule.window} min after the lead wrote). ` +
          `If you already sent it or it needs no answer, ignore this.`,
        );
        if (!res.ok) continue;
        await env.DB.prepare(`UPDATE sdr_reply_deadlines SET send_pinged_at = ? WHERE id = ?`).bind(now.toISOString(), r.id).run();
        console.log(`sdr_reply_sla_send_now ${JSON.stringify({ id: r.id, workspace: ws, lead: r.lead_email })}`);
      }
    }
  } catch (err) {
    console.warn(`sdr_reply_sla_send_now_failed ${String(err).slice(0, 200)}`);
  }
}

/** The every-10-min SLA tick (wired beside runIntentAudit): flip
 *  past-deadline open rows to overdue and alert. One alert per reply per
 *  window -- the row's state flip IS the dedupe. Never throws (same belt as
 *  runIntentAudit). */
export async function runSlaTick(env: Env, now = new Date()): Promise<void> {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, workspace, lead_email, lane, preview, received_at, deadline_at, ping_error
         FROM sdr_reply_deadlines
        WHERE state = 'open' AND deadline_at <= ?
          AND COALESCE(tag,'') <> 'negative'
          AND COALESCE(response_type,'') NOT IN ('dnc','not_interested')
        ORDER BY deadline_at ASC LIMIT 50`,
    ).bind(now.toISOString()).all<{ id: number; workspace: string; lead_email: string; lane: string | null; preview: string | null; received_at: string; deadline_at: string; ping_error: string | null }>();
    const alertWs = env.SLA_ALERT_WORKSPACES
      ? env.SLA_ALERT_WORKSPACES.split(",").map((w) => w.trim().toLowerCase()).filter(Boolean)
      : DEFAULT_ALERT_WORKSPACES;
    for (const r of rows.results) {
      await env.DB.prepare(`UPDATE sdr_reply_deadlines SET state = 'overdue' WHERE id = ?`).bind(r.id).run();
      if (!alertWs.includes(r.workspace)) {
        console.log(`sdr_reply_sla_overdue ${JSON.stringify({ id: r.id, workspace: r.workspace, lead: r.lead_email, alerted: false })}`);
        continue;
      }
      const ageMin = Math.round((now.getTime() - Date.parse(r.received_at)) / 60_000);
      const pingNote = r.lane ? (r.ping_error ? `, lane ping FAILED (${r.ping_error})` : ", lane pinged") : ", no lane mapped";
      await alertSlack(
        env,
        `:rotating_light: Reply-SLA breach — a warm reply in the *${r.workspace}* workspace is ${ageMin} min old with no answer ` +
        `(lead: ${r.lead_email}${pingNote}). Preview: "${(r.preview ?? "").slice(0, 160)}". ` +
        `Sweep/ping should pick it up now; if it stays unanswered another tick re-flags nothing — this alert is once per reply.`,
      );
      console.log(`sdr_reply_sla_overdue ${JSON.stringify({ id: r.id, workspace: r.workspace, lead: r.lead_email, age_min: ageMin })}`);
    }
  } catch (err) {
    console.warn(`sdr_reply_sla_tick_failed ${String(err).slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------
// Overdue accuracy (2026-11-30) — audit found ~41% of "overdue" rows already
// answered in Instantly, plus negatives that can never need a reply and a
// three-week backlog. Three rules now govern the state:
//   1. Negative TAG / Do Not Contact never ages to overdue.
//   2. Anything older than STALE_AFTER_DAYS stops counting as overdue.
//   3. A team reply that exists in Instantly closes the row even when it was
//      sent outside Outbound Deck (reconcileOverdue, read-only GETs).
// ---------------------------------------------------------------------------

const STALE_AFTER_DAYS = 14;
/** How many conversations one tick re-reads from Instantly. 20 covered ~2.9k
 *  rows a day, which was slower than replies arrived -- the queue never
 *  drained and rows only looked right once someone opened them. 80 per run
 *  (every 10 min) sweeps ~11.5k a day: a full pass over the live backlog in
 *  about two hours, then continuous. The pace inside reconcileOverdue keeps
 *  the shared key well inside its rate limit. */
const RECONCILE_BATCH = 80;
/** Fresh window: rows this recent are re-checked every tick, ahead of the
 *  backlog, so a team reply sent outside Outbound Deck is noticed in ~10 minutes
 *  instead of whenever the rotation reached it (measured 2026-12-08: 157 such
 *  rows, so one tick covers the whole fresh window).
 *  2026-12-16: 24 h was too short — a reply that lands on a lead received the
 *  day before fell into the backlog rotation and waited 32-48 min (reported on
 *  info@egunokotof.example and orders@momandpops…, both received 15 Dec, replied
 *  16 Dec in the evening). At 72 h the whole recent window is 97 overdue rows
 *  today, still inside one tick's FRESH_BATCH. */
const FRESH_WINDOW_MS = 72 * 3_600_000;
const FRESH_BATCH = 130;
const BACKLOG_BATCH = 70;
/** Near-real-time: every unanswered reply from the last HOT_WINDOW_MS is
 *  re-checked on EVERY minute tick (not rotated) so a team reply sent in
 *  Instantly closes its row within ~1–2 minutes. */
const HOT_WINDOW_MS = 4 * 3_600_000;
const HOT_BATCH = 90;
const reconcileCoolDown = new Map<string, number>();

/** Close rows a recorded send already answered but never closed (best-effort
 *  markAnswered misses). Pure SQL, safe to run repeatedly. */
export async function closeOrphanedAnswered(env: Env): Promise<number> {
  try {
    const res = await env.DB.prepare(
      `UPDATE sdr_reply_deadlines
          SET state = 'answered',
              answered_at = (SELECT MIN(s.created_at) FROM sdr_sent_replies s
                              WHERE s.reply_to_uuid = sdr_reply_deadlines.email_id AND s.sent = 1),
              latency_min = MAX(0, (julianday((SELECT MIN(s.created_at) FROM sdr_sent_replies s
                              WHERE s.reply_to_uuid = sdr_reply_deadlines.email_id AND s.sent = 1)) - julianday(received_at)) * 1440)
        WHERE state IN ('open', 'overdue', 'closed')
          AND answered_at IS NULL
          AND EXISTS (SELECT 1 FROM sdr_sent_replies s
                       WHERE s.reply_to_uuid = sdr_reply_deadlines.email_id AND s.sent = 1)`,
    ).run();
    const n = res.meta?.changes ?? 0;
    if (n) console.log(`sdr_sla_orphans_closed ${JSON.stringify({ closed: n })}`);
    return n;
  } catch (err) {
    console.warn(`sdr_sla_orphans_failed ${String(err).slice(0, 160)}`);
    return 0;
  }
}

/** Aged-out rows stop counting as overdue: they become 'stale' (still visible,
 *  still filterable, no longer inflating the live queue). Negatives and DNC
 *  never become overdue at all; if one already is, it is closed as 'answered'
 *  by classification rather than timing. */
export async function settleStaleAndNegative(env: Env, now = new Date()): Promise<void> {
  try {
    const cutoff = new Date(now.getTime() - STALE_AFTER_DAYS * 86_400_000).toISOString();
    const stale = await env.DB.prepare(
      `UPDATE sdr_reply_deadlines SET state = 'stale'
        WHERE state = 'overdue' AND received_at < ?`,
    ).bind(cutoff).run();
    if (stale.meta?.changes) console.log(`sdr_sla_stale ${JSON.stringify({ moved: stale.meta.changes })}`);
    // Negatives / DNC are out of the SLA queue, but they must NOT be recorded
    // as "answered": that state means OUR TEAM REPLIED, and it made settled
    // rejections read "Replied / Waiting" in the dashboard (info@ufiv.co.uk,
    // 2026-12-02). Their state is left alone — the tick skips them below, the
    // page labels them from TAG/Type, and the overdue KPI already excludes
    // them — so nothing here rewrites the conversation's history.
    const neg = await env.DB.prepare(
      `UPDATE sdr_reply_deadlines SET answered_at = NULL
        WHERE state = 'answered' AND answered_at = received_at
          AND (tag = 'negative' OR response_type IN ('dnc','not_interested'))`,
    ).run();
    if (neg.meta?.changes) console.log(`sdr_sla_negative_untouched ${JSON.stringify({ cleared: neg.meta.changes })}`);
  } catch (err) {
    console.warn(`sdr_sla_settle_failed ${String(err).slice(0, 160)}`);
  }
}

/** Read one lead's thread from Instantly (read-only) and return the latest
 *  outbound timestamp after `sinceIso`, or null. */
export interface ThreadMsg { direction: string; ts: string; body: string; from?: string; id?: string; eaccount?: string }
async function fetchThreadMsgs(env: Env, ws: string, lead: string): Promise<ThreadMsg[] | null> {
  const readWs = ws === "inlume" ? "westpeak" : ws;
  const key = instantlyKey(env, readWs);
  if (!key) return null;
  const cooled = reconcileCoolDown.get(readWs) || 0;
  if (Date.now() < cooled) return null;
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  try {
    const res = await fetch(`${base}/api/v2/emails?lead=${encodeURIComponent(lead)}&limit=50`, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" },
    });
    if (res.status === 429) { reconcileCoolDown.set(readWs, Date.now() + 20_000); return null; }
    if (!res.ok) return null;
    const d = await res.json() as { items?: Array<Record<string, unknown>> };
    return (d.items || []).map((m) => ({
      // A message from our own staff domain arrives as "received" (ue_type 2)
      // but it is a TEAM reply, not a prospect response (aron.klyne@westpeak.example
      // answering ross@libatubalodukuvu.example, 11 Dec).
      direction: Number(m.ue_type) === 2 && !isInternalSender(String(m.from_address_email || "")) ? "in" : "out",
      ts: String(m.timestamp_email || m.timestamp_created || ""),
      body: String(((m.body || {}) as { text?: string }).text || ""),
      from: String(m.from_address_email || ""),
      id: String(m.id || ""),
      eaccount: String(m.eaccount || ""),
    }));
  } catch {
    return null;
  }
}


/** The latest TEAM message in the thread after the prospect's reply, from the
 *  thread read we already have (no second Instantly call). A message from our
 *  own staff domain counts as outbound — see fetchThreadMsgs. */
export function latestTeamReply(msgs: ThreadMsg[], sinceIso: string): { ts: string; from: string; id: string; eaccount: string } | null {
  let best: { ts: string; from: string; id: string; eaccount: string } | null = null;
  for (const m of msgs) {
    if (m.direction === "in") continue;
    if (!m.ts || m.ts <= sinceIso) continue;
    if (!best || m.ts > best.ts) best = { ts: m.ts, from: m.from || "", id: m.id || "", eaccount: m.eaccount || "" };
  }
  return best;
}

/** Record a team reply that was made in INSTANTLY (not through Outbound Deck) so
 *  the row shows the sender and time and the SLA latency is the real reply.
 *  Idempotent: one sdr_sent_replies row per prospect reply. Never throws. */
async function recordTeamReply(
  env: Env,
  row: { id: number; workspace: string; email_id: string | null; eaccount: string | null },
  out: { ts: string; from: string; id: string; eaccount: string },
): Promise<void> {
  try {
    if (!row.email_id) return;
    const ex = await env.DB.prepare(
      "SELECT id FROM sdr_sent_replies WHERE reply_to_uuid = ? AND sent = 1 LIMIT 1",
    ).bind(row.email_id).first<{ id: number }>();
    if (ex) return;
    await env.DB.prepare(
      `INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, instantly_email_id, error, created_at, warnings)
       VALUES (?, ?, ?, ?, ?, 'instantly', 'instantly', 1, ?, NULL, ?, 'instantly_sync')`,
    ).bind(
      row.id, out.from || "instantly", row.workspace, row.email_id,
      out.eaccount || row.eaccount || null, out.id || null, out.ts,
    ).run();
  } catch (err) {
    console.warn(`sdr_team_reply_record_failed ${String(err).slice(0, 140)}`);
  }
}

/** Reconcile a batch of overdue rows against Instantly: a team reply after the
 *  prospect's message closes the row, whoever sent it. Bounded + cooled so the
 *  shared keys stay inside their rate limits. */
/** On-demand pass over the fresh window, used by the page's Refresh button.
 *  Bounded so a click never turns into a long crawl; reports what it did. */
export async function readResyncCursor(env: Env): Promise<{ after_id: number; updated_at: string } | null> {
  try {
    const r = await env.DB.prepare("SELECT after_id, updated_at FROM sdr_resync_cursor WHERE id = 1")
      .first<{ after_id: number; updated_at: string }>();
    return r ?? null;
  } catch { return null; }
}

export async function writeResyncCursor(env: Env, afterId: number): Promise<void> {
  try {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO sdr_resync_cursor (id, after_id, created_at, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET after_id = excluded.after_id, updated_at = excluded.updated_at`,
    ).bind(afterId, now, now).run();
  } catch { /* best effort */ }
}

export async function clearResyncCursor(env: Env): Promise<void> {
  try { await env.DB.prepare("DELETE FROM sdr_resync_cursor WHERE id = 1").run(); } catch { /* best effort */ }
}

export async function reconcileFreshNow(
  env: Env,
  limit = 60,
  afterId = Number.MAX_SAFE_INTEGER,
  scope: "fresh" | "all" = "fresh",
): Promise<{ checked: number; updated: number; failed: number; remaining: number; failed_leads: string[]; updated_leads: string[]; last_id: number }> {
  const now = new Date();
  const since = new Date(now.getTime() - FRESH_WINDOW_MS).toISOString();
  let checked = 0, updated = 0, failed = 0;
  const failed_leads: string[] = [];
  const updated_leads: string[] = [];
  let remaining = 0;
  let lastId = 0;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, workspace, lead_email, received_at, email_id, eaccount
         FROM sdr_reply_deadlines
        WHERE state IN ('open','overdue')
          AND LOWER(COALESCE(workspace,'')) NOT IN ('salescanyon','bryt')
          AND (? = 'all' OR received_at >= ?)
          AND id < ?
        ORDER BY received_at DESC LIMIT ?`,
    ).bind(scope, since, afterId, limit).all<{ id: number; workspace: string; lead_email: string; received_at: string; email_id: string | null; eaccount: string | null }>();
    let first = true;
    for (const r of rows.results) {
      // Space the reads out: a click must not burst Instantly into 429s (it did:
      // 30 of 43 reads failed before this pacing).
      if (!first) await new Promise((res) => setTimeout(res, 450));
      first = false;
      checked++;
      let msgs = await fetchThreadMsgs(env, r.workspace, r.lead_email);
      if (!msgs) {
        await new Promise((res) => setTimeout(res, 900));
        msgs = await fetchThreadMsgs(env, r.workspace, r.lead_email);
      }
      if (!msgs) { failed++; failed_leads.push(r.lead_email); continue; }
      if (meetingConfirmedInThread(msgs)) {
        await env.DB.prepare(
          "UPDATE sdr_reply_deadlines SET state='completed' WHERE id = ? AND state IN ('open','overdue','answered') AND state_manual = 0",
        ).bind(r.id).run();
        updated++; updated_leads.push(r.lead_email);
        continue;
      }
      const reply = latestTeamReply(msgs, r.received_at);
      if (!reply) continue;
      const up = await env.DB.prepare(
        `UPDATE sdr_reply_deadlines
            SET state='answered', answered_at = ?,
                latency_min = MAX(0, (julianday(?) - julianday(received_at)) * 1440)
          WHERE id = ? AND state IN ('open','overdue') AND state_manual = 0`,
      ).bind(reply.ts, reply.ts, r.id).run();
      if ((up.meta?.changes ?? 0) > 0) {
        await recordTeamReply(env, r, reply);
        updated++;
        updated_leads.push(r.lead_email);
      }
    }
    lastId = rows.results.length ? rows.results[rows.results.length - 1].id : 0;
    // how much of the fresh window is still unreconciled, for the progress line
    const left = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM sdr_reply_deadlines
        WHERE state IN ('open','overdue') AND (? = 'all' OR received_at >= ?) AND id < ?
          AND LOWER(COALESCE(workspace,'')) NOT IN ('salescanyon','bryt')`,
    ).bind(scope, since, rows.results.length ? rows.results[rows.results.length - 1].id : afterId).first<{ n: number }>();
    remaining = Number(left?.n || 0);
  } catch { /* report whatever was processed */ }
  return { checked, updated, failed, remaining, failed_leads, updated_leads, last_id: lastId };
}

export async function reconcileOverdue(env: Env, now = new Date()): Promise<void> {
  try {
    // Resume a Resync that parked its cursor because Instantly rate-limited it.
    const cur = await readResyncCursor(env);
    if (cur && cur.after_id > 0 && Date.now() - Date.parse(cur.updated_at || "") < 12 * 3600_000) {
      const r = await reconcileFreshNow(env, 30, cur.after_id, "all");
      if (r.remaining > 0 && r.last_id) await writeResyncCursor(env, r.last_id);
      else if (r.remaining === 0) await clearResyncCursor(env);
      console.log(`sdr_resync_resume ${JSON.stringify({ checked: r.checked, updated: r.updated, failed: r.failed, remaining: r.remaining })}`);
    }
    type Row = { id: number; workspace: string; lead_email: string; received_at: string; email_id: string | null; eaccount: string | null };
    const freshSince = new Date(now.getTime() - FRESH_WINDOW_MS).toISOString();
    const staleSince = new Date(now.getTime() - STALE_AFTER_DAYS * 86_400_000).toISOString();
    // 'open' rows are included: a team reply sent in Instantly before the SLA
    // deadline is a reply too and must not age into Overdue.
    const base = `SELECT id, workspace, lead_email, received_at, email_id, eaccount
                    FROM sdr_reply_deadlines
                   WHERE state IN ('open','overdue')
                     AND LOWER(COALESCE(workspace,'')) NOT IN ('salescanyon','bryt')
                     AND received_at >= ?`;
    // Fresh first (newest first so the very latest are always covered), then
    // the backlog rotating by least-recently-checked.
    // The fresh window ROTATES too: it used to take the 130 newest replies
    // by received_at every tick, so a reply inside the 72h window but below
    // that cut was never re-checked until it aged out into the backlog — 13
    // team replies sat Overdue because of it (23 Dec audit). Least-recently-
    // checked first, newest first within the never-checked group.
    // 1) HOT — the last 4h, checked every tick, newest first.
    const hotSince = new Date(now.getTime() - HOT_WINDOW_MS).toISOString();
    const hotRes = await env.DB.prepare(
      `${base} AND received_at >= ? ORDER BY received_at DESC LIMIT ?`)
      .bind(staleSince, hotSince, HOT_BATCH).all<Row>();
    // 2) the rest of the 72h window rotates by least-recently-checked.
    const freshRes = await env.DB.prepare(
      `${base} AND received_at >= ? AND received_at < ? ORDER BY CASE WHEN reconciled_at IS NULL THEN 0 ELSE 1 END, reconciled_at ASC, received_at DESC LIMIT ?`)
      .bind(staleSince, freshSince, hotSince, FRESH_BATCH).all<Row>();
    const backRes = await env.DB.prepare(
      `${base} AND received_at < ? ORDER BY CASE WHEN reconciled_at IS NULL THEN 0 ELSE 1 END,
              reconciled_at ASC, received_at DESC LIMIT ?`,
    ).bind(staleSince, freshSince, BACKLOG_BATCH).all<Row>();
    const seen = new Set<number>();
    const rows = { results: [...hotRes.results, ...freshRes.results, ...backRes.results].filter((r) => { if (seen.has(r.id)) return false; seen.add(r.id); return true; }) } as { results: Row[] };
    let closed = 0;
    for (const r of rows.results) {
      // Stamp the check so the next tick moves on to other rows.
      try {
        await env.DB.prepare("UPDATE sdr_reply_deadlines SET reconciled_at = ? WHERE id = ?")
          .bind(now.toISOString(), r.id).run();
      } catch { /* the stamp is bookkeeping only */ }
      // One read per row: it answers both "did we reply?" and "did the
      // prospect confirm a meeting?" — the sync must reach the same verdict
      // the page reaches when the conversation is opened.
      const msgs = await fetchThreadMsgs(env, r.workspace, r.lead_email);
      if (!msgs) continue;   // 429 / read failed — retry next tick, never guess
      if (meetingConfirmedInThread(msgs)) {
        await env.DB.prepare(
          "UPDATE sdr_reply_deadlines SET state='completed' WHERE id = ? AND state IN ('open','overdue','answered') AND state_manual = 0",
        ).bind(r.id).run();
        closed++;
        continue;
      }
      const reply = latestTeamReply(msgs, r.received_at);
      if (!reply) continue;
      const up = await env.DB.prepare(
        `UPDATE sdr_reply_deadlines
            SET state = 'answered', answered_at = ?,
                latency_min = MAX(0, (julianday(?) - julianday(received_at)) * 1440)
          WHERE id = ? AND state IN ('open','overdue') AND state_manual = 0`,
      ).bind(reply.ts, reply.ts, r.id).run();
      if ((up.meta?.changes ?? 0) > 0) {
        await recordTeamReply(env, r, reply);
        closed++;
      }
    }
    if (closed) console.log(`sdr_sla_reconcile ${JSON.stringify({ checked: rows.results.length, closed })}`);
  } catch (err) {
    console.warn(`sdr_sla_reconcile_failed ${String(err).slice(0, 160)}`);
  }
}
