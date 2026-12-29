// Mailbox Health send-reply guards (MH-9 right mailbox, MH-10 persona name;
// spec 6 "send-reply guard behaviour", 9 Guard decision, 10.2; TASK-004-012).
//
// WHY THIS FILE EXISTS: lanes have replied to a lead from a mailbox the lead
// never wrote to, and signed as a persona that is not the sending mailbox's
// (emily.carter@ signing "Benjamin"). Both burn the thread and the mailbox.
// This module judges a draft BEFORE send-reply sends it. It decides and
// records; it never changes a response itself (sendreply.ts, task 13, reads
// `action`, which is non-null only in active mode).
//
// Rules (each pinned by mailboxguard*.test.ts):
// - Mode (G3): only the literal MH_GUARD_MODE "active" acts. " active ",
//   "Active", unset, anything else = shadow. Shadow is the shipped default.
// - Outcomes per guard: pass | block | unknown | no_signoff. Stored decision
//   = outcome, except block -> would_block (shadow) / blocked (active).
//   Missing or failed data is `unknown`, NEVER a block.
// - Right mailbox: expected = eaccount of the NEWEST sdr_reply_deadlines row
//   of the lead (lead_email, else resolved from reply_to_uuid like
//   markAnswered()). Row missing or eaccount NULL -> ONE GET /emails/{id}
//   via getEmail() with the workspace's read key; salescanyon retries the
//   ws2 key on 404 inside the SAME MH_GUARD_LOOKUP_TIMEOUT_MS budget, and
//   the whole fallback is raced against that budget, so it adds <= ~2.5 s.
//   Only ue_type 2 (the lead's inbound) counts. Not counted in sdr_mh_calls.
// - Persona: signOffName(body) vs sdr_mh_mailboxes.first_name, else the
//   address (firstNameOf). Case/accent-insensitive; aliases from the
//   mailbox_health.name_aliases setting, symmetric (G4). A single-letter
//   name from the address (j_smith) is an initial: any name starting with
//   it passes. A failed mailbox/alias read turns a mismatch into unknown.
// - Both block (G1): action wrong_mailbox (fixing the mailbox changes the
//   persona to sign as).
// - Records (R16/PII): two sdr_mh_guard_events rows per evaluation, pass
//   included; NO body text, only outcome, reason, mailboxes, the sign-off
//   name, lane, ids. Stored raw: escaping is the renderer's job. A block also
//   writes one guard_would_block feed event (shadow=1; shadow=0 when active).
// - GET-only towards Instantly: the only call is getEmail(); no fetch here.
// - Never throws: every D1 read/write is caught and logged `sdr_mh_guard`.
//   Keys and bodies are never logged.

import type { Env } from "./types";
import { MH_EVENT_DETAIL_MAX, MH_GUARD_LOOKUP_TIMEOUT_MS, MH_NAME_ALIASES_SETTING } from "./types";
import { getEmail, instantlyReadKey } from "./instantly";
import type { InstantlyEmail, InstantlyRead } from "./instantly";
import { mhLaneFor } from "./mhlane";
import { laneForWorkspace } from "./replysla";

export type GuardMode = "shadow" | "active";
export type GuardName = "right_mailbox" | "persona_name";
export type GuardOutcome = "pass" | "block" | "unknown" | "no_signoff";
export type GuardDecision = "pass" | "would_block" | "blocked" | "unknown" | "no_signoff";
export type GuardAction = "wrong_mailbox" | "persona_mismatch";
/** Folded name -> folded aliases. Read symmetrically (namesMatch). */
export type NameAliases = Record<string, string[]>;

export interface GuardInput {
  workspace: string;
  agent: string | null;
  deal_id: number | null;
  reply_to_uuid: string;
  /** The SENDING mailbox of the draft. */
  eaccount: string;
  body_text: string;
  lead_email?: string | null;
  /** send-reply's recipient check already fetched GET /emails/{reply_to_uuid}
   *  (2026-11-05): reuse it instead of a second Instantly call. */
  prefetched_email?: InstantlyRead<InstantlyEmail>;
}

/** Everything the decision needs that is not in the input (the I/O half). */
export interface GuardFacts {
  /** Lower-cased receiving mailbox of the lead's latest inbound, or null. */
  expected_mailbox: string | null;
  /** Why expected_mailbox is what it is: deadline | instantly | a miss reason. */
  lookup_reason: string;
  /** Wall time of the Instantly fallback; null when it was not called. */
  lookup_ms: number | null;
  mailbox_first_name: string | null;
  mailbox_read_ok: boolean;
  aliases: NameAliases;
  aliases_read_ok: boolean;
}

export interface GuardCheck {
  guard: GuardName;
  outcome: GuardOutcome;
  decision: GuardDecision;
  expected: string | null;
  observed: string | null;
  reason: string;
}

export interface GuardResult {
  mode: GuardMode;
  right_mailbox: GuardCheck;
  persona_name: GuardCheck;
  /** What active mode would refuse with (G1 precedence), in any mode. */
  would_action: GuardAction | null;
  /** Non-null ONLY in active mode: send-reply refuses with it. */
  action: GuardAction | null;
  expected_eaccount: string | null;
  instruction: string | null;
  lookup_ms: number | null;
  /** sdr_mh_guard_events ids written (right_mailbox first); [] on a failed write. */
  event_ids: number[];
}

const TAG = "sdr_mh_guard";
const warn = (error: string, e?: unknown): void =>
  console.warn(`${TAG} ${JSON.stringify({ error, ...(e === undefined ? {} : { detail: String(e).slice(0, 120) }) })}`);
const clip = (v: string | null, n: number): string | null => (v === null ? null : v.slice(0, n));

/** G3: exactly "active" activates; everything else (incl. " active ", "Active") is shadow. */
export function readGuardMode(env: { MH_GUARD_MODE?: unknown }): GuardMode {
  return env.MH_GUARD_MODE === "active" ? "active" : "shadow";
}

/** Lower-case, accents folded (José -> jose), trimmed. */
export function foldName(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().trim();
}

const normAddr = (s: string | null | undefined): string | null => {
  const v = typeof s === "string" ? s.trim().toLowerCase() : "";
  return v === "" ? null : v;
};

/** The name_aliases setting value -> folded map. Accepts the JSON text or an
 *  object; a value may be a list or one string. Anything invalid -> {}. */
export function parseAliases(raw: unknown): NameAliases {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try { v = JSON.parse(raw); } catch { return {}; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: NameAliases = {};
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    const names = (Array.isArray(list) ? list : [list])
      .filter((x): x is string => typeof x === "string")
      .map(foldName).filter((x) => x !== "");
    const key = foldName(k);
    if (key !== "" && names.length > 0) out[key] = [...(out[key] ?? []), ...names];
  }
  return out;
}

/** Case/accent-insensitive; an alias group {key, ...values} is one
 *  equivalence class, so the map is symmetric (G4: Ben <-> Benjamin). */
export function namesMatch(a: string, b: string, aliases: NameAliases): boolean {
  const x = foldName(a), y = foldName(b);
  if (x === "" || y === "") return false;
  if (x === y) return true;
  for (const [key, list] of Object.entries(aliases)) {
    const group = [key, ...list];
    if (group.includes(x) && group.includes(y)) return true;
  }
  return false;
}

/** The persona first name of a mailbox: Instantly's first_name (first word)
 *  when set, else the address local part before "." "_" "-" "+", digits
 *  dropped (emily.carter2@ -> emily, 42.mark@ -> mark, j_smith@ -> j: a
 *  single letter is an initial, see personaCheck). Folded; null when none. */
export function firstNameOf(eaccount: string, instantlyFirstName?: string | null): string | null {
  const given = foldName(instantlyFirstName ?? "").split(/\s+/)[0]?.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "") ?? "";
  if (given !== "") return given;
  const local = foldName(eaccount).split("@")[0] ?? "";
  for (const seg of local.split(/[._+-]/)) {
    const name = seg.replace(/[^\p{L}]/gu, "");
    if (name !== "") return name;
  }
  return null;
}

/** Spec 6: the sign-off is looked for in the last 8 non-empty lines. */
export const SIGNOFF_WINDOW = 8;
/** A same-line ("Thanks, Emily") or dash ("— Mark") sign-off must sit in the
 *  last 3 lines: further up the same shapes are prose or bullet points. */
export const SIGNOFF_TAIL = 3;

const CLOSING_RE =
  /^(best regards|kind regards|warm regards|warmest regards|best wishes|many thanks|thank you|thanks|regards|best|cheers|sincerely|warmly)(?!\p{L})\s*([,!.:;]*)\s*(.*)$/iu;
const DASH_RE = /^(?:—|–|-{1,2})(?!-)\s*/u;
const TOKEN = "\\p{Lu}[\\p{L}\\p{M}'’.-]*";
const PARTICLE = "(?:de|da|del|della|di|du|van|von|der|den|la|le)";
// 1-4 capitalised words, an optional "(Adam Stone)" style parenthetical
// (playbook persona form "— Westi (Adam Stone)": the persona is the first word).
const NAME_RE = new RegExp(`^(${TOKEN}(?:\\s+(?:${TOKEN}|${PARTICLE})){0,3})(?:\\s*\\([^()]{1,80}\\))?\\s*[.!,]?$`, "u");
const QUOTE_START_RE = [/^\s*>/, /^\s*On\s.{1,200}\swrote:\s*$/i, /^\s*-{2,}\s*Original Message/i, /^\s*From:\s.+/i, /^\s*_{5,}\s*$/];

/** Text above the first quoted line / reply header; the rest is the lead's. */
function cutQuoted(body: string): string[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const cut = lines.findIndex((l) => QUOTE_START_RE.some((re) => re.test(l)));
  return cut < 0 ? lines : lines.slice(0, cut);
}

/** string = the name's first word (folded); null = a team / "The ..." sign-off
 *  (no person); undefined = not a name at all. */
function nameOf(text: string): string | null | undefined {
  const m = NAME_RE.exec(text.trim());
  if (!m) return undefined;
  const words = m[1].split(/\s+/).map(foldName);
  if (words[0] === "the" || words.some((w) => w.replace(/[^\p{L}]/gu, "") === "team")) return null;
  const first = words[0].replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  return first === "" ? undefined : first;
}

function signOffAt(lines: string[], i: number): string | null | undefined {
  const line = lines[i], next = lines[i + 1];
  const inTail = i >= lines.length - SIGNOFF_TAIL && !(i === 0 && lines.length > 1);
  const c = CLOSING_RE.exec(line);
  if (c) {
    const rest = c[3].trim();
    if (rest === "") return next === undefined ? undefined : nameOf(next);
    const dash = DASH_RE.exec(rest);
    if (!inTail || !(dash || /[,!]/.test(c[2]))) return undefined;
    return nameOf(dash ? rest.slice(dash[0].length) : rest);
  }
  const d = DASH_RE.exec(line);
  if (!d || !inTail) return undefined;
  const rest = line.slice(d[0].length).trim();
  return rest === "" ? (next === undefined ? undefined : nameOf(next)) : nameOf(rest);
}

/** The folded first name a draft is signed with, or null (no sign-off, or a
 *  team sign-off): the persona outcome is then no_signoff. Scans the last
 *  SIGNOFF_WINDOW non-empty lines above any quoted block, bottom-up. */
export function signOffName(body: string): string | null {
  if (typeof body !== "string" || body === "") return null;
  const lines = cutQuoted(body).map((l) => l.trim()).filter((l) => l !== "").slice(-SIGNOFF_WINDOW);
  for (let i = lines.length - 1; i >= 0; i--) {
    const found = signOffAt(lines, i);
    if (found !== undefined) return found;
  }
  return null;
}

function check(guard: GuardName, outcome: GuardOutcome, mode: GuardMode, expected: string | null, observed: string | null, reason: string): GuardCheck {
  const decision: GuardDecision = outcome === "block" ? (mode === "active" ? "blocked" : "would_block") : outcome;
  return { guard, outcome, decision, expected, observed, reason };
}

function rightMailboxCheck(input: GuardInput, facts: GuardFacts, mode: GuardMode): GuardCheck {
  const sending = normAddr(input.eaccount);
  const expected = normAddr(facts.expected_mailbox);
  if (!expected || !sending) return check("right_mailbox", "unknown", mode, expected, sending, facts.lookup_reason);
  return expected === sending
    ? check("right_mailbox", "pass", mode, expected, sending, "match")
    : check("right_mailbox", "block", mode, expected, sending, "mailbox_mismatch");
}

function personaCheck(input: GuardInput, facts: GuardFacts, mode: GuardMode): GuardCheck {
  const signed = signOffName(input.body_text);
  const expected = firstNameOf(input.eaccount, facts.mailbox_first_name);
  const c = (o: GuardOutcome, reason: string) => check("persona_name", o, mode, expected, signed, reason);
  if (signed === null) return c("no_signoff", "no_signoff");
  if (expected === null) return c("unknown", "no_persona_name");
  if (foldName(signed) === expected) return c("pass", "match");
  if (namesMatch(signed, expected, facts.aliases)) return c("pass", "alias");
  // j_smith@ with no Instantly first_name: "j" is an initial, not a name.
  if (expected.length === 1 && !facts.mailbox_first_name && signed.startsWith(expected)) return c("pass", "initial");
  // Never block on missing data: an unread first_name / alias map could have matched.
  if (!facts.mailbox_read_ok || !facts.aliases_read_ok) return c("unknown", "lookup_error");
  return c("block", "name_mismatch");
}

const capitalise = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Pure: the whole guard verdict from the draft and the looked-up facts.
 *  G1: both blocking -> wrong_mailbox. `action` only in active mode. */
export function decideGuards(input: GuardInput, facts: GuardFacts, mode: GuardMode): Omit<GuardResult, "event_ids"> {
  const rm = rightMailboxCheck(input, facts, mode);
  const pn = personaCheck(input, facts, mode);
  const would: GuardAction | null =
    rm.outcome === "block" ? "wrong_mailbox" : pn.outcome === "block" ? "persona_mismatch" : null;
  const action = mode === "active" ? would : null;
  const instruction = action === "wrong_mailbox"
    ? `Reply from ${rm.expected}: the lead wrote to that mailbox. Resend with eaccount=${rm.expected}.`
    : action === "persona_mismatch"
      ? `Sign the reply as ${capitalise(pn.expected ?? "")} (the sending mailbox's persona).`
      : null;
  return {
    mode, right_mailbox: rm, persona_name: pn, would_action: would, action,
    expected_eaccount: action === "wrong_mailbox" ? rm.expected : null,
    instruction, lookup_ms: facts.lookup_ms,
  };
}

// The newest deadline row of the lead; the lead comes from lead_email, else
// from the row the reply answers (markAnswered()'s lookup).
const DEADLINE_SQL = `SELECT eaccount FROM sdr_reply_deadlines
  WHERE lead_email = COALESCE(?1, (SELECT lead_email FROM sdr_reply_deadlines WHERE email_id = ?2 LIMIT 1))
  ORDER BY received_at DESC, id DESC LIMIT 1`;
const MAILBOX_SQL = "SELECT first_name FROM sdr_mh_mailboxes WHERE email = ?1";
const ALIASES_SQL = "SELECT value FROM sdr_settings WHERE key = ?1";

type Lookup = { expected: string | null; reason: string; ms: number | null };

/** The same verdict as lookupReceivingMailbox, from an already-fetched email. */
function fromPrefetched(r: InstantlyRead<InstantlyEmail>): Lookup {
  if (!r.ok) return { expected: null, reason: `lookup_${r.error}`, ms: null };
  if (r.data.ue_type !== 2) return { expected: null, reason: "lookup_not_inbound", ms: null };
  if (!r.data.eaccount) return { expected: null, reason: "lookup_no_eaccount", ms: null };
  return { expected: r.data.eaccount, reason: "instantly", ms: null };
}

/** GET /emails/{reply_to_uuid} with the workspace's read key (salescanyon:
 *  ws2 key after a 404), all inside ONE budget of `budgetMs`. */
export async function lookupReceivingMailbox(env: Env, workspace: string, replyTo: string, budgetMs = MH_GUARD_LOOKUP_TIMEOUT_MS): Promise<Lookup> {
  const started = Date.now();
  const key = instantlyReadKey(env, workspace);
  if (!key) return { expected: null, reason: "no_key", ms: null };
  const work = (async (): Promise<Lookup> => {
    let r = await getEmail(env, key, replyTo, budgetMs);
    const left = budgetMs - (Date.now() - started);
    const ws2 = workspace === "salescanyon" ? instantlyReadKey(env, "salescanyon_ws2") : null;
    if (!r.ok && r.error === "not_found" && ws2 && left >= 50) r = await getEmail(env, ws2, replyTo, left);
    const ms = Date.now() - started;
    if (!r.ok) return { expected: null, reason: `lookup_${r.error}`, ms };
    if (r.data.ue_type !== 2) return { expected: null, reason: "lookup_not_inbound", ms };
    if (!r.data.eaccount) return { expected: null, reason: "lookup_no_eaccount", ms };
    return { expected: r.data.eaccount, reason: "instantly", ms };
  })();
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<Lookup>((resolve) => {
    timer = setTimeout(() => resolve({ expected: null, reason: "lookup_timeout", ms: Date.now() - started }), budgetMs);
  });
  try {
    return await Promise.race([work, cap]);
  } catch (e) {
    warn("lookup_failed", e);
    return { expected: null, reason: "lookup_error", ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** The I/O half: three D1 reads in parallel, then (only on a deadline miss)
 *  the Instantly fallback. Never throws; a failed read is a flag, not data. */
export async function gatherGuardFacts(env: Env, input: GuardInput, budgetMs = MH_GUARD_LOOKUP_TIMEOUT_MS): Promise<GuardFacts> {
  const lead = normAddr(input.lead_email);
  const sending = normAddr(input.eaccount) ?? "";
  const read = async <T>(what: string, run: () => Promise<T>): Promise<{ ok: true; v: T } | { ok: false }> => {
    try { return { ok: true, v: await run() }; } catch (e) { warn(what, e); return { ok: false }; }
  };
  const [dl, mb, al] = await Promise.all([
    read("deadline_lookup", () => env.DB.prepare(DEADLINE_SQL).bind(lead, input.reply_to_uuid).first<{ eaccount: string | null }>()),
    read("mailbox_lookup", () => env.DB.prepare(MAILBOX_SQL).bind(sending).first<{ first_name: string | null }>()),
    read("aliases_lookup", () => env.DB.prepare(ALIASES_SQL).bind(MH_NAME_ALIASES_SETTING).first<{ value: string | null }>()),
  ]);
  let look: Lookup;
  if (!dl.ok) look = { expected: null, reason: "lookup_error", ms: null };
  else if (normAddr(dl.v?.eaccount)) look = { expected: normAddr(dl.v?.eaccount), reason: "deadline", ms: null };
  else if (input.prefetched_email) look = fromPrefetched(input.prefetched_email);
  else look = await lookupReceivingMailbox(env, input.workspace, input.reply_to_uuid, budgetMs);
  return {
    expected_mailbox: look.expected,
    lookup_reason: look.reason,
    lookup_ms: look.ms,
    mailbox_first_name: mb.ok ? (mb.v?.first_name ?? null) : null,
    mailbox_read_ok: mb.ok,
    aliases: al.ok ? parseAliases(al.v?.value ?? null) : {},
    aliases_read_ok: al.ok,
  };
}

const GUARD_ROW = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const GUARD_SQL = `INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision, workspace, agent, lane, deal_id,
  reply_to_uuid, eaccount, expected, observed, reason, lookup_ms) VALUES ${GUARD_ROW}, ${GUARD_ROW} RETURNING id`;
const EVENT_SQL = `INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, domain, email, detail, shadow)
  VALUES (?, 'guard_would_block', 'info', ?, ?, ?, ?, ?, ?)`;

function feedDetail(c: GuardCheck, eaccount: string | null): string {
  const text = c.guard === "right_mailbox"
    ? `Wrong mailbox: ${c.observed ?? "?"} ≠ ${c.expected ?? "?"}`
    : `Persona name: signed ${capitalise(c.observed ?? "?")} · ${eaccount ?? "?"} is ${capitalise(c.expected ?? "?")}`;
  return text.slice(0, MH_EVENT_DETAIL_MAX);
}

/** Two sdr_mh_guard_events rows (right_mailbox, persona_name) + one feed
 *  event per block. Stores NO body text and stores raw (render escapes).
 *  Returns the guard row ids; never throws (a failed write is logged). */
export async function recordGuardEvents(env: Env, input: GuardInput, result: Omit<GuardResult, "event_ids">, now = new Date()): Promise<number[]> {
  const at = now.toISOString();
  const ws = clip(normAddr(input.workspace), 40);
  const eaccount = clip(normAddr(input.eaccount), 200);
  // westpeak holds the inlu / bry mailboxes too: its lane is per mailbox.
  const lane = ws ? (ws === "westpeak" ? mhLaneFor(ws, eaccount) : laneForWorkspace(ws)) : null;
  const checks = [result.right_mailbox, result.persona_name];
  let ids: number[] = [];
  try {
    const binds = checks.flatMap((c) => [
      at, c.guard, result.mode, c.decision, ws, clip(input.agent, 40), lane,
      typeof input.deal_id === "number" && Number.isFinite(input.deal_id) ? input.deal_id : null,
      clip(input.reply_to_uuid, 120), eaccount, clip(c.expected, 200), clip(c.observed, 200), clip(c.reason, 80),
      c.guard === "right_mailbox" ? result.lookup_ms : null,
    ]);
    const res = await env.DB.prepare(GUARD_SQL).bind(...binds).all<{ id: number }>();
    ids = (res.results ?? []).map((r) => r.id);
  } catch (e) {
    warn("guard_events_write", e);
  }
  const blocks = checks.filter((c) => c.outcome === "block");
  if (blocks.length > 0) {
    try {
      const domain = eaccount?.split("@")[1] ?? null;
      await env.DB.batch(blocks.map((c) => env.DB.prepare(EVENT_SQL).bind(
        at, ws, lane, domain, eaccount, feedDetail(c, eaccount), result.mode === "active" ? 0 : 1)));
    } catch (e) {
      warn("feed_event_write", e);
    }
  }
  return ids;
}

function failedResult(mode: GuardMode, input: GuardInput): Omit<GuardResult, "event_ids"> {
  const sending = normAddr(input.eaccount);
  const u = (guard: GuardName, observed: string | null): GuardCheck =>
    ({ guard, outcome: "unknown", decision: "unknown", expected: null, observed, reason: "guard_error" });
  return {
    mode, right_mailbox: u("right_mailbox", sending), persona_name: u("persona_name", null),
    would_action: null, action: null, expected_eaccount: null, instruction: null, lookup_ms: null,
  };
}

/** Both guards for one draft: look up, decide, record. Never throws; any
 *  unexpected error = both unknown, action null (the send goes on). */
export async function evaluateMailboxGuards(env: Env, input: GuardInput, now = new Date()): Promise<GuardResult> {
  const mode = readGuardMode(env);
  let result: Omit<GuardResult, "event_ids">;
  try {
    result = decideGuards(input, await gatherGuardFacts(env, input), mode);
  } catch (e) {
    warn("evaluate_failed", e);
    result = failedResult(mode, input);
  }
  let ids: number[] = [];
  try {
    ids = await recordGuardEvents(env, input, result, now);
    console.log(`${TAG} ${JSON.stringify({
      workspace: input.workspace, agent: input.agent, deal_id: input.deal_id, mode,
      right_mailbox: result.right_mailbox.decision, persona_name: result.persona_name.decision,
      reason: [result.right_mailbox.reason, result.persona_name.reason], lookup_ms: result.lookup_ms,
    })}`);
  } catch (e) {
    warn("record_failed", e);
  }
  return { ...result, event_ids: ids };
}
