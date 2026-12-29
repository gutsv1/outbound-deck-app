// Lead Automation engine: verifying stage, EmailListVerify half + the
// stage's working state (2026-12-04, run a629f256, Phase 2 task 20).
//
// WHY this file exists: ELV bills per address, so a run uploads ONE list,
// once, ever. The list id, the upload time and the exact addresses sent
// live in run.cursor_json, and every later tick polls that same list.
//
// Rules:
//  - Never upload twice. An "uploading" marker is written (lease-guarded)
//    BEFORE the upload. A tick that finds the marker without a list id
//    lost the answer: the run fails, it never resubmits. An upload that
//    got an HTTP 5xx / 429 / 408 created no list: the marker is cleared and
//    the stage retries on the ladder. No HTTP answer at all (network,
//    timeout, unreadable body) = unknown, so the run fails.
//  - The list id is saved guarded by the marker itself (not the lease), so
//    a paid list is recorded even if the lease ran out during the upload.
//  - LA_ELV_WAIT_MINUTES from the upload -> failed elv_timeout; the
//    candidates stay unloaded.
//  - Strict "ok" only (lacore.elvVerified). Every other result, and any
//    candidate not sent, is excluded "unverified" with its elv_result.
//  - elv_out_of_credits is terminal: failed + Slack alert (finishRun), and
//    it counts toward the rule's consecutive failures.
//  - Only elv_unavailable retries (elv.elvRetryable).

import { elvDownload, elvProgress, elvRetryable, elvUpload, normaliseEmails, type ElvFail, type ElvResults } from "./elv";
import { ADOPTED_KEY, adoptedOf } from "./laadopt";
import { elvVerified, numText } from "./lacore";
import { advanceStage, eventStmt, finishRun, retryRun, type EngineRun, type Lease } from "./lastate";
import { ELV_SPEND_SQL, elvRoom, type ElvRoom } from "./laelvcap";
import { ELV_UPLOAD_MAX_EMAILS, LA_ELV_WAIT_MINUTES, type Env } from "./types";

/** Statement guard: ?1 = run id, ?2 = this tick's lease token. */
export const LEASED = "EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?2 AND status = 'running')";

export type VerifyingOutcome = "loading" | "waiting" | "retry" | "failed" | "skipped" | "lost";

/** run.cursor_json.elv: uploading = marker written, answer not yet saved. */
export interface ElvState { phase: "uploading" | "uploaded"; at: string; list_id?: string; emails?: string[] }
/** run.cursor_json while verifying. lang_id = every candidate with id <=
 *  it has its language decided or queued in lang_retry (id -> failed tries). */
export interface VerifyState { v: 1; lang_id: number; lang_retry: Record<string, number>; elv?: ElvState }

/** The stored state; anything else (pulling's {skipped}) starts fresh. */
export function readVerify(raw: string | null): VerifyState {
  const st: VerifyState = { v: 1, lang_id: 0, lang_retry: {} };
  let v: Record<string, unknown> | null = null;
  try { v = JSON.parse(raw ?? "null"); } catch { v = null; }
  if (!v || typeof v !== "object" || v.v !== 1) return st;
  if (Number.isInteger(v.lang_id)) st.lang_id = v.lang_id as number;
  const lr = v.lang_retry;
  if (lr && typeof lr === "object" && !Array.isArray(lr)) {
    for (const [k, n] of Object.entries(lr)) if (/^\d+$/.test(k) && Number.isInteger(n)) st.lang_retry[k] = n as number;
  }
  const e = v.elv as Record<string, unknown> | undefined;
  if (e && (e.phase === "uploading" || e.phase === "uploaded") && typeof e.at === "string") {
    st.elv = { phase: e.phase, at: e.at };
    if (typeof e.list_id === "string") st.elv.list_id = e.list_id;
    if (Array.isArray(e.emails)) st.elv.emails = e.emails.filter((x): x is string => typeof x === "string");
  }
  return st;
}

/** Lease-guarded cursor_json write. `progress` = an upstream answered, so
 *  the retry count restarts (never set for marker writes: a failing upload
 *  must climb the ladder). false = the lease was lost. */
export async function saveState(
  env: Env, lease: Lease, run: EngineRun, st: VerifyState, now: Date, progress: boolean,
): Promise<boolean> {
  const res = await env.DB.prepare(`UPDATE lg_la_runs SET cursor_json = ?3, heartbeat_at = ?4${progress ? ", attempts = 0" : ""}
    WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`)
    .bind(run.id, lease.token, JSON.stringify(st), now.toISOString()).run();
  if (res.meta.changes !== 1) { lease.lost = true; return false; }
  if (progress) run.attempts = 0;
  return true;
}

export async function wait(lease: Lease): Promise<VerifyingOutcome> {
  await lease.release();
  return "waiting";
}

const RESULT_SQL = `UPDATE lg_la_leads SET elv_result = ?3, state = ?4, exclude_reason = ?5,
  verified_at = CASE WHEN ?4 = 'verified' THEN ?7 ELSE verified_at END WHERE run_id = ?1 AND state = 'candidate' AND lower(trim(email)) IN (SELECT value FROM json_each(?6)) AND ${LEASED}`;
const NOT_SENT_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = 'unverified'
  WHERE run_id = ?1 AND state = 'candidate' AND ${LEASED}`;
const CHECK_REASONS_SQL = `SELECT exclude_reason AS r, COUNT(*) AS n FROM lg_la_leads WHERE run_id = ? AND state = 'excluded'
  AND exclude_reason IN ('microsoft_mx', 'mx_unknown', 'non_english_site', 'language_unknown') GROUP BY exclude_reason`;
const EMAIL_CHUNK = 500;
/** HTTP answers that prove ELV created no list (safe to upload again).
 *  Code review P2 m1: only 429 / 503 / 408. A 500 / 502 / 504 can come from
 *  a gateway after ELV accepted the file, so it is treated like a lost
 *  answer: the run fails and the list is never sent again. */
const NO_LIST_STATUSES: ReadonlySet<number> = new Set([429, 503, 408]);
export const noListMade = (f: ElvFail) => f.status != null && NO_LIST_STATUSES.has(f.status);

/** Record ELV's answer (null = nothing was sendable) on the leads, write
 *  verified + verify_json, then loading, or failed none_verified. A re-run
 *  after a lost lease is a no-op on the leads (only candidates change). */
async function settle(
  env: Env, lease: Lease, run: EngineRun, d: ElvResults | null, now: Date, verifiedAt: string = now.toISOString(),
): Promise<VerifyingOutcome> {
  const stmts: D1PreparedStatement[] = [];
  const by = new Map<string, string[]>();
  for (const [email, result] of Object.entries(d?.results ?? {})) by.set(result, [...(by.get(result) ?? []), email]);
  for (const [result, list] of by) {
    const ok = elvVerified(result);
    for (let i = 0; i < list.length; i += EMAIL_CHUNK) {
      stmts.push(env.DB.prepare(RESULT_SQL).bind(run.id, lease.token, result, ok ? "verified" : "excluded",
        ok ? null : "unverified", JSON.stringify(list.slice(i, i + EMAIL_CHUNK)), verifiedAt));
    }
  }
  stmts.push(env.DB.prepare(NOT_SENT_SQL).bind(run.id, lease.token));
  const out = await env.DB.batch(stmts);
  const notSent = out[out.length - 1].meta.changes ?? 0;
  const breakdown: Record<string, number> = {};
  for (const r of (await env.DB.prepare(CHECK_REASONS_SQL).bind(run.id).all<{ r: string; n: number }>()).results ?? []) {
    breakdown[r.r] = r.n;
  }
  for (const [k, n] of Object.entries(d?.counts ?? {})) if (n > 0) breakdown[k] = (breakdown[k] ?? 0) + n;
  if (notSent > 0) breakdown.not_sent = (breakdown.not_sent ?? 0) + notSent;
  const tally = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = 'verified') AS verified,
    eligible, verify_json FROM lg_la_runs WHERE id = ?1`).bind(run.id)
    .first<{ verified: number; eligible: number | null; verify_json: string | null }>();
  const verified = tally?.verified ?? 0;
  // ENG-INT-039: leads adopted in preflight are verified without a new ELV
  // check; verified counts them, verify_json names them "adopted".
  const adopted = adoptedOf(tally?.verify_json);
  if (adopted > 0) breakdown[ADOPTED_KEY] = adopted;
  const sets = { verified, verify_json: JSON.stringify(breakdown) };
  if (verified <= 0) {
    return (await finishRun(env, lease, run, "failed", "none_verified", null, now, sets)) ? "failed" : "lost";
  }
  const ok = await advanceStage(env, lease, run, "loading", sets,
    `Verifying done: ${numText(verified - adopted)} of ${numText(tally?.eligible ?? null)} candidates verified (EmailListVerify ok).`
    + (adopted > 0 ? ` With ${numText(adopted)} adopted from earlier runs: ${numText(verified)} verified.` : ""), now);
  return ok ? "loading" : "lost";
}

/** The ELV step of a run whose MX / language checks are done: upload once,
 *  then poll the same list each tick, then settle. */
export async function elvStep(env: Env, run: EngineRun, lease: Lease, st: VerifyState, now: Date): Promise<VerifyingOutcome> {
  const fail = async (code: string, reason: string | null): Promise<VerifyingOutcome> =>
    ((await finishRun(env, lease, run, "failed", code, reason, now)) ? "failed" : "lost");
  const onFail = (f: ElvFail): Promise<VerifyingOutcome> =>
    (elvRetryable(f.code) ? retryRun(env, lease, run, f.code, f.detail, now) : fail(f.code, f.detail));
  const elv = st.elv;
  if (!elv) return upload(env, run, lease, st, now, fail, onFail);
  if (elv.phase === "uploading") {
    return fail("elv_unavailable", "The list upload's answer was lost; the list was not sent again (no double charge).");
  }
  if (!elv.list_id || !elv.emails?.length) return fail("elv_bad_response", "verifying state has no ELV list id");
  const late = now.getTime() - Date.parse(elv.at) >= LA_ELV_WAIT_MINUTES * 60_000;
  const timeout = () => fail("elv_timeout", `ELV list ${elv.list_id} not finished ${LA_ELV_WAIT_MINUTES} minutes after upload`);
  if (!(await lease.renew(new Date()))) return "lost";
  const p = await elvProgress(env, elv.list_id);
  if (!p.ok) return late && elvRetryable(p.code) ? timeout() : onFail(p);
  if (!p.finished) {
    if (late) return timeout();
    if (run.attempts > 0 && !(await saveState(env, lease, run, st, now, true))) return "lost";
    return wait(lease);
  }
  if (!(await lease.renew(new Date()))) return "lost";
  const d = await elvDownload(env, elv.list_id, elv.emails);
  if (!d.ok) return onFail(d);
  return settle(env, lease, run, d, now, elv.at);
}

type Fail = (code: string, reason: string | null) => Promise<VerifyingOutcome>;

/** M1: candidates left when the rule's ELV ceiling is used are excluded
 *  (frees their domains for a later day). ?1 run, ?2 token. */
const CEILING_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = 'elv_ceiling'
  WHERE run_id = ?1 AND state = 'candidate' AND ${LEASED}`;
const MARK_SQL = `UPDATE lg_la_runs SET cursor_json = ?3, heartbeat_at = ?4
  WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`;

/** Lease-guarded cursor write + the rule's ELV day count += delta, one
 *  batch (the marker and its spend land together or not at all). */
async function mark(
  env: Env, lease: Lease, run: EngineRun, st: VerifyState, room: ElvRoom | null, delta: number, now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const stmts = [env.DB.prepare(MARK_SQL).bind(run.id, lease.token, JSON.stringify(st), at)];
  if (room && run.rule_id != null) {
    stmts.push(env.DB.prepare(ELV_SPEND_SQL).bind(run.id, lease.token, run.rule_id, room.day, delta, at));
  }
  const [res] = await env.DB.batch(stmts);
  if (res.meta.changes !== 1) { lease.lost = true; return false; }
  return true;
}

async function upload(
  env: Env, run: EngineRun, lease: Lease, st: VerifyState, now: Date, fail: Fail, onFail: (f: ElvFail) => Promise<VerifyingOutcome>,
): Promise<VerifyingOutcome> {
  if (!String(env.ELV_API_KEY ?? "").trim()) return fail("elv_unconfigured", null);
  const cands = (await env.DB.prepare("SELECT email FROM lg_la_leads WHERE run_id = ? AND state = 'candidate' ORDER BY id LIMIT ?")
    .bind(run.id, ELV_UPLOAD_MAX_EMAILS).all<{ email: string }>()).results ?? [];
  let emails = normaliseEmails(cands.map((c) => c.email));
  if (!emails.length) return settle(env, lease, run, null, now);
  // M1: the rule's ELV ceiling for today, checked again
  // right before paying. No room = skip; less room than the list = trim.
  let room: ElvRoom | null = null;
  if (run.rule_id != null) {
    const rule = await env.DB.prepare("SELECT daily_cap FROM lg_la_rules WHERE id = ?").bind(run.rule_id)
      .first<{ daily_cap: number }>();
    room = await elvRoom(env, run.rule_id, rule?.daily_cap ?? 0, now);
    if (room.room <= 0) {
      await env.DB.prepare(CEILING_SQL).bind(run.id, lease.token).run();
      const ok = await finishRun(env, lease, run, "skipped", "elv_ceiling_reached",
        `${numText(room.sent)} of ${numText(room.ceiling)} addresses already sent today`, now);
      return ok ? "skipped" : "lost";
    }
  }
  const trimmed = room && emails.length > room.room ? emails.length - room.room : 0;
  if (room && trimmed > 0) emails = emails.slice(0, room.room);
  if (!(await lease.renew(new Date()))) return "lost";
  const at = now.toISOString();
  st.elv = { phase: "uploading", at };
  const marker = JSON.stringify(st);
  if (!(await mark(env, lease, run, st, room, emails.length, now))) return "lost";
  const r = await elvUpload(env, emails, run.run_key);
  if (!r.ok) {
    if (!noListMade(r)) {
      return fail(r.code, r.code === "elv_unavailable" ? `${r.detail} (upload outcome unknown; not sent again)` : r.detail);
    }
    delete st.elv;
    if (!(await mark(env, lease, run, st, room, -emails.length, now))) return "lost";
    return onFail(r);
  }
  st.elv = { phase: "uploaded", at, list_id: r.list_id, emails: r.emails };
  const res = await env.DB.prepare(`UPDATE lg_la_runs SET cursor_json = ?2, attempts = 0, heartbeat_at = ?3
    WHERE id = ?1 AND status = 'running' AND stage = 'verifying' AND cursor_json = ?4`)
    .bind(run.id, JSON.stringify(st), at, marker).run();
  if (res.meta.changes !== 1) { lease.lost = true; return "lost"; }
  run.attempts = 0;
  const cut = trimmed > 0 && room
    ? ` ${numText(trimmed)} more were not sent: today's EmailListVerify limit for this rule (${numText(room.ceiling)}) is reached.`
    : "";
  await eventStmt(env, run.id, "stage", "verifying",
    { stage: "verifying", text: `Sent ${numText(r.emails.length)} addresses to EmailListVerify.${cut}` }, at).run();
  return wait(lease);
}
