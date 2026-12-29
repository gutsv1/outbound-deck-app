// Lead Automation engine: the verifying stage (2026-12-04, run a629f256,
// Phase 2 task 20). Spec 6.2 rules 11-13, AD-5, 6.3.
//
// WHY this file exists: the paid and slow checks run on the candidates the
// cheap rules kept, a bounded slice per minute tick:
//   1. MX (CloudPeak / PelicanIQ only, lacore.needsMx): one DoH lookup per
//      candidate, <= the tick's dns budget (LA_DNS_LOOKUPS_PER_TICK, shared
//      by the tick's runs). Microsoft-hosted -> microsoft_mx; no MX / failed
//      lookup -> mx_unknown (fail closed). mx_class marks a lead as done.
//   2. English site (leads outside US / CA / GB / IE): one homepage probe,
//      <= the tick's site budget (LA_SITE_PROBES_PER_TICK). non_english_site
//      and language_unknown are excluded. A probe that failed in transit is
//      retried on a later tick, and excluded language_unknown only after
//      LA_SITE_PROBE_TRIES failures.
//   3. EmailListVerify (laverifyelv.ts): one upload per run, then polling.
// A tick where > half of the lookups / probes failed in transit (and at
// least LA_VERIFY_MASS_FAIL_MIN did) is an outage: nothing of it is
// written and the stage retries on the ladder (dns_unavailable /
// site_language_unavailable, EC-016 / EC-017).
// Every lead / run write is guarded by the lease.

import { mxVerdict, needsLanguageCheck, needsMx, type LaBrand } from "./lacore";
import { stageGate } from "./lafilter";
import { finishRun, retryRun, type EngineRun, type Lease, type TickCtx } from "./lastate";
import { elvStep, LEASED, readVerify, saveState, wait, type VerifyingOutcome, type VerifyState } from "./laverifyelv";
import { lookupMx, mxRetryable, newLaDnsBudget, type DnsBudget } from "./mhdns";
import { newSiteBudget, siteLangRetryable, siteLanguage, siteVerdict, type SiteBudget, type SiteLangResult } from "./sitelang";
import { LA_SITE_PROBE_TRIES, LA_VERIFY_MASS_FAIL_MIN, type Env } from "./types";

export type { VerifyingOutcome } from "./laverifyelv";

const MX_SQL = `UPDATE lg_la_leads SET mx_class = ?3, state = CASE WHEN ?4 IS NULL THEN state ELSE 'excluded' END,
  exclude_reason = COALESCE(?4, exclude_reason)
  WHERE run_id = ?1 AND state = 'candidate' AND id IN (SELECT value FROM json_each(?5)) AND ${LEASED}`;
const EXCLUDE_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = ?3
  WHERE run_id = ?1 AND state = 'candidate' AND id IN (SELECT value FROM json_each(?4)) AND ${LEASED}`;
const PROGRESS_SQL = `UPDATE lg_la_runs SET attempts = 0, heartbeat_at = ?3, cursor_json = COALESCE(?4, cursor_json)
  WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`;

const massFailure = (failed: number, total: number) => failed >= LA_VERIFY_MASS_FAIL_MIN && failed * 2 > total;
type Pass = VerifyingOutcome | "done";

/** One verifying step (stage verifying). */
export async function runVerifying(env: Env, run: EngineRun, lease: Lease, now: Date, ctx?: TickCtx): Promise<VerifyingOutcome> {
  const gate = await stageGate(env, run);
  if ("skip" in gate) return (await finishRun(env, lease, run, "skipped", gate.skip, null, now)) ? "skipped" : "lost";
  const budgets = ctx ?? { dns: newLaDnsBudget(), site: newSiteBudget() };
  const st = readVerify(run.cursor_json);
  if (!st.elv) {
    if (needsMx(gate.rule.brand)) {
      const m = await mxPass(env, run, lease, gate.rule.brand, budgets.dns, now);
      if (m !== "done") return m;
    }
    const l = await langPass(env, run, lease, st, budgets.site, now);
    if (l !== "done") return l;
  }
  return elvStep(env, run, lease, st, now);
}

/** MX for the next candidates without mx_class, within the dns budget. */
async function mxPass(env: Env, run: EngineRun, lease: Lease, brand: LaBrand, dns: DnsBudget, now: Date): Promise<Pass> {
  const room = Math.max(0, dns.remaining);
  const pending = (await env.DB.prepare(`SELECT id, domain FROM lg_la_leads WHERE run_id = ? AND state = 'candidate'
    AND mx_class IS NULL ORDER BY id LIMIT ?`).bind(run.id, room + 1).all<{ id: number; domain: string }>()).results ?? [];
  if (!pending.length) return "done";
  if (room === 0) return wait(lease);
  const take = pending.slice(0, room);
  if (!(await lease.renew(new Date()))) return "lost";
  const res = await Promise.all(take.map((c) => lookupMx(env, c.domain, dns)));
  // A lookup refused for budget was never made: it stays pending.
  const made = res.filter((r) => r.ok || r.error !== "budget");
  const failed = made.filter((r) => !r.ok && mxRetryable(r.error)).length;
  if (massFailure(failed, made.length)) {
    return retryRun(env, lease, run, "dns_unavailable", `${failed} of ${made.length} MX lookups failed`, now);
  }
  const groups = new Map<string, { cls: string; verdict: string | null; ids: number[] }>();
  take.forEach((c, i) => {
    const r = res[i];
    if (!r.ok && r.error === "budget") return;
    const verdict = mxVerdict(brand, r.cls);
    const k = `${r.cls}|${verdict ?? ""}`;
    const g = groups.get(k) ?? { cls: r.cls, verdict, ids: [] };
    g.ids.push(c.id);
    groups.set(k, g);
  });
  const stmts = [...groups.values()].map((g) =>
    env.DB.prepare(MX_SQL).bind(run.id, lease.token, g.cls, g.verdict, JSON.stringify(g.ids)));
  stmts.push(env.DB.prepare(PROGRESS_SQL).bind(run.id, lease.token, now.toISOString(), null));
  const out = await env.DB.batch(stmts);
  if (out[out.length - 1].meta.changes !== 1) { lease.lost = true; return "lost"; }
  run.attempts = 0;
  return pending.length > take.length || made.length < res.length ? wait(lease) : "done";
}

type LangRow = { id: number; domain: string; country: string | null };
const inTransit = (r: SiteLangResult) => !r.ok && r.error !== "budget" && siteLangRetryable(r.error);

/** English-site check: queued retries first, then the candidates past
 *  st.lang_id in id order, within the site budget. */
async function langPass(env: Env, run: EngineRun, lease: Lease, st: VerifyState, site: SiteBudget, now: Date): Promise<Pass> {
  const retryIds = Object.keys(st.lang_retry).map(Number);
  const sel = "SELECT id, domain, country FROM lg_la_leads WHERE run_id = ?1 AND state = 'candidate'";
  const retryRows = retryIds.length
    ? (await env.DB.prepare(`${sel} AND id IN (SELECT value FROM json_each(?2)) ORDER BY id`)
      .bind(run.id, JSON.stringify(retryIds)).all<LangRow>()).results ?? []
    : [];
  const live = new Set(retryRows.map((r) => String(r.id)));
  for (const k of Object.keys(st.lang_retry)) if (!live.has(k)) delete st.lang_retry[k];
  const rows = (await env.DB.prepare(`${sel} AND id > ?2 ORDER BY id`).bind(run.id, st.lang_id).all<LangRow>()).results ?? [];
  const room = Math.max(0, site.remaining);
  const batch: LangRow[] = [];
  let frontier = st.lang_id;
  let blocked = false;
  for (const r of retryRows) {
    if (batch.length >= room) { blocked = true; break; }
    batch.push(r);
  }
  if (!blocked) {
    for (const r of rows) {
      if (needsLanguageCheck(r.country)) {
        if (batch.length >= room) { blocked = true; break; }
        batch.push(r);
      }
      frontier = r.id;
    }
  }
  st.lang_id = frontier;
  const res = batch.length && (await lease.renew(new Date()))
    ? await Promise.all(batch.map((r) => siteLanguage(env, r.domain, { budget: site })))
    : [];
  if (batch.length && lease.lost) return "lost";
  const failed = res.filter(inTransit).length;
  const made = res.filter((r) => r.error !== "budget").length;
  if (massFailure(failed, made)) {
    return retryRun(env, lease, run, "site_language_unavailable", `${failed} of ${made} website language checks failed`, now);
  }
  const drop: Record<"non_english_site" | "language_unknown", number[]> = { non_english_site: [], language_unknown: [] };
  batch.forEach((r, i) => {
    const p = res[i];
    const k = String(r.id);
    if (p.error === "budget") { st.lang_retry[k] = st.lang_retry[k] ?? 0; return; }
    if (inTransit(p)) {
      const tries = (st.lang_retry[k] ?? 0) + 1;
      if (tries < LA_SITE_PROBE_TRIES) { st.lang_retry[k] = tries; return; }
      delete st.lang_retry[k];
      drop.language_unknown.push(r.id);
      return;
    }
    delete st.lang_retry[k];
    const v = siteVerdict(r.country, p);
    if (v === "non_english_site" || v === "language_unknown") drop[v].push(r.id);
  });
  const stmts = Object.entries(drop).filter(([, ids]) => ids.length)
    .map(([reason, ids]) => env.DB.prepare(EXCLUDE_SQL).bind(run.id, lease.token, reason, JSON.stringify(ids)));
  if (!batch.length && !blocked && !Object.keys(st.lang_retry).length) return "done";
  if (!batch.length) {
    // Budget spent before any probe: keep the frontier, no progress made.
    return (await saveState(env, lease, run, st, now, false)) ? wait(lease) : "lost";
  }
  stmts.push(env.DB.prepare(PROGRESS_SQL).bind(run.id, lease.token, now.toISOString(), JSON.stringify(st)));
  const out = await env.DB.batch(stmts);
  if (out[out.length - 1].meta.changes !== 1) { lease.lost = true; return "lost"; }
  run.attempts = 0;
  return blocked || Object.keys(st.lang_retry).length ? wait(lease) : "done";
}
