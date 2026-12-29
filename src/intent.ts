// The intent classifier and the note cutters: which Adam Stone notes are
// inbound replies, what the prospect actually wrote, and what to call it
// (TASK-004-002 / TASK-004-003).
//
// ── WHY THIS IS ITS OWN MODULE ──────────────────────────────────────────────
//
// Every Adam Stone note is HTML written by a bot, and the prospect's words
// sit under a quoted thread and a signature. The audit flags intents on
// those words and the SLA page tags every note; if each kept its own
// regexes the two would drift apart. Every regex lives here and nowhere
// else, measured once against the 7,000-note sample (spec 9.4) and frozen by
// the fixture regression (INTENT-U-016).
//
// ── THREE RULES ─────────────────────────────────────────────────────────────
//
//   1. PURE. Imports only ./types: no D1, no fetch, no Date. acnotes.ts runs
//      this per note inside a page batch, so a throw here loses the page.
//   2. CUT BEFORE YOU CLASSIFY, IN SPEC 9.2 ORDER. The naive classifier on
//      the sample flagged 292 availability replies, nearly all from quoted
//      "On Fri, Sep 18 ... wrote:" headers and signature phone numbers.
//      HTML quote cut -> strip -> text quote cut -> signature cut; classify
//      on `core`, store `full` as the verbatim. When the cut leaves nothing
//      the reply was bottom-posted: what follows the last ">" mark is used.
//   3. NOTHING HERE THROWS ON EMPTY. "" and "<div></div>" are OTHER with an
//      empty verbatim (INTENT-U-011); the indexer stores them like any note.

import type { Intent, SdrLaneCampaignRule } from "./types";

/** The verbatim stored on an audit row: the first 300 characters of the
 *  cleaned reply (spec 9.2). */
export const VERBATIM_CHARS = 300;
/** Default length of a note head stored on sdr_ac_notes. */
export const HEAD_CHARS = 160;
/** The Campaign: line is stored at most this long. */
export const CAMPAIGN_CHARS = 120;

export interface ReplyBody {
  /** The prospect's email with the quoted thread cut, whitespace collapsed
   *  to single spaces (one line). */
  full: string;
  /** `full` with the signature cut as well; what the classifier reads. */
  core: string;
}

export interface IntentResult {
  intent: Intent;
  /** The phrase or rule that decided it: the prospect's words for a
   *  PHONE_REQUEST / AVAILABILITY, the guard that produced an OTHER, else
   *  null. */
  reason: string | null;
  verbatim: string;
}

export interface NoteTags {
  inbound: 0 | 1;
  reply: 0 | 1;
  cap: 0 | 1;
}

export type CampaignRule = Pick<SdrLaneCampaignRule, "prefix" | "lane">;

// ── HTML ────────────────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return NAMED_ENTITIES[e.toLowerCase()] ?? m;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

/** Tags out, `<br>` and closing block tags to newlines, entities decoded,
 *  NBSP and narrow NBSP to a plain space, zero-width characters dropped.
 *  Every other function here starts from this. */
export function stripHtml(html: string): string {
  const text = html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|table|pre)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[  ]/g, " ")
    .replace(/[​-‍﻿]/g, "");
}

/** Spec 9.1: the stripped head starts with the Instantly banner, leading
 *  emoji tolerated, case-insensitive. "R23 RP5 - Prospect reply detected" is
 *  an inbound for the SLA tags but not an *initial* inbound. */
const INITIAL_RE = /^\s*(?:[^\w\s]+\s*)?Initial inbound reply from Instantly campaign/i;

export function isInitialInbound(html: string): boolean {
  return INITIAL_RE.test(stripHtml(html).slice(0, 300));
}

/** Step 5 of spec 9.2: runs of whitespace (newlines included) become one
 *  space, so `full`, `core` and every head read as a single line. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Index of the earliest match of any pattern, or the text length. */
function earliestCut(text: string, patterns: readonly RegExp[]): number {
  let at = text.length;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && m.index < at) at = m.index;
  }
  return at;
}

// ── THE PROSPECT'S OWN WORDS (spec 9.2) ─────────────────────────────────────

/** Step 1: everything after the bot's "Reply body:" label. Content without
 *  the label (plain text, a test string) is taken whole. */
const REPLY_BODY_RE = /Reply body:\s*(?:<\/b>)?\s*([\s\S]*)$/;

/** Step 2: mail clients wrap the quoted thread in one of these. */
const HTML_QUOTE_RE =
  /<div\b[^>]*\bclass=["']?gmail_quote|<blockquote\b|<hr\b|<div\b[^>]*\bclass=["']?moz-cite-prefix|<div\b[^>]*\bid=["']?divRplyFwdMsg|<div\b[^>]*\bid=["']?appendonsend|<\w+\b[^>]*\bclass=["']?yahoo_quoted|<\w+\b[^>]*\bclass=["']?protonmail_quote/i;

/** The token after "On" must look like a date (weekday, month, numeric day
 *  or year) so prose such as "On Monday" survives unless a "wrote:" follows. */
const DATEISH = String.raw`(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?,?\s|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?,?\s|\d{1,2}(?:[./-]\d|\s+[A-Za-z]{3})|20\d\d\b)`;
/** Closed with a lookahead, not `\b`: JS `\w` is ASCII, so `\b` never
 *  matches after the "ó" of "escribió:" or the "ł" of "napisał:". */
const WROTE = String.raw`(?:wrote|a écrit|schrieb|skrev|escribió|ha scritto|napisał)`;

/** Step 4: the text-level quote cut. The body is truncated at the EARLIEST
 *  match of any of these. Case-insensitive where a mail client would vary,
 *  multiline where the header is a line of its own, anywhere where the
 *  sample shows it inline (the bot flattens some bodies to one line). */
const TEXT_CUTS: readonly RegExp[] = [
  // "On Fri, Sep 18, 2026 at 8:21 AM X <x@y> wrote:" and its localisations.
  new RegExp(String.raw`(?:^|[\s>])On\s+${DATEISH}[\s\S]{0,250}?\b${WROTE}(?!\w)`, "im"),
  // Apple Mail flattened: "... 555-0100 > On Sep 19, 2026, at 12:54 PM, X wrote:"
  /(?:^|\s)>\s*On\s/m,
  // Any quoted line.
  /^[ \t]*>/m,
  // Outlook and friends, on their own line or inline after a dash run.
  /(?:^|-{2,}\s*)(?:Original Message|Messaggio originale|Mensaje original|Replied Message|回复的原邮件|回复的邮件信息|Forwarded message|Původní e.mail)/im,
  // Header lines.
  /^(?:From|De|Da|Von|Od|发件人)\s?[:：]/m,
  /^(?:Sent|Date|Envoyé|Datum|Enviado|Data)\s?:[^\n]*\b20\d\d\b/m,
  // "Il 18/09/2026 13:07, X ha scritto:", "Am 18.09.26 um 22:10 schrieb X:",
  // "El 18 sept 2026, a las 14:24, X escribió:", "Le 18/09/2026, X a écrit :".
  new RegExp(String.raw`\b(?:Il|Le|Am|Den|El)\s+\d{1,2}[^\n]{0,160}?\b${WROTE}(?!\w)`),
  // Scandinavian: "18. sep. 2026 kl. 13:27 skrev X".
  /\b\d{1,2}\.\s*[a-zæøå]+\.?\s*\d{4}\s+kl\./i,
  // Mobile boilerplate, anywhere.
  /Sent from my|Sent from Proton|Sent from Outlook|Get Outlook for|Get BlueMail|Sent with Hostinger|Sent via the|Obtener Outlook|Enviado desde|Wysłane z/,
];

/** Steps 2 to 4 on the labelled body: the HTML cut needs the raw markup, the
 *  text cut needs the stripped lines, so both live here. Returns stripped,
 *  cut, NOT collapsed text: line starts still matter to the signature cut. */
export function stripQuotedThread(html: string): string {
  const htmlCut = html.slice(0, earliestCut(html, [HTML_QUOTE_RE]));
  const text = stripHtml(htmlCut);
  const cut = text.slice(0, earliestCut(text, TEXT_CUTS));
  return cut.trim() ? cut : bottomPosted(text);
}

/** A whole quoted line, and a ">" mark in bot-flattened one-line text. */
const QUOTED_LINE_RE = /^[ \t]*>.*$/gm;
const QUOTE_MARK_RE = /(?:^|\s)>/g;

/** Bottom-posted replies (22 of 673 initial inbounds in the sample): the
 *  prospect wrote UNDER the quoted thread, so the cut above leaves nothing
 *  and a "this is my number ..." (deal 800972) would be lost. Only then,
 *  take what follows the LAST ">" mark: "> Thanks, > Daniel What is the
 *  cost for your services". The tail of the last quoted line (the bot's
 *  sign-off or P.S.) leaks into the verbatim; it never carries an intent
 *  phrase, and the alternative is an empty verbatim. Quoted text without
 *  ">" marks (Outlook, forwarded mail) is NOT recovered: that would hand
 *  the bot's own "quick chat this week" to the classifier. */
function bottomPosted(text: string): string {
  const body = text.trim();
  // Multi-line text: everything after the last quoted LINE (its remainder
  // is the SDR's). Flattened text: everything after the last mark.
  const re = body.includes("\n") ? QUOTED_LINE_RE : QUOTE_MARK_RE;
  let last = -1;
  re.lastIndex = 0;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) last = m.index + m[0].length;
  if (last < 0) return "";
  const tail = body.slice(last);
  return tail.slice(0, earliestCut(tail, TEXT_CUTS));
}

/** Step 6: a sign-off opens a line or follows sentence punctuation. The
 *  comma-or-bang forms ("Thanks,", "Thanks!") are what keeps "Thanks for
 *  reaching out" in the core; "--" is the RFC signature delimiter line. */
const SIGNOFF_RE =
  /(?<=^[ \t]*|[.!?]\s+)(?:(?:Best regards|Kind regards|Warm regards|Regards|Sincerely|Cordialement|Saludos|Mit freundlichen|Mvh)\b|(?:Thanks|Thank you|Cheers|Best)[,!])|^--[ \t]*$/im;

/** A bare sign-off word counts only when a capitalised two-word name follows
 *  it on the same line ("Thanks Epolug Ufanoguta"), never a stop word
 *  ("Thanks So Much", "Thanks You Two"). */
const SIGNOFF_NAME_RE =
  /(?<=^[ \t]*|[.!?]\s+)(?:[Tt]hanks|[Tt]hank you|[Cc]heers|[Rr]egards|[Bb]est)[ \t]+(?!(?:For|You|So|Again|To|And|A|In|All|Very|Much|But)\b)[A-Z][a-z'’-]+[ \t]+[A-Z][A-Za-z'’-]+/m;

/** Line-aware: give it the uncollapsed text from stripQuotedThread(). On a
 *  single-line string only the after-punctuation forms can fire. */
export function stripSignature(text: string): string {
  return text.slice(0, earliestCut(text, [SIGNOFF_RE, SIGNOFF_NAME_RE])).trim();
}

/** Spec 9.2 end to end. `html` is the note content as Pipedrive stores it;
 *  a body without the "Reply body:" label is taken whole. */
export function extractReplyBody(html: string): ReplyBody {
  const m = REPLY_BODY_RE.exec(html);
  const cut = stripQuotedThread(m ? m[1] : html);
  return { full: collapse(cut), core: collapse(stripSignature(cut)) };
}

/** extractReplyBody(html).full BEFORE the whitespace collapse: the same
 *  quoted-thread cut and no signature cut (decisions F1), line breaks kept.
 *  detectSpamReport() reads this so a line break can end its phrase (QA fix
 *  batch 1); collapsing it gives back `.full`. */
export function extractReplyLines(html: string): string {
  const m = REPLY_BODY_RE.exec(html);
  return stripQuotedThread(m ? m[1] : html).trim();
}

/** The first `n` CODE POINTS of `s` (AUD-INTENT-U-012). "Characters" here
 *  means code points, not UTF-16 units: a cut inside a surrogate pair would
 *  leave a lone high surrogate that D1 and the Pipedrive note body re-encode
 *  as U+FFFD. The result may therefore be up to 2n UTF-16 units long for
 *  astral-only text; for BMP text it is exactly `s.slice(0, n)`. O(n) in the
 *  limit, not in the string: the indexer runs this per note of a page. An
 *  unpaired surrogate counts as one unit and is never duplicated. */
function sliceCodePoints(s: string, n: number): string {
  if (s.length <= n) return s;
  let i = 0;
  for (let count = 0; count < n && i < s.length; count++) {
    const hi = s.charCodeAt(i);
    const paired = hi >= 0xd800 && hi <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
    i += paired ? 2 : 1;
  }
  return s.slice(0, i);
}

/** What the audit row stores: the first 300 code points of `full`. */
export function verbatimOf(full: string): string {
  return sliceCodePoints(full, VERBATIM_CHARS);
}

/** A single-line head of any text (already stripped or not). */
export function headOf(text: string, n = HEAD_CHARS): string {
  return sliceCodePoints(collapse(text), n);
}

// ── CLASSIFICATION (spec 9.3) ────────────────────────────────────────────────

/** The classifier reads at most this much of the reply. */
export const CLASSIFY_CHARS = 500;
/** Rule 3: the reply must be this short and the number this early. */
const BARE_NUMBER_MAX_CORE = 120;
const BARE_NUMBER_WINDOW = 220;
const SIGNATURE_BEFORE_CHARS = 80;
const SIGNATURE_AFTER_CHARS = 60;

/** Reasons for the rules that are not a quoted phrase. */
export const REASON_BARE_NUMBER = "bare number in a short reply";
export const REASON_NEGATION = "negation guard";
export const REASON_DEFERRAL = "deferral guard";
export const REASON_ACCEPT_PHONE = "positive reply with a phone number";
export const REASON_ACCEPT_CHAT = "positive reply inviting a chat";

/** The earliest match of any pattern, as written in the text; ties go to
 *  the earlier pattern. The reason is what a reviewer reads on the audit
 *  row, so it is the prospect's phrase, not a pattern name. */
function earliestPhrase(text: string, patterns: readonly RegExp[]): string | null {
  let best: RegExpExecArray | null = null;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && (best === null || m.index < best.index)) best = m;
  }
  return best ? collapse(best[0]) : null;
}

/** Rule 1: a negation within 40 characters before a call word suppresses
 *  rules 2 and 3 ("I'm not available for a call", "before scheduling a
 *  call, could you share"). Availability is still evaluated. */
const NEGATION_RE =
  /(?:\b(?:not|no|never|rather not|instead of|before (?:scheduling|booking|setting up|we)|without)\b|n't\b)[^.!?\n]{0,40}\b(?:call|phone|chat on the phone|jump on)/i;

/** Rule 2: the call-intent phrases of spec 9.3 row 2, in its order. The
 *  optional "please" is left out of "call me" so "Please call me" reports
 *  the phrase the spec's review table names (deal 800790). */
const CALL_INTENT_RES: readonly RegExp[] = [
  /\bcall me\b/i,
  /\bgive (?:me|us) a (?:quick )?(?:call|ring|buzz|shout)\b/i,
  /\b(?:you )?can (?:call|ring|phone|reach) (?:me|us)\b/i,
  /\bfeel free to (?:call|ring)\b/i,
  /\b(?:call|ring|phone) (?:me|us|the office)\b/i,
  /\breach (?:me|us) (?:at|on|directly)\b/i,
  /\b(?:my|our) (?:cell|mobile|phone|direct|whatsapp|contact)(?: number)? is\b/i,
  /\b(?:here'?s|this is) my (?:number|cell|mobile)\b/i,
  /\b(?:text|whatsapp|message) (?:me|us)\b/i,
  /\bphone call\b/i,
  /\b(?:prefer|happy|open) to (?:a )?(?:quick )?(?:phone )?call\b/i,
  /\b(?:talk|speak|chat) (?:on|over|by) (?:the )?phone\b/i,
  /\bi can call you\b/i,
  /\bplease share your (?:phone )?number\b/i,
  /\b(?:my )?number (?:is|below)\b/i,
  /\bcontact (?:me|us) (?:at|on|via|by) (?:whatsapp|phone|\+?\d)/i,
  /\bwhatsapp (?:me|us)\b/i,
  /\b(?:on|via|by) whatsapp\b/i,
  /\b(?:add|find) (?:me|us)\b[^.!?\n]{0,30}\bwhatsapp\b/i,
  /\bgood (?:contact )?number to reach you\b/i,
  /\bwhat'?s (?:a|your) (?:good|best) (?:contact )?(?:number|phone)\b/i,
  /\b(?:give|share|send) (?:(?:me|us) )?(?:your|ur) (?:(?:phone|whatsapp|contact) )?(?:number|info)\b/i,
  /\b(?:your|ur) (?:whatsapp|phone|cell|mobile)(?: number)?\b/i,
  /\bdetails below\b/i,
  // 2026-10-15 (Rue, deal 801752): "Let me call you in the morning. Email me your number."
  /\b(?:let me|i'?ll|i will|i can|i'?d like to|i want to) (?:give you a )?(?:call|ring|phone) (?:you|u)\b/i,
  /\b(?:email|e-mail|text|send|dm) (?:me|us) (?:your|ur) (?:(?:phone|cell|mobile|direct|contact) )?(?:number|#|no\.?)(?:\s|$|[.!?,])/i,
  /\bwhat'?s your (?:(?:phone|cell|mobile|direct) )?(?:number|#)\b/i,
];

/** Rule 3: a phone-shaped number is nine to fifteen digits with the usual
 *  separators. Dates and timestamps ("2026-09-18 08") fail the shape check,
 *  prices and times break on "," and ":". */
const NUMBER_RE = /(?:\+|00)?\(?\d[\d\s().-]{6,22}\d/g;
const DATE_SHAPED_RE = /^(?:20\d\d[-./]|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})/;
/** Signature context in the 80 characters before the number: a title, a
 *  company suffix, a site, an address, a labelled "Tel:" line or a "|"
 *  separator (spec 9.3 row 3). "mob:" and "phone" are deliberately NOT
 *  here: "you can call for a chat on mob: 0797..." is a request (deal
 *  800504), while a signature's "M: +44 ..." is caught by the one-letter
 *  labels, which are upper-case only. */
const SIGNATURE_BEFORE_RE =
  /\b(?:Director|Manager|CEO|CFO|COO|CTO|CMO|Founder|Owner|President|Partner|LLC|Inc|Ltd|GmbH|Corp|Fax)\b|\b(?:Office|Tel|Cell)\s?:|www\.|@|\.com|\.net|\.org|\.ca\b|\.co\b|\|/i;
const SIGNATURE_LABEL_RE = /\b[MTPDO]:/;
/** ... and in the 60 after it. */
const SIGNATURE_AFTER_RE = /www\.|@|\.com|http|fax|office/i;

function looksLikePhone(s: string): boolean {
  const digits = s.replace(/\D/g, "").length;
  return digits >= 9 && digits <= 15 && !DATE_SHAPED_RE.test(s);
}

/** Rule 3 end to end on the head: the reply is short, the number sits in
 *  the first 220 characters, and neither side of it reads like a
 *  signature block. "Yes. A. P. +44 7555 010203" passes; "ok J. D.
 *  Managing Director Acme 555-0100 j@acme.com" does not. */
function bareNumber(head: string): string | null {
  if (head.length > BARE_NUMBER_MAX_CORE) return null;
  const window = head.slice(0, BARE_NUMBER_WINDOW);
  NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_RE.exec(window)) !== null) {
    if (!looksLikePhone(m[0])) continue;
    const end = m.index + m[0].length;
    const before = window.slice(Math.max(0, m.index - SIGNATURE_BEFORE_CHARS), m.index);
    const after = window.slice(end, end + SIGNATURE_AFTER_CHARS);
    const signature = SIGNATURE_BEFORE_RE.test(before) || SIGNATURE_LABEL_RE.test(before) || SIGNATURE_AFTER_RE.test(after);
    if (!signature) return REASON_BARE_NUMBER;
  }
  return null;
}

const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;

/** Rule 4: a postponement is OTHER even when a day or a month follows
 *  ("I will contact you if we need such a service later", "get back to
 *  you next week", "this week hasn't been good"). */
const DEFERRAL_RE = new RegExp(
  String.raw`\b(?:get back(?: to you)?|follow up|revert|circle back|contact you|reach out|try (?:me|again)|check back|ping me|touch base|come back to you|will (?:let you know|advise))\b[^.!?\n]{0,30}\b(?:next|in a|later|after|in \d|${MONTH}|months?|weeks?|q[1-4]|20\d\d)\b|\b(?:this|next) week (?:hasn'?t|has not|isn'?t|is not|won'?t|doesn'?t)\b`,
  "i",
);

/** Rule 5 vocabulary. Full day names first so the alternation reports
 *  "Monday", not "Mon". */
const WEEKDAY = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|weds?|thurs?|thu|fri|sat|sun)s?`;
/** "4:00pm", "10 am", "14h", "1100 hrs", "9 a.m.". */
const TIME = String.raw`(?:\d{1,2}(?::\d\d)?\s?(?:(?:am|pm|hrs|uhr|h|o'clock)\b|[ap]\.m\.)|\d{4}\s?hrs\b)`;
const WHEN_WORDS = String.raw`(?:works?|good|free|available|chat|talk|call|meet|demo)`;

function avail(source: string): RegExp {
  return new RegExp(source, "i");
}

/** Rule 5: the availability patterns of spec 9.3 row 5. Earliest match in
 *  the text wins, so "schedule meeting on Tuesday next week" reports the
 *  schedule phrase and "15 minutes on Monday at 4:00pm" reports "on
 *  Monday" (spec 9.4). */
const AVAILABILITY_RES: readonly RegExp[] = [
  avail(String.raw`\b(?:schedule|book|set up|arrange|plan)\b[^.!?\n]{0,30}?\b(?:for|on|around) (?:${WEEKDAY}\b|tomorrow|next|this|${TIME})`),
  avail(String.raw`\blet'?s (?:do|say|meet|talk|chat|speak) (?:(?:on|at|around) )?(?:${WEEKDAY}\b|\d|tomorrow|next|this)`),
  avail(String.raw`\b(?:this|next|on|every|any|coming) ${WEEKDAY}\b`),
  avail(String.raw`\b${WEEKDAY}\s*\?`),
  avail(String.raw`\b${WEEKDAY} (?:morning|afternoon|evening)s?\b`),
  avail(String.raw`\b${WEEKDAY} (?:at|after|before|or|and)\b`),
  avail(String.raw`\b${WEEKDAY} \d`),
  avail(String.raw`\b(?:${WEEKDAY}|tomorrow) (?:works|is (?:good|fine|ok|best)|would)\b`),
  avail(String.raw`\btomorrow\b`),
  avail(String.raw`\bnext week\b`),
  avail(String.raw`\b(?:this|next|following) week\b[^.!?\n]{0,40}\b${WHEN_WORDS}\b`),
  avail(String.raw`\b${WHEN_WORDS}\b[^.!?\n]{0,40}\b(?:this|next|following) week\b`),
  avail(String.raw`\bend of (?:this|next) week\b`),
  avail(String.raw`\b(?:i'?m|i am|we'?re|we are|i will be|i'?ll be) (?:free|available|around|in the office)\b`),
  avail(String.raw`\b(?:am|are) you (?:free|available) (?:on|at|after|tomorrow|next|this|tonight|later)\b`),
  avail(String.raw`\bavailab(?:le|ility) (?:on|at|after|before|from|tomorrow|next|this|between|any|most|weekdays?|for \d|${WEEKDAY}\b)`),
  avail(String.raw`\b(?:my|our|your) availability\b`),
  avail(String.raw`\b(?:what|which|when|a) (?:time|day|date)s? (?:works?|suits?|would (?:work|suit)|is (?:good|best|convenient))\b`),
  avail(String.raw`\bwhat'?s (?:a|the|your) (?:good|best|convenient) (?:time|day)\b`),
  avail(String.raw`\bwhen (?:would|will|is) (?:be )?(?:good|best|convenient)\b`),
  avail(String.raw`\bwhen can we (?:discuss|talk|chat|speak|meet|connect)\b`),
  avail(String.raw`\bwhen (?:are|would|will) you (?:be )?(?:free|available)\b`),
  avail(String.raw`\blet me know when (?:you|works|is)\b`),
  avail(String.raw`\bsend (?:(?:me|us|over) )?(?:your|some|a few|a couple of|available|the) (?:slots|times|time slots|availability|calendar)\b`),
  avail(String.raw`\b(?:slots?|times?) that (?:work|suit)`),
  avail(String.raw`\b(?:anytime|any time|any day) (?:after|before|between|on|next|this|from|is fine|works)\b`),
  avail(String.raw`\b(?:at|after|before|between|from|around) ${TIME}`),
  avail(String.raw`\b\d{1,2}(?::\d\d)?\s?-\s?\d{1,2}(?::\d\d)?\s?(?:am|pm)\b`),
  avail(String.raw`\b${TIME}`),
  avail(String.raw`\b(?:morning|afternoon|evening)s? (?:works?|is (?:good|best|fine)|would be|please|next|this)\b`),
  avail(String.raw`\bworks? (?:for|with) me\b`),
];

/** Rule 6 (Rue's samples, 2026-10-07): a short positive acceptance ("Yes",
 *  "Sure, how it works?", "Possibly.") is a call request when it invites a
 *  chat or the reply carries a phone number anywhere, the signature
 *  included. Info-by-email asks and opt-outs stay OTHER. */
const ACCEPT_MAX_CORE = 200;
const ACCEPT_RE =
  /^(?:yes|yeah|yep|sure|possibly|maybe|perhaps|absolutely|definitely|of course|why not|sounds (?:good|great|interesting)|(?:i'?m |we'?re |i am |we are )?interested|happy to|glad to|let'?s (?:chat|talk)|please feel free)\b/i;
const CHAT_INVITE_RE = /\b(?:feel free to (?:chat|talk|call)|(?:happy|glad|open) to (?:a )?(?:chat|talk)|let'?s (?:chat|talk))\b/i;
const ACCEPT_EXCLUDE_RE =
  /\b(?:send|email|e-mail|mail)\b[^.!?\n]{0,30}\b(?:info|information|details|deck|brochure|pricing|prices?|proposal|more)\b|\bby e-?mail\b|\b(?:remove|unsubscribe|stop|not interested|no thanks)\b/i;

function acceptance(head: string, full: string): string | null {
  if (head.length > ACCEPT_MAX_CORE || !ACCEPT_RE.test(head.trim()) || ACCEPT_EXCLUDE_RE.test(head)) return null;
  if (CHAT_INVITE_RE.test(head)) return REASON_ACCEPT_CHAT;
  NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_RE.exec(full)) !== null) if (looksLikePhone(m[0])) return REASON_ACCEPT_PHONE;
  return null;
}

/** Takes the note content as Pipedrive stores it (HTML; plain text works
 *  too). Spec 9.3 in order on `head` = the first 500 characters of `core`,
 *  or of `full` when the signature cut left nothing (INTENT-U-004's
 *  "Thanks, Christian, for reaching out"): negation guard, call-intent
 *  phrase, bare number, deferral guard, availability, OTHER. A note that
 *  matches both is PHONE_REQUEST. `reason` is the prospect's phrase as
 *  written, the bare-number rule name, or the guard that decided an OTHER;
 *  null when nothing fired at all. */
export function classifyIntent(content: string): IntentResult {
  const { full, core } = extractReplyBody(content);
  const verbatim = verbatimOf(full);
  // Mail clients write "hasn’t" with U+2019; every pattern spells it "'".
  const head = (core || full).slice(0, CLASSIFY_CHARS).replace(/[‘’]/g, "'");
  const negated = NEGATION_RE.test(head);
  const phone = earliestPhrase(head, CALL_INTENT_RES) ?? bareNumber(head);
  if (phone !== null && !negated) return { intent: "PHONE_REQUEST", reason: phone, verbatim };
  if (DEFERRAL_RE.test(head)) return { intent: "OTHER", reason: REASON_DEFERRAL, verbatim };
  const availability = earliestPhrase(head, AVAILABILITY_RES);
  if (availability !== null) return { intent: "AVAILABILITY", reason: availability, verbatim };
  const accepted = negated ? null : acceptance(head, full);
  if (accepted !== null) return { intent: "PHONE_REQUEST", reason: accepted, verbatim };
  return { intent: "OTHER", reason: negated ? REASON_NEGATION : null, verbatim };
}

// ── NOTE TAGS (spec 10.1) ───────────────────────────────────────────────────

/** Inbound is the bot's banner at the START of the note (leading emoji or a
 *  short code such as "R23 RP5 - " tolerated; a quote mark '>' is NOT, so a
 *  quoted banner is not an inbound -- F31), never a mention further in:
 *  the AI's own "Scenario E ... Prospect replied Sep 15" notes are replies.
 *  Sample: 674 initial + 123 follow-on, against the spec's ~130. */
const INBOUND_RE =
  /^\s*(?:[^\w\s>]+\s*)?(?:[A-Z0-9]+(?:\s+[A-Z0-9]+){0,2}\s+-\s+)?(?:Initial inbound reply|Prospect reply detected|Prospect(?:'s)?\s+(?:inbound\s+|new\s+)?repl(?:y|ied)\b|Inbound reply|New (?:prospect )?reply)/i;
/** Reply markers are searched in the whole note. The quoted "From: ... To:"
 *  thread is what an initial inbound note ALSO carries, which is why `reply`
 *  requires NOT inbound: 672 of 673 initial inbounds would otherwise count
 *  as their own reply. */
const REPLY_RE = /Reply sent|Handled|Instantly send ID|Scenario|From:[\s\S]{0,200}?To:/i;
/** The sample spells the spec's GATE-HOLD "gate hold" (3 notes), so the
 *  separator is optional. */
const CAP_RE = /cap-final|GATE[- ]?HOLD|zero-send/i;

export function noteTags(html: string): NoteTags {
  const text = stripHtml(html);
  const inbound = INBOUND_RE.test(text.slice(0, 300));
  const reply = !inbound && REPLY_RE.test(text);
  const cap = CAP_RE.test(text);
  return { inbound: inbound ? 1 : 0, reply: reply ? 1 : 0, cap: cap ? 1 : 0 };
}

// ── CAMPAIGN, LANE, SUBJECT ─────────────────────────────────────────────────

const CAMPAIGN_RE = /^[ \t]*Campaign:[ \t]*(.+)$/m;

/** The bot's "Campaign:" line of an inbound note, trimmed to 120 code points. */
export function campaignOf(html: string): string | null {
  const m = CAMPAIGN_RE.exec(stripHtml(html));
  const campaign = m ? sliceCodePoints(m[1].trim(), CAMPAIGN_CHARS) : "";
  return campaign || null;
}

/** Longest case-insensitive prefix wins (sdr_lane_campaign_rules); null when
 *  no rule starts the campaign. Only a fallback: lane attribution is
 *  pipeline-first (clarifications decision 1), see acnotes.ts. */
export function laneForCampaign(rules: readonly CampaignRule[], campaign: string | null): string | null {
  if (!campaign) return null;
  const c = campaign.toLowerCase();
  let best: CampaignRule | null = null;
  for (const r of rules) {
    const p = r.prefix.toLowerCase();
    if (p && c.startsWith(p) && (best === null || p.length > best.prefix.length)) best = r;
  }
  return best ? best.lane : null;
}

/** The activity subject the agents are told to create (spec 7.1), byte
 *  exact: the audit matches existing activities on it. */
const SUBJECTS: Record<Intent, string | null> = {
  PHONE_REQUEST: "Call to Book",
  AVAILABILITY: "Lead Gave Availability - Book ASAP",
  OTHER: null,
};

/** Every canonical subject: an activity starting with any of them covers a
 *  row whatever its intent (a time offer filed as "Call to Book" or the
 *  reverse is still worked). */
export const COVERING_SUBJECTS: readonly string[] = ["Call to Book", "Lead Gave Availability"];

export function expectedSubject(intent: Intent): string | null {
  return SUBJECTS[intent];
}
