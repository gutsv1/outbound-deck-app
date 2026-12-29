// AI reply drafts: the D1 side of the draft pipeline (2026-12-01).
//
// ── THE INVARIANT ───────────────────────────────────────────────────────────
//
// DRAFTS ONLY. Nothing in this file sends mail, and nothing here may ever
// call a send path: a draft is text a person reads, edits and sends from the
// Lead Dashboard. The only sender stays the guarded send-reply route.
//
// ── WHY ENQUEUE IS SEPARATE FROM CARD CREATION ──────────────────────────────
//
// The reply webhook must answer in its usual time with its usual bytes, so
// ingest only writes ONE queued row (no JetHatch call, no Instantly call).
// The minute cron turns queued rows into cards. enqueueAiDraft() never
// throws: a missing table (migration 0061 not applied), an unreadable
// setting or a D1 error is logged as `sdr_ai_draft` and the reply is
// recorded exactly as before.
//
// "One automatic draft per reply" lives in the statement, not in JS: D1 has
// no multi-statement transactions, so the INSERT carries its own NOT EXISTS
// guard, with UNIQUE (deadline_id, attempt) behind it.
//
// The callback token is DERIVED (HMAC of the row id and created_at under
// AIDRAFT_INGEST_TOKEN), never stored: only its SHA-256 is. The drain can
// rebuild it minutes later, and a card adopted after an ambiguous create
// carries the same token as a re-posted one.
//
// ── IMPORT RULE ─────────────────────────────────────────────────────────────
//
// Imports ./types, ./crypto, ./aidraftcore, ./instantly (the key lookup only),
// ./jethatch (the card create and list), ./ingest (bearer check, rejection
// counter) and ./replyguard (evaluateDraft only, see the callback below).
// This module may NOT import ./replysla, ./sendreply or ./leaddashboard:
// they import it, and a module-scope cycle is fatal here (TDZ on the first
// request).

import type { Env } from "./types";
import { AIDRAFT_CLAIM_LIMIT, AIDRAFT_CREATE_BACKOFF_MINUTES, AIDRAFT_TIMEOUT_MINUTES } from "./types";
import { AIDRAFT_GUARD_CAP_MS, AIDRAFT_MAX_ATTEMPTS, AIDRAFT_REDRAFT_COOLDOWN_SECONDS } from "./types";
import { sha256Hex, timingSafeEqual } from "./crypto";
import { aiDraftBearerAuthorized, recordRejection } from "./ingest";
import { evaluateDraft, type GuardResult } from "./replyguard";
import { instantlyKey } from "./instantly";
import { createBoardCard, listBoardCards, startBoardCard, type JhCardCreated } from "./jethatch";
import {
  awaitingReply, buildCardDescription, buildCardTitle, campaignMatches, cardReference, draftView,
  parseAiSettings, qualifiesForDraft, selectKbEntries, shapeThread,
  type AiSettings, type DraftCandidate, type DraftRow, type DraftView, type KbEntry, type SettingRow, type ThreadMessage,
} from "./aidraftcore";

const LOG = "sdr_ai_draft";
const TOKEN_VERSION = "aidraft-v1";

// Two webhooks for one reply that arrive together can both pass the ingest
// dedupe read and leave two ledger rows. Only the earliest row of such a pair
// is drafted. Same test and same window as the ingest dedupe in replysla.ts
// (DEDUPE_WINDOW_MIN), repeated here because that module cannot be imported.
const TWIN_WINDOW_MIN = 10;

const set = (v: string | undefined): boolean => typeof v === "string" && v.trim() !== "";

/** Spec rule 2. Every one of the four must be non-blank; `missing` names the
 *  ones that are not (names only, never values). */
export function isAiDraftConfigured(env: Env): { configured: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!set(env.JETHATCH_API_KEY)) missing.push("JETHATCH_API_KEY");
  if (!set(env.AIDRAFT_BOARD_ID)) missing.push("AIDRAFT_BOARD_ID");
  if (!set(env.AIDRAFT_AGENT_ID)) missing.push("AIDRAFT_AGENT_ID");
  if (!set(env.AIDRAFT_INGEST_TOKEN)) missing.push("AIDRAFT_INGEST_TOKEN");
  return { configured: missing.length === 0, missing };
}

/** The same read, but a D1 failure THROWS. The drain uses this one: there, an
 *  unreadable switch must leave the row queued, not cancel it as switched off. */
async function loadAiSettings(env: Env): Promise<AiSettings> {
  const res = await env.DB.prepare(
    `SELECT key, value FROM sdr_settings
      WHERE key IN ('ai_responder.enabled', 'ai_responder.types', 'ai_responder.workspaces',
                    'ai_responder.campaigns', 'ai_responder.daily_cap')`,
  ).all<SettingRow>();
  return parseAiSettings(res.results ?? []);
}

/** The five ai_responder.* settings. Any failure reads as OFF. */
export async function readAiSettings(env: Env): Promise<AiSettings> {
  try {
    return await loadAiSettings(env);
  } catch {
    return parseAiSettings([]);
  }
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Plan A3. 43 characters. Throws when AIDRAFT_INGEST_TOKEN is blank, so a
 *  token is never derived from an empty key; callers check configuration
 *  first. */
export async function draftTokenFor(env: Env, deadlineId: number, createdAtIso: string): Promise<string> {
  const secret = env.AIDRAFT_INGEST_TOKEN;
  if (!set(secret)) throw new Error("aidraft_ingest_token_unset");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${TOKEN_VERSION}|${deadlineId}|${createdAtIso}`));
  return base64url(new Uint8Array(mac));
}

/** What is stored: SHA-256 hex of the token, never the token. */
export function tokenHashFor(token: string): Promise<string> {
  return sha256Hex(token);
}

/** The reply row as ingest knows it. `body` is the full reply text. */
export interface AiDraftSource extends DraftCandidate {
  id: number;
  lead_email: string;
}

/** Queue the one automatic draft for a reply that was just recorded.
 *  NEVER THROWS and makes no outbound request. Refusals are silent (most
 *  replies do not qualify); a queued row and a failure are logged. The
 *  knowledge base check (rule 10: at least one live entry for `all` or this
 *  workspace) and the one-per-reply guard are inside the INSERT. */
export async function enqueueAiDraft(env: Env, row: AiDraftSource, now: Date): Promise<void> {
  try {
    if (!isAiDraftConfigured(env).configured) return;
    const q = qualifiesForDraft(row, await readAiSettings(env), "auto");
    if (!q.ok) return;
    const ws = row.workspace.trim().toLowerCase();
    const at = now.toISOString();
    const hash = await tokenHashFor(await draftTokenFor(env, row.id, at));
    const res = await env.DB.prepare(
      `INSERT INTO sdr_ai_drafts
         (deadline_id, attempt, "trigger", status, workspace, lead_email, qualified_type, token_hash,
          next_attempt_at, created_at, updated_at)
       SELECT ?1, 1, 'auto', 'queued', ?2, ?3, ?4, ?5, ?6, ?6, ?6
        WHERE NOT EXISTS (SELECT 1 FROM sdr_ai_drafts WHERE deadline_id = ?1)
          AND NOT EXISTS (SELECT 1 FROM sdr_reply_deadlines me
                            JOIN sdr_reply_deadlines o
                              ON o.lead_email = me.lead_email AND o.id < me.id
                             AND ((me.email_id IS NOT NULL AND o.email_id = me.email_id)
                                  OR ABS(julianday(o.received_at) - julianday(me.received_at)) * 1440 <= ?7)
                           WHERE me.id = ?1)
          AND EXISTS (SELECT 1 FROM sdr_ai_kb
                       WHERE deleted_at IS NULL AND active = 1 AND TRIM(content) <> ''
                         AND LOWER(scope) IN ('all', ?2))`,
    ).bind(row.id, ws, row.lead_email, q.type, hash, at, TWIN_WINDOW_MIN).run();
    if ((res.meta.changes ?? 0) === 1) {
      console.log(`${LOG} ${JSON.stringify({ queued: true, deadline_id: row.id, workspace: ws, type: q.type })}`);
    }
  } catch (err) {
    console.warn(`${LOG} ${JSON.stringify({ enqueue_failed: true, deadline_id: row?.id ?? null, error: String(err).slice(0, 160) })}`);
  }
}

// ── THE CARD DRAIN (minute cron) ─────────────────────────────────────────────
//
// One queued row becomes exactly ONE JetHatch card. D1 has no multi-statement
// transactions, so every step is one guarded UPDATE ... WHERE status =
// '<expected>', and a step whose changes !== 1 is a no-op.
//
// The row is CLAIMED before any request leaves: the claim pushes
// next_attempt_at one minute ahead, which is the lease. The drain stops
// starting rows after DRAIN_BUDGET_MS, so a slow upstream cannot carry a row
// past its lease into the next tick's claim (that would be a second card).
//
// A create whose answer was never read is marked `create_ambiguous` and is
// looked up on the board by its title reference before any second POST.
//
// The Instantly read is GET only and bounded. It has its own code here:
// handleLeadThread's cache, cool-down and retry sleeps are wrong for a cron,
// and its module cannot be imported (see the import rule above).

const DRAIN_BUDGET_MS = 25_000;
const THREAD_TIMEOUT_MS = 8_000;
const CARD_TIMEOUT_MS = 10_000;
const PRUNE_DAYS = 90;
const PRUNE_KEY = "ai_responder.pruned_at";
const AMBIGUOUS = "create_ambiguous";
const UNAVAILABLE = "jethatch_unavailable";
const USER_AGENT = "OutboundDeck/1.0";
const PRIORITY_TYPES: readonly string[] = ["demo_request", "meeting_request"];
const TERMINAL_CODES: readonly string[] = ["jethatch_key_rejected", "jethatch_board_not_found", "jethatch_card_invalid"];

interface QueuedDraft {
  id: number;
  deadline_id: number;
  attempt: number;
  trigger: string;
  workspace: string;
  lead_email: string;
  qualified_type: string | null;
  prior_feedback: string | null;
  error: string | null;
  create_attempts: number;
  created_at: string;
}

interface ReplyRow extends DraftCandidate {
  email_id: string | null;
  eaccount: string | null;
  received_at: string | null;
  campaign_name: string | null;
}

const changed = (res: { meta: { changes?: number } }): boolean => (res.meta.changes ?? 0) === 1;
const minutesFrom = (now: Date, minutes: number): string => new Date(now.getTime() + minutes * 60_000).toISOString();

/** queued -> cancelled | failed. `bump` counts a card-creation try. */
async function settle(env: Env, id: number, status: "cancelled" | "failed", error: string, at: string, bump = 0): Promise<boolean> {
  return changed(await env.DB.prepare(
    `UPDATE sdr_ai_drafts SET status = ?2, error = ?3, create_attempts = create_attempts + ?4, updated_at = ?5
      WHERE id = ?1 AND status = 'queued'`,
  ).bind(id, status, error, bump, at).run());
}

/** A retryable failure: the row stays queued on the next rung of
 *  AIDRAFT_CREATE_BACKOFF_MINUTES (+1 min, +5 min); the third one is final
 *  with `finalCode`. `mark` replaces the stored error when given. */
async function retryOrFail(env: Env, d: QueuedDraft, now: Date, finalCode: string, mark: string | null): Promise<void> {
  const at = now.toISOString();
  if (d.create_attempts + 1 >= AIDRAFT_CREATE_BACKOFF_MINUTES.length) {
    await settle(env, d.id, "failed", finalCode, at, 1);
    return;
  }
  await env.DB.prepare(
    `UPDATE sdr_ai_drafts SET create_attempts = create_attempts + 1, error = COALESCE(?2, error),
            next_attempt_at = ?3, updated_at = ?4
      WHERE id = ?1 AND status = 'queued'`,
  ).bind(d.id, mark, minutesFrom(now, AIDRAFT_CREATE_BACKOFF_MINUTES[d.create_attempts] ?? 1), at).run();
}

/** queued -> drafting, with what JetHatch said about the card. */
async function toDrafting(env: Env, id: number, card: JhCardCreated, at: string): Promise<boolean> {
  return changed(await env.DB.prepare(
    `UPDATE sdr_ai_drafts SET status = 'drafting', board_id = ?2, card_id = ?3, card_number = ?4,
            card_session_id = ?5, card_created_at = ?6, error = NULL, updated_at = ?6
      WHERE id = ?1 AND status = 'queued'`,
  ).bind(id, env.AIDRAFT_BOARD_ID ?? null, card.id, card.org_task_number, card.chat_session_id, at).run());
}

function stripTags(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface ThreadRead { ok: boolean; messages: ThreadMessage[]; campaign: string | null }

/** ONE bounded GET of the lead's thread (plan A4). Never throws; a missing
 *  key, a non-2xx, a timeout or unreadable JSON is `ok: false`. The campaign
 *  is the one on the reply itself, else on the newest message that has one,
 *  named through the cold-campaign cache as handleLeadThread does. */
async function readThread(env: Env, d: QueuedDraft, replyEmailId: string | null): Promise<ThreadRead> {
  const none: ThreadRead = { ok: false, messages: [], campaign: null };
  const ws = d.workspace.toLowerCase();
  // Inlume is a campaign group inside the Westpeak workspace.
  const key = instantlyKey(env, ws === "inlume" ? "westpeak" : ws);
  if (!key) return none;
  let items: Array<Record<string, unknown>>;
  try {
    const res = await fetch(
      `${env.INSTANTLY_API_BASE || "https://api.instantly.ai"}/api/v2/emails?lead=${encodeURIComponent(d.lead_email)}&limit=100`,
      { headers: { Authorization: `Bearer ${key}`, "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(THREAD_TIMEOUT_MS) },
    );
    if (!res.ok) return none;
    const body = await res.json() as { items?: unknown };
    items = (Array.isArray(body?.items) ? body.items : []).filter((x) => x && typeof x === "object") as Array<Record<string, unknown>>;
  } catch {
    return none;
  }
  const ts = (x: Record<string, unknown>): string => String(x.timestamp_email || x.timestamp_created || "");
  const messages: ThreadMessage[] = items.map((x) => {
    const b = (x.body || {}) as { text?: string; html?: string };
    return {
      id: String(x.id || ""),
      direction: x.ue_type === 2 ? "in" : "out",
      at: ts(x),
      from: String(x.from_address_email || ""),
      subject: String(x.subject || ""),
      body: String(b.text || stripTags(String(b.html || "")) || ""),
    };
  });
  const withCampaign = items.filter((x) => x.campaign_id).sort((a, b) => ts(a).localeCompare(ts(b)));
  const source = withCampaign.find((x) => replyEmailId && String(x.id) === replyEmailId) ?? withCampaign[withCampaign.length - 1];
  let campaign: string | null = null;
  if (source) {
    try {
      const row = await env.DB.prepare("SELECT name FROM sdr_cold_campaigns WHERE campaign_id = ?")
        .bind(String(source.campaign_id)).first<{ name: string | null }>();
      campaign = row?.name?.trim() || null;
    } catch {
      campaign = null;
    }
  }
  return { ok: true, messages, campaign };
}

/** One claimed row, in the order: still wanted, ambiguous create resolved,
 *  knowledge base, thread and campaign, card. Throws only on a D1 error; the
 *  row then stays queued and its lease brings it back in a minute. */
async function drainOne(env: Env, d: QueuedDraft, now: Date): Promise<void> {
  const at = now.toISOString();
  const settings = await loadAiSettings(env);
  if (!settings.enabled) { await settle(env, d.id, "cancelled", "switch_off", at); return; }
  const reply = await env.DB.prepare(
    `SELECT workspace, state, response_type, tag, preview, email_id, eaccount, received_at, campaign_name
       FROM sdr_reply_deadlines WHERE id = ?`,
  ).bind(d.deadline_id).first<ReplyRow>();
  if (reply?.state === "answered") { await settle(env, d.id, "cancelled", "answered", at); return; }
  // Rules 1, 7 and 8 again (negative, do-not-contact, non-human, excluded
  // workspace): the row may have been retagged since it was queued.
  if (!reply || !qualifiesForDraft(reply, settings, "redraft").ok) {
    await settle(env, d.id, "cancelled", "negative", at);
    return;
  }
  if (d.trigger === "auto") {
    // Rule 9. The count and the cancel are one statement.
    const capped = changed(await env.DB.prepare(
      `UPDATE sdr_ai_drafts SET status = 'cancelled', error = 'daily_cap_reached', updated_at = ?2
        WHERE id = ?1 AND status = 'queued'
          AND (SELECT COUNT(*) FROM sdr_ai_drafts WHERE card_created_at >= ?3) >= ?4`,
    ).bind(d.id, at, `${at.slice(0, 10)}T00:00:00.000Z`, settings.daily_cap).run());
    if (capped) return;
  }

  if (d.error === AMBIGUOUS) {
    const ref = cardReference(d.deadline_id, d.attempt);
    const listed = await listBoardCards(env, env.AIDRAFT_BOARD_ID, ref);
    // The board could not be read, or not to its end (more cards than the
    // list will page through), so whether the card exists is unknown: no
    // POST on this try.
    if (!listed.ok) { await retryOrFail(env, d, now, UNAVAILABLE, null); return; }
    const card = listed.data.find((c) => c.title.includes(ref));
    if (card) { await toDrafting(env, d.id, card, at); return; }
  }

  const kbRows = await env.DB.prepare(
    `SELECT id, title, category, scope, content, active, deleted_at, updated_at
       FROM sdr_ai_kb WHERE deleted_at IS NULL AND active = 1`,
  ).all<KbEntry>();
  const kb = selectKbEntries(kbRows.results ?? [], d.workspace);
  if (kb.length === 0) { await settle(env, d.id, "failed", "kb_empty", at); return; }

  const thread = await readThread(env, d, reply.email_id);
  const campaign = thread.campaign ?? (reply.campaign_name?.trim() || null);
  if (settings.campaigns.length > 0) {
    if (!campaign) { await retryOrFail(env, d, now, "campaign_unknown", null); return; }
    if (!campaignMatches(campaign, settings.campaigns)) {
      await settle(env, d.id, "cancelled", "campaign_not_selected", at);
      return;
    }
  }
  const shaped = shapeThread(thread.ok ? thread.messages : null, reply.preview);
  const type = d.qualified_type ?? "";
  const description = buildCardDescription({
    draft_id: d.id,
    draft_token: await draftTokenFor(env, d.deadline_id, d.created_at),
    app_base_url: env.APP_BASE_URL,
    workspace: d.workspace,
    response_type: type,
    lead_email: d.lead_email,
    mailbox: reply.eaccount,
    campaign_name: campaign,
    prior_feedback: d.prior_feedback,
    reply_email_id: reply.email_id,
    received_at: reply.received_at,
    thread: shaped,
    kb,
  });
  const noted = changed(await env.DB.prepare(
    `UPDATE sdr_ai_drafts SET kb_sent = ?2, campaign_name = ?3, thread_partial = ?4, updated_at = ?5
      WHERE id = ?1 AND status = 'queued'`,
  ).bind(d.id, JSON.stringify(kb.map((e) => ({ id: e.id, title: e.title, category: e.category }))),
    campaign, shaped.partial ? 1 : 0, at).run());
  if (!noted) return;

  const res = await createBoardCard(env, env.AIDRAFT_BOARD_ID, {
    title: buildCardTitle(d.lead_email, d.deadline_id, d.attempt),
    description,
    owner: "agent",
    assignee_agent_id: env.AIDRAFT_AGENT_ID ?? "",
    priority: PRIORITY_TYPES.includes(type) ? 1 : 0,
  }, AbortSignal.timeout(CARD_TIMEOUT_MS));
  if (res.ok) {
    await toDrafting(env, d.id, res.data, at);
    console.log(`${LOG} ${JSON.stringify({ card_created: true, draft_id: d.id, deadline_id: d.deadline_id, card: res.data.org_task_number })}`);
    // A card created into backlog does not start by itself (verified live on
    // 2026-12-01), so the drain starts it. A failure here is NOT fatal: the
    // card exists, the row is already `drafting`, and the timeout will fail
    // the attempt with a reason a person can act on.
    const started = await startBoardCard(env, env.AIDRAFT_BOARD_ID, res.data.id, AbortSignal.timeout(CARD_TIMEOUT_MS));
    if (!started.ok) {
      console.warn(`${LOG} ${JSON.stringify({ card_start_failed: true, draft_id: d.id, card: res.data.org_task_number, error: started.detail.slice(0, 160) })}`);
    }
    return;
  }
  const code = res.detail.split(":")[0];
  console.warn(`${LOG} ${JSON.stringify({ card_failed: true, draft_id: d.id, error: res.detail.slice(0, 160) })}`);
  if (code === "jethatch_unconfigured") return;
  if (code === "jethatch_unreachable") {
    // Sent, answer never read: the card may exist. Resolved by title next time.
    await retryOrFail(env, d, now, UNAVAILABLE, AMBIGUOUS);
  } else if (code === "jethatch_rate_limited" || /^jethatch_5\d\d$/.test(code)) {
    await retryOrFail(env, d, now, UNAVAILABLE, null);
  } else {
    // 401/403, 404, 422, and any other 4xx: the same card gets the same answer.
    await settle(env, d.id, "failed", TERMINAL_CODES.includes(code) ? code : "jethatch_card_invalid", at, 1);
  }
}

/** Once per UTC day: drop attempts older than PRUNE_DAYS. The day gate is one
 *  upsert that changes a row only on the first call of the day. Never throws. */
async function pruneOldDrafts(env: Env, now: Date): Promise<void> {
  try {
    const at = now.toISOString();
    const first = changed(await env.DB.prepare(
      `INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?1, ?2, NULL, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE sdr_settings.value IS NOT excluded.value`,
    ).bind(PRUNE_KEY, at.slice(0, 10), at).run());
    if (!first) return;
    const res = await env.DB.prepare("DELETE FROM sdr_ai_drafts WHERE created_at < ?")
      .bind(minutesFrom(now, -PRUNE_DAYS * 24 * 60)).run();
    if ((res.meta.changes ?? 0) > 0) console.log(`${LOG} ${JSON.stringify({ pruned: res.meta.changes })}`);
  } catch (err) {
    console.warn(`${LOG} ${JSON.stringify({ prune_failed: true, error: String(err).slice(0, 160) })}`);
  }
}

/** The minute-cron drain. NEVER THROWS. Not configured -> returns before
 *  anything is claimed (no attempt burned, rows stay queued). Then: time out
 *  silent cards, claim up to AIDRAFT_CLAIM_LIMIT due rows, work them one
 *  after another, prune once a day. */
export async function runAiDraftDrain(env: Env, now: Date = new Date()): Promise<void> {
  try {
    if (!isAiDraftConfigured(env).configured) return;
    const started = Date.now();
    const at = now.toISOString();
    await env.DB.prepare(
      `UPDATE sdr_ai_drafts SET status = 'failed', error = 'timed_out', updated_at = ?1
        WHERE status = 'drafting' AND card_created_at < ?2`,
    ).bind(at, minutesFrom(now, -AIDRAFT_TIMEOUT_MINUTES)).run();

    const due = await env.DB.prepare(
      `SELECT id, deadline_id, attempt, "trigger" AS "trigger", workspace, lead_email, qualified_type,
              prior_feedback, error, create_attempts, created_at
         FROM sdr_ai_drafts
        WHERE status = 'queued' AND next_attempt_at <= ?1
        ORDER BY next_attempt_at, id LIMIT ?2`,
    ).bind(at, AIDRAFT_CLAIM_LIMIT).all<QueuedDraft>();
    const claimed: QueuedDraft[] = [];
    for (const d of due.results ?? []) {
      // The claim is the lease: a second drain sees next_attempt_at in the
      // future and leaves the row alone.
      const res = await env.DB.prepare(
        `UPDATE sdr_ai_drafts SET next_attempt_at = ?2, claimed_at = ?3, updated_at = ?3
          WHERE id = ?1 AND status = 'queued' AND next_attempt_at <= ?3`,
      ).bind(d.id, minutesFrom(now, 1), at).run();
      if (changed(res)) claimed.push(d);
    }
    for (const d of claimed) {
      if (Date.now() - started > DRAIN_BUDGET_MS) break;
      try {
        await drainOne(env, d, now);
      } catch (err) {
        console.warn(`${LOG} ${JSON.stringify({ drain_row_failed: true, draft_id: d.id, error: String(err).slice(0, 160) })}`);
      }
    }
    await pruneOldDrafts(env, now);
  } catch (err) {
    console.warn(`${LOG} ${JSON.stringify({ drain_failed: true, error: String(err).slice(0, 160) })}`);
  }
}

// ── POST /api/ingest/ai-draft: the drafting agent's callback ─────────────────
//
// The agent posts the text it wrote; this handler STORES it. It sends
// nothing. Two credentials are needed: the route bearer (AIDRAFT_INGEST_TOKEN,
// which opens this route and no other) and the per-draft token printed on the
// card, so one leaked card cannot overwrite another reply's draft.
//
// The reply guard runs here so a person sees a refusal before they open the
// draft. It is called WITHOUT deal_id, price_gate and lead_timezone, on
// purpose: with no deal the guard does no owner lookup, knows no pipeline and
// so cannot reach auto-booking. It only reads. Never add those fields here;
// the send path runs the full guard again when a person sends.

const DRAFT_MIN_CHARS = 12;
const DRAFT_MAX_CHARS = 20_000;
const SUBJECT_MAX_CHARS = 500;
const NOTES_MAX_CHARS = 500;
const AGENT_ERROR_MAX_CHARS = 80;
const INSTRUCTION_MAX_CHARS = 4_000;
const TOKEN_MAX_CHARS = 200;
const TIMED_OUT = "timed_out";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const clip = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s.slice(0, max);
};

interface CallbackRow {
  id: number;
  deadline_id: number;
  attempt: number;
  status: string;
  error: string | null;
  token_hash: string;
  workspace: string;
  lead_email: string;
  kb_sent: string | null;
  newest_attempt: number;
}

/** Ids the agent says it used, kept only when that entry was on the card. */
function filterKbUsed(reported: unknown, kbSent: string | null): number[] {
  const sent = new Set<number>();
  try {
    const parsed: unknown = JSON.parse(kbSent ?? "[]");
    if (Array.isArray(parsed)) {
      for (const e of parsed) {
        const id = (e as { id?: unknown } | null)?.id;
        if (typeof id === "number" && Number.isInteger(id)) sent.add(id);
      }
    }
  } catch {
    // An unreadable kb_sent means nothing can be confirmed as sent.
  }
  const used: number[] = [];
  for (const v of Array.isArray(reported) ? reported : []) {
    const id = typeof v === "number" ? v : typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : NaN;
    if (Number.isInteger(id) && sent.has(id) && !used.includes(id)) used.push(id);
  }
  return used;
}

interface GuardOutcome {
  state: "allowed" | "refused" | "unchecked";
  action: string | null;
  instruction: string | null;
}

/** Never throws. A guard that throws, or takes longer than
 *  AIDRAFT_GUARD_CAP_MS, leaves the draft `unchecked`: the person still gets
 *  the text, and the send path checks it again. */
async function guardDraft(env: Env, row: CallbackRow, text: string): Promise<GuardOutcome> {
  const unchecked: GuardOutcome = { state: "unchecked", action: null, instruction: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await env.DB.prepare("SELECT email_id, preview FROM sdr_reply_deadlines WHERE id = ?")
      .bind(row.deadline_id).first<{ email_id: string | null; preview: string | null }>();
    // ONLY these four fields. No deal_id, no price_gate, no lead_timezone.
    const fields: Record<string, unknown> = {
      workspace: row.workspace,
      lead_email: row.lead_email,
      agent: "ai-draft",
      reply_to_uuid: reply?.email_id ?? null,
    };
    const inbound = reply?.preview ?? "";
    const guard: Promise<GuardResult | null> = Promise.resolve()
      .then(() => evaluateDraft(env, fields, inbound, text))
      .catch(() => null);
    const cap = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), AIDRAFT_GUARD_CAP_MS); });
    const result = await Promise.race([guard, cap]);
    if (result === null || typeof result.allow !== "boolean") return unchecked;
    if (result.allow) return { state: "allowed", action: null, instruction: null };
    return {
      state: "refused",
      action: typeof result.action === "string" ? result.action.slice(0, 80) : "refused",
      instruction: typeof result.instruction === "string" ? result.instruction.slice(0, INSTRUCTION_MAX_CHARS) : null,
    };
  } catch {
    return unchecked;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface CallbackWrite {
  status: "ready" | "refused" | "failed";
  error: string | null;
  text: string | null;
  subject: string | null;
  kbUsed: string | null;
  guard: GuardOutcome | null;
  notes: string | null;
  draftedAt: string | null;
}

/** The one guarded transition: only from `drafting`, or from a timed-out
 *  failure (a late answer), and only while this is the newest attempt. */
async function storeCallback(env: Env, row: CallbackRow, w: CallbackWrite, at: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE sdr_ai_drafts
        SET status = ?2, error = ?3, draft_text = ?4, draft_subject = ?5, kb_used = ?6, guard_state = ?7,
            guard_action = ?8, guard_instruction = ?9, agent_notes = ?10, drafted_at = ?11, updated_at = ?12
      WHERE id = ?1
        AND (status = 'drafting' OR (status = 'failed' AND error = '${TIMED_OUT}'))
        AND attempt = (SELECT MAX(attempt) FROM sdr_ai_drafts WHERE deadline_id = ?13)`,
  ).bind(
    row.id, w.status, w.error, w.text, w.subject, w.kbUsed, w.guard?.state ?? null,
    w.guard?.action ?? null, w.guard?.instruction ?? null, w.notes, w.draftedAt, at, row.deadline_id,
  ).run();
  return changed(res);
}

async function answerDuplicate(env: Env, id: number, known: string): Promise<Response> {
  const now = await env.DB.prepare("SELECT status FROM sdr_ai_drafts WHERE id = ?").bind(id).first<{ status: string }>();
  return json({ ok: true, duplicate: true, status: now?.status ?? known });
}

export async function handleAiDraftIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  const route = "ai-draft";
  if (request.method !== "POST") {
    await recordRejection(env, route, "method_not_allowed", { detail: request.method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  // Before the body is read: an unauthenticated caller learns nothing about
  // what a valid body looks like.
  if (!aiDraftBearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const b = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const draftId = typeof b.draft_id === "number" ? b.draft_id
    : typeof b.draft_id === "string" && /^\d{1,12}$/.test(b.draft_id.trim()) ? Number(b.draft_id.trim()) : NaN;
  const token = typeof b.draft_token === "string" ? b.draft_token.trim() : "";
  if (!Number.isInteger(draftId) || draftId <= 0 || token === "" || token.length > TOKEN_MAX_CHARS
    || (b.status !== "drafted" && b.status !== "failed")) {
    return json({ ok: false, error: "bad_input" }, 400);
  }

  try {
    const row = await env.DB.prepare(
      `SELECT d.id, d.deadline_id, d.attempt, d.status, d.error, d.token_hash, d.workspace, d.lead_email, d.kb_sent,
              (SELECT MAX(attempt) FROM sdr_ai_drafts WHERE deadline_id = d.deadline_id) AS newest_attempt
         FROM sdr_ai_drafts d WHERE d.id = ?`,
    ).bind(draftId).first<CallbackRow>();
    // One answer for "no such draft" and "wrong token", so the route cannot
    // be used to find out which draft ids exist.
    if (!row || !timingSafeEqual(await tokenHashFor(token), row.token_hash)) {
      await recordRejection(env, route, "unknown_draft", {}, false);
      return json({ ok: true, ignored: "unknown_draft" }, 202);
    }
    if (row.status === "ready" || row.status === "refused") {
      return json({ ok: true, duplicate: true, status: row.status });
    }
    if (row.attempt !== row.newest_attempt) return json({ ok: true, ignored: "superseded" });
    // Any other state (queued, cancelled, a failure that is not a timeout)
    // is not waiting for an answer: nothing changes.
    if (row.status !== "drafting" && !(row.status === "failed" && row.error === TIMED_OUT)) {
      return json({ ok: true, duplicate: true, status: row.status });
    }
    return await applyCallback(env, row, b, now);
  } catch (err) {
    console.warn(`${LOG} ${JSON.stringify({ callback_failed: true, draft_id: draftId, error: String(err).slice(0, 160) })}`);
    return json({ ok: false, error: "aidraft_unavailable" }, 503);
  }
}

async function applyCallback(env: Env, row: CallbackRow, b: Record<string, unknown>, now: Date): Promise<Response> {
  const at = now.toISOString();
  const notes = clip(b.notes, NOTES_MAX_CHARS);
  const empty: CallbackWrite = {
    status: "failed", error: null, text: null, subject: null, kbUsed: null, guard: null, notes, draftedAt: null,
  };

  if (b.status === "failed") {
    // `timed_out` is this side's own code and reopens the row for a late
    // answer, so the agent cannot set it.
    const code = clip(b.error, AGENT_ERROR_MAX_CHARS) ?? "agent_failed";
    const error = code === TIMED_OUT ? "agent_timed_out" : code;
    if (!(await storeCallback(env, row, { ...empty, error }, at))) return answerDuplicate(env, row.id, row.status);
    console.log(`${LOG} ${JSON.stringify({ callback: true, draft_id: row.id, status: "failed", error })}`);
    return json({ ok: true, draft_id: row.id, status: "failed" });
  }

  const text = typeof b.body_text === "string" ? b.body_text : "";
  if (text.trim().length < DRAFT_MIN_CHARS || text.length > DRAFT_MAX_CHARS) {
    if (!(await storeCallback(env, row, { ...empty, error: "draft_invalid" }, at))) return answerDuplicate(env, row.id, row.status);
    console.log(`${LOG} ${JSON.stringify({ callback: true, draft_id: row.id, status: "failed", error: "draft_invalid" })}`);
    return json({ ok: true, draft_id: row.id, status: "failed" });
  }

  const guard = await guardDraft(env, row, text);
  const status = guard.state === "refused" ? "refused" : "ready";
  const stored = await storeCallback(env, row, {
    status, error: null, text, subject: clip(b.subject, SUBJECT_MAX_CHARS),
    kbUsed: JSON.stringify(filterKbUsed(b.kb_used, row.kb_sent)), guard, notes, draftedAt: at,
  }, at);
  if (!stored) return answerDuplicate(env, row.id, row.status);
  console.log(`${LOG} ${JSON.stringify({ callback: true, draft_id: row.id, status, guard: guard.state, action: guard.action })}`);
  return json({
    ok: true, draft_id: row.id, status,
    guard: {
      allow: guard.state !== "refused",
      action: guard.state === "refused" ? guard.action : guard.state === "allowed" ? "none" : "unchecked",
      instruction: guard.instruction,
    },
  });
}

// ── LEAD DASHBOARD READS, REDRAFT AND "USED" (D1 only) ─────────────────────
//
// What the Lead Dashboard handlers share. Nothing below makes an outbound
// request: Redraft only writes a queued row, and the minute cron above makes
// the card. A draft on a row that may no longer have one (retagged Negative
// or Do Not Contact) is hidden by every read here, so the list, the poll and
// the composer agree. The Redraft guards live inside ONE INSERT because D1
// has no multi-statement transactions: two clicks at once create one attempt.

const PRIOR_FEEDBACK_MAX_CHARS = 1_000;
const ALWAYS_ON: AiSettings = { ...parseAiSettings([]), enabled: true };
const dayStart = (at: string): string => `${at.slice(0, 10)}T00:00:00.000Z`;
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Rules 1, 7 and 8 with the switch left out: may this row have a draft? */
export function isDraftable(row: DraftCandidate | null | undefined): boolean {
  return qualifiesForDraft(row, ALWAYS_ON, "redraft").ok;
}

type SummaryRow = DraftRow & DraftCandidate & { deadline_id: number };

/** Newest attempt per row id -> its summary (never the text). THROWS on a D1
 *  error: the list catches it and still loads. The ids travel as ONE bound
 *  JSON array, because D1 caps bound parameters at 100 and a page holds 500.
 *  `error` is told for a failed attempt only: a queued row can carry the
 *  drain's own `create_ambiguous` mark, which is not a failure. A hidden or
 *  cancelled draft maps to null; a row with no attempt is absent. */
export async function readDraftSummaries(env: Env, ids: readonly number[]): Promise<Map<number, DraftView | null>> {
  const out = new Map<number, DraftView | null>();
  if (!ids.length) return out;
  const res = await env.DB.prepare(
    `SELECT d.deadline_id, d.id, d.status, d.attempt, d."trigger" AS "trigger", d.updated_at, d.used_at, d.used_edited,
            CASE WHEN d.status = 'failed' THEN d.error END AS error,
            r.workspace, r.state, r.response_type, r.tag, r.preview, r.answered_at
       FROM json_each(?1) j
       JOIN sdr_reply_deadlines r ON r.id = j.value
       JOIN sdr_ai_drafts d ON d.deadline_id = r.id
      WHERE d.id = (SELECT MAX(id) FROM sdr_ai_drafts WHERE deadline_id = r.id)`,
  ).bind(JSON.stringify(ids)).all<SummaryRow>();
  for (const r of res.results ?? []) out.set(r.deadline_id, isDraftable(r) ? draftView(r, awaitingReply(r)) : null);
  return out;
}

/** The columns of the newest attempt the composer reads. */
export interface DraftFull extends DraftRow {
  created_at: string;
  draft_subject: string | null;
  draft_text: string | null;
  kb_sent: string | null;
  kb_used: string | null;
  guard_state: string | null;
  guard_action: string | null;
  guard_instruction: string | null;
  agent_notes: string | null;
}

export async function readNewestDraft(env: Env, deadlineId: number): Promise<DraftFull | null> {
  return env.DB.prepare(
    `SELECT id, status, attempt, "trigger" AS "trigger", created_at, updated_at, used_at, used_edited, error,
            draft_subject, draft_text, kb_sent, kb_used, guard_state, guard_action, guard_instruction, agent_notes
       FROM sdr_ai_drafts WHERE deadline_id = ?1 ORDER BY id DESC LIMIT 1`,
  ).bind(deadlineId).first<DraftFull>();
}

export interface KbChip { id: number; title: string; category: string; exists: boolean }

const jsonList = (s: string | null): unknown[] => {
  try {
    const v: unknown = JSON.parse(s ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** kb_used ids -> chips. Title and category come from `kb_sent` (what the
 *  card carried), so an entry edited or deleted later still shows the title
 *  the draft used; `exists` says whether it is still there to link to. */
export async function resolveKbUsed(env: Env, d: Pick<DraftFull, "kb_sent" | "kb_used">): Promise<KbChip[]> {
  const used = jsonList(d.kb_used).filter((v): v is number => Number.isInteger(v));
  if (!used.length) return [];
  const sent = new Map<number, { title: string; category: string }>();
  for (const e of jsonList(d.kb_sent)) {
    const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
    if (Number.isInteger(o.id)) sent.set(o.id as number, { title: String(o.title ?? ""), category: String(o.category ?? "") });
  }
  const live = await env.DB.prepare(
    "SELECT id FROM sdr_ai_kb WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?1))",
  ).bind(JSON.stringify(used)).all<{ id: number }>();
  const alive = new Set((live.results ?? []).map((r) => r.id));
  return used.filter((id) => sent.has(id)).map((id) => ({ id, ...sent.get(id)!, exists: alive.has(id) }));
}

export interface RedraftBlock { code: string; status: number; retry_in_s: number }
const blocked = (code: string, status: number, retry_in_s = 0): RedraftBlock => ({ code, status, retry_in_s });

/** The first reason a Redraft is refused, in the order of spec 4.5, or null.
 *  Also what the composer shows as can_redraft / can_draft. THROWS on a D1
 *  error (an unreadable switch alone reads as OFF, like everywhere else). */
export async function redraftBlock(env: Env, row: AiDraftSource, now: Date): Promise<RedraftBlock | null> {
  const settings = await readAiSettings(env);
  if (!settings.enabled) return blocked("ai_responder_off", 409);
  if (!isAiDraftConfigured(env).configured) return blocked("jethatch_unconfigured", 503);
  if (!isDraftable(row)) return blocked("not_draftable", 422);
  const s = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM sdr_ai_kb
              WHERE deleted_at IS NULL AND active = 1 AND TRIM(content) <> '' AND LOWER(scope) IN ('all', ?2)) AS kb,
            (SELECT status FROM sdr_ai_drafts WHERE deadline_id = ?1 ORDER BY id DESC LIMIT 1) AS status,
            (SELECT created_at FROM sdr_ai_drafts WHERE deadline_id = ?1 ORDER BY id DESC LIMIT 1) AS created_at,
            (SELECT COALESCE(MAX(attempt), 0) FROM sdr_ai_drafts WHERE deadline_id = ?1) AS attempts,
            (SELECT COUNT(*) FROM sdr_ai_drafts WHERE card_created_at >= ?3) AS cards`,
  ).bind(row.id, row.workspace.trim().toLowerCase(), dayStart(now.toISOString()))
    .first<{ kb: number; status: string | null; created_at: string | null; attempts: number; cards: number }>();
  if (!s || !s.kb) return blocked("kb_empty", 422);
  if (s.status === "queued" || s.status === "drafting") return blocked("draft_in_progress", 409);
  const wait = s.created_at
    ? Math.ceil((Date.parse(s.created_at) + AIDRAFT_REDRAFT_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000)
    : 0;
  if (wait > 0) return blocked("redraft_cooldown", 429, wait);
  if (s.attempts >= AIDRAFT_MAX_ATTEMPTS) return blocked("attempt_limit", 409);
  if (s.cards >= settings.daily_cap) return blocked("daily_cap_reached", 409);
  return null;
}

export interface RedraftCreated { id: number; status: string; attempt: number; trigger: string }

/** The next attempt for a row, queued, or null when a guard inside the
 *  statement refused (the caller re-reads redraftBlock for the code). The
 *  in-progress, attempt-limit, cooldown, daily-cap and switch guards and the
 *  attempt number are all in the ONE statement. The token is derived from
 *  this row's own created_at, so the drain can rebuild it. */
export async function insertRedraft(env: Env, row: AiDraftSource, requestedBy: string, now: Date): Promise<RedraftCreated | null> {
  const q = qualifiesForDraft(row, ALWAYS_ON, "redraft");
  if (!q.ok) return null;
  const settings = await readAiSettings(env);
  const at = now.toISOString();
  const hash = await tokenHashFor(await draftTokenFor(env, row.id, at));
  const cutoff = new Date(now.getTime() - AIDRAFT_REDRAFT_COOLDOWN_SECONDS * 1000).toISOString();
  const res = await env.DB.prepare(
    `INSERT INTO sdr_ai_drafts
       (deadline_id, attempt, "trigger", requested_by, status, workspace, lead_email, qualified_type, token_hash,
        prior_feedback, next_attempt_at, created_at, updated_at)
     SELECT ?1, (SELECT COALESCE(MAX(attempt), 0) + 1 FROM sdr_ai_drafts WHERE deadline_id = ?1),
            'redraft', ?2, 'queued', ?3, ?4, ?5, ?6,
            (SELECT CASE WHEN p.status = 'refused' THEN SUBSTR(p.guard_instruction, 1, ?12) END
               FROM sdr_ai_drafts p WHERE p.deadline_id = ?1 ORDER BY p.id DESC LIMIT 1),
            ?7, ?7, ?7
      WHERE NOT EXISTS (SELECT 1 FROM sdr_ai_drafts
                         WHERE deadline_id = ?1 AND (status IN ('queued', 'drafting') OR created_at > ?8))
        AND (SELECT COALESCE(MAX(attempt), 0) FROM sdr_ai_drafts WHERE deadline_id = ?1) < ?9
        AND (SELECT COUNT(*) FROM sdr_ai_drafts WHERE card_created_at >= ?10) < ?11
        AND EXISTS (SELECT 1 FROM sdr_settings WHERE key = 'ai_responder.enabled' AND value = 'on')`,
  ).bind(
    row.id, requestedBy, row.workspace.trim().toLowerCase(), row.lead_email, q.type, hash, at, cutoff,
    AIDRAFT_MAX_ATTEMPTS, dayStart(at), settings.daily_cap, PRIOR_FEEDBACK_MAX_CHARS,
  ).run();
  if (!changed(res)) return null;
  return env.DB.prepare(
    `SELECT id, status, attempt, "trigger" AS "trigger" FROM sdr_ai_drafts WHERE deadline_id = ?1 AND created_at = ?2
      ORDER BY id DESC LIMIT 1`,
  ).bind(row.id, at).first<RedraftCreated>();
}

/** A reply was SENT with this draft in the composer: record that, and whether
 *  the person changed the text (compared after whitespace normalisation).
 *  NEVER THROWS: the mail has already gone, so nothing here may change what
 *  the send answers. The draft must belong to the row and still hold a text;
 *  the first send wins (`used_at IS NULL` is in the UPDATE). */
export async function markDraftUsed(env: Env, draftId: number, deadlineId: number, sentText: string, now: Date): Promise<boolean> {
  try {
    const d = await env.DB.prepare(
      `SELECT draft_text FROM sdr_ai_drafts
        WHERE id = ?1 AND deadline_id = ?2 AND used_at IS NULL AND status IN ('ready', 'refused') AND draft_text IS NOT NULL`,
    ).bind(draftId, deadlineId).first<{ draft_text: string }>();
    if (!d) return false;
    const edited = squash(sentText) === squash(d.draft_text) ? 0 : 1;
    return changed(await env.DB.prepare(
      `UPDATE sdr_ai_drafts SET used_at = ?3, used_edited = ?4, updated_at = ?3
        WHERE id = ?1 AND deadline_id = ?2 AND used_at IS NULL AND status IN ('ready', 'refused') AND draft_text IS NOT NULL`,
    ).bind(draftId, deadlineId, now.toISOString(), edited).run());
  } catch (err) {
    console.warn(`${LOG} ${JSON.stringify({ mark_used_failed: true, draft_id: draftId, error: String(err).slice(0, 160) })}`);
    return false;
  }
}
