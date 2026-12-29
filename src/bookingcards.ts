// Slack booking cards for the Calendly booking webhook (run af4b2396,
// TASK-004-004). Zapier posted these cards until 2026-10-27 and Rue's team
// reads them by eye, so the text must stay BYTE-IDENTICAL to Zapier's
// (spec §6.5, mockups B and F). bookingcards.test.ts pins every builder.
//
// Rules:
// - Line 2 is the route's card_label: OUTBOUND in all three company channels.
// - Card B (no deal) has NO "SDR :" line (Gate A Q3).
// - Every value from Calendly goes through slackEscape(), so a lead named
//   "<!channel>" can't ping a channel, mention someone or break a link.
// - A blank phone/website keeps Zapier's label and its trailing space.
// - Times are America/Los_Angeles, built from Intl parts. Never use the ICU
//   string: it puts U+202F before AM/PM.
// - The sink never throws. A whitespace-only secret counts as unset, and an
//   unset secret is "unconfigured", with no fallback to another channel.
//   Slack 403/404/410 is terminal for the card (GAP-CARD-403). Anything
//   else, timeouts included, is retryable.
// - Never log a webhook URL: the URL is the credential.
// Imports ./types only. No D1: the drain (bookingflow.ts) resolves the AE
// with AE_LOOKUP_SQL and passes the row in.

import {
  BOOKING_NODEAL_CHANNEL,
  BOOKING_NODEAL_SLACK_SECRET,
  CALENDLY_BOOKING_ROUTES,
  PIPEDRIVE_WEB_BASE,
  SLACK_FETCH_TIMEOUT_MS,
  type BookingRoute,
  type BookingSlackSecret,
  type Env,
} from "./types";

/** Longest free-text value on a card, in characters (spec §6.5). */
export const CARD_TEXT_MAX = 120;

/** Slack statuses that end the card for good (spec §6.5 + GAP-CARD-403). */
export const SLACK_TERMINAL_STATUSES: ReadonlySet<number> = new Set([403, 404, 410]);

/** Slack mrkdwn escaping (`&`, `<`, `>`). Newlines and other control
 *  characters become a space, the value is trimmed, then it is capped at
 *  CARD_TEXT_MAX characters BEFORE escaping, so an entity is never cut in
 *  half. null/undefined -> "". */
export function slackEscape(value: string | null | undefined): string {
  if (value == null) return "";
  const flat = String(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
  const capped = Array.from(flat).slice(0, CARD_TEXT_MAX).join("").trimEnd();
  return capped.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The bare hostname of a Website answer (scheme, `www.`, port and path
 *  stripped, lower case), or null when it isn't a domain. */
export function websiteHost(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return null;
  const host = s
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .split(/[/?#]/, 1)[0]
    .replace(/:\d+$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  return host.length <= 253 && HOST_RE.test(host) ? host : null;
}

/** Website answer -> `<http://host|host>`. Junk ("n/a", the agent's "Not
 *  provided (booked by our team from your email)") is printed as escaped
 *  text and never as a link. Empty -> "". */
export function websiteLink(raw: string | null | undefined): string {
  const host = websiteHost(raw);
  return host ? `<http://${host}|${host}>` : slackEscape(raw);
}

const EMAIL_RE = /^[^\s<>|&@]+@[^\s<>|&@]+\.[^\s<>|&@]+$/;

/** `<mailto:e|e>`. Something that isn't a plain address is printed as
 *  escaped text, so it can't break out of the link. Empty -> "". */
export function emailLink(raw: string | null | undefined): string {
  const e = (raw ?? "").trim();
  if (!e) return "";
  return e.length <= 254 && EMAIL_RE.test(e) ? `<mailto:${e}|${e}>` : slackEscape(e);
}

/** Pipedrive web-app deal URL (never PIPEDRIVE_API_BASE). */
export function dealUrl(dealId: number): string {
  return `${PIPEDRIVE_WEB_BASE}/deal/${dealId}`;
}

const isDealId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** The AE as the drain resolved it. */
export interface CardAe {
  /** Calendly host email (event_memberships[0]), or null when there is none. */
  host_email: string | null;
  /** The ACTIVE roster row the host resolved to through AE_LOOKUP_SQL
   *  (alias-aware), or null: not on the roster, or `active = 0`. */
  roster: { email: string; slack_user_id: string | null } | null;
}

/** Spec §5.3 AE resolution. Bind the host email as ?1. Both email columns
 *  are COLLATE NOCASE. Exported so the drain and the tests share one copy. */
export const AE_LOOKUP_SQL =
  `SELECT u.email, u.pipedrive_user_id, u.slack_user_id FROM sdr_pipedrive_users u
    WHERE u.active = 1
      AND u.email = COALESCE((SELECT email FROM sdr_ae_email_aliases WHERE alias_email = ?1), ?1)`;

const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{2,20}$/;

/** Spec §6.5 AE rules: a roster hit with a Slack id gives `<@U…>`. A roster
 *  hit without one gives the AE email's local part. Unknown gives
 *  `unknown (<host>)` and no host gives `unknown`. A malformed Slack id is
 *  treated as missing, so a mention is never broken. */
export function aeMention(ae: CardAe): string {
  if (ae.roster) {
    const id = (ae.roster.slack_user_id ?? "").trim();
    if (SLACK_USER_ID_RE.test(id)) return `<@${id}>`;
    const local = slackEscape(ae.roster.email.split("@")[0]);
    if (local) return local;
  }
  const host = slackEscape(ae.host_email);
  return host ? `unknown (${host})` : "unknown";
}

const PT_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** `Thu Nov 5, 9:00 AM PT` (America/Los_Angeles, DST-aware). Unparsable -> "". */
export function ptCardTime(iso: string | null | undefined): string {
  const ms = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return "";
  const p: Record<string, string> = {};
  for (const part of PT_PARTS.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} ${(p.dayPeriod ?? "").toUpperCase()} PT`;
}

/** The lead as Calendly sent it (sdr_booking_events columns). */
export interface CardLead {
  name: string | null;
  email: string | null;
  phone?: string | null;
  website?: string | null;
}

export interface BookedCardInput { route: BookingRoute; deal_id: number; lead: CardLead; ae: CardAe }

/** Card A: booked with a matched deal, posted to the company channel. */
export function bookedCard(c: BookedCardInput): string {
  return [
    "New calendly event was created",
    c.route.card_label,
    `Deal: ${isDealId(c.deal_id) ? `<${dealUrl(c.deal_id)}>` : ""}`,
    `Lead: ${slackEscape(c.lead.name)}`,
    `Email: ${emailLink(c.lead.email)}`,
    `Phone Number : ${slackEscape(c.lead.phone)}`,
    `Website: ${websiteLink(c.lead.website)}`,
    `AE: ${aeMention(c.ae)}`,
  ].join("\n");
}

export interface NoDealCardInput {
  /** The company the booking came from. Its label goes on the Deal line. */
  route: BookingRoute;
  lead: CardLead;
  ae: CardAe;
  /** Ambiguous domain match: every candidate, each listed as a link. */
  candidate_deal_ids?: readonly number[] | null;
}

/** The Deal line of Card B. */
function noDealLine(route: BookingRoute, candidates: readonly number[] | null | undefined): string {
  const ids = [...new Set((candidates ?? []).filter(isDealId))];
  if (ids.length === 0) return `none found in ${route.label}`;
  const links = ids.map((id) => `<${dealUrl(id)}|${id}>`).join(", ");
  return `${ids.length} open deal${ids.length === 1 ? " matches" : "s match"} — ${links}`;
}

/** Card B: Zapier's "Attention" card for #sdr-client-demo-booking. There is
 *  no "SDR :" line (Gate A Q3). Its Website label has a space before the
 *  colon, unlike Card A, because Zapier's template did. */
export function noDealCard(c: NoDealCardInput): string {
  return [
    ":alert: Attention :alert:",
    "New booked event from outbound calendar. No email thread linked to this lead. Please identify.",
    "",
    c.route.card_label,
    `Deal: ${noDealLine(c.route, c.candidate_deal_ids)}`,
    `Lead: ${slackEscape(c.lead.name)}`,
    `Email: ${emailLink(c.lead.email)}`,
    `Phone Number : ${slackEscape(c.lead.phone)}`,
    `Website : ${websiteLink(c.lead.website)}`,
    `AE: ${aeMention(c.ae)}`,
  ].join("\n");
}

export interface CancelledCardInput {
  route: BookingRoute;
  /** null when the cancelled booking never matched a deal. */
  deal_id: number | null;
  lead: CardLead;
  ae: CardAe;
  /** The cancelled meeting's start (UTC ISO). */
  start_time: string | null;
  canceled_by?: string | null;
  canceler_type?: string | null;
  cancel_reason?: string | null;
  /** The cancel half of a reschedule: other title, no Cancelled-by line. */
  rescheduled?: boolean;
}

function cancelledBy(c: CancelledCardInput): string {
  const who = slackEscape(c.canceled_by) || "unknown";
  const type = slackEscape(c.canceler_type);
  const reason = slackEscape(c.cancel_reason);
  return `${who}${type ? ` (${type})` : ""}${reason ? ` — "${reason}"` : ""}`;
}

/** Card C: cancelled (or rescheduled). It goes to the channel the booking
 *  card went to. */
export function cancelledCard(c: CancelledCardInput): string {
  const lines = [
    c.rescheduled ? "Demo rescheduled — new booking card follows" : "Demo cancelled",
    c.route.card_label,
    `Deal: ${isDealId(c.deal_id) ? `<${dealUrl(c.deal_id)}>` : `none found in ${c.route.label}`}`,
    `Lead: ${slackEscape(c.lead.name)}`,
    `Email: ${emailLink(c.lead.email)}`,
    `Demo was: ${ptCardTime(c.start_time)}`,
  ];
  if (!c.rescheduled) lines.push(`Cancelled by: ${cancelledBy(c)}`);
  lines.push(`AE: ${aeMention(c.ae)}`);
  return lines.join("\n");
}

// ── Sink ──────────────────────────────────────────────────────────────────

/** Where a card goes: a Slack channel and the Env secret holding its
 *  incoming-webhook URL. */
export interface CardTarget { channel: string; secret: BookingSlackSecret }

/** Pass the route for Cards A and C, or null for Card B (no deal). */
export function cardTarget(route: BookingRoute | null): CardTarget {
  return route
    ? { channel: route.channel, secret: route.slack_secret }
    : { channel: BOOKING_NODEAL_CHANNEL, secret: BOOKING_NODEAL_SLACK_SECRET };
}

/** Card C goes where the booking card went (the stored slack_channel). An
 *  unknown channel id -> null. */
export function cardTargetForChannel(channel: string | null | undefined): CardTarget | null {
  if (channel === BOOKING_NODEAL_CHANNEL) return cardTarget(null);
  const route = Object.values(CALENDLY_BOOKING_ROUTES).find((r) => r.channel === channel);
  return route ? cardTarget(route) : null;
}

/** The incoming-webhook URL for that secret. Unset, empty or whitespace-only
 *  -> null (CARD-GAP-4). There is no fallback to another secret. */
export function slackUrlFor(env: Env, secret: BookingSlackSecret): string | null {
  const v = env[secret];
  const url = typeof v === "string" ? v.trim() : "";
  return url || null;
}

export interface SlackPostResult {
  ok: boolean;
  /** HTTP status. 0 = network error or timeout. */
  status: number;
  /** Terminal for the card (403/404/410): do not retry. */
  dead: boolean;
  /** Short, URL-free reason for last_error. */
  detail: string;
}

/** POST `{"text": text}` to an incoming webhook. Never throws. Has a
 *  SLACK_FETCH_TIMEOUT_MS deadline. The URL is never part of `detail`. */
export async function postSlackCard(url: string, text: string): Promise<SlackPostResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(SLACK_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    const detail = name === "TimeoutError"
      ? `slack_timeout: no answer in ${SLACK_FETCH_TIMEOUT_MS / 1000}s`
      : `slack_network: ${name}`;
    return { ok: false, status: 0, dead: false, detail };
  }
  let body = "";
  try {
    body = (await res.text()).slice(0, 200);
  } catch {
    // An unreadable body doesn't change the outcome. The status decides.
  }
  if (res.ok) return { ok: true, status: res.status, dead: false, detail: "posted" };
  const dead = SLACK_TERMINAL_STATUSES.has(res.status);
  const reason = body.replace(/https?:\/\/\S*/gi, "[url]").replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 80);
  return {
    ok: false,
    status: res.status,
    dead,
    detail: `slack_${res.status}${reason ? `: ${reason}` : ""}${dead ? " (terminal)" : ""}`,
  };
}

/** What the drain does with the card step:
 *  - posted: set slack_posted_at, never post again.
 *  - unconfigured: warning slack_unconfigured. The booking still completes
 *    and the card is never back-posted.
 *  - failed_terminal: warning slack_dead_webhook, card step done. The
 *    booking still completes.
 *  - retry: the row goes back on the ladder. Pipedrive steps are not redone. */
export type CardOutcome = "posted" | "unconfigured" | "failed_terminal" | "retry";

export interface CardSendResult {
  channel: string;
  outcome: CardOutcome;
  /** For sdr_booking_events.slack_result: posted | unconfigured | failed_<status>. */
  slack_result: string;
  status: number;
  detail: string;
}

/** Post one card to its target's channel. Never throws. A missing secret
 *  makes no request. Logs the channel and outcome under `sdr_booking_card`,
 *  never the URL. */
export async function sendBookingCard(env: Env, target: CardTarget, text: string): Promise<CardSendResult> {
  const { channel, secret } = target;
  const url = slackUrlFor(env, secret);
  if (!url) {
    console.warn(`sdr_booking_card ${JSON.stringify({ channel, outcome: "unconfigured", secret })}`);
    return { channel, outcome: "unconfigured", slack_result: "unconfigured", status: 0, detail: `slack_unconfigured: ${secret} is not set` };
  }
  const r = await postSlackCard(url, text);
  if (r.ok) return { channel, outcome: "posted", slack_result: "posted", status: r.status, detail: r.detail };
  const outcome: CardOutcome = r.dead ? "failed_terminal" : "retry";
  console.warn(`sdr_booking_card ${JSON.stringify({ channel, outcome, status: r.status })}`);
  return { channel, outcome, slack_result: `failed_${r.status}`, status: r.status, detail: r.detail };
}
