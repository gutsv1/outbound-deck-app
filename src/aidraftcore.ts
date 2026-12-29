// AI reply drafts (2026-12-01): the pure rules.
//
// INVARIANT: every decision about WHETHER a reply may get a draft, WHICH
// knowledge base entries travel on the card and WHAT the card says is taken
// here, by functions that read nothing but their arguments. No D1, no fetch,
// no clock, no env. The trigger (replysla), the drain and the callback
// (aidraft), the Lead Dashboard and the config page all call these, so the
// automatic path, the Redraft button and the tooltip can never disagree.
//
// Rules this file holds:
//  - Imports ONLY ./types and ./ldclassify (plan A2). aidraft.ts, replysla.ts,
//    leaddashboard.ts and airesponder.ts import this file. An import back
//    from here would be a module-scope cycle (TDZ on first request).
//  - Fail to OFF. Only the literal `on` enables. An unreadable setting falls
//    back to its documented default (spec 5.4), never to "everything".
//  - NEVER_DRAFT_TYPES and EXCLUDED_WORKSPACES are code, not settings. A key
//    written straight into sdr_settings cannot unlock them (AID-U-003), and
//    they bind the manual trigger too (spec rules 7 and 8).
//  - The card never carries a bearer secret. buildCardDescription() is not
//    given one, so it cannot print one (AID-U-014). The only credential on the
//    card is the per-draft draft_token.
//  - Nothing here throws on odd input: null rows, non-arrays and bad URLs
//    degrade to the closed answer.

import { classifyResponse } from "./ldclassify";
import { AIDRAFT_DAILY_CAP_DEFAULT, AIDRAFT_KB_MAX_CHARS } from "./types";

// ── Fixed policy ─────────────────────────────────────────────────────────────

/** Spec rule 7: negative, do-not-contact and non-human types. */
export const NEVER_DRAFT_TYPES: readonly string[] = [
  "not_interested", "dnc", "ooo", "auto_reply", "automated_response",
  "marketing_email", "other_non_lead", "counter_offer",
];
/** Spec rule 8: the workspaces the Lead Dashboard itself leaves out. */
export const EXCLUDED_WORKSPACES: readonly string[] = ["salescanyon", "salescanyon_ws2", "bryt"];
/** Ticked on first use (spec "Qualification rules"). */
export const DEFAULT_DRAFT_TYPES: readonly string[] = [
  "demo_request", "meeting_request", "interested", "info_request", "pricing_inquiry",
];
export const DEFAULT_DRAFT_WORKSPACES: readonly string[] = ["westpeak", "inlume", "pelicaniq"];
/** Largest daily cap the config page accepts (spec 4.8). */
export const AIDRAFT_DAILY_CAP_MAX = 2000;

export interface DraftTypeOption { key: string; label: string; locked: boolean }
/** Same keys, labels and order as LD_TYPES in leaddashboard.ts (which this
 *  file may not import; aidraftcore.test.ts pins the parity). `locked` is
 *  derived, so the page can never offer a never-draft type. */
const TYPE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["demo_request", "Demo Request"],
  ["meeting_request", "Meeting Request"],
  ["interested", "Interested"],
  ["info_request", "Request for Information"],
  ["pricing_inquiry", "Pricing Inquiry"],
  ["counter_offer", "Counter Offer"],
  ["follow_up", "Follow-up Requested"],
  ["referral", "Referral"],
  ["future_interest", "Future Interest"],
  ["not_interested", "Not Interested"],
  ["dnc", "Do Not Contact"],
  ["other_relevant", "Other Relevant Response"],
  ["needs_review", "Needs Review"],
  ["marketing_email", "Marketing Email"],
  ["ooo", "Out of Office"],
  ["auto_reply", "Auto Reply"],
  ["automated_response", "Automated Response"],
  ["other_non_lead", "Other Non-Lead"],
];
export const DRAFT_TYPE_OPTIONS: readonly DraftTypeOption[] = TYPE_LABELS.map(([key, label]) => ({
  key, label, locked: NEVER_DRAFT_TYPES.includes(key),
}));

export interface KeyLabel { key: string; label: string }
/** Listed in the order the card carries them (spec 6.2): tone and do_not_say
 *  always first, then pricing, offer, objections, faq. */
const KB_CARD_ORDER: readonly string[] = ["tone", "do_not_say", "pricing", "offer", "objections", "faq"];
export const KB_CATEGORIES: readonly KeyLabel[] = [
  { key: "pricing", label: "Pricing" },
  { key: "offer", label: "Offer" },
  { key: "objections", label: "Objections" },
  { key: "tone", label: "Tone" },
  { key: "do_not_say", label: "Do not say" },
  { key: "faq", label: "FAQ" },
];
export const KB_SCOPES: readonly KeyLabel[] = [
  { key: "all", label: "All workspaces" },
  { key: "westpeak", label: "Westpeak" },
  { key: "inlume", label: "Inlume" },
  { key: "pelicaniq", label: "PelicanIQ" },
];

const low = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

// ── Settings (spec 5.4) ──────────────────────────────────────────────────────

export interface AiSettings {
  enabled: boolean;
  types: string[];
  workspaces: string[];
  campaigns: string[];
  daily_cap: number;
}
export interface SettingRow { key: string; value: string | null }

/** A stored JSON array of strings, or null when it is anything else. An
 *  empty array is a real answer (nothing ticked), not a parse failure. */
function stringList(raw: string | null | undefined, lower: boolean): string[] | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) return null;
  const out: string[] = [];
  for (const v of parsed as string[]) {
    const s = lower ? v.trim().toLowerCase() : v.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** sdr_settings rows under `ai_responder.%` -> settings. Missing, malformed or
 *  out-of-range values take the documented default; the switch defaults OFF
 *  and only the exact string `on` turns it on (AID-U-002, AID-U-017). */
export function parseAiSettings(rows: readonly SettingRow[] | null | undefined): AiSettings {
  const map = new Map<string, string | null>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r && typeof r.key === "string") map.set(r.key, r.value);
  }
  const capRaw = map.get("ai_responder.daily_cap");
  const cap = typeof capRaw === "string" && /^\d{1,6}$/.test(capRaw.trim()) ? Number(capRaw.trim()) : NaN;
  return {
    enabled: map.get("ai_responder.enabled") === "on",
    types: stringList(map.get("ai_responder.types"), true) ?? [...DEFAULT_DRAFT_TYPES],
    workspaces: stringList(map.get("ai_responder.workspaces"), true) ?? [...DEFAULT_DRAFT_WORKSPACES],
    campaigns: stringList(map.get("ai_responder.campaigns"), false) ?? [],
    daily_cap: cap >= 1 && cap <= AIDRAFT_DAILY_CAP_MAX ? cap : AIDRAFT_DAILY_CAP_DEFAULT,
  };
}

/** Spec rule 5. Case-insensitive substring. An empty list means "all
 *  campaigns"; a reply whose campaign is unknown never matches a filter. */
export function campaignMatches(name: string | null | undefined, fragments: readonly string[] | null | undefined): boolean {
  const list = (Array.isArray(fragments) ? fragments : []).map(low).filter(Boolean);
  if (list.length === 0) return true;
  const n = low(name);
  if (!n) return false;
  return list.some((f) => n.includes(f));
}

// ── Qualification (spec "Qualification rules") ───────────────────────────────

export type DraftTrigger = "auto" | "redraft";
export type DraftRefusal =
  | "off" | "negative_or_non_human" | "workspace_excluded"
  | "type_not_enabled" | "workspace_not_enabled" | "not_warm";
export type DraftQualification = { ok: true; type: string } | { ok: false; reason: DraftRefusal };

/** The columns of sdr_reply_deadlines the rules read. `body` is the full
 *  reply text when the caller has it (the webhook does); otherwise the stored
 *  300-character `preview` is classified. */
export interface DraftCandidate {
  workspace: string;
  state: string;
  response_type?: string | null;
  tag?: string | null;
  preview?: string | null;
  body?: string | null;
  /** Set once the row has been answered, even while `state` has not moved yet. */
  answered_at?: string | null;
}

const no = (reason: DraftRefusal): DraftQualification => ({ ok: false, reason });

/** Rules 1, 3, 4, 6, 7, 8. The caller owns the rest: rule 2 (configuration),
 *  rule 5 (campaignMatches, at drain time), rule 9 (daily cap, in SQL) and
 *  rule 10 (selectKbEntries). Rules 3, 4 and 6 bind the automatic trigger
 *  only; a person may ask for a draft on any row that passes 1, 7 and 8.
 *
 *  Type: a stored response_type always wins (it may be a person's
 *  classification); only without one is the text classified. A row the SLA
 *  classifier skipped and nobody typed has no reply text in `preview` (it
 *  holds `skipped:<verdict>`), so it is refused as non-human rather than
 *  guessed at. */
export function qualifiesForDraft(
  row: DraftCandidate | null | undefined,
  settings: AiSettings,
  trigger: DraftTrigger,
): DraftQualification {
  if (!settings || settings.enabled !== true) return no("off");
  if (!row) return no("negative_or_non_human");

  let type = low(row.response_type);
  let tag = low(row.tag);
  if (!type) {
    const text = typeof row.body === "string" && row.body.trim() ? row.body : (row.preview ?? "");
    if (row.state === "skipped" && text.startsWith("skipped:")) return no("negative_or_non_human");
    const c = classifyResponse(text);
    if (c.nonHuman) return no("negative_or_non_human");
    type = c.type;
    // Same precedence as the Lead Dashboard: an explicit Negative outranks
    // the classifier, otherwise the content decision owns the tag.
    if (tag !== "negative") tag = c.tag;
  }
  if (NEVER_DRAFT_TYPES.includes(type) || tag === "negative") return no("negative_or_non_human");

  const ws = low(row.workspace);
  if (!ws || EXCLUDED_WORKSPACES.includes(ws)) return no("workspace_excluded");

  if (trigger !== "redraft") {
    if (!settings.types.includes(type)) return no("type_not_enabled");
    if (!settings.workspaces.includes(ws)) return no("workspace_not_enabled");
    if (row.state !== "open") return no("not_warm");
  }
  return { ok: true, type };
}

/** Is this reply still waiting for an answer? Different from "may it get one":
 *  the settings are left out on purpose. A draft that is `ready` on a row that
 *  has since been answered (by hand, from its own draft, or because the row was
 *  retagged) has no reader left — the composer is gone — so the Lead Dashboard
 *  must stop calling it "Draft ready" and the ready filter must not list it
 *  (QA E2E-LD-SMOKE-001 / E2E-CFG-005 findings a and b).
 *  Mirrored in SQL by DRAFT_AWAITING in leaddashboard.ts: change both together. */
export function awaitingReply(row: DraftCandidate | null | undefined): boolean {
  if (!row) return false;
  const type = low(row.response_type);
  if (NEVER_DRAFT_TYPES.includes(type) || low(row.tag) === "negative") return false;
  const ws = low(row.workspace);
  if (!ws || EXCLUDED_WORKSPACES.includes(ws)) return false;
  return row.state === "open" && !row.answered_at;
}

// ── Knowledge base selection (spec 6.2, rule 10) ─────────────────────────────

export interface KbEntry {
  id: number;
  title: string;
  category: string;
  scope: string;
  content: string;
  active: number | boolean;
  deleted_at?: string | null;
  updated_at?: string | null;
}

/** The entries one card carries, in card order. Active, not deleted, scope
 *  `all` or this workspace. Tone and do_not_say come first so the budget
 *  never squeezes them out, then pricing, offer, objections, faq; newest
 *  first inside a category. Selection STOPS at the first entry that does not
 *  fit: entries are never cut, and a lower-priority entry never takes the
 *  place of a higher one that was left out. An empty result is `kb_empty`. */
export function selectKbEntries<T extends KbEntry>(
  entries: readonly T[] | null | undefined,
  workspace: string,
  maxChars: number = AIDRAFT_KB_MAX_CHARS,
): T[] {
  const ws = low(workspace);
  const rank = (e: KbEntry): number => {
    const i = KB_CARD_ORDER.indexOf(low(e.category));
    return i === -1 ? KB_CARD_ORDER.length : i;
  };
  const live = (Array.isArray(entries) ? entries : []).filter((e) =>
    e && (e.active === 1 || e.active === true) && !e.deleted_at &&
    typeof e.content === "string" && e.content.trim() !== "" &&
    (low(e.scope) === "all" || (ws !== "" && low(e.scope) === ws)));
  live.sort((a, b) =>
    rank(a) - rank(b) ||
    String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")) ||
    b.id - a.id);
  const out: T[] = [];
  let used = 0;
  for (const e of live) {
    if (used + e.content.length > maxChars) break;
    used += e.content.length;
    out.push(e);
  }
  return out;
}

// ── Thread shaping (spec 6.2) ────────────────────────────────────────────────

export const THREAD_MAX_MESSAGES = 10;
export const THREAD_MESSAGE_MAX_CHARS = 4000;

export interface ThreadMessage {
  id?: string | null;
  direction: "in" | "out";
  at: string;
  from: string;
  subject?: string | null;
  body: string;
}
export interface ShapedThread {
  partial: boolean;
  messages: ThreadMessage[];
  /** Set only when `partial`: the stored 300-character preview. */
  preview: string | null;
}

/** Oldest first, the last 10, each body cut to 4,000 chars. No readable
 *  thread (null or empty) -> partial: the card carries the stored preview. */
export function shapeThread(messages: readonly ThreadMessage[] | null | undefined, preview: string | null | undefined): ShapedThread {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m.body === "string");
  if (list.length === 0) {
    return { partial: true, messages: [], preview: String(preview ?? "").slice(0, THREAD_MESSAGE_MAX_CHARS) };
  }
  const sorted = list
    .map((m, i) => ({ m, i }))
    .sort((a, b) => String(a.m.at ?? "").localeCompare(String(b.m.at ?? "")) || a.i - b.i)
    .slice(-THREAD_MAX_MESSAGES)
    .map(({ m }) => ({ ...m, body: m.body.slice(0, THREAD_MESSAGE_MAX_CHARS) }));
  return { partial: false, messages: sorted, preview: null };
}

// ── The card (spec 6.1, 6.2) ─────────────────────────────────────────────────

export const CARD_TITLE_MAX_CHARS = 1000;
/** Spec 6.1 target for the description. Oldest thread messages are dropped
 *  to reach it; the knowledge base and the reply to answer are never cut. */
export const CARD_DESCRIPTION_TARGET_CHARS = 60000;
export const AIDRAFT_CALLBACK_PATH = "/api/ingest/ai-draft";

/** Fixed section headers. The drafting agent's skill and the dev stub key on
 *  these exact strings; change them only together with both. */
export const CARD_HEADER = "OUTBOUND DECK REPLY DRAFT REQUEST";
export const CARD_SECTION_TASK = "TASK";
export const CARD_SECTION_CONTEXT = "CONTEXT";
export const CARD_SECTION_PRIOR = "PREVIOUS DRAFT WAS REFUSED BECAUSE";
export const CARD_SECTION_THREAD = "THREAD";
export const CARD_SECTION_KB = "KNOWLEDGE BASE";
export const CARD_REPLY_MARK = "THIS IS THE REPLY TO ANSWER";

/** The reference the drain resolves an ambiguous create by (plan A6). */
export function cardReference(deadlineId: number, attempt: number): string {
  return `LR-${deadlineId} a${attempt}`;
}

/** `Reply draft · <email> · LR-<id> a<n>`. Over the cap it is the email that
 *  is shortened, never the reference at the end. */
export function buildCardTitle(leadEmail: string, deadlineId: number, attempt: number): string {
  const head = "Reply draft · ";
  const tail = ` · ${cardReference(deadlineId, attempt)}`;
  const room = Math.max(0, CARD_TITLE_MAX_CHARS - head.length - tail.length);
  return head + one(leadEmail).slice(0, room) + tail;
}

/** Where the agent posts the draft. Built from APP_BASE_URL only. */
export function buildCallbackUrl(appBaseUrl: string): string {
  try {
    return new URL(AIDRAFT_CALLBACK_PATH, appBaseUrl).toString();
  } catch {
    return String(appBaseUrl ?? "").replace(/\/+$/, "") + AIDRAFT_CALLBACK_PATH;
  }
}

/** One header line: lead-supplied text must not be able to start a new line
 *  (and so fake a section header) outside a message body. */
function one(v: unknown): string {
  return String(v ?? "").replace(/\s+/g, " ").trim();
}

function stamp(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? one(at) : d.toISOString().slice(0, 16) + "Z";
}

export interface CardBrief {
  draft_id: number;
  /** The per-draft token. NEVER pass a bearer secret or an API key here. */
  draft_token: string;
  app_base_url: string;
  workspace: string;
  response_type: string;
  lead_email: string;
  mailbox?: string | null;
  campaign_name?: string | null;
  /** Guard instruction of the previous refused attempt, when there was one. */
  prior_feedback?: string | null;
  /** sdr_reply_deadlines.email_id: marks that message as the one to answer.
   *  Without a match the newest inbound message is marked. */
  reply_email_id?: string | null;
  received_at?: string | null;
  thread: ShapedThread;
  kb: readonly KbEntry[];
}

function threadLines(b: CardBrief, messages: readonly ThreadMessage[]): string[] {
  if (b.thread.partial) {
    const when = b.received_at ? stamp(b.received_at) : "";
    return [
      `${CARD_SECTION_THREAD} (the full thread could not be read; this is the stored preview of the reply, at most 300 chars)`,
      ["[1] IN", when, one(b.lead_email), "—", CARD_REPLY_MARK].filter(Boolean).join(" "),
      b.thread.preview ?? "",
    ];
  }
  let mark = b.reply_email_id ? messages.findIndex((m) => m.id === b.reply_email_id) : -1;
  if (mark === -1) mark = messages.map((m) => m.direction).lastIndexOf("in");
  const lines = [`${CARD_SECTION_THREAD} (oldest first, each message cut to 4,000 chars, last 10 messages)`];
  messages.forEach((m, i) => {
    const subject = one(m.subject).slice(0, 200);
    lines.push(
      `[${i + 1}] ${m.direction === "in" ? "IN " : "OUT"} ${stamp(m.at)} ${one(m.from)}` +
      (subject ? ` — Subject: ${subject}` : "") +
      (i === mark ? ` — ${CARD_REPLY_MARK}` : ""),
      m.body,
      "",
    );
  });
  lines.pop();
  return lines;
}

function kbLines(kb: readonly KbEntry[]): string[] {
  const lines = [`${CARD_SECTION_KB} (ids in brackets; report the ids you relied on in kb_used)`];
  for (const e of kb) {
    const cat = KB_CATEGORIES.find((c) => c.key === e.category)?.label ?? e.category;
    lines.push(`[${e.id}] ${one(cat).toUpperCase()} · ${one(e.title)}`, e.content, "");
  }
  if (kb.length > 0) lines.pop();
  return lines;
}

function render(b: CardBrief, messages: readonly ThreadMessage[]): string {
  const prior = one(b.prior_feedback);
  return [
    CARD_HEADER,
    `draft_id: ${b.draft_id}`,
    `draft_token: ${one(b.draft_token)}`,
    "(the draft_token is single use and valid for this draft only)",
    `callback: POST ${buildCallbackUrl(b.app_base_url)}`,
    "          Authorization: Bearer <the AIDRAFT_INGEST_TOKEN secret on this agent>",
    "",
    CARD_SECTION_TASK,
    "Write ONE reply to the prospect's latest message below. Do not send anything.",
    "Post your draft to the callback and finish. Do not retry after a response.",
    `Use only facts found in ${CARD_SECTION_KB}. If it does not cover what the prospect`,
    'asked, post status "failed" with error "kb_insufficient".',
    "",
    CARD_SECTION_CONTEXT,
    `workspace: ${one(b.workspace)}`,
    `response_type: ${one(b.response_type)}`,
    `lead: ${one(b.lead_email)}`,
    `our mailbox: ${one(b.mailbox) || "unknown"}`,
    `campaign: ${one(b.campaign_name) || "unknown"}`,
    `thread_partial: ${b.thread.partial ? "true" : "false"}`,
    "",
    ...(prior ? [CARD_SECTION_PRIOR, prior, ""] : []),
    ...threadLines(b, messages),
    "",
    ...kbLines(b.kb),
  ].join("\n");
}

/** The brief the agent reads (spec 6.2). Plain text, fixed headers. */
export function buildCardDescription(brief: CardBrief): string {
  let messages = brief.thread.messages;
  let text = render(brief, messages);
  while (text.length > CARD_DESCRIPTION_TARGET_CHARS && messages.length > 1) {
    messages = messages.slice(1);
    text = render(brief, messages);
  }
  return text;
}

// ── What the UI is told (spec 4.2, 7.3) ──────────────────────────────────────

/** The columns of sdr_ai_drafts the list summary reads. */
export interface DraftRow {
  id: number;
  status: string;
  attempt: number;
  trigger: string;
  updated_at: string;
  used_at?: string | null;
  used_edited?: number | boolean | null;
  error?: string | null;
}
export interface DraftView {
  id: number;
  status: string;
  attempt: number;
  trigger: string;
  updated_at: string;
  used_at: string | null;
  used_edited: boolean | null;
  error: string | null;
  /** Ready, unused, and the row no longer awaits an answer: nothing to send.
   *  The badge says "Not used" instead of "Draft ready" and the composer
   *  does not prefill. Only ever set by a read that knows the row. */
  stale?: boolean;
}

/** Newest attempt -> the `ai_draft` summary on a Lead Dashboard row. Never
 *  the draft text. A `cancelled` attempt is "no draft" to the UI (plan A7),
 *  so it maps to null like a missing row. */
export function draftView(row: DraftRow | null | undefined, awaiting?: boolean): DraftView | null {
  if (!row || row.status === "cancelled") return null;
  const stale = row.status === "ready" && !row.used_at && awaiting === false;
  return {
    ...(stale ? { stale: true } : {}),
    id: row.id,
    status: row.status,
    attempt: row.attempt,
    trigger: row.trigger,
    updated_at: row.updated_at,
    used_at: row.used_at ?? null,
    used_edited: row.used_edited == null ? null : row.used_edited === 1 || row.used_edited === true,
    error: row.error ?? null,
  };
}

/** Table 7.3. The server writes these sentences; the SPA never composes one. */
const ERROR_TEXT: Record<string, string> = {
  timed_out: "The JetHatch agent did not return a draft within 15 minutes.",
  jethatch_key_rejected: "JetHatch rejected Outbound Deck's API key. An engineer needs to check it.",
  jethatch_board_not_found: "The JetHatch board for drafts was not found. An engineer needs to check the setup.",
  jethatch_card_invalid: "JetHatch did not accept the draft request.",
  jethatch_unavailable: "JetHatch could not be reached. Try again in a few minutes.",
  kb_empty: "There is no active knowledge base entry for this workspace. Add one in AI Responder.",
  kb_insufficient: "The knowledge base does not cover what this prospect asked.",
  campaign_unknown: "The campaign for this reply could not be read, so the campaign filter could not be applied.",
  draft_invalid: "The agent returned an empty or unusable draft.",
};
export const ERROR_TEXT_GENERIC = "The agent could not write a draft.";

/** A code from table 7.3 -> its sentence. Any other code is the agent's own:
 *  the generic sentence plus the agent's note, when it left one. */
export function errorText(code: string | null | undefined, notes?: string | null): string {
  const key = typeof code === "string" ? code : "";
  if (Object.prototype.hasOwnProperty.call(ERROR_TEXT, key)) return ERROR_TEXT[key];
  const note = one(notes).slice(0, 500);
  return note ? `${ERROR_TEXT_GENERIC} ${note}` : ERROR_TEXT_GENERIC;
}
