// The intent audit tick: the */10 cron's entry point. Quota
// gate, then the live note index, then the deal lookups that attribute lanes
// (task 6), then the verification step (spec 7.1, task 7), then prune, then
// two log lines. The /api/audit handlers (task 8) sit at the bottom: the
// list, the mode switch, "Retry failed" (F84) and the manual backfill trigger.
//
// ── VERIFICATION (spec 7.1) ─────────────────────────────────────────────
//
// A pending audit row is a flagged inbound the agent had INTENT_GRACE_MINUTES
// to act on. Once check_after has passed the row is CLAIMED (an
// AUDIT_CLAIM_LEASE_MINUTES lease on check_after plus the tick's token in
// claimed_by, taken by a guarded UPDATE whose `changes === 1` is the claim)
// and then settled by exactly one more guarded UPDATE on `action =
// 'pending'` AND that token. D1 has no transactions; this is how two
// overlapping ticks cannot both create a task (AUDIT-U-011), nor a tick that
// outlived its lease (CR-1, audit.lease.test.ts).
//
// Order per row: the bot reported the deal closed (sdr_deals.status) =>
// skipped_closed with no upstream call; the lookup cache says closed
// (rollup pd_status) => re-read the deal first (F78: it may have re-opened);
// GET /deals/{id}/activities, a
// subject that STARTS WITH expectedSubject(intent) (trimmed, case-insensitive,
// en/em dashes folded to "-": the agents suffix their tasks) with
// add_time >= note_add_time - AUDIT_MATCH_SLACK_MINUTES, done or not, ANY
// creator (GAP-10: Ken and the 6-hourly job use the same subjects) =>
// exists; shadow => would_create; active and the inbound older than
// AUDIT_ACTIVE_BACKFILL_HOURS => skipped_stale (plan decision 7; the
// activities call still runs so a stale row reads `exists` when it should);
// active => POST /activities, due today in DUE_DATE_TIMEZONE, assigned
// HUMAN_SDR_USER_ID. F78: the cached status is read ONCE, at lookup, so
// right before a row acts (would_create, or the POST) the deal is re-read
// with GET /deals/{id}; won / lost / deleted / missing => skipped_closed, and
// the fresh status is written back to the rollup either way. At most one
// re-read per deal per tick (recheckDeal's memo), only for rows about to
// act, under the tick's budget gate like every other read. A failure (list or create) burns one attempt and retries
// in AUDIT_RETRY_MINUTES; a terminal create error or the third attempt is
// `failed`. Shadow is the default AND the fail-safe: any unreadable mode is
// shadow, and shadow never POSTs.
//
// THE INVARIANT, same as the reconcile's: this job may never make the
// budget problem worse and may never throw out of scheduled(). Zero
// upstream calls on an unset token or a red budget (one probe when the
// cache is unknown or older than QUOTA_STALE_MINUTES, F67); one note page when amber; ACNOTES_MAX_PAGES_PER_RUN
// when ok. Every skip is a log line with its reason, because there is no
// runs table here: the cursor row is the state and the log is the history.
//
// The cron path names only the live cursor. The backfill cursor is named
// by handleAuditBackfill() alone (clarifications decision 4): POST
// /api/admin/audit/backfill is the ONLY code that seeds or advances it, by
// at most BACKFILL_PAGES_PER_CALL pages per call under the same budget gate,
// and scheduled() cannot reach it by construction.
//
// SALESCANYON OUTBOUND (2026-11-24, Abe via Pedro): SalesCanyon outbound
// leads (pipeline 63, lane `saleout`; scpolicy.ts isScOutboundDeal) are sent
// to self-signup, never booked by a human, so the audit makes NO task for
// them, in active and in shadow. The row settles `skipped_stale` with
// last_error SC_POLICY_MARKER (no new action value: the CHECK constraint
// would need a migration) and counts as `skipped_policy` in the tick's log.
// Two check points: the rollup's pipeline (else its lane, only while the
// pipeline is unknown) before any Pipedrive call, and the fresh GET
// /deals/{id} right before would_create / POST /activities.
//
// Log tags: sdr_intent_audit (this file), sdr_ac_notes (the index summary).
// Never a token, a URL or a note body in any of them.

import type {
  AuditAction,
  AuditMode,
  Env,
  Intent,
  SdrAcNoteCursor,
  SdrIntentAudit,
  SdrLane,
  SdrSetting,
  SdrUser,
} from "./types";
import {
  INTENT_GRACE_MINUTES,
  ACNOTES_DEAL_LOOKUPS_PER_RUN,
  ACNOTES_MAX_PAGES_PER_RUN,
  AUDIT_ACTIVE_BACKFILL_HOURS,
  AUDIT_CLAIM_LEASE_MINUTES,
  AUDIT_CREATE_MAX_ATTEMPTS,
  AUDIT_MATCH_SLACK_MINUTES,
  AUDIT_RETRY_MINUTES,
  AUDIT_VERIFY_BATCH,
  BACKFILL_DAYS,
  BACKFILL_PAGES_PER_CALL,
  BACKFILL_RUNNING_SECONDS,
  DUE_DATE_TIMEZONE,
  HUMAN_SDR_USER_ID,
  PIPEDRIVE_ACTIVITY_PAGES_MAX,
  UNMAPPED_LANE,
} from "./types";
import {
  createActivity,
  dealMissing,
  getDealLite,
  listDealActivities,
  pipedriveDealUrl,
  type DealLite,
  type PipedriveResult,
} from "./pipedrive";
import { COVERING_SUBJECTS, expectedSubject } from "./intent";
import { quotaLevel, quotaPercent, readQuota, type QuotaLevel } from "./quota";
import { budgetGate } from "./reconcile";
import {
  BACKFILL_CURSOR,
  LIVE_CURSOR,
  fetchAcNotesPage,
  lookupDealPipelines,
  pruneAcNotes,
  readCursor,
  seedCursor,
  utcDay,
  type FetchResult,
  type LookupResult,
  type PruneResult,
  INDEX_FAILING_SINCE_KEY,
} from "./acnotes";
import { SC_OUTBOUND_PIPELINE, isScOutboundDeal } from "./scpolicy";

const TAG = "sdr_intent_audit";

export interface AuditRunResult {
  /** 'unconfigured' | 'quota_red' | 'quota_unknown', else null when the index ran. */
  skipped: string | null;
  quota_level: QuotaLevel | null;
  index: FetchResult | null;
  /** Null when the index ended on an error: a 429 ends the tick's upstream work (spec 8.3). */
  lookups: LookupResult | null;
  /** The mode this tick verified under; null when verification did not run. */
  mode: AuditMode | null;
  /** Null for the same reason as `lookups`. */
  verify: VerifyResult | null;
  pruned: PruneResult | null;
  /** A throw caught at the boundary; null otherwise. */
  error: string | null;
}

/** Note pages the index may fetch at this budget level: the reconcile's
 *  gate with amber throttled to one page instead of skipped (spec 6.1). */
export function pagesForQuota(level: QuotaLevel): number {
  if (level === "ok") return ACNOTES_MAX_PAGES_PER_RUN;
  if (level === "amber") return 1;
  return 0;
}

/** The reconcile's budget gate (src/reconcile.ts budgetGate(), one copy),
 *  shared by the tick and the backfill route: probes once (GET /users/me)
 *  when the reading is unknown or older than QUOTA_STALE_MINUTES (F67).
 *  `probe_error` is the probe's detail when it failed, else null. */
async function budgetLevel(env: Env, now: Date): Promise<{ level: QuotaLevel; probe_error: string | null }> {
  const { level, probe_error } = await budgetGate(env, now);
  return { level, probe_error };
}

/** NEVER THROWS. `now` is injectable for the day-rollover tests. */
export async function runIntentAudit(env: Env, now: Date = new Date()): Promise<AuditRunResult> {
  const out: AuditRunResult = {
    skipped: null, quota_level: null, index: null, lookups: null, mode: null, verify: null, pruned: null, error: null,
  };
  const skip = (reason: string, extra: Record<string, unknown> = {}): AuditRunResult => {
    out.skipped = reason;
    console.log(`${TAG} ${JSON.stringify({ skipped: reason, ...extra })}`);
    return out;
  };

  try {
    // R-4: an unset token is a deploy condition, not an error. The cursor is
    // not even seeded, so the first configured run still seeds at ITS today.
    if (!env.PIPEDRIVE_API_TOKEN) return skip("unconfigured");

    // ── Budget gate (the reconcile's, verbatim) ──
    const { level, probe_error: probeError } = await budgetLevel(env, now);
    out.quota_level = level;
    const maxPages = pagesForQuota(level);
    if (maxPages === 0) return skip(`quota_${level}`, probeError === null ? {} : { probe_error: probeError });

    // ── Index, deal lookups, verify, prune ──
    // A 429 on the index ends the tick's upstream work (spec 8.3): lookups
    // and verification wait for the next tick's gate to decide.
    out.index = await fetchAcNotesPage(env, LIVE_CURSOR, now, maxPages);
    if (out.index.last_error === null) {
      const looked = new Map<number, PipedriveResult<DealLite>>();
      out.lookups = await lookupDealPipelines(env, now, ACNOTES_DEAL_LOOKUPS_PER_RUN, looked);
      out.mode = await readAuditMode(env);
      out.verify = await verifyAndAct(env, now, out.mode, looked);
    }
    out.pruned = await pruneAcNotes(env, now);

    const c = out.index.cursor;
    console.log(`sdr_ac_notes ${JSON.stringify({
      day: c?.day ?? null,
      from: out.index.from,
      pages: out.index.pages,
      notes: out.index.notes,
      inbound: out.index.inbound,
      flagged: out.index.flagged,
      caught_up: c?.status === "caught_up",
      quota: level,
      lookups: out.lookups,
      pruned: out.pruned.notes,
      last_error: out.index.last_error,
    })}`);
    if (out.verify !== null) {
      const v = out.verify;
      console.log(`${TAG} ${JSON.stringify({
        checked: v.checked, exists: v.exists, would_create: v.would_create, created: v.created,
        skipped_closed: v.skipped_closed, skipped_stale: v.skipped_stale, skipped_policy: v.skipped_policy,
        failed: v.failed, retried: v.retried, released: v.released, mode: v.mode, last_error: v.last_error,
      })}`);
    }
    return out;
  } catch (err) {
    out.error = String(err).slice(0, 200);
    console.warn(`${TAG}_failed ${out.error}`);
    return out;
  }
}

// ── Mode (spec 7.3) ──────────────────────────────────────────────────────

const MODE_KEY = "intent_audit.mode";

/** NEVER THROWS. Only the literal 'active' is active: a missing row, a
 *  missing table, a D1 error or an unknown value all read as shadow, the
 *  mode that writes nothing (AUDIT-U-012). Never make active the fallback. */
export async function readAuditMode(env: Env): Promise<AuditMode> {
  try {
    const row = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?")
      .bind(MODE_KEY)
      .first<{ value: string }>();
    return row?.value === "active" ? "active" : "shadow";
  } catch (err) {
    console.warn(`${TAG}_mode_unreadable ${String(err).slice(0, 200)}`);
    return "shadow";
  }
}

/** The admin's switch (task 8's route calls this). Upsert, so a database
 *  whose seed row went missing still takes the setting. */
export async function writeAuditMode(env: Env, mode: AuditMode, email: string | null, now: Date): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, " +
      "updated_at = excluded.updated_at",
  )
    .bind(MODE_KEY, mode, email, now.toISOString())
    .run();
}

/** `YYYY-MM-DD` as the calendar reads in `timeZone` (clarifications decision
 *  2): a task created at 05:30Z on the 3rd is due on the 2nd in Vancouver.
 *  en-CA is the locale whose numeric date IS that shape. */
export function businessDate(now: Date, timeZone: string = DUE_DATE_TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

// ── Verification (spec 7.1) ──────────────────────────────────────────────

export interface VerifyResult {
  mode: AuditMode;
  /** Rows this run claimed and settled or retried. */
  checked: number;
  exists: number;
  would_create: number;
  created: number;
  skipped_closed: number;
  skipped_stale: number;
  /** SalesCanyon outbound (scpolicy.ts): stored as skipped_stale with
   *  SC_POLICY_MARKER; only this counter and the log tell it apart. */
  skipped_policy: number;
  failed: number;
  /** Failures left pending for another try in AUDIT_RETRY_MINUTES. */
  retried: number;
  /** Shadow rows handed back as pending, due now, because the mode read
   *  'active' at settle time (F123): the next active tick acts on them. */
  released: number;
  /** The first failure's detail (status + body snippet), never a URL. */
  last_error: string | null;
}

type Outcome = Exclude<keyof VerifyResult, "mode" | "checked" | "last_error">;

/** A due row with the two facts the closed check and the task body need,
 *  read in the same statement: the deal's status from the lookup cache and
 *  the bot's report, and whether AC already replied after the inbound. */
interface DueRow {
  deal_id: number;
  intent: Exclude<Intent, "OTHER">;
  person_id: number | null;
  note_add_time: string;
  verbatim: string;
  attempts: number;
  pd_status: string | null;
  pd_person_id: number | null;
  /** The rollup's cached pipeline. Set once and never refreshed
   *  (lookupDealPipelines only fills NULLs), so a deal that left 63 can
   *  still read 63 here and be skipped at (a0) with no task. */
  pd_pipeline_id: number | null;
  /** The rollup's lane, else the row's own (no rollup row yet). */
  rollup_lane: string | null;
  lane: string | null;
  bot_status: string | null;
  ac_sent: number;
}

const DUE_SQL =
  "SELECT a.deal_id, a.intent, a.person_id, a.note_add_time, a.verbatim, a.attempts, " +
  "r.pd_status, r.pd_person_id, r.pd_pipeline_id, r.lane AS rollup_lane, a.lane, d.status AS bot_status, " +
  "EXISTS (SELECT 1 FROM sdr_ac_notes n WHERE n.deal_id = a.deal_id AND n.reply = 1 " +
  "AND n.add_time > a.note_add_time) AS ac_sent " +
  "FROM sdr_intent_audit a " +
  "LEFT JOIN sdr_ac_deal_rollup r ON r.deal_id = a.deal_id " +
  "LEFT JOIN sdr_deals d ON d.deal_id = a.deal_id " +
  "WHERE a.action = 'pending' AND a.check_after <= ?1 ORDER BY a.check_after, a.deal_id LIMIT ?2";

/** The claim: a lease is taken only from a row still pending AND still due,
 *  so of two ticks that read the same row exactly one gets changes === 1.
 *  It stamps the tick's token, which every later write requires (CR-1).
 *  ?1 lease ?2 deal ?3 intent ?4 now ?5 token */
const CLAIM_SQL =
  "UPDATE sdr_intent_audit SET check_after = ?1, claimed_by = ?5 " +
  "WHERE deal_id = ?2 AND intent = ?3 AND action = 'pending' AND check_after <= ?4";

/** A terminal transition, by the claim's owner only. ?1 action ?2 checked_at
 *  ?3 existing_activity_id ?4 created_activity_id ?5 ac_reply_status ?6 deal
 *  ?7 intent ?8 token */
const SETTLE_SQL =
  "UPDATE sdr_intent_audit SET action = ?1, checked_at = ?2, existing_activity_id = ?3, " +
  "created_activity_id = ?4, ac_reply_status = ?5, last_error = NULL " +
  "WHERE deal_id = ?6 AND intent = ?7 AND action = 'pending' AND claimed_by = ?8";

/** The SalesCanyon outbound skip (2026-11-24): SETTLE_SQL's guard, the
 *  existing skipped_stale action, the reason in last_error. ?1 checked_at
 *  ?2 last_error ?3 deal ?4 intent ?5 token */
const POLICY_SETTLE_SQL =
  "UPDATE sdr_intent_audit SET action = 'skipped_stale', checked_at = ?1, last_error = ?2 " +
  "WHERE deal_id = ?3 AND intent = ?4 AND action = 'pending' AND claimed_by = ?5";
export const SC_POLICY_MARKER = "sc_outbound_policy: SalesCanyon outbound sends leads to self-signup; no task (2026-11-24)";

/** A failed attempt: attempts + 1, then either `failed` (terminal error or
 *  the ceiling reached) or pending again at ?4. ?1 last_error ?2 checked_at
 *  ?3 max attempts ?4 next check_after ?5 ac_reply_status (null keeps the
 *  stored one) ?6 terminal ?7 deal ?8 intent ?9 token */
const RETRY_SQL =
  "UPDATE sdr_intent_audit SET attempts = attempts + 1, last_error = ?1, checked_at = ?2, " +
  "ac_reply_status = COALESCE(?5, ac_reply_status), " +
  "action = CASE WHEN ?6 OR attempts + 1 >= ?3 THEN 'failed' ELSE 'pending' END, " +
  "check_after = CASE WHEN ?6 OR attempts + 1 >= ?3 THEN check_after ELSE ?4 END " +
  "WHERE deal_id = ?7 AND intent = ?8 AND action = 'pending' AND claimed_by = ?9";

/** Right before the POST: does this tick still own the row? (A tick that
 *  outlived its lease has been superseded and must not create.) And what
 *  does the mode read NOW (F112): the tick read it once, before the batch,
 *  and an admin may have switched to shadow since -- one statement for both
 *  questions, so the re-check costs no extra D1 query. ?1 deal ?2 intent
 *  ?3 token ?4 the mode key */
const OWNED_SQL =
  "SELECT 1 AS owned, (SELECT value FROM sdr_settings WHERE key = ?4) AS mode " +
  "FROM sdr_intent_audit WHERE deal_id = ?1 AND intent = ?2 AND action = 'pending' AND claimed_by = ?3";

/** The shadow settle (F123, the mirror of F112): would_create only while
 *  the mode still reads not-'active' AT this write. An admin who switched to
 *  active mid-tick has already run the reopen, so a would_create written now
 *  would never be reopened; instead the row goes back to pending, due now,
 *  for the next active tick. One statement either way (CR-8), and RETURNING
 *  says which. ?1 checked_at (also the new check_after) ?2 ac_reply_status
 *  ?3 deal ?4 intent ?5 token ?6 the mode key */
const SHADOW_SETTLE_SQL =
  "UPDATE sdr_intent_audit SET " +
  "action = CASE WHEN (SELECT value FROM sdr_settings WHERE key = ?6) = 'active' THEN 'pending' ELSE 'would_create' END, " +
  "check_after = CASE WHEN (SELECT value FROM sdr_settings WHERE key = ?6) = 'active' THEN ?1 ELSE check_after END, " +
  "checked_at = ?1, ac_reply_status = ?2, last_error = NULL " +
  "WHERE deal_id = ?3 AND intent = ?4 AND action = 'pending' AND claimed_by = ?5 RETURNING action";

/** The POST landed but its settle threw: keep the row pending WITHOUT
 *  burning an attempt, so the next check reads the task as `exists` instead
 *  of the ladder marking it failed (CR-10). ?1 last_error ?2 checked_at
 *  ?3 next check_after ?4 deal ?5 intent ?6 token */
const POSTED_SQL =
  "UPDATE sdr_intent_audit SET last_error = ?1, checked_at = ?2, check_after = ?3 " +
  "WHERE deal_id = ?4 AND intent = ?5 AND action = 'pending' AND claimed_by = ?6";

/** Pipedrive's deal statuses that end the audit, plus the bot's own `lost`
 *  / `won` (sdr_deals never says `deleted`; `handoff` is still open). */
const CLOSED_STATUSES = new Set(["won", "lost", "deleted"]);

/** Pipedrive renders activity notes as HTML (the same rule as deals.ts). */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The created task's note: spec 5.8's three segments joined with `; `,
 *  escaped, then the deal's page on the default host (never a request URL:
 *  those carry the token). Pinned byte-for-byte by AUDIT-U-006. */
export function taskNote(intent: Intent, verbatim: string, acReply: "sent" | "none", dealId: number): string {
  const url = pipedriveDealUrl(dealId);
  const summary = `Outbound Deck audit: ${intent}; verbatim: ${verbatim}; AC reply status: ${acReply}`;
  return `${escapeHtml(summary).replace(/\n/g, "<br>")}<br><a href="${url}">${url}</a>`;
}

/** An activity subject as the match reads it: trimmed, lower-cased, en and
 *  em dashes folded to the hyphen-minus the canonical subjects use. */
const normaliseSubject = (s: string): string => s.trim().toLowerCase().replace(/[–—]/g, "-");

/** True when `activity` satisfies the row: its subject STARTS WITH the
 *  intent's subject after normaliseSubject() on both sides, and it was added
 *  no earlier than the inbound minus the slack. Done or not, whoever created
 *  it (GAP-10). Prefix, not equality, because the agents' remediation tasks
 *  carry a suffix ("Call to Book — ASAP (lead free now)", AUD-INTENT-U-015)
 *  and an equality match would create a duplicate beside them in active
 *  mode. An activity with no add_time counts: the conservative reading is
 *  the one that never writes a duplicate. */
export function satisfies(subject: string, since: number, activity: { subject: string | null; type?: string | null; add_time: string | null }): boolean {
  if (activity.add_time !== null && Date.parse(activity.add_time) < since) return false;
  // Rue's hourly job and the SDRs file a time offer and a call request under
  // either subject, and a human who already scheduled a call needs no task:
  // any canonical subject, or any call activity, covers the row.
  if (activity.type === "call") return true;
  if (activity.subject === null) return false;
  const s = normaliseSubject(activity.subject);
  return s.startsWith(normaliseSubject(subject)) || COVERING_SUBJECTS.some((c) => s.startsWith(normaliseSubject(c)));
}

const isoPlusMinutes = (now: Date, minutes: number): string => new Date(now.getTime() + minutes * 60_000).toISOString();

/** The deal as Pipedrive says it is NOW (F78): `closed` carries the status
 *  to cache (`deleted` for a missing deal), `error` a retryable-or-not
 *  failure the row retries on. */
type DealCheck =
  | { state: "open"; deal: DealLite }
  | { state: "closed"; status: string }
  | { state: "error"; detail: string };

/** One tick's re-reads, by deal: two rows on one deal cost one GET.
 *  `seeds` = this tick's lane lookups, already as fresh as a re-read. */
interface DealMemo {
  checks: Map<number, Promise<DealCheck>>;
  seeds: Map<number, PipedriveResult<DealLite>>;
}

/** ?1 status ?2 person (null keeps the stored one) ?3 now ?4 deal */
const REFRESH_STATUS_SQL =
  "UPDATE sdr_ac_deal_rollup SET pd_status = ?1, pd_person_id = COALESCE(?2, pd_person_id), " +
  "pd_looked_up_at = ?3, updated_at = ?3 WHERE deal_id = ?4";

/** GET /deals/{id} at most once per deal per tick, and the answer written
 *  back to the rollup cache so the next row (and the next tick's closed
 *  check) reads it: a re-opened deal becomes eligible again. */
function recheckDeal(env: Env, now: Date, memo: DealMemo, dealId: number): Promise<DealCheck> {
  const hit = memo.checks.get(dealId);
  if (hit !== undefined) return hit;
  const check = (async (): Promise<DealCheck> => {
    const res = memo.seeds.get(dealId) ?? (await getDealLite(env, dealId));
    let out: DealCheck;
    if (res.ok) {
      out = CLOSED_STATUSES.has(res.data.status) ? { state: "closed", status: res.data.status } : { state: "open", deal: res.data };
    } else if (dealMissing(res)) {
      out = { state: "closed", status: "deleted" };
    } else {
      return { state: "error", detail: res.detail };
    }
    const status = out.state === "open" ? out.deal.status : out.status;
    const person = out.state === "open" ? out.deal.person_id : null;
    await env.DB.prepare(REFRESH_STATUS_SQL).bind(status, person, now.toISOString(), dealId).run();
    return out;
  })();
  memo.checks.set(dealId, check);
  return check;
}

/** This tick's claim on one row: its token, and the activity it POSTed (so
 *  a throw after the POST is not laddered towards `failed`). */
interface Claim {
  token: string;
  posted: number | null;
}

/** One claimed row, start to settled. Returns how it ended (null: the claim
 *  was lost to a later tick before the POST) and the failure detail, if any.
 *  Every write is the guarded UPDATE on `pending` AND this tick's token. */
async function verifyRow(
  env: Env,
  now: Date,
  mode: AuditMode,
  row: DueRow,
  memo: DealMemo,
  claim: Claim,
): Promise<{ outcome: Outcome | null; error: string | null }> {
  const iso = now.toISOString();
  const settle = (action: Outcome, existing: number | null, created: number | null, ac: "sent" | "none" | null) =>
    env.DB.prepare(SETTLE_SQL).bind(action, iso, existing, created, ac, row.deal_id, row.intent, claim.token).run();
  const fail = async (detail: string, terminal: boolean, ac: "sent" | "none" | null) => {
    await env.DB.prepare(RETRY_SQL)
      .bind(detail, iso, AUDIT_CREATE_MAX_ATTEMPTS, isoPlusMinutes(now, AUDIT_RETRY_MINUTES), ac, terminal ? 1 : 0, row.deal_id, row.intent, claim.token)
      .run();
    const outcome: Outcome = terminal || row.attempts + 1 >= AUDIT_CREATE_MAX_ATTEMPTS ? "failed" : "retried";
    return { outcome, error: detail };
  };

  // (a) The bot's own close report is honoured and costs no request.
  if (CLOSED_STATUSES.has(row.bot_status ?? "")) {
    await settle("skipped_closed", null, null, null);
    return { outcome: "skipped_closed", error: null };
  }
  // SalesCanyon outbound (2026-11-24): no task, in either mode, and no
  // Pipedrive call. null = the claim was lost to a later tick.
  const policySkip = async (): Promise<{ outcome: Outcome | null; error: string | null }> => {
    const res = await env.DB.prepare(POLICY_SETTLE_SQL).bind(iso, SC_POLICY_MARKER, row.deal_id, row.intent, claim.token).run();
    return { outcome: res.meta.changes === 1 ? "skipped_policy" : null, error: null };
  };
  // (a0) The rollup's pipeline; its lane only while the pipeline is unknown.
  if (isScOutboundDeal(row.pd_pipeline_id, row.rollup_lane ?? row.lane)) return policySkip();
  // F78: is the deal still open? Re-read, never the lookup's cached status.
  // null = open, carrying the fresh person; else how the row ended.
  let freshPerson: number | null = null;
  let freshPipeline: number | null = null;
  const stillOpen = async (ac: "sent" | "none" | null): Promise<{ outcome: Outcome; error: string | null } | null> => {
    const check = await recheckDeal(env, now, memo, row.deal_id);
    if (check.state === "error") return fail(check.detail, false, ac);
    if (check.state === "closed") {
      await settle("skipped_closed", null, null, null);
      return { outcome: "skipped_closed", error: null };
    }
    freshPerson = check.deal.person_id;
    freshPipeline = check.deal.pipeline_id;
    return null;
  };
  // (a') The cache says closed, but it was read once, at lookup: re-read
  // before skipping so a re-opened deal is audited again. (d) and (f) reuse
  // this answer from the memo, so the row still costs one GET at most.
  if (CLOSED_STATUSES.has(row.pd_status ?? "")) {
    const ended = await stillOpen(null);
    if (ended !== null) return ended;
  }

  // (b) Does the expected task already exist, whoever made it?
  const acReply: "sent" | "none" = row.ac_sent ? "sent" : "none";
  const activities = await listDealActivities(env, row.deal_id);
  if (!activities.ok) return fail(activities.detail, false, null);
  const subject = expectedSubject(row.intent);
  if (subject === null) return fail(`audit_no_subject: ${row.intent}`, true, acReply);
  const since = Date.parse(row.note_add_time) - AUDIT_MATCH_SLACK_MINUTES * 60_000;
  const match = activities.data.activities.find((a) => satisfies(subject, since, a));
  if (match !== undefined) {
    await settle("exists", match.id, null, acReply);
    return { outcome: "exists", error: null };
  }
  // (c) More activities than the page cap and no match among them: unknown,
  // never "no task yet" (CR-2). Terminal, so it can never create.
  if (!activities.data.complete) return fail(`audit_activities_unknown: over ${PIPEDRIVE_ACTIVITY_PAGES_MAX} pages`, true, acReply);

  // (d) Shadow records what it would have done and never POSTs -- unless
  // the mode reads 'active' by now (F123): then the row is released pending.
  if (mode === "shadow") {
    const ended = await stillOpen(acReply);
    if (ended !== null) return ended;
    // The deal moved into SalesCanyon outbound since the lookup (or its
    // pipeline was unknown): Pipedrive's answer now decides.
    if (freshPipeline === SC_OUTBOUND_PIPELINE) return policySkip();
    let settled: { action: string } | null;
    try {
      settled = await env.DB.prepare(SHADOW_SETTLE_SQL)
        .bind(iso, acReply, row.deal_id, row.intent, claim.token, MODE_KEY)
        .first<{ action: string }>();
    } catch (err) {
      // The mode is unreadable (no sdr_settings, AUDIT-U-012): that is
      // shadow, so settle as shadow always did. Any other failure throws on
      // to the row's retry -- a pending row is never stranded.
      if (!/no such table/.test(String(err))) throw err;
      console.warn(`${TAG}_mode_unreadable ${String(err).slice(0, 200)}`);
      await settle("would_create", null, null, acReply);
      return { outcome: "would_create", error: null };
    }
    if (settled === null) return { outcome: null, error: null };
    if (settled.action === "pending") {
      console.log(`${TAG} mode_changed_mid_tick ${JSON.stringify({ deal_id: row.deal_id, intent: row.intent, mode: "active" })}`);
      return { outcome: "released", error: null };
    }
    return { outcome: "would_create", error: null };
  }

  // (e) Active, but the inbound is too old to still deserve a task.
  if (Date.parse(row.note_add_time) < now.getTime() - AUDIT_ACTIVE_BACKFILL_HOURS * 3_600_000) {
    await settle("skipped_stale", null, null, acReply);
    return { outcome: "skipped_stale", error: null };
  }

  // (f) Active: one task, due today in Vancouver, assigned to the human SDR,
  // on a deal that is open right now (F78).
  const ended = await stillOpen(acReply);
  if (ended !== null) return ended;
  if (freshPipeline === SC_OUTBOUND_PIPELINE) return policySkip();
  const owned = await env.DB.prepare(OWNED_SQL).bind(row.deal_id, row.intent, claim.token, MODE_KEY).first<{ mode: string | null }>();
  if (owned === null) return { outcome: null, error: null };
  // F112: switched to shadow mid-tick. Only the literal 'active' creates
  // (readAuditMode's rule); anything else records what it would have done.
  if (owned.mode !== "active") {
    console.log(`${TAG} mode_changed_mid_tick ${JSON.stringify({ deal_id: row.deal_id, intent: row.intent, mode: owned.mode })}`);
    await settle("would_create", null, null, acReply);
    return { outcome: "would_create", error: null };
  }
  const created = await createActivity(env, {
    subject,
    type: "task",
    due_date: businessDate(now),
    user_id: HUMAN_SDR_USER_ID,
    deal_id: row.deal_id,
    person_id: row.person_id ?? freshPerson ?? row.pd_person_id,
    note: taskNote(row.intent, row.verbatim, acReply, row.deal_id),
  });
  if (!created.ok) return fail(created.detail, !created.retryable, acReply);
  claim.posted = created.data;
  await settle("created", null, created.data, acReply);
  return { outcome: "created", error: null };
}

/** NEVER THROWS. Up to AUDIT_VERIFY_BATCH due rows, oldest check_after
 *  first, each claimed then settled (verifyRow). A row another tick holds
 *  the lease on is skipped, not counted. A throw while working one row is
 *  recorded on that row as a failed attempt and the loop goes on; a throw
 *  reading the batch ends the run with `last_error` set. Runs on an amber
 *  budget too (the valuable calls, spec 6.1); the caller skips it on red. */
export async function verifyAndAct(
  env: Env,
  now: Date,
  mode: AuditMode,
  looked: Map<number, PipedriveResult<DealLite>> = new Map(),
): Promise<VerifyResult> {
  const out: VerifyResult = {
    mode, checked: 0, exists: 0, would_create: 0, created: 0,
    skipped_closed: 0, skipped_stale: 0, skipped_policy: 0, failed: 0, retried: 0, released: 0, last_error: null,
  };
  const iso = now.toISOString();
  let due: DueRow[];
  try {
    due = (await env.DB.prepare(DUE_SQL).bind(iso, AUDIT_VERIFY_BATCH).all<DueRow>()).results ?? [];
  } catch (err) {
    out.last_error = String(err).slice(0, 200);
    console.warn(`${TAG}_verify_failed ${out.last_error}`);
    return out;
  }
  const lease = isoPlusMinutes(now, AUDIT_CLAIM_LEASE_MINUTES);
  const memo: DealMemo = { checks: new Map(), seeds: looked };
  const token = crypto.randomUUID();
  for (const row of due) {
    const claim: Claim = { token, posted: null };
    try {
      const claimed = await env.DB.prepare(CLAIM_SQL).bind(lease, row.deal_id, row.intent, iso, token).run();
      if (claimed.meta.changes !== 1) continue;
      out.checked += 1;
      const { outcome, error } = await verifyRow(env, now, mode, row, memo, claim);
      if (outcome === null) {
        console.warn(`${TAG}_claim_lost ${JSON.stringify({ deal_id: row.deal_id, intent: row.intent })}`);
        continue;
      }
      out[outcome] += 1;
      if (error !== null) out.last_error ??= error;
    } catch (err) {
      // A D1 failure mid-row: say why on the row and burn the attempt so it
      // cannot loop for ever -- unless the task was already POSTed, when the
      // row stays pending at no cost and the next check reads `exists`.
      const detail = `audit_row_failed: ${String(err).slice(0, 160)}`;
      out.last_error ??= detail;
      console.warn(`${TAG}_row_failed ${JSON.stringify({ deal_id: row.deal_id, intent: row.intent, posted: claim.posted, detail })}`);
      try {
        const next = isoPlusMinutes(now, AUDIT_RETRY_MINUTES);
        if (claim.posted !== null) {
          await env.DB.prepare(POSTED_SQL).bind(detail, iso, next, row.deal_id, row.intent, token).run();
          out.retried += 1;
          continue;
        }
        await env.DB.prepare(RETRY_SQL)
          .bind(detail, iso, AUDIT_CREATE_MAX_ATTEMPTS, next, null, 0, row.deal_id, row.intent, token)
          .run();
        out[row.attempts + 1 >= AUDIT_CREATE_MAX_ATTEMPTS ? "failed" : "retried"] += 1;
      } catch {
        // The row write failed too; the warning above is the record.
      }
    }
  }
  return out;
}

// ── Routes (spec 4.1, 4.2; plan 4; task 8) ────────────────────────────────
//
// Admin-gated here, not in the router (the invites / agents / deals rule):
// `admin_required` is a different answer from the gate's 401 and only the
// handler can tell them apart. Not tenant-scoped: an admin has no scope and
// an audit row belongs to Westpeak's CRM, not to a client. A D1 failure is
// 503 `audit_unavailable` (the deals routes' shape) so the page can say the
// database is unreachable rather than "no findings".

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function forbidden(): Response {
  return json({ ok: false, error: "admin_required" }, 403);
}

function unavailable(err: unknown): Response {
  return json({ ok: false, error: "audit_unavailable", last_error: String(err).slice(0, 200) }, 503);
}

function badQuery(field: string): Response {
  return json({ ok: false, error: "bad_query", field }, 400);
}

/** Every action, for the zero-filled 24 h counts. */
const AUDIT_ACTIONS: AuditAction[] = ["pending", "exists", "would_create", "created", "skipped_closed", "skipped_stale", "failed"];
const AUDIT_LIST_DEFAULT = 50;
const AUDIT_LIST_MAX = 100;
const HOUR_MS = 3_600_000;

interface ModeView {
  value: AuditMode;
  updated_by: string | null;
  updated_at: string | null;
}

/** F97: never fails the list -- a missing stamp only drops "since". */
async function readFailingSince(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?")
      .bind(INDEX_FAILING_SINCE_KEY)
      .first<{ value: string }>();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

/** The stored row as the page shows it, plus the raw value so the PUT can
 *  tell "same value, no write" from "unknown value, overwrite it". Only the
 *  literal 'active' reads active (readAuditMode's rule). */
async function readModeRow(env: Env): Promise<{ raw: string | null; view: ModeView }> {
  const row = await env.DB.prepare("SELECT value, updated_by, updated_at FROM sdr_settings WHERE key = ?")
    .bind(MODE_KEY)
    .first<Pick<SdrSetting, "value" | "updated_by" | "updated_at">>();
  return {
    raw: row?.value ?? null,
    view: {
      value: row?.value === "active" ? "active" : "shadow",
      updated_by: row?.updated_by ?? null,
      updated_at: row?.updated_at ?? null,
    },
  };
}

/** Mode switches shown on GET /api/audit, newest first (F112). */
const MODE_HISTORY_LIMIT = 5;

interface ModeSwitch {
  from: string | null;
  to: string;
  by: string | null;
  at: string;
}

/** NEVER THROWS. One row per real switch in sdr_settings_log (0019). AFTER
 *  the mode row, never batched with it: a history insert that fails (the
 *  migration not applied yet) must not undo or block a switch to shadow. */
async function logModeSwitch(env: Env, from: string | null, to: AuditMode, by: string | null, now: Date): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_settings_log (key, from_value, to_value, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(MODE_KEY, from, to, by, now.toISOString()).run();
  } catch (err) {
    console.warn(`${TAG}_mode_log_failed ${String(err).slice(0, 200)}`);
  }
}

/** NEVER THROWS: an unreadable history is an empty one, not a 503. */
async function readModeHistory(env: Env): Promise<ModeSwitch[]> {
  try {
    const res = await env.DB.prepare(
      "SELECT from_value AS \"from\", to_value AS \"to\", changed_by AS by, changed_at AS at FROM sdr_settings_log " +
        "WHERE key = ? ORDER BY changed_at DESC, id DESC LIMIT ?",
    ).bind(MODE_KEY, MODE_HISTORY_LIMIT).all<ModeSwitch>();
    return res.results ?? [];
  } catch (err) {
    console.warn(`${TAG}_mode_history_unreadable ${String(err).slice(0, 200)}`);
    return [];
  }
}

/** F84 (fix round 5b-3): the admin's "Retry failed", recorded in
 *  sdr_settings_log under its own key (who, when, how many rows). */
const RETRY_FAILED_KEY = "intent_audit.retry_failed";

interface RetryFailedView {
  rows: number;
  by: string | null;
  at: string;
}

/** F133: the failed rows a retry cannot turn into a task -- an inbound older
 *  than AUDIT_ACTIVE_BACKFILL_HOURS settles skipped_stale (the tick's stale
 *  guard, step (e)). Oldest first. ?1 the window's start (reopenSince). */
const STALE_FAILED_SQL =
  "SELECT deal_id FROM sdr_intent_audit WHERE action = 'failed' AND note_add_time < ?1 ORDER BY note_add_time, deal_id";
/** Deal links listed for the admin; the count is never capped. */
const STALE_DEALS_MAX = 20;

interface StaleView {
  stale: number;
  stale_deals: { deal_id: number; pipedrive_url: string }[];
}

/** Rows counted, deals listed once each. */
function staleView(results: unknown[] | undefined): StaleView {
  const ids = ((results ?? []) as { deal_id: number }[]).map((r) => r.deal_id);
  const deals = [...new Set(ids)].slice(0, STALE_DEALS_MAX);
  return { stale: ids.length, stale_deals: deals.map((id) => ({ deal_id: id, pipedrive_url: pipedriveDealUrl(id) })) };
}

/** NEVER THROWS, like logModeSwitch: the re-arm already landed, and a
 *  missing history row must not turn it into a 503. */
async function logRetryFailed(env: Env, by: string | null, rows: number, now: Date): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_settings_log (key, from_value, to_value, changed_by, changed_at) VALUES (?, NULL, ?, ?, ?)",
    ).bind(RETRY_FAILED_KEY, String(rows), by, now.toISOString()).run();
  } catch (err) {
    console.warn(`${TAG}_retry_log_failed ${String(err).slice(0, 200)}`);
  }
}

/** NEVER THROWS: the newest retry, or null (none yet, or unreadable). */
async function readLastRetryFailed(env: Env): Promise<RetryFailedView | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT to_value AS rows, changed_by AS by, changed_at AS at FROM sdr_settings_log " +
        "WHERE key = ? ORDER BY changed_at DESC, id DESC LIMIT 1",
    ).bind(RETRY_FAILED_KEY).first<{ rows: string; by: string | null; at: string }>();
    return row === null ? null : { rows: Number(row.rows) || 0, by: row.by, at: row.at };
  } catch (err) {
    console.warn(`${TAG}_retry_history_unreadable ${String(err).slice(0, 200)}`);
    return null;
  }
}

/** The cached quota reading, never a Pipedrive call: a page load must not
 *  spend budget (the status page's rule). */
async function quotaView(env: Env): Promise<{ level: QuotaLevel; percent: number | null }> {
  const q = await readQuota(env);
  const remaining = q?.daily_remaining ?? null;
  const limit = q?.daily_limit ?? null;
  return { level: quotaLevel(remaining, limit), percent: quotaPercent(remaining, limit) };
}

function backfillView(c: SdrAcNoteCursor, now: Date) {
  const touched = Math.max(Date.parse(c.last_run_at ?? "") || 0, Date.parse(c.started_at ?? "") || 0);
  const running = c.status !== "done" &&
    (backfillInFlight || now.getTime() - touched <= BACKFILL_RUNNING_SECONDS * 1000);
  // F94: when an abandoned run's lease lapses and the button frees up; null
  // while a step is really in flight here (or nothing holds it).
  const available_at = running && !backfillInFlight
    ? new Date(touched + BACKFILL_RUNNING_SECONDS * 1000).toISOString()
    : null;
  return {
    status: c.status, day: c.day, end_day: c.end_day, offset: c.offset, pages_total: c.pages_total,
    started_by: c.started_by, started_at: c.started_at, last_error: c.last_error, running, available_at,
  };
}

/** GET /api/audit. Filters: `lane` (a lane key, or `unmapped`; `none` is
 *  accepted as its alias for old links, plan decision 1), `intent`,
 *  `action`, `deal_id` (digits), `before` (ISO detected_at, exclusive) with
 *  the optional `before_note_id` (digits) making it the compound cursor
 *  (detected_at, note_id), `limit` 1..100 (default 50; above 100 clamps). A
 *  bad limit / before / before_note_id / deal_id is 400 `bad_query`; an
 *  unknown lane, intent or action is not validated against anything and
 *  simply matches nothing (spec 4.1). Rows newest first by (detected_at,
 *  note_id); `next_before` / `next_before_note_id` are the last row's when
 *  the page was full, else null. */
export async function handleAuditList(env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  const q = url.searchParams;
  const where: string[] = [];
  const binds: unknown[] = [];
  const lane = q.get("lane");
  if (lane) {
    where.push("lane = ?");
    binds.push(lane.toLowerCase() === "none" ? UNMAPPED_LANE : lane.toLowerCase());
  }
  const intent = q.get("intent");
  if (intent) {
    where.push("intent = ?");
    binds.push(intent);
  }
  const action = q.get("action");
  if (action) {
    where.push("action = ?");
    binds.push(action);
  }
  const dealId = q.get("deal_id");
  if (dealId) {
    if (!/^\d{1,12}$/.test(dealId)) return badQuery("deal_id");
    where.push("deal_id = ?");
    binds.push(Number(dealId));
  }
  const before = q.get("before");
  const beforeNoteId = q.get("before_note_id");
  if (before) {
    const t = Date.parse(before);
    if (Number.isNaN(t)) return badQuery("before");
    // Canonical ISO (with ms), the shape detected_at is stored in, so the
    // string comparison in SQL is a time comparison.
    const iso = new Date(t).toISOString();
    if (beforeNoteId) {
      // Compound cursor (detected_at, note_id), the list's sort key: rows
      // sharing a detected_at (one indexer page) that straddle a page
      // boundary are reached on the next page instead of skipped (F17).
      if (!/^\d{1,15}$/.test(beforeNoteId)) return badQuery("before_note_id");
      where.push("(detected_at < ? OR (detected_at = ? AND note_id < ?))");
      binds.push(iso, iso, Number(beforeNoteId));
    } else {
      // A plain `before` (old links) still works, with the tie-group caveat.
      where.push("detected_at < ?");
      binds.push(iso);
    }
  } else if (beforeNoteId) {
    return badQuery("before_note_id");
  }
  const limitRaw = q.get("limit");
  let limit = AUDIT_LIST_DEFAULT;
  if (limitRaw !== null && limitRaw !== "") {
    if (!/^\d{1,6}$/.test(limitRaw) || Number(limitRaw) < 1) return badQuery("limit");
    limit = Math.min(AUDIT_LIST_MAX, Number(limitRaw));
  }
  const w = where.length === 0 ? "" : `WHERE ${where.join(" AND ")} `;
  const since = new Date(now.getTime() - 24 * HOUR_MS).toISOString();

  try {
    const [rowsRes, countsRes, lanesRes, reopenRes, failedRes, staleRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT * FROM sdr_intent_audit ${w}ORDER BY detected_at DESC, note_id DESC LIMIT ?`,
      ).bind(...binds, limit),
      // GAP-9: by detected_at, so a backfilled finding counts as today's news.
      env.DB.prepare("SELECT action, COUNT(*) AS n FROM sdr_intent_audit WHERE detected_at >= ? GROUP BY action").bind(since),
      env.DB.prepare("SELECT key, label FROM sdr_lanes WHERE active = 1 ORDER BY sort_order"),
      env.DB.prepare(REOPEN_COUNT_SQL).bind(reopenSince(now)),
      // F84: every failed row, not 24 h -- a failed row never retries on its own.
      env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_intent_audit WHERE action = 'failed'"),
      env.DB.prepare(STALE_FAILED_SQL).bind(reopenSince(now)),
    ]);
    const rows = ((rowsRes.results ?? []) as SdrIntentAudit[]).map((r) => ({ ...r, pipedrive_url: pipedriveDealUrl(r.deal_id) }));
    const counts: Record<string, number> = { flagged: 0 };
    for (const a of AUDIT_ACTIONS) counts[a] = 0;
    for (const c of (countsRes.results ?? []) as { action: string; n: number }[]) {
      counts[c.action] = c.n;
      counts.flagged += c.n;
    }
    // F45: not an action, and not by detected_at -- by note_add_time, exactly
    // the rows PUT /api/audit/mode {active} would reopen. Not part of flagged.
    counts.reopen_eligible = Number((reopenRes.results?.[0] as { n?: number } | undefined)?.n ?? 0);
    const lanes = [
      ...((lanesRes.results ?? []) as Pick<SdrLane, "key" | "label">[]),
      { key: UNMAPPED_LANE, label: "Unmapped" },
    ];
    const live = await readCursor(env, LIVE_CURSOR);
    const backfill = await readCursor(env, BACKFILL_CURSOR);
    const errorSince = live?.last_error ? await readFailingSince(env) : null;
    const quota = await quotaView(env);
    const mode = await readModeRow(env);
    const history = await readModeHistory(env);
    const failedOpen = Number((failedRes.results?.[0] as { n?: number } | undefined)?.n ?? 0);
    const lastRetry = await readLastRetryFailed(env);
    return json({
      ok: true,
      mode: { ...mode.view, history },
      indexer: {
        cursor_day: live?.day ?? null,
        cursor_offset: live?.offset ?? null,
        last_note_id: live?.last_note_id ?? null,
        last_add_time: live?.last_add_time ?? null,
        last_run_at: live?.last_run_at ?? null,
        pages_last_run: live?.pages_last_run ?? null,
        caught_up: live?.status === "caught_up",
        last_error: live?.last_error ?? null,
        // F97: the first failure of the current outage (null when healthy).
        error_since: errorSince,
        quota_level: quota.level,
        quota_percent: quota.percent,
        backfill: backfill === null ? null : backfillView(backfill, now),
      },
      counts_24h: counts,
      failed: { open: failedOpen, ...staleView(staleRes.results), last_retry: lastRetry },
      lanes,
      rows,
      next_before: rows.length === limit ? rows[rows.length - 1].detected_at : null,
      next_before_note_id: rows.length === limit ? rows[rows.length - 1].note_id : null,
    });
  } catch (err) {
    return unavailable(err);
  }
}

/** shadow -> active reopens the would_create rows the verifier would still
 *  act on: note_add_time within AUDIT_ACTIVE_BACKFILL_HOURS, the same number
 *  as the stale guard, so a reopened row can never read skipped_stale at
 *  its next tick. Older would_create rows stay as history (spec 4.2).
 *  ?1 check_after (now) ?2 the window's start */
/** The reopen predicate, ONE text for the switch and for the count GET
 *  /api/audit quotes (F45). `since` is the bind marker for the window start. */
const reopenWhere = (since: string) => `action = 'would_create' AND note_add_time >= ${since}`;
const REOPEN_SQL =
  "UPDATE sdr_intent_audit SET action = 'pending', " +
  // Never earlier than the grace window: a reply minutes old still gives the
  // agents and Rue's hourly job their turn before the audit acts on it.
  "check_after = MAX(?1, strftime('%Y-%m-%dT%H:%M:%fZ', note_add_time, '+' || " + INTENT_GRACE_MINUTES + " || ' minutes')), " +
  "attempts = 0, last_error = NULL " +
  "WHERE " + reopenWhere("?2");
/** F45: what the switch would reopen right now, so the confirm dialog quotes
 *  the number the PUT will report as rows_reopened. */
const REOPEN_COUNT_SQL = "SELECT COUNT(*) AS n FROM sdr_intent_audit WHERE " + reopenWhere("?");

/** The window start both REOPEN_* statements bind. */
function reopenSince(now: Date): string {
  return new Date(now.getTime() - AUDIT_ACTIVE_BACKFILL_HOURS * HOUR_MS).toISOString();
}

/** PUT /api/audit/mode, body {mode: 'shadow' | 'active'}. The same value
 *  as stored is a no-op (no write, rows_reopened 0). The browser confirms
 *  `active` in a dialog; the server needs no flag because the switch is
 *  reversible and creates nothing by itself. */
export async function handleAuditMode(env: Env, user: SdrUser, request: Request, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const mode = typeof body === "object" && body !== null ? (body as { mode?: unknown }).mode : undefined;
  if (mode !== "shadow" && mode !== "active") return json({ ok: false, error: "bad_mode" }, 400);
  try {
    const current = await readModeRow(env);
    if (current.raw === mode) return json({ ok: true, mode: current.view, backfill: { rows_reopened: 0 } });
    // D1 has no transactions, so the ORDER is the atomicity: reopen first,
    // write the mode LAST. A reopen that lands while the mode stays shadow is
    // harmless (the rows re-verify as would_create, zero POSTs); a mode that
    // lands while the reopen failed would let the next tick create tasks
    // behind a 503 the admin just read (F23).
    let reopened = 0;
    if (mode === "active") {
      const res = await env.DB.prepare(REOPEN_SQL).bind(now.toISOString(), reopenSince(now)).run();
      reopened = res.meta.changes ?? 0;
    }
    await writeAuditMode(env, mode, user.email, now);
    console.log(`${TAG} mode_changed ${JSON.stringify({ mode, from: current.view.value, by: user.email, reopened })}`);
    await logModeSwitch(env, current.raw, mode, user.email, now);
    const after = await readModeRow(env);
    return json({ ok: true, mode: after.view, backfill: { rows_reopened: reopened } });
  } catch (err) {
    return unavailable(err);
  }
}

/** F84: every `failed` row back to pending, due now, with a fresh attempt
 *  ladder and NO owner. Nothing here can create a task: the next tick claims
 *  each row like any other (lease + token, CR-1) and runs the full check --
 *  the activities read finds a task that already exists, whoever made it
 *  (a timed-out POST that landed, F120; Ken by hand), so it settles `exists`
 *  with zero POSTs (CR-2: an over-cap list is still never "no task"); shadow
 *  never POSTs; a stale inbound in active is skipped_stale, never a late
 *  task. claimed_by = NULL voids any token an old tick still holds. ?1 now */
const RETRY_FAILED_SQL =
  "UPDATE sdr_intent_audit SET action = 'pending', check_after = ?1, attempts = 0, claimed_by = NULL, " +
  "last_error = NULL WHERE action = 'failed'";

/** POST /api/admin/audit/retry-failed (F84, fix round 5b-3). Admin only;
 *  same-origin by the router's CR-7 check like every write. One guarded
 *  UPDATE, so a double click re-arms once (the second finds no failed row).
 *  D1 only: the Pipedrive calls happen on the next tick, under its gate.
 *  F133: the reply names the re-armed rows already past the 24 h window
 *  (`rows_stale`, `stale` deal links) -- in active they settle skipped_stale
 *  and get no task, so the admin creates those by hand. */
export async function handleAuditRetryFailed(env: Env, user: SdrUser, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    // F133: the stale read and the re-arm in one batch (one transaction), so
    // the rows reported are exactly the stale ones this UPDATE re-armed.
    const [staleRes, res] = await env.DB.batch([
      env.DB.prepare(STALE_FAILED_SQL).bind(reopenSince(now)),
      env.DB.prepare(RETRY_FAILED_SQL).bind(now.toISOString()),
    ]);
    const rearmed = res.meta.changes ?? 0;
    const stale = staleView(staleRes.results);
    console.log(`${TAG} retry_failed ${JSON.stringify({ by: user.email, rows: rearmed, stale: stale.stale })}`);
    if (rearmed > 0) await logRetryFailed(env, user.email, rearmed, now);
    return json({ ok: true, rows_rearmed: rearmed, rows_stale: stale.stale, stale: stale.stale_deals });
  } catch (err) {
    return unavailable(err);
  }
}

/** A `done` backfill re-triggered by an admin starts over in place: reset
 *  to a fresh window, guarded on `status = 'done'` so two clicks cannot
 *  both reset it (`changes === 1` is the one that won). ?1 day ?2 end_day
 *  ?3 started_by ?4 started_at ?5 name */
const RESEED_SQL =
  "UPDATE sdr_ac_note_cursor SET day = ?1, offset = 0, status = 'paging', seed_day = ?1, end_day = ?2, " +
  "started_by = ?3, started_at = ?4, pages_total = 0, last_note_id = NULL, last_add_time = NULL, " +
  "last_run_at = NULL, pages_last_run = NULL, last_error = NULL WHERE name = ?5 AND status = 'done'";

/** One at a time per isolate, the reconcile's rule: the SPA loops this
 *  route until `done`, and a second loop in another tab would double the
 *  spend for nothing. */
let backfillInFlight = false;

/** POST /api/admin/audit/backfill (clarifications decision 4): THE ONLY way
 *  the backfill cursor is created or advanced; nothing on the cron path
 *  names it. Gates, in order and all before any Pipedrive call: admin;
 *  token (503 pipedrive_unconfigured); one call at a time (409
 *  backfill_running); the live cursor must exist (409 live_cursor_unseeded,
 *  its seed_day is the window's exclusive end); the budget must read `ok`
 *  (409 backfill_quota_<level>, nothing fetched -- the one probe on an
 *  unknown cache is the gate's own). Then: no row or a `done` row is
 *  (re)seeded at today - BACKFILL_DAYS with end_day = the live seed day;
 *  the cursor is advanced by at most BACKFILL_PAGES_PER_CALL note pages
 *  through the same indexing path as the tick (fetchAcNotesPage, then
 *  lookupDealPipelines when the pages landed clean), and the progress is
 *  returned. A window that is already empty (the live seed day is 14+ days
 *  back) answers done with no row and no request. */
export async function handleAuditBackfill(env: Env, user: SdrUser, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  if (!env.PIPEDRIVE_API_TOKEN) return json({ ok: false, error: "pipedrive_unconfigured" }, 503);
  if (backfillInFlight) return json({ ok: false, error: "backfill_running" }, 409);
  backfillInFlight = true;
  try {
    return await backfillStep(env, user, now);
  } catch (err) {
    return unavailable(err);
  } finally {
    backfillInFlight = false;
  }
}

async function backfillStep(env: Env, user: SdrUser, now: Date): Promise<Response> {
  const live = await readCursor(env, LIVE_CURSOR);
  if (live === null) return json({ ok: false, error: "live_cursor_unseeded" }, 409);
  const { level, probe_error } = await budgetLevel(env, now);
  if (level !== "ok") {
    return json({ ok: false, error: `backfill_quota_${level}`, quota_level: level, ...(probe_error === null ? {} : { probe_error }) }, 409);
  }

  let cursor = await readCursor(env, BACKFILL_CURSOR);
  if (cursor === null || cursor.status === "done") {
    const startDay = utcDay(new Date(now.getTime() - BACKFILL_DAYS * 24 * HOUR_MS));
    const endDay = live.seed_day ?? live.day;
    if (startDay >= endDay) {
      console.log(`${TAG} backfill ${JSON.stringify({ by: user.email, skipped: "window_empty", start_day: startDay, end_day: endDay })}`);
      return json({ ok: true, done: true, skipped: "window_empty", cursor: null, pages_this_call: 0, notes_indexed: 0, quota_level: level });
    }
    if (cursor === null) {
      cursor = await seedCursor(env, BACKFILL_CURSOR, startDay, endDay, user.email, now);
    } else {
      await env.DB.prepare(RESEED_SQL).bind(startDay, endDay, user.email, now.toISOString(), BACKFILL_CURSOR).run();
      cursor = (await readCursor(env, BACKFILL_CURSOR)) ?? cursor;
    }
  }

  const index = await fetchAcNotesPage(env, BACKFILL_CURSOR, now, BACKFILL_PAGES_PER_CALL);
  // A 429 mid-call ends this call's upstream work, the tick's rule (spec 8.3).
  const lookups = index.last_error === null ? await lookupDealPipelines(env, now, ACNOTES_DEAL_LOOKUPS_PER_RUN) : null;
  const c = index.cursor ?? cursor;
  console.log(`${TAG} backfill ${JSON.stringify({
    by: user.email, day: c.day, offset: c.offset, status: c.status, pages: index.pages, notes: index.notes,
    inbound: index.inbound, flagged: index.flagged, lookups, last_error: index.last_error,
  })}`);
  return json({
    ok: true,
    done: c.status === "done",
    cursor: { day: c.day, end_day: c.end_day, offset: c.offset, status: c.status, pages_total: c.pages_total },
    pages_this_call: index.pages,
    notes_indexed: index.notes,
    quota_level: level,
    last_error: index.last_error,
  });
}
