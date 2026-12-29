// Lead Automation engine: adopt leftover verified leads (2026-12-04, run
// a629f256, task 25, ENG-INT-039).
//
// WHY this file exists: a run loads at most its goal, so verified leads can
// be left over (goal / daily cap reached, a stopped load). ELV already paid
// for them. The next run of the SAME rule (same campaign) takes them over
// before it pulls anything, so they are loaded with zero new ELV calls and
// the pull target shrinks by what was adopted.
//
// Rules:
//  - Only state 'verified' rows of FINISHED runs of this rule + campaign,
//    verified (lead.verified_at = that run's ELV upload) at most
//    LA_ADOPT_MAX_AGE_DAYS ago. Older leftovers stay where they are for the
//    LA_CANDIDATE_RETENTION_DAYS prune.
//  - Each one is re-checked first: block list (email, domain, root domain),
//    Customizer uploads and other live lg_la_leads rows of the workspace by
//    domain / root domain. A lead that fails is excluded (blocklisted /
//    duplicate_domain) on its old run, so it stops holding the domain.
//  - At most `goal` leads are owned by the run after adoption (lowest
//    verified_at first, so the oldest are used before they age out).
//  - One lease-guarded batch: excludes, the move (run_id), and the run's
//    verified + verify_json {adopted}. Idempotent: a retried preflight
//    counts the leads it already owns and adopts only the rest.
//  - D1 only, no fetch.

import { numText } from "./lacore";
import { BLOCK_SQL, CZ_SQL, domainKeys, hits, LIVE_STATES_SQL } from "./lafilter";
import { eventStmt, type EngineRun, type Lease } from "./lastate";
import { LA_ADOPT_MAX_AGE_DAYS, LA_ADOPT_SCAN_MAX, type Env } from "./types";

/** Statement guard: ?1 = run id, ?2 = this tick's lease token (same as
 *  laverifyelv.LEASED; not imported, laverifyelv imports this module). */
const LEASED = "EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?2 AND status = 'running')";

/** verify_json key of the adopted leads (lacore VERIFY_RESULT_LABELS). */
export const ADOPTED_KEY = "adopted";

const FINISHED_SQL = "('done', 'partial', 'failed', 'skipped')";
const LEFTOVER_SQL = `SELECT l.id, l.domain, l.email FROM lg_la_leads l JOIN lg_la_runs r ON r.id = l.run_id
  WHERE l.state = 'verified' AND l.rule_id = ?1 AND l.campaign_id = ?2 AND l.run_id != ?3
  AND r.status IN ${FINISHED_SQL} AND l.verified_at IS NOT NULL AND l.verified_at >= ?4
  ORDER BY l.verified_at, l.id LIMIT ?5`;
const LIVE_IDS_SQL = `SELECT id, domain FROM lg_la_leads WHERE workspace = ?2 AND state IN ${LIVE_STATES_SQL}
  AND domain IN (SELECT value FROM json_each(?1))`;
const EXCLUDE_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = ?3
  WHERE state = 'verified' AND run_id != ?1 AND id IN (SELECT value FROM json_each(?4)) AND ${LEASED}`;
const MOVE_SQL = `UPDATE lg_la_leads SET run_id = ?1
  WHERE state = 'verified' AND run_id != ?1 AND id IN (SELECT value FROM json_each(?3)) AND ${LEASED}`;
const OWNED = "(SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = 'verified')";
const TALLY_SQL = `UPDATE lg_la_runs SET verified = ${OWNED}, verify_json = json_object('${ADOPTED_KEY}', ${OWNED}),
  heartbeat_at = ?3 WHERE id = ?1 AND lease_until = ?2 AND status = 'running' AND ${OWNED} > 0 RETURNING verified`;

interface Leftover { id: number; domain: string; email: string }
type DropReason = "blocklisted" | "duplicate_domain";
const KEY_CHUNK = 500;

/** Live lg_la_leads rows of the workspace on any of `keys`. */
async function liveRows(env: Env, workspace: string, keys: readonly string[]): Promise<{ id: number; domain: string }[]> {
  const uniq = [...new Set(keys.filter((k) => k))];
  if (!uniq.length) return [];
  const stmts = [];
  for (let i = 0; i < uniq.length; i += KEY_CHUNK) {
    stmts.push(env.DB.prepare(LIVE_IDS_SQL).bind(JSON.stringify(uniq.slice(i, i + KEY_CHUNK)), workspace));
  }
  return (await env.DB.batch<{ id: number; domain: string }>(stmts)).flatMap((r) => r.results ?? []);
}

/** Re-check leftovers (in order) against the block list and the workspace
 *  dedupe. A later leftover on a domain an earlier one keeps is a duplicate. */
export async function recheckLeftovers(
  env: Env, workspace: string, rows: readonly Leftover[],
): Promise<{ ok: Leftover[]; drop: Record<DropReason, number[]> }> {
  const keys = rows.flatMap((r) => domainKeys(r.domain));
  const [blocked, cz, live] = await Promise.all([
    hits(env, BLOCK_SQL, [...keys, ...rows.map((r) => r.email)]),
    hits(env, CZ_SQL, keys),
    liveRows(env, workspace, keys),
  ]);
  const mine = new Set(rows.map((r) => r.id));
  const others = new Set(live.filter((l) => !mine.has(l.id)).map((l) => l.domain));
  const taken = new Set<string>();
  const ok: Leftover[] = [];
  const drop: Record<DropReason, number[]> = { blocklisted: [], duplicate_domain: [] };
  for (const r of rows) {
    const k = domainKeys(r.domain);
    if (blocked.has(r.email) || k.some((x) => blocked.has(x))) drop.blocklisted.push(r.id);
    else if (k.some((x) => cz.has(x) || others.has(x) || taken.has(x))) drop.duplicate_domain.push(r.id);
    else { ok.push(r); for (const x of k) taken.add(x); }
  }
  return { ok, drop };
}

/** Adopt this rule's leftover verified leads into `run` until it owns
 *  `goal` of them. Returns how many verified leads the run owns afterwards
 *  (0 = nothing adopted, verify_json untouched), or null = lease lost. */
export async function adoptLeftovers(
  env: Env, lease: Lease, run: EngineRun, ruleId: number, workspace: string, goal: number, now: Date,
): Promise<number | null> {
  const at = now.toISOString();
  const own = await env.DB.prepare("SELECT COUNT(*) AS n FROM lg_la_leads WHERE run_id = ? AND state = 'verified'")
    .bind(run.id).first<{ n: number }>();
  const owned = own?.n ?? 0;
  let moved = 0;
  const dropped: Record<string, number> = {};
  if (goal - owned > 0) {
    const cutoff = new Date(now.getTime() - LA_ADOPT_MAX_AGE_DAYS * 86_400_000).toISOString();
    const rows = (await env.DB.prepare(LEFTOVER_SQL).bind(ruleId, run.campaign_id ?? "", run.id, cutoff, LA_ADOPT_SCAN_MAX)
      .all<Leftover>()).results ?? [];
    if (rows.length) {
      const { ok, drop } = await recheckLeftovers(env, workspace, rows);
      const take = ok.slice(0, goal - owned).map((r) => r.id);
      const stmts: D1PreparedStatement[] = [];
      for (const [reason, ids] of Object.entries(drop)) {
        if (!ids.length) continue;
        dropped[reason] = ids.length;
        stmts.push(env.DB.prepare(EXCLUDE_SQL).bind(run.id, lease.token, reason, JSON.stringify(ids)));
      }
      if (take.length) stmts.push(env.DB.prepare(MOVE_SQL).bind(run.id, lease.token, JSON.stringify(take)));
      if (stmts.length) {
        const out = await env.DB.batch(stmts);
        if (take.length) moved = out[out.length - 1].meta.changes ?? 0;
      }
    }
  }
  if (owned + moved === 0) return 0;
  const t = await env.DB.prepare(TALLY_SQL).bind(run.id, lease.token, at).first<{ verified: number }>();
  if (!t) { lease.lost = true; return null; }
  if (moved > 0) {
    const gone = Object.values(dropped).reduce((a, n) => a + n, 0);
    const text = `Adopted ${numText(moved)} verified leads left over by earlier runs of this rule `
      + `(verified by EmailListVerify in the last ${LA_ADOPT_MAX_AGE_DAYS} days; not sent again).`
      + (gone ? ` ${numText(gone)} leftovers failed the block list / duplicate re-check and were dropped.` : "");
    await eventStmt(env, run.id, "stage", "preflight", { stage: "preflight", adopted: moved, dropped, text }, at).run();
    console.log(`sdr_lead_automation adopted ${JSON.stringify({ run_id: run.id, adopted: moved, owned: t.verified, dropped })}`);
  }
  return t.verified;
}

/** The adopted count a later stage keeps in verify_json (0 when none). */
export function adoptedOf(verifyJson: string | null | undefined): number {
  try {
    const v = JSON.parse(verifyJson ?? "{}") as Record<string, unknown> | null;
    const n = v && typeof v === "object" ? v[ADOPTED_KEY] : 0;
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
